import { describe, expect, it, vi } from 'vitest'
import {
  bindingOwnerOf,
  recoveryViewWithLocalStatus,
} from '../../../src/host/composition/installed-profile-registry.ts'
import type { AcpBindingRecord, AcpRecoveryState } from '../../../src/persistence/sidecar.ts'

it('reports only a session-specific replacement flag until a matching blank reset has completed', async () => {
  const binding: AcpBindingRecord = {
    time: 4,
    profileId: 'a',
    provider: 'acp-a',
    agentSessionId: 'native-id',
    generation: 4,
    canonicalCwd: '/workspace',
    launchFingerprint: { profileInstance: 'private-first', command: 'private', args: [], envKeys: [] },
    agent: {},
    protocolVersion: 1,
    capabilityHash: 'fixture',
    configHash: 'fixture',
    bindingEpoch: 4,
    committedPromptOrdinal: 1,
    historyBaseSeq: 0,
    establishedAt: 0,
    dshCommittedSeq: 4,
  }
  const readLatestBinding = vi.fn(async () => ({ status: 'ok' as const, binding }))
  const readRecoveryState = vi.fn<() => Promise<AcpRecoveryState | undefined>>()
  const read = (instance: string) =>
    bindingOwnerOf('session-1', new Map([['a', instance]]), { readLatestBinding, readRecoveryState }, () => 'acp-a')
  const current = { provider: 'acp-a' }
  const prior = { ...current, replacedAgent: true }
  expect(await read('private-first')).toEqual(current)
  expect(readRecoveryState).not.toHaveBeenCalled()
  expect(await read('private-second')).toEqual(prior)
  const reset: AcpRecoveryState = {
    dshSessionId: 'session-1',
    kind: 'healthy',
    lastUserAction: 'rebind-blank',
    provider: 'acp-a',
    acpSessionId: 'native-id',
    generation: 5,
    updatedAt: 10,
  }
  for (const mismatch of [{ generation: 3 }, { acpSessionId: 'another-id' }, { provider: 'acp-b' }]) {
    readRecoveryState.mockResolvedValueOnce({ ...reset, ...mismatch })
    expect(await read('private-second')).toEqual(prior)
  }
  readRecoveryState.mockResolvedValueOnce(reset)
  expect(await read('private-second')).toEqual(current)
  readLatestBinding.mockRejectedValueOnce(new Error('storage unavailable'))
  await expect(read('private-second')).rejects.toThrow('storage unavailable')
})

it('does not trust a reused route name when the original binding is unreadable', async () => {
  const sidecar = {
    readLatestBinding: vi.fn(async () => ({ status: 'outdated' as const })),
    readRecoveryState: vi.fn(),
  }
  const header = vi.fn(() => 'acp-a')
  const current = new Map([['a', 'reinstalled']])
  const read = () => bindingOwnerOf('session-1', current, sidecar, header)
  await expect(read()).rejects.toThrow('Cannot verify the reinstalled Agent binding')
  header.mockReturnValueOnce('acp-other')
  await expect(read()).resolves.toBeUndefined()
  await expect(bindingOwnerOf('session-1', new Map(), sidecar, header)).resolves.toBeUndefined()
  await expect(
    bindingOwnerOf('session-1', current, { ...sidecar, readLatestBinding: async () => undefined }, header),
  ).resolves.toBeUndefined()
  expect(header).toHaveBeenCalledTimes(2)
  expect(sidecar.readRecoveryState).not.toHaveBeenCalled()
})

describe('ACP recovery view settlement context', () => {
  it('adds volatile settlement status to healthy views only', () => {
    const state: AcpRecoveryState = { dshSessionId: 'session-1', kind: 'healthy', updatedAt: 10 }
    const view = recoveryViewWithLocalStatus('session-1', state, 'saving-results')
    expect(view).toMatchObject({ kind: 'healthy', localStatus: 'saving-results', updatedAt: 10 })
    expect(recoveryViewWithLocalStatus('session-1', state, undefined)).toMatchObject({ kind: 'healthy' })
    expect(recoveryViewWithLocalStatus('session-1', undefined, undefined)).toBeUndefined()
  })

  it('only announces reconnection on send when the interrupted dispatch is recorded', () => {
    const state: AcpRecoveryState = {
      dshSessionId: 'session-1',
      kind: 'outcome-unknown',
      cause: 'transport-disconnected',
      updatedAt: 10,
    }
    expect(recoveryViewWithLocalStatus('session-1', state, undefined)?.cause).toBeNull()
    expect(
      recoveryViewWithLocalStatus('session-1', { ...state, disconnectedDispatchKey: 'step-1' }, undefined)?.cause,
    ).toBe('transport-disconnected')
  })

  it('keeps a real unknown outcome ahead of temporary settlement status', () => {
    const state: AcpRecoveryState = {
      dshSessionId: 'session-1',
      kind: 'outcome-unknown',
      cause: 'steering-uncertain',
      updatedAt: 10,
    }
    expect(recoveryViewWithLocalStatus('session-1', state, 'storage-error')).toMatchObject({
      kind: 'outcome-unknown',
      cause: 'steering-uncertain',
    })
    expect(recoveryViewWithLocalStatus('session-1', state, 'storage-error')).not.toHaveProperty('localStatus')
  })
})
