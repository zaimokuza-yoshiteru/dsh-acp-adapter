import { describe, expect, it } from 'vitest'
import { defaultState, planDefault } from '../../scripts/npm-default.ts'

const name = '@zaimokuza/dsh-acp-adapter'
const dsh = '@deepseek-ai/dsh'
const target = '0.4.0-rc.2'
const version = '0.4.0-rc.2.10'
const previous = '0.4.0-rc.2.9'
function release(v: string, host = target, deprecated?: string) {
  return { name, version: v, engines: { dsh: host }, dist: { integrity: 'checked' }, ...(deprecated && { deprecated }) }
}
function registry(pkg: string, latest: string, ...items: Array<ReturnType<typeof release>>) {
  return {
    name: pkg,
    'dist-tags': { latest },
    versions: Object.fromEntries(items.map((item) => [item.version, item])),
    time: {},
  }
}
function snapshot(v = version, host = target, latest = previous, ...others: ReturnType<typeof release>[]) {
  const candidate = release(v, host)
  return defaultState(
    candidate,
    registry(dsh, host, { ...release(host), name: dsh }),
    registry(name, latest, release(latest), candidate, ...others),
  )
}
describe('matching npm defaults', () => {
  it('compares numeric patches on the current DSH host and ignores other host lines and deprecated builds', async () => {
    const state = snapshot(
      version,
      target,
      previous,
      release('0.4.0-rc.2.11', target, 'withdrawn'),
      release('0.4.1-rc.1.1', '0.4.1-rc.1'),
    )
    expect(await planDefault(state)).toBe(true)
    expect(await planDefault(snapshot('0.4.0', '0.4.0'))).toBe(true)
    expect(await planDefault(snapshot(version, target, version))).toBe(false)
  })
  it('refuses stale tags and downgrades even across host lines', async () => {
    await expect(planDefault(snapshot(version, target, previous, release('0.4.0-rc.2.11')))).rejects.toThrow(
      'newer compatible',
    )
    await expect(planDefault(snapshot(version, target, '0.5.0', release('0.5.0', '0.5.0')))).rejects.toThrow(
      'downgrade',
    )
  })
  it('does not promote Alpha, a withdrawn build or a different DSH version', () => {
    expect(() => snapshot('0.4.1-alpha.1.1', '0.4.1-alpha.1')).toThrow('supported RC')
    expect(() => snapshot('0.4.1-alpha.1.1')).toThrow('channel')
    expect(() => snapshot(version, target, previous, release(version, target, 'withdrawn'))).toThrow('deprecated')
    expect(() => snapshot(version, target, previous, release(version, '0.4.0-rc.1'))).toThrow()
    expect(() =>
      defaultState(
        release(version),
        registry(dsh, '0.4.0', { ...release('0.4.0'), name: dsh }),
        registry(name, version, release(version)),
      ),
    ).toThrow('does not target')
  })
  it('invalidates an approved plan when another patch appears, latest moves or the integrity changes', () => {
    const original = snapshot()
    for (const state of [
      snapshot(version, target, previous, release('0.4.0-rc.2.11')),
      snapshot(version, target, version),
      snapshot(version, target, previous, { ...release(version), dist: { integrity: 'changed' } }),
    ]) {
      expect(state.fingerprint).not.toBe(original.fingerprint)
    }
  })
})
