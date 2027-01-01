import type { ToolCallBlock } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { CDPSession, Locator, Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { connectFreshWorkspace, requireBuilt, writeComposerDraft } from '#host-support'
import { launchBrowser, newEnglishPage } from './browser.ts'
import type { TestBrowser } from './browser.ts'
import { launchAdapterWorld, root } from './scaffold.ts'
import type { AdapterWorld } from './scaffold.ts'
import {
  longTurnSpec,
  LONG_CONVERSATION_TURNS,
  LONG_FLOW_DELIVERY,
  LONG_FLOW_FILE,
} from '../mock-agent/long-conversation-script.ts'
import type { LongTurnKind } from '../mock-agent/long-conversation-script.ts'

declare global {
  interface Window {
    __DSH_ACP_RENDER_COUNTS__?: Record<string, number>
    __DSH_ACP_RENDER_PROBE__?: (key: string) => void
    __LONG_FLOW_METRICS__?: { batches: number; records: number; observer?: MutationObserver }
  }
}

// The runtime recognizes inspection and image values by class identity. Mount the same
// registry modules the native preset uses, from the scaffold's running installation.
const PtcRegistry = requireBuilt(
  '@deepseek-ai/dsh-tool-registry-ptc',
) as typeof import('@deepseek-ai/dsh-tool-registry-ptc')
const NativeRegistry = requireBuilt(
  '@deepseek-ai/dsh-tool-registry-native',
) as typeof import('@deepseek-ai/dsh-tool-registry-native')

const DEBUG_TURNS = 12
const LONG_MODE = process.env.DSH_E2E_LONG_FLOW === '1'
const TURN_COUNT = LONG_MODE ? LONG_CONVERSATION_TURNS : DEBUG_TURNS
const EVIDENCE = process.env.DSH_E2E_LONG_FLOW_EVIDENCE ?? join(root, '.local/long-flow-comparison-2026-10-03')
const MOCK_LOG = join(EVIDENCE, 'acp-agent.log')
const NATIVE_RELEASE = join(EVIDENCE, 'native-control-release-last')
const ACP_RELEASE = join(EVIDENCE, 'acp-devin-release-last')
const NATIVE_FINISH_RELEASE = join(EVIDENCE, 'native-control-release-finish')
const ACP_FINISH_RELEASE = join(EVIDENCE, 'acp-devin-release-finish')
const NATIVE_HISTORY_RELEASE = join(EVIDENCE, 'native-control-release-history')
const ACP_HISTORY_RELEASE = join(EVIDENCE, 'acp-devin-release-history')

interface Metrics {
  readonly turns: number
  readonly browserNodes: number
  readonly browserNodeGrowth: number
  readonly heapBytes: number
  readonly heapGrowthBytes: number
  readonly scriptMs: number
  readonly layoutMs: number
  readonly styleMs: number
  readonly mutationBatches: number
  readonly mutationRecords: number
}

interface RunEvidence {
  readonly provider: string
  readonly sessionId: string
  readonly turns: number
  readonly snapshots: Record<string, string>
  readonly checkpoints: Metrics[]
  readonly earlyRenderCounts: Record<string, number>
  readonly renderDuringTail: Record<
    string,
    {
      mountedAtFirstDelta: boolean
      mountedBeforeFinish: boolean
      mountedAfterSettled: boolean
      firstDeltaCount: number
      beforeFinishCount: number
      afterSettledCount: number
    }
  >
  readonly toolKinds: Record<
    string,
    { visible: boolean; presentedTools: readonly string[]; output?: string; isError?: boolean }
  >
  readonly limitations: string[]
  readonly events: SessionEvent[]
  readonly performanceBaseline: {
    browserNodes: number
    heapBytes: number
    scriptMs: number
    layoutMs: number
    styleMs: number
  }
  readonly historyScroll?: {
    afterSendAnchorTop: number
    whileReadingAnchorTop: number
    afterStreamAnchorTop: number
    renderBefore: number
    renderAfter: number
  }
}

function latestUserText(
  messages: readonly { source?: { kind?: string }; content: readonly { type: string; text?: string }[] }[],
): string {
  const message = messages.findLast((entry) => entry.source?.kind === 'user')
  return (
    message?.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text ?? '')
      .join('\n') ?? ''
  )
}

async function enterLongPrompt(page: Page, composer: Locator, text: string): Promise<void> {
  await writeComposerDraft(page, composer, '')
  await composer.press('End')
  await page.keyboard.insertText(text)
  await expect.poll(() => composer.innerText(), { timeout: 15_000 }).toBe(text)
}

async function waitForRelease(path: string): Promise<void> {
  const deadline = Date.now() + 120_000
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error(`Long-flow release gate timed out: ${path}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

type TurnEndResult =
  | { readonly kind: 'settled'; readonly sessionId: string }
  | { readonly kind: 'failed'; readonly error: unknown }
  | { readonly kind: 'cancelled' }

function observeTurnEnd(
  host: AdapterWorld,
  sessionId: string,
  timeoutMs = 30_000,
): { promise: Promise<TurnEndResult>; cancel(): void } {
  let resolveResult!: (result: TurnEndResult) => void
  let off: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let finished = false
  const promise = new Promise<TurnEndResult>((resolve) => {
    resolveResult = resolve
  })
  const finish = (result: TurnEndResult): void => {
    if (finished) return
    finished = true
    if (timer !== undefined) clearTimeout(timer)
    off?.()
    resolveResult(result)
  }
  off = host.ctx.on('session/event', (session, event) => {
    if (String(session.id) !== sessionId || event.type !== 'turn/end') return
    void host.ctx.sessions.flush(session).then(
      () => finish({ kind: 'settled', sessionId: String(session.id) }),
      (error: unknown) => finish({ kind: 'failed', error }),
    )
  })
  timer = setTimeout(
    () => finish({ kind: 'failed', error: new Error(`No turn/end for session ${sessionId} within ${timeoutMs}ms`) }),
    timeoutMs,
  )
  return { promise, cancel: () => finish({ kind: 'cancelled' }) }
}

async function startupPhase<T>(
  label: string,
  run: () => Promise<T>,
  cleanupLate?: (value: T) => Promise<void>,
): Promise<T> {
  console.info(`[long-flow startup] ${label}: start`)
  let timer: ReturnType<typeof setTimeout> | undefined
  const work = run()
  try {
    const value = await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Startup phase ${label} exceeded its 20s deadline`)), 20_000)
      }),
    ])
    console.info(`[long-flow startup] ${label}: complete`)
    return value
  } catch (error) {
    console.error(`[long-flow startup] ${label}: failed`, error)
    if (timer !== undefined) clearTimeout(timer)
    if (cleanupLate !== undefined)
      void work.then(cleanupLate).catch((cleanupError: unknown) => {
        console.error(`[long-flow startup] ${label}: late cleanup failed`, cleanupError)
      })
    throw error
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function toolArgs(kind: LongTurnKind, workspaceFile = LONG_FLOW_FILE) {
  if (kind === 'read') return { file_path: workspaceFile }
  if (kind === 'failed-read') return { file_path: 'long-flow-missing.txt' }
  if (kind === 'edit')
    return { file_path: workspaceFile, old_string: 'LONG_FLOW_SEED', new_string: 'LONG_FLOW_007_EDITED' }
  if (kind === 'present') return { files: [{ path: LONG_FLOW_DELIVERY, description: 'Long conversation artifact' }] }
  if (kind === 'run-code')
    return {
      code: `await tools.read({"file_path": "${workspaceFile}"})\ninspect(await tools.edit({"file_path": "${workspaceFile}", "old_string": "LONG_FLOW_007_EDITED", "new_string": "LONG_FLOW_008_PTC_EDITED"}))`,
      description: 'Read the fixture and make the requested single edit',
    }
  return { marker: 'LONG_FLOW_005' }
}

class NativeControl extends LlmAdapter {
  readonly presentedTools = new Map<number, readonly string[]>()

  providerInfo(provider: string) {
    return { id: provider, name: 'Long flow native control' }
  }
  async listModels(provider: string) {
    return [{ provider, id: 'long-flow-model', name: 'Long Flow Model' }]
  }
  providerRetryPolicy(): ReturnType<LlmAdapter['providerRetryPolicy']> {
    return { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 0, maxDelayMs: 0, jitterRatio: 0 }
  }

  async *stream(options: Parameters<LlmAdapter['stream']>[0]): ReturnType<LlmAdapter['stream']> {
    const prompt = latestUserText(options.messages)
    const match = /E2E_LONG_CONVERSATION\s+turn=(\d+)/.exec(prompt)
    if (match === null) throw new Error(`Unexpected native long-flow prompt: ${prompt.slice(0, 120)}`)
    const index = Number(match[1])
    const turnCount = Number(/\btotal=(\d+)/.exec(prompt)?.[1] ?? TURN_COUNT)
    const historyResume = prompt.includes('resume=history-read')
    const spec = longTurnSpec(index, turnCount)
    this.presentedTools.set(index, options.tools?.map((tool) => tool.name) ?? [])
    const latestUserIndex = options.messages.findLastIndex((message) => message.source?.kind === 'user')
    const currentStepResults = options.messages
      .slice(latestUserIndex + 1)
      .filter((message) => message.source?.kind === 'tool')
    if (currentStepResults.length === 0 && !['markdown', 'reasoning'].includes(spec.kind)) {
      const name =
        spec.kind === 'fixture-tool'
          ? 'long_fixture'
          : spec.kind === 'run-code'
            ? 'run_code'
            : spec.kind === 'failed-read'
              ? 'read'
              : spec.kind
      const tool = options.tools?.find((item) => item.name === name)
      if (tool === undefined) throw new Error(`Native control does not have required DSH tool ${name}`)
      const args = JSON.stringify(toolArgs(spec.kind))
      const block: ToolCallBlock = {
        type: 'tool-call',
        id: ToolCallId(`long-flow-native-${index}`),
        name,
        arguments: args,
      }
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
      yield { type: 'block-end', index: 0, block }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const blocks: { type: 'reasoning' | 'text'; text: string }[] = []
    if (spec.kind === 'reasoning')
      blocks.push({
        type: 'reasoning',
        text: `${spec.marker}_THOUGHT Keep the earlier requirement and check the next condition.`,
      })
    blocks.push({ type: 'text', text: spec.deltas.join('') })
    for (let blockIndex = 0; blockIndex < blocks.length; blockIndex++) {
      const block = blocks[blockIndex]!
      yield { type: 'block-start', index: blockIndex, blockType: block.type }
      if (block.type === 'text' && (index === turnCount || historyResume)) {
        for (const [deltaIndex, delta] of spec.deltas.entries()) {
          yield { type: 'text-delta', index: blockIndex, text: delta }
          if (deltaIndex === 0) await waitForRelease(index === turnCount ? NATIVE_RELEASE : NATIVE_HISTORY_RELEASE)
          await new Promise((resolve) => setTimeout(resolve, 2))
        }
        if (index === turnCount && !historyResume) await waitForRelease(NATIVE_FINISH_RELEASE)
      } else {
        yield {
          type: block.type === 'text' ? 'text-delta' : 'reasoning-delta',
          index: blockIndex,
          text: block.text,
        } as never
      }
      yield { type: 'block-end', index: blockIndex, block: block as never }
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

describe('long conversation native renderer comparison', () => {
  let host!: AdapterWorld
  let browser!: TestBrowser
  const allEvents: SessionEvent[] = []
  const allEventRecords: { sessionId: string; event: SessionEvent }[] = []
  const nativeProvider = 'native-control'
  const acpProvider = 'acp-devin'
  const nativeControl = new NativeControl()
  let releaseToolPresentation: (() => Promise<void>) | undefined
  let releaseNativeExecutor: (() => Promise<void>) | undefined
  const restoreToolPresentation = async (): Promise<void> => {
    const release = releaseToolPresentation
    releaseToolPresentation = undefined
    await release?.()
  }

  beforeAll(async () => {
    mkdirSync(EVIDENCE, { recursive: true })
    host = await startupPhase(
      'host launch',
      () => launchAdapterWorld({ renderProbe: true }),
      (lateHost) => lateHost.close(),
    )
    await startupPhase('ACP settings', () =>
      host.ctx.settings.replace('dsh-acp-adapter', {
        agents: {
          devin: {
            name: 'Long flow Devin protocol fixture',
            command: process.execPath,
            args: [join(root, 'test/mock-agent/mock-agent.ts')],
            env: {
              HOME: host.workspaceCwd,
              MOCK_SCENARIO: 'regression',
              MOCK_PROFILE: 'devin',
              MOCK_LOG,
              MOCK_LONG_FLOW_GATE_DIR: EVIDENCE,
            },
          },
        },
      }),
    )
    await startupPhase('provider registration', () =>
      vi.waitFor(
        () => expect(host.ctx.llm.listProviders().some((provider) => provider.id === acpProvider)).toBe(true),
        { timeout: 20_000, interval: 100 },
      ),
    )
    console.info('[long-flow startup] native tool registration: start')
    host.ctx.effect(() => host.ctx.llm.registerAdapter([nativeProvider], nativeControl))
    host.ctx.effect(() =>
      host.ctx.tools.register({
        name: 'long_fixture',
        description: 'Return the provided long-flow marker.',
        parameters: { type: 'object', properties: { marker: { type: 'string' } }, required: ['marker'] },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
        execute: async ({ marker }: { marker: string }) => `LONG_FIXTURE_RESULT ${marker}`,
      }),
    )
    console.info('[long-flow startup] native tool registration: complete')
    host.ctx.on('session/event', (session, event) => {
      allEvents.push(event)
      allEventRecords.push({ sessionId: String(session.id), event })
    })
    browser = await startupPhase(
      'browser launch',
      () =>
        launchBrowser({
          headless: true,
          ...(process.env.DSH_E2E_BROWSER_CHANNEL ? { channel: process.env.DSH_E2E_BROWSER_CHANNEL } : {}),
        }),
      (lateBrowser) => lateBrowser.close(),
    )
  }, 120_000)

  afterAll(async () => {
    await restoreToolPresentation()
    await releaseNativeExecutor?.()
    await browser?.close()
    await host?.close()
  })

  it.skipIf(LONG_MODE)(
    'checks 12 scripted native/ACP composer turns, tool outcomes and live render stability',
    async () => {
      await runComparison(DEBUG_TURNS)
    },
    120_000,
  )

  it.skipIf(!LONG_MODE)(
    'soaks 100 paired composer turns, paginates history and resumes after reload',
    async () => {
      await runComparison(LONG_CONVERSATION_TURNS)
    },
    600_000,
  )

  async function runComparison(turnCount: number): Promise<void> {
    mkdirSync(EVIDENCE, { recursive: true })
    const page = await startupPhase('browser page', () => newEnglishPage(browser, 900))
    const errors: string[] = []
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text())
    })
    page.on('pageerror', (error) => errors.push(error.message))
    await page.addInitScript(() => {
      window.__DSH_ACP_RENDER_COUNTS__ = {}
      window.__DSH_ACP_RENDER_PROBE__ = (key) => {
        const counts = window.__DSH_ACP_RENDER_COUNTS__!
        counts[key] = (counts[key] ?? 0) + 1
      }
    })
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Performance.enable')
    const runs: RunEvidence[] = []
    let activeWaiterCancel: (() => void) | undefined
    let failureContext: { provider: string; sessionId?: string; turn?: number; phase: string } = {
      provider: 'setup',
      phase: 'workspace-connection',
    }
    try {
      await startupPhase('authenticated browser navigation', () =>
        page.goto(host.authenticatedUrl, { waitUntil: 'load' }).then(() => undefined),
      )
      await startupPhase('workspace connection', () => connectFreshWorkspace(page, host.workspaceCwd, 'workspace'))
      const workspace = join(host.workspaceCwd, 'workspace')

      for (const provider of [nativeProvider, acpProvider]) {
        failureContext = { provider, phase: 'model-selection' }
        await host.ctx.agentDefaultModel.saveSelection({
          provider,
          model: provider === nativeProvider ? 'long-flow-model' : 'mock-model-a',
        })
        const activeConversation = page.locator('[data-conversation-session]').last()
        if (runs.length > 0) {
          const previousSessionId = runs.at(-1)!.sessionId
          failureContext = { provider, sessionId: previousSessionId, phase: 'new-session-transition' }
          await activeConversation.waitFor({ state: 'visible' })
          await expect
            .poll(() => activeConversation.getAttribute('data-conversation-session'), { timeout: 30_000 })
            .toBe(previousSessionId)
          await page.getByRole('button', { name: 'New session', exact: true }).last().click()
          await expect
            .poll(
              async () => {
                const id = await activeConversation.getAttribute('data-conversation-session')
                return id !== null && id.length > 0 && id !== previousSessionId
              },
              { timeout: 30_000 },
            )
            .toBe(true)
        }
        await activeConversation.waitFor({ state: 'visible' })
        const sessionId = await activeConversation.getAttribute('data-conversation-session')
        if (sessionId === null || sessionId.length === 0)
          throw new Error(`${provider} did not bind the active conversation to a session`)
        const conversation = page.locator(`[data-conversation-session="${sessionId}"]`)
        failureContext = { provider, sessionId, phase: 'session-composer-ready' }
        await expect
          .poll(() => conversation.locator('[data-composer-input][contenteditable="true"]').count(), {
            timeout: 30_000,
          })
          .toBe(1)
        writeFileSync(join(workspace, LONG_FLOW_FILE), 'LONG_FLOW_SEED\n')
        writeFileSync(join(workspace, LONG_FLOW_DELIVERY), 'LONG_FLOW_DELIVERY_CONTENT\n')
        writeFileSync(MOCK_LOG, '')
        rmSync(provider === nativeProvider ? NATIVE_RELEASE : ACP_RELEASE, { force: true })
        rmSync(provider === nativeProvider ? NATIVE_FINISH_RELEASE : ACP_FINISH_RELEASE, { force: true })
        rmSync(provider === nativeProvider ? NATIVE_HISTORY_RELEASE : ACP_HISTORY_RELEASE, { force: true })
        const record = await runProvider(
          page,
          cdp,
          provider,
          turnCount,
          workspace,
          sessionId,
          (turn, phase) => {
            failureContext = { provider, sessionId, ...(turn === null ? {} : { turn }), phase }
          },
          (cancel) => {
            activeWaiterCancel = cancel
          },
        )
        runs.push(record)
      }

      writeFileSync(join(EVIDENCE, `comparison-${turnCount}.json`), JSON.stringify({ runs, errors }, null, 2))
      expect(errors).toEqual([])
      expect(runs.map((run) => run.turns)).toEqual([turnCount, turnCount])
      expect(runs[0]!.sessionId).not.toBe(runs[1]!.sessionId)
    } catch (error) {
      activeWaiterCancel?.()
      activeWaiterCancel = undefined
      const failurePath = join(EVIDENCE, `failure-${turnCount}.json`)
      const failureDirectory = join(root, '.local/e2e-failures/long-conversation')
      const phaseName = failureContext.phase.replaceAll(/[^a-zA-Z0-9_-]/g, '-')
      const failurePrefix = `long-conversation-${failureContext.provider}-turn-${failureContext.turn ?? 'setup'}-${phaseName}-${turnCount}`
      const dom = await page
        .evaluate(() => ({
          callIds: [...document.querySelectorAll<HTMLElement>('[data-chat-call-id]')].map((element) => ({
            id: element.dataset.chatCallId,
            text: element.innerText.slice(0, 300),
          })),
          bodyHtml: document.body.outerHTML,
        }))
        .catch((domError: unknown) => ({ error: String(domError) }))
      const localScreenshot = join(EVIDENCE, `failure-${turnCount}.png`)
      const screenshotCaptured = await page
        .screenshot({ path: localScreenshot, fullPage: true, animations: 'disabled' })
        .then(
          () => true,
          () => false,
        )
      const diagnostic = {
        error: error instanceof Error ? error.stack : String(error),
        run: failureContext,
        consoleErrors: errors,
        hostEvents: allEventRecords,
        dom,
      }
      try {
        mkdirSync(failureDirectory, { recursive: true })
        writeFileSync(failurePath, JSON.stringify(diagnostic, null, 2))
        writeFileSync(join(failureDirectory, `${failurePrefix}.json`), JSON.stringify(diagnostic, null, 2))
        if (screenshotCaptured) copyFileSync(localScreenshot, join(failureDirectory, `${failurePrefix}.png`))
      } catch (evidenceError) {
        console.error('[long-flow failure evidence] capture failed', evidenceError)
      }
      throw error
    } finally {
      await restoreToolPresentation()
      activeWaiterCancel?.()
      await cdp.detach()
      await page.close()
    }
  }

  async function runProvider(
    page: Page,
    cdp: CDPSession,
    provider: string,
    turnCount: number,
    workspace: string,
    sessionId: string,
    reportPhase: (turn: number | null, phase: string) => void,
    registerWaiterCancel: (cancel?: () => void) => void,
  ): Promise<RunEvidence> {
    const eventOffset = allEvents.length
    const conversation = page.locator(`[data-conversation-session="${sessionId}"]`)
    reportPhase(null, 'conversation-bound')
    await expect.poll(() => conversation.count(), { timeout: 30_000 }).toBe(1)
    const checkpoints: Metrics[] = []
    const snapshots: Record<string, string> = {}
    const earlyRenderCounts: Record<string, number> = {}
    const renderDuringTail: RunEvidence['renderDuringTail'] = {}
    const tailStreamingBaseline: Record<string, { mounted: boolean; count: number }> = {}
    let recentHistoryKey: string | undefined
    let verifyProgramRow: ((tag: string) => Promise<void>) | undefined
    const toolKinds: RunEvidence['toolKinds'] = {}
    const limitations: string[] = []
    const performanceBaseline: RunEvidence['performanceBaseline'] = await (async () => {
      await page.evaluate(() => window.__LONG_FLOW_METRICS__?.observer?.disconnect())
      const [performance, browserState] = await Promise.all([
        cdp.send('Performance.getMetrics'),
        page.evaluate(() => ({ nodes: document.querySelectorAll('*').length })),
      ])
      const value = (name: string) =>
        Number(performance.metrics.find((metric) => metric.name === name)?.value ?? 0) * 1000
      return {
        browserNodes: browserState.nodes,
        heapBytes: Number(performance.metrics.find((metric) => metric.name === 'JSHeapUsedSize')?.value ?? 0),
        scriptMs: value('ScriptDuration'),
        layoutMs: value('LayoutDuration'),
        styleMs: value('RecalcStyleDuration'),
      }
    })()
    const metricValue = (metrics: { metrics: { name: string; value: number }[] }, name: string) =>
      Number(metrics.metrics.find((metric) => metric.name === name)?.value ?? 0)
    await page.evaluate(() => {
      window.__DSH_ACP_RENDER_COUNTS__ = {}
    })
    await page.evaluate(() => {
      const target = document.querySelector('[data-conversation-scroll]') ?? document.querySelector('[data-chat-flow]')
      if (!(target instanceof HTMLElement)) throw new Error('conversation DOM probe target is missing')
      const state = { batches: 0, records: 0, observer: undefined as MutationObserver | undefined }
      state.observer = new MutationObserver((records) => {
        state.batches++
        state.records += records.length
      })
      state.observer.observe(target, { attributes: true, characterData: true, childList: true, subtree: true })
      window.__LONG_FLOW_METRICS__ = state
    })
    const capture = async (tag: string) => {
      const path = join(EVIDENCE, `${provider}-${tag}.png`)
      await page.screenshot({ path, fullPage: true, animations: 'disabled' })
      snapshots[tag] = path
    }

    for (let index = 1; index <= turnCount; index++) {
      const turnEventOffset = allEvents.length
      reportPhase(index, 'draft')
      const spec = longTurnSpec(index, turnCount)
      if (spec.kind === 'run-code') {
        const agent = host.ctx.agents.get(SessionId(sessionId))
        if (agent === undefined) throw new Error(`Long-flow Agent ${sessionId} is not active before its PTC turn`)
        // One legal presentation at a time: the real PTC turn temporarily
        // replaces native tools, then the same session resumes native calls.
        await releaseNativeExecutor?.()
        releaseNativeExecutor = undefined
        const registryOwner = agent.ctx.use(PtcRegistry, {})
        await registryOwner
        releaseToolPresentation = async () => {
          await registryOwner.dispose()
          // DSH keeps an unloaded selection unavailable.
          // Restore a real native owner instead of falling through to an ancestor.
          const nativeOwner = agent.ctx.use(NativeRegistry)
          await nativeOwner
          releaseNativeExecutor = () => nativeOwner.dispose()
        }
      }
      const prompt = `E2E_LONG_CONVERSATION turn=${index} total=${turnCount} kind=${spec.kind} ${spec.marker}; preserve earlier requirements and summarize this step.`
      const composer = conversation.locator('[data-composer-input][contenteditable="true"]')
      await composer.waitFor({ state: 'visible' })
      await enterLongPrompt(page, composer, prompt)
      const sendButton = conversation.getByRole('button', { name: /^(Send message|发送消息)$/ })
      await expect.poll(() => sendButton.isEnabled(), { timeout: 15_000 }).toBe(true)
      const settled = observeTurnEnd(host, sessionId, 30_000)
      registerWaiterCancel(settled.cancel)
      reportPhase(index, 'send')
      await sendButton.click()
      reportPhase(index, 'await-first-delta')
      await conversation.getByText(`${spec.marker}_FIRST`, { exact: false }).last().waitFor({ timeout: 20_000 })
      if (index === turnCount) {
        const releasePath = provider === nativeProvider ? NATIVE_RELEASE : ACP_RELEASE
        try {
          await capture('tail-streaming')
          for (const key of Object.keys(earlyRenderCounts)) {
            const during = await page.evaluate((renderKey) => {
              const node = [...document.querySelectorAll<HTMLElement>('[data-chat-node-key]')].find(
                (element) => element.dataset.chatNodeKey === renderKey,
              )
              return { mounted: node?.isConnected === true, count: window.__DSH_ACP_RENDER_COUNTS__?.[renderKey] ?? 0 }
            }, key)
            tailStreamingBaseline[key] = during
            renderDuringTail[key] = {
              mountedAtFirstDelta: during.mounted,
              mountedBeforeFinish: false,
              mountedAfterSettled: false,
              firstDeltaCount: during.count,
              beforeFinishCount: 0,
              afterSettledCount: 0,
            }
            if (key === recentHistoryKey) {
              expect(during.mounted, 'the recent historical assistant step must stay mounted at the stream gate').toBe(
                true,
              )
              expect(
                during.count,
                'the recent historical renderer probe must be active at the stream gate',
              ).toBeGreaterThan(0)
            }
          }
          if (recentHistoryKey === undefined || tailStreamingBaseline[recentHistoryKey]?.mounted !== true)
            throw new Error('The most recent historical assistant-step was not mounted at the stream gate')
        } finally {
          writeFileSync(releasePath, 'release')
        }
      }
      await conversation.getByText(`${spec.marker}_DONE`, { exact: false }).last().waitFor({ timeout: 20_000 })
      if (index === turnCount) {
        await capture('tail-before-finish')
        for (const [key, baseline] of Object.entries(tailStreamingBaseline)) {
          const beforeFinish = await page.evaluate((renderKey) => {
            const node = [...document.querySelectorAll<HTMLElement>('[data-chat-node-key]')].find(
              (element) => element.dataset.chatNodeKey === renderKey,
            )
            return { mounted: node?.isConnected === true, count: window.__DSH_ACP_RENDER_COUNTS__?.[renderKey] ?? 0 }
          }, key)
          const record = renderDuringTail[key]
          if (record !== undefined) {
            record.mountedBeforeFinish = beforeFinish.mounted
            record.beforeFinishCount = beforeFinish.count
          }
          if (baseline.mounted && beforeFinish.mounted)
            expect(
              beforeFinish.count,
              `mounted historical assistant-step ${key} rerendered between the first and last deltas`,
            ).toBe(baseline.count)
        }
        writeFileSync(provider === nativeProvider ? NATIVE_FINISH_RELEASE : ACP_FINISH_RELEASE, 'release')
      }
      const settlement = await settled.promise.finally(restoreToolPresentation)
      registerWaiterCancel(undefined)
      if (settlement.kind === 'failed') throw settlement.error
      if (settlement.kind === 'cancelled') throw new Error(`Turn-end wait cancelled for ${sessionId}`)
      const settledId = settlement.sessionId
      reportPhase(index, 'turn-settled')
      if (index === turnCount) {
        for (const key of Object.keys(tailStreamingBaseline)) {
          const afterSettled = await page.evaluate((renderKey) => {
            const node = [...document.querySelectorAll<HTMLElement>('[data-chat-node-key]')].find(
              (element) => element.dataset.chatNodeKey === renderKey,
            )
            return { mounted: node?.isConnected === true, count: window.__DSH_ACP_RENDER_COUNTS__?.[renderKey] ?? 0 }
          }, key)
          const record = renderDuringTail[key]
          if (record !== undefined) {
            record.mountedAfterSettled = afterSettled.mounted
            record.afterSettledCount = afterSettled.count
          }
        }
      }
      expect(settledId).toBe(sessionId)
      const transcript = allEvents.slice(eventOffset)
      const matchingEvents = transcript.filter((event) => {
        if (event.type === 'user/message')
          return event.data.content.some((block) => block.type === 'text' && block.text.includes(spec.marker))
        if (event.type === 'assistant/message')
          return event.data.message.content.some(
            (block) => block.type === 'text' && block.text.includes(`${spec.marker}_DONE`),
          )
        return false
      })
      if (matchingEvents.filter((event) => event.type === 'user/message').length !== 1)
        throw new Error(`Turn ${index} user event was missing or duplicated`)
      if (matchingEvents.filter((event) => event.type === 'assistant/message').length !== 1)
        throw new Error(`Turn ${index} assistant event was missing or duplicated`)
      expect(await page.locator(`[data-chat-turn="${index}"]`).count()).toBeGreaterThan(0)
      if (index === 1 || index === Math.ceil(turnCount / 2) || index === turnCount) {
        const tag = index === 1 ? 'start' : index === turnCount ? 'end' : 'middle'
        await capture(tag)
      }

      if (index === 1 || index === Math.ceil(turnCount / 2) || index === turnCount - 1) {
        const answer = page
          .locator(`[data-chat-flow-kind="assistant-step"]`)
          .filter({ hasText: `${spec.marker}_DONE` })
          .last()
        const key = await answer.getAttribute('data-chat-node-key')
        if (key !== null) {
          earlyRenderCounts[key] = await page.evaluate(
            (renderKey) => window.__DSH_ACP_RENDER_COUNTS__?.[renderKey] ?? 0,
            key,
          )
          if (index === turnCount - 1) recentHistoryKey = key
        }
        if (index === 1 || index === turnCount - 1) {
          expect(key, `render-probe sample was not mounted for turn ${index}`).not.toBeNull()
          expect(earlyRenderCounts[key!], `render-probe count was not active for turn ${index}`).toBeGreaterThan(0)
        }
      }

      const callEvents = transcript.filter(
        (event) => event.type === 'tool/call' && 'name' in event.data && event.data.turn === index,
      )
      const resultEvents = transcript.filter(
        (event) => event.type === 'tool/result' && 'message' in event.data && event.data.turn === index,
      )
      if (['fixture-tool', 'read', 'edit', 'run-code', 'present', 'failed-read'].includes(spec.kind)) {
        const expectedName =
          spec.kind === 'fixture-tool'
            ? 'long_fixture'
            : spec.kind === 'run-code'
              ? 'run_code'
              : spec.kind === 'failed-read'
                ? 'read'
                : spec.kind
        let resultOutput = ''
        let resultIsError: boolean | undefined
        let callId: string | undefined
        let presentedTools: readonly string[]
        if (provider === nativeProvider) {
          const tools = nativeControl.presentedTools.get(index)
          if (tools === undefined) throw new Error(`Native turn ${index} did not capture its model tool catalog`)
          presentedTools = tools
          const call = callEvents.at(-1)
          const result = resultEvents.at(-1)
          if (call === undefined || !('name' in call.data) || call.data.name !== expectedName)
            throw new Error(`Turn ${index} did not execute ${expectedName}`)
          if (result === undefined || !('message' in result.data))
            throw new Error(`Turn ${index} did not record a result for ${expectedName}`)
          callId = 'callId' in call.data ? call.data.callId : undefined
          resultOutput = JSON.stringify(result.data.message.content)
          resultIsError = 'isError' in result.data.message ? result.data.message.isError : undefined
        } else {
          // ACP tool executions are confirmed by the actual MCP call result logged by the fixture;
          // ACP activity rows do not become native Session tool/call or tool/result events.
          const logLines = readFileSync(MOCK_LOG, 'utf8').split('\n')
          const catalogLine = logLines.find((line) => line.includes(`long-flow catalog turn=${index} tools=`))
          if (catalogLine === undefined) throw new Error(`ACP turn ${index} did not capture its MCP tool catalog`)
          const catalog: unknown = JSON.parse(catalogLine.split(`long-flow catalog turn=${index} tools=`)[1]!)
          if (!Array.isArray(catalog) || !catalog.every((name): name is string => typeof name === 'string'))
            throw new Error(`ACP turn ${index} recorded an invalid MCP tool catalog`)
          presentedTools = catalog
          const logLine = logLines.find((line) => line.includes(`long-flow tool=${expectedName} turn=${index} `))
          if (logLine === undefined) {
            throw new Error(`ACP fixture did not log a real ${expectedName} MCP result for turn ${index}`)
          }
          const fields = /error=(true|false) output=(.*)$/.exec(logLine)
          if (fields === null) throw new Error(`ACP tool result log did not match the expected schema: ${logLine}`)
          resultIsError = fields[1] === 'true'
          resultOutput = fields[2]!
          callId = `long-flow-tool-${index}`
        }
        if (spec.kind === 'run-code') expect(presentedTools).toEqual(['run_code'])
        else expect(presentedTools).not.toContain('run_code')
        const row = conversation.locator(`[data-chat-call-id$="${callId}"]`)
        const turnToggle = conversation.locator(`[data-turn-process="${index}"]`)
        const process = row.locator('xpath=ancestor::*[@data-step-process][1]')
        const processToggle = process.locator(':scope > div > button').first()
        const revealTool = async () => {
          // After reload the reply can precede its activity window. Only inspect
          // the optional disclosures once this exact call has been mounted.
          await row.waitFor({ state: 'attached' })
          for (const toggle of [turnToggle, processToggle]) {
            if ((await toggle.count()) === 0 || (await toggle.getAttribute('aria-expanded')) !== 'false') continue
            await toggle.click()
            await expect.poll(() => toggle.getAttribute('aria-expanded')).toBe('true')
          }
          await row.waitFor({ state: 'visible' })
        }
        await revealTool()
        const visible = await row.isVisible()
        toolKinds[spec.kind] = {
          visible,
          presentedTools,
          output: resultOutput,
          ...(resultIsError === undefined ? {} : { isError: resultIsError }),
        }
        expect(visible, `${provider} tool activity row for ${expectedName} was missing at turn ${index}`).toBe(true)
        if (spec.kind === 'failed-read') expect(resultIsError).toBe(true)
        else expect(resultIsError).toBe(false)
        if (spec.kind === 'read')
          expect(readFileSync(join(workspace, LONG_FLOW_FILE), 'utf8')).toContain('LONG_FLOW_SEED')
        if (spec.kind === 'edit')
          expect(readFileSync(join(workspace, LONG_FLOW_FILE), 'utf8')).toContain('LONG_FLOW_007_EDITED')
        if (provider === acpProvider && spec.kind === 'edit') {
          // The peer echoes the MCP result, but never sends ACP diff content.
          const disclosure = row.locator('[aria-expanded]').first()
          if ((await disclosure.getAttribute('aria-expanded')) === 'false')
            await disclosure.locator(':scope > span').first().click()
          const diff = row.locator('[data-diff]')
          await expect.poll(() => diff.count()).toBe(1)
          expect(await diff.innerText()).toContain('LONG_FLOW_SEED')
          expect(await diff.innerText()).toContain('LONG_FLOW_007_EDITED')
          await page.screenshot({ path: join(EVIDENCE, 'confirmed-host-edit.png'), animations: 'disabled' })
        }
        if (provider === acpProvider && (spec.kind === 'edit' || spec.kind === 'run-code')) {
          const changes = allEvents
            .slice(turnEventOffset)
            .filter((event) => String(event.type) === 'plugin:dsh-acp-adapter/tool-files')
          expect(changes.map((event) => event.data)).toEqual([{ turn: index, files: [LONG_FLOW_FILE] }])
          expect(changes[0]?.ignorable).toBe(true)
          expect(callEvents).toHaveLength(0)
          expect(resultEvents).toHaveLength(0)
        }
        if (spec.kind === 'run-code') {
          const bytes = readFileSync(join(workspace, LONG_FLOW_FILE), 'utf8')
          expect(bytes).toContain('LONG_FLOW_008_PTC_EDITED')
          const children = allEvents.slice(turnEventOffset).filter((event) => event.type === 'tool/ptc-dispatch')
          expect(children.map((event) => event.data.name)).toEqual(['read', 'edit'])
          expect(new Set(children.map((event) => event.data.rootCallId)).size).toBe(1)
          verifyProgramRow = async (tag) => {
            await revealTool()
            const header = row.locator('[data-program-call] [data-disclosure-row]').first()
            await expect.poll(() => header.textContent()).toContain('×2')
            const expand = (await header.getAttribute('aria-expanded')) === 'false'
            if (expand) await header.click()
            const ids = () =>
              row
                .locator('[data-subcalls] [data-chat-call-id]')
                .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-chat-call-id')))
            await expect.poll(ids).toEqual(children.map((event) => event.data.subCallId))
            const labels = () => row.locator('[data-subcalls] [data-chat-call-id]').allTextContents()
            await expect.poll(labels).toEqual(children.map(() => expect.stringContaining(LONG_FLOW_FILE)))
            const summaries = page.locator('[data-acp-tool-files]')
            if (provider === acpProvider) {
              await expect
                .poll(() =>
                  summaries.evaluateAll((nodes) =>
                    nodes.map((node) => [node.getAttribute('data-acp-tool-files'), node.textContent]),
                  ),
                )
                .toEqual(['7', '8'].map((turn) => [turn, expect.stringContaining(LONG_FLOW_FILE)]))
            } else {
              expect(await summaries.count()).toBe(0)
            }
            await row.scrollIntoViewIfNeeded()
            await capture(tag)
            if (expand) await header.click()
            expect(await row.count()).toBe(1)
          }
          await verifyProgramRow('ptc-expanded')
        }
      }

      if (index % 10 === 0 || index === turnCount) {
        const [performance, browserState, renderCounts, mutations] = await Promise.all([
          cdp.send('Performance.getMetrics'),
          page.evaluate(() => ({ nodes: document.querySelectorAll('*').length })),
          page.evaluate(() => ({ ...(window.__DSH_ACP_RENDER_COUNTS__ ?? {}) })),
          page.evaluate(() => {
            const state = window.__LONG_FLOW_METRICS__
            return { batches: state?.batches ?? 0, records: state?.records ?? 0 }
          }),
        ])
        const value = (name: string) => metricValue(performance, name)
        checkpoints.push({
          turns: index,
          browserNodes: browserState.nodes,
          browserNodeGrowth: browserState.nodes - performanceBaseline.browserNodes,
          heapBytes: value('JSHeapUsedSize'),
          heapGrowthBytes: value('JSHeapUsedSize') - performanceBaseline.heapBytes,
          scriptMs: value('ScriptDuration') * 1000 - performanceBaseline.scriptMs,
          layoutMs: value('LayoutDuration') * 1000 - performanceBaseline.layoutMs,
          styleMs: value('RecalcStyleDuration') * 1000 - performanceBaseline.styleMs,
          mutationBatches: mutations.batches,
          mutationRecords: mutations.records,
        })
        if (index === turnCount) {
          writeFileSync(
            join(EVIDENCE, `${provider}-render-counts.json`),
            JSON.stringify({ earlyRenderCounts, renderCounts, renderDuringTail }, null, 2),
          )
        }
      }
    }

    const sessionEvents = allEvents.slice(eventOffset)
    const toolCalls = sessionEvents.filter((event) => event.type === 'tool/call')
    const ptcDispatchEvents = sessionEvents.filter(
      (event) => event.type === 'tool/ptc-dispatch' || event.type === 'tool/ptc-dispatch-start',
    )
    if (
      provider === nativeProvider &&
      toolCalls.some((event) => event.data.name === 'run_code') &&
      ptcDispatchEvents.length === 0
    )
      limitations.push(
        'Native run_code executed without a tool/ptc-dispatch or tool/ptc-dispatch-start Session event; PTC subcall visibility remains a Host-side gap.',
      )
    if (
      provider === acpProvider &&
      !sessionEvents.some((event) => event.type === 'tool/call' || event.type === 'tool/result')
    )
      limitations.push(
        'ACP file/tool executions are confirmed by real MCP results and activity rows, but this bridge path does not expose native Session tool/call or tool/result events.',
      )
    if (
      (toolKinds.read?.visible === true || toolKinds.edit?.visible === true) &&
      !sessionEvents.some((event) => String(event.type) === 'workspace/changes')
    )
      limitations.push(
        'Real edits are checked against workspace bytes. The turn-local ACP file list is not a native workspace/changes diff or a Git net change.',
      )
    const artifacts: RunEvidence = {
      provider,
      sessionId: String(sessionId),
      turns: turnCount,
      snapshots,
      checkpoints,
      earlyRenderCounts,
      renderDuringTail,
      toolKinds,
      limitations,
      events: sessionEvents,
      performanceBaseline,
    }
    if (!verifyProgramRow) throw new Error('The PTC turn did not record a verifiable program row')
    reportPhase(turnCount, 'history-reload')
    await page.reload({ waitUntil: 'load' })
    await expect.poll(() => conversation.count(), { timeout: 30_000 }).toBe(1)
    await expect.poll(() => conversation.getAttribute('data-conversation-session'), { timeout: 30_000 }).toBe(sessionId)
    await conversation
      .getByText(`LONG_FLOW_${String(turnCount).padStart(3, '0')}_DONE`, { exact: false })
      .last()
      .waitFor({ timeout: 30_000 })

    if (turnCount < LONG_CONVERSATION_TURNS) {
      await verifyProgramRow('ptc-reloaded')
      return artifacts
    }
    reportPhase(turnCount, 'history-pagination')
    const users = conversation.locator('[data-chat-flow-kind="user"]')
    const earlier = conversation
      .locator('[data-chat-history="idle"]')
      .getByRole('button', { name: 'Load earlier', exact: true })
    let previous = await users.count()
    let pages = 0
    while (previous < turnCount && pages++ < 12) {
      // A prepend can move the button between pointer down and up. Activate
      // the idle control by keyboard and require a fresh page on every press.
      await earlier.press('Enter', { timeout: 20_000 })
      await expect.poll(() => users.count(), { timeout: 20_000 }).toBeGreaterThan(previous)
      previous = await users.count()
    }
    expect(previous).toBe(turnCount)
    await verifyProgramRow('ptc-reloaded')
    reportPhase(turnCount, 'history-navigation')
    const navigation = page.getByRole('navigation', { name: 'Turn navigation', exact: true })
    const railScroller = navigation.locator(':scope > div').first()
    await expect
      .poll(() => railScroller.evaluate((element) => element.scrollHeight > element.clientHeight), { timeout: 15_000 })
      .toBe(true)
    await railScroller.evaluate((element) => {
      element.scrollTop = 0
    })
    const firstTurnMark = navigation.getByRole('button', { name: 'Jump to turn 1', exact: true })
    await firstTurnMark.waitFor({ state: 'visible', timeout: 15_000 })
    await firstTurnMark.click()
    const firstTurn = page.locator('[data-chat-turn="1"]').first()
    await firstTurn.waitFor()
    reportPhase(turnCount, 'history-reasoning')
    const secondTurnProcess = page.locator('[data-turn-process="2"][data-turn-process-tool-calls]')
    await secondTurnProcess.waitFor({ state: 'visible', timeout: 15_000 })
    if ((await secondTurnProcess.getAttribute('aria-expanded')) === 'false') await secondTurnProcess.click()
    await expect.poll(() => secondTurnProcess.getAttribute('aria-expanded'), { timeout: 15_000 }).toBe('true')
    const secondTurnStep = page.locator('[data-step-process][data-chat-turn="2"] > div > button')
    await secondTurnStep.waitFor({ state: 'visible', timeout: 15_000 })
    if ((await secondTurnStep.getAttribute('aria-expanded')) === 'false') await secondTurnStep.click()
    await expect.poll(() => secondTurnStep.getAttribute('aria-expanded'), { timeout: 15_000 }).toBe('true')
    const reasoning = page.locator('[data-variant="think"]').filter({ hasText: 'LONG_FLOW_002_THOUGHT' }).first()
    await reasoning.waitFor({ state: 'visible', timeout: 15_000 })
    const reasoningToggle = reasoning.getByRole('button').first()
    const expanded = await reasoningToggle.getAttribute('aria-expanded')
    if (expanded !== 'true') {
      await reasoningToggle.click()
      await expect.poll(() => reasoningToggle.getAttribute('aria-expanded')).toBe('true')
    }
    await reasoningToggle.click()
    await expect.poll(() => reasoningToggle.getAttribute('aria-expanded')).toBe('false')
    await reasoningToggle.click()
    await expect.poll(() => reasoningToggle.getAttribute('aria-expanded')).toBe('true')
    await capture('history-read')

    const scroll = page.locator('[data-conversation-scroll]').first()
    await scroll.evaluate((element) => {
      element.scrollTop = 0
    })
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    )
    const anchorHandle = await firstTurn.elementHandle()
    expect(anchorHandle).not.toBeNull()
    const historicalAnswer = page
      .locator('[data-chat-flow-kind="assistant-step"]')
      .filter({ hasText: 'LONG_FLOW_001_DONE' })
      .last()
    const historicalKey = await historicalAnswer.getAttribute('data-chat-node-key')
    expect(historicalKey).not.toBeNull()
    const historyRenderBefore = await page.evaluate(
      (key) => window.__DSH_ACP_RENDER_COUNTS__?.[key] ?? 0,
      historicalKey!,
    )
    expect(
      historyRenderBefore,
      'the historical renderer probe must be mounted before measuring the live stream',
    ).toBeGreaterThan(0)
    earlyRenderCounts[historicalKey!] = historyRenderBefore
    const extra = longTurnSpec(turnCount + 1, turnCount)
    rmSync(provider === nativeProvider ? NATIVE_HISTORY_RELEASE : ACP_HISTORY_RELEASE, { force: true })
    reportPhase(turnCount + 1, 'history-continuation-draft')
    const continuationPrompt = `E2E_LONG_CONVERSATION turn=${turnCount + 1} total=${turnCount} kind=${extra.kind} ${extra.marker} resume=history-read; continue after reviewing turn one.`
    const composer = conversation.locator('[data-composer-input][contenteditable="true"]')
    await enterLongPrompt(page, composer, continuationPrompt)
    const sendButton = conversation.getByRole('button', { name: /^(Send message|发送消息)$/ })
    await expect.poll(() => sendButton.isEnabled(), { timeout: 15_000 }).toBe(true)
    const continued = observeTurnEnd(host, sessionId, 30_000)
    registerWaiterCancel(continued.cancel)
    reportPhase(turnCount + 1, 'history-continuation-send')
    await sendButton.click()
    reportPhase(turnCount + 1, 'history-continuation-first-delta')
    await conversation.getByText(`${extra.marker}_FIRST`, { exact: false }).last().waitFor({ timeout: 20_000 })
    const afterSendAnchorTop = await anchorHandle!.evaluate((element) => element.getBoundingClientRect().top)
    // A deliberate composer send may invoke the native request-follow policy. Record that separately;
    // once the user moves back to an older turn, appending deltas must preserve the chosen anchor.
    await scroll.evaluate((element) => {
      element.scrollTop = 0
    })
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    )
    const whileReadingAnchorTop = await anchorHandle!.evaluate((element) => {
      if (!element.isConnected) throw new Error('The historical scroll anchor was replaced while returning to history')
      return element.getBoundingClientRect().top
    })
    const historyRenderDuring = await page.evaluate(
      (key) => window.__DSH_ACP_RENDER_COUNTS__?.[key] ?? 0,
      historicalKey!,
    )
    expect(historyRenderDuring).toBe(historyRenderBefore)
    await capture('history-during-stream')
    reportPhase(turnCount + 1, 'history-continuation-release')
    writeFileSync(provider === nativeProvider ? NATIVE_HISTORY_RELEASE : ACP_HISTORY_RELEASE, 'release')
    await conversation.getByText(`${extra.marker}_DONE`, { exact: false }).last().waitFor()
    reportPhase(turnCount + 1, 'history-continuation-turn-end')
    const continuedResult = await continued.promise
    registerWaiterCancel(undefined)
    if (continuedResult.kind === 'failed') throw continuedResult.error
    if (continuedResult.kind === 'cancelled') throw new Error(`History turn-end wait cancelled for ${sessionId}`)
    expect(continuedResult.sessionId).toBe(sessionId)
    const afterStreamAnchorTop = await anchorHandle!.evaluate((element) => {
      if (!element.isConnected)
        throw new Error('The historical scroll anchor was replaced after releasing stream deltas')
      return element.getBoundingClientRect().top
    })
    const historyRenderAfter = await page.evaluate(
      (key) => window.__DSH_ACP_RENDER_COUNTS__?.[key] ?? 0,
      historicalKey!,
    )
    expect(historyRenderAfter).toBe(historyRenderBefore)
    expect(Math.abs(afterStreamAnchorTop - whileReadingAnchorTop)).toBeLessThanOrEqual(2)
    const historyScroll = {
      afterSendAnchorTop,
      whileReadingAnchorTop,
      afterStreamAnchorTop,
      renderBefore: historyRenderBefore,
      renderAfter: historyRenderAfter,
    }
    const historyRecord = { ...artifacts, events: allEvents.slice(eventOffset), earlyRenderCounts, historyScroll }
    await capture('continued')
    reportPhase(turnCount + 1, 'history-continuation-reload')
    await page.reload()
    await expect.poll(() => conversation.count(), { timeout: 30_000 }).toBe(1)
    await expect.poll(() => conversation.getAttribute('data-conversation-session'), { timeout: 30_000 }).toBe(sessionId)
    await conversation
      .getByText(`LONG_FLOW_${String(turnCount + 1).padStart(3, '0')}_DONE`, { exact: false })
      .last()
      .waitFor({ timeout: 30_000 })
    await capture('reloaded')
    await page.evaluate(() => window.__LONG_FLOW_METRICS__?.observer?.disconnect())
    return { ...historyRecord, limitations, snapshots }
  }
})
