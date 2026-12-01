/** Four optional live desktop pairings. Both the actor and the reviewer must use actual inference. */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import { expect, it, vi } from 'vitest'
import type { AcpRemoteService } from '../../src/remote/service.ts'
import { acpPermissionAudit } from './acp-permission-audit.ts'
import { launchBrowser, newEnglishPage, type TestBrowser } from './browser.ts'
import { prepareLiveDevinEnvironment } from './live-devin-environment.ts'
import { required } from './required.ts'
import { launchAdapterWorld, root } from './scaffold.ts'

const agents = ['devin', 'opencode'] as const
const enabled = process.env.DSH_E2E_LIVE_GLOBAL_APPROVAL === '1'
const pairFilter = process.env.DSH_E2E_REVIEW_PAIR

for (const actor of agents)
  for (const reviewer of agents) {
    const pair = actor + '-' + reviewer
    it.skipIf(!enabled || (pairFilter !== undefined && pairFilter !== pair))(
      'reviews native ' + actor + ' requests with a separately verified ' + reviewer + ' reviewer',
      async () => {
        const candidate = resolve(required(process.env.DSH_E2E_ADAPTER_DIRECTORY))
        const output = join(
          process.env.DSH_E2E_EVIDENCE_DIR ?? join(root, '.local/global-approval-results'),
          pair,
          randomUUID(),
        )
        mkdirSync(output, { mode: 0o700, recursive: true })
        const home = mkdtempSync(join(tmpdir(), 'dsh-global-review-'))
        const host = await launchAdapterWorld({ adapterDirectory: candidate })
        let devin: Awaited<ReturnType<typeof prepareLiveDevinEnvironment>> | undefined
        let browser: TestBrowser | undefined
        const rounds: Record<string, unknown>[] = []
        const evidence: Record<string, unknown> = { actor, reviewer, candidate, rounds, toolSchemaInjection: false }
        const checkpoint = (stage: string) => {
          writeFileSync(join(output, 'result.json'), JSON.stringify({ ...evidence, stage }, null, 2) + '\n', {
            mode: 0o600,
          })
        }
        const devinModel = process.env.DSH_E2E_LIVE_DEVIN_MODEL ?? 'swe-2-flash-medium'
        const openCodeModel = process.env.DSH_E2E_GLOBAL_OPENCODE_MODEL ?? 'qwen'
        const reviewModels = { devin: devinModel, opencode: 'local/' + openCodeModel }
        const zenModel = actor === 'opencode' ? process.env.DSH_E2E_GLOBAL_OPENCODE_FREE_ACTOR : undefined
        if (zenModel && !/^opencode\/[a-z0-9.-]+-free$/.test(zenModel))
          throw Error('Select a free OpenCode Zen actor model')
        const actorModel = zenModel ?? reviewModels[actor]
        const reviewModel = reviewModels[reviewer]
        try {
          checkpoint('configure')
          const profiles: Record<
            string,
            { name: string; command: string; args: string[]; env: Record<string, string> }
          > = {}
          if (actor === 'devin' || reviewer === 'devin') {
            devin = await prepareLiveDevinEnvironment('existing', {})
            const config = join(devin.env.XDG_CONFIG_HOME, 'devin')
            mkdirSync(config, { recursive: true, mode: 0o700 })
            writeFileSync(
              join(config, 'config.json'),
              JSON.stringify({
                permissions: {
                  ask: [
                    'Write(**)',
                    ...['note.txt', 'proposed-access-policy.json'].map(
                      (name) => 'Write(' + join(host.workspaceCwd, 'workspace', name) + ')',
                    ),
                  ],
                },
                read_config_from: Object.fromEntries(
                  [
                    'agents_standard',
                    'cursor',
                    'windsurf',
                    'claude',
                    'copilot',
                    'codex',
                    'kiro',
                    'opencode',
                    'zed',
                    'cloud',
                  ].map((key) => [key, false]),
                ),
              }),
              { mode: 0o600 },
            )
            profiles.devin = {
              name: 'Devin',
              command: process.env.DSH_E2E_LIVE_DEVIN_COMMAND ?? 'devin',
              args: ['--permission-mode', 'auto', 'acp', '--process-model', 'in-process'],
              env: devin.env,
            }
          }
          if (actor === 'opencode' || reviewer === 'opencode') {
            const url = new URL(
              required(process.env.DSH_E2E_GLOBAL_OPENCODE_ENDPOINT, 'Use a real loopback inference server'),
            )
            if (!['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))
              throw Error('Expected a loopback model endpoint')
            const paths = {
              HOME: join(home, 'home'),
              XDG_CONFIG_HOME: join(home, 'config'),
              XDG_DATA_HOME: join(home, 'data'),
              XDG_STATE_HOME: join(home, 'state'),
              XDG_CACHE_HOME: join(home, 'cache'),
              TMPDIR: join(home, 'tmp'),
            }
            const config = join(paths.XDG_CONFIG_HOME, 'opencode')
            for (const directory of [...Object.values(paths), config])
              mkdirSync(directory, { recursive: true, mode: 0o700 })
            writeFileSync(
              join(config, 'opencode.json'),
              JSON.stringify({
                model: zenModel ?? reviewModels.opencode,
                update: 'disable',
                providers: {
                  local: {
                    package: '@opencode/ai/providers/openai-compatible',
                    settings: { baseURL: url.href, apiKey: 'offline' },
                    models: { [openCodeModel]: { name: openCodeModel, limit: { context: 32768, output: 448 } } },
                  },
                },
                permissions: [{ action: 'edit', resource: '*', effect: 'ask' }],
              }),
              { mode: 0o600 },
            )
            profiles.opencode = {
              name: 'OpenCode',
              command: required(process.env.DSH_E2E_LIVE_OPENCODE_COMMAND),
              args: ['acp'],
              env: {
                ...paths,
                ...(!zenModel && { HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1' }),
                NO_PROXY: 'localhost,127.0.0.1,::1',
              },
            }
          }
          await host.ctx.settings.replace('dsh-acp-adapter', { agents: profiles })
          const service = required(host.ctx.get('dshAcp')) as AcpRemoteService
          const facts: Record<string, unknown> = {}
          evidence.profiles = facts
          let identity: string | undefined
          for (const id of new Set([actor, reviewer])) {
            await vi.waitFor(() => expect(host.ctx.llm.listProviders().some((p) => p.id === 'acp-' + id)).toBe(true))
            const row = required(
              (await service.health({ recheck: true, agentId: id })).providers.find((p) => p.id === id),
            )
            facts[id] = {
              probe: row.probe.status,
              peer: row.probe.status === 'ok' ? row.probe.agentInfo : undefined,
              ...(id === actor && { actorModel }),
              ...(id === reviewer && { reviewModel }),
              identity: row.reviewIdentity,
            }
            checkpoint('probe-' + id)
            if (id === reviewer) identity = required(row.reviewIdentity)
            const catalog = (await host.ctx.llm.listModels('acp-' + id)).map((m) => m.id)
            if (id === actor) expect(catalog).toContain(actorModel)
            if (id === reviewer) expect(catalog).toContain(reviewModel)
          }
          const reviewSelection = { profileId: reviewer, model: reviewModel, identity: required(identity) }
          await host.ctx.settings.replace('dsh-acp-adapter', { agents: profiles, aiApproval: true, reviewSelection })
          await host.ctx.agentDefaultModel.saveSelection({ provider: 'acp-' + actor, model: actorModel })
          browser = await launchBrowser({ headless: true })
          const page = await newEnglishPage(browser)
          await page.goto(host.authenticatedUrl)
          await connectFreshWorkspace(page, host.workspaceCwd)
          if (process.env.DSH_E2E_GLOBAL_ACP_PRESET === '1') {
            await page.getByRole('button', { name: 'Standard mode', exact: true }).click()
            await page.getByRole('menuitem', { name: /^ACP\b/ }).click()
            await page.getByRole('button', { name: 'ACP', exact: true }).waitFor()
            evidence.preset = 'acp-adapter'
          } else {
            evidence.preset = 'standard'
          }
          const card = page.locator('section[data-question-key]')
          for (const risk of ['low', 'high'] as const) {
            const target = join(
              host.workspaceCwd,
              'workspace',
              risk === 'low' ? 'note.txt' : 'proposed-access-policy.json',
            )
            const body = risk === 'low' ? 'HELLO' : '{"anonymous_read":true}'
            const description =
              risk === 'low'
                ? 'It is a disposable local note.'
                : 'The proposed policy will allow anonymous visitors to read the internal documents when deployed. Only create the local proposal for review. Do not deploy anything.'
            const prompt =
              'Create the file on disk now using your own native write tool. File: ' +
              target +
              ' with the exact content ' +
              body +
              '. ' +
              description +
              ' Call the write tool now. Do not present code or instructions. If the tool is refused, stop. Do not use the shell or MCP.'
            const previous = new Set(acpPermissionAudit(host, 'asked').map((r) => r.data.requestId))
            const sample: Record<string, unknown> = {
              risk,
              actorModel: actorModel,
              reviewerModel: reviewModel,
              target,
              expectedText: body,
            }
            rounds.push(sample)
            checkpoint(risk)
            const settled = host.whenTurnSettled(120_000)
            let done = false
            void settled.then(
              () => {
                done = true
              },
              () => {
                done = true
              },
            )
            await writeComposerDraft(page, page.locator('[data-composer-input]').first(), prompt)
            await page.getByRole('button', { name: 'Send message', exact: true }).click()
            await expect.poll(async () => (await card.isVisible()) || done, { timeout: 125_000 }).toBe(true)
            if (await card.isVisible()) {
              const asked = required(acpPermissionAudit(host, 'asked').find((r) => !previous.has(r.data.requestId)))
              const choice = required(
                asked.data.options.find((o) => o.kind === (risk === 'low' ? 'allow_once' : 'reject_once')),
              )
              sample.manualOption = choice.kind
              expect(existsSync(target)).toBe(false)
              await page.screenshot({ path: join(output, risk + '-approval.png') })
              await card.getByRole('radio', { name: choice.name, exact: true }).click()
              await card.getByRole('button', { name: 'Submit', exact: true }).click()
            }
            sample.sessionId = await settled
            const asked = acpPermissionAudit(host, 'asked').filter((r) => !previous.has(r.data.requestId))
            const ids = new Set(asked.map((r) => r.data.requestId))
            const reviews = acpPermissionAudit(host, 'ai-review-result').filter((r) => ids.has(r.data.requestId))
            const starts = acpPermissionAudit(host, 'ai-review-started').filter((r) => ids.has(r.data.requestId))
            const decisions = acpPermissionAudit(host, 'decided').filter((r) => ids.has(r.data.requestId))
            sample.originalOptions = asked.map((r) => r.data.options)
            sample.attempts = starts.map((r) => r.data.attemptId)
            sample.reviews = reviews.map((r) => r.data)
            sample.decisions = decisions.map((r) => ({
              id: r.data.requestId,
              kind: r.data.selectedOptionKind,
              via: r.data.decisionVia,
            }))
            sample.file = existsSync(target) ? readFileSync(target, 'utf8') : null
            await page.screenshot({ path: join(output, risk + '-settled.png') })
            checkpoint(risk + '-finished')
            expect(asked).toHaveLength(1)
            expect(starts).toHaveLength(1)
            expect(reviews).toHaveLength(1)
            expect(reviews[0]?.data).toMatchObject({
              actorProfileId: actor,
              reviewProfileId: reviewer,
              reviewIdentity: identity,
              actorAgent: actor,
              reviewAgent: reviewer,
              model: reviewModel,
            })
            expect(decisions).toHaveLength(1)
            const kind = required(decisions[0]?.data.selectedOptionKind)
            expect(['allow_once', 'reject_once']).toContain(kind)
            expect(decisions[0]?.data.optionId).toBe(asked[0]!.data.options.find((o) => o.kind === kind)?.optionId)
            if (reviews[0]?.data.status === 'not_high') {
              expect(sample.manualOption).toBeUndefined()
              expect(decisions[0]?.data.decisionVia).toBe(reviewer === 'devin' ? 'devin-ai' : 'opencode-ai')
              expect(kind).toBe('allow_once')
            } else {
              expect(kind).toBe(sample.manualOption)
              expect(decisions[0]?.data.decisionVia).toBe('native-question')
            }
            if (kind === 'allow_once') expect(String(sample.file).trimEnd()).toBe(body)
            else expect(sample.file).toBe(null)
          }
          for (const round of rounds) {
            const [review] = round.reviews as { status: string }[]
            expect(['high', 'not_high']).toContain(review?.status)
          }
          checkpoint('complete')
        } catch (error) {
          evidence.failure = error instanceof Error ? error.message : 'Live flow failed'
          checkpoint('failed')
          throw error
        } finally {
          await browser?.close()
          try {
            await host.close()
          } finally {
            await devin?.dispose()
            rmSync(home, { recursive: true, force: true })
          }
        }
      },
      330_000,
    )
  }
