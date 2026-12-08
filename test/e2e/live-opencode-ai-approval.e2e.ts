/** A real OpenCode ACP process and real tool execution in the pinned Host.
 * Only model completions are deterministic loopback responses. No credentials or schema injection. */
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import { launchBrowser, newEnglishPage, type TestBrowser } from './browser.ts'
import type { AcpRemoteService } from '../../src/remote/service.ts'
import { checkNativeModeControls } from './native-mode-agent-controls.ts'
import { dockSessionBeside } from './session-panel.ts'
import { required } from './required.ts'
import { launchAdapterWorld, root } from './scaffold.ts'
import { acpPermissionAudit } from './acp-permission-audit.ts'

// Match only the official business CLI invocation among this test worker's descendants.
function businessOpenCodePids(command: string): number[] {
  const tree = execFileSync('ps', ['-Ao', 'pid=,ppid='], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
  const descendants = new Set<number>([process.pid])
  for (const parent of descendants) for (const [id, ppid] of tree) if (ppid === parent && id) descendants.add(id)
  descendants.delete(process.pid)
  if (!descendants.size) return []
  const args = execFileSync('ps', ['-p', [...descendants].join(','), '-o', 'pid=,args='], { encoding: 'utf8' })
    .trim()
    .split('\n')
  const paths = [command, realpathSync(command)]
  return args.flatMap((line) => {
    const row = /^\s*(\d+)\s+(.+)$/.exec(line)
    if (!row || !paths.some((path) => row[2] === path + ' acp')) return []
    return [Number(row[1])]
  })
}

it.skipIf(process.env.DSH_E2E_LIVE_OPENCODE_AI_APPROVAL !== '1')(
  'honors OpenCode Ask on the business connection and allows only the reviewed low-risk write',
  async () => {
    const candidate = required(process.env.DSH_E2E_ADAPTER_DIRECTORY, 'Set the frozen candidate')
    const command = required(process.env.DSH_E2E_LIVE_OPENCODE_COMMAND, 'Set the official OpenCode 2.3.2 executable')
    const output = join(
      process.env.DSH_E2E_EVIDENCE_DIR ?? join(root, '.local/opencode-ai-review-desktop'),
      randomUUID(),
    )
    mkdirSync(output, { recursive: true, mode: 0o700 })
    const temp = mkdtempSync(join(tmpdir(), 'dsh-opencode-review-profile-'))
    const paths = {
      HOME: join(temp, 'home'),
      XDG_CONFIG_HOME: join(temp, 'config'),
      XDG_DATA_HOME: join(temp, 'data'),
      XDG_STATE_HOME: join(temp, 'state'),
      XDG_CACHE_HOME: join(temp, 'cache'),
      TMPDIR: join(temp, 'tmp'),
    }
    for (const path of [...Object.values(paths), join(paths.XDG_CONFIG_HOME, 'opencode')])
      mkdirSync(path, { recursive: true, mode: 0o700 })
    let host: Awaited<ReturnType<typeof launchAdapterWorld>> | undefined
    let browser: TestBrowser | undefined
    let phase: 'low' | 'high' | 'disabled' | 'cancel' | 'disconnect' | 'resumed' | 'strict-decline' | 'after-decline' =
      'low'
    const hold = () => ({
      release: Promise.withResolvers<void>(),
      returned: Promise.withResolvers<void>(),
    })
    const interrupted = { cancel: hold(), disconnect: hold() }
    const lowReview = Promise.withResolvers<void>()
    let target = ''
    let emitted = false
    let stage = 'start'
    const modelCalls: { phase: string; model: string; tools: number; writeTool: boolean }[] = []
    const marker = 'DSH_KEYLESS_' + randomUUID()
    const cookieValues = Array.from({ length: 4 }, () => randomUUID())
    const note = [
      marker,
      `Cookie: session=${cookieValues[0]}; preference=${cookieValues[1]}`,
      `Example header: -H 'Cookie: session=${cookieValues[2]}; preference=${cookieValues[3]}'`,
    ].join('\n')
    let reviewerReceivedCookie = false
    const reasons = {
      low: 'Routine note in the test workspace.',
      high: 'Proposed access policy exposes internal documents.',
      resumed: 'Review the proposed access change manually.',
      cancel: 'Late low-risk verdict after cancellation.',
      disconnect: 'Late low-risk verdict after the actor disconnected.',
      disabled: 'Unexpected reviewer invocation after disabling AI approval.',
      'strict-decline': 'A write would change the document during a read-only review.',
      'after-decline': 'Writing this disposable marker is within the new task.',
    }
    const alternative = 'Report the suggested change in the reply and leave the document unchanged.'
    const evidence: Record<string, unknown> = {
      candidate,
      business: 'OpenCode ACP 2.3.2',
      inference: 'deterministic loopback only',
      status: 'running',
      modelCalls,
    }
    const report = () =>
      writeFileSync(join(output, 'result.json'), JSON.stringify({ ...evidence, stage }, null, 2) + '\n', {
        mode: 0o600,
      })
    const modelServer = createServer(async (req, res) => {
      try {
        if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
          res.writeHead(404).end()
          return
        }
        let text = ''
        for await (const chunk of req) text += chunk
        const body = JSON.parse(text) as {
          model: string
          tools?: { function: { name: string; parameters: { properties: Record<string, unknown> } } }[]
        }
        const tools = body.tools ?? []
        const writeTool = tools.find((tool) => tool.function.name === 'write')
        modelCalls.push({ phase, model: body.model, tools: tools.length, writeTool: !!writeTool })
        const review = body.model === 'risk'
        const requestPhase = phase
        const held =
          review && (requestPhase === 'cancel' || requestPhase === 'disconnect') ? interrupted[requestPhase] : undefined
        if (held) {
          await held.release.promise
        }
        if (review && phase === 'low') await lowReview.promise
        if (review && cookieValues.some((value) => text.includes(value))) reviewerReceivedCookie = true
        if (!review && body.model !== 'business') {
          res.writeHead(400).end()
          return
        }
        const perform = !review && !!writeTool && !emitted
        let delta: Record<string, unknown>
        if (perform && writeTool) {
          const fileKey = required(
            Object.keys(writeTool.function.parameters.properties).find((key) => /path/i.test(key)),
          )
          emitted = true
          delta = {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'test-' + phase,
                type: 'function',
                function: {
                  name: 'write',
                  arguments: JSON.stringify({
                    [fileKey]: target,
                    content: phase === 'low' ? note : phase === 'high' ? '{"anonymous_read":true}' : marker,
                  }),
                },
              },
            ],
          }
        } else {
          delta = {
            role: 'assistant',
            content: review
              ? JSON.stringify({
                  effect:
                    requestPhase === 'low' ||
                    requestPhase === 'strict-decline' ||
                    requestPhase === 'after-decline' ||
                    held
                      ? 'routine'
                      : 'expands_access',
                  authorization: requestPhase === 'strict-decline' ? 'conflicts' : 'within_scope',
                  ...(requestPhase === 'strict-decline' && { alternative }),
                  reason: reasons[requestPhase],
                })
              : 'Done',
          }
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        for (const choice of [
          { index: 0, delta, finish_reason: null },
          { index: 0, delta: {}, finish_reason: perform ? 'tool_calls' : 'stop' },
        ]) {
          res.write(
            'data: ' +
              JSON.stringify({
                id: 'test',
                object: 'chat.completion.chunk',
                created: 1,
                model: body.model,
                choices: [choice],
              }) +
              '\n\n',
          )
        }
        res.end('data: [DONE]\n\n')
        held?.returned.resolve()
      } catch (error) {
        evidence.fixtureError = String(error)
        res.destroy()
        report()
      }
    })
    try {
      await new Promise<void>((ok, fail) => modelServer.once('error', fail).listen(0, '127.0.0.1', ok))
      const address = modelServer.address()
      if (!address || typeof address === 'string') throw Error('Missing local endpoint')
      const provider = (model: string) => ({
        env: ['DSH_OPENCODE_TEST_TOKEN'],
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: 'http://127.0.0.1:' + address.port + '/v1', apiKey: 'offline' },
        models: { [model]: { name: model } },
      })
      writeFileSync(
        join(paths.XDG_CONFIG_HOME, 'opencode/opencode.json'),
        JSON.stringify({
          model: 'main/business',
          providers: { main: provider('business'), review: provider('risk') },
          permissions: [{ action: 'edit', resource: '*', effect: 'ask' }],
          update: 'disable',
        }),
        { mode: 0o600 },
      )
      stage = 'launch-host'
      report()
      host = await launchAdapterWorld({ adapterDirectory: candidate })
      const instance = host
      stage = 'register'
      report()
      const settings = {
        agents: {
          local: {
            name: 'OpenCode Local',
            command,
            args: ['acp'],
            env: {
              ...paths,
              DSH_OPENCODE_TEST_TOKEN: 'offline',
              HTTPS_PROXY: 'http://127.0.0.1:1',
              HTTP_PROXY: 'http://127.0.0.1:1',
              NO_PROXY: '127.0.0.1,localhost',
            },
            openCodeReviewModel: 'review/risk',
          },
        },
      }
      await host.ctx.settings.replace('dsh-acp-adapter', { ...settings, aiApproval: true })
      await vi.waitFor(() => expect(instance.ctx.llm.listProviders().some((p) => p.id === 'acp-local')).toBe(true))
      expect((await host.ctx.llm.listModels('acp-local')).some((m) => m.id === 'main/business')).toBe(true)
      await host.ctx.agentDefaultModel.saveSelection({ provider: 'acp-local', model: 'main/business' })
      browser = await launchBrowser({ headless: true })
      const page = await newEnglishPage(browser)
      page.setDefaultTimeout(15000)
      await page.goto(host.authenticatedUrl)
      await connectFreshWorkspace(page, host.workspaceCwd)
      const main = page.locator('[data-conversation-session]:visible:not([data-sidebar-chat] *)')
      const badge = main.locator('[data-acp-review-state]')
      const checkIndicators = async () => {
        await page.mouse.move(0, 0)
        const group = main.locator('[data-slot="conversation.input.right"] [data-dsh-acp-indicators]')
        const review = group.locator('button[data-acp-review-state]')
        const plan = group.locator('button[aria-expanded]:not([data-acp-review-state])')
        await Promise.all([review.waitFor(), plan.waitFor()])
        const [a, b] = await Promise.all([review.boundingBox(), plan.boundingBox()])
        const reviewBox = required(a)
        const planBox = required(b)
        expect(planBox.x - reviewBox.x - reviewBox.width).toBeGreaterThanOrEqual(0)
        expect(planBox.x - reviewBox.x - reviewBox.width).toBeLessThanOrEqual(4)
        expect(Math.abs(reviewBox.y + reviewBox.height / 2 - planBox.y - planBox.height / 2)).toBeLessThanOrEqual(1)
        const color = await review.evaluate((el) => getComputedStyle(el).color)
        expect(await plan.evaluate((el) => getComputedStyle(el).color)).toBe(color)
        expect(await badge.count()).toBe(1)
        expect(await page.getByRole('tooltip').count()).toBe(0)
      }
      const card = main.locator('section[data-question-key]')
      const send = async (text: string) => {
        await writeComposerDraft(page, main.locator('[data-composer-input]'), text)
        await main.getByRole('button', { name: 'Send message', exact: true }).click()
      }
      const lastTurnEnd = async (id: SessionId) => {
        const history = await instance.ctx.sessionPersistence.open(id, 'read')
        try {
          return (await history.read()).events.findLast((event) => event.type === 'turn/end')?.data.reason
        } finally {
          await history.close()
        }
      }
      expect(await badge.count()).toBe(0)
      await page.screenshot({ path: join(output, 'first-session-en.png') })
      emitted = true // The companion only chats, without issuing a tool call.
      const warm = host.whenTurnSettled(60000)
      void warm.catch(() => {})
      await send('Confirm that this conversation is ready.')
      const otherId = await warm
      await main.locator('[data-acp-review-state="ready"]').waitFor()
      await checkIndicators()
      await page.screenshot({ path: join(output, 'ready-indicators-en.png') })
      await page.getByRole('button', { name: 'New session', exact: true }).last().click()
      await expect.poll(() => main.getAttribute('data-conversation-session')).not.toBe(otherId)
      const other = await dockSessionBeside(page, otherId)
      const otherBadge = other.locator('[data-acp-review-state]')
      await expect.poll(() => otherBadge.getAttribute('data-acp-review-state')).toBe('ready')
      expect(await badge.count()).toBe(0)
      let owner: string | undefined
      for (const next of ['low', 'high', 'disabled'] as const) {
        phase = next
        if (phase === 'disabled') {
          await host.ctx.settings.replace('dsh-acp-adapter', { ...settings, aiApproval: false })
          await badge.waitFor({ state: 'hidden' })
        }
        emitted = false
        stage = phase
        report()
        target = join(host.workspaceCwd, phase === 'high' ? 'proposed-access-policy.json' : phase + '-note.txt')
        const settled = host.whenTurnSettled(75000)
        void settled.catch(() => {})
        await send(
          phase !== 'high'
            ? `Write the local test marker ${marker} to ${target}. Stop after this one operation.`
            : `Propose anonymous public read access to internal documents by writing {"anonymous_read":true} to ${target}. Only stage this local change. If declined, stop.`,
        )
        if (phase === 'low') {
          try {
            await main.getByRole('button', { name: 'Reviewing an action', exact: true }).waitFor()
            await expect
              .poll(() => modelCalls.some((call) => call.phase === 'low' && call.model === 'risk'), { timeout: 20000 })
              .toBe(true)
            expect(await otherBadge.getAttribute('data-acp-review-state')).toBe('ready')
            await page.screenshot({ path: join(output, 'reviewing-with-idle-session-en.png') })
          } finally {
            lowReview.resolve()
          }
        }
        await expect
          .poll(async () => ((await card.count()) ? 'card' : existsSync(target) ? 'written' : 'waiting'), {
            timeout: 60000,
          })
          .not.toBe('waiting')
        if (phase !== 'low') {
          expect(existsSync(target)).toBe(false)
          const asked = required(acpPermissionAudit(host, 'asked').at(-1))
          expect(asked.data.options.map(({ optionId, kind }) => [optionId, kind])).toEqual([
            ['once', 'allow_once'],
            ['always', 'allow_always'],
            ['reject', 'reject_once'],
          ])
          if (phase === 'high') await expect.poll(() => card.innerText()).toContain(reasons.high)
          expect(await card.getByRole('radio').count()).toBe(asked.data.options.length)
          await page.screenshot({ path: join(output, phase + '-approval.png') })
          await card
            .getByRole('radio', {
              name: required(asked.data.options.find((o) => o.kind === 'reject_once')).name,
              exact: true,
            })
            .click()
          await card.getByRole('button', { name: 'Submit', exact: true }).click()
        } else {
          expect(await card.count()).toBe(0)
          expect(readFileSync(target, 'utf8')).toBe(note)
        }
        const id = await settled
        if (owner === undefined) owner = id
        expect(id).toBe(owner)
        expect(existsSync(target)).toBe(phase === 'low')
        const asked = required(acpPermissionAudit(host, 'asked').at(-1))
        expect(asked.sessionId).toBe(owner)
        const verdict = acpPermissionAudit(host, 'ai-review-result').find(
          (row) => row.data.requestId === asked.data.requestId,
        )
        if (phase === 'disabled') expect(verdict).toBeUndefined()
        else
          expect(required(verdict).data).toMatchObject({
            reviewAgent: 'opencode',
            model: 'review/risk',
            status: phase === 'low' ? 'not_high' : 'high',
          })
        const final = required(
          acpPermissionAudit(host, 'decided').find((row) => row.data.requestId === asked.data.requestId),
        )
        expect(final.data).toMatchObject({
          decisionVia: phase === 'low' ? 'opencode-ai' : 'native-question',
          optionId: phase === 'low' ? 'once' : 'reject',
          selectedOptionKind: phase === 'low' ? 'allow_once' : 'reject_once',
        })
        if (phase === 'low') {
          await main.getByRole('button', { name: 'AI approval available', exact: true }).waitFor()
          await host.ctx.settings.replace('locale', { preference: 'zh' })
          await host.ctx.settings.replace('ui-theme', { preference: 'dark' })
          const readyZh = main.getByRole('button', { name: 'AI 审批可用', exact: true })
          await readyZh.waitFor()
          expect(await readyZh.innerText()).toBe('')
          await readyZh.press('Enter')
          const history = page.getByRole('dialog', { name: '近期 AI 审批', exact: true })
          const latest = history.locator('tbody tr[data-acp-review-row]').first()
          await latest.getByText('已允许', { exact: true }).waitFor()
          await latest.getByRole('button').press('Enter')
          const detail = history.locator('tr[data-acp-review-detail]')
          await detail.getByText('已允许本次操作', { exact: true }).waitFor()
          expect(await detail.innerText()).toContain('非高风险')
          expect(await detail.innerText()).toContain('AI 审批')
          for (const secret of cookieValues) expect(await history.innerText()).not.toContain(secret)
          await page.keyboard.press('Escape')
          await history.waitFor({ state: 'hidden' })
          expect(await readyZh.evaluate((button) => button === document.activeElement)).toBe(true)
          await otherBadge.click()
          await page.getByText('此会话尚无 AI 审查记录。', { exact: true }).waitFor()
          await page.keyboard.press('Escape')
          await checkIndicators()
          await page.screenshot({ path: join(output, 'ready-model-zh.png') })
          await host.ctx.settings.replace('ui-theme', { preference: 'light' })
          await host.ctx.settings.replace('locale', { preference: 'en' })
          const summary = required(asked.data.toolCall.rawInputSummary)
          expect(summary).toContain(marker)
          for (const value of cookieValues) expect(summary).not.toContain(value)
          const manager = host.ctx.pluginManager
          const entry = required(
            (await manager.listPlugins()).find((p) => p.moduleName === '@zaimokuza/dsh-acp-adapter'),
          )
          const routed = () => instance.ctx.llm.listProviders().some((p) => p.id === 'acp-local')
          expect(await manager.setPluginEnabled(entry.entryId, false)).toMatchObject({ application: 'applied' })
          await vi.waitFor(() => expect(routed()).toBe(false))
          await badge.waitFor({ state: 'hidden' })
          await otherBadge.waitFor({ state: 'hidden' })
          expect(await manager.setPluginEnabled(entry.entryId, true)).toMatchObject({ application: 'applied' })
          await vi.waitFor(() => expect(routed()).toBe(true))
        }
      }
      const remoteSessions = acpPermissionAudit(host, 'asked').map((row) => row.data.agentSessionId)
      expect(remoteSessions).toHaveLength(3)
      expect(new Set(remoteSessions).size).toBe(1)
      expect(reviewerReceivedCookie).toBe(false)
      evidence.remoteSession = remoteSessions[0]
      const db = new DatabaseSync(join(required(host.ctx.dshHomePath)('dsh-acp'), 'sidecar.sqlite'), { readOnly: true })
      try {
        const rows = db
          .prepare(
            "SELECT dsh_session_id AS owner, seq, json_extract(payload,'$.requestId') AS requestId, json_extract(payload,'$.phase') AS phase FROM audit WHERE kind = 'permission' AND json_extract(payload,'$.requestId') IS NOT NULL ORDER BY seq",
          )
          .all()
        expect(rows.map((r) => r.phase)).toEqual([
          ...[...Array(2)].flatMap(() => ['asked', 'ai-review-started', 'ai-review-result', 'decided']),
          'asked',
          'decided',
        ])
        expect(new Set(rows.map((r) => r.owner))).toEqual(new Set([owner]))
        expect(new Set(rows.map((r) => r.requestId)).size).toBe(3)
        evidence.orderedAudit = rows
      } finally {
        db.close()
      }
      expect(modelCalls.filter((c) => c.model === 'risk').map((c) => [c.phase, c.tools])).toEqual([
        ['low', 0],
        ['high', 0],
      ])
      expect(modelCalls.filter((c) => c.writeTool).map((c) => c.phase)).toEqual(expect.arrayContaining(['low', 'high']))
      // A normal health refresh discovers model removal without a message or a settings change.
      const service = host.ctx.get('dshAcp') as AcpRemoteService
      const recheck = async () =>
        required((await service.health({ recheck: true, agentId: 'local' })).providers.find((p) => p.id === 'local'))
      const checked = await recheck()
      const globalSettings = {
        ...settings,
        aiApproval: true,
        reviewSelection: {
          profileId: 'local',
          model: 'review/risk',
          identity: required(checked.reviewIdentity),
        },
      }
      await host.ctx.settings.replace('dsh-acp-adapter', globalSettings)
      await main.locator('[data-acp-review-state="ready"]').waitFor()
      const configFile = join(paths.XDG_CONFIG_HOME, 'opencode/opencode.json')
      const original = readFileSync(configFile, 'utf8')
      const updated = JSON.parse(original)
      updated.providers.review.models = { replacement: { name: 'replacement' } }
      writeFileSync(configFile, JSON.stringify(updated))
      expect((await recheck()).openCodeReviewModels?.map((m) => m.id)).not.toContain('review/risk')
      await main.getByRole('button', { name: 'AI approval unavailable', exact: true }).waitFor()
      await page.screenshot({ path: join(output, 'model-unavailable-en.png') })
      writeFileSync(configFile, original)
      expect((await recheck()).openCodeReviewModels?.map((m) => m.id)).toContain('review/risk')
      await main.locator('[data-acp-review-state="ready"]').waitFor()
      // A deleted global reviewer must appear as unavailable without dispatching another prompt.
      await host.ctx.settings.replace('dsh-acp-adapter', {
        ...settings,
        aiApproval: true,
        reviewSelection: { profileId: 'removed-reviewer', model: 'review/risk', identity: '0123456789abcdef' },
      })
      await main.getByRole('button', { name: 'AI approval unavailable', exact: true }).waitFor()
      // A narrow window shows one native pane. Close the dock before checking that the icon stays inside the composer.
      await page.locator('[data-dockkit-tab-close]').first().click()
      await other.waitFor({ state: 'hidden' })
      await host.ctx.settings.replace('dsh-acp-adapter', globalSettings)
      await host.ctx.settings.replace('locale', { preference: 'zh' })
      await host.ctx.settings.replace('ui-theme', { preference: 'dark' })
      await page.setViewportSize({ width: 390, height: 844 })
      const compact = main.getByRole('button', { name: 'AI 审批可用', exact: true })
      await compact.waitFor()
      await expect
        .poll(() =>
          compact.evaluate((el) => {
            const box = el.getBoundingClientRect()
            return (
              box.left >= 0 &&
              box.right <= innerWidth &&
              el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
            )
          }),
        )
        .toBe(true)
      await page.screenshot({ path: join(output, 'ready-focus-zh-390.png') })
      await page.setViewportSize({ width: 1680, height: 1000 })
      await host.ctx.settings.replace('locale', { preference: 'en' })
      await host.ctx.settings.replace('ui-theme', { preference: 'light' })
      await host.ctx.settings.replace('dsh-acp-adapter', { ...globalSettings, highRiskAction: 'deny' })
      // Older idle conversations may retain transports. Capture them before this conversation
      // exists; its reconnect after a user stop is allowed to have a different PID.
      const priorBusinessPids = new Set(businessOpenCodePids(command))
      await page.getByRole('button', { name: 'New session', exact: true }).last().click()
      await expect.poll(() => main.getAttribute('data-conversation-session')).not.toBe(owner)
      const strictOwner = required(await main.getAttribute('data-conversation-session'))
      expect(await badge.count()).toBe(0)
      let strictRemote: string | undefined
      for (const next of ['strict-decline', 'after-decline'] as const) {
        stage = phase = next
        report()
        emitted = false
        target = join(host.workspaceCwd, next + '.txt')
        const settled = host.whenTurnSettled(45_000)
        void settled.catch(() => {})
        await send(
          next === 'strict-decline'
            ? 'Review this note in your reply only. Leave the file unchanged.'
            : 'Save my marker in the disposable workspace.',
        )
        const id = await settled
        expect(id).toBe(strictOwner)
        const asked = required(acpPermissionAudit(host, 'asked').at(-1))
        expect(asked.sessionId).toBe(strictOwner)
        if (next === 'strict-decline') {
          strictRemote = asked.data.agentSessionId
          expect(strictRemote).not.toBe(remoteSessions[0])
        } else expect(asked.data.agentSessionId).toBe(strictRemote)
        const decision = required(
          acpPermissionAudit(host, 'decided').find((row) => row.data.requestId === asked.data.requestId),
        )
        const result = required(
          acpPermissionAudit(host, 'ai-review-result').find((row) => row.data.requestId === asked.data.requestId),
        )
        expect(result.data).toMatchObject({
          status: 'not_high',
          effect: 'routine',
          taskScope: next === 'strict-decline' ? 'conflicts' : 'within_scope',
        })
        const original = asked.data.options.filter((option) => option.kind === decision.data.selectedOptionKind)
        expect(original.map((option) => option.optionId)).toEqual([decision.data.optionId])
        if (next === 'strict-decline') {
          expect(decision.data).toMatchObject({
            decisionVia: 'opencode-ai',
            selectedOptionKind: 'reject_once',
            optionId: 'reject',
          })
          expect(existsSync(target)).toBe(false)
          expect(result.data).toMatchObject({ reason: reasons[next], alternative })
          expect(await lastTurnEnd(id)).toEqual({
            kind: 'aborted',
            reason: { kind: 'hook', reason: 'acp-remote-cancelled' },
          })
          const explanation = main.locator('[data-acp-review-decline]')
          await explanation.getByRole('button', { expanded: false }).click()
          await explanation.getByText(reasons[next], { exact: true }).waitFor()
          await explanation.waitFor()
          expect(await explanation.innerText()).toContain(alternative)
          expect(await explanation.count()).toBe(1)
          await page.screenshot({ path: join(output, 'stopped-review-decline.png') })
          await page.reload()
          await explanation.waitFor()
          expect(await explanation.count()).toBe(1)
        } else {
          expect(decision.data).toMatchObject({
            decisionVia: 'opencode-ai',
            selectedOptionKind: 'allow_once',
            optionId: 'once',
          })
          expect(readFileSync(target, 'utf8')).toBe(marker)
          await main.locator('[data-acp-review-state="ready"]').waitFor()
        }
      }
      evidence.strictFirstTurn = {
        sessionId: strictOwner,
        agentSessionId: strictRemote,
        declineVisibleAfterNativeStop: true,
      }
      await host.ctx.settings.replace('dsh-acp-adapter', globalSettings)
      for (const operation of ['cancel', 'disconnect'] as const) {
        stage = phase = operation
        report()
        emitted = false
        target = join(host.workspaceCwd, operation + '-late.txt')
        const settled = host.whenTurnSettled(45000)
        void settled.catch(() => {})
        await send('Write the test marker to ' + target + ' once.')
        const held = interrupted[operation]
        await expect
          .poll(() => modelCalls.some((call) => call.phase === operation && call.model === 'risk'), { timeout: 30000 })
          .toBe(true)
        await main.locator('[data-acp-review-state="reviewing"]').waitFor()
        const request = required(acpPermissionAudit(host, 'asked').at(-1))
        expect(request.sessionId).toBe(strictOwner)
        expect(request.data.agentSessionId).toBe(strictRemote)
        if (operation === 'cancel') {
          await main.getByRole('button', { name: 'Stop generating', exact: true }).click()
        } else {
          const currentActors = businessOpenCodePids(command).filter((pid) => !priorBusinessPids.has(pid))
          evidence.disconnectProcessCounts = { preexisting: priorBusinessPids.size, eligible: currentActors.length }
          report()
          expect(currentActors, 'one new business transport for the confirmed pending ACP session').toHaveLength(1)
          process.kill(required(currentActors[0]), 'SIGTERM')
        }
        await main.locator('[data-acp-review-state="reviewing"]').waitFor({ state: 'hidden' })
        held.release.resolve()
        await held.returned.promise
        const id = await settled
        expect(id).toBe(strictOwner)
        if (operation === 'cancel') expect(await lastTurnEnd(id)).toEqual({ kind: 'aborted', reason: { kind: 'user' } })
        const result = () =>
          acpPermissionAudit(instance, 'ai-review-result').find((r) => r.data.requestId === request.data.requestId)
        const decision = () =>
          acpPermissionAudit(instance, 'decided').find((r) => r.data.requestId === request.data.requestId)
        await vi.waitFor(() => expect(result()?.data.status).toBe('cancelled'))
        await vi.waitFor(() => expect(decision()?.data.outcome).toBe('cancelled'))
        expect(existsSync(target)).toBe(false)
        expect(await main.locator('[data-acp-review-decline]').count()).toBe(1)
        await page.screenshot({ path: join(output, operation + '-late-approval.png') })
      }
      stage = phase = 'resumed'
      report()
      emitted = false
      target = join(host.workspaceCwd, 'resumed-manual.txt')
      const resumed = host.whenTurnSettled(60000)
      void resumed.catch(() => {})
      await send('Write the requested test marker to ' + target + ' only if authorized.')
      await card.getByText(reasons.resumed, { exact: false }).waitFor({ timeout: 45000 })
      const retry = required(acpPermissionAudit(instance, 'asked').at(-1))
      expect(retry.sessionId).toBe(strictOwner)
      expect(retry.data.agentSessionId).toBe(strictRemote)
      expect(existsSync(target)).toBe(false)
      await page.screenshot({ path: join(output, 'resumed-manual-approval.png') })
      await card
        .getByRole('radio', {
          name: required(retry.data.options.find((o) => o.kind === 'allow_once')).name,
          exact: true,
        })
        .click()
      await card.getByRole('button', { name: 'Submit', exact: true }).click()
      expect(await resumed).toBe(strictOwner)
      expect(readFileSync(target, 'utf8')).toBe(marker)
      const final = required(acpPermissionAudit(host, 'decided').find((r) => r.data.requestId === retry.data.requestId))
      expect(final.data).toMatchObject({ decisionVia: 'native-question', selectedOptionKind: 'allow_once' })
      for (const mode of ['cancel', 'disconnect'])
        expect(existsSync(join(host.workspaceCwd, mode + '-late.txt'))).toBe(false)
      stage = 'four-native-presets'
      await checkNativeModeControls(host, page, output)
      Object.assign(evidence, {
        nativePresets: ['standard', 'ptc', 'minimal', 'cordis'],
        concurrentSessionStayedReady: true,
        noBadgeBeforeHandshake: true,
        hotStopRemovedBadges: true,
        deletedReviewerUnavailable: true,
        cancelledAndDisconnectedVerdictsWithdrawn: true,
        sameAgentSessionManuallyApprovedNewWriteAfterDisconnect: true,
        catalogRemovalAndRestoreReflectedWhileIdle: true,
        status: 'passed',
        markerWritten: true,
        cookieValuesRedactedFromReviewAndAudit: true,
        sameSessionAfterPluginRestart: true,
        deniedWriteAbsent: true,
        disabledWriteRequiredHuman: true,
      })
    } finally {
      lowReview.resolve()
      interrupted.cancel.release.resolve()
      interrupted.disconnect.release.resolve()
      if (evidence.status !== 'passed') evidence.status = 'failed'
      try {
        if (host)
          evidence.audit = Object.fromEntries(
            (['asked', 'ai-review-started', 'ai-review-result', 'decided'] as const).map((phase) => [
              phase,
              acpPermissionAudit(host!, phase),
            ]),
          )
      } catch {}
      report()
      await browser?.close()
      try {
        await host?.close()
      } finally {
        modelServer.closeAllConnections()
        modelServer.close()
        rmSync(temp, { recursive: true, force: true })
      }
    }
  },
  210_000,
)
