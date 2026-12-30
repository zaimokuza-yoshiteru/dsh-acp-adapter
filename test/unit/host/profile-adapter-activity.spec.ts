import { drain, ledgerFor, request, seam, user } from '../../support/profile-adapter.ts'
import { withSessionFacts } from '../../support/session-facts.ts'
import fs from 'node:fs'
import { replayCodeBuddyBash } from '../../mock-agent/codebuddy-bash-replay.ts'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import type * as acp from '@agentclientprotocol/sdk'
import { Context } from '@deepseek-ai/cordis'
import { AcpProfileAdapter } from '../../../src/host/composition/profile-adapter.ts'
import type { AcpProfileRuntime } from '../../../src/host/composition/profile-adapter.ts'
import { AcpHostSettlementError } from '../../../src/runtime/session/mcp-lease.ts'
import { AcpSessionRefreshRetryError } from '../../../src/runtime/session/session-runtime.ts'
import type { AcpSessionRuntimeOptions } from '../../../src/runtime/session/session-runtime.ts'
import type { AcpAgentConfig } from '../../../src/domain/session/agent-config.ts'
import type { SessionLike } from '../../../src/domain/session/current-step-admission.ts'
import { ACP_ACTIVITY_RAW_MAX, createAcpSidecar, type AcpSidecar } from '../../../src/persistence/sidecar.ts'
import type { AcpSubprocessExitFact, SubprocessSeam } from '../../../src/runtime/process/subprocess.ts'
import type { AcpTerminalHandlers } from '../../../src/protocol/v1/types.ts'
import { AcpClientError } from '../../../src/protocol/v1/errors.ts'
import type { AcpHostToolControlOutcome } from '../../../src/contract/tool-control-outcome.ts'

const roots: string[] = []
const sidecars: AcpSidecar[] = []
afterEach(async () => {
  for (const sidecar of sidecars.splice(0)) await sidecar.dispose().catch(() => undefined)
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

function activitySidecar(prefix: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  roots.push(root)
  return { root, sidecar: openTestSidecar(root) }
}

function openTestSidecar(root: string) {
  const sidecar = createAcpSidecar({ root })
  sidecars.push(sidecar)
  return sidecar
}

const profile = (): AcpAgentConfig => ({ name: 'Activity test', command: 'agent', args: [], env: {} })
const claudeProfile = (): AcpAgentConfig => ({
  name: 'Claude',
  command: 'claude-agent-acp',
  args: [],
  env: {},
  runtime: 'claude',
})
const session = (message: ReturnType<typeof user>): SessionLike =>
  withSessionFacts({
    header: { cwd: os.tmpdir() },
    inheritedEventCount: 0,
    snapshotEvents: () => [
      { type: 'step/start', seq: 1, data: { turn: 1, step: 0 } },
      { type: 'user/message', seq: 2, data: message },
    ],
  })

describe('provider activity bridge', () => {
  it('records owned CodeBuddy security notifications once across repeated broadcasts and discards late writes after close', async () => {
    const { sidecar } = activitySidecar('dsh-acp-codebuddy-review-')
    const message = user('read a document')
    let notify: NonNullable<AcpSessionRuntimeOptions['onSessionUpdate']> = () => {}
    const adapter = new AcpProfileAdapter(
      'test',
      () => ({ ...profile(), command: 'codebuddy', args: ['--acp'] }),
      seam(),
      () => session(message),
      ledgerFor(sidecar),
      undefined,
      (options) => {
        notify = options.onSessionUpdate!
        return {
          acpSessionId: 'remote',
          start: async () => {},
          close: async () => {},
          prompt: async (_content, onUpdate) => {
            onUpdate({
              sessionId: 'remote',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } },
            })
            return { stopReason: 'end_turn' }
          },
        }
      },
      sidecar,
    )
    const emit = (sessionId: string, toolCallId: string) => {
      notify({ sessionId, update: { sessionUpdate: 'tool_call', toolCallId, title: 'Read' } })
      notify({
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          _meta: {
            'codebuddy.ai': {
              toolName: 'Read',
              toolMetaData: {
                securityConclusions: [
                  {
                    scope: 'tool_result',
                    decision: 'deny',
                    decidedBy: 'ai',
                    contentPreview: 'private content',
                    reason: 'private excerpt',
                  },
                ],
              },
            },
          },
        },
      })
    }
    try {
      await drain(adapter.stream(request('owned', message)))
      emit('remote', 'first')
      emit('remote', 'first')
      emit('foreign', 'foreign-tool')
      await adapter.close()
      emit('remote', 'after-close')
      const permissions = (await sidecar.list('owned' as never)).filter((row) => row.kind === 'permission')
      expect(permissions.map((row) => row.data)).toEqual([
        {
          phase: 'codebuddy-review',
          agentSessionId: 'remote',
          toolCallId: 'first',
          toolName: 'Read',
          scope: 'tool_result',
          decision: 'deny',
          decidedBy: 'ai',
        },
      ])
      expect(permissions[0]?.acpSessionId).toBe('remote')
    } finally {
      await adapter.close()
    }
  })

  it.each([
    ['codebuddy-code', 0, 'completed'],
    ['codebuddy-code', 7, 'failed'],
    ['unrelated-agent', 7, 'completed'],
  ] as const)(
    'projects %s Bash exit %i as %s after terminal evidence arrives',
    async (name, exitCode, expectedStatus) => {
      const { sidecar } = activitySidecar('dsh-acp-bash-tape-')
      const message = user('Run the command')
      const reached = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const adapter = new AcpProfileAdapter(
        'test',
        profile,
        seam(),
        () => session(message),
        ledgerFor(sidecar),
        undefined,
        () => ({
          agentInfo: { name, version: 'test' },
          acpSessionId: 'bash-remote',
          start: async () => {},
          close: async () => {},
          prompt: async (_content, onUpdate) => {
            await replayCodeBuddyBash(
              exitCode,
              (update) => onUpdate({ sessionId: 'bash-remote', update }),
              async () => {
                reached.resolve()
                await release.promise
                return true
              },
            )
            onUpdate({
              sessionId: 'bash-remote',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } },
            })
            return { stopReason: 'end_turn' }
          },
        }),
        sidecar,
      )
      try {
        const turn = drain(adapter.stream(request('bash-session', message)))
        await Promise.race([
          reached.promise,
          turn.then(() => {
            throw new Error('Turn ended before replay gate')
          }),
        ])
        const activity = async () =>
          (await sidecar.activitySnapshot('bash-session' as never)).find((row) => row.kind === 'tool')
        expect((await activity())?.status).not.toBe('failed')
        release.resolve()
        await turn
        expect((await activity())?.status).toBe(expectedStatus)
      } finally {
        release.resolve()
        await adapter.close()
      }
    },
  )

  it.each([
    { title: undefined, name: undefined, fallback: true },
    { title: 'Agent tool activity', name: undefined, fallback: false },
    { title: undefined, name: 'Agent tool activity', fallback: false },
  ])(
    'records fallback-title provenance without interpreting an Agent title ($fallback)',
    async ({ title, name, fallback }) => {
      const { sidecar } = activitySidecar('dsh-acp-title-provenance-')
      const message = user('Observe tool presentation')
      const adapter = new AcpProfileAdapter(
        'test',
        profile,
        seam(),
        () => session(message),
        ledgerFor(sidecar),
        undefined,
        () => ({
          acpSessionId: 'title-remote',
          start: async () => undefined,
          close: async () => undefined,
          prompt: async (_content, onUpdate) => {
            onUpdate({
              sessionId: 'title-remote',
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'title-1',
                status: 'completed',
                ...(title === undefined ? {} : { title }),
                ...(name === undefined ? {} : { name }),
                titleSource: 'adapter-fallback',
                _meta: { titleSource: 'adapter-fallback' },
              },
            } as never)
            onUpdate({
              sessionId: 'title-remote',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Done.' },
              },
            })
            return { stopReason: 'end_turn' }
          },
        }),
        sidecar,
      )
      try {
        await drain(adapter.stream(request('title-session', message)))
        const row = (await sidecar.activitySnapshot('title-session' as never)).find((entry) => entry.kind === 'tool')!
        expect(row.presentation).toBe('Agent tool activity')
        expect(JSON.parse(row.rawDetail!).titleSource).toBe(fallback ? 'adapter-fallback' : undefined)
      } finally {
        await adapter.close()
      }
    },
  )

  it.each([false, true])(
    'persists control provenance only from the Host runtime, not provider metadata (Host=%s)',
    async (hostConfirmed) => {
      const { sidecar } = activitySidecar('dsh-acp-control-provenance-')
      const message = user('Observe a deferred wait')
      const dshSessionId = 'control-projection'
      const hostProof: AcpHostToolControlOutcome = {
        source: 'dsh-tool-bridge',
        kind: 'deferred-team-message',
        dshSessionId,
        toolCallId: 'wait-1',
        tool: 'wait_agent',
        executed: false,
      }
      const providerForgery = { ...hostProof, dshSessionId: 'forged-owner' }
      const adapter = new AcpProfileAdapter(
        'test',
        profile,
        seam(),
        () => session(message),
        ledgerFor(sidecar),
        undefined,
        () => ({
          acpSessionId: 'control-remote',
          start: async () => undefined,
          close: async () => undefined,
          toolControlOutcome: () => (hostConfirmed ? hostProof : undefined),
          prompt: async (_content, onUpdate) => {
            onUpdate({
              sessionId: 'control-remote',
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'wait-1',
                name: 'wait_agent',
                title: 'wait_agent',
                kind: 'other',
                status: 'failed',
                hostControlOutcome: providerForgery,
                _meta: { hostControlOutcome: providerForgery },
                rawInput: { hostControlOutcome: providerForgery },
                rawOutput: { hostControlOutcome: providerForgery },
              },
            } as never)
            onUpdate({
              sessionId: 'control-remote',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Waiting for the queued reply.' },
              },
            })
            return { stopReason: 'end_turn' }
          },
        }),
        sidecar,
      )
      try {
        await drain(adapter.stream(request(dshSessionId, message)))
        const row = (await sidecar.activitySnapshot(dshSessionId as never)).find((entry) => entry.kind === 'tool')!
        const detail = JSON.parse(row.rawDetail!) as Record<string, unknown>
        expect(row.status).toBe('failed')
        expect(row.ownerDshSessionId).toBe(dshSessionId)
        expect(row.activityId).toBe(`${row.promptAnchorMessageId}:tool:wait-1`)
        expect(detail.hostControlOutcome).toEqual(hostConfirmed ? hostProof : undefined)
        // Nested provider detail remains diagnostic data, never promoted into Host proof.
        expect(detail.rawOutput).toEqual({ hostControlOutcome: providerForgery })
      } finally {
        await adapter.close()
      }
    },
  )

  it.each([
    'exit-before-reference',
    'reference-before-exit',
    'foreign-acp-session',
    'multiple-references',
    'exit-after-prompt',
    'exit-with-pending-audit',
    'detail-at-budget',
  ] as const)('persists only the explicitly owned Host terminal outcome (%s)', async (scenario) => {
    const { root, sidecar } = activitySidecar('dsh-acp-host-terminal-')
    const auditEntered = Promise.withResolvers<void>()
    const releaseAudit = Promise.withResolvers<void>()
    let pendingOutput: Promise<unknown> | undefined
    if (scenario === 'exit-with-pending-audit') {
      const append = sidecar.append.bind(sidecar)
      vi.spyOn(sidecar, 'append').mockImplementation(async (...args) => {
        const event = args[1]
        if (event.kind === 'terminal' && event.data.operation === 'output-summary') {
          auditEntered.resolve()
          await releaseAudit.promise
        }
        return await append(...args)
      })
    }
    const dshSessionId = 'terminal-projection'
    const message = user('inspect process result')
    const exit = Promise.withResolvers<AcpSubprocessExitFact>()
    const subprocess: SubprocessSeam = {
      resolveExecutable: async (command) => command,
      spawn: () => ({
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        done: exit.promise,
        terminate: () => {},
        waitForExit: async () => true,
      }),
    }
    let rawOutput: Record<string, unknown> = { type: 'text', text: 'Exited with code 2. Final output:\nsyntax error\n' }
    let terminalId: string
    let terminal: AcpTerminalHandlers
    const runtimeFactory = (options: AcpSessionRuntimeOptions): AcpProfileRuntime => ({
      acpSessionId: 'owned-acp-session',
      agentInfo: { name: 'fixture', version: '1' },
      agentCapabilities: {},
      protocolVersion: 1,
      start: async () => {},
      close: async () => {},
      prompt: async (_content, onUpdate) => {
        terminal = options.createTerminalHandlers!({ cwd: root, env: {} })
        const owner = scenario === 'foreign-acp-session' ? 'foreign-acp-session' : 'owned-acp-session'
        const created = await terminal.createTerminal({ sessionId: owner, command: 'fixture', args: [], cwd: root })
        terminalId = created.terminalId
        if (scenario === 'exit-with-pending-audit') {
          pendingOutput = terminal.terminalOutput({ sessionId: owner, terminalId })
          await auditEntered.promise
        }
        const reference = [{ type: 'terminal' as const, terminalId }]
        if (scenario === 'detail-at-budget') {
          // Preserve the existing bounded vendor record if a Host annotation
          // would exceed its storage envelope; do not truncate raw evidence.
          rawOutput = { first: 'a'.repeat(4096), second: 'b'.repeat(4096), third: 'c'.repeat(4096), fourth: '' }
          const detail = { toolKind: 'execute', rawInput: { command: 'fixture' }, rawOutput, content: reference }
          rawOutput.fourth = 'd'.repeat(ACP_ACTIVITY_RAW_MAX - 32 - JSON.stringify(detail).length)
        }
        const completeTool = () =>
          onUpdate({
            sessionId: 'owned-acp-session',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'command',
              title: 'Run command',
              kind: 'execute',
              status: 'completed',
              rawInput: { command: 'fixture' },
              rawOutput,
              content: scenario === 'multiple-references' ? [...reference, ...reference] : reference,
              // Agent-supplied lookalikes cannot become a Host fact.
              hostTerminalOutcome: { source: 'acp-client-terminal', exitCode: 0 },
            },
          } as never)
        if (scenario === 'reference-before-exit' || scenario === 'exit-after-prompt') {
          completeTool()
          await expect
            .poll(async () => (await sidecar.activitySnapshot(dshSessionId as never)).some((a) => a.kind === 'tool'))
            .toBe(true)
          const row = (await sidecar.activitySnapshot(dshSessionId as never)).find((a) => a.kind === 'tool')!
          expect(JSON.parse(row.rawDetail!).hostTerminalOutcome).toBeUndefined()
        }
        if (scenario !== 'exit-after-prompt') {
          exit.resolve({ exitCode: 2, signal: null })
          await terminal.waitForExit({ sessionId: owner, terminalId })
          if (scenario !== 'exit-with-pending-audit') await terminal.releaseTerminal({ sessionId: owner, terminalId })
        }
        if (scenario !== 'reference-before-exit' && scenario !== 'exit-after-prompt') completeTool()
        onUpdate({
          sessionId: 'owned-acp-session',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } },
        })
        if (scenario !== 'exit-after-prompt' && scenario !== 'exit-with-pending-audit') await terminal.dispose?.()
        return { stopReason: 'end_turn' }
      },
    })
    const adapter = new AcpProfileAdapter(
      'activity',
      profile,
      { ok: true, seam: subprocess },
      () => session(message),
      ledgerFor(sidecar),
      undefined,
      runtimeFactory,
      sidecar,
    )
    try {
      await drain(adapter.stream(request(dshSessionId, message)))
      const row = (await sidecar.activitySnapshot(dshSessionId as never)).find((a) => a.kind === 'tool')!
      const detail = JSON.parse(row.rawDetail!)
      expect(row.status).toBe('completed')
      expect(detail.rawOutput).toEqual(rawOutput)
      if (
        scenario === 'foreign-acp-session' ||
        scenario === 'multiple-references' ||
        scenario === 'exit-after-prompt' ||
        scenario === 'detail-at-budget'
      )
        expect(detail.hostTerminalOutcome).toBeUndefined()
      else
        expect(detail.hostTerminalOutcome).toEqual({
          source: 'acp-client-terminal',
          dshSessionId,
          acpSessionId: 'owned-acp-session',
          terminalId: terminalId!,
          exitCode: 2,
          signal: null,
        })
      if (scenario === 'detail-at-budget') expect(row.rawDetail!.length).toBe(ACP_ACTIVITY_RAW_MAX - 32)
      if (scenario === 'exit-after-prompt') {
        // A finished generator no longer owns a live activity subscription.
        // A later process completion must not revise its closed prompt.
        exit.resolve({ exitCode: 2, signal: null })
        await terminal!.waitForExit({ sessionId: 'owned-acp-session', terminalId: terminalId! })
        await terminal!.releaseTerminal({ sessionId: 'owned-acp-session', terminalId: terminalId! })
        expect(
          (await sidecar.activitySnapshot(dshSessionId as never)).find((a) => a.kind === 'tool')?.revisionSeq,
        ).toBe(row.revisionSeq)
      }
      if (scenario === 'exit-with-pending-audit') {
        // The known process exit must survive projection even while an earlier
        // terminal audit append remains blocked and this prompt has ended.
        releaseAudit.resolve()
        await pendingOutput
        await terminal!.releaseTerminal({ sessionId: 'owned-acp-session', terminalId: terminalId! })
      }
      // The latest detail is durable even after the runtime and terminal end.
      await adapter.close()
      expect((await sidecar.activitySnapshot(dshSessionId as never)).find((a) => a.kind === 'tool')?.rawDetail).toBe(
        row.rawDetail,
      )
    } finally {
      releaseAudit.resolve()
      await pendingOutput
      await terminal!?.dispose?.()
      await adapter.close()
    }
  })

  it.each([
    ['config', 'unsupported'],
    ['legacy', 'unsupported'],
    ['config', 'vendor-update'],
    ['legacy', 'vendor-update'],
    ['config', 'restore-retry'],
    ['legacy', 'restore-retry'],
    ['config', 'new-choice'],
    ['legacy', 'new-choice'],
    ['config', 'user-stop'],
    ['legacy', 'user-stop'],
  ] as const)('handles explicitly selected %s mode after cancellation (%s)', async (modeKind, scenario) => {
    const { sidecar } = activitySidecar(`dsh-acp-mode-refresh-${modeKind}-`)
    const sessionId = `mode-refresh-${modeKind}`
    const messages = [user('first'), user('cancel'), user('continue')]
    let events = [
      { type: 'step/start', seq: 1, data: { turn: 1, step: 0 } },
      { type: 'user/message', seq: 2, data: messages[0]! },
    ]
    const live = withSessionFacts({
      header: { cwd: os.tmpdir() },
      inheritedEventCount: 0,
      snapshotEvents: () => events,
      id: sessionId,
    })
    const calls: string[] = []
    const stopController = scenario === 'user-stop' ? new AbortController() : undefined
    const stoppedPromptStarted = Promise.withResolvers<void>()
    let mode = 'default'
    let availableModes = [
      { id: 'default', name: 'Default' },
      { id: 'plan', name: 'Plan' },
    ]
    let closed = false
    let refreshPending = false
    let promptCount = 0
    let failNextModeWrite = false
    const runtimeFactory = (): AcpProfileRuntime => ({
      get acpSessionId() {
        return closed ? undefined : 'agent-mode-refresh'
      },
      get cancelledSessionRefreshPending() {
        return refreshPending
      },
      get cancelledSessionRefreshBindingId() {
        return 'agent-mode-refresh'
      },
      get isBusy() {
        return false
      },
      get currentModeId() {
        return mode
      },
      get modes() {
        return {
          currentModeId: mode,
          availableModes,
        }
      },
      get configOptions() {
        return [
          {
            id: 'model',
            name: 'Model',
            type: 'select',
            category: 'model',
            currentValue: 'model-a',
            options: [{ value: 'model-a', name: 'Model A' }],
          },
          ...(modeKind === 'config'
            ? [
                {
                  id: 'mode',
                  name: 'Mode',
                  type: 'select' as const,
                  category: 'mode',
                  currentValue: mode,
                  options: availableModes.map(({ id, name }) => ({ value: id, name })),
                },
              ]
            : []),
        ] satisfies readonly acp.SessionConfigOption[]
      },
      start: async () => {
        calls.push('new')
        closed = false
      },
      restore: async () => {
        if (!closed && !refreshPending) return 'reused'
        calls.push('load')
        mode = 'default' // The Agent's session/load snapshot reset reproduces CodeBuddy behavior.
        closed = false
        refreshPending = false
        return 'loaded'
      },
      setMode: async (id) => {
        calls.push(`legacy:${id}`)
        if (failNextModeWrite) {
          failNextModeWrite = false
          throw new Error('transient mode restore failure')
        }
        mode = id
      },
      setConfigOption: async (id, value) => {
        if (id !== 'mode') throw new Error(`unexpected config option: ${id}`)
        calls.push(`config:${String(value)}`)
        if (failNextModeWrite) {
          failNextModeWrite = false
          throw new Error('transient mode restore failure')
        }
        mode = String(value)
      },
      prompt: async (_content, onUpdate, signal) => {
        promptCount++
        calls.push(`prompt:${promptCount}:${mode}`)
        if (promptCount === 2) {
          if (scenario === 'vendor-update') {
            availableModes = [
              { id: 'default', name: 'Default' },
              { id: 'review', name: 'Review' },
            ]
            mode = 'review' // A newer vendor update must supersede the remembered user choice.
          }
          if (scenario === 'user-stop') {
            stoppedPromptStarted.resolve()
            if (!signal?.aborted)
              await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }))
          }
          refreshPending = true
          return { stopReason: 'cancelled' }
        }
        onUpdate({
          sessionId: 'agent-mode-refresh',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
        })
        return { stopReason: 'end_turn' }
      },
      retireCancelledSession: async () => {
        calls.push('retire')
        closed = true
      },
      close: async () => undefined,
    })
    const adapter = new AcpProfileAdapter(
      'mode-refresh',
      () => ({ ...profile(), runtime: 'codebuddy' }),
      seam(),
      () => live,
      ledgerFor(sidecar),
      undefined,
      runtimeFactory,
      sidecar,
    )
    const requestFor = (message: ReturnType<typeof user>, signal?: AbortSignal) =>
      markAgentLoopRequest({
        ...request(sessionId, message),
        provider: 'acp-mode-refresh',
        ...(signal === undefined ? {} : { signal }),
      })
    try {
      await drain(adapter.stream(requestFor(messages[0]!)))
      await adapter.setAgentSessionOption(
        sessionId,
        modeKind === 'legacy' ? { kind: 'mode', id: 'plan' } : { kind: 'config', id: 'mode', value: 'plan' },
      )
      events = [
        ...events,
        { type: 'step/start', seq: 3, data: { turn: 2, step: 0 } },
        { type: 'user/message', seq: 4, data: messages[1]! },
      ]
      if (scenario === 'user-stop') {
        const stopped = drain(adapter.stream(requestFor(messages[1]!, stopController!.signal)))
        await stoppedPromptStarted.promise
        stopController!.abort()
        await stopped
      } else {
        await drain(adapter.stream(requestFor(messages[1]!)))
      }
      const nextTurn = [
        ...events,
        { type: 'step/start', seq: 5, data: { turn: 3, step: 0 } },
        { type: 'user/message', seq: 6, data: messages[2]! },
      ]
      availableModes =
        scenario === 'restore-retry' || scenario === 'new-choice' || scenario === 'user-stop'
          ? [
              { id: 'default', name: 'Default' },
              { id: 'plan', name: 'Plan' },
              { id: 'review', name: 'Review' },
            ]
          : [
              { id: 'default', name: 'Default' },
              { id: 'review', name: 'Review' },
            ]
      events = nextTurn
      if (scenario === 'vendor-update') {
        await drain(adapter.stream(requestFor(messages[2]!)))
        expect(promptCount).toBe(3)
        expect(calls).toEqual([
          'new',
          'prompt:1:default',
          ...(modeKind === 'legacy' ? ['legacy:plan'] : ['config:plan']),
          'prompt:2:plan',
          'retire',
          'load',
          'prompt:3:default',
        ])
      } else if (scenario === 'unsupported') {
        await expect(drain(adapter.stream(requestFor(messages[2]!)))).rejects.toMatchObject({
          code: 'ACP_CONFIG_UNSUPPORTED',
        })
        expect(promptCount).toBe(2)
        await adapter.setAgentSessionOption(
          sessionId,
          modeKind === 'legacy' ? { kind: 'mode', id: 'review' } : { kind: 'config', id: 'mode', value: 'review' },
        )
        await drain(adapter.stream(requestFor(messages[2]!)))
        expect(promptCount).toBe(3)
        expect(calls).toEqual([
          'new',
          'prompt:1:default',
          ...(modeKind === 'legacy' ? ['legacy:plan'] : ['config:plan']),
          'prompt:2:plan',
          'retire',
          'load',
          ...(modeKind === 'legacy' ? ['legacy:review'] : ['config:review']),
          'prompt:3:review',
        ])
      } else if (scenario === 'restore-retry' || scenario === 'new-choice') {
        failNextModeWrite = true
        await expect(drain(adapter.stream(requestFor(messages[2]!)))).rejects.toMatchObject({
          code: 'ACP_CONFIG_SYNC_FAILED',
        })
        expect(promptCount).toBe(2)
        if (scenario === 'new-choice') {
          await adapter.setAgentSessionOption(
            sessionId,
            modeKind === 'legacy' ? { kind: 'mode', id: 'review' } : { kind: 'config', id: 'mode', value: 'review' },
          )
        }
        await drain(adapter.stream(requestFor(messages[2]!)))
        expect(promptCount).toBe(3)
        expect(calls).toEqual([
          'new',
          'prompt:1:default',
          ...(modeKind === 'legacy' ? ['legacy:plan'] : ['config:plan']),
          'prompt:2:plan',
          'retire',
          'load',
          ...(modeKind === 'legacy'
            ? scenario === 'new-choice'
              ? ['legacy:plan']
              : ['legacy:plan', 'legacy:plan']
            : scenario === 'new-choice'
              ? ['config:plan']
              : ['config:plan', 'config:plan']),
          ...(scenario === 'new-choice'
            ? [modeKind === 'legacy' ? 'legacy:review' : 'config:review', 'prompt:3:review']
            : ['prompt:3:plan']),
        ])
      } else {
        await drain(adapter.stream(requestFor(messages[2]!)))
        expect(promptCount).toBe(3)
        expect(calls).toEqual([
          'new',
          'prompt:1:default',
          ...(modeKind === 'legacy' ? ['legacy:plan'] : ['config:plan']),
          'prompt:2:plan',
          'retire',
          'load',
          ...(modeKind === 'legacy' ? ['legacy:plan'] : ['config:plan']),
          'prompt:3:plan',
        ])
      }
    } finally {
      await adapter.close()
    }
  })

  it('keeps CodeBuddy controls after retiring a cancelled runtime and restores the same binding only on write', async () => {
    const { sidecar } = activitySidecar('dsh-acp-codebuddy-controls-refresh-')
    const sessionId = 'codebuddy-controls-refresh'
    const firstMessage = user('continue the existing CodeBuddy session')
    const nextMessage = user('continue after changing the mode')
    const finalMessage = user('continue after the second mode change')
    let events = [
      { type: 'step/start', seq: 1, data: { turn: 1, step: 0 } },
      { type: 'user/message', seq: 2, data: firstMessage },
    ]
    const live = withSessionFacts({
      header: { cwd: os.tmpdir() },
      inheritedEventCount: 0,
      snapshotEvents: () => events,
      id: sessionId,
    })
    const calls: string[] = []
    let closed = false
    let refreshPending = false
    let promptCount = 0
    let mode = 'plan'
    let bindingId = 'agent-codebuddy-controls'
    const restoreEntered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const finishRestore = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    let restoreCount = 0
    const runtimeFactory = (): AcpProfileRuntime => ({
      get acpSessionId() {
        return closed ? undefined : 'agent-codebuddy-controls'
      },
      get cancelledSessionRefreshPending() {
        return refreshPending
      },
      get cancelledSessionRefreshBindingId() {
        return bindingId
      },
      get isBusy() {
        return false
      },
      get modes() {
        return {
          currentModeId: mode,
          availableModes: [
            { id: 'plan', name: 'Plan' },
            { id: 'review', name: 'Review' },
          ],
        }
      },
      get currentModeId() {
        return mode
      },
      get configOptions() {
        return [
          {
            id: 'model',
            name: 'Model',
            type: 'select',
            category: 'model',
            currentValue: 'model-a',
            options: [{ value: 'model-a', name: 'Model A' }],
          },
          {
            id: 'mode',
            name: 'Mode',
            type: 'select',
            category: 'mode',
            currentValue: mode,
            options: [
              { value: 'plan', name: 'Plan' },
              { value: 'review', name: 'Review' },
            ],
          },
        ] satisfies readonly acp.SessionConfigOption[]
      },
      start: async () => {
        calls.push('new')
        closed = false
      },
      restore: async (binding) => {
        if (!closed && !refreshPending) return 'reused'
        const index = restoreCount++
        calls.push(`restore:${binding.agentSessionId}`)
        restoreEntered[index]?.resolve()
        await finishRestore[index]?.promise
        closed = false
        refreshPending = false
        return 'loaded'
      },
      setMode: async (value) => {
        if (closed) throw new Error('cannot write to the retired CodeBuddy process')
        calls.push(`mode:${value}`)
        mode = value
      },
      setConfigOption: async (id, value) => {
        if (closed) throw new Error('cannot write to the retired CodeBuddy process')
        if (id !== 'mode') throw new Error(`unexpected option ${id}`)
        calls.push(`mode:${String(value)}`)
        mode = String(value)
      },
      prompt: async (_content, onUpdate) => {
        promptCount += 1
        calls.push(`prompt:${promptCount}`)
        if (promptCount <= 2) {
          refreshPending = true
          return { stopReason: 'cancelled' }
        }
        onUpdate({
          sessionId: 'agent-codebuddy-controls',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'continued' } },
        })
        return { stopReason: 'end_turn' }
      },
      retireCancelledSession: async () => {
        calls.push('retire')
        closed = true
      },
      close: async () => undefined,
    })
    const adapter = new AcpProfileAdapter(
      'codebuddy-controls',
      () => ({ ...profile(), runtime: 'codebuddy' }),
      seam(),
      () => live,
      ledgerFor(sidecar),
      undefined,
      runtimeFactory,
      sidecar,
    )
    const requestFor = (message: ReturnType<typeof user>) =>
      markAgentLoopRequest({ ...request(sessionId, message), provider: 'acp-codebuddy-controls' })
    try {
      await drain(adapter.stream(requestFor(firstMessage)))
      expect(calls).toEqual(['new', 'prompt:1', 'retire'])

      const snapshot = await adapter.agentSessionSnapshot(sessionId)
      expect(snapshot).toMatchObject({
        currentModeId: 'plan',
        modes: [{ id: 'plan' }, { id: 'review' }],
        freshness: 'live',
        editable: true,
      })
      expect(calls).toEqual(['new', 'prompt:1', 'retire']) // A read neither reconnects nor sends input.

      bindingId = 'wrong-session'
      await expect(adapter.setAgentSessionOption(sessionId, { kind: 'mode', id: 'review' })).rejects.toMatchObject({
        code: 'ACP_BINDING_UNAVAILABLE',
      })
      expect(calls).toEqual(['new', 'prompt:1', 'retire'])
      bindingId = 'agent-codebuddy-controls'

      await sidecar.writeRecoveryState({
        dshSessionId: sessionId,
        kind: 'outcome-unknown',
        detail: 'test recovery gate',
        updatedAt: Date.now(),
      })
      await expect(adapter.setAgentSessionOption(sessionId, { kind: 'mode', id: 'review' })).rejects.toMatchObject({
        code: 'ACP_RECOVERY_REQUIRED',
      })
      expect(calls).toEqual(['new', 'prompt:1', 'retire'])
      await sidecar.writeRecoveryState({ dshSessionId: sessionId, kind: 'healthy', updatedAt: Date.now() + 1 })

      const changeMode = adapter.setTeamMemberMode(sessionId, 'review')
      await restoreEntered[0]!.promise
      const concurrentModeChange = adapter.setTeamMemberMode(sessionId, 'plan')
      finishRestore[0]!.resolve()
      await Promise.all([changeMode, concurrentModeChange])
      expect(calls).toEqual([
        'new',
        'prompt:1',
        'retire',
        'restore:agent-codebuddy-controls',
        'mode:review',
        'mode:plan',
      ])
      expect(promptCount).toBe(1)

      events = [
        ...events,
        { type: 'step/start', seq: 3, data: { turn: 2, step: 0 } },
        { type: 'user/message', seq: 4, data: nextMessage },
      ]
      await drain(adapter.stream(requestFor(nextMessage)))
      expect(promptCount).toBe(2)
      expect(calls.at(-1)).toBe('retire')

      const secondModeChange = adapter.setTeamMemberMode(sessionId, 'review')
      await restoreEntered[1]!.promise
      events = [
        ...events,
        { type: 'step/start', seq: 5, data: { turn: 3, step: 0 } },
        { type: 'user/message', seq: 6, data: finalMessage },
      ]
      const finalPrompt = drain(adapter.stream(requestFor(finalMessage)))
      expect(promptCount).toBe(2)
      finishRestore[1]!.resolve()
      await secondModeChange
      await finalPrompt
      expect(calls).toEqual([
        'new',
        'prompt:1',
        'retire',
        'restore:agent-codebuddy-controls',
        'mode:review',
        'mode:plan',
        'prompt:2',
        'retire',
        'restore:agent-codebuddy-controls',
        'mode:review',
        'prompt:3',
      ])
      expect(promptCount).toBe(3)
    } finally {
      finishRestore[0]!.resolve()
      finishRestore[1]!.resolve()
      await adapter.close()
    }
  })

  it.each(['peer', 'user'] as const)(
    'keeps a first-turn refusal in its own journal only for a delivered refusal (%s cancellation)',
    async (source) => {
      const { sidecar } = activitySidecar('dsh-acp-remote-decline-')
      const sessionId = 'first-review'
      const message = user('Only inspect the document')
      const owner = {}
      const viewer = Object.assign(session(message), { identity: owner })
      const signal = new AbortController()
      const decline = {
        requestId: 'request-1',
        toolCallId: 'edit-1',
        operation: 'edit' as const,
        detail: { paths: ['docs/README.md'] },
        reason: 'The document is read-only.',
        alternative: 'Read the document without changing it.',
      }
      const runtime: AcpProfileRuntime = {
        acpSessionId: 'remote-review-thread',
        start: async () => undefined,
        prompt: async (_content, _update, _signal, _report, _conclusion, _result, options) => {
          if (source === 'user') signal.abort()
          else options?.onReviewReply?.({ ...decline, judgment: 'not_high', scope: 'conflicts', reply: 'reject_once' })
          return { stopReason: 'cancelled' }
        },
        close: async () => {},
      }
      const adapter = new AcpProfileAdapter(
        'test',
        profile,
        { ok: true, seam: { localExecution: true } as SubprocessSeam },
        (id) => (id === sessionId ? viewer : undefined),
        ledgerFor(sidecar),
        undefined,
        () => runtime,
        sidecar,
      )
      adapter.configureApprovalReview(true, '')
      await drain(adapter.stream(markAgentLoopRequest({ ...request(sessionId, message), signal: signal.signal })))
      await adapter.disposeSession({ id: sessionId, identity: owner })
      const rows = await sidecar.activitySnapshot(sessionId as never)
      if (source === 'user') expect(rows).toHaveLength(0)
      else {
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({
          kind: 'review-decision',
          dshSessionId: sessionId,
          presentation: 'reject_once',
          rawDetail: JSON.stringify({
            judgment: 'not_high',
            scope: 'conflicts',
            operation: decline.operation,
            detail: decline.detail,
            reason: decline.reason,
            alternative: decline.alternative,
          }),
        })
        expect(await sidecar.activitySnapshot('different' as never)).toHaveLength(0)
      }
      await adapter.close()
    },
  )

  it.each(['end_turn', 'refusal', 'max_tokens', 'max_turn_requests', 'cancelled'] as const)(
    'keeps a tool without a reported terminal state unfinished after %s',
    async (stopReason) => {
      const { sidecar } = activitySidecar('dsh-acp-unfinished-tool-')
      const message = user('run a tool and report back')
      const sessionId = `unfinished-${stopReason}`
      const sessions = new Map<string, SessionLike>([[sessionId, session(message)]])
      let promptCount = 0
      let runtimeCount = 0
      const runtimeFactory = (): AcpProfileRuntime => {
        runtimeCount++
        return {
          acpSessionId: `agent-${sessionId}`,
          start: async () => undefined,
          prompt: async (_content, onUpdate) => {
            promptCount++
            onUpdate({
              sessionId: `agent-${sessionId}`,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'reported-only-start',
                title: 'Inspect fixture',
                kind: 'read',
                status: 'in_progress',
              },
            } as never)
            onUpdate({
              sessionId: `agent-${sessionId}`,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'response text' } },
            } as never)
            return { stopReason } as never
          },
          close: async () => undefined,
        }
      }
      const adapter = new AcpProfileAdapter(
        'unfinished-tool',
        profile,
        seam(),
        (id) => sessions.get(id),
        ledgerFor(sidecar),
        undefined,
        runtimeFactory,
        sidecar,
      )
      for await (const _chunk of adapter.stream(request(sessionId, message))) {
        /* drain the response and persist its activity state */
      }
      const activity = (await sidecar.activitySnapshot(sessionId as never)).find((row) =>
        row.activityId.endsWith(':tool:reported-only-start'),
      )
      expect(activity).toMatchObject({ status: 'unfinished', presentation: 'Inspect fixture' })
      expect(await sidecar.readRecoveryState(sessionId as never)).toMatchObject({ kind: 'healthy' })
      expect(promptCount).toBe(1)
      expect(runtimeCount).toBe(1)
      await adapter.close()
    },
  )

  it.each(['cancelled', 'transport-error'] as const)(
    'does not infer an executing tool stopped from user Stop followed by %s',
    async (outcome) => {
      const { sidecar } = activitySidecar('dsh-acp-stop-unconfirmed-tool-')
      const sessionId = `stop-unconfirmed-${outcome}`
      const message = user('run the owned command')
      const controller = new AbortController()
      const started = Promise.withResolvers<void>()
      const runtimeFactory = (): AcpProfileRuntime => ({
        acpSessionId: `agent-${sessionId}`,
        start: async () => undefined,
        close: async () => undefined,
        prompt: async (_content, onUpdate, signal) => {
          for (const [toolCallId, status] of [
            ['still-running', 'in_progress'],
            ['already-finished', 'completed'],
          ] as const)
            onUpdate({
              sessionId: `agent-${sessionId}`,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId,
                kind: 'execute',
                title: toolCallId,
                status,
                rawInput: { command: 'owned fixture command' },
              },
            } as never)
          started.resolve()
          if (!signal?.aborted)
            await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }))
          if (outcome === 'transport-error') throw new Error('fixture transport closed without a tool terminal')
          return { stopReason: 'cancelled' } as never
        },
      })
      const adapter = new AcpProfileAdapter(
        'stop-unconfirmed',
        profile,
        seam(),
        () => session(message),
        ledgerFor(sidecar),
        undefined,
        runtimeFactory,
        sidecar,
      )
      try {
        const pending = drain(adapter.stream({ ...request(sessionId, message), signal: controller.signal }))
        const settled = pending.then(
          () => undefined,
          (error: unknown) => error,
        )
        await started.promise
        controller.abort(new DOMException('Stopped', 'AbortError'))
        await settled
        const activities = await sidecar.activitySnapshot(sessionId as never)
        expect(activities.find((row) => row.activityId.endsWith(':tool:still-running'))).toMatchObject({
          status: 'unfinished',
          presentation: 'still-running',
        })
        expect(activities.find((row) => row.activityId.endsWith(':tool:already-finished'))).toMatchObject({
          status: 'completed',
        })
      } finally {
        await adapter.close()
      }
    },
  )

  it('allows a later request after an unfinished tool and preserves a reported terminal status', async () => {
    const { sidecar } = activitySidecar('dsh-acp-unfinished-next-request-')
    const sessionId = 'unfinished-next-request'
    const firstMessage = user('start the first tool')
    const sessions = new Map<string, SessionLike>([[sessionId, session(firstMessage)]])
    let promptCount = 0
    let runtimeCount = 0
    let sendLateUpdate: ((notification: never) => void) | undefined
    const runtimeFactory = (): AcpProfileRuntime => {
      runtimeCount++
      return {
        acpSessionId: 'agent-unfinished-next-request',
        start: async () => undefined,
        prompt: async (_content, onUpdate) => {
          promptCount++
          if (promptCount === 1) sendLateUpdate = onUpdate as (notification: never) => void
          onUpdate({
            sessionId: 'agent-unfinished-next-request',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: promptCount === 1 ? 'no-terminal' : 'has-terminal',
              title: promptCount === 1 ? 'No terminal update' : 'Completed tool',
              kind: 'read',
              status: 'in_progress',
            },
          } as never)
          if (promptCount === 2)
            onUpdate({
              sessionId: 'agent-unfinished-next-request',
              update: { sessionUpdate: 'tool_call_update', toolCallId: 'has-terminal', status: 'completed' },
            } as never)
          onUpdate({
            sessionId: 'agent-unfinished-next-request',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `answer-${promptCount}` } },
          } as never)
          return { stopReason: 'end_turn' } as never
        },
        restore: async () => 'reused' as const,
        close: async () => undefined,
      }
    }
    const adapter = new AcpProfileAdapter(
      'unfinished-next-request',
      profile,
      seam(),
      (id) => sessions.get(id),
      ledgerFor(sidecar),
      undefined,
      runtimeFactory,
      sidecar,
    )
    for await (const _chunk of adapter.stream(request(sessionId, firstMessage))) {
      /* drain first response */
    }
    const firstActivity = (await sidecar.activitySnapshot(sessionId as never)).find((row) =>
      row.activityId.endsWith(':tool:no-terminal'),
    )
    expect(firstActivity).toMatchObject({ status: 'unfinished' })

    const nextMessage = user('continue with the next request')
    sessions.set(sessionId, session(nextMessage))
    const chunks: unknown[] = []
    for await (const chunk of adapter.stream(request(sessionId, nextMessage))) chunks.push(chunk)
    const activities = await sidecar.activitySnapshot(sessionId as never)
    expect(activities.find((row) => row.activityId.endsWith(':tool:no-terminal'))).toMatchObject({
      status: 'unfinished',
    })
    expect(activities.find((row) => row.activityId.endsWith(':tool:has-terminal'))).toMatchObject({
      status: 'completed',
    })
    expect(chunks).toContainEqual({ type: 'text-delta', index: 0, text: 'answer-2' })

    sendLateUpdate?.({
      sessionId: 'agent-unfinished-next-request',
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'no-terminal', status: 'completed' },
    } as never)
    let lateActivity = (await sidecar.activitySnapshot(sessionId as never)).find((row) =>
      row.activityId.endsWith(':tool:no-terminal'),
    )
    for (let attempt = 0; lateActivity?.status !== 'completed' && attempt < 20; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 5))
      lateActivity = (await sidecar.activitySnapshot(sessionId as never)).find((row) =>
        row.activityId.endsWith(':tool:no-terminal'),
      )
    }
    expect(lateActivity).toMatchObject({ status: 'completed' })
    expect(promptCount).toBe(2)
    expect(runtimeCount).toBe(1)
    await adapter.close()
  })

  it('keeps a confirmed prompt settled and the runtime usable when response projection fails', async () => {
    const { sidecar } = activitySidecar('dsh-acp-response-projection-failure-')
    const sessionId = 'response-projection-failure'
    const beginDispatch = vi.spyOn(sidecar, 'beginDispatch')
    const firstMessage = user('return an image and finish')
    let promptCount = 0
    let runtimeCount = 0
    let promptFinished = false
    let failProjectionOnce = true
    const sessionView = Object.assign(session(firstMessage), {
      publishPlan: () => {
        if (promptFinished && failProjectionOnce) {
          failProjectionOnce = false
          throw new Error('injected response presentation failure')
        }
      },
    }) as SessionLike
    const sessions = new Map<string, SessionLike>([[sessionId, sessionView]])
    const runtimeFactory = (): AcpProfileRuntime => {
      runtimeCount++
      return {
        acpSessionId: 'agent-response-projection-failure',
        start: async () => undefined,
        prompt: async (_content, onUpdate) => {
          promptCount++
          if (promptCount === 1) {
            onUpdate({
              sessionId: 'agent-response-projection-failure',
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'still-running',
                title: 'Inspect fixture',
                kind: 'read',
                status: 'in_progress',
              },
            } as never)
            onUpdate({
              sessionId: 'agent-response-projection-failure',
              update: {
                sessionUpdate: 'plan',
                entries: [{ content: 'Inspect fixture', status: 'in_progress' }],
              },
            } as never)
            onUpdate({
              sessionId: 'agent-response-projection-failure',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'confirmed answer' },
              },
            } as never)
          } else {
            onUpdate({
              sessionId: 'agent-response-projection-failure',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'next request succeeded' },
              },
            } as never)
          }
          promptFinished = promptCount === 1
          return { stopReason: 'end_turn' } as never
        },
        restore: async () => 'reused' as const,
        close: async () => undefined,
      }
    }
    const adapter = new AcpProfileAdapter(
      'response-projection-failure',
      profile,
      seam(),
      (id) => sessions.get(id),
      ledgerFor(sidecar),
      undefined,
      runtimeFactory,
      sidecar,
    )
    await expect(async () => {
      for await (const _chunk of adapter.stream(request(sessionId, firstMessage))) {
        /* drain the confirmed response */
      }
    }).rejects.toMatchObject({ code: 'ACP_RESPONSE_PROJECTION_FAILED' })
    const dispatchKey = beginDispatch.mock.calls[0]?.[0].key
    expect(dispatchKey).toBeDefined()
    expect(await sidecar.readDispatch(sessionId as never, dispatchKey!)).toMatchObject({ state: 'settled' })
    expect(await sidecar.readRecoveryState(sessionId as never)).toMatchObject({ kind: 'healthy' })
    expect(
      (await sidecar.activitySnapshot(sessionId as never)).find((row) =>
        row.activityId.endsWith(':tool:still-running'),
      ),
    ).toMatchObject({ status: 'unfinished' })

    const nextMessage = user('continue after the projection problem')
    sessions.set(sessionId, session(nextMessage))
    const chunks: unknown[] = []
    for await (const chunk of adapter.stream(request(sessionId, nextMessage))) chunks.push(chunk)
    expect(chunks).toContainEqual({ type: 'text-delta', index: 0, text: 'next request succeeded' })
    expect(promptCount).toBe(2)
    expect(runtimeCount).toBe(1)
    await adapter.close()
  })

  it('retains local settlement when Stop races with a failed response projection', async () => {
    const { sidecar } = activitySidecar('dsh-acp-projection-stop-settlement-')
    const sessionId = 'projection-stop-settlement'
    const firstMessage = user('return a plan and finish')
    const secondMessage = user('continue after the saved result')
    const controller = new AbortController()
    const sessionWithFailedProjection = Object.assign(session(firstMessage), {
      publishPlan: () => {
        controller.abort(new DOMException('Stopped', 'AbortError'))
        throw new Error('injected response presentation failure')
      },
    }) as SessionLike
    const sessions = new Map<string, SessionLike>([[sessionId, sessionWithFailedProjection]])
    let promptCount = 0
    let settlementWrites = 0
    let storageAvailable = false
    let instance!: AcpProfileAdapter
    let resolveStorageError!: () => void
    const storageError = new Promise<void>((resolve) => (resolveStorageError = resolve))
    const durableLedger = ledgerFor(sidecar)
    const ledger = {
      ...durableLedger,
      settle: async (id: string, key: string) => {
        settlementWrites++
        if (!storageAvailable) throw new Error('injected local ledger failure')
        return durableLedger.settle(id, key)
      },
    }
    const runtimeFactory = (): AcpProfileRuntime => ({
      acpSessionId: 'agent-projection-stop-settlement',
      start: async () => undefined,
      prompt: async (_content, onUpdate) => {
        promptCount++
        onUpdate({
          sessionId: 'agent-projection-stop-settlement',
          update: {
            sessionUpdate: 'plan',
            entries: [{ content: 'Complete the request', status: 'in_progress' }],
          },
        } as never)
        if (promptCount === 2)
          onUpdate({
            sessionId: 'agent-projection-stop-settlement',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'next request succeeded' },
            },
          } as never)
        return { stopReason: 'end_turn' } as never
      },
      restore: async () => 'reused' as const,
      close: async () => undefined,
    })
    instance = new AcpProfileAdapter(
      'projection-stop-settlement',
      profile,
      seam(),
      (id) => sessions.get(id),
      ledger,
      undefined,
      runtimeFactory,
      sidecar,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      (id) => {
        if (instance.localSettlementStatus(id) === 'storage-error') resolveStorageError()
      },
    )

    await expect(async () => {
      for await (const _chunk of instance.stream({ ...request(sessionId, firstMessage), signal: controller.signal })) {
        /* drain the stopped response */
      }
    }).rejects.toMatchObject({ name: 'AbortError' })
    await storageError
    expect(settlementWrites).toBeGreaterThanOrEqual(3)
    expect(instance.localSettlementStatus(sessionId)).toBe('storage-error')
    expect(promptCount).toBe(1)

    storageAvailable = true
    sessions.set(sessionId, session(secondMessage))
    const nextChunks: unknown[] = []
    for await (const chunk of instance.stream(request(sessionId, secondMessage))) nextChunks.push(chunk)
    expect(promptCount).toBe(2)
    expect(nextChunks).toContainEqual({ type: 'text-delta', index: 0, text: 'next request succeeded' })
    expect(instance.localSettlementStatus(sessionId)).toBeUndefined()
    await instance.close()
  })

  it('ignores ACP available commands instead of registering stock slash commands', async () => {
    const { sidecar } = activitySidecar('dsh-acp-command-wiring-')
    const message = user('discover commands')
    const sessions = new Map<string, SessionLike>([['command-session', session(message)]])
    const register = vi.fn(() => vi.fn())
    const followup = vi.fn()
    const stockAgent = {
      ctx: { commands: { register } },
      followup,
    }
    const runtimeFactory = (options: { onSessionUpdate?: (notification: unknown) => void }): AcpProfileRuntime => ({
      acpSessionId: 'agent-command-session',
      start: async () => undefined,
      prompt: async (_content, onUpdate) => {
        const notification = {
          sessionId: 'agent-command-session',
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [{ name: 'review', description: 'Review changes', input: { hint: 'path or scope' } }],
          },
        }
        options.onSessionUpdate?.(notification)
        onUpdate({
          sessionId: 'agent-command-session',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ready' } },
        } as never)
        return { stopReason: 'end_turn' } as never
      },
      close: async () => undefined,
    })
    const adapter = new AcpProfileAdapter(
      'activity',
      profile,
      seam(),
      (id) => sessions.get(id),
      ledgerFor(sidecar),
      undefined,
      runtimeFactory as never,
      sidecar,
      undefined,
      () => ({ userQuestions: {} as never, getAgent: () => stockAgent }),
    )
    for await (const _chunk of adapter.stream(request('command-session', message))) {
      /* drain */
    }
    expect(register).not.toHaveBeenCalled()
    expect(followup).not.toHaveBeenCalled()
    await adapter.close()
  })

  it('stores ACP assistant images as native DSH blocks without reordering content', async () => {
    const { sidecar } = activitySidecar('dsh-acp-native-image-')
    const message = user('show the image')
    const sessions = new Map<string, SessionLike>([['native-image-session', session(message)]])
    const imageRef = {
      attachmentId: 'sha256:test-image',
      mediaType: 'image/png',
      bytes: 1,
      width: 1,
      height: 1,
    } as never
    const saveImages = vi.fn(async (_inputs: readonly { mediaType: string; data: Uint8Array }[]) => [imageRef])
    const attachments = {
      imageLimits: {
        maxImageBytes: 1_000,
        maxImagesPerMessage: 10,
        maxMessageImageBytes: 10_000,
        maxImagePixels: 1_000,
        maxImageDimension: 100,
        mediaTypes: ['image/png'],
      },
      readImage: async () => {
        throw new Error('not used')
      },
      saveImages,
    }
    const runtimeFactory = (): AcpProfileRuntime => ({
      acpSessionId: 'agent-native-image',
      start: async () => undefined,
      prompt: async (_content, onUpdate) => {
        onUpdate({
          sessionId: 'agent-native-image',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'before' } },
        } as never)
        onUpdate({
          sessionId: 'agent-native-image',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'image', mimeType: 'image/png', data: 'AQ==' },
          },
        } as never)
        onUpdate({
          sessionId: 'agent-native-image',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'image-check',
            title: 'Inspect image',
            kind: 'read',
            status: 'in_progress',
          },
        } as never)
        onUpdate({
          sessionId: 'agent-native-image',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'after' } },
        } as never)
        onUpdate({
          sessionId: 'agent-native-image',
          update: { sessionUpdate: 'tool_call_update', toolCallId: 'image-check', status: 'completed' },
        } as never)
        return { stopReason: 'end_turn' } as never
      },
      close: async () => undefined,
    })
    const adapter = new AcpProfileAdapter(
      'native-image',
      profile,
      seam(),
      (id) => sessions.get(id),
      ledgerFor(sidecar),
      undefined,
      runtimeFactory,
      sidecar,
      attachments as never,
    )
    const chunks: unknown[] = []
    for await (const chunk of adapter.stream(request('native-image-session', message))) chunks.push(chunk)
    expect(chunks).toEqual(
      expect.arrayContaining([
        { type: 'text-delta', index: 0, text: 'before' },
        { type: 'block-start', index: 1, blockType: 'image' },
        { type: 'block-end', index: 1, block: { type: 'image', attachment: imageRef } },
        { type: 'text-delta', index: 2, text: 'after' },
      ]),
    )
    expect(chunks.map((chunk) => (chunk as { type?: string }).type).slice(0, 4)).toEqual([
      'text-delta',
      'block-start',
      'block-end',
      'text-delta',
    ])
    const saved = saveImages.mock.calls[0]?.[0]?.[0] as { mediaType?: string; data?: Uint8Array } | undefined
    const activities = await sidecar.activitySnapshot('native-image-session' as never, 20)
    expect(activities.find((row) => row.activityId.endsWith(':tool:image-check'))?.contentIndex).toBe(2)
    expect(saved?.mediaType).toBe('image/png')
    expect(Array.from(saved?.data ?? [])).toEqual([1])
    const finish = chunks.find((chunk) => (chunk as { type?: string }).type === 'finish') as
      { reason?: { kind?: string } } | undefined
    expect(finish?.reason?.kind).toBe('stop')
  })

  it('uses bounded visible fallbacks when non-text ACP output cannot be rendered', async () => {
    const { sidecar } = activitySidecar('dsh-acp-nontext-fallback-')
    const message = user('return resources')
    const sessions = new Map<string, SessionLike>([['nontext-session', session(message)]])
    const saveImages = vi.fn(async (_inputs: readonly { mediaType: string; data: Uint8Array }[]) => {
      throw new Error('image store unavailable')
    })
    const attachments = {
      imageLimits: {
        maxImageBytes: 1_000,
        maxImagesPerMessage: 10,
        maxMessageImageBytes: 10_000,
        maxImagePixels: 1_000,
        maxImageDimension: 100,
        mediaTypes: ['image/png'],
      },
      readImage: async () => {
        throw new Error('not used')
      },
      saveImages,
    }
    const runtimeFactory = (): AcpProfileRuntime => ({
      acpSessionId: 'agent-nontext',
      start: async () => undefined,
      prompt: async (_content, onUpdate) => {
        onUpdate({
          sessionId: 'agent-nontext',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'image', mimeType: 'image/png', data: 'AQ==', uri: 'memory://image' },
          },
        } as never)
        onUpdate({
          sessionId: 'agent-nontext',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'audio', mimeType: 'audio/wav', data: 'SECRET_AUDIO_BYTES' },
          },
        } as never)
        onUpdate({
          sessionId: 'agent-nontext',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'resource_link',
              name: 'report',
              mimeType: 'application/pdf',
              uri: 'https://example.test/report?token=super-secret-value',
            },
          },
        } as never)
        onUpdate({
          sessionId: 'agent-nontext',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'resource',
              resource: {
                uri: 'memory://notes',
                mimeType: 'text/markdown',
                text: 'Visible embedded body\nsecond line',
              },
            },
          },
        } as never)
        onUpdate({
          sessionId: 'agent-nontext',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'resource',
              resource: { uri: 'memory://blob', mimeType: 'application/octet-stream', blob: 'SECRET_RESOURCE_BLOB' },
            },
          },
        } as never)
        return { stopReason: 'end_turn' } as never
      },
      close: async () => undefined,
    })
    const adapter = new AcpProfileAdapter(
      'nontext',
      profile,
      seam(),
      (id) => sessions.get(id),
      ledgerFor(sidecar),
      undefined,
      runtimeFactory,
      sidecar,
      attachments as never,
    )
    const chunks: unknown[] = []
    for await (const chunk of adapter.stream(request('nontext-session', message))) chunks.push(chunk)
    const visible = chunks
      .filter(
        (chunk): chunk is { type: 'text-delta'; text: string } => (chunk as { type?: string }).type === 'text-delta',
      )
      .map((chunk) => chunk.text)
      .join('')
    expect(visible).toContain('ACP image (image/png; memory://image)')
    expect(visible).toContain('ACP audio (audio/wav)')
    expect(visible).toContain('ACP resource: report (application/pdf)')
    expect(visible).toContain('ACP embedded text resource (text/markdown)')
    expect(visible).toContain('Visible embedded body\nsecond line')
    expect(visible).toContain('ACP embedded binary resource (application/octet-stream)')
    expect(visible).not.toContain('AQ==')
    expect(visible).not.toContain('SECRET_AUDIO_BYTES')
    expect(visible).not.toContain('super-secret-value')
    expect(visible).not.toContain('SECRET_RESOURCE_BLOB')
    const finish = chunks.find((chunk) => (chunk as { type?: string }).type === 'finish') as
      { reason?: { kind?: string; failure?: { code?: string } } } | undefined
    expect(finish?.reason).toEqual({ kind: 'stop' })
  })

  it('projects visible fallbacks for a non-text Claude native child without leaking them into the root answer', async () => {
    const { sidecar } = activitySidecar('dsh-acp-claude-child-')
    const message = user('delegate this work')
    const sessions = new Map<string, SessionLike>([['claude-root', session(message)]])
    const projected: unknown[] = []
    const runtimeFactory = (): AcpProfileRuntime => ({
      acpSessionId: 'claude-agent-root',
      agentInfo: { name: 'claude-agent-acp', version: '1' },
      agentCapabilities: {},
      protocolVersion: 1,
      start: async () => undefined,
      prompt: async (_content, onUpdate) => {
        onUpdate({
          sessionId: 'claude-agent-root',
          update: {
            sessionUpdate: 'subagent_spawned',
            subagentSessionId: 'claude-agent-child',
            name: 'Research',
            task: 'Inspect source',
            capabilities: {},
          },
        } as never)
        onUpdate({
          sessionId: 'claude-agent-child',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'image', mimeType: 'image/png', data: 'AQ==' },
          },
        } as never)
        onUpdate({
          sessionId: 'claude-agent-child',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'audio', mimeType: 'audio/wav', data: 'SECRET_AUDIO' },
          },
        } as never)
        onUpdate({
          sessionId: 'claude-agent-child',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'resource_link', name: 'report', uri: 'https://example.test/child?token=secret' },
          },
        } as never)
        onUpdate({
          sessionId: 'claude-agent-child',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'resource',
              resource: { uri: 'memory://notes', mimeType: 'text/plain', text: 'child embedded text' },
            },
          },
        } as never)
        onUpdate({
          sessionId: 'claude-agent-root',
          update: {
            sessionUpdate: 'subagent_state_update',
            subagentSessionId: 'claude-agent-child',
            state: 'completed',
          },
        } as never)
        onUpdate({
          sessionId: 'claude-agent-root',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'root-visible result' } },
        } as never)
        return { stopReason: 'end_turn' } as never
      },
      close: async () => undefined,
    })
    const adapter = new AcpProfileAdapter(
      'claude',
      claudeProfile,
      seam(),
      (id) => sessions.get(id),
      ledgerFor(sidecar),
      undefined,
      runtimeFactory,
      sidecar,
      undefined,
      undefined,
      async (operation) => {
        await operation(async (observation) => {
          projected.push(observation)
          return 'projected-child-session'
        })
      },
    )
    const chunks: unknown[] = []
    for await (const chunk of adapter.stream(
      markAgentLoopRequest({
        provider: 'acp-claude',
        model: 'claude-model',
        sessionId: 'claude-root' as never,
        messages: [message],
      }),
    ))
      chunks.push(chunk)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(chunks).toContainEqual({ type: 'text-delta', index: 0, text: 'root-visible result' })
    const rootText = chunks
      .flatMap((chunk) =>
        typeof chunk === 'object' && chunk !== null && (chunk as { type?: unknown }).type === 'text-delta'
          ? [String((chunk as { text?: unknown }).text ?? '')]
          : [],
      )
      .join('')
    expect(rootText).toBe('root-visible result')
    expect(projected).toHaveLength(1)
    expect(projected[0]).toMatchObject({
      vendorDelegationKey: 'claude-agent-child',
      task: { text: 'Inspect source' },
      result: { completeness: 'final-output' },
      projectionEligible: true,
    })
    const projectedText = (projected[0] as { result: { text: string } }).result.text
    expect(projectedText).toContain('ACP image (image/png)')
    expect(projectedText).toContain('ACP audio (audio/wav)')
    expect(projectedText).toContain('ACP resource: report')
    expect(projectedText).toContain('ACP embedded text resource (text/plain)')
    expect(projectedText).toContain('child embedded text')
    expect(projectedText).not.toContain('AQ==')
    expect(projectedText).not.toContain('SECRET_AUDIO')
    expect(projectedText).not.toContain('token=secret')
  })

  it.each([
    'verified',
    'verified-edit',
    'verified-write',
    'other-runtime',
    'other-agent',
    'missing-tool-identity',
    'other-tool',
    'conflicting-tool-name',
    'conflicting-tool-kind',
  ])('marks Claude display provenance only for %s producer', async (producer) => {
    const { sidecar } = activitySidecar('dsh-acp-claude-presentation-')
    const message = user('inspect')
    const tool = producer === 'verified-edit' ? 'Edit' : producer === 'verified-write' ? 'Write' : 'Bash'
    const output = tool === 'Bash' ? 'exact output\n' : '<tool_use_error>File operation failed.</tool_use_error>'
    const wrapped = tool === 'Bash' ? `\`\`\`console\n${output.trimEnd()}\n\`\`\`` : `\`\`\`\n${output}\n\`\`\``
    const runtimeFactory = (): AcpProfileRuntime => ({
      acpSessionId: 'claude-presentation',
      agentInfo: {
        name: producer === 'other-agent' ? 'other-agent' : '@agentclientprotocol/claude-agent-acp',
        version: '0.70.0',
      },
      agentCapabilities: {},
      protocolVersion: 1,
      start: async () => {},
      close: async () => {},
      prompt: async (_content, onUpdate) => {
        onUpdate({
          sessionId: 'claude-presentation',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'bash-output',
            title: tool === 'Bash' ? 'printf output' : `${tool} src/records.mjs`,
            kind: producer === 'conflicting-tool-kind' ? 'read' : tool === 'Bash' ? 'execute' : 'edit',
            ...(producer === 'conflicting-tool-name' ? { name: 'DifferentTool' } : {}),
            status: tool === 'Bash' ? 'completed' : 'failed',
            rawInput: tool === 'Bash' ? { command: 'printf output' } : { file_path: '/workspace/src/records.mjs' },
            rawOutput: output,
            content: [{ type: 'content', content: { type: 'text', text: wrapped } }],
            _meta:
              producer === 'missing-tool-identity'
                ? {}
                : { claudeCode: { toolName: producer === 'other-tool' ? 'Unknown' : tool } },
            toolSource: 'claude:Bash',
          },
        } as never)
        onUpdate({
          sessionId: 'claude-presentation',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } },
        } as never)
        return { stopReason: 'end_turn' }
      },
    })
    const adapter = new AcpProfileAdapter(
      'activity',
      producer === 'other-runtime' ? profile : claudeProfile,
      seam(),
      () => session(message),
      ledgerFor(sidecar),
      undefined,
      runtimeFactory,
      sidecar,
    )
    try {
      await drain(adapter.stream(request('claude-presentation', message)))
      const activity = (await sidecar.activitySnapshot('claude-presentation' as never)).find(
        (item) => item.kind === 'tool',
      )!
      const detail = JSON.parse(activity.rawDetail!)
      expect(detail.toolSource).toBe(producer.startsWith('verified') ? `claude:${tool}` : undefined)
      expect(detail.rawOutput).toBe(output)
      expect(detail.content[0].content.text).toBe(wrapped)
    } finally {
      await adapter.close()
    }
  })

  it('journals ACP tool/content updates without creating DSH tool chunks', async () => {
    const { sidecar } = activitySidecar('dsh-acp-activity-adapter-')
    const message = user('inspect the project')
    const sessions = new Map<string, SessionLike>([['session-1', session(message)]])
    const runtimeFactory = (): AcpProfileRuntime => {
      let sessionId = 'agent-session-1'
      return {
        get acpSessionId() {
          return sessionId
        },
        agentInfo: { name: 'activity-agent', version: '1' },
        agentCapabilities: {},
        protocolVersion: 1,
        start: async () => undefined,
        prompt: async (_content, onUpdate) => {
          onUpdate({
            sessionId: sessionId as never,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tool-1',
              title: 'Read project',
              name: 'read_file',
              kind: 'read',
              status: 'in_progress',
              rawInput: { path: '/tmp/project', apiKey: 'secret-value' },
              locations: [{ path: '/tmp/project/app.ts', line: 1 }],
            },
          } as never)
          onUpdate({
            sessionId: sessionId as never,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'work' } },
          } as never)
          onUpdate({
            sessionId: sessionId as never,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'tool-1',
              content: [{ type: 'diff', path: '/tmp/project/app.ts', oldText: 'a', newText: 'b' }],
            },
          } as never)
          onUpdate({
            sessionId: sessionId as never,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ing' } },
          } as never)
          // ACP tool_call_update is a sparse patch.  In particular name:null
          // leaves the existing name unchanged and omitted content/locations
          // must survive the terminal frame.
          onUpdate({
            sessionId: sessionId as never,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'tool-1',
              name: null,
              status: 'completed',
              rawOutput: { result: 'ok' },
            },
          } as never)
          onUpdate({
            sessionId: sessionId as never,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } },
          } as never)
          sessionId = 'agent-session-1'
          return { stopReason: 'end_turn' } as never
        },
        close: async () => undefined,
      }
    }
    const adapter = new AcpProfileAdapter(
      'activity',
      profile,
      seam(),
      (id) => sessions.get(id),
      ledgerFor(sidecar),
      undefined,
      runtimeFactory,
      sidecar,
    )
    const chunks: unknown[] = []
    for await (const chunk of adapter.stream(request('session-1', message))) chunks.push(chunk)
    const activities = await sidecar.activitySnapshot('session-1' as never)
    expect(
      activities.map((item) => [item.activityId.slice(item.activityId.indexOf(':') + 1), item.kind, item.status]),
    ).toEqual([
      ['tool:tool-1', 'tool', 'completed'],
      ['part:tool-1:0:diff', 'diff', 'completed'],
    ])
    expect(chunks.filter((chunk) => (chunk as { type: string }).type === 'text-delta')).toEqual([
      { type: 'text-delta', index: 0, text: 'work' },
      { type: 'text-delta', index: 0, text: 'ing' },
      { type: 'text-delta', index: 0, text: 'done' },
    ])
    expect(activities.map((activity) => activity.contentIndex)).toEqual([0, 0])
    expect(activities[0]?.activitySeq).toBe(1)
    expect(activities[1]?.activitySeq).toBe(2)
    expect(activities[0]?.rawDetail).not.toContain('secret-value')
    expect(activities[0]?.rawDetail).toContain('"toolKind":"read"')
    expect(activities[0]?.rawDetail).toContain('"toolName":"read_file"')
    expect(activities[0]?.rawDetail).toContain('"rawInput"')
    expect(activities[0]?.rawDetail).toContain('"rawOutput":{"result":"ok"}')
    expect(activities[0]?.rawDetail).toContain('"locations"')
    expect(activities[0]?.rawDetail).toContain('"content"')
    expect(
      chunks.filter(
        (chunk) =>
          typeof chunk === 'object' &&
          chunk !== null &&
          'type' in chunk &&
          (chunk as { type?: unknown }).type === 'tool-call',
      ).length,
    ).toBe(0)
    const finish = chunks.find(
      (chunk) =>
        typeof chunk === 'object' &&
        chunk !== null &&
        'type' in chunk &&
        (chunk as { type?: unknown }).type === 'finish',
    ) as { replayState?: { response?: { committedActivitySeq?: number } } } | undefined
    expect(finish?.replayState?.response?.committedActivitySeq).toBe(5)
  })

  it.each([false, true])(
    'keeps tool IDs distinct from normalized content IDs when collision-first=%s',
    async (collisionFirst) => {
      const { sidecar } = activitySidecar('dsh-acp-content-identity-')
      const message = user('inspect tool output')
      const sessions = new Map<string, SessionLike>([['content-identity-session', session(message)]])
      const runtimeFactory = (): AcpProfileRuntime => ({
        acpSessionId: 'agent-content-identity',
        start: async () => undefined,
        prompt: async (_content, onUpdate) => {
          const send = (update: unknown) => onUpdate({ sessionId: 'agent-content-identity', update } as never)
          const sourceTool = {
            sessionUpdate: 'tool_call',
            toolCallId: 'a',
            title: 'Source tool a',
            kind: 'other',
            status: 'completed',
            content: [{ type: 'content', content: { type: 'text', text: 'source output' } }],
          }
          const collidingTool = {
            sessionUpdate: 'tool_call',
            toolCallId: 'a:0:content',
            title: 'Independent tool a:0:content',
            kind: 'other',
            status: 'completed',
          }
          if (collisionFirst) {
            send(collidingTool)
            send(sourceTool)
          } else {
            send(sourceTool)
            send(collidingTool)
          }
          return { stopReason: 'end_turn' } as never
        },
        close: async () => undefined,
      })
      const adapter = new AcpProfileAdapter(
        'activity',
        profile,
        seam(),
        (id) => sessions.get(id),
        ledgerFor(sidecar),
        undefined,
        runtimeFactory,
        sidecar,
      )
      try {
        await drain(adapter.stream(request('content-identity-session', message)))
        const activities = await sidecar.activitySnapshot('content-identity-session' as never)
        const anchor = activities[0]?.promptAnchorMessageId
        expect(anchor).toBeDefined()
        expect(activities.map((row) => row.activityId).sort()).toEqual(
          [`${anchor}:tool:a`, `${anchor}:part:a:0:content`, `${anchor}:tool:a:0:content`].sort(),
        )
        expect(activities).toHaveLength(3)
        expect(activities.find((row) => row.activityId === `${anchor}:tool:a`)).toMatchObject({
          kind: 'tool',
          presentation: 'Source tool a',
        })
        expect(activities.find((row) => row.activityId === `${anchor}:part:a:0:content`)).toMatchObject({
          kind: 'other',
          presentation: 'Tool output',
        })
        expect(activities.find((row) => row.activityId === `${anchor}:part:a:0:content`)?.rawDetail).toContain(
          'source output',
        )
        expect(activities.find((row) => row.activityId === `${anchor}:tool:a:0:content`)).toMatchObject({
          kind: 'tool',
          presentation: 'Independent tool a:0:content',
        })
      } finally {
        await adapter.close()
      }
    },
  )

  it('settles one Claude activity per call when a child is reused and ignores another session’s result', async () => {
    const { sidecar } = activitySidecar('dsh-acp-claude-subagent-')
    const message = user('delegate twice')
    const owner = session(message)
    const projected: string[] = []
    const adapter = new AcpProfileAdapter(
      'claude',
      claudeProfile,
      seam(),
      () => owner,
      ledgerFor(sidecar),
      undefined,
      () => ({
        acpSessionId: 'root',
        start: async () => {},
        close: async () => {},
        prompt: async (_content, send) => {
          for (const toolCallId of ['first', 'second']) {
            send({
              sessionId: 'root',
              update: {
                sessionUpdate: 'tool_call',
                title: 'Delegate',
                toolCallId,
                status: 'in_progress',
                rawInput: { prompt: 'Inspect' },
                _meta: { claudeCode: { subagent: true } },
              },
            })
            for (const sessionId of toolCallId === 'first' ? ['root'] : ['foreign', 'root']) {
              const toolResponse = {
                agentId: 'same-agent',
                status: 'completed',
                content: [{ type: 'text', text: sessionId }],
              }
              send({
                sessionId,
                update: {
                  sessionUpdate: 'tool_call_update',
                  toolCallId,
                  status: 'completed',
                  _meta: { claudeCode: { toolResponse } },
                },
              })
            }
          }
          send({
            sessionId: 'root',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } },
          })
          return { stopReason: 'end_turn' }
        },
      }),
      sidecar,
      undefined,
      undefined,
      async (batch) => {
        await batch(async (observation) => {
          projected.push(observation.result.text)
          return observation.vendorDelegationKey
        })
      },
    )
    try {
      await drain(
        adapter.stream(
          markAgentLoopRequest({
            provider: 'acp-claude',
            model: 'claude-model',
            sessionId: 'owner' as never,
            messages: [message],
          }),
        ),
      )
      const rows = await sidecar.activitySnapshot('owner' as never)
      const tools = rows.filter((row) => row.kind === 'tool')
      expect(tools).toHaveLength(2)
      for (const tool of tools)
        expect(JSON.parse(tool.rawDetail!).externalDelegations).toEqual([
          expect.objectContaining({ status: 'completed' }),
        ])
      expect(projected).toEqual(['root', 'root'])
      expect(rows.filter((row) => row.activityId.includes(':delegated-record:'))).toHaveLength(2)
    } finally {
      await adapter.close()
    }
  })

  it('keeps interleaved Devin child revisions and projection failures on their own source rows', async () => {
    const { sidecar } = activitySidecar('dsh-acp-devin-interleaved-')
    const message = user('delegate to both tools')
    const owner = session(message)
    const projected: string[] = []
    const adapter = new AcpProfileAdapter(
      'devin',
      profile,
      seam(),
      () => owner,
      ledgerFor(sidecar),
      undefined,
      () => ({
        acpSessionId: 'root',
        start: async () => {},
        close: async () => {},
        prompt: async (_content, send) => {
          for (const agentId of ['a1', 'b1', 'a2', 'b2', 'a3', 'b3', 'a3', 'b4']) {
            send({
              sessionId: 'root',
              update: {
                sessionUpdate: agentId.endsWith('1') ? 'tool_call' : 'tool_call_update',
                toolCallId: agentId.slice(0, 1),
                title: 'Delegate',
                status: 'in_progress',
                _meta: { 'cognition.ai/subagent_started': { agentId, title: 'Same label', task: agentId } },
              },
            } as never)
          }
          send({
            sessionId: 'root',
            update: { sessionUpdate: 'tool_call_update', toolCallId: 'b', status: 'completed' },
          })
          for (const agentId of ['a1', 'a1', 'b1'])
            send({
              sessionId: 'root',
              update: {
                sessionUpdate: 'usage_update',
                _meta: { 'cognition.ai/subagent_completed': { agentId, summary: 'Done', success: true } },
              },
            } as never)
          send({
            sessionId: 'root',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } },
          })
          return { stopReason: 'end_turn' }
        },
      }),
      sidecar,
      undefined,
      undefined,
      async (batch) => {
        await batch(async ({ vendorDelegationKey }) => {
          projected.push(vendorDelegationKey)
          if (vendorDelegationKey === 'a1') throw new Error('Projection unavailable')
          return 'child-b1'
        })
      },
    )
    try {
      await drain(adapter.stream(request('owner', message)))
      const rows = await sidecar.activitySnapshot('owner' as never)
      expect(projected).toEqual(['a1', 'b1'])
      // A still-running tool publishes each real child transition. B already settled its pending children.
      expect(
        rows.map(({ activityId, activitySeq, revisionSeq, status }) => [
          activityId.slice(activityId.indexOf(':') + 1),
          activitySeq,
          revisionSeq,
          status,
        ]),
      ).toEqual([
        ['tool:a', 1, 13, 'unfinished'],
        ['tool:b', 2, 10, 'completed'],
        ['delegated-record:a1', 3, 14, 'failed'],
        ['delegated-record:b1', 4, 15, 'completed'],
      ])
      for (const [index, count] of [
        [0, 3],
        [1, 4],
      ] as const) {
        expect(JSON.parse(rows[index]!.rawDetail!).externalDelegations).toEqual(
          Array.from({ length: count }, (_, i) => ({ label: 'Same label', status: i ? 'unfinished' : 'completed' })),
        )
      }
      expect(JSON.parse(rows[2]!.rawDetail!)).toMatchObject({ sourceToolCallId: 'a', projection: 'unavailable' })
      expect(JSON.parse(rows[3]!.rawDetail!)).toMatchObject({
        sourceToolCallId: 'b',
        projectedChildSessionId: 'child-b1',
      })
    } finally {
      await adapter.close()
    }
  })

  it('shows Devin external child identity on its source tool row while the child is held', async () => {
    const { sidecar } = activitySidecar('dsh-acp-live-external-child-')
    const message = user('delegate this work')
    const sessions = new Map<string, SessionLike>([['external-live-session', session(message)]])
    const childStarted = Promise.withResolvers<void>()
    const holdChild = Promise.withResolvers<void>()
    const projected = vi.fn(async () => 'must-not-be-created-while-running')
    const runtimeFactory = (): AcpProfileRuntime => ({
      acpSessionId: 'devin-agent-session',
      start: async () => undefined,
      prompt: async (_content, onUpdate) => {
        onUpdate({
          sessionId: 'devin-agent-session',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'external-call-1',
            title: 'Inspect fixture',
            name: 'tool"\\\u0000'.repeat(1_000),
            kind: 'kind"\\\u0000'.repeat(1_000),
            status: 'in_progress',
            rawInput: { prompt: 'P'.repeat(4_096) },
            _meta: {
              'cognition.ai/subagent_started': {
                agentId: 'external-child-1',
                title: 'Research files',
                task: 'Inspect the fixture source',
              },
            },
          },
        } as never)
        for (let index = 2; index <= 64; index++) {
          onUpdate({
            sessionId: 'devin-agent-session',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'external-call-1',
              status: 'in_progress',
              _meta: {
                'cognition.ai/subagent_started': {
                  agentId: `external-child-${index}`,
                  title: '"\\\u0000'.repeat(400),
                  task: 'A duplicated task that should remain only in terminal projection data',
                },
              },
            },
          } as never)
        }
        childStarted.resolve()
        await holdChild.promise
        onUpdate({
          sessionId: 'devin-agent-session',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'external-call-1',
            status: 'completed',
            rawOutput: 'O'.repeat(4_096),
          },
        } as never)
        onUpdate({
          sessionId: 'devin-agent-session',
          update: {
            sessionUpdate: 'usage_update',
            toolCallId: 'external-call-1',
            _meta: {
              'cognition.ai/subagent_completed': {
                agentId: 'external-child-1',
                summary: 'Inspection complete',
                success: true,
              },
            },
          },
        } as never)
        onUpdate({
          sessionId: 'devin-agent-session',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } },
        } as never)
        return { stopReason: 'end_turn' } as never
      },
      close: async () => undefined,
    })
    const adapter = new AcpProfileAdapter(
      'devin',
      profile,
      seam(),
      (id) => sessions.get(id),
      ledgerFor(sidecar),
      undefined,
      runtimeFactory,
      sidecar,
      undefined,
      undefined,
      projected as never,
    )
    const drain = (async () => {
      for await (const _chunk of adapter.stream(request('external-live-session', message))) {
        /* drain until the held child is released */
      }
    })()
    await childStarted.promise
    let running = (await sidecar.activitySnapshot('external-live-session' as never)).find((activity) =>
      activity.activityId.endsWith(':tool:external-call-1'),
    )
    for (let attempt = 0; running === undefined && attempt < 20; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
      running = (await sidecar.activitySnapshot('external-live-session' as never)).find((activity) =>
        activity.activityId.endsWith(':tool:external-call-1'),
      )
    }
    expect(running).toMatchObject({
      status: 'running',
      presentation: 'Inspect fixture',
    })
    expect(running?.activityId).toContain(':tool:external-call-1')
    const runningDetail = JSON.parse(running!.rawDetail!) as { externalDelegations?: unknown[] }
    expect(runningDetail.externalDelegations).toHaveLength(64)
    expect(runningDetail.externalDelegations?.[0]).toMatchObject({ label: 'Research files', status: 'running' })
    expect(runningDetail).not.toHaveProperty('task')
    expect(runningDetail).toHaveProperty('detailsOmitted', true)
    expect(running!.rawDetail!.length).toBeLessThan(16_384)
    expect(
      runningDetail.externalDelegations?.every(
        (fact) =>
          Object.keys(fact as object)
            .sort()
            .join(',') === 'label,status',
      ),
    ).toBe(true)
    expect(projected).not.toHaveBeenCalled()

    const writes = vi.spyOn(sidecar, 'upsertActivity')
    holdChild.resolve()
    await drain
    // The tool and one child finish separately. Prompt settlement needs at most one more write for this row.
    const sourceWrites = writes.mock.calls.filter(([row]) => row.activityId.endsWith(':tool:external-call-1'))
    expect(sourceWrites.length).toBeLessThanOrEqual(3)
    const completed = (await sidecar.activitySnapshot('external-live-session' as never)).find((activity) =>
      activity.activityId.endsWith(':tool:external-call-1'),
    )
    expect(completed).toMatchObject({ status: 'completed' })
    expect(completed?.rawDetail?.length).toBeLessThan(16_384)
    const completedDetail = JSON.parse(completed!.rawDetail!) as {
      externalDelegations?: { status?: string }[]
      toolName?: string
      toolKind?: string
      detailsOmitted?: boolean
    }
    expect(completedDetail.externalDelegations).toHaveLength(64)
    expect(completedDetail.externalDelegations?.[0]?.status).toBe('completed')
    expect(completedDetail.externalDelegations?.slice(1).every((fact) => fact.status === 'unfinished')).toBe(true)
    expect(completedDetail).toHaveProperty('detailsOmitted', true)
    expect(completedDetail.toolName).toBeDefined()
    expect(completedDetail.toolName!.length).toBeLessThanOrEqual(96)
    expect(completedDetail.toolKind).toBeDefined()
    expect(completedDetail.toolKind!.length).toBeLessThanOrEqual(32)
    expect(completedDetail).not.toHaveProperty('rawInput')
    expect(completedDetail).not.toHaveProperty('rawOutput')
    expect(projected).toHaveBeenCalledOnce()
    await adapter.close()
  })

  it('settles replaced tool details after their queued first update', async () => {
    const { sidecar } = activitySidecar('dsh-acp-detail-order-')
    const message = user('inspect replacements')
    const sessions = new Map<string, SessionLike>([['session-details', session(message)]])
    const runtimeFactory = (): AcpProfileRuntime => ({
      acpSessionId: 'agent-details',
      agentInfo: { name: 'activity-agent', version: '1' },
      agentCapabilities: {},
      protocolVersion: 1,
      start: async () => undefined,
      prompt: async (_content, onUpdate) => {
        const update = (value: unknown) => onUpdate({ sessionId: 'agent-details', update: value } as never)
        update({
          sessionUpdate: 'tool_call',
          toolCallId: 'replace',
          title: 'Edit then read',
          kind: 'edit',
          status: 'in_progress',
          content: [{ type: 'diff', path: 'file.txt', oldText: 'before', newText: 'after' }],
        })
        update({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'replace',
          content: [{ type: 'terminal', terminalId: 'term' }],
        })
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'replace', status: 'failed', content: [] })
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } })
        return { stopReason: 'end_turn' } as never
      },
      close: async () => undefined,
    })
    const adapter = new AcpProfileAdapter(
      'activity',
      profile,
      seam(),
      (id) => sessions.get(id),
      ledgerFor(sidecar),
      undefined,
      runtimeFactory,
      sidecar,
    )
    for await (const _chunk of adapter.stream(request('session-details', message))) {
      /* consume */
    }
    const rows = await sidecar.activitySnapshot('session-details' as never)
    expect(rows.map((row) => [row.kind, row.status, row.contentIndex])).toEqual([
      ['tool', 'failed', 0],
      ['diff', 'completed', 0],
      ['terminal', 'failed', 0],
    ])
    expect(rows[0]!.activitySeq).toBeLessThan(rows[1]!.activitySeq)
    expect(rows[1]!.revisionSeq).toBeGreaterThan(rows[1]!.activitySeq)
  })

  it('uses a readable fallback for unknown ACP updates and does not block the turn', async () => {
    const { sidecar } = activitySidecar('dsh-acp-activity-unknown-')
    const message = user('continue')
    const sessions = new Map<string, SessionLike>([['session-2', session(message)]])
    const runtimeFactory = (): AcpProfileRuntime => ({
      acpSessionId: 'agent-session-2',
      agentInfo: { name: 'activity-agent', version: '1' },
      agentCapabilities: {},
      protocolVersion: 1,
      start: async () => undefined,
      prompt: async (_content, onUpdate) => {
        onUpdate({
          sessionId: 'agent-session-2' as never,
          update: { sessionUpdate: 'vendor_progress', detail: 'working' },
        } as never)
        return { stopReason: 'end_turn' } as never
      },
      close: async () => undefined,
    })
    const adapter = new AcpProfileAdapter(
      'activity',
      profile,
      seam(),
      (id) => sessions.get(id),
      ledgerFor(sidecar),
      undefined,
      runtimeFactory,
      sidecar,
    )
    const chunks: unknown[] = []
    for await (const chunk of adapter.stream(request('session-2', message))) chunks.push(chunk)
    expect(
      chunks.some(
        (chunk) =>
          typeof chunk === 'object' &&
          chunk !== null &&
          'type' in chunk &&
          (chunk as { type?: unknown }).type === 'finish',
      ),
    ).toBe(true)
    expect((await sidecar.activitySnapshot('session-2' as never))[0]?.presentation).toBe('Agent activity')
  })

  it('preserves partial output and a durable recovery gate after a protocol error', async () => {
    const { root, sidecar } = activitySidecar('dsh-acp-partial-response-')
    const sessionId = 'partial-response'
    const agentSessionId = `agent-${sessionId}`
    const firstMessage = user('Continue the background task.')
    const sessions = new Map<string, SessionLike>([[sessionId, session(firstMessage)]])
    const beginDispatch = vi.spyOn(sidecar, 'beginDispatch')
    const prompt = vi.fn<AcpProfileRuntime['prompt']>(async (_content, onUpdate) => {
      onUpdate({
        sessionId: agentSessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Partial task output; completion is unconfirmed.' },
        },
      })
      throw new AcpClientError('protocol-error', 'Invalid prompt response')
    })
    const close = vi.fn(async () => undefined)
    const runtimeFactory = (): AcpProfileRuntime => ({
      acpSessionId: agentSessionId,
      agentInfo: { name: 'scripted', version: 'test' },
      start: async () => undefined,
      prompt,
      close,
    })
    const makeAdapter = (durableSidecar: AcpSidecar) =>
      new AcpProfileAdapter(
        'partial-response',
        profile,
        seam(),
        (id) => sessions.get(id),
        ledgerFor(durableSidecar),
        undefined,
        runtimeFactory,
        durableSidecar,
      )
    const adapter = makeAdapter(sidecar)
    try {
      const chunks: unknown[] = []
      await expect(async () => {
        for await (const chunk of adapter.stream(request(sessionId, firstMessage))) chunks.push(chunk)
      }).rejects.toMatchObject({ code: 'ACP_PROTOCOL_ERROR' })
      expect(chunks).toContainEqual({
        type: 'text-delta',
        index: 0,
        text: 'Partial task output; completion is unconfirmed.',
      })
      expect(chunks).not.toContainEqual(expect.objectContaining({ type: 'finish' }))
      expect(chunks).not.toContainEqual(expect.objectContaining({ replayState: expect.anything() }))
      expect(close).toHaveBeenCalledOnce()
      const dispatchKey = beginDispatch.mock.calls[0]?.[0].key
      expect(dispatchKey).toBeDefined()

      // Reopen the actual SQLite store and replace the adapter, so this proves
      // a durable gate rather than the first adapter's in-memory failure state.
      await sidecar.flush()
      const reopened = openTestSidecar(root)
      const reopenedBeginDispatch = vi.spyOn(reopened, 'beginDispatch')
      expect(await reopened.readRecoveryState(sessionId as never)).toMatchObject({
        kind: 'outcome-unknown',
        acpSessionId: agentSessionId,
      })
      expect(await reopened.readDispatch(sessionId as never, dispatchKey!)).toMatchObject({
        state: 'dispatch-uncertain',
      })
      const nextMessage = user('Continue without replaying the prior task.')
      sessions.set(sessionId, session(nextMessage))
      const replacement = makeAdapter(reopened)
      try {
        await expect(drain(replacement.stream(request(sessionId, nextMessage)))).rejects.toMatchObject({
          code: 'ACP_RECOVERY_REQUIRED',
        })
        expect(prompt).toHaveBeenCalledOnce()
        expect(beginDispatch).toHaveBeenCalledOnce()
        expect(reopenedBeginDispatch).not.toHaveBeenCalled()
        expect(await reopened.readDispatch(sessionId as never, dispatchKey!)).toMatchObject({
          state: 'dispatch-uncertain',
        })
      } finally {
        await replacement.close()
      }
    } finally {
      await adapter.close()
    }
  })

  it('settles a confirmed end_turn with visible output', async () => {
    const { sidecar } = activitySidecar('dsh-acp-confirmed-terminal-')
    const sessionId = 'confirmed-terminal'
    const message = user('Continue the background task.')
    const beginDispatch = vi.spyOn(sidecar, 'beginDispatch')
    const adapter = new AcpProfileAdapter(
      'confirmed',
      profile,
      seam(),
      () => session(message),
      ledgerFor(sidecar),
      undefined,
      () => ({
        acpSessionId: 'agent-confirmed-terminal',
        agentInfo: { name: 'scripted', version: 'test' },
        start: async () => undefined,
        prompt: async (_content, onUpdate) => {
          onUpdate({
            sessionId: 'agent-confirmed-terminal',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Task completed.' } },
          })
          return { stopReason: 'end_turn' }
        },
        close: async () => undefined,
      }),
      sidecar,
    )
    try {
      const chunks: unknown[] = []
      for await (const chunk of adapter.stream(request(sessionId, message))) chunks.push(chunk)
      expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      const dispatchKey = beginDispatch.mock.calls[0]?.[0].key
      expect(dispatchKey).toBeDefined()
      expect(await sidecar.readDispatch(sessionId as never, dispatchKey!)).toMatchObject({ state: 'settled' })
      expect(await sidecar.readRecoveryState(sessionId as never)).toMatchObject({ kind: 'healthy' })
    } finally {
      await adapter.close()
    }
  })

  it('fails a successful ACP turn that emitted reasoning but no visible answer', async () => {
    const { sidecar } = activitySidecar('dsh-acp-reasoning-only-')
    const message = user('Reply exactly RESPONSE_OK.')
    const sessions = new Map<string, SessionLike>([['session-reasoning-only', session(message)]])
    const runtimeFactory = (): AcpProfileRuntime => ({
      acpSessionId: 'agent-session-reasoning-only',
      agentInfo: { name: 'reasoning-only-agent', version: '1' },
      agentCapabilities: {},
      protocolVersion: 1,
      start: async () => undefined,
      prompt: async (_content, onUpdate) => {
        onUpdate({
          sessionId: 'agent-session-reasoning-only' as never,
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: 'private reasoning RESPONSE_OK.' },
          },
        } as never)
        return { stopReason: 'end_turn' } as never
      },
      close: async () => undefined,
    })
    const adapter = new AcpProfileAdapter(
      'reasoning-only',
      profile,
      seam(),
      (id) => sessions.get(id),
      ledgerFor(sidecar),
      undefined,
      runtimeFactory,
      sidecar,
    )
    const chunks: unknown[] = []
    for await (const chunk of adapter.stream(request('session-reasoning-only', message))) chunks.push(chunk)
    expect(
      chunks.some(
        (chunk) =>
          typeof chunk === 'object' &&
          chunk !== null &&
          'type' in chunk &&
          (chunk as { type?: unknown }).type === 'reasoning-delta',
      ),
    ).toBe(true)
    const finish = chunks.find(
      (chunk) =>
        typeof chunk === 'object' &&
        chunk !== null &&
        'type' in chunk &&
        (chunk as { type?: unknown }).type === 'finish',
    ) as { reason?: { kind?: string; failure?: { code?: string } } } | undefined
    expect(finish?.reason).toEqual({
      kind: 'error',
      failure: { code: 'ACP_NO_VISIBLE_RESPONSE', message: 'ACP agent completed without a visible response' },
    })
  })

  it.each([
    [false, false],
    [true, false],
    [true, true],
  ])(
    'includes the verified unattended blocker in the delegated result (partial answer=%s, reported=%s)',
    async (partial, reported) => {
      const { sidecar } = activitySidecar('dsh-acp-delegated-result-')
      const message = user('Read the notes and run the optional tool.')
      const sessionId = 'session-delegated'
      const currentSession = session(message)
      const reason = 'DSH withheld approval for the optional tool.'
      const reportBlockedToLead = vi.fn(async () => {})
      let nativeBlock: ((reason: string) => void) | undefined
      const stopObserving = vi.fn()
      const adapter = new AcpProfileAdapter(
        'delegated',
        profile,
        seam(),
        (id) => (id === sessionId ? currentSession : undefined),
        ledgerFor(sidecar),
        undefined,
        () => ({
          acpSessionId: 'acp-child',
          agentInfo: { name: 'delegated-agent', version: '1' },
          agentCapabilities: {},
          protocolVersion: 1,
          start: async () => {},
          close: async () => {},
          prompt: async (_content, onUpdate, _signal, report, _concluded, _success, options) => {
            if (reported) nativeBlock?.(reason)
            else options?.onDelegationBlocked?.(reason)
            if (reported) report?.()
            if (partial)
              onUpdate({
                sessionId: 'acp-child',
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Read the notes.' } },
              } as never)
            return { stopReason: 'end_turn' }
          },
        }),
        sidecar,
        undefined,
        () => ({
          getAgent: () => currentSession,
          reportBlockedToLead,
          observeNativeBlocks: (receive) => {
            nativeBlock = receive
            return stopObserving
          },
        }),
      )
      try {
        const chunks = []
        for await (const chunk of adapter.stream(request(sessionId, message))) chunks.push(chunk)
        const text = chunks.flatMap((chunk) => (chunk.type === 'text-delta' ? [chunk.text] : [])).join('')
        expect(text).toBe(partial ? 'Read the notes.\n\n' + reason : reason)
        expect(reportBlockedToLead).toHaveBeenCalledTimes(reported ? 1 : 0)
        expect(stopObserving).toHaveBeenCalledOnce()
        expect(chunks.at(-1)).toMatchObject({
          type: 'finish',
          reason: partial
            ? { kind: 'stop' }
            : { kind: 'error', failure: { code: 'ACP_DELEGATED_INPUT_REQUIRED', message: reason } },
        })
      } finally {
        await adapter.close()
      }
    },
  )

  it('accepts a prompt-scoped successful terminal-tool callback as evidence for an empty end_turn', async () => {
    const { sidecar } = activitySidecar('dsh-acp-terminal-tool-')
    const message = user('Return the requested structured result.')
    const sessions = new Map<string, SessionLike>([['session-terminal-tool', session(message)]])
    const runtimeFactory = (): AcpProfileRuntime => ({
      acpSessionId: 'agent-session-terminal-tool',
      agentInfo: { name: 'terminal-tool-agent', version: '1' },
      agentCapabilities: {},
      protocolVersion: 1,
      start: async () => undefined,
      prompt: async (_content, _onUpdate, _signal, _onTeamReport, onTurnConcluded) => {
        onTurnConcluded?.()
        return { stopReason: 'end_turn' } as never
      },
      close: async () => undefined,
    })
    const adapter = new AcpProfileAdapter(
      'terminal-tool',
      profile,
      seam(),
      (id) => sessions.get(id),
      ledgerFor(sidecar),
      undefined,
      runtimeFactory,
      sidecar,
    )
    const chunks: unknown[] = []
    for await (const chunk of adapter.stream(request('session-terminal-tool', message))) chunks.push(chunk)
    const finish = chunks.find(
      (chunk) => typeof chunk === 'object' && chunk !== null && 'type' in chunk && chunk.type === 'finish',
    ) as { reason?: { kind?: string; failure?: { code?: string } } } | undefined
    expect(finish?.reason).toEqual({ kind: 'stop' })
  })

  it('accepts an empty end_turn after a successful prompt-scoped Host tool result', async () => {
    const { sidecar } = activitySidecar('dsh-acp-successful-tool-only-')
    const message = user('Create the requested teammate.')
    const sessions = new Map<string, SessionLike>([['session-successful-tool-only', session(message)]])
    const runtimeFactory = (): AcpProfileRuntime => ({
      acpSessionId: 'agent-session-successful-tool-only',
      agentInfo: { name: 'tool-only-agent', version: '1' },
      agentCapabilities: {},
      protocolVersion: 1,
      start: async () => undefined,
      prompt: async (_content, _onUpdate, _signal, _onTeamReport, _onTurnConcluded, onSuccessfulToolResult) => {
        onSuccessfulToolResult?.()
        return { stopReason: 'end_turn' } as never
      },
      close: async () => undefined,
    })
    const adapter = new AcpProfileAdapter(
      'successful-tool-only',
      profile,
      seam(),
      (id) => sessions.get(id),
      ledgerFor(sidecar),
      undefined,
      runtimeFactory,
      sidecar,
    )
    const chunks: unknown[] = []
    for await (const chunk of adapter.stream(request('session-successful-tool-only', message))) chunks.push(chunk)
    const finish = chunks.find(
      (chunk) => typeof chunk === 'object' && chunk !== null && 'type' in chunk && chunk.type === 'finish',
    ) as { reason?: { kind?: string; failure?: { code?: string } } } | undefined
    expect(finish?.reason).toEqual({ kind: 'stop' })
  })

  it.each([
    ['refusal', 'error', 'ACP_REFUSAL'],
    ['max_tokens', 'max-tokens', undefined],
    ['max_turn_requests', 'error', 'ACP_MAX_TURN_REQUESTS'],
  ] as const)('preserves %s even when a Host tool result succeeded', async (stopReason, expectedKind, code) => {
    const { sidecar } = activitySidecar(`dsh-acp-tool-result-${stopReason}-`)
    const message = user('Use the requested tool.')
    const sessionId = `session-tool-result-${stopReason}`
    const sessions = new Map<string, SessionLike>([[sessionId, session(message)]])
    const runtimeFactory = (): AcpProfileRuntime => ({
      acpSessionId: `agent-${sessionId}`,
      agentInfo: { name: 'tool-result-agent', version: '1' },
      agentCapabilities: {},
      protocolVersion: 1,
      start: async () => undefined,
      prompt: async (_content, _onUpdate, _signal, _onTeamReport, _onTurnConcluded, onSuccessfulToolResult) => {
        onSuccessfulToolResult?.()
        return { stopReason } as never
      },
      close: async () => undefined,
    })
    const adapter = new AcpProfileAdapter(
      'tool-result-status',
      profile,
      seam(),
      (id) => sessions.get(id),
      ledgerFor(sidecar),
      undefined,
      runtimeFactory,
      sidecar,
    )
    const chunks: unknown[] = []
    for await (const chunk of adapter.stream(request(sessionId, message))) chunks.push(chunk)
    const finish = chunks.find(
      (chunk) => typeof chunk === 'object' && chunk !== null && 'type' in chunk && chunk.type === 'finish',
    ) as { reason?: { kind?: string; failure?: { code?: string } } } | undefined
    expect(finish?.reason?.kind).toBe(expectedKind)
    if (code === undefined) expect(finish?.reason).not.toHaveProperty('failure.code', 'ACP_NO_VISIBLE_RESPONSE')
    else expect(finish?.reason).toMatchObject({ failure: { code } })
  })

  it('keeps non-text ACP thought content as safe reasoning and audits the degradation without showing an answer', async () => {
    const { sidecar } = activitySidecar('dsh-acp-nontext-thought-')
    const message = user('Continue safely')
    const sessions = new Map<string, SessionLike>([['session-nontext-thought', session(message)]])
    const runtimeFactory = (): AcpProfileRuntime => ({
      acpSessionId: 'agent-session-nontext-thought',
      agentInfo: { name: 'thought-agent', version: '1' },
      agentCapabilities: {},
      protocolVersion: 1,
      start: async () => undefined,
      prompt: async (_content, onUpdate) => {
        onUpdate({
          sessionId: 'agent-session-nontext-thought' as never,
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: {
              type: 'image',
              mimeType: 'image/png',
              data: 'private-image-bytes',
              uri: 'memory://?token=private',
            },
          },
        } as never)
        return { stopReason: 'end_turn' } as never
      },
      close: async () => undefined,
    })
    const adapter = new AcpProfileAdapter(
      'nontext-thought',
      profile,
      seam(),
      (id) => sessions.get(id),
      ledgerFor(sidecar),
      undefined,
      runtimeFactory,
      sidecar,
    )
    const chunks: unknown[] = []
    for await (const chunk of adapter.stream(request('session-nontext-thought', message))) chunks.push(chunk)
    const reasoning = chunks.filter(
      (chunk): chunk is { type: string; text?: string } =>
        typeof chunk === 'object' && chunk !== null && 'type' in chunk && chunk.type === 'reasoning-delta',
    )
    expect(reasoning.map((chunk) => chunk.text).join('')).toBe('[ACP image reasoning content omitted.]')
    const finish = chunks.find(
      (chunk) => typeof chunk === 'object' && chunk !== null && 'type' in chunk && chunk.type === 'finish',
    ) as { reason?: { kind?: string; failure?: { code?: string } } } | undefined
    expect(finish?.reason).toMatchObject({ kind: 'error', failure: { code: 'ACP_NO_VISIBLE_RESPONSE' } })

    const entries = await sidecar.list('session-nontext-thought' as never)
    const degradation = entries.find((entry) => entry.kind === 'degradation')
    expect(degradation?.data).toMatchObject({
      code: 'unsupported-chunk-content',
      items: [
        {
          type: 'image',
          reason: 'non-text ACP thought content was omitted from the safe reasoning preview',
        },
      ],
    })
    expect(JSON.stringify(degradation)).not.toContain('private-image-bytes')
    expect(JSON.stringify(degradation)).not.toContain('token=private')
  })

  it('does not treat whitespace-only assistant chunks as a visible answer', async () => {
    const { sidecar } = activitySidecar('dsh-acp-whitespace-response-')
    const message = user('Reply exactly RESPONSE_OK.')
    const sessions = new Map<string, SessionLike>([['session-whitespace', session(message)]])
    const runtimeFactory = (): AcpProfileRuntime => ({
      acpSessionId: 'agent-session-whitespace',
      agentInfo: { name: 'whitespace-agent', version: '1' },
      agentCapabilities: {},
      protocolVersion: 1,
      start: async () => undefined,
      prompt: async (_content, onUpdate) => {
        onUpdate({
          sessionId: 'agent-session-whitespace' as never,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' \n\t ' } },
        } as never)
        onUpdate({
          sessionId: 'agent-session-whitespace' as never,
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: 'private reasoning RESPONSE_OK.' },
          },
        } as never)
        return { stopReason: 'end_turn' } as never
      },
      close: async () => undefined,
    })
    const adapter = new AcpProfileAdapter(
      'whitespace',
      profile,
      seam(),
      (id) => sessions.get(id),
      ledgerFor(sidecar),
      undefined,
      runtimeFactory,
      sidecar,
    )
    const chunks: unknown[] = []
    for await (const chunk of adapter.stream(request('session-whitespace', message))) chunks.push(chunk)
    const finish = chunks.find(
      (chunk) =>
        typeof chunk === 'object' &&
        chunk !== null &&
        'type' in chunk &&
        (chunk as { type?: unknown }).type === 'finish',
    ) as { reason?: { kind?: string; failure?: { code?: string } } } | undefined
    expect(finish?.reason).toEqual({
      kind: 'error',
      failure: { code: 'ACP_NO_VISIBLE_RESPONSE', message: 'ACP agent completed without a visible response' },
    })
  })

  it('ignores standard control frames and closes known children when terminal update has no content', async () => {
    const { sidecar } = activitySidecar('dsh-acp-activity-controls-')
    const message = user('run')
    const sessions = new Map<string, SessionLike>([['session-3', session(message)]])
    const runtimeFactory = (): AcpProfileRuntime => ({
      acpSessionId: 'agent-session-3',
      agentInfo: { name: 'activity-agent', version: '1' },
      agentCapabilities: {},
      protocolVersion: 1,
      start: async () => undefined,
      prompt: async (_content, onUpdate) => {
        onUpdate({
          sessionId: 'agent-session-3' as never,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tool-3',
            title: 'Run',
            status: 'in_progress',
            content: [{ type: 'terminal', terminalId: 'term-3' }],
          },
        } as never)
        onUpdate({ sessionId: 'agent-session-3' as never, update: { sessionUpdate: 'usage_update', used: 2 } } as never)
        onUpdate({
          sessionId: 'agent-session-3' as never,
          update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool-3', status: 'completed' },
        } as never)
        onUpdate({
          sessionId: 'agent-session-3' as never,
          update: { sessionUpdate: 'current_mode_update', currentModeId: 'code' },
        } as never)
        return { stopReason: 'end_turn' } as never
      },
      close: async () => undefined,
    })
    const adapter = new AcpProfileAdapter(
      'activity',
      profile,
      seam(),
      (id) => sessions.get(id),
      ledgerFor(sidecar),
      undefined,
      runtimeFactory,
      sidecar,
    )
    for await (const _ of adapter.stream(request('session-3', message))) {
      /* drain */
    }
    const rows = await sidecar.activitySnapshot('session-3' as never)
    expect(rows.map((row) => [row.activityId.slice(row.activityId.indexOf(':') + 1), row.kind, row.status])).toEqual([
      ['tool:tool-3', 'tool', 'completed'],
      ['part:tool-3:0:terminal', 'terminal', 'completed'],
    ])
    expect(rows[0]?.presentation).toBe('Run')
    expect(rows.some((row) => row.presentation === 'Agent activity')).toBe(false)
  })

  it('does not turn an activity-head read failure into recovery or a missing finish', async () => {
    const { sidecar } = activitySidecar('dsh-acp-activity-head-')
    const failingSidecar = Object.create(sidecar) as AcpSidecar
    sidecars.push(failingSidecar)
    const append = vi.fn(sidecar.append.bind(sidecar))
    failingSidecar.append = append
    failingSidecar.activityHead = async () => {
      throw new Error('activity head unavailable')
    }
    const message = user('finish')
    const sessions = new Map<string, SessionLike>([['session-4', session(message)]])
    const runtimeFactory = (): AcpProfileRuntime => ({
      acpSessionId: 'agent-session-4',
      agentInfo: { name: 'activity-agent', version: '1' },
      agentCapabilities: {},
      protocolVersion: 1,
      start: async () => undefined,
      prompt: async () => ({ stopReason: 'end_turn' }) as never,
      close: async () => undefined,
    })
    const adapter = new AcpProfileAdapter(
      'activity',
      profile,
      seam(),
      (id) => sessions.get(id),
      ledgerFor(failingSidecar),
      undefined,
      runtimeFactory,
      failingSidecar,
    )
    const chunks: unknown[] = []
    for await (const chunk of adapter.stream(request('session-4', message))) chunks.push(chunk)
    expect(
      chunks.some(
        (chunk) =>
          typeof chunk === 'object' &&
          chunk !== null &&
          'type' in chunk &&
          (chunk as { type?: unknown }).type === 'finish',
      ),
    ).toBe(true)
    expect((await sidecar.readRecoveryState('session-4' as never))?.kind).toBe('healthy')
    expect(append).toHaveBeenCalledWith(
      'session-4',
      expect.objectContaining({
        kind: 'degradation',
        data: expect.objectContaining({
          code: 'activity-head-unavailable',
          items: [{ type: 'activity-head', reason: 'activity cursor could not be read at turn finish' }],
        }),
      }),
    )
  })

  it('audits unsupported assistant content without persisting its payload or changing a successful finish', async () => {
    const { sidecar } = activitySidecar('dsh-acp-answer-content-')
    const message = user('describe this')
    const sessions = new Map<string, SessionLike>([['answer-content', session(message)]])
    const secretBytes = 'base64-private-payload'
    const runtimeFactory = (): AcpProfileRuntime => ({
      acpSessionId: 'answer-agent',
      start: async () => undefined,
      prompt: async (_content, onUpdate) => {
        onUpdate({
          sessionId: 'answer-agent',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'audio', data: secretBytes, mimeType: 'audio/wav' },
          },
        } as never)
        return { stopReason: 'end_turn' } as never
      },
      close: async () => undefined,
    })
    const adapter = new AcpProfileAdapter(
      'activity',
      profile,
      seam(),
      (id) => sessions.get(id),
      ledgerFor(sidecar),
      undefined,
      runtimeFactory,
      sidecar,
    )
    const chunks: unknown[] = []
    for await (const chunk of adapter.stream(request('answer-content', message))) chunks.push(chunk)
    const entries = await sidecar.list('answer-content' as never)
    const degradation = entries.find((entry) => entry.kind === 'degradation')
    expect(degradation?.data).toMatchObject({
      code: 'unsupported-chunk-content',
      items: [{ type: 'audio', reason: 'non-text ACP answer content was rendered with a safe text fallback' }],
    })
    expect(JSON.stringify(degradation)).not.toContain(secretBytes)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect((await sidecar.readRecoveryState('answer-content' as never))?.kind).toBe('healthy')
  })

  it('settles a definitely undispatched Host tool without creating a recovery gate', async () => {
    const { sidecar } = activitySidecar('dsh-acp-tool-not-dispatched-')
    const sessionId = 'not-dispatched-session'
    const message = user('run the tool')
    const sessions = new Map<string, SessionLike>([[sessionId, session(message)]])
    const beginDispatch = vi.spyOn(sidecar, 'beginDispatch')
    let promptCount = 0
    let restoreCount = 0
    let closeCount = 0
    const instances: Array<{ active: boolean }> = []
    const runtimeFactory = vi.fn((): AcpProfileRuntime => {
      const instance = { active: false }
      instances.push(instance)
      return {
        acpSessionId: 'agent-not-dispatched',
        start: async () => {
          instance.active = true
        },
        restore: async (binding: { agentSessionId: string }) => {
          restoreCount++
          if (!instance.active) throw new Error('Agent does not advertise session restore')
          if (binding.agentSessionId !== 'agent-not-dispatched') throw new Error('binding mismatch')
          return 'reused' as const
        },
        prompt: async (_content, onUpdate) => {
          promptCount++
          if (promptCount === 1) throw new AcpHostSettlementError('ACP_HOST_TOOL_NOT_DISPATCHED')
          onUpdate({
            sessionId: 'agent-not-dispatched',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'next step succeeded' } },
          })
          return { stopReason: 'end_turn' } as never
        },
        close: async () => {
          closeCount++
          instance.active = false
        },
      }
    })
    const adapter = new AcpProfileAdapter(
      'not-dispatched',
      profile,
      seam(),
      (id) => sessions.get(id),
      ledgerFor(sidecar),
      undefined,
      runtimeFactory,
      sidecar,
    )
    await expect(async () => {
      for await (const _chunk of adapter.stream(request(sessionId, message))) {
        // Drain the public stream so the adapter's settlement path completes.
      }
    }).rejects.toMatchObject({ code: 'ACP_HOST_TOOL_NOT_DISPATCHED' })
    const dispatchKey = beginDispatch.mock.calls[0]?.[0].key
    expect(dispatchKey).toBeDefined()
    expect(await sidecar.readDispatch(sessionId as never, dispatchKey!)).toMatchObject({ state: 'settled' })
    expect(await sidecar.readRecoveryState(sessionId as never)).toMatchObject({ kind: 'healthy' })
    expect(runtimeFactory).toHaveBeenCalledOnce()
    expect(instances[0]?.active).toBe(true)
    expect(closeCount).toBe(0)

    const nextMessage = user('a new step after confirmed non-dispatch')
    sessions.set(sessionId, session(nextMessage))
    const nextChunks: unknown[] = []
    for await (const chunk of adapter.stream(request(sessionId, nextMessage))) nextChunks.push(chunk)
    const nextDispatchKey = beginDispatch.mock.calls[1]?.[0].key
    expect(nextDispatchKey).toBeDefined()
    expect(nextDispatchKey).not.toBe(dispatchKey)
    expect(await sidecar.readDispatch(sessionId as never, nextDispatchKey!)).toMatchObject({ state: 'settled' })
    expect(promptCount).toBe(2)
    expect(runtimeFactory).toHaveBeenCalledOnce()
    expect(restoreCount).toBe(1)
    expect(closeCount).toBe(0)
    expect(instances[0]?.active).toBe(true)
    expect(nextChunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    await adapter.close()
    expect(closeCount).toBe(1)
    expect(instances[0]?.active).toBe(false)
  })

  it('retains an explicit CodeBuddy runtime for a later same-binding refresh after transient pre-dispatch failure', async () => {
    const { sidecar } = activitySidecar('dsh-acp-codebuddy-refresh-retry-')
    const sessionId = 'codebuddy-refresh-session'
    const firstMessage = user('continue the existing CodeBuddy session')
    const sessions = new Map<string, SessionLike>([[sessionId, session(firstMessage)]])
    let refreshPending = false
    let failRefreshOnce = true
    let promptCount = 0
    let restoreCount = 0
    let closeCount = 0
    let retirementCount = 0
    let refreshed = false
    const runtimeFactory = vi.fn((options: AcpSessionRuntimeOptions): AcpProfileRuntime => {
      expect(options.refreshSessionAfterCancelledPrompt?.(undefined)).toBe(true)
      return {
        acpSessionId: 'agent-codebuddy-refresh',
        agentInfo: { name: 'codebuddy-code', version: '2.161.2' },
        agentCapabilities: { loadSession: true },
        protocolVersion: 1,
        start: async () => undefined,
        restore: async (binding) => {
          restoreCount += 1
          expect(binding.agentSessionId).toBe('agent-codebuddy-refresh')
          if (refreshPending && failRefreshOnce) {
            failRefreshOnce = false
            throw new AcpSessionRefreshRetryError(new Error('transient load transport failure'))
          }
          if (refreshPending) {
            refreshPending = false
            refreshed = true
          }
          return refreshed ? 'loaded' : 'reused'
        },
        get lastRestoreRefreshedCancelledSession() {
          return refreshed
        },
        get cancelledSessionRefreshPending() {
          return refreshPending
        },
        prompt: async (_content, onUpdate) => {
          promptCount += 1
          if (promptCount === 1) {
            refreshPending = true
            return { stopReason: 'cancelled' } as never
          }
          onUpdate({
            sessionId: 'agent-codebuddy-refresh',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'continued' } },
          } as never)
          return { stopReason: 'end_turn' } as never
        },
        retireCancelledSession: async () => {
          retirementCount += 1
          closeCount += 1
        },
        close: async () => {
          closeCount += 1
        },
      }
    })
    const adapter = new AcpProfileAdapter(
      'codebuddy-code',
      () => ({ ...profile(), runtime: 'codebuddy' }),
      seam(),
      (id) => sessions.get(id),
      ledgerFor(sidecar),
      undefined,
      runtimeFactory,
      sidecar,
    )
    const requestFor = (message: ReturnType<typeof user>) =>
      markAgentLoopRequest({ ...request(sessionId, message), provider: 'acp-codebuddy-code' })
    try {
      const firstChunks: unknown[] = []
      for await (const chunk of adapter.stream(requestFor(firstMessage))) firstChunks.push(chunk)
      expect(firstChunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'aborted' } })
      expect(retirementCount).toBe(1)
      expect(await sidecar.readRecoveryState(sessionId as never)).toMatchObject({ kind: 'healthy' })

      const failedRefreshMessage = user('continue after the cancellation')
      sessions.set(sessionId, session(failedRefreshMessage))
      await expect(async () => {
        for await (const _chunk of adapter.stream(requestFor(failedRefreshMessage))) {
          // Drain the failed pre-dispatch stream.
        }
      }).rejects.toMatchObject({ code: 'ACP_SESSION_REFRESH_FAILED' })
      expect(await sidecar.readRecoveryState(sessionId as never)).toMatchObject({ kind: 'healthy' })
      expect(runtimeFactory).toHaveBeenCalledOnce()
      expect(closeCount).toBe(1)
      expect(promptCount).toBe(1)

      const retryMessage = user('continue after the temporary refresh failure')
      sessions.set(sessionId, session(retryMessage))
      const nextChunks: unknown[] = []
      for await (const chunk of adapter.stream(requestFor(retryMessage))) nextChunks.push(chunk)
      expect(nextChunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      expect(runtimeFactory).toHaveBeenCalledOnce()
      expect(restoreCount).toBe(2)
      expect(promptCount).toBe(2)
      expect(closeCount).toBe(1)
      expect(await sidecar.readRecoveryState(sessionId as never)).toMatchObject({ kind: 'healthy' })
    } finally {
      await adapter.close()
      expect(closeCount).toBe(2)
    }
  })

  it('shares quarantined Host owners and WAL fallback across adapter replacement until explicit recovery', async () => {
    const { sidecar } = activitySidecar('dsh-acp-host-owner-adapter-')
    const hostRoot = new Context()
    const sessionId = 'host-owner-session'
    const message = user('continue after tool recovery')
    const sessions = new Map<string, SessionLike>([[sessionId, session(message)]])
    const callSettled = Promise.withResolvers<void>()
    let pending = true
    const runtimeFactory = (): AcpProfileRuntime => ({
      acpSessionId: 'agent-host-owner',
      start: async () => undefined,
      prompt: async () => {
        throw new AcpClientError('crash', 'ACP transport closed before a response was confirmed')
      },
      close: async () => undefined,
      hasPendingHostCalls: () => pending,
      waitForHostCallsSettled: () => callSettled.promise,
    })
    const writeRecovery = sidecar.writeRecoveryState.bind(sidecar)
    const beginDispatch = vi.spyOn(sidecar, 'beginDispatch')
    vi.spyOn(sidecar, 'writeRecoveryState').mockImplementation(async (state, options) => {
      if (state.kind === 'outcome-unknown') throw new Error('injected recovery WAL failure')
      await writeRecovery(state, options)
    })
    const makeAdapter = (id: string) =>
      new AcpProfileAdapter(
        id,
        profile,
        seam(),
        (key) => sessions.get(key),
        ledgerFor(sidecar),
        undefined,
        runtimeFactory,
        sidecar,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        hostRoot,
      )
    const first = makeAdapter('first-profile')
    await expect(async () => {
      for await (const _chunk of first.stream(request(sessionId, message))) {
        // Drain the public stream so the adapter's settlement path completes.
      }
    }).rejects.toMatchObject({ code: 'ACP_CRASH' })
    const fallbackAdapter = makeAdapter('replacement-profile')
    expect(fallbackAdapter.recoveryStateFallback(sessionId)).toMatchObject({
      kind: 'outcome-unknown',
      detail: 'ACP prompt ended before its remote outcome was confirmed',
    })
    await expect(fallbackAdapter.rebindBlank(sessionId)).rejects.toMatchObject({ code: 'ACP_RECOVERY_REQUIRED' })
    const blockedChunks: unknown[] = []
    await expect(async () => {
      for await (const chunk of fallbackAdapter.stream(request(sessionId, message))) blockedChunks.push(chunk)
    }).rejects.toMatchObject({ code: 'ACP_RECOVERY_REQUIRED' })

    pending = false
    callSettled.resolve()
    await fallbackAdapter.rebindBlank(sessionId)
    const dispatchKey = beginDispatch.mock.calls[0]?.[0].key
    expect(dispatchKey).toBeDefined()
    expect(await sidecar.readRecoveryState(sessionId as never)).toMatchObject({
      kind: 'healthy',
      lastUserAction: 'rebind-blank',
    })
    expect(await sidecar.readDispatch(sessionId as never, dispatchKey!)).toBeUndefined()
    expect(fallbackAdapter.recoveryStateFallback(sessionId)).toBeUndefined()
  })

  it('projects a tool failure after external Stop as cancelled while retaining the provider result', async () => {
    const { sidecar } = activitySidecar('dsh-acp-stop-tool-status-')
    const sessionId = 'stop-tool-status'
    const message = user('run a long command')
    const controller = new AbortController()
    const toolStarted = Promise.withResolvers<void>()
    const runtimeFactory = (): AcpProfileRuntime => ({
      acpSessionId: 'agent-stop-tool-status',
      start: async () => undefined,
      prompt: async (_content, onUpdate, signal) => {
        onUpdate({
          sessionId: 'agent-stop-tool-status',
          update: { sessionUpdate: 'tool_call', toolCallId: 'stop-call', title: 'Run', status: 'pending' },
        } as never)
        onUpdate({
          sessionId: 'agent-stop-tool-status',
          update: { sessionUpdate: 'tool_call_update', toolCallId: 'stop-call', status: 'in_progress' },
        } as never)
        toolStarted.resolve()
        if (!signal?.aborted)
          await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }))
        onUpdate({
          sessionId: 'agent-stop-tool-status',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'stop-call',
            status: 'failed',
            rawOutput: { error: 'command interrupted by Stop' },
            content: [{ type: 'text', text: 'provider cancellation detail' }],
          },
        } as never)
        return { stopReason: 'cancelled' } as never
      },
      close: async () => undefined,
    })
    const adapter = new AcpProfileAdapter(
      'stop-tool-status',
      profile,
      seam(),
      () => session(message),
      ledgerFor(sidecar),
      undefined,
      runtimeFactory,
      sidecar,
    )
    try {
      const stopped = drain(adapter.stream({ ...request(sessionId, message), signal: controller.signal }))
      await toolStarted.promise
      controller.abort(new DOMException('Stopped', 'AbortError'))
      await stopped

      const activity = (await sidecar.activitySnapshot(sessionId as never)).find((row) =>
        row.activityId.endsWith(':tool:stop-call'),
      )
      expect(activity).toMatchObject({ status: 'cancelled' })
      expect(activity?.rawDetail).toContain('"providerStatus":"failed"')
      expect(activity?.rawDetail).toContain('"rawOutput":{"error":"command interrupted by Stop"}')
      expect(activity?.rawDetail).toContain('provider cancellation detail')
    } finally {
      await adapter.close()
    }
  })
})
