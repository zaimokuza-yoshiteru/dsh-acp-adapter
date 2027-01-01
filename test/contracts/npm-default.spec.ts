import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  confirmedRegistry,
  confirmTags,
  defaultState,
  planDefault,
  waitForDownload,
} from '../../scripts/npm-default.ts'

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
      snapshot(version, target, previous, { ...release(previous), dist: { integrity: 'changed' } }),
      snapshot(version, target, previous, release(previous, '0.4.0-rc.1')),
    ]) {
      expect(state.fingerprint).not.toBe(original.fingerprint)
    }
  })

  it('requires an exact host for the upgrade baseline and retains it across host changes', () => {
    const old = release('0.4.0-rc.1.4', '0.4.0-rc.1')
    expect(snapshot(version, target, old.version, old)).toMatchObject({ previousHost: '0.4.0-rc.1', target })
    expect(() => snapshot(version, target, old.version, release(old.version, 'latest'))).toThrow(/baseline/)
  })
  it('re-reads a stale host before skipping and refuses to verify a persistently stale adapter', async () => {
    const pending = [registry(dsh, '0.4.0-rc.1'), { latest: target }, registry(dsh, target), { latest: target }]
    const read = async () => Response.json(pending.shift())
    const pause = async () => {}
    expect((await confirmedRegistry(dsh, 'next', read, pause))['dist-tags'].latest).toBe(target)
    let reads = 0
    const stale: typeof fetch = async (url) => {
      reads++
      return Response.json(String(url).endsWith('/dist-tags') ? { latest: previous } : registry(name, version))
    }
    await expect(confirmedRegistry(name, 'next', stale, pause)).rejects.toThrow(/live latest disagree/)
    expect(reads).toBe(6)
  })
  it('blocks a stale registry response if live tags moved while approval was pending', async () => {
    const cached = { ...registry(name, previous, release(previous)), 'dist-tags': { latest: previous, next: version } }
    await expect(confirmTags(cached, 'next', async () => Response.json(cached['dist-tags']))).resolves.toBeUndefined()
    for (const tags of [
      { latest: version, next: version },
      { latest: previous, next: '0.4.0-rc.2.11' },
    ]) {
      await expect(confirmTags(cached, 'next', async () => Response.json(tags))).rejects.toThrow(/disagree/)
    }
  })
})

describe('public npm install before approval', () => {
  const source = release(version)
  const asset = Buffer.from('frozen release')
  const tarball = `https://registry.npmjs.org/${name}/-/dsh-acp-adapter-${version}.tgz`
  const integrity = 'sha512-' + createHash('sha512').update(asset).digest('base64')
  const index = (dist = { tarball, integrity }) => Response.json(registry(name, previous, { ...source, dist }))

  it('waits for both the install index and the standard tarball, even after publishing succeeded', async () => {
    const fetched: string[] = []
    const replies = [
      Response.json(registry(name, previous)),
      index(),
      new Response(null, { status: 404 }),
      index(),
      new Response(asset),
    ]
    await waitForDownload(
      source,
      asset,
      async (url, init) => {
        fetched.push(String(url))
        if (url === tarball) expect(init?.redirect).toBe('error')
        else expect(new Headers(init?.headers).get('accept')).toBe('application/vnd.npm.install-v1+json')
        return replies.shift()!
      },
      async () => {},
    )
    expect(fetched.filter((url) => url === tarball)).toHaveLength(2)
    expect(replies).toHaveLength(0)
  })

  it('never follows a substituted download or retries a different digest or payload', async () => {
    for (const dist of [
      { tarball: 'https://example.org/wrong', integrity },
      { tarball, integrity: 'wrong' },
    ]) {
      await expect(waitForDownload(source, asset, async () => index(dist))).rejects.toThrow(/location|integrity/)
    }
    await expect(
      waitForDownload(source, asset, async (url) => (url === tarball ? new Response('different') : index())),
    ).rejects.toThrow(/differs/)
  })

  it('stops after a bounded propagation wait without publishing again', async () => {
    await expect(
      waitForDownload(
        source,
        asset,
        async () => Response.json(registry(name, previous)),
        async () => {},
      ),
    ).rejects.toThrow(/Retry npm-default only/)
  })
})
