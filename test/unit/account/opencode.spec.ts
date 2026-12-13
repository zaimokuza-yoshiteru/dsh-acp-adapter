import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import type { AcpAgentConfig } from '../../../src/contract/agent-config.ts'
import { readOpenCodeAccount } from '../../../src/remote/account/opencode.ts'
import type { AcpSubprocessSpawnSpec, SubprocessSeam } from '../../../src/runtime/process/subprocess.ts'

const profile: AcpAgentConfig = { name: 'OpenCode', command: 'opencode', args: ['acp'], env: {} }
const meter = { percent: 25.5, limited: false, resetsAt: 1800000000123 }
const response = {
  workspace: { id: 'private-id', name: 'private-name', usageURL: 'https://example.org/user' },
  budgets: [{ limit: 100, spent: 50 }],
  go: { rolling: meter, weekly: { ...meter, percent: 100, limited: true }, monthly: { ...meter, percent: 0 } },
}

function fixture(data: unknown = response, exitCode = 0) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const handle = {
    stdin,
    stdout,
    stderr,
    done: Promise.resolve({ exitCode, signal: null }),
    waitForExit: vi.fn(async () => true),
    terminate: vi.fn(),
  }
  const spawn = vi.fn(({ cwd }: AcpSubprocessSpawnSpec) => {
    stdout.end(typeof data === 'string' ? data : JSON.stringify({ location: { directory: cwd }, data }))
    stderr.end('private diagnostic')
    return handle
  })
  const seam: SubprocessSeam = { localExecution: true, spawn, resolveExecutable: async (command) => command }
  const signal = new AbortController()
  const read = (edits: Partial<AcpAgentConfig> = {}, platform: string = process.platform) =>
    readOpenCodeAccount(seam, { ...profile, ...edits }, signal.signal, platform)
  return { spawn, handle, signal, read, seam }
}

describe('OpenCode Console account', () => {
  it('queries a private CLI location, returns only the three Go meters and removes the directory', async () => {
    const { read, spawn, handle } = fixture()
    const fields = await read({
      env: { XDG_DATA_HOME: process.cwd(), UNRELATED_TOKEN: 'private', NODE_OPTIONS: 'unsafe' },
    })
    expect(fields).toEqual({
      plan: 'OpenCode Go',
      credits: null,
      windows: [
        { key: 'primary', minutes: 300, remainingPercent: 74.5, resetsAt: meter.resetsAt },
        { key: 'secondary', minutes: 10080, remainingPercent: 0, resetsAt: meter.resetsAt },
        { key: 'monthly', minutes: null, remainingPercent: 100, resetsAt: meter.resetsAt },
      ],
    })
    const spec = spawn.mock.calls[0]![0]
    expect(spec.argv).toEqual(['opencode', 'api', '--standalone', 'GET', '/api/experimental/usage/limits'])
    expect(spec.env).toMatchObject({
      XDG_DATA_HOME: process.cwd(),
      OPENCODE_CONFIG_PROJECT_DISABLE: '1',
      OPENCODE_CONFIG_DIR: join(spec.cwd, 'config'),
    })
    expect(spec.env?.UNRELATED_TOKEN).toBeUndefined()
    expect(spec.env?.NODE_OPTIONS).toBeUndefined()
    expect(existsSync(spec.cwd)).toBe(false)
    expect(handle.waitForExit).toHaveBeenCalled()
  })

  it('supports a directly configured Windows executable with case-insensitive profile paths', async () => {
    const { read, spawn } = fixture()
    expect((await read({ command: 'D:\\CLI\\opencode.exe', env: { UserProfile: 'D:\\account' } }, 'win32')).plan).toBe(
      'OpenCode Go',
    )
    expect(spawn.mock.calls[0]?.[0].argv[0]).toBe('D:\\CLI\\opencode.exe')
    expect(spawn.mock.calls[0]?.[0].env?.USERPROFILE).toBe('D:\\account')
  })

  it('does not substitute a Console budget, stale location or invalid readings for an allowance', async () => {
    for (const data of [
      null,
      { budgets: response.budgets },
      JSON.stringify({ location: { directory: '/elsewhere' }, data: response }),
      {
        go: {
          rolling: { ...meter, percent: -1 },
          weekly: { ...meter, percent: 120 },
          monthly: { ...meter, resetsAt: 'date' },
        },
      },
    ]) {
      expect(await fixture(data).read()).toEqual({
        plan: null,
        credits: null,
        windows: [],
        reason: 'quota-not-reported',
      })
    }
    const partial = await fixture({ go: { weekly: meter, monthly: { ...meter, limited: 'no' } } }).read()
    expect(partial.reason).toBe('quota-not-reported')
    expect(partial.windows.map(({ key }) => key)).toEqual(['secondary'])
  })

  it('blocks remote execution, location-dependent launches and account overrides before spawn', async () => {
    const { read, spawn, seam } = fixture()
    await read({ command: './opencode' })
    await read({ command: 'npx', args: ['opencode', 'acp'] })
    await read({ env: { XDG_DATA_HOME: './login' } })
    await read({ env: { OPENCODE_CONFIG_CONTENT: '{}' } })
    await read({ env: { opencode_server: 'elsewhere' } }, 'win32')
    await read({ env: { OPENCODE_API_KEY: 'other' } })
    const { localExecution: _local, ...remote } = seam
    await readOpenCodeAccount(remote, profile, new AbortController().signal, process.platform)
    expect(spawn).not.toHaveBeenCalled()
  })

  it('rejects partial output on CLI failure, malformed JSON and excess output without leaking diagnostics', async () => {
    for (const { read, spawn } of [
      fixture(response, 1),
      fixture('private response'),
      fixture('x'.repeat(256 * 1024 + 1)),
    ]) {
      await expect(read()).rejects.toThrow(/^OpenCode account unavailable$/)
      expect(existsSync(spawn.mock.calls[0]![0].cwd)).toBe(false)
    }
  })

  it('releases pipes, stops the process and removes the temporary location on cancellation', async () => {
    const { read, spawn, signal, handle } = fixture()
    const started = Promise.withResolvers<void>()
    handle.waitForExit.mockResolvedValueOnce(false)
    spawn.mockImplementationOnce(() => {
      started.resolve()
      return { ...handle, done: new Promise<never>(() => {}) }
    })
    const query = read()
    await started.promise
    signal.abort(new Error('cancelled'))
    await expect(query).rejects.toThrow('cancelled')
    expect(handle.stdout.destroyed).toBe(true)
    expect(handle.stderr.destroyed).toBe(true)
    expect(handle.terminate).toHaveBeenCalledOnce()
    expect(handle.waitForExit).toHaveBeenCalledTimes(2)
    expect(existsSync(spawn.mock.calls[0]![0].cwd)).toBe(false)
  })
})
