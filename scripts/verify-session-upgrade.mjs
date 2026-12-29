// Exercise published and candidate tarballs on the same durable profile and ACP session.
// RELEASED_PROJECT supplies the previous Host's installed dependencies for a cross-Host upgrade.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, unlinkSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { acpReplayPayloadOf } from '../src/domain/session/acp-replay-payload.ts'
import {
  adapter,
  candidateManifest,
  digest,
  json,
  repo,
  runHostPhase,
  startHost,
  trace,
  turn,
  unpackBundle,
  upgradeInputs,
} from './upgrade-host.mjs'

const script = fileURLToPath(import.meta.url)
const legacy = 'acp-adapter'
const native = ['standard', 'ptc', 'minimal', 'cordis']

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
  const { ctx, shutdown } = await startHost(directory, hostProject)
  try {
    if (phase.endsWith('-windows-state')) return await windowsStatePhase(ctx, directory, phase)
    const seeding = phase.startsWith('seed-')
    const { presets: rows, unavailable } = await ctx.agentPresets.remoteExportList()
    const roster = rows.map((row) => row.id)
    for (const id of native) {
      if (seeding || id === 'ptc') {
        assert(
          rows.some((row) => row.id === id && !row.broken),
          id,
        )
      } else {
        // The stock Web profile still resolves hidden IDs for existing sessions.
        assert(!roster.includes(id), id)
        assert.equal(unavailable?.[id]?.id, id === 'cordis' ? 'standard' : id)
        assert.equal(unavailable[id].broken, undefined)
      }
    }
    assert.equal(roster.includes(legacy), seeding, JSON.stringify(roster))
    if (!seeding) {
      assert.equal(unavailable?.[legacy], undefined)
      if (phase !== 'old-default') assert.equal(ctx.agentPresets.defaultId, 'ptc')
    }
    const workspace = join(directory, 'workspace')
    const current = join(directory, 'source.json')
    if (phase === 'seed-default') {
      await ctx.settings.update('agent-preset-registry', { selectedDefault: legacy })
      assert.equal(ctx.agentPresets.defaultId, legacy)
    } else if (phase === 'old-default') {
      // The adapter must not rewrite DSH's saved default or silently route it elsewhere.
      assert.equal(ctx.agentPresets.defaultId, legacy)
      await assert.rejects(ctx.agentPresets.resolve(), { code: 'agent-preset/not-found' })
      const { sessionId } = await ctx.sessionController.create({ cwd: workspace, agentPreset: 'standard' })
      assert.equal(ctx.agentPresets.presetForSession(ctx.sessions.get(sessionId)), 'standard')
      assert.equal(ctx.agentPresets.defaultId, legacy)
    } else if (phase === 'seed-native-history') {
      // A mode selected temporarily before the first turn is not the composition the session restores.
      const ids = []
      for (const creationPreset of [legacy, 'standard']) {
        const { sessionId } = await ctx.sessionController.create({ cwd: workspace, agentPreset: creationPreset })
        const agent = ctx.agents.get(sessionId)
        if (creationPreset === 'standard') await ctx.agentPresets.select(agent, legacy)
        await ctx.agentPresets.select(agent, 'standard')
        await ctx.sessions.flush(agent.session)
        assert.equal(ctx.agentPresets.presetForSession(agent.session), 'standard')
        ids.push(sessionId)
      }
      writeFileSync(current, JSON.stringify(ids))
    } else if (phase === 'native-history') {
      for (const id of json(current)) {
        const { agent } = await ctx.sessionController.resolveAgent(id)
        assert(agent)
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
      await turn(ctx, sessionId, 'SWITCH_TEST_FIRST', legacy)
      const first = trace(directory).find(
        (row) => row.method === 'session/prompt' && row.markers.includes('SWITCH_TEST_FIRST'),
      )
      assert(first)
      writeFileSync(current, JSON.stringify({ sessionId, agentSession: first.session }))
    } else if (phase === 'retired-session') {
      const { sessionId, agentSession } = json(current)
      assert.equal(ctx.agents.get(sessionId), undefined)
      const readHistory = async () => {
        using observation = await ctx.sessionQuery.observeSession(sessionId)
        assert.equal(observation.projections.values.agentPreset, legacy)
        return await observation.data.readEvents()
      }
      const before = await readHistory()
      const answer = before.findLast((event) => event.type === 'assistant/message')
      assert.equal(acpReplayPayloadOf(answer)?.agentSessionId, agentSession)
      const result = await ctx.sessionController.resolveAgent(sessionId)
      assert.match(result.error?.message ?? '', /Unknown agent preset: acp-adapter/)
      assert.equal(ctx.agents.get(sessionId), undefined)
      assert.deepEqual(await readHistory(), before)
      const calls = trace(directory).filter((row) =>
        ['session/load', 'session/resume', 'session/prompt'].includes(row.method),
      )
      assert.deepEqual(
        calls.map((row) => row.method),
        ['session/prompt'],
      )
      const blank = await ctx.sessionController.create({ cwd: workspace })
      assert.equal(ctx.agentPresets.presetForSession(ctx.sessions.get(blank.sessionId)), 'ptc')
    }
    console.log(JSON.stringify({ phase, roster, default: ctx.agentPresets.defaultId }))
  } finally {
    await shutdown.shutdown(0)
  }
}

function verify(args, windowsState) {
  const version = windowsState ? '0.2.3-alpha.4.2' : '0.2.3-alpha.3.2'
  const integrity = windowsState
    ? 'sha512-gChG72iG+UisvrdN04dFXFBKY2Wy2QuUVABl8kdr5XHSMwAOahOvAZ/emfayfTtkzA1pd97I8VeewC7v4N+qlQ=='
    : 'sha256-vf/3a1nPQiDfgaea5PHbRfZCKat6E8kN2kkXQZHUQlo='
  const { released, candidate, releasedProject } = upgradeInputs(args, version, integrity)
  const sandbox = mkdtempSync(join(tmpdir(), 'dsh-acp-session-upgrade-'))
  try {
    const oldBundle = unpackBundle(sandbox, released, 'release', releasedProject, version)
    const newBundle = unpackBundle(sandbox, candidate, 'candidate', repo, candidateManifest.version)
    const groups = windowsState
      ? [['state', ['seed-windows-state', 'resume-windows-state', 'move-windows-state']]]
      : [
          ['fresh', ['fresh']],
          ['upgrade', ['seed-session', 'retired-session']],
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
          JSON.stringify([{ id: 'ui-plugin-manager', config: { registryProbeEnabled: false } }]),
        )
        runHostPhase(script, phase, directory, seeding ? releasedProject : repo)
      }
    }
    console.log(JSON.stringify({ releasedSha256: digest(released), candidateSha256: digest(candidate) }))
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
}

if (process.argv[2] === '--worker') await worker(process.argv[3], process.argv[4], process.argv[5])
else {
  const windowsState = process.argv[2] === '--windows-state'
  verify(process.argv.slice(windowsState ? 3 : 2), windowsState)
}
