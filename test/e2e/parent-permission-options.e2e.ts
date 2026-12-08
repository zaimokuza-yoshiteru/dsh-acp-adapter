import { isDirectChild, treeRoots } from './subagent-tree.ts'
/** Published Loader + real ACP subprocess + native browser UI; no model credentials. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { SubagentActivation } from '@deepseek-ai/dsh-subagent'
import type { AcpNativeUserQuestionService } from '../../src/domain/policy/elicitation.ts'
import type { Locator } from 'playwright'
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import { PARENT_PERMISSION_OPTIONS, parentPermissionMarker } from '../mock-agent/parent-permission-options-turn.ts'
import { launchAdapterWorld, root } from './scaffold.ts'
import { launchBrowser, newEnglishPage } from './browser.ts'
import { required } from './required.ts'
import { acpPermissionAudit } from './acp-permission-audit.ts'
import { dockSessionBeside, openSessionPanel } from './session-panel.ts'

const before = process.env.DSH_E2E_PARENT_APPROVAL_BASELINE === '1'
const directory =
  process.env.DSH_E2E_PARENT_APPROVAL_EVIDENCE_DIRECTORY ??
  process.env.DSH_E2E_EVIDENCE_DIR ??
  join(root, '.local/parent-approval-20261021', before ? 'before' : 'after')
mkdirSync(directory, { recursive: true })

class NativeParent extends LlmAdapter {
  constructor(
    private readonly beforeStream: (request: GenerateOptions) => Promise<void>,
    private readonly locale: 'en' | 'zh',
  ) {
    super()
  }
  providerInfo(id: string) {
    return { id, name: 'Parent permission control' }
  }
  async listModels(provider: string) {
    return [{ provider, id: 'fixture', name: 'Fixture' }]
  }
  async *stream(request: GenerateOptions): ReturnType<LlmAdapter['stream']> {
    if (request.purpose === undefined) await this.beforeStream(request)
    const text =
      this.locale === 'zh'
        ? '评审工作区已准备好。子 Agent 会在这里请求批准受限操作。'
        : 'The review workspace is ready. Child Agents will request approval here before restricted operations.'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function fixture(parentKind: 'native' | 'acp' = 'native', locale: 'en' | 'zh' = 'en') {
  const host = await launchAdapterWorld({
    adapterDirectory: process.env.DSH_E2E_ADAPTER_DIRECTORY ?? root,
  })
  const browser = await launchBrowser({ headless: true })
  const page = await newEnglishPage(browser)
  await page.setViewportSize({ width: 1600, height: 1000 })
  page.setDefaultTimeout(15_000)
  const activations: SubagentActivation[] = []
  const children: Agent[] = []
  const holdMiddle = Promise.withResolvers<void>()
  const ownQuestionStarted = Promise.withResolvers<void>()
  const ownAnswers: unknown[] = []
  const questions: { agentId: string | undefined; questions: unknown }[] = []
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  const log = join(host.workspaceCwd, 'parent-permission-wire.log')
  let askOwnQuestion = false
  let delayAnswer: ((questionText: string) => Promise<void>) | undefined
  const service = host.ctx.get('userQuestions') as AcpNativeUserQuestionService
  const originalAsk = service.ask.bind(service)
  vi.spyOn(service, 'ask').mockImplementation(async (request) => {
    questions.push({
      agentId: host.ctx.agents.list().find((agent) => agent === request.agent)?.id,
      questions: request.questions,
    })
    const answer = await originalAsk(request)
    await delayAnswer?.(JSON.stringify(request.questions))
    return answer
  })
  try {
    await host.ctx.settings.replace('locale', { preference: 'en' })
    await host.ctx.settings.replace('dsh-acp-adapter', {
      delegationInteraction: 'interactive',
      agents: {
        'parent-options': {
          name: 'Parent permission fixture',
          command: process.execPath,
          args: [join(root, 'test/mock-agent/mock-agent.ts')],
          env: {
            HOME: host.workspaceCwd,
            MOCK_SCENARIO: 'regression',
            MOCK_PROFILE: 'devin',
            MOCK_MCP_HTTP: '1',
            MOCK_LOG: log,
          },
        },
      },
    })
    await vi.waitFor(() =>
      expect(host.ctx.llm.listProviders().some((provider) => provider.id === 'acp-parent-options')).toBe(true),
    )
    host.ctx.effect(() =>
      host.ctx.llm.registerAdapter(
        ['parent-native'],
        new NativeParent(async (request) => {
          if (JSON.stringify(request.messages).includes('E2E_HOLD_NATIVE_MIDDLE')) {
            const signal = required(request.signal)
            await Promise.race([
              holdMiddle.promise,
              new Promise<void>((resolve) => {
                if (signal.aborted) resolve()
                else signal.addEventListener('abort', () => resolve(), { once: true })
              }),
            ])
          } else if (askOwnQuestion) {
            askOwnQuestion = false
            const owner = required(host.ctx.agents.get(required(request.sessionId)))
            const answer = service.ask({
              agent: owner,
              questions: [
                {
                  id: 'parent-own-question',
                  question: 'PARENT_OWN_QUESTION',
                  options: [{ label: 'PARENT_ONLY_ALPHA' }, { label: 'PARENT_ONLY_BETA' }],
                },
              ],
              signal: request.signal,
            })
            ownQuestionStarted.resolve()
            ownAnswers.push(await answer)
          }
        }, locale),
      ),
    )
    await host.ctx.agentDefaultModel.saveSelection({
      provider: parentKind === 'native' ? 'parent-native' : 'acp-parent-options',
      model: parentKind === 'native' ? 'fixture' : 'mock-model-a',
    })
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspace(page, host.workspaceCwd)
    await host.ctx.settings.replace('locale', { preference: locale })
    await writeComposerDraft(
      page,
      page.locator('[data-composer-input]').first(),
      parentKind === 'acp'
        ? 'E2E_MESSAGE'
        : locale === 'zh'
          ? '请让子 Agent 检查工作区，涉及受限操作时在当前页面请求审批。'
          : 'Have the child Agents review this workspace and request approval here for restricted operations.',
    )
    const ready = host.whenTurnSettled(30_000)
    await page.getByRole('button', { name: locale === 'zh' ? '发送消息' : 'Send message', exact: true }).click()
    const parent = required(host.ctx.agents.get(await ready))
    expect(host.ctx.agentTeams.isEnabled(parent)).toBe(false)
    const url = page.url()
    const marker = (key: string) => join(required(parent.session.header.cwd), parentPermissionMarker(key))
    const effects = (key: string): { key: string; sessionId: string; optionId: string }[] =>
      existsSync(marker(key))
        ? readFileSync(marker(key), 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : []
    const spawn = async (key: string, owner = parent, native = false) => {
      const name = native ? 'review-parent' : `permission-${key}`
      const activation = await host.ctx.subagents.startActivation({
        provider: 'spawn',
        name,
        label: native ? 'Nested direct parent' : `Permission worker ${key}`,
        delivery: 'caller',
        parent: owner,
        prompt: [{ type: 'text', text: native ? 'E2E_HOLD_NATIVE_MIDDLE' : `E2E_PARENT_PERMISSION_OPTIONS:${key}` }],
        agentOptions: {
          provider: native ? 'parent-native' : 'acp-parent-options',
          model: native ? 'fixture' : 'mock-model-a',
        },
        signal: new AbortController().signal,
      })
      activations.push(activation)
      const child = required(host.ctx.agents.get(activation.childId))
      const parentName = host.ctx.subagents.namesOf(owner).self
      expect(host.ctx.subagents.namesOf(child).self).toBe(parentName === 'lead' ? name : `${parentName}/${name}`)
      children.push(child)
      return { activation, child }
    }
    const card = (key: string): Locator =>
      page.locator('section[data-question-key]').filter({ hasText: parentPermissionMarker(key) })
    const save = async (name: string, details: unknown = {}) => {
      await page.screenshot({ path: join(directory, `${name}.png`), fullPage: true, animations: 'disabled' })
      writeFileSync(
        join(directory, `${name}.json`),
        JSON.stringify(
          {
            baseline: before,
            viewport: page.viewportSize(),
            parentKind,
            locale,
            parentId: parent.id,
            details,
            questions,
            asked: acpPermissionAudit(host, 'asked'),
            decided: acpPermissionAudit(host, 'decided'),
            children: children.map((child) => ({
              id: child.id,
              parentId: child.session.header.parentSession,
              nativePolicy: host.ctx.approval.overrideOf(child.session),
            })),
            wire: existsSync(log) ? readFileSync(log, 'utf8') : '',
            errors,
          },
          null,
          2,
        ),
      )
    }
    const close = async () => {
      holdMiddle.resolve()
      for (const child of children) child.cancel({ kind: 'user' })
      parent.cancel({ kind: 'user' })
      const outcomes = await Promise.allSettled([...activations].reverse().map((activation) => activation.dispose()))
      try {
        await browser.close()
      } finally {
        await host.close()
      }
      const failed = outcomes.find((outcome) => outcome.status === 'rejected')
      if (failed?.status === 'rejected') throw failed.reason
    }
    return {
      ...host,
      parent,
      browser,
      page,
      url,
      card,
      spawn,
      marker,
      effects,
      save,
      close,
      questions,
      ownAnswers,
      errors,
      locale,
      detailsLabel: locale === 'zh' ? '请求详情' : 'Request details',
      submitLabel: locale === 'zh' ? '提交选择' : 'Submit',
      delayAnswer: (callback: typeof delayAnswer) => {
        delayAnswer = callback
      },
      async startOwnQuestion() {
        askOwnQuestion = true
        parent.followup(
          createUserMessage({ content: [{ type: 'text', text: 'E2E_PARENT_OWN_QUESTION' }], source: { kind: 'user' } }),
        )
        await ownQuestionStarted.promise
      },
    }
  } catch (error) {
    holdMiddle.resolve()
    await browser.close()
    await host.close()
    throw error
  }
}

type World = Awaited<ReturnType<typeof fixture>>

async function finish(world: World, label: string) {
  try {
    await world.save(`${label}-final`)
  } finally {
    await world.close()
  }
}

async function assertChoices(
  world: World,
  key: string,
  child: Agent,
  expectedOperation = `write ${parentPermissionMarker(key)}`,
) {
  const card = world.card(key)
  await card.getByRole('radio', { name: 'Allow', exact: true }).waitFor()
  expect(await card.getByRole('radio').count()).toBe(PARENT_PERMISSION_OPTIONS.length)
  for (const option of PARENT_PERMISSION_OPTIONS)
    expect(await card.getByRole('radio', { name: option.name, exact: true }).count()).toBe(1)
  const source = await card.locator('[data-question-source]').innerText()
  expect(world.ctx.subagents.rootOf(child)).toBe(world.parent)
  const childName = required(world.ctx.subagents.namesOf(child).self.split('/').at(-1))
  expect(childName).toBe(`permission-${key}`)
  expect(source).toContain(child.id.slice(0, 8))
  expect(source).toContain(`${childName} · ${child.id.slice(0, 8)}`)
  expect(await card.locator('[data-question-operation]').innerText()).toContain(expectedOperation)
  expect(world.effects(key)).toEqual([])
  expect(world.ctx.approval.overrideOf(child.session)).toBe('never')
  await expect
    .poll(() =>
      card.evaluate((element) => {
        const box = element.getBoundingClientRect()
        return (
          box.x >= 0 &&
          box.y >= 0 &&
          box.right <= window.innerWidth + 1 &&
          box.bottom <= window.innerHeight + 1 &&
          element.scrollWidth <= element.clientWidth
        )
      }),
    )
    .toBe(true)
  return card
}

async function choose(world: World, key: string, optionId: string) {
  const option = required(PARENT_PERMISSION_OPTIONS.find((entry) => entry.optionId === optionId))
  const card = world.card(key)
  await card.getByRole('radio', { name: option.name, exact: true }).click()
  await card.getByRole('button', { name: world.submitLabel, exact: true }).click()
}

async function assertCardInsets(card: Locator) {
  const insets = await card.evaluate((element) => {
    const bounds = element.getBoundingClientRect()
    const rect = (selector: string) => element.querySelector(selector)!.getBoundingClientRect()
    const submit = rect('footer button:last-child')
    const lastOption = rect('[role="radio"]:last-child')
    const body = rect('[data-question-scroll]')
    return {
      title: rect('[data-question-operation]').left - bounds.left,
      option: rect('[role="radio"] span').left - bounds.left,
      end: bounds.right - submit.right,
      bottom: bounds.bottom - submit.bottom,
      footerGap: submit.top - Math.min(body.bottom, lastOption.bottom),
    }
  })
  expect(Math.abs(insets.title - insets.option)).toBeLessThanOrEqual(1)
  expect(Math.abs(insets.title - insets.end)).toBeLessThanOrEqual(1)
  expect(insets.end).toBeGreaterThanOrEqual(16)
  expect(insets.bottom).toBeGreaterThanOrEqual(16)
  expect(insets.footerGap).toBeGreaterThanOrEqual(8)
  expect(insets.footerGap).toBeLessThanOrEqual(24)
}

/** The initial approval view must show the operation and every choice together, without a screenshot-only scroll. */
async function saveOptions(world: World, key: string, name: string) {
  const card = world.card(key)
  expect(await card.getByRole('button', { name: world.detailsLabel, exact: true }).getAttribute('aria-expanded')).toBe(
    'false',
  )
  expect(await card.locator('[data-question-detail]').count()).toBe(0)
  await expect
    .poll(() =>
      card.evaluate((element) => {
        const body = element.querySelector('[data-question-scroll]')!
        const scroll = body.getBoundingClientRect()
        const header = element.querySelector('[data-question-scope]')!
        const headerBox = header.getBoundingClientRect()
        const operation = element.querySelector('[data-question-operation]')!.getBoundingClientRect()
        const options = [...element.querySelectorAll('[role="radio"]')]
        return (
          body.scrollTop === 0 &&
          header.scrollHeight <= header.clientHeight + 1 &&
          operation.top >= headerBox.top - 1 &&
          operation.bottom <= headerBox.bottom + 1 &&
          options.length === 7 &&
          options.every((option) => {
            const box = option.getBoundingClientRect()
            return (
              box.top >= scroll.top - 1 &&
              box.bottom <= scroll.bottom + 1 &&
              box.left >= scroll.left - 1 &&
              box.right <= scroll.right + 1
            )
          })
        )
      }),
    )
    .toBe(true)
  await world.save(name, {
    defaultView: true,
    operation: await card.locator('[data-question-operation]').innerText(),
    optionIds: PARENT_PERMISSION_OPTIONS.map((option) => option.optionId),
  })
}

async function inspectDetails(world: World, key: string, children: Agent[], name: string) {
  const card = world.card(key)
  const details = card.getByRole('button', { name: world.detailsLabel, exact: true })
  const chosen = card.getByRole('radio', { name: 'Allow', exact: true })
  await chosen.click()
  await details.click()
  expect(await details.getAttribute('aria-expanded')).toBe('true')
  const raw = card.locator('[data-question-detail]')
  const text = await raw.innerText()
  for (const child of children) expect(text).toContain(child.id)
  expect(text).toContain(required(world.parent.session.header.cwd))
  expect(text).toContain('"cwd"')
  expect(text).toContain('"locations"')
  expect(text).toContain(parentPermissionMarker(key))
  expect(await chosen.getAttribute('aria-checked')).toBe('true')
  const readability = await raw
    .locator('pre')
    .first()
    .evaluate((element) => {
      const style = getComputedStyle(element)
      const rgb = (value: string) =>
        value
          .match(/[\d.]+/g)!
          .slice(0, 3)
          .map(Number)
      const luminance = (value: string) =>
        rgb(value)
          .map((channel) => {
            const normalized = channel / 255
            return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4
          })
          .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index]!, 0)
      const foreground = luminance(style.color)
      const background = luminance(style.backgroundColor)
      return {
        color: style.color,
        background: style.backgroundColor,
        fontSize: style.fontSize,
        contrast: (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05),
      }
    })
  expect(readability.contrast).toBeGreaterThanOrEqual(4.5)
  expect(parseFloat(readability.fontSize)).toBeGreaterThanOrEqual(13)
  await world.save(`${name}-expanded-wide`, { readability })
  await card.getByRole('radio', { name: 'Reject', exact: true }).scrollIntoViewIfNeeded()
  expect(
    await raw.evaluate((element) => {
      const banners = [...element.querySelectorAll('[data-code-block-banner]')]
      return (
        banners.length > 0 && banners.every((banner) => getComputedStyle(banner.parentElement!).position !== 'sticky')
      )
    }),
  ).toBe(true)
  await world.save(`${name}-expanded-scrolled-wide`)
  await details.click()
  expect(await details.getAttribute('aria-expanded')).toBe('false')
  expect(await raw.count()).toBe(0)
  expect(await chosen.getAttribute('aria-checked')).toBe('true')
  expect(world.effects(key)).toEqual([])
  expect(acpPermissionAudit(world, 'decided')).toHaveLength(0)
}

async function inspectNarrowAccess(world: World, key: string) {
  const card = world.card(key)
  const chosen = card.getByRole('radio', { name: 'Allow', exact: true })
  await chosen.focus()
  await world.page.setViewportSize({ width: 390, height: 844 })
  // The Host collapses the sidebar after resizing. Measure the conversation once it has its mobile width.
  await world.page.locator('[data-sidebar-collapsed="true"]').waitFor()
  await vi.waitFor(() => assertCardInsets(card))
  await card.screenshot({ path: join(directory, `${key}-card-390.png`), animations: 'disabled' })
  expect(await chosen.evaluate((element) => document.activeElement === element)).toBe(true)
  expect(await chosen.getAttribute('aria-checked')).toBe('true')
  expect(await card.locator('[data-question-operation]').innerText()).toContain(`write ${parentPermissionMarker(key)}`)
  for (const option of PARENT_PERMISSION_OPTIONS) {
    const radio = card.getByRole('radio', { name: option.name, exact: true })
    await radio.scrollIntoViewIfNeeded()
    expect(
      await radio.evaluate((element) => {
        const box = element.getBoundingClientRect()
        const viewport = element.closest('[data-question-scroll]')!.getBoundingClientRect()
        return (
          box.top >= viewport.top - 1 && box.bottom <= viewport.bottom + 1 && box.left >= 0 && box.right <= innerWidth
        )
      }),
    ).toBe(true)
  }
  expect(await card.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
  expect(await world.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  const submit = card.getByRole('button', { name: world.submitLabel, exact: true })
  expect(await submit.isEnabled()).toBe(true)
  expect(
    await submit.evaluate((element) => {
      const box = element.getBoundingClientRect()
      return box.top >= 0 && box.bottom <= innerHeight && box.left >= 0 && box.right <= innerWidth
    }),
  ).toBe(true)
  await chosen.focus()
  await world.page.setViewportSize({ width: 1600, height: 1000 })
  expect(await chosen.evaluate((element) => document.activeElement === element)).toBe(true)
  expect(await chosen.getAttribute('aria-checked')).toBe('true')
  expect(world.effects(key)).toEqual([])
}

async function assertOldBoundary(world: World, activation: SubagentActivation, key: string) {
  await activation.result
  const decision = acpPermissionAudit(world, 'decided').find((entry) => entry.data.toolCallId === `parent-scope-${key}`)
  expect(decision?.data).toMatchObject({ outcome: 'cancelled', note: 'delegated-question-unavailable' })
  expect(world.effects(key)).toEqual([])
  expect(await world.card(key).count()).toBe(0)
}

it.each([
  { parentKind: 'native', locale: 'en' },
  { parentKind: 'acp', locale: 'en' },
  { parentKind: 'native', locale: 'zh' },
] as const)(
  'preserves seven child permission options on the $parentKind parent page in $locale across refresh',
  async ({ parentKind, locale }) => {
    const world = await fixture(parentKind, locale)
    const key = `seven-${parentKind}${locale === 'zh' ? '-zh' : ''}`
    try {
      const { activation, child } = await world.spawn(key)
      if (before) {
        await assertOldBoundary(world, activation, key)
        await world.save(key)
        return
      }
      const card = await assertChoices(world, key, child)
      expect(await world.ctx.approval.request({ agent: child, toolName: 'E2E_NATIVE_POLICY_CHECK' })).toBe('rejected')
      expect(acpPermissionAudit(world, 'asked')).toHaveLength(1)
      expect(acpPermissionAudit(world, 'decided')).toHaveLength(0)
      for (const theme of ['light', 'dark']) {
        await world.ctx.settings.replace('ui-theme', { preference: theme })
        await expect.poll(() => world.page.evaluate(() => document.documentElement.style.colorScheme)).toBe(theme)
        await assertCardInsets(card)
        await card.screenshot({ path: join(directory, `${key}-${theme}-card-wide.png`), animations: 'disabled' })
        await world.save(`${key}-${theme}-wide`)
        await saveOptions(world, key, `${key}-${theme}-options-wide`)
      }
      for (const theme of ['dark', 'light']) {
        await world.ctx.settings.replace('ui-theme', { preference: theme })
        await expect.poll(() => world.page.evaluate(() => document.documentElement.style.colorScheme)).toBe(theme)
        await inspectDetails(world, key, [child], `${key}-${theme}`)
      }
      await inspectNarrowAccess(world, key)
      await world.page.reload()
      const refreshed = await assertChoices(world, key, child)
      expect(await refreshed.getByRole('radio', { name: 'Allow', exact: true }).getAttribute('aria-checked')).toBe(
        'true',
      )
      expect(acpPermissionAudit(world, 'asked')).toHaveLength(1)
      expect(acpPermissionAudit(world, 'decided')).toHaveLength(0)
      await saveOptions(world, key, `${key}-selected-refreshed-wide`)
      const optionId = parentKind === 'native' ? 'allow_once' : 'allow_session'
      await choose(world, key, optionId)
      expect((await activation.result).stopReason).toBe('completed')
      expect(world.effects(key)).toEqual([
        { key, sessionId: required(acpPermissionAudit(world, 'asked')[0]).data.agentSessionId, optionId },
      ])
      expect(acpPermissionAudit(world, 'decided')).toHaveLength(1)
      expect(acpPermissionAudit(world, 'decided')[0]).toMatchObject({
        sessionId: child.id,
        data: { outcome: 'selected', optionId },
      })
      expect(world.ctx.approval.overrideOf(child.session)).toBe('never')
      expect(world.page.url()).toBe(world.url)
      expect(world.errors).toEqual([])
      await world.save(`${key}-completed`, { effects: world.effects(key) })
    } finally {
      await finish(world, key)
    }
  },
  90_000,
)

it.each([
  { shape: 'file-write', locale: 'en' },
  { shape: 'file-write', locale: 'zh' },
  { shape: 'long-scope', locale: 'en' },
] as const)(
  'keeps the complete $shape operation available before choosing an authorization scope in $locale',
  async ({ shape, locale }) => {
    const world = await fixture('native', locale)
    const key = `${shape}-review-${locale}`
    try {
      const { activation, child } = await world.spawn(key)
      if (before) {
        await assertOldBoundary(world, activation, key)
        await world.save(`${key}-baseline`)
        return
      }
      const card = await assertChoices(world, key, child, parentPermissionMarker(key))
      const operation = card.locator('[data-question-operation]')
      const text = await operation.innerText()
      const details = card.getByRole('button', { name: world.detailsLabel, exact: true })
      expect(await details.getAttribute('aria-expanded')).toBe('false')
      expect(await card.locator('[data-question-detail]').count()).toBe(0)
      expect(text).toContain(world.marker(key))
      if (shape === 'file-write') {
        expect(text.split('\n')[0]).toBe(locale === 'zh' ? '编辑文件' : 'Edit file')
        expect(text).toContain(locale === 'zh' ? '内容 (120 行)' : 'Content (120 lines)')
        expect(text).toContain(`${locale === 'zh' ? '文件路径' : 'File path'}: ${world.marker(key)}`)
        expect(text).toContain('review line 1')
        expect(text).toContain(locale === 'zh' ? '如果文件已存在，将覆盖原文件。' : 'Overwrite the file if it exists.')
        expect(text).not.toContain('"overwrite"')
        expect(text).not.toContain('review line 120')
        for (const width of [1600, 390]) {
          await world.page.setViewportSize({ width, height: width === 390 ? 844 : 1000 })
          if (width === 390) await world.page.locator('[data-sidebar-collapsed="true"]').waitFor()
          await details.click({ trial: true })
          await world.save(`${key}-folded-${width}`)
          await details.click()
          const detail = card.locator('[data-question-detail]')
          await detail.waitFor()
          const expanded = await detail.innerText()
          expect(expanded.split('review line 120')).toHaveLength(2)
          expect(expanded).toContain('"overwrite": true')
          expect(await world.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
          await world.save(`${key}-expanded-${width}`)
          await details.click()
        }
      } else {
        expect(text).toContain('review-permission-context '.repeat(120))
        expect(text).toContain('ACP_LONG_COMMAND_END')
        expect(text).toContain('"additionalPermissions"')
        expect(text).toContain('"filesystem"')
        expect(text).toContain('ASK_BEFORE_SCOPE_EXPANSION')
        expect(text).toContain('review.example.invalid')
        expect(text).toContain('REQUIRES_OPERATOR_REVIEW_AT_END')
        expect(text).not.toContain('…')
        expect(
          await card
            .locator('[data-question-scope]')
            .evaluate((element) => element.scrollHeight > element.clientHeight),
        ).toBe(true)
        await world.save(`${key}-default-wide`)
        for (const [name, needle] of [
          ['command-end', 'ACP_LONG_COMMAND_END'],
          ['scope-end', 'REQUIRES_OPERATOR_REVIEW_AT_END'],
        ]) {
          const target = required(needle)
          await operation.evaluate((element, needle) => {
            const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
            let node: Node | null
            while ((node = walker.nextNode()) !== null) {
              const offset = node.textContent!.indexOf(needle)
              if (offset < 0) continue
              const range = document.createRange()
              range.setStart(node, offset)
              range.setEnd(node, offset + needle.length)
              const header = element.closest('[data-question-scope]')!
              const target = range.getBoundingClientRect()
              header.scrollTop += target.top - header.getBoundingClientRect().top - header.clientHeight / 2
              return
            }
            throw new Error(`Operation text is missing: ${needle}`)
          }, target)
          expect(
            await operation.evaluate((element, needle) => {
              const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
              let node: Node | null
              while ((node = walker.nextNode()) !== null) {
                const offset = node.textContent!.indexOf(needle)
                if (offset < 0) continue
                const range = document.createRange()
                range.setStart(node, offset)
                range.setEnd(node, offset + needle.length)
                const target = range.getBoundingClientRect()
                const header = element.closest('[data-question-scope]')!.getBoundingClientRect()
                return (
                  target.top >= header.top &&
                  target.bottom <= header.bottom &&
                  target.left >= 0 &&
                  target.right <= innerWidth
                )
              }
              return false
            }, target),
          ).toBe(true)
          await world.save(`${key}-${name}-wide`)
        }
      }
      expect(world.effects(key)).toEqual([])
      expect(acpPermissionAudit(world, 'decided')).toHaveLength(0)
      await choose(world, key, 'reject_once')
      await activation.result
      expect(world.effects(key)).toEqual([])
      expect(acpPermissionAudit(world, 'decided')).toMatchObject([
        { sessionId: child.id, data: { outcome: 'selected', optionId: 'reject_once' } },
      ])
      expect(world.ctx.approval.overrideOf(child.session)).toBe('never')
      expect(world.errors).toEqual([])
    } finally {
      await finish(world, key)
    }
  },
  90_000,
)

it('tracks ordinary child approvals on the native parent through withdrawal and opens the original request without answering', async () => {
  const world = await fixture('native', 'zh')
  const { page } = world
  const panel = page.locator('[data-acp-child-approvals]')
  try {
    await page.setViewportSize({ width: 1440, height: 900 })
    const notes = await world.spawn('binary-notes')
    const summary = await world.spawn('binary-summary')
    await panel.getByText('2 项待审批', { exact: true }).waitFor()
    const noteFacts = panel.locator('[data-team-approval-reason]').filter({ hasText: 'binary-notes' })
    const noteText = await noteFacts.innerText()
    expect(noteText).toContain('write parent-permission-binary-notes.jsonl')
    expect(noteText).not.toMatch(/"(?:rawInput|locations|command|cwd|path)"\s*:|本次允许:\s*Allow/)
    expect(await page.locator('[data-sidebar-chat]:visible').count()).toBe(0)
    await world.save('parent-expanded-zh')
    await panel.getByRole('button', { name: '收起', exact: true }).click()
    await panel.getByRole('button', { name: '展开', exact: true }).waitFor()
    expect(await panel.getByRole('button', { name: '全部允许', exact: true }).count()).toBe(0)
    await world.save('parent-collapsed-zh')

    notes.child.cancel({ kind: 'user' })
    await notes.activation.result
    await panel.getByText('1 项待审批', { exact: true }).waitFor()
    const open = panel.getByRole('button', { name: /^查看请求 · / })
    await open.waitFor()
    await world.save('parent-withdrawn-zh')
    const beforeNavigation = acpPermissionAudit(world, 'decided').map((entry) => entry.data.requestId)
    await open.focus()
    await page.keyboard.press('Enter')
    const original = page.locator('[data-sidebar-chat]:visible [data-approval-key]')
    await expect
      .poll(() => original.evaluateAll((nodes) => nodes.some((node) => node === document.activeElement)))
      .toBe(true)
    const originalText = await original.innerText()
    expect(originalText).toContain('write parent-permission-binary-summary.jsonl')
    expect(originalText).not.toMatch(/"(?:rawInput|locations|command|cwd|path)"\s*:|本次允许:\s*Allow/)
    expect(originalText).toMatch(/\n工作目录[:：]/)
    expect(world.effects('binary-summary')).toEqual([])
    expect(acpPermissionAudit(world, 'decided').map((entry) => entry.data.requestId)).toEqual(beforeNavigation)
    expect(page.url()).toBe(world.url)
    await world.save('parent-original-card-zh')
    await original.getByRole('button', { name: '拒绝', exact: true }).click()
    await summary.activation.result
    await expect.poll(() => panel.count()).toBe(0)
    expect(world.effects('binary-summary')).toEqual([])
  } finally {
    await world.close()
  }
}, 90_000)

it.skipIf(before)(
  'withdraws a child approval in two owner windows and refocuses the live request from a docked parent after reconnect',
  async () => {
    const world = await fixture()
    const observer = await newEnglishPage(world.browser)
    try {
      observer.setDefaultTimeout(15_000)
      let generation = 0
      const arrivals: { generation: number; child: string; event: string }[] = []
      let disconnect: (() => Promise<void>) | undefined
      // Forward every real frame. Drop only this owner's physical Gateway connection once.
      await observer.routeWebSocket(/\/api\/remote\.mux(?:\?|$)/, (client) => {
        const server = client.connectToServer()
        const current = ++generation
        server.onMessage((message) => {
          client.send(message)
          if (typeof message !== 'string') return
          const frame = JSON.parse(message)
          const event = frame.value
          if (frame.type === 'item' && event?.type === 'waterfall' && event.event === 'approval/request')
            arrivals.push({ generation: current, child: event.agentId, event: event.eventId })
        })
        disconnect = async () => {
          await Promise.all([client.close({ code: 1000 }), server.close({ code: 1000 })])
        }
      })
      await observer.goto(world.authenticatedUrl)
      await observer.locator(`[data-row-key="session:${world.parent.id}"]`).click()
      await observer.locator(`[data-conversation-session="${world.parent.id}"]:visible`).waitFor()
      await observer.getByRole('button', { name: 'New session', exact: true }).last().click()
      const main = observer.locator('[data-conversation-session]:visible').first()
      await expect.poll(() => main.getAttribute('data-conversation-session')).not.toBe(world.parent.id)
      const mainId = required(await main.getAttribute('data-conversation-session'))
      const parentPane = await dockSessionBeside(observer, world.parent.id)
      const cards = [
        world.page.locator(`[data-conversation-session="${world.parent.id}"] [data-acp-child-approvals]`),
        parentPane.locator('[data-acp-child-approvals]'),
      ]
      const previous = await world.spawn('binary-old')
      const stale = await Promise.all(
        cards.map(async (card) => {
          const allow = card.getByRole('button', { name: 'Allow once', exact: true })
          await allow.waitFor()
          return required(await allow.elementHandle())
        }),
      )
      // The regular member-catalog action belongs to the user. Visiting its
      // approval and subsequently looking at a new one must preserve that tab.
      const catalog = await openSessionPanel(world.page)
      const memberRow = catalog.getByRole('treeitem', { name: /^Permission worker binary-old\b/ })
      await memberRow.getByRole('button', { name: /sidebar/i }).click()
      const manualTitle = world.page
        .getByRole('tab')
        .filter({ has: world.page.getByText('Permission worker binary-old', { exact: true }) })
      await manualTitle.waitFor()
      const manualTabId = required(await manualTitle.getAttribute('data-dockkit-tab'))
      const parentChat = world.page.locator(`[data-conversation-session="${world.parent.id}"]:visible`)
      const dock = world.page.locator('[data-sidebar-right-open]')
      // The new tab mounts before DSH finishes narrowing the parent. Clicking
      // a moving button can make Playwright scroll the clipped parent sideways.
      await expect
        .poll(
          async () => {
            const [chat, side] = await Promise.all([parentChat.boundingBox(), dock.boundingBox()])
            return chat !== null && side !== null && Math.abs(chat.x + chat.width - side.x) <= 1
          },
          { timeout: 5_000 },
        )
        .toBe(true)
      const oldOriginal = world.page.locator(
        `[data-sidebar-chat] [data-conversation-session="${previous.child.id}"] [data-approval-key]`,
      )
      await cards[0]!.getByRole('button', { name: /^View request · / }).click()
      await expect.poll(() => oldOriginal.evaluate((node) => node === document.activeElement)).toBe(true)
      expect(acpPermissionAudit(world, 'decided')).toHaveLength(0)
      previous.child.cancel({ kind: 'user' })
      await previous.activation.result
      for (const card of cards) await card.waitFor({ state: 'detached' })

      const next = await world.spawn('binary-next')
      for (const card of cards) await card.getByText('1 approval', { exact: true }).waitFor()
      // Retained DOM handles refer to the withdrawn buttons, even though both windows
      // now have a new Allow once in the same place.
      for (const button of stale) {
        expect(await button.evaluate((node) => node.isConnected)).toBe(false)
        await button.evaluate((node) => (node as HTMLButtonElement).click())
        await button.dispose()
      }
      const decided = () => acpPermissionAudit(world, 'decided')
      expect(decided()).toMatchObject([{ sessionId: previous.child.id, data: { outcome: 'cancelled' } }])
      await cards[0]!.getByRole('button', { name: /^View request · / }).click()
      const nextOriginal = world.page.locator(
        `[data-sidebar-chat] [data-conversation-session="${next.child.id}"] [data-approval-key]`,
      )
      await expect.poll(() => nextOriginal.evaluate((node) => node === document.activeElement)).toBe(true)
      expect(await manualTitle.getAttribute('data-dockkit-tab')).toBe(manualTabId)
      expect(await observer.locator(`[data-sidebar-chat] [data-conversation-session="${next.child.id}"]`).count()).toBe(
        0,
      )
      expect(decided()).toHaveLength(1)
      const navRow = world.page.locator(`[data-row-key="session:${world.parent.id}"]`)
      const [navBox, cardBox] = await Promise.all([navRow.boundingBox(), cards[0]!.boundingBox()])
      expect(required(cardBox).x).toBeGreaterThanOrEqual(required(navBox).x + required(navBox).width)
      await world.save('parent-user-tab-with-approval-preview')
      const sideCard = cards[1]!
      await sideCard.getByRole('button', { name: 'Collapse', exact: true }).click()
      const expand = sideCard.getByRole('button', { name: 'Expand', exact: true })
      await expand.waitFor()
      const oldGeneration = generation
      const originalEvent = required(arrivals.find((entry) => entry.child === next.child.id)).event
      await required(disconnect)()
      await expect
        .poll(
          () =>
            arrivals.some(
              (entry) =>
                entry.generation > oldGeneration && entry.child === next.child.id && entry.event === originalEvent,
            ),
          { timeout: 20_000 },
        )
        .toBe(true)
      await expand.waitFor()
      expect(acpPermissionAudit(world, 'asked')).toHaveLength(2)
      expect(decided()).toHaveLength(1)
      const visit = sideCard.getByRole('button').filter({ hasText: /^View request$/ })
      await visit.focus()
      await observer.keyboard.press('Enter')
      const original = observer.locator(
        `[data-sidebar-chat] [data-conversation-session="${next.child.id}"] [data-approval-key]:visible`,
      )
      await expect
        .poll(() => original.evaluateAll((nodes) => nodes.some((node) => node === document.activeElement)))
        .toBe(true)
      expect(await main.getAttribute('data-conversation-session')).toBe(mainId)
      expect(await parentPane.isVisible()).toBe(true)
      expect(await original.innerText()).toContain('binary-next')
      expect(decided()).toHaveLength(1)
      await observer
        .getByRole('button', { name: /^(Disconnected|Reconnecting), reconnect now$/ })
        .waitFor({ state: 'hidden' })
      await observer.getByRole('status', { name: 'Connected', exact: true }).waitFor({ state: 'hidden' })
      await observer.screenshot({ path: join(directory, 'parent-two-windows-reconnected.png'), animations: 'disabled' })
      await original.getByRole('button', { name: 'Reject', exact: true }).click()
      await next.activation.result
      for (const card of cards) await card.waitFor({ state: 'detached' })
      const asked = acpPermissionAudit(world, 'asked')
      expect(asked).toHaveLength(2)
      expect(decided()).toMatchObject([
        { sessionId: previous.child.id, data: { requestId: asked[0]!.data.requestId, outcome: 'cancelled' } },
        { sessionId: next.child.id, data: { requestId: asked[1]!.data.requestId, optionId: 'reject_once' } },
      ])
      expect(world.effects('binary-old')).toEqual([])
      expect(world.effects('binary-next')).toEqual([])
    } finally {
      await observer.close()
      await world.close()
    }
  },
  90_000,
)

it('keeps concurrent child decisions separate from a running parent’s own native question', async () => {
  const world = await fixture()
  try {
    await world.startOwnQuestion()
    const own = world.page.locator('[data-question-key]').filter({ hasText: 'PARENT_OWN_QUESTION' })
    await own.getByRole('radio', { name: 'PARENT_ONLY_ALPHA', exact: true }).waitFor()
    expect(world.parent.status).toBe('running')
    const first = await world.spawn('concurrent-a')
    if (!before) await assertChoices(world, 'concurrent-a', first.child)
    const second = await world.spawn('concurrent-b')
    if (before) {
      await assertOldBoundary(world, first.activation, 'concurrent-a')
      await assertOldBoundary(world, second.activation, 'concurrent-b')
    } else {
      await assertChoices(world, 'concurrent-b', second.child)
      expect(acpPermissionAudit(world, 'decided')).toHaveLength(0)
      await world.save('concurrent-three-pending-wide')
      await saveOptions(world, 'concurrent-b', 'concurrent-three-pending-options-wide')
      await choose(world, 'concurrent-b', 'reject_once')
      await second.activation.result
      expect(world.effects('concurrent-a')).toEqual([])
      expect(world.effects('concurrent-b')).toEqual([])
      expect(world.ownAnswers).toEqual([])
      await assertChoices(world, 'concurrent-a', first.child)
      await choose(world, 'concurrent-a', 'allow_once')
      await first.activation.result
      expect(world.effects('concurrent-a')).toHaveLength(1)
      expect(world.ownAnswers).toEqual([])
    }
    await own.getByRole('radio', { name: 'PARENT_ONLY_BETA', exact: true }).click()
    await own.getByRole('radio', { name: 'PARENT_ONLY_BETA', exact: true }).press('Enter')
    await world.parent.whenIdle()
    expect(world.ownAnswers).toMatchObject([
      { answers: [{ id: 'parent-own-question', selected: ['PARENT_ONLY_BETA'] }] },
    ])
    expect(acpPermissionAudit(world, 'decided')).toHaveLength(2)
    expect(world.page.url()).toBe(world.url)
    if (!before) {
      expect(
        acpPermissionAudit(world, 'decided')
          .map((entry) => [entry.sessionId, entry.data.optionId])
          .sort(),
      ).toEqual(
        [
          [first.child.id, 'allow_once'],
          [second.child.id, 'reject_once'],
        ].sort(),
      )
      expect(world.questions.every((entry) => entry.agentId === world.parent.id)).toBe(true)
    }
    await world.save('concurrent-completed', {
      ownAnswers: world.ownAnswers,
      firstEffects: world.effects('concurrent-a'),
      secondEffects: world.effects('concurrent-b'),
    })
  } finally {
    await finish(world, 'concurrent')
  }
}, 90_000)

it('cancels the exact child request before a late native answer returns, without replaying it', async () => {
  const world = await fixture()
  const selected = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  world.delayAnswer(async (text) => {
    if (!text.includes('External ACP marker cancelled')) return
    selected.resolve()
    await release.promise
  })
  try {
    const first = await world.spawn('cancelled')
    if (before) {
      await assertOldBoundary(world, first.activation, 'cancelled')
      await world.save('cancelled-baseline')
      return
    }
    await assertChoices(world, 'cancelled', first.child)
    await choose(world, 'cancelled', 'allow_once')
    await selected.promise
    first.child.cancel({ kind: 'user' })
    expect(world.effects('cancelled')).toEqual([])
    release.resolve()
    await first.activation.result
    expect(acpPermissionAudit(world, 'decided')).toHaveLength(1)
    expect(acpPermissionAudit(world, 'decided')[0]).toMatchObject({
      sessionId: first.child.id,
      data: { outcome: 'cancelled' },
    })
    expect(world.effects('cancelled')).toEqual([])
    const dismissed = await world.spawn('ui-cancel')
    const dismissCard = await assertChoices(world, 'ui-cancel', dismissed.child)
    await dismissCard.getByRole('button', { name: 'Cancel', exact: true }).click()
    await dismissed.activation.result
    expect(world.effects('ui-cancel')).toEqual([])
    expect(
      acpPermissionAudit(world, 'decided').find((entry) => entry.sessionId === dismissed.child.id)?.data.outcome,
    ).toBe('cancelled')
    const next = await world.spawn('after-cancel')
    const nextCard = await assertChoices(world, 'after-cancel', next.child)
    expect(await nextCard.locator('[role="radio"][aria-checked="true"]').count()).toBe(0)
    await world.page.reload()
    await assertChoices(world, 'after-cancel', next.child)
    await choose(world, 'after-cancel', 'allow_once')
    await next.activation.result
    expect(world.effects('cancelled')).toEqual([])
    expect(world.effects('after-cancel')).toHaveLength(1)
    expect(acpPermissionAudit(world, 'asked')).toHaveLength(3)
    expect(acpPermissionAudit(world, 'decided')).toHaveLength(3)
    await world.save('cancelled-late-answer', {
      cancelledEffects: world.effects('cancelled'),
      nextEffects: world.effects('after-cancel'),
    })
  } finally {
    release.resolve()
    await finish(world, 'cancelled')
  }
}, 90_000)

it('presents a nested child at the true root while retaining its direct parent and execution identity', async () => {
  const world = await fixture()
  try {
    const middle = await world.spawn('middle', world.parent, true)
    expect(isDirectChild(world.ctx, middle.child.id, world.parent)).toBe(true)
    const leaf = await world.spawn('nested', middle.child)
    expect(isDirectChild(world.ctx, leaf.child.id, middle.child)).toBe(true)
    expect(treeRoots(world.ctx)).not.toContain(middle.child)
    if (before) {
      await assertOldBoundary(world, leaf.activation, 'nested')
      await world.save('nested-baseline')
      return
    }
    const card = await assertChoices(world, 'nested', leaf.child)
    const source = await card.locator('[data-question-source]').innerText()
    expect(world.ctx.subagents.namesOf(middle.child).self).toBe('review-parent')
    expect(world.ctx.subagents.namesOf(leaf.child).self).toBe('review-parent/permission-nested')
    expect(source).toContain(middle.child.id.slice(0, 8))
    expect(source).toContain(`review-parent · ${middle.child.id.slice(0, 8)}`)
    expect(source.indexOf('review-parent')).toBeLessThan(source.indexOf(' → permission-nested'))
    expect(
      world.questions
        .filter((entry) => JSON.stringify(entry.questions).includes('External ACP marker nested'))
        .map((entry) => entry.agentId),
    ).toEqual([world.parent.id])
    await world.save('nested-source-wide')
    await saveOptions(world, 'nested', 'nested-options-wide')
    await inspectDetails(world, 'nested', [middle.child, leaf.child], 'nested')
    await saveOptions(world, 'nested', 'nested-selected-wide')
    await choose(world, 'nested', 'allow_once')
    await leaf.activation.result
    expect(world.effects('nested')).toHaveLength(1)
    expect(acpPermissionAudit(world, 'decided')[0]).toMatchObject({
      sessionId: leaf.child.id,
      data: { optionId: 'allow_once' },
    })
    expect(world.ctx.approval.overrideOf(leaf.child.session)).toBe('never')
    expect(world.ctx.approval.overrideOf(middle.child.session)).toBe('never')
    expect(world.page.url()).toBe(world.url)
    await world.save('nested-completed')
  } finally {
    await finish(world, 'nested')
  }
}, 90_000)
