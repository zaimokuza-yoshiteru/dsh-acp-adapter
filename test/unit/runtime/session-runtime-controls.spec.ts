import { afterEach, expect, it, vi } from 'vitest'
import { createHmac } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { prepareAcpPrompt, type SkillRoute } from '../../../src/domain/session/prompt-content.ts'
import type { ModelContextSnapshot } from '../../../src/domain/session/model-context-snapshots.ts'
import { AcpSessionRuntime } from '../../../src/runtime/session/session-runtime.ts'
import { AcpClientConnection } from '../../../src/protocol/v1/connection.ts'
import type { AcpMcpLease } from '../../../src/runtime/session/mcp-lease.ts'
import { createLiveDiagnosticTrace } from '../../../src/contract/live-diagnostic-trace.ts'
import type { LiveDiagnosticEvent, LiveDiagnosticTrace } from '../../../src/contract/live-diagnostic-trace.ts'
import { sharedTestSubprocess } from '../../fixtures/subprocess-seam-testing.ts'

const runtimes: AcpSessionRuntime[] = []
const diagnosticRemovers: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const remove of diagnosticRemovers.splice(0)) await remove()
  await Promise.allSettled(runtimes.splice(0).map((runtime) => runtime.close()))
})

async function fixture(
  foreignUpdates = false,
  diagnosticDshSessionId?: string,
  mcpLease?: AcpMcpLease,
  echoPrompt = false,
  sessionNewUpdates: 'none' | 'both' | 'child' = 'none',
  responseConfig: 'code' | 'empty' | 'omitted' = 'code',
  responseMode: 'code' | 'null' | 'omitted' = 'code',
  diagnosticTrace?: LiveDiagnosticTrace,
) {
  const script = `
    const send = value => process.stdout.write(JSON.stringify(value)+'\\n');
    const option = value => [{id:'mode',name:'Mode',type:'select',currentValue:value,options:[{value:'code',name:'Code'},{value:'plan',name:'Plan'}]}];
    const update = (sessionId, update) => send({jsonrpc:'2.0',method:'session/update',params:{sessionId,update}});
    let writing = false;
    let finishHeld;
    const echo = blocks => update('parent',{sessionUpdate:'agent_message_chunk',content:{type:'text',text:blocks.filter(x=>x.type==='text').map(x=>x.text).join('')}});
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const r = JSON.parse(line), reply = result => send({jsonrpc:'2.0',id:r.id,result});
      if(r.method==='initialize') reply({protocolVersion:1,agentCapabilities:{loadSession:true},_meta:{steering:{supported:true,idleBehavior:'promptRequired'}}});
      if(r.method==='session/load' && r.params.sessionId==='parent') reply({});
      if(r.method==='session/new') {
        if(${sessionNewUpdates !== 'none'}) {
          update('child',{sessionUpdate:'config_option_update',configOptions:option('child')});
          update('child',{sessionUpdate:'current_mode_update',currentModeId:'child-mode'});
        }
        if(${sessionNewUpdates === 'both'}) {
          update('parent',{sessionUpdate:'config_option_update',configOptions:option('plan')});
          update('parent',{sessionUpdate:'current_mode_update',currentModeId:'plan'});
        }
        const result={sessionId:'parent',${responseConfig === 'omitted' ? '' : `configOptions:${responseConfig === 'empty' ? '[]' : "option('code')"},`}${responseMode === 'omitted' ? '' : `modes:${responseMode === 'null' ? 'null' : "{currentModeId:'code',availableModes:[{id:'code',name:'Code'},{id:'plan',name:'Plan'}]}"}`}};
        reply(result);
      }
      if(r.method==='session/set_config_option' || r.method==='session/set_mode') {
        writing=true; setTimeout(()=>{writing=false; reply(r.method==='session/set_config_option'?{configOptions:option('plan')}:{})},80);
      }
      if(r.method==='_session/steering') {
        if (!finishHeld) return reply({outcome:'promptRequired'});
        echo(r.params.prompt);
        reply({outcome:'injected'});
        finishHeld();
        finishHeld=undefined;
      }
      if(r.method==='session/prompt') {
        if(writing) return send({jsonrpc:'2.0',id:r.id,error:{code:-32603,message:'Prompt raced configuration write'}});
        if(${echoPrompt}) echo(r.params.prompt);
        if(r.params.prompt.some(block=>block.type==='text' && block.text==='hold for steering')) {
          finishHeld=()=>reply({stopReason:'end_turn'});
          return;
        }
        update('parent',{sessionUpdate:'usage_update',used:100,size:1000});
        if(${foreignUpdates}) {
          update('child',{sessionUpdate:'config_option_update',configOptions:option('plan')});
          update('child',{sessionUpdate:'current_mode_update',currentModeId:'plan'});
          update('child',{sessionUpdate:'usage_update',used:900,size:1000});
        }
        const cancelled=r.params.prompt.some(block=>block.type==='text' && block.text==='cancel this turn');
        reply({stopReason:cancelled?'cancelled':'end_turn'});
      }
    });`
  const argv = [process.execPath, '-e', script]
  const runtime = new AcpSessionRuntime({
    ...(diagnosticTrace === undefined ? {} : { diagnosticTrace }),
    profileId: 'fixture',
    cwd: process.cwd(),
    config: { command: argv[0]!, args: argv.slice(1), env: {} },
    subprocess: (await sharedTestSubprocess()).seam,
    prepareLaunch: async () => ({ argv, env: {}, spawnPlan: { argv, env: {} } }),
    ...(mcpLease === undefined ? {} : { createMcpLease: async () => mcpLease }),
    ...(diagnosticDshSessionId === undefined ? {} : { diagnosticDshSessionId }),
  })
  runtimes.push(runtime)
  await runtime.start()
  return runtime
}

it('lets Stop leave a pending access check without sending a prompt or cancelling the remote session', async () => {
  const runtime = await fixture()
  const controller = new AbortController()
  const entered = Promise.withResolvers<void>()
  const grant = Promise.withResolvers<void>()
  const dispatched = vi.fn()
  const update = vi.fn()
  const cancel = vi.spyOn(AcpClientConnection.prototype, 'cancel')
  try {
    const pending = runtime.prompt([], update, controller.signal, undefined, undefined, undefined, {
      recheckAccess: () => {
        entered.resolve()
        return grant.promise
      },
      beforeDispatch: dispatched,
    })
    await entered.promise
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'ACP_PROMPT_NOT_DISPATCHED', cancelled: true })
    grant.resolve()
    const recheck = vi.fn(async () => undefined)
    await expect(
      runtime.prompt([], () => {}, undefined, undefined, undefined, undefined, {
        recheckAccess: recheck,
        beforeDispatch: dispatched,
      }),
    ).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(update).not.toHaveBeenCalled()
    expect(cancel).not.toHaveBeenCalled()
    expect(dispatched).toHaveBeenCalledOnce()
    expect(recheck).toHaveBeenCalledBefore(dispatched)
  } finally {
    grant.resolve()
    cancel.mockRestore()
  }
})

it('collects live provider prompt start/end events from the real runtime prompt boundary', async () => {
  const events: LiveDiagnosticEvent[] = []
  const diagnosticTrace = createLiveDiagnosticTrace()
  const remove = diagnosticTrace.install(
    Object.assign(
      (event: LiveDiagnosticEvent) => {
        events.push(event)
      },
      {
        id: (kind: string, value: unknown) =>
          `h:${createHmac('sha256', 'unit-test-key')
            .update(`${kind}:${JSON.stringify(value)}`)
            .digest('hex')
            .slice(0, 24)}`,
        fingerprint: () => ({ hmac: 'h:0123456789abcdef01234567', bytes: 1, complete: true }),
      },
    ),
  )
  diagnosticRemovers.push(remove)
  const runtime = await fixture(false, 'host-session-123', undefined, false, 'none', 'code', 'code', diagnosticTrace)
  await runtime.prompt([{ type: 'text', text: 'safe fixture prompt' }], () => {})
  const promptEvents = events.filter(
    (event) => event.type === 'adapter-prompt/start' || event.type === 'adapter-prompt/end',
  )
  expect(promptEvents.map((event) => event.type)).toEqual(['adapter-prompt/start', 'adapter-prompt/end'])
  expect(promptEvents[0]).toMatchObject({
    sessionId: `h:${createHmac('sha256', 'unit-test-key').update('dsh-session:"host-session-123"').digest('hex').slice(0, 24)}`,
    promptOrdinal: 1,
  })
  expect(promptEvents[1]).toMatchObject({ stopReason: 'end_turn' })
})

it('keeps concurrent runtime diagnostics in their own Host owner and stops a revoked sink', async () => {
  const firstTrace = createLiveDiagnosticTrace()
  const secondTrace = createLiveDiagnosticTrace()
  const firstEvents: LiveDiagnosticEvent[] = []
  const secondEvents: LiveDiagnosticEvent[] = []
  const install = (trace: LiveDiagnosticTrace, events: LiveDiagnosticEvent[]) =>
    trace.install(
      Object.assign(
        (event: LiveDiagnosticEvent) => {
          events.push(event)
        },
        {
          id: () => `h:${'a'.repeat(24)}`,
          fingerprint: () => ({ hmac: `h:${'b'.repeat(24)}`, bytes: 1, complete: true }),
        },
      ),
    )
  diagnosticRemovers.push(install(firstTrace, firstEvents), install(secondTrace, secondEvents))
  const first = await fixture(false, 'same-session-id', undefined, false, 'none', 'code', 'code', firstTrace)
  const second = await fixture(false, 'same-session-id', undefined, false, 'none', 'code', 'code', secondTrace)
  const prompt = [{ type: 'text' as const, text: 'fixture' }]
  await first.prompt(prompt, () => {})
  expect(firstEvents.filter((event) => event.type === 'adapter-prompt/start')).toHaveLength(1)
  expect(secondEvents).toHaveLength(0)
  const before = firstEvents.length
  await firstTrace.dispose()
  await first.prompt(prompt, () => {})
  await second.prompt(prompt, () => {})
  expect(firstEvents).toHaveLength(before)
  expect(secondEvents.filter((event) => event.type === 'adapter-prompt/start')).toHaveLength(1)
})

it('does not let external child notifications overwrite the parent controls or usage', async () => {
  const runtime = await fixture(true)
  await runtime.prompt([{ type: 'text', text: 'test' }], () => {})
  expect(runtime.configOptions?.[0]?.currentValue).toBe('code')
  expect(runtime.currentModeId).toBe('code')
  expect(runtime.contextUsage?.used).toBe(100)
})

it.each([
  ['omitted', 'null', 'plan', 'plan'],
  ['code', 'code', 'code', 'code'],
  ['empty', 'code', 'empty', 'code'],
] as const)(
  'keeps parent config/mode pushes during session/new with response config=%s and modes=%s',
  async (config, mode, expectedConfig, expectedMode) => {
    const runtime = await fixture(false, undefined, undefined, false, 'both', config, mode)
    await runtime.prompt([{ type: 'text', text: 'test' }], () => {})
    expect(runtime.configOptions?.[0]?.currentValue).toBe(expectedConfig === 'empty' ? undefined : expectedConfig)
    expect(runtime.currentModeId).toBe(expectedMode)
  },
)

it('ignores session/new config and mode pushes for another session ID', async () => {
  const runtime = await fixture(false, undefined, undefined, false, 'child', 'omitted', 'omitted')
  await runtime.prompt([{ type: 'text', text: 'test' }], () => {})
  expect(runtime.configOptions).toBeUndefined()
  expect(runtime.currentModeId).toBeUndefined()
})

it('does not reuse staged controls after a closed session/new when the next generation uses the same ID', async () => {
  const staged = Promise.withResolvers<void>()
  let launchCount = 0
  const runtime = new AcpSessionRuntime({
    profileId: 'fixture',
    cwd: process.cwd(),
    config: { command: process.execPath, args: [], env: {} },
    subprocess: (await sharedTestSubprocess()).seam,
    prepareLaunch: async () => {
      launchCount += 1
      const script = `
        const send = value => process.stdout.write(JSON.stringify(value)+'\\n');
        const update = (sessionId, update) => send({jsonrpc:'2.0',method:'session/update',params:{sessionId,update}});
        const option = [{id:'mode',name:'Mode',type:'select',currentValue:'plan',options:[{value:'plan',name:'Plan'}]}];
        require('node:readline').createInterface({input:process.stdin}).on('line', line => {
          const r=JSON.parse(line), reply=result=>send({jsonrpc:'2.0',id:r.id,result});
          if(r.method==='initialize') reply({protocolVersion:1,agentCapabilities:{}});
          if(r.method==='session/new') {
            ${launchCount === 1 ? "update('same-id',{sessionUpdate:'config_option_update',configOptions:option}); update('same-id',{sessionUpdate:'current_mode_update',currentModeId:'plan'});" : ''}
            ${launchCount === 1 ? '' : "reply({sessionId:'same-id'});"}
          }
          if(r.method==='session/prompt') reply({stopReason:'end_turn'});
        });`
      const argv = [process.execPath, '-e', script]
      return { argv, env: {}, spawnPlan: { argv, env: {} } }
    },
    onSessionUpdate(notification) {
      if (notification.sessionId === 'same-id' && notification.update.sessionUpdate === 'config_option_update')
        staged.resolve()
    },
  })
  runtimes.push(runtime)
  await runtime.initialize()

  const firstPrompt = runtime.prompt([{ type: 'text', text: 'first' }], () => {})
  const firstPromptFailure = expect(firstPrompt).rejects.toThrow()
  await staged.promise
  await runtime.close()
  await firstPromptFailure

  await runtime.prompt([{ type: 'text', text: 'second' }], () => {})
  expect(launchCount).toBe(2)
  expect(runtime.configOptions).toBeUndefined()
  expect(runtime.currentModeId).toBeUndefined()
})

it.each(['config', 'mode'])('finishes an admitted %s write before dispatching a prompt', async (kind) => {
  const runtime = await fixture()
  const writing = kind === 'config' ? runtime.setConfigOption('mode', 'plan') : runtime.setMode('plan')
  const prompting = runtime.prompt([{ type: 'text', text: 'test' }], () => {})
  await expect(Promise.all([writing, prompting])).resolves.toMatchObject([undefined, { stopReason: 'end_turn' }])
})

it('keeps the sent mode reply and withdraws the queued option on the same connection', async () => {
  const runtime = await fixture()
  const requested = new AbortController()
  const observed = Promise.withResolvers<void>()
  const original = AcpClientConnection.prototype.setMode
  const mode = vi.spyOn(AcpClientConnection.prototype, 'setMode').mockImplementationOnce(function (
    this: AcpClientConnection,
    ...args
  ) {
    const reply = original.apply(this, args)
    observed.resolve()
    return reply
  })
  const option = vi.spyOn(AcpClientConnection.prototype, 'setConfigOption')
  try {
    const beforeDispatch = () => requested.signal.throwIfAborted()
    const sent = runtime.setMode('plan', undefined, beforeDispatch)
    const queued = runtime.setConfigOption('mode', 'plan', undefined, beforeDispatch)
    await observed.promise
    requested.abort()
    await expect(sent).resolves.toBeUndefined()
    await expect(queued).rejects.toMatchObject({ name: 'AbortError' })
    expect(option).not.toHaveBeenCalled()
    expect(runtime.currentModeId).toBe('plan')
    await expect(runtime.prompt([{ type: 'text', text: 'continue' }], () => {})).resolves.toMatchObject({
      stopReason: 'end_turn',
    })
  } finally {
    option.mockRestore()
    mode.mockRestore()
  }
})

it('does not restart a closed runtime when a prompt was waiting for a configuration write', async () => {
  const runtime = await fixture()
  const writing = runtime.setMode('plan')
  const prompting = runtime.prompt([{ type: 'text', text: 'test' }], () => {})
  const settled = Promise.allSettled([writing, prompting])
  await runtime.close()
  await settled
  expect(runtime.acpSessionId).toBeUndefined()
})

it('claims a prompt before awaiting local feedback flush so concurrent prompts cannot overlap', async () => {
  const flushStarted = Promise.withResolvers<void>()
  const releaseFlush = Promise.withResolvers<void>()
  const mcpLease: AcpMcpLease = {
    signal: new AbortController().signal,
    servers: [],
    beginPrompt() {},
    endPrompt() {},
    async flushHostFeedback() {
      flushStarted.resolve()
      await releaseFlush.promise
    },
    async close() {},
  }
  const runtime = await fixture(false, undefined, mcpLease)
  const first = runtime.prompt([{ type: 'text', text: 'first' }], () => {})
  await flushStarted.promise

  await expect(runtime.prompt([{ type: 'text', text: 'second' }], () => {})).rejects.toThrow(
    'ACP_PROMPT_ALREADY_ACTIVE',
  )
  releaseFlush.resolve()
  await expect(first).resolves.toMatchObject({ stopReason: 'end_turn' })
})

it('forwards successful Host-result evidence and separates bridge instructions in the actual Runtime.prompt', async () => {
  let forwarded: (() => void) | undefined
  const instructions = 'generated bridge instructions'
  const mcpLease: AcpMcpLease = {
    signal: new AbortController().signal,
    instructions,
    servers: [],
    beginPrompt(_signal, _report, _ordinal, _concluded, _body, onSuccessfulToolResult) {
      forwarded = onSuccessfulToolResult
    },
    endPrompt() {},
    async close() {},
  }
  const runtime = await fixture(false, undefined, mcpLease, true)
  let echoed = ''
  let callbackCount = 0
  const callback = () => callbackCount++
  await runtime.prompt(
    [{ type: 'text', text: 'original user content' }],
    (notification) => {
      if (notification.update.sessionUpdate === 'agent_message_chunk')
        echoed += notification.update.content.type === 'text' ? notification.update.content.text : ''
    },
    undefined,
    undefined,
    undefined,
    callback,
  )
  expect(forwarded).toBe(callback)
  forwarded?.()
  expect(callbackCount).toBe(1)
  expect(echoed).toContain('generated bridge instructions\n\noriginal user content')
})

it('delivers the current projection and bridge once per confirmed connection, including revocations and retry', async () => {
  const lease: AcpMcpLease & { instructions?: string } = {
    instructions: 'bridge-A',
    signal: new AbortController().signal,
    servers: [],
    beginPrompt() {},
    endPrompt() {},
    close: async () => {},
  }
  const runtime = await fixture(false, undefined, lease, true)
  const send = async (
    input: string,
    snapshots: readonly ModelContextSnapshot[],
    skillRoute: SkillRoute = 'direct',
    system?: string,
  ) => {
    const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: input }] })
    const prepared = await prepareAcpPrompt([message], {
      ...(system === undefined ? {} : { system }),
      modelContextSnapshots: snapshots,
      skillRoute,
      imageEnabled: false,
      signal: new AbortController().signal,
    })
    let text = ''
    const response = await runtime.prompt(
      prepared.content,
      ({ update }) => {
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text')
          text += update.content.text
      },
      undefined,
      undefined,
      undefined,
      undefined,
      { projection: prepared.projection },
    )
    return { text, reason: response.stopReason }
  }
  const skills: ModelContextSnapshot[] = [{ source: 'skill-catalog', id: 'first', text: 'SKILL_A' }]
  const initial = await send('first', skills)
  expect(initial.text).toContain('bridge-A')
  expect(initial.text).toContain('SKILL_A')
  // A new message id with identical Agent-visible content is the same snapshot.
  const ordinary = await send('second', [{ ...skills[0]!, id: 'updated' }], 'direct', 'CURRENT_SYSTEM')
  expect(ordinary.text).toContain('CURRENT_SYSTEM')
  expect(ordinary.text).toContain('second')
  expect(ordinary.text).not.toMatch(/bridge-A|SKILL_A|model context projection/)

  const ptc = await send('switch route', skills, 'ptc')
  expect(ptc.text).toContain('SKILL_A')
  expect(ptc.text).toContain('run_code')
  expect((await send('same route', skills, 'ptc')).text).toBe('same route')

  delete lease.instructions
  const revoked = await send('revoked', [])
  expect(revoked.text).toContain('Discard earlier DSH tool connection instructions')
  expect(revoked.text).toContain('do not apply older DSH skill names')
  expect(revoked.text).not.toMatch(/bridge-A|SKILL_A/)
  expect((await send('still empty', [])).text).toBe('still empty')

  lease.instructions = 'bridge-B'
  const cancelled = await send('cancel this turn', skills)
  expect(cancelled.reason).toBe('cancelled')
  expect(cancelled.text).toContain('bridge-B')
  expect(cancelled.text).toContain('SKILL_A')
  const retry = await send('retry', skills)
  expect(retry.text).toContain('bridge-B')
  expect(retry.text).toContain('SKILL_A')

  await runtime.close()
  expect(await runtime.restore({ agentSessionId: 'parent' })).toBe('loaded')
  const restored = await send('same session after reconnect', skills)
  expect(restored.text).toContain('SKILL_A')
  expect(restored.text).toContain('bridge-B')
  expect((await send('warm again', skills)).text).toBe('warm again')

  const stopped = await send('cancel this turn', skills)
  expect(stopped.reason).toBe('cancelled')
  expect((await send('after stop', skills)).text).not.toContain('bridge-B')

  lease.instructions = 'never dispatched'
  await expect(
    runtime.prompt([], () => {}, undefined, undefined, undefined, undefined, {
      beforeDispatch: () => {
        throw new Error('local refusal')
      },
    }),
  ).rejects.toThrow('local refusal')
  lease.instructions = 'bridge-B'
  expect((await send('after refusal', skills)).text).not.toContain('bridge-B')
})

it('keeps the injected projection when the original prompt completes after the steering acknowledgment', async () => {
  const runtime = await fixture(false, undefined, undefined, true)
  const held = Promise.withResolvers<void>()
  const heard: string[] = []
  const prepare = (input: string, text: string) =>
    prepareAcpPrompt([createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: input }] })], {
      modelContextSnapshots: [{ source: 'runtime-context', text }],
      imageEnabled: false,
      signal: new AbortController().signal,
    })
  const send = async (input: string, context: string) => {
    const prepared = await prepare(input, context)
    return runtime.prompt(
      prepared.content,
      ({ update }) => {
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
          heard.push(update.content.text)
          if (update.content.text === 'hold for steering') held.resolve()
        }
      },
      undefined,
      undefined,
      undefined,
      undefined,
      { projection: prepared.projection },
    )
  }
  await send('first', 'CONTEXT_A')
  const active = send('hold for steering', 'CONTEXT_A')
  await held.promise
  const replacement = await prepare('inject', 'CONTEXT_B')
  expect(await runtime.steer(replacement.content, undefined, replacement.projection)).toBe('injected')
  await active
  expect(heard.at(-1)).toContain('CONTEXT_B')
  await send('follow up', 'CONTEXT_B')
  expect(heard.at(-1)).toBe('follow up')
})
