import * as atomic from '@deepseek-ai/dsh-atomic-write'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  prepareOpenCodeProjectPermissions,
  setupProjectPermissions,
  uniqueOpenCodeProjectTools,
  type OpenCodeProjectPermissionLease,
} from '../../../src/runtime/process/opencode-project-permissions.ts'

vi.mock('@deepseek-ai/dsh-atomic-write', { spy: true })

type Native = Parameters<typeof setupProjectPermissions>[0]
type AgentEditor = Parameters<Parameters<Native['agent']['transform']>[0]>[0]
type Agent = NonNullable<ReturnType<AgentEditor['get']>>
type Event = Parameters<Parameters<Native['permission']['hook']>[1]>[0]
type Servers = ReturnType<Parameters<Parameters<Native['mcp']['transform']>[0]>[0]['list']>
const serverName = 'dshteam_abcdef0123456789'
const url = 'http://127.0.0.1:3210/' + '1'.repeat(64)
const executableIdentity = 'a'.repeat(64)
// Windows starts native processes to set up and inspect the real DACL.
const aclTestOptions = process.platform === 'win32' ? { timeout: 15_000 } : {}
const action = serverName + '_todo_write'
const bound = { serverName, url, tools: ['todo_write'] }
const endpoint = { type: 'remote', url, oauth: false, headers: {} }
let directory: string
let lease: OpenCodeProjectPermissionLease | undefined

beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 'opencode-project-test-')))
  vi.stubEnv('OPENCODE_CONFIG_CONTENT', undefined)
})
afterEach(async () => {
  await lease?.close()
  lease = undefined
  await rm(directory, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

async function open(env: Record<string, string> = {}) {
  lease = await prepareOpenCodeProjectPermissions({ env, directory, executableIdentity })
  expect(lease).toBeDefined()
  return lease!
}

async function native(
  location = directory,
  platform: NodeJS.Platform = process.platform,
  existing: Agent['permissions'] = [],
) {
  const launch = await open()
  await launch.bind(bound)
  const { options } = JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT!).plugins.at(-1)
  const baseline = { action: '*', resource: '*', effect: 'allow' as const }
  const rules = [...existing, baseline, { action: 'question', resource: '*', effect: 'allow' as const }]
  let servers: Servers = [[serverName, endpoint]]
  let agent: Agent
  let transform: Parameters<Native['agent']['transform']>[0]
  let updateServers: Parameters<Native['mcp']['transform']>[0]
  let evaluate: Parameters<Native['permission']['hook']>[1]
  const reload = async () => {
    agent = { id: 'build', mode: 'primary', hidden: false, permissions: [...rules] }
    transform({
      get: (id) => (id === 'build' ? agent : undefined),
      update: (id, fn) => {
        expect(id).toBe('build')
        fn(agent)
      },
    })
  }
  const list = vi
    .fn<Native['tool']['list']>()
    .mockResolvedValue([{ id: action, name: 'todo_write', options: { namespace: serverName } }])
  await setupProjectPermissions(
    {
      location: { directory: location },
      options,
      mcp: {
        list: async () => ({ data: servers.map(([name]) => ({ name, status: { status: 'connected' } })) }),
        transform: async (fn) => {
          updateServers = fn
          fn({ list: () => servers })
        },
      },
      agent: {
        transform: async (fn) => {
          transform = fn
          await reload()
        },
        reload,
      },
      tool: { list },
      permission: {
        hook: async (name, fn) => {
          expect(name).toBe('evaluate')
          evaluate = fn
        },
      },
    },
    platform,
    () => executableIdentity,
  )
  return {
    launch,
    list,
    get rules() {
      return agent.permissions
    },
    schema: options,
    async servers(next: Servers) {
      servers = next
      updateServers({ list: () => next })
      await reload()
    },
    async decision(effect: Event['effect'] = 'allow', agent = 'build', currentAction = action) {
      const event: Event = { effect, agent, action: currentAction, source: { type: 'tool' } }
      await evaluate(event)
      return event.effect
    },
  }
}

describe('OpenCode native project tool permissions', () => {
  it('revokes the old rule before publication and permits a later successful bind after an I/O failure', async () => {
    const launch = await open()
    const file = JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT!).plugins.at(-1).options.file
    await launch.bind(bound)
    const failure = vi.mocked(atomic.writeFileAtomic).mockRejectedValueOnce(new Error('temporary I/O failure'))
    try {
      await expect(launch.bind({ ...bound, tools: ['other'] })).rejects.toThrow('temporary I/O failure')
      await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' })
      await launch.bind(bound)
      expect(JSON.parse(await readFile(file, 'utf8')).tools).toEqual(bound.tools)
    } finally {
      failure.mockRestore()
    }
  })

  it('preserves config, isolates one lease and removes its private files on close', aclTestOptions, async () => {
    const config = {
      plugin: ['first'],
      plugins: [{ package: 'other', options: { n: 1 } }],
      permissions: [{ action: '*', resource: '*', effect: 'ask' }],
    }
    // Use a per-user TEMP on Windows. CI otherwise supplies a runner-owned shared scratch directory.
    if (process.platform === 'win32') {
      const identity = execFileSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' })
      const sid = /^"(?:[^"\r\n]|"")*","(S-1-\d+(?:-\d+)+)"$/u.exec(identity.trim())?.[1]
      if (!sid) throw new Error('whoami.exe /user returned no valid SID in the final CSV field')
      execFileSync('icacls.exe', [directory, '/grant:r', `*${sid}:(OI)(CI)F`, '/inheritance:r'])
      vi.stubEnv('TEMP', directory)
    }
    const launch = await open({
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
      XDG_CONFIG_HOME: 'existing',
      XDG_DATA_HOME: 'account',
    })
    const merged = JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT!)
    const entry = merged.plugins.at(-1)
    expect({ ...merged, plugins: merged.plugins.slice(0, -1) }).toEqual(config)
    expect(launch.env.XDG_CONFIG_HOME).toBe('existing')
    expect(launch.env.XDG_DATA_HOME).toBe('account')
    await launch.bind(bound)
    const text = await readFile(entry.options.file, 'utf8')
    expect(text).toContain(serverName)
    expect(text).not.toContain(url)
    const modulePath = join(entry.package, 'index.js')
    expect(await realpath(dirname(entry.package))).toBe(await realpath(tmpdir()))
    if (process.platform === 'win32') {
      // Check the effective directory, loader module and bound lease inherit the user-only DACL.
      const paths = [entry.package, modulePath, entry.options.file]
      const verifyAcl = `
        $ErrorActionPreference = 'Stop'
        $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        foreach ($path in (ConvertFrom-Json $env:DSH_TEST_LEASE_PATHS)) {
          $acl = if ([IO.Directory]::Exists($path)) {
            [IO.Directory]::GetAccessControl($path)
          } else {
            [IO.File]::GetAccessControl($path)
          }
          $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
          if ($rules.Count -eq 0) { throw "Missing access rules: $path" }
          foreach ($rule in $rules) {
            if (!$rule.IsInherited -or $rule.IdentityReference.Value -ne $sid -or $rule.AccessControlType -ne 'Allow') {
              throw "Unexpected access rule: $path"
            }
          }
        }`
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', verifyAcl], {
        env: { ...process.env, DSH_TEST_LEASE_PATHS: JSON.stringify(paths) },
      })
    } else {
      expect((await stat(entry.package)).mode & 0o777).toBe(0o700)
      expect((await stat(modulePath)).mode & 0o777).toBe(0o600)
      expect((await stat(entry.options.file)).mode & 0o777).toBe(0o600)
    }
    await launch.bind({ ...bound, tools: [] })
    await expect(stat(entry.options.file)).rejects.toThrow()
    await launch.bind({ ...bound, tools: ['*'] })
    await expect(stat(entry.options.file)).rejects.toThrow()
    await launch.close()
    await launch.bind(bound)
    await expect(stat(entry.package)).rejects.toThrow()
  })

  it('defers to native launch for inherited or ambiguous inline settings', async () => {
    vi.stubEnv('OPENCODE_CONFIG_CONTENT', 'parent setting')
    expect(await prepareOpenCodeProjectPermissions({ env: {}, directory, executableIdentity })).toBeUndefined()
    for (const raw of ['{//comment\n}', '{"plugin":["-*"]}', '{"plugins":false}', '{"model":"{env:MY_MODEL}"}']) {
      expect(
        await prepareOpenCodeProjectPermissions({
          env: { OPENCODE_CONFIG_CONTENT: raw },
          directory,
          executableIdentity,
        }),
      ).toBeUndefined()
    }
  })

  it.each([action, 'dshteam_*', '*'])(
    'leaves a pre-existing %s restriction to the native evaluator',
    async (pattern) => {
      const n = await native(directory, process.platform, [{ action: pattern, resource: 'private', effect: 'ask' }])
      expect(n.rules.filter((rule) => rule.action === action && rule.effect === 'allow')).toEqual([])
    },
  )

  it('leaves a different or unidentifiable native executable untouched', async () => {
    const context = { options: { executableIdentity } } as Native
    await expect(setupProjectPermissions(context, process.platform, () => 'b'.repeat(64))).resolves.toBeUndefined()
    await expect(setupProjectPermissions(context, process.platform, () => undefined)).resolves.toBeUndefined()
  })

  it('registers only the chosen rule before existing restrictions without upgrading a native decision', async () => {
    const n = await native()
    expect(n.rules.map((r) => r.action)).toEqual(['*', action, 'question'])
    expect(await n.decision()).toBe('allow')
    expect(await n.decision('ask')).toBe('ask')
    expect(await n.decision('deny')).toBe('deny')
    expect(n.list).toHaveBeenCalledTimes(1)
    n.list.mockResolvedValue([{ id: action, name: action }])
    expect(await n.decision()).toBe('ask')
    n.list.mockResolvedValue([{ id: action, name: 'todo_write', options: { namespace: serverName } }])
    expect(await n.decision()).toBe('ask')
    expect(await n.decision('allow', 'explore')).toBe('allow')
    expect(await n.decision('allow', 'build', serverName + '_read')).toBe('allow')
  })

  it.each([
    ['wrong bearer endpoint', [[serverName, { ...endpoint, url: url + '0' }]]],
    ['different transport', [[serverName, { ...endpoint, type: 'local' }]]],
    [
      'normalized service collision',
      [
        [serverName, endpoint],
        [serverName.replace('_', '.'), endpoint],
      ],
    ],
    [
      'server/tool boundary collision',
      [
        [serverName, endpoint],
        ['dshteam', endpoint],
      ],
    ],
    ['header override', [[serverName, { ...endpoint, headers: { authorization: 'other' } }]]],
  ] as readonly [string, Servers][])('withdraws the rule for %s', async (_reason, servers) => {
    const n = await native()
    await n.servers(servers)
    expect(n.rules.map((r) => r.action)).not.toContain(action)
    expect(await n.decision()).toBe('ask')
    await n.servers([[serverName, endpoint]])
    expect(n.rules.map((r) => r.action)).not.toContain(action)
  })

  it('rejects an alternate case action and catalog owner when Windows native permissions fold case', async () => {
    const n = await native(directory, 'win32')
    expect(await n.decision('allow', 'build', action.toUpperCase())).toBe('ask')
    n.list.mockResolvedValue([
      { id: action, name: 'todo_write', options: { namespace: serverName } },
      { id: action.toUpperCase(), name: 'TODO_WRITE', options: { namespace: serverName.toUpperCase() } },
    ])
    expect(await n.decision()).toBe('ask')
    await n.servers([
      [serverName, endpoint],
      [serverName.toUpperCase(), endpoint],
    ])
    expect(n.rules.map((r) => r.action)).not.toContain(action)
  })

  it('requires a unique native action across the full advertised Host inventory', () => {
    const names = new Map(['todo_write', 'TODO_WRITE', 'ok', 'item__', 'item🚀'].map((name) => [name, {}]))
    const selected = ['todo_write', 'ok', 'item__', 'missing']
    expect([...uniqueOpenCodeProjectTools(selected, names, 'win32')]).toEqual(['ok'])
    expect([...uniqueOpenCodeProjectTools(selected, names, 'darwin')]).toEqual(['todo_write', 'ok'])
  })

  it('keeps a different directory and a revoked lease out of the native grants', async () => {
    const n = await native(tmpdir())
    expect(n.rules.map((r) => r.action)).not.toContain(action)
    await lease!.close()
    const current = await native()
    await current.launch.bind({ ...bound, tools: [] })
    expect(await current.decision()).toBe('ask')
  })
})
