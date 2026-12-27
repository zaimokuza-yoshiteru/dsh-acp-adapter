import type { AcpNativeUserQuestionService } from '../../src/domain/policy/elicitation.ts'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { Locator, Page } from 'playwright'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { connectFreshWorkspace, connectFreshWorkspaceZh, writeComposerDraft } from '#host-support'
import { launchAdapterWorld, root } from './scaffold.ts'
import { launchBrowser, newEnglishPage, type TestBrowser } from './browser.ts'
import { required } from './required.ts'
import type { QuestionProbe } from './fixtures/render-probe/client.ts'
import type * as acp from '@agentclientprotocol/sdk'
import { pathToFileURL } from 'node:url'

declare global {
  interface Window {
    __DSH_ACP_QUESTION_PROBE__?: QuestionProbe
  }
}

/** Deterministic question producer, not a simulated provider compatibility test.
 * The official Host/gateway and registered ACP composer execute unchanged. */
class QuestionControl extends LlmAdapter {
  constructor(private readonly ask: (request: GenerateOptions) => Promise<void>) {
    super()
  }
  providerInfo(provider: string) {
    return { id: provider, name: 'Question UI control' }
  }
  async listModels(provider: string) {
    return [{ provider, id: 'question-model', name: 'Question UI model' }]
  }
  providerRetryPolicy(): ReturnType<LlmAdapter['providerRetryPolicy']> {
    return { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 0, maxDelayMs: 0, jitterRatio: 0 }
  }
  async *stream(request: GenerateOptions): ReturnType<LlmAdapter['stream']> {
    if (request.purpose === undefined) await this.ask(request)
    const text = request.purpose === undefined ? 'QUESTION_UI_DONE' : 'Question UI control'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

type AskUserQuestionItem = Parameters<AcpNativeUserQuestionService['ask']>[0]['questions'][number]
const question = (
  title = 'Which test label should we use?',
  labels = ['ALPHA', 'BETA', 'GAMMA'],
): AskUserQuestionItem => ({
  id: 'acp-permission:ui-control',
  question: title,
  detail: '请结合当前工作区说明需要保留的文件和操作范围，确保这段补充信息在窄屏中仍可阅读，并与问题标题左侧对齐。',
  options: labels.map((label) => ({ label })),
})

async function geometry(card: Locator) {
  return await card.evaluate((element) => {
    const rect = (selector: string) => {
      const target = element.querySelector(selector)
      if (target === null) throw new Error(`Missing question surface ${selector}`)
      const { x, y, width, height } = target.getBoundingClientRect()
      return { x, y, width, height, clientWidth: target.clientWidth }
    }
    const { x, y, width, height } = element.getBoundingClientRect()
    return {
      card: { x, y, width, height },
      header: rect('[data-question-scope]'),
      operation: rect('[data-question-operation]'),
      detail: rect('[data-question-detail] p'),
      body: rect('[data-question-scroll]'),
      footer: rect('footer'),
      actions: rect('footer > div'),
    }
  })
}

async function assertFits(page: Page, card: Locator) {
  // The Host drawer can still cover the footer during its collapse animation.
  await expect
    .poll(() =>
      card.locator('footer button').evaluateAll((buttons) =>
        buttons.every((button) => {
          const { x, y, width, height } = button.getBoundingClientRect()
          return button.contains(document.elementFromPoint(x + width / 2, y + height / 2))
        }),
      ),
    )
    .toBe(true)
  const box = await geometry(card)
  const viewport = required(page.viewportSize())
  expect(box.card.x).toBeGreaterThanOrEqual(0)
  expect(box.card.x + box.card.width).toBeLessThanOrEqual(viewport.width + 1)
  expect(box.card.y).toBeGreaterThanOrEqual(0)
  expect(box.card.y + box.card.height).toBeLessThanOrEqual(viewport.height + 1)
  expect(box.footer.y + box.footer.height).toBeLessThanOrEqual(box.card.y + box.card.height + 1)
  expect(box.body.height).toBeGreaterThan(0)
  expect(Math.abs(box.operation.x - box.detail.x)).toBeLessThanOrEqual(1)
  const leftInset = box.detail.x - box.body.x
  const rightInset = box.body.clientWidth - box.detail.width - leftInset
  expect(Math.abs(leftInset - rightInset)).toBeLessThanOrEqual(1)
  expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  // The card hides overflow. Check both the text inside each control and
  // the controls against the same horizontal insets as the operation.
  const footer = await card.locator('footer button, footer [role="status"]:not(:empty)').evaluateAll((elements) =>
    elements.map((el) => {
      const range = document.createRange()
      range.selectNodeContents(el)
      const text = range.getBoundingClientRect()
      const { left, right, top, bottom } = el.getBoundingClientRect()
      return {
        label: el.textContent ?? '',
        left,
        right,
        wrappedButton: el.tagName === 'BUTTON' && text.height > parseFloat(getComputedStyle(el).lineHeight) + 1,
        overflow: Math.max(left - text.left, text.right - right, top - text.top, text.bottom - bottom),
      }
    }),
  )
  const inset = box.operation.x - box.card.x
  expect(footer.length).toBeGreaterThanOrEqual(2)
  for (const control of footer) {
    expect(control.wrappedButton, control.label).toBe(false)
    expect(control.overflow, control.label).toBeLessThanOrEqual(1)
    expect(control.left, control.label).toBeGreaterThanOrEqual(box.operation.x - 1)
    expect(control.right, control.label).toBeLessThanOrEqual(box.card.x + box.card.width - inset + 1)
  }
}

it('keeps ACP fixed choices usable across keyboard, themes, narrow windows, failure and Session switches', async () => {
  const host = await launchAdapterWorld({ renderProbe: true })
  let browser: TestBrowser | undefined
  let page: Page | undefined
  let spec = question()
  const answers: { session: string; selected: string[]; custom?: string }[] = []
  const cancelled: string[] = []
  const requested: string[] = []
  const errors: string[] = []
  const directory = join(
    root,
    '.local/antigravity-integration-2026-10-09/question-ui',
    process.env.DSH_E2E_ELECTRON ? 'electron' : 'web',
  )
  mkdirSync(directory, { recursive: true })
  let stage = 'launch'
  try {
    host.ctx.effect(() =>
      host.ctx.llm.registerAdapter(
        ['question-ui-control'],
        new QuestionControl(async (request) => {
          const agent = required(host.ctx.agents.get(required(request.sessionId)))
          requested.push(agent.id)
          try {
            const service = host.ctx.get('userQuestions') as AcpNativeUserQuestionService
            const answer = await service.ask({ agent, questions: [{ ...spec }], signal: request.signal })
            const item = required(answer.answers[0])
            answers.push({
              session: agent.id,
              selected: [...item.selected],
              ...(item.custom === undefined ? {} : { custom: item.custom }),
            })
          } catch (error) {
            if ((error as { code?: string }).code !== 'ASK_CANCELLED') throw error
            cancelled.push(agent.id)
          }
        }),
      ),
    )
    await host.ctx.agentDefaultModel.saveSelection({ provider: 'question-ui-control', model: 'question-model' })
    browser = await launchBrowser({ headless: true })
    page = await newEnglishPage(browser)
    page.setDefaultTimeout(10_000)
    page.on('pageerror', (error) => errors.push(error.message))
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspace(page, host.workspaceCwd)
    const activePage = page
    const card = page.locator('section[data-question-key]')
    const start = async (name: string) => {
      stage = `request ${name}`
      const count = requested.length
      await writeComposerDraft(activePage, activePage.locator('[data-composer-input]').first(), name)
      await activePage.getByRole('button', { name: 'Send message', exact: true }).click()
      await card.waitFor()
      await expect.poll(() => requested.length).toBe(count + 1)
      return requested[count]!
    }
    const submit = () => card.getByRole('button', { name: /^(Submit|提交选择)$/ })
    const cancel = () => card.getByRole('button', { name: /^(Cancel|取消请求)$/ })
    const radio = (label: string) => card.getByRole('radio', { name: label, exact: true })
    const capture = (name: string) =>
      activePage.screenshot({ path: join(directory, `${name}.png`), animations: 'disabled' })

    const first = await start('Question keyboard control')
    // Legacy questions have no source header. Their operation and evidence
    // remain visible even though the current card no longer renders an h2.
    expect(await card.locator('[data-question-source]').count()).toBe(0)
    expect(await card.locator('[data-question-operation]').innerText()).toBe(spec.question)
    expect(await card.getByRole('button', { name: 'Request details', exact: true }).getAttribute('aria-expanded')).toBe(
      'true',
    )
    expect(await card.locator('[data-question-detail]').innerText()).toBe(spec.detail)
    stage = 'keyboard'
    expect(await card.locator('[role="radio"][aria-checked="true"]').count()).toBe(0)
    expect(await submit().isDisabled()).toBe(true)
    expect(await card.locator('textarea, input[type="text"], [contenteditable="true"]').count()).toBe(0)
    expect(await card.locator('[role="radio"][tabindex="0"]').count()).toBe(1)
    await radio('ALPHA').focus()
    await page.keyboard.press('ArrowUp')
    await expect.poll(() => radio('GAMMA').getAttribute('aria-checked')).toBe('true')
    await page.keyboard.press('ArrowRight')
    await expect.poll(() => radio('ALPHA').getAttribute('aria-checked')).toBe('true')
    await page.keyboard.press('End')
    await expect.poll(() => radio('GAMMA').getAttribute('aria-checked')).toBe('true')
    await page.keyboard.press('Home')
    await expect.poll(() => radio('ALPHA').getAttribute('aria-checked')).toBe('true')
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Space')
    await page.keyboard.press('Enter')
    expect(await card.locator('[role="radio"][aria-checked="true"]').count()).toBe(1)
    expect(await page.evaluate(() => window.__DSH_ACP_QUESTION_PROBE__!.stats())).toEqual({ attempts: 0, forwarded: 0 })
    await page.keyboard.press('Tab')
    expect(await cancel().evaluate((el) => el === document.activeElement)).toBe(true)
    expect(answers).toHaveLength(0)

    stage = 'theme and narrow layout'
    const materials: unknown[] = []
    for (const theme of ['light', 'dark']) {
      await host.ctx.settings.replace('ui-theme', { preference: theme })
      await expect.poll(() => activePage.evaluate(() => document.documentElement.style.colorScheme)).toBe(theme)
      for (const width of [1680, 375, 320]) {
        await page.setViewportSize({ width, height: width === 1680 ? 1000 : 640 })
        if (width !== 1680) await page.locator('[data-sidebar-collapsed="true"]').waitFor()
        await assertFits(page, card)
        materials.push(
          await card.evaluate((el) => ({
            background: getComputedStyle(el).backgroundColor,
            color: getComputedStyle(el.querySelector('[data-question-operation]')!).color,
          })),
        )
        await capture(`${theme}-${width}-selected`)
      }
    }
    writeFileSync(join(directory, 'materials.json'), JSON.stringify(materials, null, 2))
    expect(materials[0]).not.toEqual(materials[3])

    stage = 'failed submission retains state and positions'
    const before = await geometry(card)
    await page.evaluate(() => window.__DSH_ACP_QUESTION_PROBE__!.failNext())
    await submit().click()
    await card.getByRole('status').getByText('Could not submit; try again', { exact: true }).waitFor()
    expect(await radio('BETA').getAttribute('aria-checked')).toBe('true')
    expect(await submit().isEnabled()).toBe(true)
    expect(await card.innerText()).not.toContain('UI_PROBE_INTERNAL_FAILURE')
    expect(answers).toHaveLength(0)
    const failed = await geometry(card)
    expect(failed.actions).toEqual(before.actions)
    expect(failed.footer).toEqual(before.footer)
    await capture('dark-320-submit-failed')
    await host.ctx.settings.replace('locale', { preference: 'zh' })
    await card.getByRole('status').getByText('提交失败，请重试', { exact: true }).waitFor()
    expect((await geometry(card)).footer).toEqual(before.footer)
    await capture('dark-320-submit-failed-zh')
    const settled = host.whenTurnSettled(30_000)
    await submit().click()
    await settled
    expect(answers).toEqual([{ session: first, selected: ['BETA'] }])
    expect(await page.evaluate(() => window.__DSH_ACP_QUESTION_PROBE__!.stats())).toEqual({ attempts: 2, forwarded: 1 })

    stage = 'long question and long options'
    await host.ctx.settings.replace('locale', { preference: 'en' })
    spec = question(
      Array.from({ length: 20 }, (_, i) => `Long title line ${i + 1}`).join('\n'),
      Array.from({ length: 20 }, (_, i) => `Choice ${i + 1}: ${'unbrokenlabel'.repeat(8)}`),
    )
    await start('Question long content control')
    const scope = card.getByRole('region', { name: 'Authorization scope', exact: true })
    for (const width of [375, 320]) {
      await page.setViewportSize({ width, height: 640 })
      await assertFits(page, card)
      const body = card.locator('[data-question-scroll]')
      expect(await body.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true)
      const fixed = await geometry(card)
      await body.evaluate((el) => {
        el.scrollTop = el.scrollHeight
      })
      const scrolled = await geometry(card)
      expect(scrolled.header).toEqual(fixed.header)
      expect(scrolled.footer).toEqual(fixed.footer)
      expect(await body.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
      expect(await scope.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true)
      await radio(spec.options![19]!.label).click()
      await capture(`dark-${width}-long-content`)
    }
    expect(await scope.getAttribute('tabindex')).toBe('0')
    const details = card.getByRole('button', { name: 'Request details', exact: true })
    await details.focus()
    await page.keyboard.press('Shift+Tab')
    expect(await scope.evaluate((el) => el === document.activeElement)).toBe(true)
    expect(await scope.evaluate((el) => el.scrollTop)).toBe(0)
    await page.keyboard.press('End')
    await expect
      .poll(() => scope.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
      .toBeLessThanOrEqual(1)
    await capture('dark-320-authorization-scope-end')
    await page.keyboard.press('Tab')
    expect(await details.evaluate((el) => el === document.activeElement)).toBe(true)
    const longSettled = host.whenTurnSettled(30_000)
    await cancel().click()
    await longSettled
    expect(cancelled).toEqual([first])

    stage = 'scoped confirmations on short and narrow windows'
    await page.setViewportSize({ width: 1680, height: 1000 })
    spec = {
      ...question('Session A choices', ['Allow this session', 'Always allow', 'Always deny']),
      acpScopes: ['allow_session', 'allow_always', 'reject_always'],
    }
    const sessionA = await start('Question session A')
    expect(await submit().isDisabled()).toBe(true)
    await radio('Allow this session').focus()
    for (const [key, name] of [
      ['Space', 'Confirm session access'],
      ['End', 'Confirm ongoing denial'],
      ['ArrowUp', 'Confirm ongoing access'],
    ] as const) {
      await page.keyboard.press(key)
      await card.getByRole('button', { name, exact: true }).waitFor()
      for (const width of [390, 360, 344, 343, 320]) {
        await page.setViewportSize({ width, height: 480 })
        await page.locator('[data-sidebar-collapsed="true"]').waitFor()
        await assertFits(page, card)
      }
    }
    await capture('dark-320-ongoing-access')
    stage = 'Session draft retention and request reset'
    await page.setViewportSize({ width: 1680, height: 1000 })
    await page.getByRole('button', { name: 'New session', exact: true }).last().click()
    await card.waitFor({ state: 'hidden' })
    spec = { ...spec, question: 'Session B choices' }
    const sessionB = await start('Question session B')
    expect(sessionB).not.toBe(sessionA)
    expect(await submit().isDisabled()).toBe(true)
    await radio('Always deny').click()
    await page.evaluate((id) => window.__DSH_ACP_QUESTION_PROBE__!.openSession(id), sessionA)
    await expect.poll(() => card.locator('[data-question-operation]').innerText()).toBe('Session A choices')
    expect(await radio('Always allow').getAttribute('aria-checked')).toBe('true')
    await page.setViewportSize({ width: 320, height: 480 })
    await page.locator('[data-sidebar-collapsed="true"]').waitFor()
    const confirm = card.getByRole('button', { name: 'Confirm ongoing access', exact: true })
    await confirm.waitFor()
    await assertFits(page, card)
    const restored = await geometry(card)
    await page.evaluate(() => window.__DSH_ACP_QUESTION_PROBE__!.failNext())
    await confirm.press('Enter')
    await card.getByRole('status').getByText('Could not submit; try again', { exact: true }).waitFor()
    await assertFits(page, card)
    expect((await geometry(card)).actions).toEqual(restored.actions)
    await capture('dark-320-ongoing-failed')
    await host.ctx.settings.replace('locale', { preference: 'zh' })
    await card.getByRole('button', { name: '确认持续允许', exact: true }).waitFor()
    await assertFits(page, card)
    const aSettled = host.whenTurnSettled(30_000)
    await cancel().press('Enter')
    await aSettled
    expect(cancelled).toEqual([first, sessionA])
    expect(answers).toEqual([{ session: first, selected: ['BETA'] }])
    await page.evaluate((id) => window.__DSH_ACP_QUESTION_PROBE__!.openSession(id), sessionB)
    await expect.poll(() => card.locator('[data-question-operation]').innerText()).toBe('Session B choices')
    expect(await radio('Always deny').getAttribute('aria-checked')).toBe('true')
    await assertFits(page, card)
    const bSettled = host.whenTurnSettled(30_000)
    await card.getByRole('button', { name: '确认持续拒绝', exact: true }).press('Enter')
    await bSettled
    expect(answers.at(-1)).toEqual({ session: sessionB, selected: ['Always deny'] })

    stage = 'ordinary native question keeps free input'
    await host.ctx.settings.replace('locale', { preference: 'en' })
    await page.setViewportSize({ width: 1680, height: 1000 })
    spec = { ...question('Native question control'), id: 'ordinary-native-question' }
    const nativeSettled = host.whenTurnSettled(30_000)
    await writeComposerDraft(page, page.locator('[data-composer-input]').first(), 'Question native control')
    await page.getByRole('button', { name: 'Send message', exact: true }).click()
    const native = page.locator('[data-question-key]').filter({ hasText: 'Native question control' })
    await native.getByPlaceholder(/Type your answer/i).waitFor()
    expect(await card.count()).toBe(0)
    await native.getByPlaceholder(/Type your answer/i).fill('Native custom answer remains supported')
    await native.getByRole('button', { name: /Submit|Send/ }).click()
    await nativeSettled
    expect(answers.at(-1)).toEqual({
      session: sessionB,
      selected: [],
      custom: 'Native custom answer remains supported',
    })
    expect(errors).toEqual([])
  } catch (error) {
    writeFileSync(join(directory, 'failure-stage.txt'), stage)
    if (page !== undefined) {
      await page.screenshot({ path: join(directory, 'failure.png') }).catch(() => undefined)
      writeFileSync(join(directory, 'failure.html'), await page.content().catch(() => ''))
    }
    throw error
  } finally {
    await browser?.close()
    await host.close()
  }
}, 120_000)

it.each(['en', 'zh', 'follow-browser'] as const)(
  'keeps Antigravity command summaries compact and complete on the native question card (%s)',
  async (preference) => {
    const follow = preference === 'follow-browser'
    const locale = preference === 'en' ? 'en' : 'zh'
    const host = await launchAdapterWorld()
    let browser: TestBrowser | undefined
    let page: Page | undefined
    const directory = join(root, '.local/permission-command-summary', preference)
    mkdirSync(directory, { recursive: true })
    const cleanup = new AbortController()
    let pendingTurn: Promise<unknown> | undefined
    const errors: string[] = []
    const responses: acp.RequestPermissionResponse[] = []
    const wireInput = {
      CommandLine: 'printf ANTIGRAVITY_SUMMARY_MARKER',
      Cwd: host.workspaceCwd,
      WaitMsBeforeAsync: 5_000,
    }
    const options: acp.PermissionOption[] = [
      { optionId: 'always-id', kind: 'allow_always', name: 'Allow Always (risky)' },
      { optionId: 'once-id', kind: 'allow_once', name: 'Allow' },
      { optionId: 'deny-id', kind: 'reject_once', name: 'Deny' },
    ]
    try {
      // Reuse the built normalizer and permission producer. The model is a
      // scripted control; real-provider coverage belongs to live-antigravity.
      const candidate = process.env.DSH_E2E_ADAPTER_DIRECTORY ?? root
      const { hostLocale }: typeof import('../../src/host/composition/host-locale.ts') = await host.ctx.loader.import(
        pathToFileURL(join(candidate, 'lib/host/composition/host-locale.js')).href,
      )
      const permission: typeof import('../../src/domain/policy/permissions.ts') = await host.ctx.loader.import(
        pathToFileURL(join(candidate, 'lib/domain/policy/permissions.js')).href,
      )
      const antigravity: typeof import('../../src/host/tools/antigravity.ts') = await host.ctx.loader.import(
        pathToFileURL(join(candidate, 'lib/host/tools/antigravity.js')).href,
      )
      const normalized = antigravity.normalizeAntigravityPresentation(wireInput, undefined, undefined, 'bash')
      const original = structuredClone(normalized.rawInput)
      host.ctx.effect(() =>
        host.ctx.llm.registerAdapter(
          ['permission-summary-control'],
          new QuestionControl(async (request) => {
            const agent = required(host.ctx.agents.get(required(request.sessionId)))
            const service = host.ctx.get('userQuestions') as AcpNativeUserQuestionService
            responses.push(
              await permission.createAcpNativePermissionHandler({
                userQuestions: service,
                getAgent: () => agent,
                locale: hostLocale(host.ctx),
                nativeQuestionProfile: 'antigravity',
              })(
                {
                  sessionId: 'summary-control-session',
                  toolCall: {
                    toolCallId: 'summary-command',
                    title: wireInput.CommandLine,
                    kind: 'execute',
                    rawInput: normalized.rawInput,
                  },
                  options,
                },
                request.signal ? AbortSignal.any([request.signal, cleanup.signal]) : cleanup.signal,
              ),
            )
          }),
        ),
      )
      await host.ctx.agentDefaultModel.saveSelection({
        provider: 'permission-summary-control',
        model: 'question-model',
      })
      if (!follow) await host.ctx.settings.replace('locale', { preference: 'en' })
      browser = await launchBrowser({ headless: true }, follow ? 'zh-CN' : 'en-US')
      page = follow
        ? await browser.newPage({ viewport: { width: 1680, height: 1000 }, locale: 'zh-CN' })
        : await newEnglishPage(browser)
      page.setDefaultTimeout(10_000)
      page.on('pageerror', (error) => errors.push(error.message))
      await page.goto(host.authenticatedUrl)
      if (follow) {
        expect(await page.evaluate(() => navigator.languages[0])).toMatch(/^zh/i)
        await connectFreshWorkspaceZh(page, host.workspaceCwd)
        expect(hostLocale(host.ctx)).toBeUndefined()
      } else {
        await connectFreshWorkspace(page, host.workspaceCwd)
        await host.ctx.settings.replace('locale', { preference: locale })
      }
      await writeComposerDraft(page, page.locator('[data-composer-input]').first(), 'Permission summary control')
      const settled = host.whenTurnSettled(30_000)
      pendingTurn = settled.catch(() => undefined)
      await page.getByRole('button', { name: locale === 'zh' ? '发送消息' : 'Send message', exact: true }).click()
      const card = page.locator('section[data-question-key]')
      await card.waitFor()
      expect(await card.locator('[data-question-source]').innerText()).toBe(
        locale === 'zh' ? '授权请求' : 'Permission request',
      )
      const operation = card.locator('[data-question-operation]')
      const expected = [
        `${locale === 'zh' ? '命令' : 'Command'}: ${wireInput.CommandLine}`,
        `${locale === 'zh' ? '工作目录' : 'Working directory'}: ${wireInput.Cwd}`,
        locale === 'zh' ? '转入后台前等待: 5000 毫秒' : 'Wait before backgrounding: 5000 ms',
      ].join('\n')
      await expect.poll(() => operation.innerText()).toBe(expected)
      if (follow) {
        await host.ctx.settings.replace('locale', { preference: 'en' })
        await expect.poll(() => card.locator('[data-question-source]').innerText()).toBe('Permission request')
        expect(await operation.innerText()).toContain(`Command: ${wireInput.CommandLine}`)
        await host.ctx.settings.replace('locale', {})
        await expect.poll(() => operation.innerText()).toBe(expected)
        expect(await card.locator('[data-question-source]').innerText()).toBe('授权请求')
      }
      const disclosure = card.getByRole('button', {
        name: locale === 'zh' ? '请求详情' : 'Request details',
        exact: true,
      })
      expect(await disclosure.getAttribute('aria-expanded')).toBe('false')
      expect(
        await card
          .getByRole('radio')
          .evaluateAll((elements) => elements.map((element) => element.getAttribute('aria-label'))),
      ).toEqual(['Allow', 'Deny', 'Allow Always (risky)'])
      expect(await card.locator('[role="radio"][aria-checked="true"]').count()).toBe(0)
      expect(
        await card.getByRole('button', { name: locale === 'zh' ? '提交选择' : 'Submit', exact: true }).isDisabled(),
      ).toBe(true)
      expect(responses).toEqual([])
      for (const theme of ['light', 'dark']) {
        await host.ctx.settings.replace('ui-theme', { preference: theme })
        await expect.poll(() => page!.evaluate(() => document.documentElement.style.colorScheme)).toBe(theme)
        await page.setViewportSize({ width: 1680, height: 1000 })
        await page.screenshot({ path: join(directory, `${theme}-1680-pending.png`), animations: 'disabled' })
      }
      await disclosure.click()
      expect(await disclosure.getAttribute('aria-expanded')).toBe('true')
      expect(JSON.parse(await card.locator('[data-question-detail] code').innerText())).toEqual({ rawInput: original })
      await page.screenshot({ path: join(directory, 'details-1680.png'), animations: 'disabled' })
      await page.setViewportSize({ width: 390, height: 800 })
      // DSH applies its narrow columns after a ResizeObserver and an animation frame.
      await page.locator('[data-sidebar-collapsed="true"]').waitFor()
      const bounds = await card.evaluate((element) => {
        const box = element.getBoundingClientRect()
        const footer = element.querySelector('footer')!.getBoundingClientRect()
        return {
          left: box.left,
          right: box.right,
          top: box.top,
          bottom: box.bottom,
          footerBottom: footer.bottom,
          scrollWidth: element.scrollWidth,
          clientWidth: element.clientWidth,
        }
      })
      expect(bounds.left).toBeGreaterThanOrEqual(0)
      expect(bounds.right).toBeLessThanOrEqual(391)
      expect(bounds.top).toBeGreaterThanOrEqual(0)
      expect(bounds.bottom).toBeLessThanOrEqual(801)
      expect(bounds.footerBottom).toBeLessThanOrEqual(bounds.bottom + 1)
      expect(bounds.scrollWidth).toBeLessThanOrEqual(bounds.clientWidth)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
      await page.setViewportSize({ width: 1680, height: 1000 })
      await disclosure.click()
      await card.getByRole('radio', { name: 'Allow Always (risky)', exact: true }).click()
      await card
        .getByRole('button', { name: locale === 'zh' ? '确认持续允许' : 'Confirm ongoing access', exact: true })
        .waitFor()
      expect(responses).toEqual([])
      await card.getByRole('radio', { name: 'Allow', exact: true }).click()
      await card.getByRole('button', { name: locale === 'zh' ? '提交选择' : 'Submit', exact: true }).click()
      await settled
      expect(responses).toEqual([{ outcome: { outcome: 'selected', optionId: 'once-id' } }])
      expect(normalized.rawInput).toEqual(original)
      expect(wireInput).toEqual({
        CommandLine: 'printf ANTIGRAVITY_SUMMARY_MARKER',
        Cwd: host.workspaceCwd,
        WaitMsBeforeAsync: 5_000,
      })
      expect(errors).toEqual([])
    } catch (error) {
      if (page !== undefined)
        await page.screenshot({ path: join(directory, 'failure.png'), animations: 'disabled' }).catch(() => undefined)
      throw error
    } finally {
      // End an unanswered fixture request and drain the host's turn flush before disposing it.
      cleanup.abort()
      await pendingTurn
      await browser?.close()
      await host.close()
    }
  },
  60_000,
)
