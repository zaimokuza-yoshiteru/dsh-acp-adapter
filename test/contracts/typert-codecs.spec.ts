import { describe, expect, it } from 'vitest'
import { TYPERT } from '../../lib/typert.host.js'
import { TYPERT_REMOTE } from '../../lib/typert.remote-client.js'

interface Codec {
  mode: string
  create(): { parse(value: unknown): unknown }
}

interface Descriptor {
  method: string
  parameters: { codec: Codec }[]
  result: Codec
}

describe('generated RPC codecs from the published factory generator', () => {
  const host = TYPERT as { schemas: unknown[]; invocations: Descriptor[] }
  const remote = TYPERT_REMOTE as unknown as { descriptors: Descriptor[] }

  it('does not introduce named schema exports requiring a separate migration', () => {
    expect(host.schemas).toEqual([])
    expect(remote.descriptors.map((d) => d.method)).toEqual(host.invocations.map((d) => d.method))
  })

  for (const [face, descriptors] of [
    ['host', host.invocations],
    ['remote', remote.descriptors],
  ] as const) {
    it(`${face}: provides native strict validator factories`, () => {
      expect(descriptors.length).toBeGreaterThan(0)
      for (const descriptor of descriptors) {
        for (const codec of [...descriptor.parameters.map((p) => p.codec), descriptor.result]) {
          if (codec.mode !== 'strict') continue
          expect(codec).not.toHaveProperty('schema')
          expect(typeof codec.create().parse).toBe('function')
        }
      }
    })

    it(`${face}: accepts valid requests/results and rejects malformed payloads through native factories`, () => {
      const descriptor = descriptors.find((d) => d.method === 'backendOf')!
      {
        const input = descriptor.parameters[0]!.codec.create()
        const output = descriptor.result.create()
        expect(input.parse('session-1')).toBe('session-1')
        expect(() => input.parse({ sessionId: 'session-1' })).toThrow()
        expect(output.parse({ state: 'established', provider: 'acp:devin' })).toEqual({
          state: 'established',
          provider: 'acp:devin',
        })
        const replaced = { state: 'established', provider: 'acp-devin', acpBinding: true, replacedAgent: true }
        expect(output.parse(replaced)).toEqual(replaced)
        expect(() => output.parse({ ...replaced, replacedAgent: 'private identity' })).toThrow()
        const routes = descriptors.find((d) => d.method === 'ownedProviderRoutes')!.result.create()
        const reused = {
          providers: ['acp-devin'],
          historicalProviders: ['acp-devin'],
          reinstalledProviders: ['acp-devin'],
        }
        expect(routes.parse(reused)).toEqual(reused)
        expect(() => output.parse({ state: 'established' })).toThrow()
        expect(() => output.parse({ state: 'unknown' })).toThrow()
      }
      const health = descriptors.find((d) => d.method === 'health')!
      const result = health.result.create()
      const states = ['saved-unverified', 'ready', 'auth-required', 'unavailable', 'incompatible']
      const base = {
        id: 'codex',
        name: 'Codex',
        command: 'codex',
        args: [],
        loginHint: null,
        executable: true,
        version: null,
        probe: { status: 'never', at: null },
      }
      for (const state of states) {
        expect(result.parse({ providers: [{ ...base, state }], liveSessions: null })).toMatchObject({
          providers: [{ state }],
        })
      }
      expect(() => result.parse({ providers: [{ ...base, state: 'unknown' }], liveSessions: null })).toThrow()
    })

    it(`${face}: transports explicit account credit access alongside decimal balances`, () => {
      const account = descriptors.find((d) => d.method === 'accountUsage')!
      const codec = account.result.create()
      const peek = account.parameters[2]!.codec.create()
      expect(peek.parse(true)).toBe(true)
      expect(() => peek.parse('true')).toThrow()
      const automatic = account.parameters[3]!.codec.create()
      expect(automatic.parse(undefined)).toBeUndefined()
      expect(automatic.parse(true)).toBe(true)
      expect(automatic.parse(false)).toBe(false)
      expect(() => automatic.parse('true')).toThrow()
      const base = { status: 'ready', provider: 'codex', checkedAt: 1, plan: 'Business', windows: [] }
      for (const credits of ['0', '1.25', { kind: 'unlimited' }, { kind: 'available' }, null]) {
        const view = { ...base, credits }
        expect(codec.parse(view)).toEqual(view)
      }
      expect(() => codec.parse({ ...base, credits: { kind: 'unknown' } })).toThrow()
      for (const reason of ['quota-failed', 'quota-not-reported']) {
        const partial = { ...base, status: 'partial', credits: null, reason }
        expect(codec.parse(partial)).toEqual(partial)
      }
      const stale = { ...base, status: 'partial', reason: 'quota-failed', credits: '0', stale: true }
      expect(codec.parse(stale)).toEqual(stale)
      expect(() => codec.parse({ ...stale, stale: 'true' })).toThrow()
      expect(() => codec.parse({ ...base, credits: null, reason: 'raw CLI diagnostic' })).toThrow()
    })

    it(`${face}: carries the current command directory and its connection identity through both session reads`, () => {
      const snapshot = {
        sessionId: 'session',
        profileId: 'agent',
        freshness: 'live',
        editable: false,
        configOptions: null,
        modes: null,
        currentModeId: null,
        contextUsage: null,
        note: null,
        nativeCommands: {
          connectionId: 'connection',
          commands: [{ name: 'plan', description: 'Plan', inputHint: 'topic' }],
        },
      }
      expect(
        descriptors
          .find((d) => d.method === 'agentSessionSnapshot')!
          .result.create()
          .parse(snapshot),
      ).toEqual(snapshot)
      const frame = { type: 'changed', snapshot }
      expect(
        descriptors
          .find((d) => d.method === 'agentSessionFollow')!
          .result.create()
          .parse(frame),
      ).toEqual(frame)
    })
  }
})
