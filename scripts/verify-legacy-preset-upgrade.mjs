// Exercise published and candidate tarballs on the same durable profile and ACP session.
// RELEASED_PROJECT supplies the previous Host's installed dependencies for a cross-Host upgrade.
import assert from 'node:assert/strict'
import { spawnSync, execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  symlinkSync,
  unlinkSync,
  rmSync,
  existsSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { acpReplayPayloadOf } from '../src/domain/session/acp-replay-payload.ts'

const script = fileURLToPath(import.meta.url)
const repo = resolve(dirname(script), '..')
const adapter = '@zaimokuza/dsh-acp-adapter'
const legacy = 'acp-adapter'
const native = ['standard', 'ptc', 'minimal', 'cordis']
const releaseSha = 'bdfff76b59cf4220df81a79ae4f1db45f64229ab7a13c90dda49174191d4425a'

function json(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

async function turn(ctx, id, text, preset = legacy, outcome = 'completed') {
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

// Run each phase in a fresh published Host process. History and receipts are created by
// the installed plugin, never synthesized or edited in the test.
async function windowsStatePhase(ctx, directory, phase) {
  const source = join(directory, 'source.json')
  const service = ctx.get('dshAcp')
  const receipt = (sessionId) =>
    acpReplayPayloadOf(
      ctx.agents
        .get(sessionId)
        .session.snapshotEvents()
        .findLast((event) => event.type === 'assistant/message'),
    )
  if (phase === 'seed-windows-state') {
    const { workspace } = await ctx.workspaceController.create({ path: join(directory, 'workspace') })
    await ctx.settings.replace('dsh-acp-adapter', {
      agents: {
        fixture: {
          name: 'No cold restore',
          command: process.execPath,
          args: [join(repo, 'test/mock-agent/model-switch-agent.ts')],
          env: { MOCK_SWITCH_DIRECTORY: directory },
        },
      },
    })
    await service.health({ agentId: 'fixture', recheck: true })
    await ctx.agentDefaultModel.saveSelection({ provider: 'acp-fixture', model: 'a' })
    const { sessionId } = await ctx.sessionController.create({
      workspaceId: workspace.workspaceId,
      agentPreset: 'standard',
    })
    await turn(ctx, sessionId, 'SWITCH_TEST_FIRST', 'standard')
    const prompts = trace(directory).filter((row) => row.method === 'session/prompt')
    assert.equal(prompts.length, 1)
    const first = receipt(sessionId)
    assert.equal(first?.agentSessionId, prompts[0].session)
    writeFileSync(
      source,
      JSON.stringify({ sessionId, agentSession: prompts[0].session, oldLaunch: first.launchFingerprint }),
    )
  } else {
    const { sessionId, agentSession, oldLaunch } = json(source)
    const before = trace(directory).length
    if (phase === 'resume-windows-state') {
      await turn(ctx, sessionId, 'SWITCH_TEST_SECOND', 'standard')
      const calls = trace(directory).slice(before)
      const prompts = calls.filter((row) => row.method === 'session/prompt')
      assert.equal(prompts.length, 1)
      assert.notEqual(prompts[0].session, agentSession)
      const second = receipt(sessionId)
      assert.equal(second?.agentSessionId, prompts[0].session)
      if (process.platform === 'win32') assert.notEqual(second.launchFingerprint, oldLaunch)
      assert.deepEqual(prompts[0].history, [])
      assert.deepEqual(prompts[0].markers, ['SWITCH_TEST_FIRST', 'SWITCH_TEST_FIRST', 'SWITCH_TEST_SECOND'])
      assert.equal(
        calls.some((row) => ['session/load', 'session/resume'].includes(row.method)),
        false,
      )
      const activities = (await service.activitySnapshot(sessionId, { limit: 100 })).activities
      assert(
        activities.some(
          (activity) => activity.activityId.includes('history-continuation') && activity.status === 'completed',
        ),
      )
    } else {
      await turn(ctx, sessionId, 'SWITCH_TEST_THIRD', 'standard', 'error')
      const recovery = await service.recoverySnapshot(sessionId)
      assert.equal(recovery.kind, 'reconciliation-required')
      assert.equal(recovery.cause, 'profile-changed')
      assert.equal(
        trace(directory)
          .slice(before)
          .some((row) => ['session/load', 'session/resume', 'session/prompt'].includes(row.method)),
        false,
      )
    }
  }
  console.log(JSON.stringify({ phase, platform: process.platform }))
}

async function worker(phase, directory, hostProject) {
  assert.equal(process.env.DSH_HOME, join(directory, 'home'))
  const host = createRequire(join(hostProject, 'package.json'))
  const { runProfile } = await import(pathToFileURL(host.resolve('@deepseek-ai/dsh/profile-boot')).href)
  const { loadLayeredEnv } = await import(pathToFileURL(host.resolve('@deepseek-ai/dsh-app-boot')).href)
  const overlay = join(directory, 'phase.patch.yml')
  const { ctx, shutdown } = await runProfile({
    environment: loadLayeredEnv('dsh'),
    profile: 'web',
    patchFiles: [overlay],
    args: ['--no-open', '--port', '0'],
  })
  try {
    if (phase.endsWith('-windows-state')) return await windowsStatePhase(ctx, directory, phase)
    const rows = (await ctx.agentPresets.remoteExportList()).presets
    const ids = rows.map((row) => row.id)
    for (const id of native) assert(rows.some((row) => row.id === id && !row.broken))
    const expected = !['fresh', 'explicit-off', 'native-history'].includes(phase)
    assert.equal(ids.includes(legacy), expected, JSON.stringify(ids))
    const workspace = join(directory, 'workspace')
    const current = join(directory, 'source.json')
    if (phase === 'seed-default') {
      await ctx.settings.update('agent-preset-registry', { selectedDefault: legacy })
      assert.equal(ctx.agentPresets.defaultId, legacy)
    } else if (phase === 'old-default') {
      const { sessionId } = await ctx.sessionController.create({ cwd: workspace })
      assert.equal(ctx.agentPresets.presetForSession(ctx.sessions.get(sessionId)), legacy)
    } else if (phase === 'seed-native-history') {
      // A mode selected temporarily before the first turn is not the composition the session restores.
      for (const creationPreset of [legacy, 'standard']) {
        const { sessionId } = await ctx.sessionController.create({ cwd: workspace, agentPreset: creationPreset })
        const agent = ctx.agents.get(sessionId)
        if (creationPreset === 'standard') await ctx.agentPresets.select(agent, legacy)
        await ctx.agentPresets.select(agent, 'standard')
        await ctx.sessions.flush(agent.session)
        assert.equal(ctx.agentPresets.presetForSession(agent.session), 'standard')
      }
    } else if (phase === 'seed-session') {
      await ctx.settings.replace('dsh-acp-adapter', {
        agents: {
          fixture: {
            name: 'Upgrade ACP fixture',
            command: process.execPath,
            args: [join(repo, 'test/mock-agent/model-switch-agent.ts')],
            env: { MOCK_SWITCH_DIRECTORY: directory },
          },
        },
      })
      await ctx.get('dshAcp').health({ agentId: 'fixture', recheck: true })
      await ctx.agentDefaultModel.saveSelection({ provider: 'acp-fixture', model: 'a' })
      const { sessionId } = await ctx.sessionController.create({ cwd: workspace, agentPreset: 'standard' })
      const agent = ctx.agents.get(sessionId)
      await ctx.agentPresets.select(agent, legacy)
      assert.equal(agent.session.header.agentPreset, 'standard')
      await turn(ctx, sessionId, 'SWITCH_TEST_FIRST')
      const first = trace(directory).find(
        (row) => row.method === 'session/prompt' && row.markers.includes('SWITCH_TEST_FIRST'),
      )
      assert(first)
      writeFileSync(current, JSON.stringify({ sessionId, agentSession: first.session, cliPid: first.pid }))
    } else if (phase === 'resume') {
      const { sessionId, agentSession, cliPid } = json(current)
      assert.equal(ctx.agentPresets.defaultId, 'standard')
      assert.equal(ctx.agents.get(sessionId), undefined)
      await turn(ctx, sessionId, 'SWITCH_TEST_SECOND')
      const calls = trace(directory).filter((row) => row.session === agentSession)
      const second = calls.find((row) => row.method === 'session/prompt' && row.markers.includes('SWITCH_TEST_SECOND'))
      assert(second)
      assert.notEqual(second.pid, cliPid)
      assert.deepEqual(second.history, ['SWITCH_TEST_FIRST'])
      assert(calls.some((row) => row.method === 'session/load' && row.pid === second.pid))
    } else if (phase === 'explicit-off') {
      const source = json(current)
      using observation = await ctx.sessionQuery.observeSession(source.sessionId)
      assert.equal(observation.projections.values.agentPreset, legacy)
      const blank = await ctx.sessionController.create({ cwd: workspace })
      assert.equal(ctx.agentPresets.presetForSession(ctx.sessions.get(blank.sessionId)), 'standard')
    }
    console.log(JSON.stringify({ phase, roster: ids, default: ctx.agentPresets.defaultId }))
  } finally {
    await shutdown.shutdown(0)
  }
}

function trace(directory) {
  return readFileSync(join(directory, 'trace'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
}

function verify(released, candidate, releasedProject, windowsState) {
  const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
  if (windowsState) {
    assert.equal(
      createHash('sha512').update(readFileSync(released)).digest('base64'),
      'gChG72iG+UisvrdN04dFXFBKY2Wy2QuUVABl8kdr5XHSMwAOahOvAZ/emfayfTtkzA1pd97I8VeewC7v4N+qlQ==',
      'expected the published 0.2.3-alpha.4.2 tarball',
    )
  } else assert.equal(sha(released), releaseSha, 'expected the published 0.2.3-alpha.3.2 tarball')
  assert.notEqual(sha(candidate), sha(released), 'candidate must differ from the previous package')
  const sandbox = mkdtempSync(join(tmpdir(), 'dsh-acp-preset-upgrade-'))
  try {
    const unpack = (file, name, hostProject) => {
      const dest = join(sandbox, name)
      mkdirSync(dest)
      execFileSync('tar', ['-xzf', file, '-C', dest])
      const bundle = join(dest, 'package')
      const manifest = json(join(bundle, 'package.json'))
      const modules = join(hostProject, 'node_modules')
      assert.equal(manifest.name, adapter)
      assert.equal(
        json(join(modules, '@deepseek-ai/dsh/package.json')).version,
        manifest.engines.dsh,
        `Expected DSH ${manifest.engines.dsh} in ${hostProject} for ${name}`,
      )
      symlinkSync(modules, join(bundle, 'node_modules'), 'junction')
      return bundle
    }
    const oldBundle = unpack(released, 'release', releasedProject)
    const newBundle = unpack(candidate, 'candidate', repo)
    if (windowsState) assert.equal(json(join(oldBundle, 'package.json')).version, '0.2.3-alpha.4.2')
    const groups = windowsState
      ? [['state', ['seed-windows-state', 'resume-windows-state', 'move-windows-state']]]
      : [
          ['fresh', ['fresh']],
          ['upgrade', ['seed-session', 'resume', 'explicit-off']],
          ['default', ['seed-default', 'old-default']],
          ['reselected', ['seed-native-history', 'native-history']],
        ]
    for (const [group, phases] of groups) {
      const directory = join(sandbox, group)
      const home = join(directory, 'home')
      const profile = join(home, 'profiles', 'web')
      const workspace = join(directory, 'workspace')
      const link = join(profile, 'node_modules', adapter)
      mkdirSync(dirname(link), { recursive: true })
      mkdirSync(workspace)
      if (windowsState) mkdirSync(join(directory, 'new-home'))
      writeFileSync(join(directory, 'fault'), windowsState ? 'no-cold-restore' : 'none')
      for (const phase of phases) {
        const seeding = phase.startsWith('seed-')
        const bundle = seeding ? oldBundle : newBundle
        if (existsSync(link)) unlinkSync(link)
        symlinkSync(bundle, link, 'junction')
        writeFileSync(
          join(profile, 'package.json'),
          JSON.stringify({
            private: true,
            dependencies: { [adapter]: 'file:' + bundle },
            dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', adapter] } },
          }),
        )
        writeFileSync(
          join(directory, 'phase.patch.yml'),
          JSON.stringify([
            { id: 'ui-plugin-manager', config: { registryProbeEnabled: false } },
            ...(phase === 'explicit-off' ? [{ id: 'dsh-acp-adapter', config: { legacyAcpPreset: false } }] : []),
          ]),
        )
        const env = {
          PATH: process.env.PATH,
          ...(process.platform === 'win32' && { TEMP: tmpdir(), TMP: tmpdir() }),
          DSH_HOME: home,
          HOME: directory,
          USERPROFILE: phase === 'move-windows-state' ? join(directory, 'new-home') : directory,
          ...(phase === 'move-windows-state' &&
            process.platform !== 'win32' && { CODEX_HOME: join(directory, 'new-home') }),
          DSH_AGENTS_HOME: join(directory, 'agents-home'),
          DSH_TELEMETRY_DISABLED: '1',
          ...(process.platform === 'win32' && { SYSTEMROOT: process.env.SYSTEMROOT, ComSpec: process.env.ComSpec }),
        }
        const hostProject = seeding ? releasedProject : repo
        const run = spawnSync(process.execPath, [script, '--worker', phase, directory, hostProject], {
          cwd: workspace,
          env,
          encoding: 'utf8',
          timeout: 90000,
          maxBuffer: 8 * 1024 * 1024,
        })
        assert.ifError(run.error)
        if (run.status !== 0)
          throw new Error(phase + ' failed\n' + run.stdout.slice(-3000) + '\n' + run.stderr.slice(-4000))
        const record = run.stdout.split('\n').findLast((line) => line.startsWith('{"phase":'))
        assert(record, phase + ' did not report a completed check')
        console.log(record)
      }
    }
    console.log(JSON.stringify({ releasedSha256: sha(released), candidateSha256: sha(candidate) }))
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
}

if (process.argv[2] === '--worker') await worker(process.argv[3], process.argv[4], process.argv[5])
else {
  const windowsState = process.argv[2] === '--windows-state'
  const args = process.argv.slice(windowsState ? 3 : 2)
  assert(
    args.length === 2 || args.length === 3,
    'usage: node scripts/verify-legacy-preset-upgrade.mjs [--windows-state] RELEASED.tgz CANDIDATE.tgz [RELEASED_PROJECT]',
  )
  verify(resolve(args[0]), resolve(args[1]), resolve(args[2] ?? repo), windowsState)
}
