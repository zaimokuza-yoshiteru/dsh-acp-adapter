import { describe, expect, it, vi } from 'vitest'
import { composeEntries, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import {
  authenticatedBootstrap,
  assertComposedDump,
  assertAcpConfigSentinel,
  assertInstalledSpec,
  assertOnlyBundleCompositionChanged,
  assertBundleRemoved,
  assertTarballEntries,
  bootAndCheck,
  ownInstallHost,
  parseArgs,
  parseAuthenticatedStartupUrl,
  redactGateOutput,
  waitForAuthenticatedBootstrap,
} from '../../scripts/install-gate.ts'
import { DSH_SOURCE_TAG } from '../../scripts/dsh-target.ts'
import { findMissingRuntimeImports, verifyPublicTypes } from '../../scripts/verify-runtime-closure.ts'

describe('DSH clean-install gate contracts', () => {
  const stockPreset = `- id: preset-standard
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: standard
    plugins:
      - id: tool-bash
        name: '@deepseek-ai/dsh-tool-bash'
        disabled: !!js process.platform === 'win32'
- id: default-preset
  config:
    preset: standard
`
  const adapterRow = `- id: dsh-acp-adapter
  name: '@zaimokuza/dsh-acp-adapter'
  config:
    devinReviewModel: swe-1-6-fast
`
  const acpPreset = `- id: preset-acp-adapter
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: acp-adapter
    plugins:
      - id: tool-bash
        name: '@deepseek-ai/dsh-tool-bash'
        disabled: !!js process.platform === 'win32'
      - id: tool-skill
        name: '@deepseek-ai/dsh-tool-skill'
`

  it('recognizes both retired preset layouts only when upgrading from older packages', () => {
    const current = stockPreset + adapterRow
    const group = '- id: acp-legacy-presets\n  group: true\n  config:\n    - id: preset-acp-adapter\n'
    for (const previous of [current + acpPreset, current + group]) {
      expect(() => assertOnlyBundleCompositionChanged(previous, current)).not.toThrow()
    }
    expect(() => assertOnlyBundleCompositionChanged(stockPreset, current)).not.toThrow()
    expect(() => assertOnlyBundleCompositionChanged(current, stockPreset)).not.toThrow()
  })

  it('ships only the adapter even when the profile has a saved override for the removed preset', () => {
    const patch = loadOverlayPatches('dsh', fileURLToPath(new URL('../../cordis.patch.yml', import.meta.url)))
    const override = { id: 'preset-acp-adapter', name: '@deepseek-ai/dsh-agent-preset', disabled: true }
    const rows = composeEntries([patch, [override]])
    expect(rows).toEqual([{ id: 'dsh-acp-adapter', name: '@zaimokuza/dsh-acp-adapter', config: {} }])
  })

  it('still rejects changes to the user default or a same-id tool in a native preset', () => {
    const before = stockPreset + adapterRow + acpPreset
    const changedTool = stockPreset.replace("process.platform === 'win32'", 'true') + adapterRow
    const changedDefault = stockPreset.replace('preset: standard', 'preset: acp-adapter') + adapterRow
    expect(() => assertOnlyBundleCompositionChanged(before, changedTool)).toThrow(/outside this bundle/)
    expect(() => assertOnlyBundleCompositionChanged(before, changedDefault)).toThrow(/outside this bundle/)
    const changedTag = stockPreset.replace("!!js process.platform === 'win32'", '"process.platform === \'win32\'"')
    expect(() => assertOnlyBundleCompositionChanged(stockPreset, changedTag)).toThrow(/outside this bundle/)
  })

  it('requires the current and retired rows to be absent after uninstall', () => {
    expect(() => assertBundleRemoved(stockPreset)).not.toThrow()
    expect(() => assertBundleRemoved(stockPreset + adapterRow)).toThrow(/dsh-acp-adapter remains/)
    expect(() => assertBundleRemoved(stockPreset + acpPreset)).toThrow(/preset-acp-adapter remains/)
    expect(() => assertBundleRemoved(stockPreset + '- id: acp-legacy-presets\n')).toThrow(/acp-legacy-presets remains/)
  })

  it('parses an isolated host and tarball without touching user profile state', () => {
    const parsed = parseArgs(['--host-root', '../alpha', '--tgz', './adapter.tgz', '--skip-boot'])
    expect(basename(parsed.hostRoot)).toBe('alpha')
    expect(parsed.tgz).toBeDefined()
    expect(basename(parsed.tgz!)).toBe('adapter.tgz')
    expect(parsed.spec).toBeUndefined()
    expect(parsed.updateSpec).toBeUndefined()
    expect(parsed.skipBoot).toBe(true)
  })

  it('accepts source specs and an optional explicit update spec without changing the tarball default', () => {
    expect(parseArgs(['--spec', '@zaimokuza/dsh-acp-adapter@0.2.0-rc.2.3'])).toMatchObject({
      tgz: undefined,
      spec: '@zaimokuza/dsh-acp-adapter@0.2.0-rc.2.3',
      updateSpec: undefined,
    })
    expect(
      parseArgs([
        '--spec',
        '@zaimokuza/dsh-acp-adapter@0.2.0-rc.2.2',
        '--update-spec',
        '@zaimokuza/dsh-acp-adapter@next',
      ]),
    ).toMatchObject({
      spec: '@zaimokuza/dsh-acp-adapter@0.2.0-rc.2.2',
      updateSpec: '@zaimokuza/dsh-acp-adapter@next',
    })
    expect(() => parseArgs(['--tgz', './adapter.tgz', '--spec', 'plugin'])).toThrow(/mutually exclusive/)
    expect(() => parseArgs(['--update-spec', '@zaimokuza/dsh-acp-adapter@next'])).toThrow(/requires --spec/)
  })

  const { name, version, engines } = JSON.parse(
    readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
  ) as {
    name: string
    version: string
    engines: { dsh: string }
  }
  it.each([name, `${name}@${version}`])(
    'requires %s to install the current release for the exact DSH target',
    (spec) => {
      expect(() => assertInstalledSpec(spec, { name, version, engines })).not.toThrow()
      expect(() => assertInstalledSpec(spec, { name, version: '0.2.0-rc.2.2', engines })).toThrow(/resolved .*expected/)
      expect(() => assertInstalledSpec(spec, { name, version })).toThrow(/engines\.dsh/)
      expect(() => assertInstalledSpec(spec, { name, version, engines: { dsh: `^${engines.dsh}` } })).toThrow(
        /engines\.dsh/,
      )
    },
  )

  it('checks identity without forcing upgrade baselines and other sources to match this release', () => {
    const baseline = { name, version: '0.2.0-rc.2.2', engines: { dsh: '0.2.0-rc.2' } }
    for (const spec of [`${name}@${baseline.version}`, `${name}@next`, './adapter.tgz']) {
      expect(() => assertInstalledSpec(spec, baseline)).not.toThrow()
      expect(() => assertInstalledSpec(spec, { ...baseline, name: 'unrelated' })).toThrow(/expected package manifest/)
      expect(() => assertInstalledSpec(spec, { name })).toThrow(/expected package manifest/)
    }
  })

  it('requires the actual previous version and its own DSH host for default promotion', () => {
    const old = { name, version: '0.4.0-rc.2.4', engines: { dsh: '0.4.0-rc.2' } }
    const spec = `${name}@${old.version}`
    const args = ['--baseline-host-root', './previous', '--spec', spec, '--update-spec', `${name}@${version}`]
    expect(basename(parseArgs(args).baselineHostRoot!)).toBe('previous')
    expect(() => parseArgs([...args, '--skip-boot'])).toThrow(/both host boots/)
    expect(() => parseArgs(args.slice(0, 4))).toThrow(/--update-spec/)
    expect(() => parseArgs(args.map((arg) => (arg === spec ? `${name}@next` : arg)))).toThrow(/exact/)
    expect(() => assertInstalledSpec(spec, old, old.engines.dsh)).not.toThrow()
    expect(() => assertInstalledSpec(spec, old, '0.4.1-rc.1')).toThrow(/engines.dsh/)
    expect(() => assertInstalledSpec(spec, { ...old, version: '0.4.0-rc.2.3' })).toThrow(/resolved/)
  })

  it('requires the stock loop/picker rows and one additive adapter row', () => {
    const dump = [
      '- id: agent-loop\n  name: @deepseek-ai/dsh-agent-loop',
      '- id: ui-model-selection\n  name: @deepseek-ai/dsh-client-ui-model-selection',
      '- id: dsh-acp-adapter\n  name: @zaimokuza/dsh-acp-adapter',
    ].join('\n')
    expect(() => assertComposedDump(dump)).not.toThrow()
    for (const id of ['preset-acp-adapter', 'acp-legacy-presets']) {
      const old = dump + '\n- id: ' + id + '\n  disabled: true\n'
      expect(() => assertComposedDump(old, 'upgrade-baseline')).not.toThrow()
      expect(() => assertComposedDump(old)).toThrow(/retired preset row/)
    }
    expect(() => assertComposedDump(dump.replace('id: agent-loop', 'id: agent-loop\n  disabled: true'))).toThrow(
      /stock agent-loop row is disabled/,
    )
    expect(() => assertComposedDump(dump.replace('id: dsh-acp-adapter', 'id: other'))).toThrow(
      /additive dsh-acp-adapter row/,
    )
  })

  it('checks an explicit ACP setting in the composed profile', () => {
    const dump = [
      '- id: agent-loop\n  name: @deepseek-ai/dsh-agent-loop',
      '- id: ui-model-selection\n  name: @deepseek-ai/dsh-client-ui-model-selection',
      "- id: dsh-acp-adapter\n  name: '@zaimokuza/dsh-acp-adapter'\n  config:\n    devinReviewModel: swe-1-6-fast",
    ].join('\n')
    expect(() => assertAcpConfigSentinel(dump)).not.toThrow()
    expect(() =>
      assertAcpConfigSentinel(dump.replace('devinReviewModel: swe-1-6-fast', 'devinReviewModel: swe-2-high')),
    ).toThrow(/sentinel was not preserved/)
  })

  it('rejects legacy and development files from a published tarball', () => {
    const valid = ['package.json', 'cordis.patch.yml', 'lib/index.js', 'lib/client.js', 'README.md', 'LICENSE']
    expect(() => assertTarballEntries(valid)).not.toThrow()
    expect(() => assertTarballEntries(valid.filter((file) => file !== 'cordis.patch.yml'))).toThrow(/cordis.patch/)
    for (const retired of [
      'legacy-acp-preset.patch.yml',
      'lib/host/composition/legacy-preset-entry.js',
      'lib/types/host/composition/legacy-preset.d.ts',
    ]) {
      expect(() => assertTarballEntries([...valid, retired])).toThrow(/forbidden development/)
    }
    expect(() => assertTarballEntries([...valid, 'experiments/old/RESULTS.md'])).toThrow(/forbidden development/)
    expect(() => assertTarballEntries([...valid, 'lib/host-compat/agent-loop.js'])).toThrow(/forbidden development/)
  })

  it('rejects development dependencies reachable through a re-export without scanning private declarations', () => {
    const dir = mkdtempSync(join(tmpdir(), 'adapter-public-types-'))
    const files = new Set(['index.d.ts', 'subprocess.d.ts'])
    const check = (packages: string[]) => verifyPublicTypes(dir, ['index.d.ts'], new Set(packages), files)
    try {
      writeFileSync(join(dir, 'index.d.ts'), 'export interface Api { ready: boolean }')
      writeFileSync(
        join(dir, 'subprocess.d.ts'),
        "export type Runtime = import('@deepseek-ai/dsh-subprocess').SubprocessRuntime",
      )
      expect(check([])).toBe(1)
      writeFileSync(join(dir, 'index.d.ts'), "export type { Runtime } from './subprocess.js'")
      expect(() => check([])).toThrow('exposes undeclared package @deepseek-ai/dsh-subprocess')
      expect(check(['@deepseek-ai/dsh-subprocess'])).toBe(2)
      files.delete('subprocess.d.ts')
      expect(() => check([])).toThrow('Missing public declaration')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects undeclared imports that only work with hoisted or development packages', () => {
    const files = ['lib/host/entry.js', 'lib/session.mjs', 'lib/actions.js']
    const entries = [
      `import 'node:fs'
       import '@agentclientprotocol/sdk/unstable'
       import 'zod/does-not-exist'
       import '../actions'
       export { z } from 'zod'
       // require('only-a-comment')
       const example = "import('only-an-example')"
       export { default } from '@deepseek-ai/schemastery'`,
      `await import('undici'); require('undeclared/subpath')`,
      'export const run = () => {}',
    ]
    expect(
      findMissingRuntimeImports(
        files,
        (file) => entries[files.indexOf(file)]!,
        new Set(['@agentclientprotocol/sdk', 'zod', 'undici']),
      ),
    ).toEqual([
      { file: 'lib/host/entry.js', specifier: 'zod/does-not-exist', resolved: '<missing package export>' },
      { file: 'lib/host/entry.js', specifier: '../actions', resolved: 'lib/actions' },
      { file: 'lib/host/entry.js', specifier: '@deepseek-ai/schemastery', resolved: '<undeclared package>' },
      { file: 'lib/session.mjs', specifier: 'undeclared/subpath', resolved: '<undeclared package>' },
    ])
  })

  it('catches a missing relative host runtime module in the tarball', () => {
    const files = [
      'lib/index.js',
      'lib/host/composition/index.js',
      'lib/host/composition/installed-profile-registry.js',
    ]
    const source = new Map([
      ['lib/index.js', 'export * from "./host/composition/index.js"'],
      ['lib/host/composition/index.js', 'import "./installed-profile-registry.js"'],
      ['lib/host/composition/installed-profile-registry.js', 'import "../../contract/config-options.js"'],
    ])
    expect(findMissingRuntimeImports(files, (file) => source.get(file) ?? '', new Set())).toEqual([
      {
        file: 'lib/host/composition/installed-profile-registry.js',
        specifier: '../../contract/config-options.js',
        resolved: 'lib/contract/config-options.js',
      },
    ])
    expect(
      findMissingRuntimeImports(
        [...files, 'lib/contract/config-options.js'],
        (file) => source.get(file) ?? '',
        new Set(),
      ),
    ).toEqual([])
  })

  it('extracts the authenticated loopback URL without accepting an unauthenticated URL', () => {
    expect(parseAuthenticatedStartupUrl('starting\ndsh web: http://127.0.0.1:3199/?token=launch-secret\n')).toBe(
      'http://127.0.0.1:3199/?token=launch-secret',
    )
    expect(parseAuthenticatedStartupUrl('dsh web: http://127.0.0.1:3199/')).toBeUndefined()
    expect(parseAuthenticatedStartupUrl('dsh web: https://example.test/?token=secret')).toBeUndefined()
  })

  it('redacts bootstrap tokens and cookie-like credentials from diagnostics', () => {
    const safe = redactGateOutput(
      'dsh web: http://127.0.0.1:3199/?token=launch-secret\nCookie: dsh-session=session-secret\nBearer bearer-secret',
    )
    expect(safe).not.toContain('launch-secret')
    expect(safe).not.toContain('session-secret')
    expect(safe).not.toContain('bearer-secret')
    expect(safe).toContain('token=<redacted>')
  })

  it.each(['missing', 'rejected', 'unrelated', 'wrong-shape'])(
    'rejects a healthy Web page with a %s plugin RPC',
    async (failure) => {
      const result = await authenticatedBootstrap('http://localhost/launch', async (input, init) => {
        if (String(input).endsWith('/launch'))
          return new Response(null, { status: 303, headers: { 'set-cookie': 'session=fixture' } })
        if (String(input).endsWith('/')) return new Response('<html>DeepSeek Harness</html>')
        if (failure === 'missing') return new Response(null, { status: 404 })
        const { rpcId } = JSON.parse(String(init?.body))
        return Response.json({
          type: 'server-response',
          rpcId: failure === 'unrelated' ? 'other' : rpcId,
          result: { ok: failure !== 'rejected', value: failure === 'wrong-shape' ? {} : { providers: [] } },
        })
      })
      expect(result.status).toBe(failure === 'missing' ? 404 : 502)
    },
  )

  it('waits for the startup URL and retries a transient authenticated 401', async () => {
    const outputs = ['starting', 'dsh web: http://127.0.0.1:3199/?token=launch-secret']
    let outputIndex = 0
    let rootAttempts = 0
    let fetchedBeforeUrl = false
    const requests: string[] = []
    const fetchImpl = async (input: URL | RequestInfo | Request, _init?: RequestInit) => {
      const url = String(input)
      requests.push(url)
      if (!parseAuthenticatedStartupUrl(outputs[Math.min(outputIndex - 1, outputs.length - 1)] ?? ''))
        fetchedBeforeUrl = true
      if (url.includes('?token=')) {
        return new Response(null, { status: 303, headers: { 'set-cookie': 'dsh-session=cookie-secret; Path=/' } })
      }
      if (url.endsWith('/api/dshAcp/ownedProviderRoutes')) {
        const { rpcId } = JSON.parse(String(_init?.body))
        return Response.json({ type: 'server-response', rpcId, result: { ok: true, value: { providers: [] } } })
      }
      rootAttempts += 1
      return rootAttempts === 1 ? new Response(null, { status: 401 }) : new Response('<__DSH_BOOT__>', { status: 200 })
    }
    // This is a deterministic fetch protocol test, not a 100 ms CPU race
    // against other workers and the browser suite.
    vi.useFakeTimers()
    try {
      const pending = waitForAuthenticatedBootstrap({
        readOutput: () => outputs[Math.min(outputIndex++, outputs.length - 1)] ?? '',
        fetchImpl,
        isAlive: () => true,
        timeoutMs: 100,
        intervalMs: 1,
      })
      await vi.runAllTimersAsync()
      const result = await pending
      expect(result.status).toBe(200)
      expect(requests).toHaveLength(5)
      expect(fetchedBeforeUrl).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('boots concurrent hosts on their own ephemeral ports and closes both before returning', async () => {
    const fixture = mkdtempSync(join(tmpdir(), 'dsh-install-host-contract-'))
    try {
      mkdirSync(join(fixture, 'lib'))
      writeFileSync(
        join(fixture, 'package.json'),
        JSON.stringify({ name: '@deepseek-ai/dsh', version: DSH_SOURCE_TAG.slice(5) }),
      )
      writeFileSync(
        join(fixture, 'lib', 'bin.js'),
        `const { createServer } = require('node:http')
if (process.argv[process.argv.indexOf('--port') + 1] !== '0') process.exit(2)
const server = createServer((req, res) => {
  if (req.url.startsWith('/?token=')) {
    res.writeHead(303, { 'set-cookie': 'fixture=session; Path=/', location: '/' }).end()
  } else if (req.url === '/api/dshAcp/ownedProviderRoutes' && req.headers.cookie === 'fixture=session') {
    let data = ''
    req.on('data', (chunk) => {data += chunk})
    req.on('end', () => res.end(JSON.stringify({type:'server-response',rpcId:JSON.parse(data).rpcId,result:{ok:true,value:{providers:[]}}})))
  } else if (req.headers.cookie === 'fixture=session') {
    res.end('<__DSH_BOOT__>')
  } else res.writeHead(401).end()
})
server.listen(0, '127.0.0.1', () => {
  console.log('dsh web: http://127.0.0.1:' + server.address().port + '/?token=fixture-secret')
})
process.on('SIGTERM', () => server.close(() => process.exit(0)))
`,
      )
      const results = await Promise.all([bootAndCheck(fixture, fixture), bootAndCheck(fixture, fixture)])
      const ports = results.map((result) => {
        expect(result.status).toBe(200)
        expect(result.output).not.toContain('fixture-secret')
        return Number(/127\.0\.0\.1:(\d+)/u.exec(result.output)?.[1])
      })
      expect(ports.every((port) => port > 0)).toBe(true)
      expect(new Set(ports).size).toBe(2)
      for (const port of ports) {
        await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow()
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')(
    'forces a host that ignores SIGTERM and waits for its close event',
    async () => {
      const child = spawn(
        process.execPath,
        ['-e', "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      )
      const host = ownInstallHost(child, 25)
      let observedClose = false
      child.once('close', () => {
        observedClose = true
      })
      try {
        await once(child.stdout!, 'data')
        expect(host.isAlive()).toBe(true)
        await host.close()
        expect(observedClose).toBe(true)
        expect(child.signalCode).toBe('SIGKILL')
        expect(host.isAlive()).toBe(false)
        expect(() => process.kill(child.pid!, 0)).toThrow()
        await host.close()
      } finally {
        await host.close()
      }
    },
  )

  it('owns a failed spawn without leaving an unhandled error or a pending close', async () => {
    const child = spawn(join(tmpdir(), 'missing-dsh-install-host', 'node'), [], { stdio: 'ignore' })
    const host = ownInstallHost(child, 25)
    await host.close()
    expect(host.isAlive()).toBe(false)
  })
})
