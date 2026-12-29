import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { ACP_CURRENT_CONFIG_MODEL_ID } from '../../../src/contract/model-selection.ts'
import { SessionReviewActivity } from '../../../src/host/approval-review/session-activity.ts'
import { AcpStubAdapter } from '../../../src/host/composition/llm-stub.ts'
import { profilePermissionHandlers } from '../../../src/host/composition/profile-permissions.ts'
import { AcpClientConnection } from '../../../src/protocol/v1/connection.ts'
import { AcpSessionRuntime } from '../../../src/runtime/session/session-runtime.ts'
import { sharedTestSubprocess } from '../../fixtures/subprocess-seam-testing.ts'

// The mock owns its sign-in marker. Record method names only, never request bodies.
const script = `
const fs = require('node:fs'), mode = process.env.SCENARIO
let authorized = mode === 'signed-in' || fs.existsSync('authorized')
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id, method, params} = JSON.parse(line)
  fs.appendFileSync('calls', method + '\\n')
  const send = body => process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,...body}) + '\\n')
  const fail = (code, message) => send({error:{code,message,data:{token:'PRIVATE_TEST_VALUE'}}})
  const secret = 'https://accounts.example.invalid/oauth?state=PRIVATE_TEST_VALUE'
  if (method === 'initialize') {
    const auth = {id:'oauth-personal', name:'Google'}
    if (mode === 'terminal') Object.assign(auth, {type:'terminal', args:['login']})
    send({result:{protocolVersion:1, agentCapabilities:{}, authMethods:mode === 'missing' ? [] : [auth]}})
  }
  if (method === 'session/new') {
    if (mode === 'other-error') return fail(-32603,'Internal error')
    if (!authorized || mode === 'retry-failure') return fail(-32000,'Authentication required ' + secret)
    send({result:{sessionId:'session'}})
  }
  if (method === 'authenticate') {
    if (params.methodId !== 'oauth-personal') return fail(-32602,'Invalid method')
    process.stderr.write(secret + '\\n')
    if (mode === 'timeout') return
    if (mode === 'denied') return fail(-32800,'Cancelled ' + secret)
    if (mode === 'failure') return fail(-32603,secret)
    fs.writeFileSync('authorized','yes')
    authorized = true
    send({result:{}})
  }
  if (method === 'session/prompt') send({result:{stopReason:'end_turn'}})
})
`

async function fixture(scenario: string, runtime: 'antigravity' | 'codex' = 'antigravity') {
  const cwd = mkdtempSync(join(tmpdir(), 'acp-oauth-'))
  const subprocess = (await sharedTestSubprocess()).seam
  const config = { name: 'Work', command: 'agy-xq', args: ['acp'], env: { SCENARIO: scenario }, runtime }
  const plan = { argv: [process.execPath, '-e', script], env: config.env }
  const runs: AcpSessionRuntime[] = []
  onTestFinished(async () => {
    await Promise.all(runs.map((run) => run.close()))
    rmSync(cwd, { recursive: true, force: true })
    vi.restoreAllMocks()
  })
  const owner = {}
  const ask = vi.fn(async () => ({ answers: [{ id: 'antigravity-oauth', selected: ['Authorize ACP'] }] }))
  const binding = { getAgent: (): unknown => owner, userQuestions: { ask }, isUnattended: () => false }
  const handlers = profilePermissionHandlers('local', config, runtime, {
    questions: () => binding,
    reviewScope: () => undefined,
    reviewModels: () => undefined,
    reviewActivity: new SessionReviewActivity(() => {}),
    sidecar: undefined,
    log: undefined,
  })
  const open = () => {
    const run = new AcpSessionRuntime({
      ...handlers,
      profileId: 'work',
      config,
      cwd,
      subprocess,
      prepareLaunch: async () => ({ ...plan, spawnPlan: plan }),
    })
    runs.push(run)
    return run
  }
  const probe = new AcpStubAdapter({
    agents: () => new Map([['acp-work', config]]),
    subprocess: { ok: true, seam: subprocess },
    prepareProbe: async () => ({ cwd, plan, cleanup: () => {} }),
  })
  return { open, probe, binding, ask, calls: () => readFileSync(join(cwd, 'calls'), 'utf8').trim().split('\n') }
}

it('keeps discovery passive, authorizes once before dispatch and lets the Agent reuse login in a fresh process', async () => {
  const { open, probe, calls, ask } = await fixture('fresh')
  for (let i = 0; i < 2; ++i)
    expect(await probe.listModels('acp-work')).toMatchObject([{ id: ACP_CURRENT_CONFIG_MODEL_ID }])
  expect(probe.probeSnapshot('acp-work')?.result).toMatchObject({ kind: 'error', personalOAuth: true })
  expect(JSON.stringify(probe.probeSnapshot('acp-work')?.result)).not.toMatch(/PRIVATE_TEST_VALUE|accounts\.example/)
  expect(calls()).toEqual(['initialize', 'session/new'])
  const run = open()
  await Promise.all([run.start(), run.start()])
  await run.prompt([{ type: 'text', text: 'one' }], () => {})
  await run.close()
  await open().start()
  expect(calls()).toEqual([
    'initialize',
    'session/new',
    'initialize',
    'session/new',
    'authenticate',
    'session/new',
    'session/prompt',
    'initialize',
    'session/new',
  ])
  expect(ask).toHaveBeenCalledOnce()
  expect(ask).toHaveBeenCalledWith(
    expect.objectContaining({
      questions: [
        expect.objectContaining({
          detail: expect.stringContaining('login --no-browser'),
          intent: expect.objectContaining({ kind: 'approval', approve: 'Authorize ACP', reject: 'Cancel' }),
          options: [{ label: 'Cancel' }, { label: 'Authorize ACP' }],
        }),
      ],
    }),
  )
})

it('leaves an already authorized process alone', async () => {
  const { open, calls, ask } = await fixture('signed-in')
  await open().start()
  expect(calls()).toEqual(['initialize', 'session/new'])
  expect(ask).not.toHaveBeenCalled()
})

it.each(['missing', 'terminal', 'other-error', 'codex'])('does not offer authorization for %s', async (mode) => {
  const { open, probe, calls, ask } = await fixture(mode, mode === 'codex' ? 'codex' : 'antigravity')
  await expect(probe.listModels('acp-work')).rejects.toThrow()
  await expect(open().start()).rejects.toThrow(mode === 'missing' || mode === 'terminal' ? /did not offer/ : /ACP/)
  expect(ask).not.toHaveBeenCalled()
  expect(calls()).not.toContain('authenticate')
})

it.each(['cancel', 'stale', 'unattended', 'abort', 'custom'])('refuses consent after %s', async (mode) => {
  const { open, calls, ask, binding } = await fixture('fresh')
  const controller = new AbortController()
  binding.isUnattended = () => mode === 'unattended'
  ask.mockImplementationOnce(async () => {
    if (mode === 'stale') binding.getAgent = () => undefined
    if (mode === 'abort') controller.abort()
    return {
      answers: [
        {
          id: 'antigravity-oauth',
          selected: [mode === 'cancel' ? 'Cancel' : 'Authorize ACP'],
          ...(mode === 'custom' && { custom: 'yes' }),
        },
      ],
    }
  })
  await expect(open().start(controller.signal)).rejects.toThrow(/cancel|interactive|abort/i)
  expect(calls()).toEqual(['initialize', 'session/new'])
})

it('stops a pending confirmation and ignores a late approval', async () => {
  const { open, ask, calls } = await fixture('fresh')
  const entered = Promise.withResolvers<void>()
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof ask>>>()
  ask.mockImplementationOnce(() => {
    entered.resolve()
    return pending.promise
  })
  const controller = new AbortController()
  const start = open().start(controller.signal)
  await entered.promise
  controller.abort()
  await expect(start).rejects.toThrow(/abort/i)
  pending.resolve({ answers: [{ id: 'antigravity-oauth', selected: ['Authorize ACP'] }] })
  expect(calls()).toEqual(['initialize', 'session/new'])
})

it.each([
  ['failure', /failed/],
  ['denied', /cancel/i],
  ['timeout', /timed out/],
  ['retry-failure', /retry failed/],
] as const)('stops on %s without leaking diagnostics or sending a prompt', async (mode, message) => {
  const { open, calls, ask } = await fixture(mode)
  const original = AcpClientConnection.prototype.authenticate
  let diagnostic: string[] = []
  vi.spyOn(AcpClientConnection.prototype, 'authenticate').mockImplementation(async function (
    this: AcpClientConnection,
    method,
    options,
  ) {
    try {
      await original.call(this, method, { ...options, timeoutMs: mode === 'timeout' ? 100 : 5000 })
    } finally {
      diagnostic = this.stderrLines()
    }
  })
  const error = await open()
    .prompt([{ type: 'text', text: 'once' }], () => {})
    .catch((reason: Error) => reason)
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).message).toMatch(message)
  expect((error as Error).cause).toBeUndefined()
  expect(JSON.stringify([diagnostic, error, ask.mock.calls])).not.toMatch(/PRIVATE_TEST_VALUE|accounts\.example/)
  expect(calls()).toEqual([
    'initialize',
    'session/new',
    'authenticate',
    ...(mode === 'retry-failure' ? ['session/new'] : []),
  ])
  expect(ask).toHaveBeenCalledOnce()
})
