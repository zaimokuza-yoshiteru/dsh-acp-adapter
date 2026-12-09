import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { probeOpenCodeProjectPermissions } from '../../../src/host/composition/opencode-project-probe.ts'
import type { AcpSubprocessSpawnSpec, SubprocessSeam } from '../../../src/runtime/process/subprocess.ts'

const abort = new AbortController().signal
const identity = 'a'.repeat(64)
const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((clean) => clean()))
  vi.unstubAllEnvs()
})

/** Only implements the observed metadata, agent, session and permission endpoints. */
async function fixture(options: { decision?: string; receipt?: string; delayedExit?: boolean } = {}) {
  const project = await mkdtemp(join(tmpdir(), 'dsh-test-project-'))
  cleanups.push(() => rm(project, { recursive: true, force: true }))
  let spawnSpec: AcpSubprocessSpawnSpec
  const seen = new Set<string>()
  const server = createServer(async (req, res) => {
    const env = spawnSpec.env!
    expect(req.headers.authorization).toBe(
      'Basic ' + Buffer.from('opencode:' + env.OPENCODE_PASSWORD).toString('base64'),
    )
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = raw && JSON.parse(raw),
      path = req.url!.split('?')[0]!
    seen.add(path)
    let result: unknown
    switch (path) {
      case '/api/info':
        result = { urls: [origin], version: 'unknown nightly' }
        break
      case '/api/agent':
        result = {
          location: { directory: spawnSpec.cwd },
          data: [
            {
              id: 'build',
              permissions: [
                { action: 'dsh_probe_grant', effect: 'allow' },
                ...JSON.parse(env.OPENCODE_CONFIG_CONTENT!).permissions,
              ],
            },
          ],
        }
        break
      case '/api/session':
        result = { data: { id: 'ses_fixture' } }
        break
      case '/api/session/ses_fixture/permission': {
        expect(body.source.type).toBe('tool')
        const effect = {
          dsh_probe_grant: 'allow',
          dsh_probe_unmatched: 'ask',
          dsh_probe_ask: 'ask',
          dsh_probe_deny: 'deny',
          dsh_probe_session_ask: 'ask',
          dsh_probe_session_deny: 'deny',
          dsh_probe_policy_deny: 'deny',
          dsh_probe_guard: options.decision ?? 'ask',
        }[body.action as string]
        result = { data: { effect } }
        break
      }
      default:
        res.writeHead(404)
        res.end()
        return
    }
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(result))
  })
  const origin = await new Promise<string>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (addr && typeof addr !== 'string') resolve('http://127.0.0.1:' + addr.port)
    })
  })
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const released = Promise.withResolvers<boolean>()
  const spawn = vi.fn((spec: AcpSubprocessSpawnSpec) => {
    spawnSpec = spec
    const stdout = new PassThrough()
    const receipt = JSON.parse(spec.env!.OPENCODE_CONFIG_CONTENT!).plugins[0].options.receipt
    void writeFile(receipt, options.receipt ?? identity).then(() =>
      stdout.write(JSON.stringify({ url: origin }) + '\n'),
    )
    return {
      stdin: new PassThrough(),
      stdout,
      stderr: undefined,
      terminate: vi.fn(),
      done: Promise.resolve({ exitCode: 0, signal: null }),
      waitForExit: (signal?: AbortSignal) =>
        options.delayedExit && !signal ? released.promise : Promise.resolve(!options.delayedExit),
    }
  })
  const seam: SubprocessSeam = { localExecution: true, spawn, resolveExecutable: async () => process.execPath }
  const run = () => probeOpenCodeProjectPermissions(seam, process.execPath, abort, project)
  return { run, spawn, project, seen, seam, released, privateRoot: () => spawnSpec.cwd }
}

it('uses an isolated private configuration and a version-independent native behavior receipt', async () => {
  vi.stubEnv('OPENCODE_CONFIG', 'host-user-config')
  vi.stubEnv('ACP_TEST_CREDENTIAL', 'unused-business-token')
  const f = await fixture()
  await expect(f.run()).resolves.toEqual({ binary: await realpath(process.execPath), identity })
  const { argv, cwd, env } = f.spawn.mock.calls[0]![0]
  expect(argv.slice(1)).toEqual(['serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0'])
  expect(cwd).not.toBe(f.project)
  expect(env).toMatchObject({
    HOME: cwd,
    OPENCODE_CONFIG: undefined,
    ACP_TEST_CREDENTIAL: undefined,
    OPENCODE_CONFIG_PROJECT_DISABLE: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
  })
  expect(f.seen).toEqual(new Set(['/api/info', '/api/agent', '/api/session', '/api/session/ses_fixture/permission']))
  await expect(stat(cwd)).rejects.toMatchObject({ code: 'ENOENT' })
})
it.each([{ decision: 'allow' }, { receipt: 'unknown' }])(
  'defers to native behavior on failed evidence %o',
  async (options) => {
    const f = await fixture(options)
    await expect(f.run()).resolves.toBeUndefined()
    await expect(stat(f.privateRoot())).rejects.toMatchObject({ code: 'ENOENT' })
  },
)
it.runIf(process.platform === 'win32')(
  'keeps native policy when a Windows managed OpenCode directory exists',
  async () => {
    const f = await fixture()
    const programData = join(f.project, 'Managed Policy')
    await mkdir(join(programData, 'opencode'), { recursive: true })
    vi.stubEnv('ProgramData', programData)
    await expect(f.run()).resolves.toBeUndefined()
    expect(f.spawn).not.toHaveBeenCalled()
  },
)
it('skips the probe when the system temporary directory is inside the selected project', async () => {
  const f = await fixture()
  await expect(probeOpenCodeProjectPermissions(f.seam, process.execPath, abort, tmpdir())).resolves.toBeUndefined()
  expect(f.spawn).not.toHaveBeenCalled()
})
it('retains the active private directory and blocks repeated probes until the provider confirms exit', async () => {
  const f = await fixture({ delayedExit: true })
  await expect(f.run()).rejects.toThrow('Probe exit unconfirmed')
  const file = join(f.privateRoot(), 'receipt')
  expect(await readFile(file, 'utf8')).toBe(identity)
  await expect(f.run()).resolves.toBeUndefined()
  expect(f.spawn).toHaveBeenCalledTimes(1)
  f.released.resolve(true)
  await vi.waitFor(async () => expect(await stat(file).catch(() => undefined)).toBeUndefined())
})
