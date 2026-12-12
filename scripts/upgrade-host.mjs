// Published upgrades must use the Host installed for each package, never a fallback to the checkout.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { redactGateOutput } from './install-gate.ts'

export const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const adapter = '@zaimokuza/dsh-acp-adapter'
export const candidateManifest = json(join(repo, 'package.json'))

export function json(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

export function digest(file, algorithm = 'sha256', encoding = 'hex') {
  return createHash(algorithm).update(readFileSync(file)).digest(encoding)
}

export function hostRoot(project) {
  return join(project, 'node_modules', '@deepseek-ai/dsh')
}

function assertHost(project, version) {
  const host = json(join(hostRoot(project), 'package.json'))
  assert.equal(host.name, '@deepseek-ai/dsh')
  assert.equal(host.version, version, `Expected DSH ${version} in ${project}`)
}

export function upgradeInputs(args, version, integrity) {
  assert.equal(args.length, 3, 'Expected RELEASED.tgz CANDIDATE.tgz RELEASED_PROJECT (installed old Host)')
  const [released, candidate, releasedProject] = args.map((arg) => resolve(arg))
  const previousHost = version === '0.2.3-alpha.3.2' ? '0.2.3-alpha.3' : '0.2.3-alpha.4'
  assertHost(releasedProject, previousHost)
  assertHost(repo, candidateManifest.engines.dsh)
  const [algorithm, expected] = integrity.split('-')
  assert.equal(digest(released, algorithm, 'base64'), expected, `expected the published ${version} tarball`)
  assert.notEqual(digest(candidate), digest(released), 'candidate must differ from the previous package')
  return { released, candidate, releasedProject }
}

export function unpackBundle(sandbox, file, name, hostProject, version) {
  const dest = join(sandbox, name)
  mkdirSync(dest)
  execFileSync('tar', ['-xzf', file, '-C', dest])
  const bundle = join(dest, 'package')
  const manifest = json(join(bundle, 'package.json'))
  assert.equal(manifest.name, adapter)
  assert.equal(manifest.version, version)
  assertHost(hostProject, manifest.engines.dsh)
  symlinkSync(join(hostProject, 'node_modules'), join(bundle, 'node_modules'), 'junction')
  return bundle
}

export function upgradeEnvironment(directory, phase) {
  const moved = phase === 'move-windows-state'
  return {
    PATH: process.env.PATH,
    ...(process.platform === 'win32' && { TEMP: tmpdir(), TMP: tmpdir() }),
    DSH_HOME: join(directory, 'home'),
    HOME: directory,
    USERPROFILE: moved ? join(directory, 'new-home') : directory,
    ...(moved && process.platform !== 'win32' && { CODEX_HOME: join(directory, 'new-home') }),
    DSH_AGENTS_HOME: join(directory, 'agents-home'),
    DSH_TELEMETRY_DISABLED: '1',
    ...(process.platform === 'win32' && { SYSTEMROOT: process.env.SYSTEMROOT, ComSpec: process.env.ComSpec }),
  }
}

export function runHostPhase(script, phase, directory, hostProject) {
  const run = spawnSync(process.execPath, [script, '--worker', phase, directory, hostProject], {
    cwd: join(directory, 'workspace'),
    env: upgradeEnvironment(directory, phase),
    encoding: 'utf8',
    timeout: 90_000,
    maxBuffer: 8 * 1024 * 1024,
  })
  assert.ifError(run.error)
  const record = run.stdout.split('\n').findLast((line) => line.startsWith('{"phase":'))
  if (run.status !== 0 || !record)
    throw new Error(phase + ' failed\n' + redactGateOutput(run.stdout.slice(-3000) + '\n' + run.stderr.slice(-4000)))
  assert.equal(JSON.parse(record).phase, phase)
  console.log(record)
}

export async function startHost(directory, hostProject) {
  assert.equal(process.env.DSH_HOME, join(directory, 'home'))
  const host = createRequire(join(hostProject, 'package.json'))
  const { runProfile } = await import(pathToFileURL(host.resolve('@deepseek-ai/dsh/profile-boot')).href)
  const { loadLayeredEnv } = await import(pathToFileURL(host.resolve('@deepseek-ai/dsh-app-boot')).href)
  return runProfile({
    environment: loadLayeredEnv('dsh'),
    profile: 'web',
    patchFiles: [join(directory, 'phase.patch.yml')],
    args: ['--no-open', '--port', '0'],
  })
}

export async function turn(ctx, id, text, preset = 'acp-adapter', outcome = 'completed') {
  const signal = AbortSignal.timeout(45_000)
  const end = Promise.withResolvers()
  const off = ctx.on('session/event', (session, event) => {
    if (session.id === id && event.type === 'turn/end') end.resolve(event.data.reason)
  })
  const abort = () => end.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  void end.promise.catch(() => {})
  try {
    const result = await ctx.sessionController.prompt(
      {
        sessionId: id,
        requestId: randomUUID(),
        mode: 'queue',
        content: [{ type: 'text', text }],
      },
      signal,
    )
    assert.equal(result.accepted, true)
    const reason = await end.promise
    assert.equal(reason.kind, outcome, JSON.stringify(reason))
    const agent = ctx.agents.get(id)
    await agent.whenIdle()
    await ctx.sessions.flush(agent.session)
    assert.equal(ctx.agentPresets.presetForSession(agent.session), preset)
  } finally {
    signal.removeEventListener('abort', abort)
    off()
  }
}

export function trace(directory) {
  return readFileSync(join(directory, 'trace'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
}
