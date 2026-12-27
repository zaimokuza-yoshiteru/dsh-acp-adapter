/** Real DSH, installed adapter and MCP file tools. The ACP peer and policy are fixture-owned. */
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Locator } from 'playwright'
import { expect, it, vi } from 'vitest'
import type { AcpExternalPolicyRequest } from '../../src/contract/permission-policy.ts'
import type {} from '../../src/host/composition/external-permission-policy.ts'
import {
  OPTIONAL_TOOL_PLAN,
  type OptionalToolPlan,
  type OptionalToolRecord,
  type OptionalToolStep,
} from '../mock-agent/optional-tools-turn.ts'
import { acpPermissionAudit } from './acp-permission-audit.ts'
import { launchBrowser, newEnglishPage } from './browser.ts'
import { required } from './required.ts'
import { installedAdapterDirectory, launchAdapterWorld, root } from './scaffold.ts'

const evidence = process.env.DSH_E2E_PERMISSION_EVIDENCE
function record(name: string, rows: unknown) {
  if (!evidence) return
  mkdirSync(evidence, { recursive: true })
  writeFileSync(join(evidence, name + '.json'), JSON.stringify(rows, null, 2))
}
async function capture(name: string, surface: Locator) {
  if (!evidence) return
  mkdirSync(evidence, { recursive: true })
  await surface.page().screenshot({ path: join(evidence, name + '.png'), animations: 'disabled' })
}

async function fixture(profile: 'devin' | 'antigravity' | 'opencode' | 'codex', teams: boolean) {
  const host = await launchAdapterWorld({ teams, renderProbe: profile === 'devin' })
  const browser = await launchBrowser({ headless: true, channel: process.env.DSH_E2E_BROWSER_CHANNEL })
  const close = async () => {
    try {
      await browser.close()
    } finally {
      await host.close()
    }
  }
  try {
    const page = await newEnglishPage(browser)
    page.setDefaultTimeout(14_000)
    const log = join(host.workspaceCwd, 'operations.jsonl')
    for (const target of ['a', 'b']) writeFileSync(join(host.workspaceCwd, target + '.txt'), 'fixture-body-' + target)
    await host.ctx.settings.replace('locale', { preference: 'en' })
    await host.ctx.settings.replace('dsh-acp-adapter', {
      delegationInteraction: 'interactive',
      agents: {
        [profile]: {
          name: 'Controlled ' + profile,
          ...(profile === 'opencode' ? {} : { runtime: profile }),
          command: process.execPath,
          args: [join(root, 'test/mock-agent/mock-agent.ts')],
          env: {
            HOME: host.workspaceCwd,
            MOCK_SCENARIO: 'regression',
            MOCK_PROFILE: profile,
            ...(profile === 'opencode' && { MOCK_AGENT_NAME: 'OpenCode' }),
            MOCK_MCP_HTTP: '1',
            MOCK_UNIQUE_SESSION_IDS: '1',
            MOCK_OPTIONAL_TOOL_RESULTS: log,
          },
        },
      },
    })
    const selection = { provider: 'acp-' + profile, model: 'mock-model-a' }
    await vi.waitFor(() => expect(host.ctx.llm.listProviders().some((p) => p.id === selection.provider)).toBe(true))
    await host.ctx.agentDefaultModel.saveSelection(selection)
    const executions: string[] = []
    host.ctx.on('tools/post-execute', async (exec, result, next) => {
      if (['read', 'apply_patch'].includes(exec.name)) executions.push(exec.name + (result.isError ? '-failed' : ''))
      return next()
    })
    const policy: { requestId: string; verdict: string; name?: string }[] = []
    const install = async (target: 'read' | 'apply_patch' = 'read') => {
      const load = createRequire(join(installedAdapterDirectory, 'package.json'))
      const entry = load.resolve('@zaimokuza/dsh-acp-adapter/permission-policy')
      const { default: Plugin } = await host.ctx.loader.import(pathToFileURL(entry).href)
      await host.ctx.plugin(Plugin)
      const rule = async (request: AcpExternalPolicyRequest): Promise<'allow-once' | 'not-applicable'> => {
        const args = request.params.toolCall.rawInput as { file_path?: string; sandbox_permissions?: string }
        const name = request.dshTool?.name
        const allow =
          name === target &&
          (target === 'read' ? args.file_path === 'a.txt' : args.sandbox_permissions === 'danger-full-access')
        const verdict = allow ? 'allow-once' : 'not-applicable'
        policy.push({ requestId: request.requestId, verdict, ...(name && { name }) })
        return verdict
      }
      host.ctx.on('dsh-acp/permission-policy', rule)
      host.ctx.on('dsh-acp/binary-permission-policy', rule)
    }
    const rows = (label: string) =>
      (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [])
        .map((s) => JSON.parse(s) as OptionalToolRecord)
        .filter((row) => row.label === label)
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspace(page, host.workspaceCwd, '.')
    const send = async (plan: OptionalToolPlan) => {
      // Establish the editor selection with the normal shortcut, then insert
      // even a multi-file patch in one edit. Check the full payload before send.
      const editor = page.locator('[data-composer-input][contenteditable="true"]').first()
      const body = JSON.stringify(plan)
      await writeComposerDraft(page, editor, OPTIONAL_TOOL_PLAN)
      await editor.press('End')
      await page.keyboard.insertText(body)
      await expect.poll(() => editor.textContent()).toBe(OPTIONAL_TOOL_PLAN + body)
      await page.getByRole('button', { name: 'Send message', exact: true }).click()
    }
    const question = page.locator('section[data-question-key]:visible')
    const once = async (allow: boolean) => {
      await question
        .getByRole('radio', { name: allow ? 'Allow this operation' : 'Reject this operation', exact: true })
        .click()
      await question.getByRole('button', { name: 'Submit', exact: true }).click()
    }
    const asked = (id: string) => acpPermissionAudit(host, 'asked').filter((r) => r.data.toolCall.toolCallId === id)
    const wait = async (id: string) => {
      await vi.waitFor(() => expect(asked(id)).toHaveLength(1), { timeout: 15_000 })
      return required(asked(id)[0])
    }
    const finish = async (label: string) => {
      await vi.waitFor(() => expect(rows(label).filter((r) => r.kind === 'complete')).toHaveLength(1), {
        timeout: 15_000,
      })
      const requests = acpPermissionAudit(host, 'asked').filter((r) =>
        r.data.toolCall.toolCallId.startsWith('optional-' + label + '-'),
      )
      const results = requests
        .map(({ data }) => {
          const id = data.toolCall.toolCallId
          const answered = acpPermissionAudit(host, 'decided').filter((r) => r.data.requestId === data.requestId)
          expect(answered).toHaveLength(1)
          const decision = required(answered[0]).data
          const receipt = rows(label).filter((r) => r.callId === id && r.kind === 'permission')
          expect(receipt).toHaveLength(1)
          expect(receipt[0]?.result).toEqual({ outcome: { outcome: 'selected', optionId: decision.optionId } })
          const choices = data.options.map((o) => o.optionId)
          const rules = policy.filter((p) => p.requestId === data.requestId)
          const calls = rows(label).filter((r) => r.callId === id && r.kind === 'call')
          expect(rules.length).toBeLessThanOrEqual(1)
          return {
            requestId: data.requestId,
            id,
            choices,
            policy: rules[0]?.verdict ?? 'off',
            verified: rules[0]?.name,
            via: decision.decisionVia,
            option: decision.optionId,
            calls: calls.length,
          }
        })
        .sort((a, b) => a.id.localeCompare(b.id))
      expect(new Set(results.map((r) => r.requestId)).size).toBe(results.length)
      return results
    }
    return { host, page, close, selection, install, executions, rows, send, question, once, wait, finish }
  } catch (error) {
    await close()
    throw error
  }
}

const read = (target: string, choices: OptionalToolStep['choices'] = 'persistent-first'): OptionalToolStep => ({
  name: 'read',
  choices,
  arguments: { file_path: target + '.txt' },
})

it.each([false, true])('counts individual read approvals and executions across a reload, Teams=%s', async (teams) => {
  const world = await fixture('opencode', teams)
  try {
    const { host, send, page, question, wait, once, finish, rows } = world
    const targets = ['a', 'b', 'a']
    for (const policy of [false, true]) {
      if (policy) await world.install()
      const label = 'reads-' + (teams ? 'team-' : 'solo-') + (policy ? 'rule' : 'manual')
      const before = world.executions.length
      await send({ label, calls: targets.map((target) => read(target)) })
      const manual: string[] = []
      for (const [index, target] of targets.entries()) {
        if (policy && target === 'a') continue
        const id = 'optional-' + label + '-' + index
        const { data, sessionId } = await wait(id)
        expect(host.ctx.agentTeams.isEnabled(required(host.ctx.agents.get(SessionId(sessionId))))).toBe(teams)
        await question.filter({ hasText: target + '.txt' }).waitFor()
        manual.push(data.requestId)
        if (index === 0) {
          await page.reload()
          await question.filter({ hasText: target + '.txt' }).waitFor()
          expect((await wait(id)).data.requestId).toBe(data.requestId)
          expect(rows(label).some((r) => r.kind === 'call')).toBe(false)
        }
        await once(true)
      }
      const results = await finish(label)
      expect(results.map((r) => r.calls)).toEqual([1, 1, 1])
      expect(results.map((r) => r.option)).toEqual(['allow', 'allow', 'allow'])
      expect(results.map((r) => r.policy)).toEqual(
        policy ? ['allow-once', 'not-applicable', 'allow-once'] : ['off', 'off', 'off'],
      )
      expect(results.filter((r) => r.via === 'native-question').map((r) => r.requestId)).toEqual(manual)
      expect(world.executions.slice(before)).toEqual(['read', 'read', 'read'])
      const calls = rows(label).filter((r) => r.kind === 'call')
      for (const [index, target] of targets.entries())
        expect(JSON.stringify(calls[index]?.result)).toContain('fixture-body-' + target)
      record(
        label,
        results.map((r, index) => ({
          ...r,
          target: targets[index],
          manual: manual.includes(r.requestId),
          reloaded: !policy && index === 0,
        })),
      )
    }
  } finally {
    await world.close()
  }
})

it('keeps Antigravity binary and reordered persistent grants distinct', async () => {
  const world = await fixture('antigravity', false)
  try {
    const { page, question, wait, once, finish } = world
    for (const policy of [false, true]) {
      if (policy) await world.install()
      const label = policy ? 'scopes-rule' : 'scopes-manual'
      const before = world.executions.length
      await world.send({ label, calls: [read('a', 'binary'), read('a'), read('a', 'persistent-middle')] })
      if (!policy) {
        const card = page.locator('[data-approval-key]:visible')
        await card.filter({ hasText: 'a.txt' }).waitFor()
        await capture('scopes-binary', card)
        await card.getByRole('button', { name: 'Allow once', exact: true }).click()
        for (const index of [1, 2]) {
          await wait('optional-' + label + '-' + index)
          await question.waitFor()
          expect((await question.getByRole('radio').allInnerTexts()).at(-1)).toContain('Allow future operations')
          await capture('scopes-reordered-' + index, question)
          await once(index === 2)
        }
      }
      const results = await finish(label)
      expect(results.map((r) => r.choices)).toEqual([
        ['deny', 'allow'],
        ['persist', 'allow', 'deny'],
        ['deny', 'persist', 'allow'],
      ])
      expect(results.map((r) => r.option)).toEqual(policy ? ['allow', 'allow', 'allow'] : ['allow', 'deny', 'allow'])
      expect(results.map((r) => r.policy)).toEqual(Array(3).fill(policy ? 'allow-once' : 'off'))
      expect(world.executions.slice(before)).toEqual(Array(policy ? 3 : 2).fill('read'))
      record(label, results)
    }
  } finally {
    await world.close()
  }
})

it('recovers a pending Devin read for lead and team member and settles each refusal once', async () => {
  const world = await fixture('devin', true)
  try {
    const { host, page, question, once, wait, selection } = world
    for (const child of [false, true]) {
      const label = child ? 'member-read' : 'lead-read'
      const plan = { label, calls: [read('a')] }
      const parent = host.ctx.agents.list().find((agent) => agent.model.current()?.provider === selection.provider)
      const active = child
        ? await host.ctx.subagents.startActivation({
            provider: 'spawn',
            name: 'reader',
            label: 'Reader',
            delivery: 'caller',
            parent: required(parent),
            prompt: [{ type: 'text', text: OPTIONAL_TOOL_PLAN + JSON.stringify(plan) }],
            agentOptions: selection,
            signal: new AbortController().signal,
          })
        : undefined
      try {
        if (!child) await world.send(plan)
        const id = 'optional-' + label + '-0'
        const { data, sessionId } = await wait(id)
        const lead = child ? required(parent).id : sessionId
        expect(active?.childId ?? lead).toBe(sessionId)
        expect(host.ctx.agentTeams.isEnabled(required(host.ctx.agents.get(SessionId(sessionId))))).toBe(true)
        await question.filter({ hasText: 'a.txt' }).waitFor()
        expect(await question.innerText()).toContain('Read file: a.txt')
        if (child) expect(await question.innerText()).toContain('reader')
        await page.getByRole('button', { name: 'New session', exact: true }).last().click()
        await question.waitFor({ state: 'hidden' })
        await page.evaluate((id) => window.__DSH_ACP_QUESTION_PROBE__!.openSession(id), lead)
        await question.waitFor()
        await page.reload()
        await question.filter({ hasText: 'a.txt' }).waitFor()
        if (child) expect(await question.innerText()).toContain('reader')
        await capture(label + '-restored', question)
        expect((await wait(id)).data.requestId).toBe(data.requestId)
        await once(false)
        const results = await world.finish(label)
        if (active) await active.result
        await required(host.ctx.agents.get(SessionId(lead))).whenIdle()
        await question.waitFor({ state: 'hidden' })
        expect(results).toMatchObject([{ requestId: data.requestId, option: 'deny', calls: 0 }])
        expect(world.executions).toEqual([])
        record(label, { results, switched: true, reloaded: true, cleared: true })
      } finally {
        await active?.dispose()
      }
    }
  } finally {
    await world.close()
  }
})

it('shows the complete Antigravity patch, move and sandbox scope with keyboard access on desktop and mobile', async () => {
  const world = await fixture('antigravity', false)
  try {
    const { host, page, question } = world
    page.setDefaultTimeout(12_000)
    const source = '中文目录/旧版 订单说明.md'
    const dest = '迁移目录/较长中文路径与空格/新版 订单说明.md'
    const addition = '文档/验收/检查项目.md'
    mkdirSync(join(host.workspaceCwd, '中文目录'), { recursive: true })
    writeFileSync(join(host.workspaceCwd, source), 'old\n')
    const body = Array.from({ length: 92 }, (_, i) => '+回归检查第' + (i + 1) + '行')
    const input = [
      '*** Begin Patch',
      '*** Update File: ' + source,
      '*** Move to: ' + dest,
      '@@',
      '-old',
      '+新内容',
      '*** Add File: ' + addition,
      ...body,
      '*** End Patch',
    ].join('\n')
    const reason = '验证迁移目标，交由用户确认。'
    await world.install('apply_patch')
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 960 })
      await host.ctx.settings.replace('ui-theme', { preference: width === 390 ? 'dark' : 'light' })
      const label = 'patch-' + width
      await world.send({
        label,
        calls: [false, true].map((elevated) => ({
          name: 'apply_patch',
          choices: 'binary',
          approvalOnly: true,
          arguments: { input, ...(elevated && { sandbox_permissions: 'danger-full-access', justification: reason }) },
        })),
      })
      for (const index of [0, 1]) {
        await world.wait('optional-' + label + '-' + index)
        await question.filter({ hasText: source }).waitFor()
        const summary = question.locator('[data-question-operation]')
        const text = await summary.innerText()
        expect(text).toContain('Move file: ' + source + ' → ' + dest)
        expect(text).toContain('Create file: ' + addition)
        expect(text).not.toContain('回归检查')
        if (index) {
          expect(text).toContain('Requested sandbox access: danger-full-access')
          expect(text).toContain(reason)
          expect(
            await question.locator('[data-question-scope]').evaluate((el) => el.scrollHeight <= el.clientHeight + 1),
          ).toBe(true)
        }
        expect(
          await question.evaluate(
            (el) => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().bottom <= window.innerHeight,
          ),
        ).toBe(true)
        const details = question.getByRole('button', { name: 'Request details', exact: true })
        if (index) await capture(label + '-summary', question)
        if (index && width === 390) {
          await page.setViewportSize({ width: 844, height: 390 })
          expect(await question.locator('[data-question-scroll]').evaluate((el) => el.clientHeight > 40)).toBe(true)
          expect(
            await question.locator('footer').evaluate((el) => el.getBoundingClientRect().bottom <= window.innerHeight),
          ).toBe(true)
          await capture('patch-short-window', question)
          await page.setViewportSize({ width: 390, height: 844 })
        }
        await details.focus()
        await page.keyboard.press('Enter')
        const disclosure = question.locator('[data-question-detail]')
        await disclosure.waitFor()
        expect(await disclosure.innerText()).toContain(input)
        if (index) await capture(label + '-detail', question)
        await details.focus()
        await page.keyboard.press('Space')
        await disclosure.waitFor({ state: 'hidden' })
        await page.keyboard.press('Tab')
        const reject = question.getByRole('radio', { name: 'Reject this operation', exact: true })
        await reject.focus()
        await page.keyboard.press('Space')
        await expect.poll(() => reject.getAttribute('aria-checked')).toBe('true')
        const submit = question.getByRole('button', { name: 'Submit', exact: true })
        await submit.focus()
        await page.keyboard.press('Enter')
      }
      const results = await world.finish(label)
      expect(results).toMatchObject([
        { verified: 'apply_patch', via: 'native-question', option: 'deny', calls: 0 },
        { verified: 'apply_patch', policy: 'allow-once', via: 'native-question', option: 'deny', calls: 0 },
      ])
      expect(world.executions).toEqual([])
      expect(readFileSync(join(host.workspaceCwd, source), 'utf8')).toBe('old\n')
      for (const path of [dest, addition]) expect(existsSync(join(host.workspaceCwd, path))).toBe(false)
      record(label, { width, results, source, dest, addition, originalUnchanged: true, keyboard: true })
    }
  } finally {
    await world.close()
  }
})

it('keeps Codex form operations, scope and replies isolated across a reload and a child', async () => {
  const world = await fixture('codex', true)
  try {
    const { host, page, question, selection } = world
    for (const child of [false, true]) {
      const label = child ? 'codex-child' : 'codex-main'
      const plan: OptionalToolPlan = {
        label,
        calls: [
          {
            name: 'bash',
            choices: 'codex-form',
            arguments: {
              command: 'node inspect.mjs --password fixture-credential',
              cwd: 'docs',
              env: { API_KEY: 'fixture-secret' },
            },
          },
          { name: 'read', choices: 'codex-form', arguments: { file_path: '订单/甲.json', limit: 25 } },
        ],
      }
      const parent = host.ctx.agents.list().find((agent) => agent.model.current()?.provider === selection.provider)
      const active = child
        ? await host.ctx.subagents.startActivation({
            provider: 'spawn',
            name: 'inspector',
            label: 'Inspector',
            delivery: 'caller',
            parent: required(parent),
            prompt: [{ type: 'text', text: OPTIONAL_TOOL_PLAN + JSON.stringify(plan) }],
            agentOptions: selection,
            signal: new AbortController().signal,
          })
        : undefined
      try {
        if (!child) await world.send(plan)
        const first = question.filter({ hasText: 'Command: node inspect.mjs' })
        await first.waitFor()
        expect(await first.innerText()).toContain('Working directory: docs')
        expect(await first.innerText()).toContain(child ? 'Child permission: inspector' : 'Approval scope')
        expect(await first.innerText()).not.toMatch(/fixture-credential|fixture-secret/)
        const once = first.getByRole('radio', { name: 'Allow once', exact: true })
        await once.click()
        await page.reload()
        await first.waitFor()
        await expect.poll(() => once.getAttribute('aria-checked')).toBe('true')
        await capture(label + '-restored', first)
        if (child) {
          await host.ctx.settings.replace('locale', { preference: 'zh' })
          const translated = question.filter({ hasText: '命令: node inspect.mjs' })
          await translated.waitFor()
          expect(await translated.innerText()).toContain('子会话授权: inspector')
          expect(await translated.innerText()).not.toMatch(/fixture-credential|fixture-secret/)
          expect(await translated.getByRole('radio', { name: '仅允许一次' }).getAttribute('aria-checked')).toBe('true')
          await capture(label + '-translated', translated)
          await host.ctx.settings.replace('locale', { preference: 'en' })
        }
        await first.getByRole('button', { name: 'Submit', exact: true }).click()
        const second = question.filter({ hasText: 'Read file: 订单/甲.json' })
        await second.waitFor()
        expect(await second.innerText()).not.toContain('inspect.mjs')
        expect(await second.getByRole('button', { name: 'Submit', exact: true }).isDisabled()).toBe(true)
        await capture(label + '-next', second)
        await second.getByRole('button', { name: 'Cancel', exact: true }).click()
        await vi.waitFor(() => expect(world.rows(label).some((r) => r.kind === 'complete')).toBe(true), {
          timeout: 12_000,
        })
        if (active) await active.result
        const replies = world
          .rows(label)
          .filter((r) => r.kind === 'permission')
          .map((r) => r.result)
        expect(replies).toEqual([{ action: 'accept', content: { persist: 'once' } }, { action: 'cancel' }])
        expect(world.rows(label).filter((r) => r.kind === 'call')).toEqual([])
        record(label, { replies, redacted: true, reloaded: true, executions: 0 })
      } finally {
        await active?.dispose()
      }
    }
  } finally {
    await world.close()
  }
})
