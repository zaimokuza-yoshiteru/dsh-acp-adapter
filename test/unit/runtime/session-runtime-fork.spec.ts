import { afterEach, vi, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AcpClientConnection } from '../../../src/protocol/v1/connection.ts'
import { AcpClientError } from '../../../src/protocol/v1/errors.ts'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { inheritedForkMessage } from '../../../src/host/composition/native-fork.ts'
import {
  AcpForkPreDispatchError,
  AcpSessionRuntime,
  readAntigravityHistory,
  type AcpSessionRuntimeOptions,
} from '../../../src/runtime/session/session-runtime.ts'
import { identity, syntheticHistory } from '../../fixtures/antigravity-history.ts'
import { ForkGrants } from '../../../src/host/composition/antigravity-fork-grants.ts'
import { resolveAntigravityCut } from '../../../src/host/composition/antigravity-legacy-fork.ts'
import { sharedTestSubprocess } from '../../fixtures/subprocess-seam-testing.ts'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-gateway'
import { createAcpSidecar, type AcpBindingData } from '../../../src/persistence/sidecar.ts'
import { ProfileRecovery } from '../../../src/host/composition/profile-recovery.ts'
import { HostExecutionOwners } from '../../../src/host/composition/host-execution-owners.ts'
import type { RemoteAccessAction } from '@deepseek-ai/dsh-api-remote-access'
import { AcpProfileAdapter } from '../../../src/host/composition/profile-adapter.ts'
import { createNativeForkRegistrar } from '../../../src/host/composition/native-fork.ts'
import { AcpRemoteService } from '../../../src/remote/service.ts'
import { AcpNativeForkCoordinator } from '../../../src/client/coordinator/native-fork.ts'
import { createNativeForkJournal } from '../../../src/client/coordinator/native-fork-journal.ts'
import type { SessionLike } from '../../../src/domain/session/session-facts.ts'
import { acpLaunchFingerprint } from '../../../src/domain/session/launch-fingerprint.ts'
import { withSessionFacts } from '../../support/session-facts.ts'
import { drain, ledgerFor, request, user } from '../../support/profile-adapter.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    'fork-acl-test': { readonly kind: 'fork-acl-test' }
  }
}

it('keeps a safe non-fork persistence failure and blocks further dispatch', async () => {
  const owners = new HostExecutionOwners()
  const sidecar = {
    writeRecoveryState: async () => {
      throw Error('C:/private/path token=secret')
    },
  } as unknown as ConstructorParameters<typeof ProfileRecovery>[0]
  const recovery = new ProfileRecovery(sidecar, owners, undefined, () => undefined)
  await expect(
    recovery.block('child', { kind: 'outcome-unknown', cause: 'load-failed', detail: 'Unknown result.' }),
  ).rejects.toMatchObject({
    code: 'ACP_RECOVERY_STATE_UNAVAILABLE',
    message: 'ACP recovery state could not be persisted.',
  })
  expect(recovery.fallback('child')).toMatchObject({ kind: 'outcome-unknown', detail: 'Unknown result.' })
  expect(() => recovery.assertDispatchable('child')).toThrow()
})

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()))
})

async function fixture(
  options: {
    createMcpLease?: AcpSessionRuntimeOptions['createMcpLease']
    controls?: 'changed' | 'omitted' | 'empty' | 'null'
    supported?: boolean
    wire?: object[][]
    coldChild?: boolean
    remoteError?: string
    agent?: { name: string; version: string }
    revokeCursor?: boolean
    moveCursor?: boolean
    restore?: 'load' | 'resume'
    historical?: 'exact' | 'head' | 'wrong-prefix' | 'empty'
    observe?: (value: unknown) => void
  } = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-runtime-fork-'))
  const callsFile = path.join(root, 'calls.jsonl')
  const argv = [
    process.execPath,
    '-e',
    `
      const fs = require('node:fs');
      let forkedHere = false;
      const controls = ${JSON.stringify(options.controls)}; let parentReads = 0;
      const state = value => ({modes:{currentModeId:value,availableModes:[{id:value,name:value}]},
        configOptions:[{type:'select',category:'model',id:'model',name:'Model',currentValue:value,options:[{value,name:value}]}]});
      const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const request = JSON.parse(line);
        fs.appendFileSync(process.env.CALLS_FILE, JSON.stringify(request) + '\\n');
        const reply = result => send({ jsonrpc: '2.0', id: request.id, result });
        if (request.method === 'initialize') reply({
          protocolVersion: 1,
          agentInfo: ${JSON.stringify(options.agent ?? { name: 'fork-agent', version: '1' })},
          agentCapabilities: { loadSession: ${options.restore === 'load'}, sessionCapabilities: { ${options.supported === false ? '' : 'fork: {},'} ${options.historical ? 'close: {},' : ''} ${options.restore === 'resume' ? 'resume: {},' : ''} } }
        });
        if (request.method === 'session/resume' || request.method === 'session/close') reply({});
        if (request.method === 'session/prompt') reply({stopReason:'end_turn'});
        const authFile = process.env.CALLS_FILE+'.auth';
        const phase = request.method === 'session/load' ? request.params.sessionId : request.method;
        const refusal = fs.existsSync(authFile) && JSON.parse(fs.readFileSync(authFile, 'utf8'));
        if (refusal && refusal.phase === phase) {
          send({jsonrpc:'2.0',id:request.id,error:refusal.error})
          return
        }
        if (request.method === 'session/new') reply({sessionId:'unexpected-new-session'});
        if (request.method === 'session/load') {
          const turns = ${JSON.stringify(options.wire)};
          if(turns){
            const child=request.params.sessionId==='agent-child';
            const limit=child?({exact:37,empty:36,head:38,'wrong-prefix':37})[${JSON.stringify(options.historical)}]:38;
            if(child&&${JSON.stringify(options.historical)}==='wrong-prefix')turns[2][1].content.text+=' ';
            for(const update of turns.slice(0,limit).flat())send({jsonrpc:'2.0',method:'session/update',params:{sessionId:request.params.sessionId,update}});
            if (child && ${options.coldChild === true}) {
              // Loading the child withdraws the fork's model until a fresh connection confirms it.
              const mode = {type:'select',id:'mode',category:'mode',name:'Mode',currentValue:'default',
                options:[{value:'default',name:'Default'}]};
              return reply(forkedHere ? {configOptions:[mode]} : state('model-a'));
            }
            reply(controls && child ? state('current') : {});return;
          }
          if (${JSON.stringify(options.historical)} !== undefined) {
            const child = request.params.sessionId === 'agent-child';
            const event = (kind, id, text) => send({jsonrpc:'2.0',method:'session/update',params:{sessionId:request.params.sessionId,update:{sessionUpdate:kind,messageId:id,content:{type:'text',text}}}});
            if (${JSON.stringify(options.historical)} !== 'empty' || !child) {
              event('user_message_chunk','question-a',child && ${JSON.stringify(options.historical)} === 'wrong-prefix' ? 'wrong' : 'A');
              event('agent_message_chunk','answer-a','answer');
              if (!child || ${JSON.stringify(options.historical)} === 'head') event('user_message_chunk','question-b','B');
            }
            if (controls) {
              const notify = update => send({jsonrpc:'2.0',method:'session/update',params:{sessionId:request.params.sessionId,update}});
              notify({sessionUpdate:'config_option_update',configOptions:state('old-replay').configOptions});
              notify({sessionUpdate:'current_mode_update',currentModeId:'old-replay'});
              const catalog = name => ({sessionUpdate:'available_commands_update',availableCommands:[{name,description:name}]});
              notify(catalog(child ? 'child' : parentReads === 0 ? 'parent' : 'parent-replay'));
              send({jsonrpc:'2.0', method:'session/update', params:{sessionId:'nested', update:catalog('nested')}});
            }
            const complete = () => {
              if (fs.existsSync(process.env.HOLD_LOAD)) setTimeout(complete, 10).unref();
              else if (controls && !child) reply(state(++parentReads === 1 ? 'parent' : 'parent-replay'));
              else if (controls==='changed') reply(state('current'));
              else if (controls==='empty') reply({configOptions:[]});
              else if (controls==='null') reply({configOptions:null,modes:null});
              else reply({});
            };
            complete(); return;
          }
          send({jsonrpc:'2.0',method:'session/update',params:{sessionId:request.params.sessionId,update:{sessionUpdate:'agent_message_chunk',messageId:'replayed-answer',content:{type:'text',text:'replayed'}}}});
          send({jsonrpc:'2.0',method:'session/update',params:{sessionId:request.params.sessionId,update:{sessionUpdate:'cursor_update',cursorId:'replayed-cursor',capabilities:{fork:{}},anchor:{type:'agent_message',messageId:'replayed-answer',position:'after'}}}});
          reply({});
        }
        if (request.method === 'session/fork') {
          forkedHere = true;
          ${
            options.remoteError === undefined
              ? "reply({ sessionId: 'agent-child',...(controls ? state('fork') : {configOptions:state('model-a').configOptions}) });" +
                (options.revokeCursor
                  ? "setTimeout(()=>send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'agent-child',update:{sessionUpdate:'cursor_update',cursorId:'cursor-a',capabilities:{fork:null}}}}),20);"
                  : '') +
                (options.moveCursor
                  ? "setTimeout(()=>{for(const messageId of ['answer-a','answer-b'])send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'agent-child',update:{sessionUpdate:'cursor_update',cursorId:'cursor-a',capabilities:{fork:{}},anchor:{type:'agent_message',messageId,position:'after'}}}});send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'agent-child',update:{sessionUpdate:'current_mode_update',currentModeId:'cursors-delivered'}}});},20);"
                  : '')
              : `send({ jsonrpc: '2.0', id: request.id, error: { code: -32603, message: ${JSON.stringify(options.remoteError)} } });`
          }
        }
      });
    `,
  ]
  const hold = path.join(root, 'hold-load')
  const env = { CALLS_FILE: callsFile, HOLD_LOAD: hold }
  let runtime: AcpSessionRuntime | undefined
  cleanups.push(async () => {
    try {
      fs.rmSync(hold, { force: true })
      await runtime?.close()
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
  const config: AcpSessionRuntimeOptions = {
    ...(options.createMcpLease && { createMcpLease: options.createMcpLease }),
    ...(options.wire && { effectiveRuntime: 'antigravity' }),
    profileId: 'fork-fixture',
    cwd: root,
    config: { command: argv[0]!, args: argv.slice(1), env },
    ...(options.observe ? { onSessionUpdate: options.observe } : {}),
    subprocess: (await sharedTestSubprocess()).seam,
    prepareLaunch: async () => ({ argv, env, spawnPlan: { argv, env } }),
  }
  runtime = new AcpSessionRuntime(config)
  return {
    rejectAuthAt: (
      phase: 'parent' | 'session/fork' | 'agent-child',
      error: object = { code: -32000, message: '/private/path token=never-expose' },
    ) => fs.writeFileSync(callsFile + '.auth', JSON.stringify({ phase, error })),
    config,
    runtime,
    holdLoads: () => fs.writeFileSync(hold, ''),
    releaseLoads: () => fs.unlinkSync(hold),
    calls: () =>
      fs
        .readFileSync(callsFile, 'utf8')
        .trim()
        .split('\n')
        .map((line) => (JSON.parse(line) as { method: string }).method),
    frames: () =>
      fs
        .readFileSync(callsFile, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> }),
  }
}

const diagnostic = 'ACP_AUTH_REQUIRED Agent authentication failed /private/path token=never-expose'
const failureCases = [
  ['auditHead', Object.assign(Error(diagnostic), { code: 'ETIMEDOUT' }), 'unavailable'],
  ['auditHead', Object.assign(Error(diagnostic), { code: 'EACCES' }), 'access-denied'],
  ['listPageScan', Object.assign(Error(diagnostic), { code: 'ERR_SQLITE_ERROR' }), 'unavailable'],
  [
    'listPageScan',
    new RemoteError('remote-access/denied', diagnostic, { action: 'dshAcp/prepareNativeFork', reason: 'forbidden' }),
    'access-denied',
  ],
  ['readNativeFork', new AcpClientError('timeout', diagnostic), 'unavailable'],
  [
    'readNativeFork',
    new RemoteError('dsh-acp/user-rejected', diagnostic, { kind: null, correlationId: null }),
    'access-denied',
  ],
  ['readLatestBinding', new Error('ACP_FORK_HISTORY_UNAVAILABLE'), 'unavailable'],
  ['readLatestBinding', Object.assign(Error(diagnostic), { code: 'EACCES' }), 'access-denied'],
  ['auditHead', new Error(diagnostic), 'unavailable'],
  ['auditHead', new AcpClientError('crash', diagnostic), 'unavailable'],
  ['auditHead', new AcpClientError('auth_required', diagnostic), 'auth-required'],
  [
    'listPageScan',
    new RemoteError('dsh-acp/auth-required', diagnostic, { kind: null, correlationId: null }),
    'auth-required',
  ],
  ['unreadable', undefined, 'fork-history-unsupported'],
  ['empty-input', undefined, 'fork-history-unsupported'],
  ['peer-data', undefined, 'unavailable'],
  ['peer-message', undefined, 'unavailable'],
  ['peer-http', undefined, 'auth-required'],
  ['peer-unauthorized', undefined, 'auth-required'],
  ['peer', undefined, 'auth-required'],
] as const
const readFaults = new Map(
  failureCases.flatMap(([method, cause, reason], index) =>
    (['prepare', 'reload'] as const).map(
      (phase) => [phase + ' ' + method + ' ' + reason + ' ' + index, { phase, method, cause, reason }] as const,
    ),
  ),
)

describe('runtime fork dispatch classification', () => {
  it.each([
    ['ETIMEDOUT', 'ACP_FORK_TEMPORARY'],
    [-32000, 'ACP_FORK_AUTH_REQUIRED'],
    ['EACCES', 'ACP_FORK_ACCESS_DENIED'],
    ['remote-access/denied', 'ACP_FORK_ACCESS_DENIED'],
  ] as const)('classifies first-send parent reload error %s', async (code, expected) => {
    const w = await fixture({ wire: syntheticHistory().wire, agent: identity.agent, restore: 'load' })
    const write = vi.fn(async () => {})
    await expect(
      w.runtime.fork(
        'parent',
        undefined,
        { antigravity: identity },
        write,
        undefined,
        { kind: 'antigravity-message', messageId: 'step-150' },
        async () => {
          throw Object.assign(Error('refused'), { code })
        },
      ),
    ).rejects.toMatchObject({ code: expected })
    expect(write).not.toHaveBeenCalled()
    expect(w.calls()).toEqual(['initialize'])
  })
  it('only suggests the latest reply for an established historical-position failure', () => {
    for (const reason of [
      'parent-binding-mismatch',
      'parent-binding-unavailable',
      'candidate-not-available',
      'access-denied',
      'child-unverified',
      'seed-not-latest-semantic-boundary',
    ] as const) {
      expect(inheritedForkMessage('zh', reason, undefined)).not.toContain('最近完成')
      expect(inheritedForkMessage('en', reason, undefined)).not.toContain('last completed')
    }
    expect(inheritedForkMessage('zh', 'agent-does-not-advertise-historical-fork', undefined)).toContain('最近完成')
  })
  it.each(['read', 'intent', 'validate'] as const)(
    'treats cancellation during %s as an undispatched fork',
    async (phase) => {
      const w = await fixture({ wire: syntheticHistory().wire, agent: identity.agent, restore: 'load' })
      const controller = new AbortController()
      const write = vi.fn(async () => {
        if (phase === 'intent') controller.abort()
      })
      const request = w.runtime.fork(
        'parent',
        controller.signal,
        { antigravity: identity },
        write,
        () => {
          if (phase === 'validate') controller.abort()
        },
        { kind: 'antigravity-message', messageId: 'step-150' },
        async () => {
          if (phase === 'read') controller.abort()
          return 'valid'
        },
      )
      await expect(request).rejects.toBeInstanceOf(AcpForkPreDispatchError)
      expect(write).toHaveBeenCalledTimes(phase === 'read' ? 0 : 1)
      expect(w.calls()).toEqual(['initialize'])
    },
  )
  it('classifies initialization failure before intent', async () => {
    const w = await fixture()
    const runtime = new AcpSessionRuntime({
      ...w.config,
      prepareLaunch: async () => {
        throw Error('not started')
      },
    })
    const write = vi.fn(async () => {})
    await expect(runtime.fork('parent', undefined, undefined, write)).rejects.toMatchObject({
      code: 'ACP_FORK_TEMPORARY',
    })
    expect(write).not.toHaveBeenCalled()
  })
  it.each([
    'exact',
    'head',
    'expired',
    'restart',
    'busy',
    'cancel',
    'tamper-2',
    'tamper-37',
    'extra-user',
    'unknown',
    'gateway-check',
    'gateway-prepare',
    'gateway-recover',
    'gateway-register',
    'ordinary-revoke',
    'ordinary-lost',
    'ag-denied',
    'repeat-bound',
    'cold-child-model',
    'repeat-unbound',
    'repeat-lost',
    'repeat-corrupt',
    'final-binding',
    'final-recovery',
    'final-uncertain',
    'final-revoked',
    'final-revoked-timeout',
    'final-revoked-auth',
    'fork-auth-write-failed',
    'child-auth-write-failed',
    'intent-write',
    'fork-auth',
    'child-auth',
    'native-input',
    'native-reply',
    'shared-drift',
    'caller-cancel',
    'connection-cancel',
    'no-fork',
    'no-load',
    ...readFaults.keys(),
  ] as const)(
    'prepares through the Gateway and gates child binding and the first prompt on replay: %s',
    async (scenario) => {
      const historical = scenario === 'head' ? 'head' : 'exact'
      const wire = syntheticHistory().wire
      if (scenario === 'tamper-2' || scenario === 'tamper-37')
        wire[scenario === 'tamper-2' ? 1 : 36]![0]!.content.text = 'forged'
      if (scenario === 'extra-user') wire[36]!.splice(1, 0, { ...wire[36]![0]!, messageId: 'extra' })
      if (scenario === 'native-input') wire[36]![0]!.content.text += 'x'
      if (scenario === 'native-reply' || scenario === 'shared-drift') wire[1]![1]!.content.text += 'x'
      if (scenario === 'shared-drift') wire[36]![0]!.content.text += 'x'
      const world = await fixture({
        wire,
        historical,
        agent: identity.agent,
        supported: scenario !== 'no-fork',
        coldChild: scenario === 'cold-child-model',
        ...(scenario === 'unknown' && { remoteError: 'dispatch failed' }),
        restore: scenario === 'no-load' ? 'resume' : 'load',
      })
      const config = {
        name: 'Synthetic',
        command: process.execPath,
        args: [],
        env: {},
        runtime: 'antigravity' as const,
      }
      const fingerprint = acpLaunchFingerprint({
        profileId: 'test',
        config,
        localExecution: world.config.subprocess.localExecution === true,
      })
      const cwd = fs.realpathSync.native(world.config.cwd)
      const history = syntheticHistory(fingerprint, cwd),
        ctx = new Context()
      if (['native-input', 'native-reply', 'shared-drift'].includes(scenario)) {
        const target = history.parent.events[306]!
        if (target.type !== 'assistant/message') throw Error('missing target')
        const mark = (target.data.message.source.replayState as { response: Record<string, unknown> }).response
        mark.antigravityForkPoint = { kind: 'antigravity-message', messageId: 'step-150' }
      }
      const sidecar = createAcpSidecar({ root: path.join(cwd, 'db') })
      const parent = withSessionFacts({
        header: { cwd },
        requestHeader: () => ({ config: { provider: 'acp-test' } }),
        snapshotEvents: () => history.parent.events,
      })
      const sessions = new Map<string, SessionLike>([['source', parent]])
      const adapter = new AcpProfileAdapter(
        'test',
        () => config,
        { ok: true, seam: world.config.subprocess },
        (id) => sessions.get(id),
        ledgerFor(sidecar),
        undefined,
        () => world.runtime,
        sidecar,
      )
      // Replace only the launch specification with our local SDK test peer.
      Object.assign(adapter, { runtimeOptionsFor: () => world.config })
      try {
        for (const entry of history.entries)
          await sidecar.append(
            SessionId('source'),
            entry.kind === 'binding'
              ? { kind: 'binding', data: entry.data as AcpBindingData }
              : {
                  kind: 'session-fork',
                  data: { outcome: 'inherited', reason: 'inherited', parentSessionId: 'fixture-' + entry.seq },
                },
          )
        const requireDsh = createRequire(import.meta.resolve('@deepseek-ai/dsh/package.json'))
        const published = (name: string) => import(pathToFileURL(requireDsh.resolve('@deepseek-ai/' + name)).href)
        for (const name of ['dsh-typert-registry', 'dsh-api-remote-access', 'dsh-api-gateway'])
          await ctx.plugin((await published(name)).default)
        ctx.typert.resources.register('session', { field: 'sessionId' })
        const revokeAtRead = scenario.startsWith('final-revoked')
        const ordinary = scenario.startsWith('ordinary-')
        const cut = ordinary ? history.parent.events.at(-1)!.seq : 308
        const limited = ordinary || scenario === 'ag-denied'
        let allowed = true
        let revokeOnce = scenario === 'ordinary-revoke'
        if (revokeAtRead || limited) {
          const actions: RemoteAccessAction[] = [
            'dshAcp/nativeForkScope',
            'dshAcp/nativeForkUnsupported',
            'dshAcp/prepareNativeFork',
            'dshAcp/registerNativeFork',
            'session/events',
            'session/fork',
          ]
          ctx.remoteAccess.registerPolicy('fork-acl-test', {
            bindings: () =>
              (ordinary && !allowed ? ['source'] : ['source', 'child']).map((id) => ({
                role: {
                  name: 'fork-test',
                  resource: 'session' as const,
                  actions:
                    limited && id === 'child'
                      ? actions.filter(
                          (action) => action === 'session/events' || action === 'dshAcp/registerNativeFork',
                        )
                      : allowed
                        ? actions
                        : actions.filter((action) => action !== 'session/fork'),
                },
                resource: { kind: 'session' as const, id: SessionId(id) },
              })),
          })
        }
        const peer = new (await published('dsh-client-connection')).Peer(ctx, {
          principal: { kind: revokeAtRead || limited ? 'fork-acl-test' : 'owner' },
        })
        let child: ReturnType<typeof history.seed> | undefined
        const fault = readFaults.get(scenario)
        const preparation = vi.spyOn(adapter, 'prepareAntigravity')
        const dispatch = vi.spyOn(world.runtime, 'fork')
        const persist = sidecar.writeRecoveryState.bind(sidecar)
        const writes = vi.spyOn(sidecar, 'writeRecoveryState')
        let snapshot = history.parent
        const inject = () => {
          if (!fault) return
          const { method, cause } = fault
          if (method === 'peer') world.rejectAuthAt('parent')
          else if (method === 'peer-message')
            world.rejectAuthAt('parent', { code: -32603, message: 'Authentication required' })
          else if (method === 'peer-data')
            world.rejectAuthAt('parent', {
              code: -32603,
              message: 'Internal error',
              data: { message: 'Authentication required' },
            })
          else if (method === 'peer-http')
            world.rejectAuthAt('parent', { code: -32603, message: 'Internal error', data: { httpStatusCode: 401 } })
          else if (method === 'peer-unauthorized')
            world.rejectAuthAt('parent', {
              code: -32603,
              message: 'Internal error',
              data: { codexErrorInfo: 'unauthorized' },
            })
          else if (method === 'auditHead') vi.spyOn(sidecar, 'auditHead').mockRejectedValueOnce(cause)
          else if (method === 'listPageScan') vi.spyOn(sidecar, 'listPageScan').mockRejectedValueOnce(cause)
          else if (method === 'unreadable') {
            const scan = sidecar.listPageScan.bind(sidecar)
            vi.spyOn(sidecar, 'listPageScan').mockImplementationOnce(async (...args) => ({
              ...(await scan(...args)),
              unreadableRecords: 1,
            }))
          } else {
            snapshot = structuredClone(history.parent)
            const events = snapshot.events
            if (method === 'empty-input') {
              Object.assign(events[26]!, { type: 'fixture/metadata' })
              return
            }
            // Insert a seed into unused metadata slots before the first binding.
            for (let i = 0; i < 3; i++) Object.assign(events[7 + i]!, events[306 + i]!, { seq: 7 + i })
            Object.assign(events[10]!, { type: 'session/end-seed', data: { inherited: true } })
            const native = sidecar.readNativeFork.bind(sidecar)
            vi.spyOn(sidecar, 'readNativeFork').mockImplementation(async (id) => {
              if (id !== 'source') return native(id)
              if (method === 'readNativeFork') throw cause
              return { sourceSessionId: 'ancestor', dshSessionId: 'source', atSeq: 9 }
            })
            const latest = sidecar.readLatestBinding.bind(sidecar)
            vi.spyOn(sidecar, 'readLatestBinding').mockImplementation(async (id) => {
              if (id === 'ancestor') throw cause
              return latest(id)
            })
          }
        }
        ctx.provide('sessions', { get: (id: string) => sessions.get(id) } as never)
        ctx.provide('sessionQuery', {
          observeSession: async () => ({
            source: 'live',
            inheritedEventCount: 0,
            cursor: parent.seq - 1,
            data: { readEvents: async (from: number, to: number) => history.parent.events.slice(from, to) },
            [Symbol.dispose]: () => {},
          }),
          readSession: async (id: string) => {
            if (id === 'child' && revokeOnce) {
              revokeOnce = false
              await Promise.resolve()
              allowed = false
            }
            return id === 'source' ? snapshot : child
          },
        } as never)
        await ctx.plugin((scope) => {
          const registrar = createNativeForkRegistrar(
            scope,
            sidecar,
            (id, owner, b, p) => adapter.liveForkStatus(id, owner, b, p),
            () => adapter,
          )
          new AcpRemoteService(scope, {
            registry: { agents: () => new Map(), probeCacheFor: () => undefined },
            nativeForkScope: () => '11111111-1111-4111-8111-111111111111',
            nativeForkUnsupported: registrar.unsupported,
            prepareNativeFork: registrar.prepare,
            nativeFork: (dshSessionId, sourceSessionId, atSeq, handle, authority, authorizeOrdinary) =>
              registrar.register({ dshSessionId, sourceSessionId, atSeq }, handle, authority, authorizeOrdinary),
          })
        })
        const invoke = async <T>(method: string, args: Record<string, unknown>) => ({
          ok: true as const,
          value: (await ctx.typertGateway.invoke({ peer, namespace: 'dshAcp', method, args })) as T,
        })
        const journalData = new Map<string, string>()
        const storage = {
          getItem: (k: string) => journalData.get(k) ?? null,
          setItem: (k: string, v: string) => {
            journalData.set(k, v)
          },
          removeItem: (k: string) => {
            journalData.delete(k)
          },
        }
        const failures: (string | undefined)[] = []
        let gatewayError: unknown
        let created = 0,
          opened = 0
        const statuses: string[] = []
        const openedIds: string[] = []
        const records = vi.spyOn(sidecar, 'recordNativeFork')
        const journal = () => [...journalData.values()].map((raw) => JSON.parse(raw))
        let loseReply = scenario === 'ordinary-lost' || scenario === 'repeat-lost'
        const coordinator = new AcpNativeForkCoordinator({
          scope: (sessionId) => invoke<string>('nativeForkScope', { sessionId }),
          unsupported: (sessionId, atSeq, scope) =>
            invoke<'needs-prepare'>('nativeForkUnsupported', { sessionId, atSeq, scope }),
          prepare: (sessionId, atSeq, scope, operationId, child) =>
            invoke<'ready' | 'ordinary' | 'registered' | 'bound' | 'unavailable'>('prepareNativeFork', {
              sessionId,
              atSeq,
              scope,
              operationId,
              ...(child && { child }),
            })
              .then((result) => {
                statuses.push(result.value)
                return result
              })
              .catch((error) => {
                gatewayError = error
                return { ok: false as const, error }
              }),
          register: async (sessionId, sourceSessionId, atSeq, handle, scope) => {
            const result = await invoke<void>('registerNativeFork', {
              sessionId,
              sourceSessionId,
              atSeq,
              ...(handle && { handle, scope }),
            }).catch((error) => {
              gatewayError = error
              return { ok: false as const, error }
            })
            if (result.ok && loseReply) {
              loseReply = false
              throw new Error('lost registration reply')
            }
            return result
          },
          journal: (scope, source, at) => createNativeForkJournal(() => storage, scope, source, at),
          sessions: {
            fork: async ({ onCreated, atSeq }) => {
              expect(atSeq).toBe(cut)
              if (!ordinary && !created) expect(world.calls()).toEqual(['initialize', 'session/load'])
              const id = SessionId(++created === 1 ? 'child' : 'child-' + created)
              child = history.seed(cut, id)
              onCreated?.(id)
              return id
            },
          },
          open: (id) => {
            openedIds.push(id)
            opened++
          },
          failed: (_source, _child, reason) => {
            failures.push(reason)
          },
        })
        const verifyRejection = async (error: unknown) => {
          if (!fault) throw Error('missing fault')
          expect(error).toBeInstanceOf(AcpForkPreDispatchError)
          expect(error).toMatchObject({
            code: {
              'auth-required': 'ACP_FORK_AUTH_REQUIRED',
              'access-denied': 'ACP_FORK_ACCESS_DENIED',
              unavailable: 'ACP_FORK_TEMPORARY',
              'fork-history-unsupported': 'ACP_FORK_POINT_UNSUPPORTED',
            }[fault.reason],
          })
          const refusal = error as AcpForkPreDispatchError
          if (fault.cause) expect(refusal.cause).toBe(fault.cause)
          if (fault.method.startsWith('peer')) {
            expect(refusal.cause).toBeInstanceOf(AcpClientError)
            expect(refusal.cause).toMatchObject({
              kind: 'auth_required',
              code: 'ACP_AUTH_REQUIRED',
              category: 'auth-required',
            })
          }
          expect(refusal.message).not.toMatch(/never-expose|private|ACP_AUTH_REQUIRED/)
          expect(writes.mock.calls.some(([state]) => state.cause === 'fork-intent')).toBe(false)
          expect(world.calls().filter((m) => m !== 'initialize')).toEqual(
            fault.phase === 'prepare' ? ['session/load'] : ['session/load', 'session/load'],
          )
          expect(await sidecar.readLatestBinding(SessionId('child'))).toBeUndefined()
          expect(await sidecar.readRecoveryState(SessionId('child'))).toBeUndefined()
          const sentinel = Error('entered')
          await expect(
            adapter.forkGrants.prepare('probe', 'source', async () => {
              throw sentinel
            }),
          ).rejects.toBe(sentinel)
        }
        if (scenario.startsWith('gateway-')) {
          const scope = '11111111-1111-4111-8111-111111111111'
          const operationId = '22222222-2222-4222-8222-222222222222'
          const args = { sessionId: 'source', atSeq: 308, scope }
          const failure = new RemoteError('dsh-acp/auth-required', diagnostic, { kind: null, correlationId: 'secret' })
          const expected = { code: 'dsh-acp/auth-required', message: 'The ACP Agent requires authentication.' }
          let rejected
          if (scenario === 'gateway-check') {
            vi.spyOn(sidecar, 'readRecoveryState').mockRejectedValueOnce(failure)
            rejected = invoke('nativeForkUnsupported', args)
          } else if (scenario === 'gateway-register') {
            await expect(invoke('prepareNativeFork', { ...args, operationId })).resolves.toMatchObject({
              value: 'ready',
            })
            child = history.seed()
            const register = adapter.forkGrants.register.bind(adapter.forkGrants)
            vi.spyOn(adapter.forkGrants, 'register').mockImplementationOnce((...params) => {
              vi.spyOn(sidecar, 'readLatestBinding').mockRejectedValueOnce(failure)
              return register(...params)
            })
            rejected = invoke('registerNativeFork', {
              ...args,
              sessionId: 'child',
              sourceSessionId: 'source',
              handle: operationId,
            })
          } else if (scenario === 'gateway-recover') {
            vi.spyOn(sidecar, 'readNativeFork').mockRejectedValueOnce(failure)
            rejected = invoke('prepareNativeFork', { ...args, operationId, child: 'child' })
          } else {
            vi.spyOn(sidecar, 'readLatestBinding').mockRejectedValueOnce(failure)
            rejected = invoke('prepareNativeFork', { ...args, operationId })
          }
          const error = await rejected.catch((e: unknown) => e)
          expect(error).toMatchObject(expected)
          expect(JSON.stringify(error)).not.toMatch(/never-expose|secret|private/)
          expect(await sidecar.readNativeFork(SessionId('child'))).toBeUndefined()
          return
        }
        if (fault?.phase === 'prepare') inject()
        await coordinator.fork(SessionId('source'), cut)
        if (ordinary || scenario === 'ag-denied') {
          expect([created, opened]).toEqual([1, 0])
          expect(journal()).toEqual([{ phase: 'created', child: 'child' }])
          if (scenario === 'ordinary-lost') {
            expect(records).toHaveBeenCalledTimes(1)
            expect(loseReply).toBe(false)
          } else {
            expect(gatewayError).toMatchObject({ code: 'dsh-acp/user-rejected' })
            expect(records).not.toHaveBeenCalled()
            gatewayError = undefined
          }
          allowed = true
          await coordinator.fork(SessionId('source'), cut)
          expect(created).toBe(1)
          if (scenario === 'ag-denied') {
            expect(gatewayError).toMatchObject({ code: 'dsh-acp/user-rejected' })
            expect(failures).toEqual(['access-denied', 'access-denied'])
            expect(preparation).toHaveBeenCalledTimes(1)
            expect(records).not.toHaveBeenCalled()
            expect(opened).toBe(0)
          } else {
            expect(statuses).toEqual([scenario === 'ordinary-lost' ? 'registered' : 'ordinary'])
            expect(preparation).not.toHaveBeenCalled()
            expect(records).toHaveBeenCalledTimes(1)
            expect(openedIds).toEqual(['child'])
            expect(journal()).toEqual([])
          }
          return
        }
        if (fault?.phase === 'prepare') {
          expect([created, opened, journalData.size]).toEqual([0, 0, 0])
          expect(failures).toEqual([fault.reason])
          if (fault.reason === 'auth-required' || fault.reason === 'access-denied') {
            expect(gatewayError).toMatchObject(
              fault.reason === 'auth-required'
                ? { code: 'dsh-acp/auth-required', message: 'The ACP Agent requires authentication.' }
                : { code: 'dsh-acp/user-rejected', message: 'ACP fork access is not authorized.' },
            )
            expect(JSON.stringify(gatewayError)).not.toMatch(/never-expose|private|ACP_AUTH_REQUIRED/)
          } else expect(gatewayError).toBeUndefined()
          await verifyRejection(await preparation.mock.results[0]!.value.catch((e: unknown) => e))
          return
        }
        if (
          [
            'native-input',
            'native-reply',
            'shared-drift',
            'tamper-2',
            'tamper-37',
            'extra-user',
            'no-fork',
            'no-load',
          ].includes(scenario)
        ) {
          expect(failures).toEqual([scenario === 'no-fork' ? 'fork-unsupported' : 'fork-history-unsupported'])
          expect([created, opened]).toEqual([0, 0])
          expect(world.calls()).not.toContain('session/fork')
          return
        }
        if (scenario === 'repeat-lost') {
          expect(loseReply).toBe(false)
          expect(journal()).toEqual([{ phase: 'created', child: 'child' }])
          expect([created, opened]).toEqual([1, 0])
        } else {
          expect(failures).toEqual([])
          expect([created, opened, child?.inheritedEventCount]).toEqual([1, 1, 309])
          expect(journal()).toEqual([{ phase: 'opened', child: 'child' }])
        }
        if (scenario === 'repeat-unbound' || scenario === 'repeat-corrupt') {
          const corrupt = scenario === 'repeat-corrupt'
          if (corrupt) {
            const latest = sidecar.readLatestBinding.bind(sidecar)
            vi.spyOn(sidecar, 'readLatestBinding').mockImplementation(async (id) =>
              id === 'child' ? { status: 'outdated' as const } : latest(id),
            )
          }
          await coordinator.fork(SessionId('source'), cut)
          expect(created).toBe(1)
          expect(statuses).toEqual(['ready', corrupt ? 'unavailable' : 'ready'])
          expect(openedIds).toEqual(corrupt ? ['child'] : ['child', 'child'])
          expect(failures).toEqual(corrupt ? ['unavailable'] : [])
          expect(journal()).toEqual([{ phase: 'opened', child: 'child' }])
          return
        }
        if (['expired', 'restart', 'busy', 'cancel'].includes(scenario)) {
          expect(journalData.size).toBe(1)
          if (scenario === 'expired') {
            const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 121000)
            try {
              expect(
                adapter.forkGrants.take(
                  { sourceSessionId: 'source', dshSessionId: 'child', atSeq: 308 },
                  history.binding,
                ),
              ).toBeUndefined()
            } finally {
              clock.mockRestore()
            }
          } else if (scenario === 'restart') {
            adapter.forkGrants.clear()
            Object.assign(adapter, { forkGrants: new ForkGrants() })
          } else if (scenario === 'busy') {
            const busy = vi.spyOn(adapter, 'liveForkStatus').mockReturnValue('busy')
            try {
              await coordinator.fork(SessionId('source'), 308)
            } finally {
              busy.mockRestore()
            }
            expect(failures.splice(0)).toEqual(['unavailable'])
          } else {
            const bound = await sidecar.readLatestBinding(SessionId('source'))
            if (bound?.status !== 'ok') throw Error('no binding')
            const grant = adapter.forkGrants.take(
              { sourceSessionId: 'source', dshSessionId: 'child', atSeq: 308 },
              bound.binding,
            )!
            await expect(grant.reload(AbortSignal.abort())).rejects.toThrow()
          }
          await coordinator.fork(SessionId('source'), 308)
          expect(failures).toEqual([])
          expect([created, opened]).toEqual([1, 2])
          expect(world.calls()).not.toContain('session/fork')
        }
        const message = user('continue')
        sessions.set(
          'child',
          withSessionFacts({
            header: { cwd, isSeeded: true },
            inheritedEventCount: 309,
            snapshotEvents: () => [
              ...child!.events,
              { type: 'step/start', seq: child!.events.length, data: { turn: 28, step: 0 } },
              { type: 'user/message', seq: child!.events.length + 1, data: message },
            ],
          }),
        )
        expect(await sidecar.readLatestBinding(SessionId('child'))).toBeUndefined()
        if (scenario.startsWith('final-') || scenario === 'intent-write') {
          const writing = scenario === 'intent-write'
          const cause = Object.assign(Error(diagnostic), {
            code:
              scenario === 'final-recovery' || scenario === 'final-revoked-auth'
                ? 'ACP_AUTH_REQUIRED'
                : scenario === 'final-uncertain' || scenario === 'final-revoked-timeout'
                  ? 'ETIMEDOUT'
                  : 'EACCES',
          })
          const original = AcpSessionRuntime.prototype.fork.bind(world.runtime)
          dispatch.mockImplementationOnce((...args) => {
            const before = args[3]!
            args[3] = async () => {
              if (writing) writes.mockRejectedValueOnce(cause)
              else if (scenario === 'final-binding') vi.spyOn(sidecar, 'readLatestBinding').mockRejectedValueOnce(cause)
              else if (scenario === 'final-recovery')
                vi.spyOn(sidecar, 'readRecoveryState').mockRejectedValueOnce(cause)
              else if (revokeAtRead)
                vi.spyOn(sidecar, 'hasUncertainDispatch').mockImplementationOnce(async () => {
                  await Promise.resolve()
                  allowed = false
                  if (scenario !== 'final-revoked') throw cause
                  return false
                })
              else vi.spyOn(sidecar, 'hasUncertainDispatch').mockRejectedValueOnce(cause)
              await before()
            }
            return original(...args)
          })
          await expect(drain(adapter.stream(request('child', message)))).rejects.toMatchObject({
            code: writing ? 'ACP_FORK_INTENT_FAILED' : 'ACP_FORK_UNAVAILABLE',
            ...(revokeAtRead && { message: inheritedForkMessage('en', 'access-denied', undefined) }),
          })
          const error = await dispatch.mock.results[0]!.value.catch((e: unknown) => e)
          expect(error).toMatchObject({
            code: writing
              ? 'ACP_FORK_INTENT_FAILED'
              : scenario === 'final-binding' || revokeAtRead
                ? 'ACP_FORK_ACCESS_DENIED'
                : scenario === 'final-recovery'
                  ? 'ACP_FORK_AUTH_REQUIRED'
                  : 'ACP_FORK_TEMPORARY',
          })
          if (revokeAtRead) expect(allowed).toBe(false)
          else expect(error.cause).toBe(cause)
          expect(writes.mock.calls.filter(([state]) => state.cause === 'fork-intent')).toHaveLength(writing ? 1 : 0)
          expect(world.calls().filter((m) => m !== 'initialize')).toEqual(['session/load', 'session/load'])
          expect(await sidecar.readRecoveryState(SessionId('child'))).toBeUndefined()
          expect(await sidecar.readLatestBinding(SessionId('child'))).toBeUndefined()
          await expect(
            adapter.forkGrants.prepare('probe', 'source', async () => {
              throw cause
            }),
          ).rejects.toBe(cause)
          return
        }
        if (fault?.phase === 'reload') {
          inject()
          const reason = {
            'access-denied': 'access-denied',
            'auth-required': 'auth-required',
            unavailable: 'candidate-not-available',
            'fork-history-unsupported': 'agent-does-not-advertise-historical-fork',
          } as const
          await expect(drain(adapter.stream(request('child', message)))).rejects.toMatchObject({
            code: 'ACP_FORK_UNAVAILABLE',
            message: inheritedForkMessage('en', reason[fault.reason], undefined),
          })
          await verifyRejection(await dispatch.mock.results[0]!.value.catch((e: unknown) => e))
          return
        }
        if (scenario === 'fork-auth-write-failed' || scenario === 'child-auth-write-failed') {
          const received = scenario === 'child-auth-write-failed'
          world.rejectAuthAt(received ? 'agent-child' : 'session/fork')
          const diskError = Object.assign(Error('EACCES C:/secret-bin/agy.exe --token=never-expose'), {
            code: 'EACCES',
          })
          writes.mockImplementationOnce(async (state) => {
            await persist(state)
            writes.mockRejectedValueOnce(diskError)
          })
          const detail = received
            ? 'The forked Agent session did not confirm the selected history.'
            : 'ACP session/fork outcome is unknown. Check the remote session before retrying.'
          await expect(drain(adapter.stream(request('child', message)))).rejects.toMatchObject({
            code: received ? 'ACP_FORK_UNAVAILABLE' : 'ACP_FORK_FAILED',
            message: received ? inheritedForkMessage('en', 'child-unverified', undefined) : detail,
          })
          expect(writes).toHaveBeenCalledTimes(2)
          expect(await sidecar.readRecoveryState(SessionId('child'))).toMatchObject({
            kind: 'outcome-unknown',
            cause: 'fork-intent',
          })
          const fallback = adapter.recoveryStateFallback('child')
          expect(fallback).toMatchObject({ kind: received ? 'reconciliation-required' : 'outcome-unknown', detail })
          expect(JSON.stringify(fallback)).not.toMatch(
            /EACCES|secret-bin|never-expose|private|agy\.exe|node\.exe|--token/,
          )
          const calls = world.calls()
          expect(calls.filter((m) => m === 'session/fork')).toHaveLength(1)
          expect(calls).not.toContain('session/prompt')
          await expect(drain(adapter.stream(request('child', message)))).rejects.toThrow()
          expect(world.calls()).toEqual(calls)
          expect(await sidecar.readLatestBinding(SessionId('child'))).toBeUndefined()
          return
        }
        if (scenario === 'fork-auth') world.rejectAuthAt('session/fork')
        if (scenario === 'child-auth') world.rejectAuthAt('agent-child')
        if (scenario === 'unknown' || scenario === 'fork-auth') {
          const detail = 'ACP session/fork outcome is unknown. Check the remote session before retrying.'
          expect(path.isAbsolute(process.execPath)).toBe(true)
          await expect(drain(adapter.stream(request('child', message)))).rejects.toMatchObject({
            code: 'ACP_FORK_FAILED',
            message: detail,
          })
          const saved = await sidecar.readRecoveryState(SessionId('child'))
          expect(saved).toMatchObject({ kind: 'outcome-unknown', detail })
          expect(JSON.stringify(saved)).not.toMatch(
            /never-expose|private|dispatch failed|node\.exe|requires authentication/,
          )
          expect(await sidecar.readLatestBinding(SessionId('child'))).toBeUndefined()
          expect(world.calls()).not.toContain('session/prompt')
          await coordinator.fork(SessionId('source'), 308)
          expect(created).toBe(1)
          expect(opened).toBe(1)
          expect(world.calls().filter((m) => m === 'session/fork')).toHaveLength(1)
          return
        }
        if (scenario === 'caller-cancel' || scenario === 'connection-cancel') {
          const abort = new AbortController()
          const original = AcpClientConnection.prototype.forkSession
          const spy = vi.spyOn(AcpClientConnection.prototype, 'forkSession').mockImplementation(async function (
            this: AcpClientConnection,
            ...args
          ) {
            const child = await original.apply(this, args)
            expect(child.sessionId).toBe('agent-child')
            if (scenario === 'caller-cancel') abort.abort()
            else (world.runtime as unknown as { connectionAbort: AbortController }).connectionAbort.abort()
            return child
          })
          try {
            await expect(
              drain(adapter.stream({ ...request('child', message), signal: abort.signal })),
            ).rejects.toThrow()
            expect(spy).toHaveBeenCalledOnce()
          } finally {
            spy.mockRestore()
          }
          expect((await sidecar.readRecoveryState(SessionId('child')))?.kind).toBe('reconciliation-required')
          expect(await sidecar.readLatestBinding(SessionId('child'))).toBeUndefined()
          expect(world.calls()).not.toContain('session/prompt')
          expect(world.calls().filter((m) => m === 'session/fork')).toHaveLength(1)
          return
        }
        if (historical === 'head' || scenario === 'child-auth') {
          await expect(drain(adapter.stream(request('child', message)))).rejects.toMatchObject({
            code: 'ACP_FORK_UNAVAILABLE',
          })
          expect(await sidecar.readLatestBinding(SessionId('child'))).toBeUndefined()
          expect((await sidecar.readRecoveryState(SessionId('child')))?.kind).toBe('reconciliation-required')
          expect(world.calls()).not.toContain('session/prompt')
          expect(world.calls().filter((method) => method === 'session/fork')).toHaveLength(1)
          return
        }
        if (scenario === 'cold-child-model') {
          await expect(drain(adapter.stream(request('child', message)))).rejects.toMatchObject({
            code: 'ACP_CONFIG_UNSUPPORTED',
          })
          expect(world.calls()).not.toContain('session/prompt')
          expect(await sidecar.readLatestBinding(SessionId('child'))).toMatchObject({
            status: 'ok',
            binding: { agentSessionId: 'agent-child', committedPromptOrdinal: 0 },
          })
          expect(await sidecar.hasUncertainDispatch(SessionId('child'))).toBe(false)
          const beforeRetry = world.calls().length
          await drain(adapter.stream(request('child', message)))
          expect(world.frames().slice(beforeRetry)).toMatchObject([
            { method: 'initialize' },
            { method: 'session/load', params: { sessionId: 'agent-child' } },
            { method: 'session/prompt', params: { sessionId: 'agent-child' } },
          ])
          return
        }
        await drain(adapter.stream(request('child', message)))
        expect(world.calls().filter((method) => method === 'session/fork')).toHaveLength(1)
        expect(world.calls().slice(-3)).toEqual(['session/fork', 'session/load', 'session/prompt'])
        expect(await sidecar.readLatestBinding(SessionId('child'))).toMatchObject({
          status: 'ok',
          binding: {
            agentSessionId: 'agent-child',
            antigravityInheritedPrefix: expect.stringMatching(/^37:[a-f0-9]{64}$/),
          },
        })
        if (scenario === 'repeat-bound' || scenario === 'repeat-lost') {
          await coordinator.fork(SessionId('source'), cut)
          if (scenario === 'repeat-lost') {
            expect(statuses).toEqual(['ready', 'bound'])
            expect(created).toBe(1)
            expect(openedIds).toEqual(['child'])
            expect(journal()).toEqual([])
          } else {
            expect(statuses).toEqual(['ready', 'bound', 'ready'])
            expect(created).toBe(2)
            expect(openedIds).toEqual(['child', 'child-2'])
            expect(await sidecar.readNativeFork(SessionId('child-2'))).toEqual({
              dshSessionId: 'child-2',
              sourceSessionId: 'source',
              atSeq: cut,
            })
            expect(journal()).toEqual([{ phase: 'opened', child: 'child-2' }])
          }
        }
      } finally {
        await adapter.close()
        await ctx.fiber.dispose()
        await sidecar.dispose()
      }
    },
    30000,
  )
  it.each(['exact', 'empty', 'head', 'wrong-prefix'] as const)(
    'verifies an audited 38-prompt history on an isolated SDK peer %s',
    async (historical) => {
      const h = syntheticHistory()
      const servers = [{ type: 'http' as const, name: 'child-bridge', url: 'http://localhost:1111/child', headers: [] }]
      const world = await fixture({
        controls: 'changed',
        createMcpLease: async () => ({
          servers,
          signal: new AbortController().signal,
          beginPrompt() {},
          endPrompt() {},
          async close() {},
        }),
        wire: h.wire,
        historical,
        agent: identity.agent,
        restore: 'load',
        observe: () => {
          throw new Error('projection')
        },
      })
      const read = async () =>
        resolveAntigravityCut(
          h.sidecar,
          'source',
          h.binding,
          h.parent.events,
          308,
          await readAntigravityHistory(world.config, identity, 'parent', new AbortController().signal),
        )
      const cut = await read()
      expect(cut).toMatchObject({ ordinal: 37, seq: 306, point: { messageId: 'step-150' } })
      const grants = new ForkGrants(),
        authority = { principal: 'local', scope: 'scope', authorize: () => {} }
      const token = 'operation'
      await grants.prepare(token, 'source', async () => ({
        authority,
        owner: {},
        source: 'source',
        at: 308,
        seq: h.parent.events.length,
        binding: h.binding,
        cut,
        current: () => true,
        recheck: async () => {},
        reload: async () => {
          const next = await read()
          expect(next).toEqual(cut)
          return next.prefix
        },
      }))
      const source = { sourceSessionId: 'source', dshSessionId: 'child', atSeq: 308 }
      const child = h.seed()
      expect(child.inheritedEventCount).toBe(309)
      expect(child.events.slice(0, 309).at(-1)?.seq).toBe(308)
      expect(JSON.stringify(child.events)).not.toContain('answer 38')
      await grants.register(token, authority, source, async () => {})
      const proof = grants.take(source, h.binding)!
      expect(grants.take(source, h.binding)).toBeUndefined()
      const result = world.runtime.fork(
        'parent',
        undefined,
        { antigravity: identity },
        undefined,
        undefined,
        proof.cut.point,
        () => proof.reload(),
      )
      if (historical === 'exact') await expect(result).resolves.toMatchObject({ sessionId: 'agent-child' })
      else {
        await expect(result).rejects.toThrow('ACP_FORK_HISTORY')
        expect(world.runtime.acpSessionId).toBeUndefined()
      }
      expect(world.calls()).toEqual([
        'initialize',
        'session/load',
        'initialize',
        'initialize',
        'session/load',
        'session/fork',
        'session/load',
      ])
      const frames = world.frames().filter((f) => f.method === 'session/load' || f.method === 'session/fork')
      expect(frames.map((f) => f.params.mcpServers)).toEqual([[], [], servers, servers])
      expect(world.runtime.currentModeId).toBe(historical === 'exact' ? 'current' : undefined)
      expect(world.runtime.configOptions?.[0]?.currentValue).toBe(historical === 'exact' ? 'current' : undefined)
      expect(world.frames().find((f) => f.method === 'session/fork')?.params._meta).toEqual({
        jetbrains: { air: { fork: { version: 1, messageId: 'step-150' } } },
      })
    },
    20000,
  )
  it('rejects an issued cursor whose anchor moves outside any prompt', async () => {
    const world = await fixture({ moveCursor: true })
    await world.runtime.fork('agent-parent')
    await expect.poll(() => world.runtime.currentModeId).toBe('cursors-delivered')
    expect(world.runtime.isHistoryForkPointAvailable({ kind: 'cursor', cursorId: 'cursor-a' })).toBe(false)
  })

  it.each(['load', 'resume'] as const)('handles stored cursor availability after a full %s', async (method) => {
    const world = await fixture({ restore: method })
    await world.runtime.restore({ agentSessionId: 'saved' })
    expect(world.runtime.isHistoryForkPointAvailable({ kind: 'cursor', cursorId: 'old-cursor' })).toBe(
      method === 'resume',
    )
    if (method === 'load')
      expect(world.runtime.isHistoryForkPointAvailable({ kind: 'cursor', cursorId: 'replayed-cursor' })).toBe(true)
  })

  it('keeps cursor identity scoped to its owning session after runtime reuse', async () => {
    const world = await fixture({ moveCursor: true, restore: 'resume' })
    await world.runtime.fork('agent-parent')
    await expect.poll(() => world.runtime.currentModeId).toBe('cursors-delivered')
    expect(world.runtime.isHistoryForkPointAvailable({ kind: 'cursor', cursorId: 'cursor-a' })).toBe(false)
    await world.runtime.close()
    await world.runtime.restore({ agentSessionId: 'another-session' })
    expect(world.runtime.isHistoryForkPointAvailable({ kind: 'cursor', cursorId: 'cursor-a' })).toBe(true)
  })

  it('retains cursor capability revocation received outside a prompt', async () => {
    const world = await fixture({ revokeCursor: true })
    await world.runtime.fork('agent-parent')
    await expect
      .poll(() => world.runtime.isHistoryForkPointAvailable({ kind: 'cursor', cursorId: 'cursor-a' }))
      .toBe(false)
  })

  it('forwards a standard history cursor without degrading to a head fork', async () => {
    const world = await fixture()
    await world.runtime.fork('agent-parent', undefined, undefined, undefined, undefined, {
      kind: 'cursor',
      cursorId: 'cursor-a',
    })
    expect(world.frames().find((frame) => frame.method === 'initialize')?.params.clientCapabilities).toMatchObject({
      session: { cursors: {} },
    })
    expect(world.frames().find((frame) => frame.method === 'session/fork')?.params).toMatchObject({
      sessionId: 'agent-parent',
      cursorId: 'cursor-a',
    })
    expect(world.calls()).not.toContain('session/new')
  })

  it.each(['exact', 'head', 'wrong-prefix', 'empty'] as const)(
    'verifies the entire Codex child replay before binding it: %s',
    async (historical) => {
      const agent = { name: '@agentclientprotocol/codex-acp', version: 'future-build' }
      const parentNotices: unknown[] = [],
        childNotices: unknown[] = []
      const parent = await fixture({ agent, restore: 'load', historical, observe: (n) => parentNotices.push(n) })
      await parent.runtime.restore({ agentSessionId: 'agent-parent' })
      parentNotices.length = 0
      const world = await fixture({ agent, restore: 'load', historical, observe: (n) => childNotices.push(n) })
      const fork = world.runtime.fork(
        'agent-parent',
        undefined,
        undefined,
        undefined,
        undefined,
        { kind: 'codex-message', messageId: 'answer-a' },
        (id) => parent.runtime.readCodexForkPrefix('agent-parent', id),
      )
      if (historical === 'exact') {
        await expect(fork).resolves.toMatchObject({ sessionId: 'agent-child' })
      } else {
        await expect(fork).rejects.toThrow('ACP_FORK_HISTORY')
        expect(world.runtime.acpSessionId).toBeUndefined()
      }
      expect(world.frames().find((frame) => frame.method === 'session/fork')?.params._meta).toEqual({
        jetbrains: { air: { fork: { version: 1, messageId: 'answer-a' } } },
      })
      expect(world.calls()).toEqual(['initialize', 'session/fork', 'session/load'])
      expect(parent.runtime.acpSessionId).toBe('agent-parent')
      expect(parentNotices).toEqual([])
      expect(childNotices).toEqual([])
    },
  )

  it.each(['changed', 'omitted', 'empty', 'null'] as const)(
    'publishes only controls from the verified child (%s)',
    async (controls) => {
      const world = await fixture({
        agent: { name: '@agentclientprotocol/codex-acp', version: '2.7.0' },
        restore: 'load',
        historical: 'exact',
        controls,
      })
      const child = await world.runtime.fork(
        'agent-parent',
        undefined,
        undefined,
        undefined,
        undefined,
        { kind: 'codex-message', messageId: 'answer-a' },
        async () => undefined,
      )
      const expected = controls === 'changed' ? 'current' : 'fork'
      const values = controls === 'empty' ? [] : [expected]
      expect(world.runtime.currentModeId).toBe(expected)
      expect(world.runtime.configOptions?.map((x) => x.currentValue)).toEqual(values)
      expect(child.modes?.currentModeId).toBe(expected)
      expect(child.configOptions?.map((x) => x.currentValue)).toEqual(values)
    },
  )

  it.each(['exact', 'wrong-prefix'] as const)(
    'holds child state until the replay matches and isolates the live parent (%s)',
    async (historical) => {
      const agent = { name: '@agentclientprotocol/codex-acp', version: '2.7.0' }
      const parent = await fixture({ agent, restore: 'load', historical, controls: 'changed' })
      await parent.runtime.restore({ agentSessionId: 'agent-parent' })
      const world = await fixture({ agent, restore: 'load', historical, controls: 'changed' })
      world.holdLoads()
      const pending = world.runtime.fork(
        'agent-parent',
        undefined,
        undefined,
        undefined,
        undefined,
        { kind: 'codex-message', messageId: 'answer-a' },
        (id) => parent.runtime.readCodexForkPrefix('agent-parent', id),
      )
      try {
        await expect.poll(() => world.calls()).toContain('session/load')
        expect(world.runtime.acpSessionId).toBeUndefined()
        expect(world.runtime.currentModeId).toBeUndefined()
        expect(world.runtime.configOptions).toBeUndefined()
        expect(world.runtime.nativeCommands).toBeUndefined()
        await expect(world.runtime.prompt([{ type: 'text', text: 'early' }], () => {})).rejects.toThrow()
        await expect(world.runtime.start()).rejects.toThrow()
        await expect(world.runtime.fork('another-parent')).rejects.toThrow()
        await expect(world.runtime.restore({ agentSessionId: 'other' })).rejects.toThrow()
      } finally {
        world.releaseLoads()
        if (historical === 'exact') await expect(pending).resolves.toMatchObject({ sessionId: 'agent-child' })
        else await expect(pending).rejects.toThrow('ACP_FORK_HISTORY')
      }
      expect(world.calls()).toEqual(['initialize', 'session/fork', 'session/load'])
      expect(world.runtime.nativeCommands?.commands.map((c) => c.name)).toEqual(
        historical === 'exact' ? ['child'] : undefined,
      )
      expect(parent.runtime.nativeCommands?.commands.map((c) => c.name)).toEqual(['parent'])
      expect(world.runtime.currentModeId).toBe(historical === 'exact' ? 'current' : undefined)
      expect(world.runtime.configOptions?.[0]?.currentValue).toBe(historical === 'exact' ? 'current' : undefined)
      expect(parent.runtime.currentModeId).toBe('parent')
      expect(parent.runtime.configOptions?.[0]?.currentValue).toBe('parent')
    },
  )

  it('reserves the child runtime before persisting fork intent, without a competing session/new', async () => {
    const world = await fixture()
    const persisted = Promise.withResolvers<void>()
    const pending = world.runtime.fork('agent-parent', undefined, undefined, () => persisted.promise)
    try {
      await expect(world.runtime.start()).rejects.toThrow()
      await expect(world.runtime.fork('second-parent')).rejects.toBeInstanceOf(AcpForkPreDispatchError)
      expect(world.runtime.acpSessionId).toBeUndefined()
    } finally {
      persisted.resolve()
      await pending
    }
    expect(world.calls()).toEqual(['initialize', 'session/fork'])
    expect(world.runtime.acpSessionId).toBe('agent-child')
  })

  it('releases the cold source subscription before forking the verified historical child', async () => {
    const world = await fixture({
      agent: { name: '@agentclientprotocol/codex-acp', version: '2.7.0' },
      restore: 'load',
      historical: 'exact',
    })
    await world.runtime.fork(
      'agent-parent',
      undefined,
      undefined,
      undefined,
      undefined,
      { kind: 'codex-message', messageId: 'answer-a' },
      async () => undefined,
    )
    expect(world.calls()).toEqual(['initialize', 'session/load', 'session/close', 'session/fork', 'session/load'])
    expect(world.frames().find((frame) => frame.method === 'session/close')?.params.sessionId).toBe('agent-parent')
    expect(world.runtime.acpSessionId).toBe('agent-child')
  })

  it('serializes a new parent turn and rejects overlapping reads during source verification', async () => {
    const parent = await fixture({
      agent: { name: '@agentclientprotocol/codex-acp', version: 'next' },
      restore: 'load',
      historical: 'exact',
    })
    await parent.runtime.restore({ agentSessionId: 'agent-parent' })
    // Keep the second RPC in flight regardless of the test runner's polling cadence.
    parent.holdLoads()
    const abort = new AbortController()
    const read = parent.runtime.readCodexForkPrefix('agent-parent', 'answer-a', abort.signal)
    await expect.poll(() => parent.calls().filter((m) => m === 'session/load').length).toBe(2)
    expect(parent.runtime.isBusy).toBe(true)
    await expect(parent.runtime.readCodexForkPrefix('agent-parent', 'answer-a')).rejects.toMatchObject({
      code: 'ACP_FORK_PRECONDITION_FAILED',
    })
    const prompt = parent.runtime.prompt([{ type: 'text', text: 'next' }], () => {})
    abort.abort()
    expect(parent.calls()).not.toContain('session/prompt')
    parent.releaseLoads()
    await expect(read).rejects.toMatchObject({ name: 'AbortError' })
    await expect(prompt).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(parent.runtime.acpSessionId).toBe('agent-parent')
    expect(parent.calls()).toEqual(['initialize', 'session/load', 'session/load', 'session/prompt'])
  })

  it('rejects a vendor position on an unverified peer before intent persistence', async () => {
    const world = await fixture()
    let intents = 0
    await expect(
      world.runtime.fork(
        'agent-parent',
        undefined,
        undefined,
        async () => {
          intents++
        },
        undefined,
        { kind: 'codex-message', messageId: 'answer-a' },
      ),
    ).rejects.toMatchObject({ code: 'ACP_FORK_POINT_UNSUPPORTED' })
    expect(intents).toBe(0)
    expect(world.calls()).toEqual(['initialize'])
  })

  it('rejects unsupported forks before intent persistence or RPC dispatch', async () => {
    const world = await fixture({ supported: false })
    let intentCalls = 0
    await expect(
      world.runtime.fork('agent-parent', undefined, undefined, async () => {
        intentCalls += 1
      }),
    ).rejects.toMatchObject({ code: 'ACP_FORK_UNSUPPORTED' })
    expect(intentCalls).toBe(0)
    expect(world.calls()).toEqual(['initialize'])
  })

  it.each([{ protocolVersion: 2 }, { agent: { name: 'other-agent' } }, { agent: { version: '2' } }])(
    'rejects a parent identity mismatch %j before intent persistence',
    async (expected) => {
      // A replacement CLI may also lack fork. Its identity takes precedence.
      const world = await fixture({ supported: false })
      let intentCalls = 0
      await expect(
        world.runtime.fork('agent-parent', undefined, expected, async () => {
          intentCalls += 1
        }),
      ).rejects.toMatchObject({ code: 'ACP_FORK_PRECONDITION_FAILED' })
      expect(intentCalls).toBe(0)
      expect(world.calls()).toEqual(['initialize'])
    },
  )

  it('wraps an intent failure once, preserving its exact cause and dispatch absence', async () => {
    const world = await fixture()
    const cause = new Error('storage refused the intent')
    const error = await world.runtime
      .fork('agent-parent', undefined, undefined, async () => {
        throw cause
      })
      .catch((failure: unknown) => failure)
    expect(error).toBeInstanceOf(AcpForkPreDispatchError)
    expect(error).toMatchObject({ code: 'ACP_FORK_INTENT_FAILED' })
    expect((error as AcpForkPreDispatchError).cause).toBe(cause)
    expect(world.calls()).toEqual(['initialize'])
    expect(world.runtime.acpSessionId).toBeUndefined()
  })

  it.each(['ACP_FORK_UNSUPPORTED', 'ACP_FORK_PRECONDITION_FAILED', 'ACP_FORK_INTENT_FAILED: remote rejection'])(
    'does not brand a remote error with pre-dispatch-looking text: %s',
    async (remoteError) => {
      const world = await fixture({ remoteError })
      let intentCalls = 0
      const error = await world.runtime
        .fork('agent-parent', undefined, undefined, async () => {
          intentCalls += 1
        })
        .catch((failure: unknown) => failure)
      expect(error).toBeInstanceOf(Error)
      expect(error).not.toBeInstanceOf(AcpForkPreDispatchError)
      expect(intentCalls).toBe(1)
      expect(world.calls()).toEqual(['initialize', 'session/fork'])
      expect(world.runtime.acpSessionId).toBeUndefined()
    },
  )

  it('preserves a typed parent precondition refusal before RPC dispatch', async () => {
    const world = await fixture()
    const refusal = new AcpForkPreDispatchError('ACP_FORK_PRECONDITION_FAILED')
    await expect(
      world.runtime.fork('agent-parent', undefined, undefined, async () => {
        throw refusal
      }),
    ).rejects.toBe(refusal)
    expect(world.calls()).toEqual(['initialize'])
  })

  it('rechecks synchronous parent state after intent persistence, before RPC dispatch', async () => {
    const world = await fixture()
    let changed = false
    await expect(
      world.runtime.fork(
        'agent-parent',
        undefined,
        undefined,
        async () => {
          changed = true
        },
        () => {
          if (changed) throw new AcpForkPreDispatchError('ACP_FORK_PRECONDITION_FAILED')
        },
      ),
    ).rejects.toMatchObject({ code: 'ACP_FORK_PRECONDITION_FAILED' })
    expect(world.calls()).toEqual(['initialize'])
  })

  it('owns the forked child without first creating an unrelated session', async () => {
    const world = await fixture()
    await expect(world.runtime.fork('agent-parent')).resolves.toMatchObject({ sessionId: 'agent-child' })
    expect(world.runtime.acpSessionId).toBe('agent-child')
    expect(world.calls()).toEqual(['initialize', 'session/fork'])
  })
})
