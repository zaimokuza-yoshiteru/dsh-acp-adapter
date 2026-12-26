import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { ACP_AGENT_MANAGED_MODEL_ID, ACP_CURRENT_CONFIG_MODEL_ID } from '../../../src/contract/model-selection.ts'
import { createUserMessage, markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { createAcpSidecar, modeIntentBindingKey, type AcpBindingData } from '../../../src/persistence/sidecar.ts'
import { acpLaunchFingerprint } from '../../../src/domain/session/launch-fingerprint.ts'
import { AcpProfileAdapter } from '../../../src/host/composition/profile-adapter.ts'
import { AcpSessionRuntime } from '../../../src/runtime/session/session-runtime.ts'
import { withSessionFacts } from '../../support/session-facts.ts'
import { sharedTestSubprocess } from '../../fixtures/subprocess-seam-testing.ts'

const id = 'host' as never
const nativeId = 'original-82751'

async function fixture(scenario: string) {
  const cwd = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'dsh-launch-')))
  const sidecar = createAcpSidecar({ root: cwd })
  const agentName = scenario === 'managed-disconnected' ? 'codebuddy-code' : 'fixture-agent'
  const journal = path.join(cwd, 'rpc.jsonl')
  const release = path.join(cwd, 'release')
  const peer = path.join(cwd, 'agent.cjs')
  writeFileSync(
    peer,
    `
    const fs = require('node:fs')
    const send = (message) => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...message})+'\\n')
    const log = (entry) => fs.appendFileSync(${JSON.stringify(journal)}, JSON.stringify({pid:process.pid, ...entry})+'\\n')
    const input = require('node:readline').createInterface({input:process.stdin})
    process.on('exit', () => log({method:'exit'}))
    input.on('line', line => {
      const {id,method,params} = JSON.parse(line)
      const edited = process.env.LOG_DETAIL === 'verbose'
      log({method, params, edited, argv:process.execArgv})
      if (method === 'initialize') send({id,result:{protocolVersion:1,
        agentInfo:{name:${JSON.stringify(agentName)},version:'2'},
        agentCapabilities:${JSON.stringify(scenario === 'resume-only' ? { sessionCapabilities: { resume: {} } } : { loadSession: true })}}})
      else if (method === 'session/load' || method === 'session/resume') {
        const respond = () => {
          if (edited && ${JSON.stringify(scenario === 'external-lock')} && !fs.existsSync(${JSON.stringify(release)})) {
            send({id,error:{code:-32015,message:'session_locked: another client owns this session',data:{'cognition.ai/errorKind':'session_locked','cognition.ai/retryable':true}}}); return
          }
          if (method === 'session/load') send({method:'session/update',params:{sessionId:params.sessionId,
            update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Previously compacted history'}}}})
          send({id,result:{configOptions:[{id:'model', category:'model',name:'Model',type:'select',currentValue:'fixture-model',options:[{value:'fixture-model',name:'Fixture'}]}]}})
        }
        if (edited && ${JSON.stringify(['join', 'dispatch-race', 'config-race'].includes(scenario))}) {
          const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) {clearInterval(timer);respond()} }, 5)
        } else respond()
      } else if (method === 'session/prompt') send({id,result:{stopReason:'end_turn'}})
      else if (id != null) send({id,error:{code:-32601,message:'unexpected RPC'}})
    })
  `,
  )
  const initial = {
    name: 'fixture',
    command: process.execPath,
    args: [peer],
    env: (scenario === 'remote-legacy' ? { Mixed_Profile: 'original' } : {}) as Record<string, string>,
  }
  const edited = { ...initial, args: ['--no-warnings', peer], env: { LOG_DETAIL: 'verbose' } }
  let profile = initial
  const binding: AcpBindingData = {
    provider: 'acp-test',
    agentSessionId: nativeId,
    profileId: 'test',
    canonicalCwd: cwd,
    launchFingerprint: acpLaunchFingerprint({
      profileId: 'test',
      ...(['legacy-windows', 'remote-legacy'].includes(scenario) && { platform: 'linux' as const }),
      config: scenario === 'wrapper-moved' ? { ...initial, command: 'former-wrapper' } : initial,
    }),
    agent: { name: agentName },
    ...(scenario === 'remote-exact' && { executionHost: 'local' as const }),
    ...(scenario === 'remote-legacy' && { executionHost: 'unidentified' as const }),
    protocolVersion: 1,
    capabilityHash: 'caps',
    configHash: 'config',
    generation: 1,
    bindingEpoch: 1,
    committedPromptOrdinal: 1,
    historyBaseSeq: 0,
    establishedAt: 1,
    dshCommittedSeq: 3,
  }
  await sidecar.append(id, { kind: 'binding', data: binding })
  const input = createUserMessage({
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'Continue the original job.' }],
  })
  const session = withSessionFacts({
    header: { cwd },
    managedModelRoute: () => scenario === 'managed-disconnected',
    snapshotEvents: () => [
      { type: 'step/start', seq: 4, data: { turn: 2, step: 0 } },
      { type: 'user/message', seq: 5, data: input },
    ],
  })
  const subprocess = await sharedTestSubprocess()
  const subject = new AcpProfileAdapter(
    'test',
    () => profile,
    {
      ok: true,
      seam: { ...subprocess.seam, ...(!scenario.startsWith('remote') && { localExecution: true as const }) },
    },
    () => session,
    {
      begin: (record, prior) => sidecar.beginDispatch(record as never, prior),
      settle: (session, key) => sidecar.settleDispatch(session as never, key),
      read: (session, key) => sidecar.readDispatch(session as never, key),
    },
    undefined,
    undefined,
    sidecar,
  )
  const rpc = () =>
    existsSync(journal)
      ? readFileSync(journal, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map(
            (line) =>
              JSON.parse(line) as {
                pid: number
                method: string
                params?: { sessionId?: string }
                edited: boolean
                argv: string[]
              },
          )
      : []
  return {
    binding,
    subject,
    sidecar,
    rpc,
    cwd,
    session,
    moveWindowsState: () => {
      profile = { ...initial, env: { APPDATA: path.join(cwd, 'different-state') } }
    },
    edit: () => {
      profile = edited
    },
    editAgain: () => {
      profile = { ...edited, env: { LOG_DETAIL: 'changed-again' } }
    },
    release: () => writeFileSync(release, ''),
    async send(model = ACP_CURRENT_CONFIG_MODEL_ID) {
      const opts = markAgentLoopRequest({
        provider: 'acp-test',
        model,
        sessionId: id as never,
        messages: [input],
      })
      for await (const _chunk of subject.stream(opts)) {
        /* consume */
      }
    },
    async close() {
      await subject.close()
      await sidecar.dispose()
      rmSync(cwd, { recursive: true, force: true })
    },
  }
}

it.runIf(process.platform === 'win32')(
  'verifies a legacy Windows ID once, then blocks a changed data root before sending it',
  async () => {
    const f = await fixture('legacy-windows')
    try {
      await f.send()
      expect(f.rpc().filter(({ method }) => method === 'session/load' || method === 'session/prompt')).toMatchObject([
        { method: 'session/load', params: { sessionId: nativeId } },
        { method: 'session/prompt', params: { sessionId: nativeId } },
      ])
      expect(await f.sidecar.readLatestBinding(id)).toMatchObject({
        binding: {
          bindingEpoch: 2,
          agentSessionId: nativeId,
          launchFingerprint: {
            nativeStateEnv: expect.arrayContaining([expect.objectContaining({ key: 'USERPROFILE' })]),
          },
        },
      })
      f.moveWindowsState()
      const before = f.rpc().length
      await expect(f.send()).rejects.toThrow()
      expect(
        f
          .rpc()
          .slice(before)
          .filter(({ method }) => ['session/load', 'session/resume', 'session/prompt'].includes(method)),
      ).toEqual([])
      expect(await f.sidecar.readRecoveryState(id)).toMatchObject({
        kind: 'reconciliation-required',
        cause: 'profile-changed',
      })
    } finally {
      await f.close()
    }
  },
)

it.each(['load-only', 'resume-only', 'join'])(
  'hands the ID to exactly one new process and dispatches there (%s)',
  async (scenario) => {
    const f = await fixture(scenario)
    try {
      await f.subject.retryOriginal(id)
      const firstPid = f.rpc()[0]!.pid
      f.edit()
      const sending = f.send()
      if (scenario === 'join') {
        await vi.waitFor(() => expect(f.rpc().some((r) => r.edited && r.method === 'session/load')).toBe(true))
        const reconnect = f.subject.retryOriginal(id)
        const confirm = f.subject.confirmModelSwitch(
          id,
          f.session,
          f.binding,
          { provider: 'acp-test', model: 'fixture-model' },
          new AbortController().signal,
        )
        f.release()
        await Promise.all([reconnect, confirm, sending])
      } else await sending
      const rpc = f.rpc()
      const oldExit = rpc.findIndex((r) => r.method === 'exit' && r.pid === firstPid)
      const init = rpc.findIndex((r) => r.edited && r.method === 'initialize')
      expect(oldExit).toBeGreaterThan(-1)
      expect(init).toBeGreaterThan(oldExit)
      const requests = rpc.filter((r) => r.edited)
      const method = scenario === 'resume-only' ? 'session/resume' : 'session/load'
      expect(requests.map((r) => r.method)).toEqual(['initialize', method, 'session/prompt'])
      expect(new Set(requests.map((r) => r.pid)).size).toBe(1)
      expect(requests[0]!.argv).toContain('--no-warnings')
      expect(requests[1]!.params?.sessionId).toBe(nativeId)
      expect(requests[2]!.params?.sessionId).toBe(nativeId)
      expect(await f.sidecar.readLatestBinding(id)).toMatchObject({
        binding: { bindingEpoch: 2, agentSessionId: nativeId, committedPromptOrdinal: 2 },
      })
    } finally {
      await f.close()
    }
  },
)

it.each(['dispatch-uncertain', 'dispatch-race', 'config-race', 'external-lock'])(
  'preserves the binding and never sends the prompt after %s',
  async (scenario) => {
    const f = await fixture(scenario)
    try {
      const beginDispatch = () =>
        f.sidecar.beginDispatch({
          dshSessionId: id,
          key: 'pending',
          provider: 'acp-test',
          model: 'previous',
          state: 'dispatch-uncertain',
          createdAt: 1,
        })
      f.edit()
      if (scenario === 'dispatch-uncertain') await beginDispatch()
      const restoring = expect(f.send()).rejects.toThrow(
        scenario === 'external-lock' ? 'Another Agent client has the original session open.' : undefined,
      )
      if (scenario === 'dispatch-race' || scenario === 'config-race') {
        await vi.waitFor(() => expect(f.rpc().some((r) => r.method === 'session/load')).toBe(true))
        if (scenario === 'dispatch-race') await beginDispatch()
        else f.editAgain()
        f.release()
      }
      await restoring
      expect(await f.sidecar.readLatestBinding(id)).toMatchObject({ binding: f.binding })
      expect(f.rpc().some((r) => ['session/new', 'session/prompt'].includes(r.method))).toBe(false)
      if (scenario === 'dispatch-uncertain') expect(f.rpc()).toHaveLength(0)
      if (scenario === 'external-lock') {
        expect(await f.sidecar.readRecoveryState(id)).toMatchObject({
          kind: 'reconnect-required',
          detail: expect.stringContaining('session_locked'),
        })
        f.release()
        await f.send()
        const prompts = f.rpc().filter((call) => call.method === 'session/prompt')
        expect(prompts).toMatchObject([{ params: { sessionId: nativeId } }])
      }
    } finally {
      await f.close()
    }
  },
)

it.each(['disconnected', 'managed-disconnected', 'manual-disconnected', 'manual-crash', 'manual-auto-paused'])(
  'preserves the lost prompt guard through %s launch migration and only dispatches new input',
  async (scenario) => {
    const f = await fixture(scenario)
    const model = scenario === 'managed-disconnected' ? ACP_AGENT_MANAGED_MODEL_ID : ACP_CURRENT_CONFIG_MODEL_ID
    try {
      await f.sidecar.beginDispatch({
        dshSessionId: id,
        key: 'lost',
        provider: 'acp-test',
        model: ACP_CURRENT_CONFIG_MODEL_ID,
        state: 'dispatch-uncertain',
        createdAt: 1,
        provenance: {
          turn: 1,
          step: 0,
          startSeq: 0,
          endSeq: null,
          anchorMessageId: 'old',
          acceptedMessageIds: ['old'],
        },
      })
      if (scenario === 'manual-auto-paused') await f.sidecar.blockUnconfirmedAutoResume(id)
      else if (scenario !== 'manual-crash')
        await f.sidecar.writeRecoveryState({
          dshSessionId: id,
          kind: 'outcome-unknown',
          cause: 'transport-disconnected',
          disconnectedDispatchKey: 'lost',
          provider: 'acp-test',
          acpSessionId: nativeId,
          generation: 1,
          updatedAt: 2,
        })
      const commit = f.sidecar.commitVerifiedLaunch.bind(f.sidecar)
      let checked = false
      vi.spyOn(f.sidecar, 'commitVerifiedLaunch').mockImplementation(async (...args) => {
        const result = await commit(...args)
        expect(await f.sidecar.readDispatch(id, 'lost')).toMatchObject({ state: 'dispatch-uncertain' })
        expect(await f.sidecar.readRecoveryState(id)).toMatchObject({
          kind: 'outcome-unknown',
          disconnectedDispatchKey: 'lost',
        })
        checked = true
        return result
      })
      f.edit()
      if (scenario.startsWith('manual-')) {
        if (scenario !== 'manual-disconnected') {
          await expect(f.send()).rejects.toMatchObject({ code: 'ACP_RECOVERY_REQUIRED' })
          expect(f.rpc()).toHaveLength(0)
        }
        await f.subject.retryOriginal(id)
        expect(f.rpc().filter((call) => call.method === 'session/load')).toHaveLength(1)
        expect(f.rpc().filter((call) => call.method === 'session/prompt')).toHaveLength(0)
        expect(await f.sidecar.readDispatch(id, 'lost')).toMatchObject({ state: 'dispatch-uncertain' })
        if (scenario !== 'manual-disconnected')
          expect(await f.sidecar.readRecoveryState(id)).toMatchObject({
            kind: 'outcome-unknown',
            cause: 'dispatch-unconfirmed',
            lastUserAction: 'retry-original',
          })
      }
      if (scenario === 'managed-disconnected') {
        await f.sidecar.changeManagedModelIntent(id, {
          bindingKey: modeIntentBindingKey(f.binding),
          optionId: 'model',
          target: 'fixture-model',
          confirmed: true,
        })
        await f.subject.confirmModelSwitch(
          id,
          f.session,
          f.binding,
          { provider: 'acp-test', model },
          new AbortController().signal,
        )
        expect(f.rpc()).toHaveLength(0)
        expect(await f.sidecar.readDispatch(id, 'lost')).toMatchObject({ state: 'dispatch-uncertain' })
      }
      await f.send(model)
      expect(checked).toBe(true)
      expect(f.rpc().filter((r) => r.method === 'session/prompt')).toMatchObject([
        {
          params: {
            sessionId: nativeId,
            prompt: expect.arrayContaining([{ type: 'text', text: 'Continue the original job.' }]),
          },
        },
      ])
      expect(await f.sidecar.readLatestBinding(id)).toMatchObject({
        binding: { bindingEpoch: 2, committedPromptOrdinal: 2 },
      })
      expect(await f.sidecar.readRecoveryState(id)).toMatchObject({ kind: 'healthy' })
    } finally {
      await f.close()
    }
  },
)

it('accepts an edited custom command even after the old wrapper has been removed', async () => {
  const f = await fixture('wrapper-moved')
  try {
    f.edit()
    await f.send()
    expect(f.rpc().map((r) => r.method)).toEqual(['initialize', 'session/load', 'session/prompt'])
    expect(await f.sidecar.readLatestBinding(id)).toMatchObject({
      binding: {
        agentSessionId: nativeId,
        bindingEpoch: 2,
        launchFingerprint: { command: process.execPath },
      },
    })
  } finally {
    await f.close()
  }
})

it('reuses an unchanged old remote binding without attaching Windows Host state or normalizing remote keys', async () => {
  const f = await fixture('remote-legacy')
  try {
    vi.stubEnv('USERPROFILE', f.cwd)
    await f.send()
    expect(f.rpc().filter(({ method }) => method === 'session/load' || method === 'session/prompt')).toMatchObject([
      { method: 'session/load', params: { sessionId: nativeId } },
      { method: 'session/prompt', params: { sessionId: nativeId } },
    ])
    expect(await f.sidecar.readLatestBinding(id)).toMatchObject({
      binding: { bindingEpoch: 1, launchFingerprint: f.binding.launchFingerprint },
    })
    f.edit()
    const before = f.rpc().length
    await expect(f.send()).rejects.toMatchObject({ code: 'ACP_RECONCILIATION_REQUIRED' })
    expect(
      f
        .rpc()
        .slice(before)
        .filter(({ method }) => ['session/load', 'session/prompt'].includes(method)),
    ).toEqual([])
  } finally {
    vi.unstubAllEnvs()
    await f.close()
  }
})

it.each(['remote', 'remote-exact'])(
  'keeps the old native ID private on an unidentified subprocess host (%s)',
  async (scenario) => {
    const f = await fixture(scenario)
    try {
      if (scenario === 'remote') f.edit()
      await expect(f.send()).rejects.toMatchObject({ code: 'ACP_RECONCILIATION_REQUIRED' })
      expect(f.rpc()).toHaveLength(0)
      expect(await f.sidecar.readLatestBinding(id)).toMatchObject({ binding: f.binding })
    } finally {
      await f.close()
    }
  },
)

it.each(['working', 'exit-unconfirmed'])(
  'retains the original process when retirement reports %s',
  async (scenario) => {
    const f = await fixture(scenario)
    try {
      await f.subject.retryOriginal(id)
      f.edit()
      const blocked =
        scenario === 'working'
          ? vi.spyOn(AcpSessionRuntime.prototype, 'isBusy', 'get').mockReturnValue(true)
          : vi
              .spyOn(AcpSessionRuntime.prototype, 'closeForReplacement')
              .mockRejectedValue(new Error('exit not confirmed'))
      try {
        await expect(f.send()).rejects.toThrow()
        expect(f.rpc().map((r) => r.method)).toEqual(['initialize', 'session/load'])
        expect(await f.sidecar.readLatestBinding(id)).toMatchObject({ binding: f.binding })
      } finally {
        blocked.mockRestore()
      }
      await f.send()
      expect(f.rpc().map((r) => r.method)).toEqual([
        'initialize',
        'session/load',
        'exit',
        'initialize',
        'session/load',
        'session/prompt',
      ])
    } finally {
      await f.close()
    }
  },
)
