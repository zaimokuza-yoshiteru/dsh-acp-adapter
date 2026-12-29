// Exercise two exact CLI / plugin pairs on one Web profile. Neither package is linked into the profile by hand.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { acpReplayPayloadOf } from '../src/domain/session/acp-replay-payload.ts'
import { verifyMcpDependencies } from './verify-dev-dependencies.ts'
import {
  assertAcpConfigSentinel,
  assertBundleRemoved,
  assertComposedDump,
  assertOnlyBundleCompositionChanged,
  redactGateOutput,
} from './install-gate.ts'
import {
  adapter,
  candidateManifest,
  digest,
  hostRoot,
  json,
  repo,
  runHostPhase,
  startHost,
  trace,
  turn,
  upgradeEnvironment,
  upgradeInputs,
} from './upgrade-host.mjs'

const script = fileURLToPath(import.meta.url)
const release = '0.2.3-alpha.4.5'
const integrity = 'sha512-J+w3yOVGGcklo8M+37E6EoTW1n4qAfFpInvAEWAt/qi9x0DoBeZfytXyuwAa4o6dnnKSfK2mnEyQB6iduqd+oQ=='
const retired = '@deepseek-ai/dsh-deepseek-chat-import'
const model = { provider: 'acp-fixture', model: 'a' }

async function seed(ctx, directory) {
  const { workspace } = await ctx.workspaceController.create({ path: join(directory, 'workspace') })
  await ctx.settings.replace('dsh-acp-adapter', {
    devinReviewModel: 'swe-1-6-fast',
    agents: {
      fixture: {
        name: 'CLI upgrade fixture',
        command: process.execPath,
        args: [join(repo, 'test/mock-agent/model-switch-agent.ts')],
        env: { MOCK_SWITCH_DIRECTORY: directory },
      },
    },
  })
  await ctx.get('dshAcp').health({ agentId: 'fixture', recheck: true })
  await ctx.agentDefaultModel.saveSelection(model)
  const { sessionId } = await ctx.sessionController.create({
    workspaceId: workspace.workspaceId,
    agentPreset: 'standard',
  })
  await turn(ctx, sessionId, 'SWITCH_TEST_FIRST', 'standard')
  const prompts = trace(directory).filter((row) => row.method === 'session/prompt')
  assert.equal(prompts.length, 1)
  assert.deepEqual(prompts[0].markers, ['SWITCH_TEST_FIRST'])
  writeFileSync(join(directory, 'source.json'), JSON.stringify({ sessionId, agentSession: prompts[0].session }))
}

async function checkColdSession(ctx, directory, resume) {
  const { sessionId, agentSession } = json(join(directory, 'source.json'))
  assert.deepEqual(ctx.agentDefaultModel.currentSelection(), model)
  const { items } = await ctx.sessionController.list({}, AbortSignal.timeout(10_000))
  const rows = items.filter((item) => item.sessionId === sessionId)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].blank, false)
  assert.equal(ctx.agents.get(sessionId), undefined)
  {
    using observation = await ctx.sessionQuery.observeSession(sessionId)
    assert.equal(observation.projections.values.agentPreset, 'standard')
    const events = await observation.data.readEvents()
    const receipts = events.filter((event) => event.type === 'assistant/message').map(acpReplayPayloadOf)
    assert.equal(receipts.length, resume ? 1 : 2)
    for (const receipt of receipts) {
      assert.equal(receipt?.ownerDshSessionId, sessionId)
      assert.equal(receipt.agentSessionId, agentSession)
    }
  }
  const before = trace(directory).length
  if (resume) await turn(ctx, sessionId, 'SWITCH_TEST_SECOND', 'standard')
  const calls = trace(directory)
  const prompts = calls.filter((row) => row.method === 'session/prompt')
  assert.equal(prompts.length, 2, 'neither startup nor history replay may send a duplicate prompt')
  assert.equal(prompts[1].session, agentSession)
  assert.deepEqual(prompts[1].markers, ['SWITCH_TEST_SECOND'])
  assert.deepEqual(prompts[1].history, ['SWITCH_TEST_FIRST'])
  if (resume) {
    assert.notEqual(prompts[0].pid, prompts[1].pid)
    assert(
      calls
        .slice(before)
        .some((row) => row.method === 'session/load' && row.session === agentSession && row.pid === prompts[1].pid),
    )
  }
}

async function worker(phase, directory, project) {
  const { ctx, shutdown } = await startHost(directory, project)
  try {
    assert(ctx.profileContext.startedBundles.includes(adapter))
    if (phase === 'seed') await seed(ctx, directory)
    else await checkColdSession(ctx, directory, phase === 'resume')
    console.log(JSON.stringify({ phase, host: json(join(hostRoot(project), 'package.json')).version }))
  } catch (error) {
    console.error(redactGateOutput(String(error.stack ?? error)))
    await shutdown.shutdown(1)
    throw error
  } finally {
    await shutdown.shutdown(0)
  }
}

// Inspect the closed database without installing either reader. The original audit rows must survive
// the package update, the resumed turn, the rejected downgrade and removal of the bundle.
function audit(directory) {
  const { sessionId, agentSession } = json(join(directory, 'source.json'))
  const db = new DatabaseSync(join(directory, 'home/dsh-acp/sidecar.sqlite'), { readOnly: true })
  try {
    const binding = db.prepare('SELECT acp_session_id FROM bindings WHERE dsh_session_id = ?').get(sessionId)
    assert.equal(binding?.acp_session_id, agentSession)
    const rows = db.prepare('SELECT * FROM audit WHERE dsh_session_id = ? ORDER BY seq').all(sessionId)
    assert(rows.length > 0)
    return rows
  } finally {
    db.close()
  }
}

function verify(directory, { released, candidate, releasedProject }) {
  const env = {
    ...upgradeEnvironment(directory),
    NO_COLOR: '1',
    npm_config_store_dir: join(directory, 'store'),
    npm_config_userconfig: join(directory, 'user.rc'),
    npm_config_globalconfig: join(directory, 'global.rc'),
  }
  writeFileSync(env.npm_config_userconfig, '')
  writeFileSync(env.npm_config_globalconfig, '')
  writeFileSync(join(directory, 'fault'), 'none')
  writeFileSync(
    join(directory, 'phase.patch.yml'),
    '- id: ui-plugin-manager\n  config:\n    registryProbeEnabled: false\n',
  )
  mkdirSync(join(directory, 'workspace'))
  const previous = join(directory, 'previous.tgz')
  const next = join(directory, 'next.tgz')
  copyFileSync(released, previous)
  copyFileSync(candidate, next)
  const profile = join(env.DSH_HOME, 'profiles/web')
  const manifest = join(profile, 'package.json')
  const installed = join(profile, 'node_modules', adapter)
  function cli(project, args, home = env.DSH_HOME, status = 0) {
    const result = spawnSync(process.execPath, [join(hostRoot(project), 'lib/bin.js'), ...args], {
      cwd: directory,
      env: { ...env, DSH_HOME: home },
      encoding: 'utf8',
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
    })
    assert.ifError(result.error)
    assert.equal(result.status, status, redactGateOutput(result.stdout.slice(-1000) + result.stderr.slice(-3000)))
    return result
  }
  const dump = ['--profile', 'web', '--dump-default-config']
  const plugin = ['plugin', '--profile', 'web']
  const add = (file) => [...plugin, 'add', file, '--save-exact', '--ignore-scripts']
  function checkInstallation(project, version, stock) {
    const pkg = json(join(installed, 'package.json'))
    assert.equal(pkg.name, adapter)
    assert.equal(pkg.version, version)
    assert.equal(pkg.engines.dsh, json(join(hostRoot(project), 'package.json')).version)
    const defaults = cli(project, dump).stdout
    assertOnlyBundleCompositionChanged(stock, defaults)
    const phase = project === releasedProject ? 'upgrade-baseline' : 'current'
    if (phase === 'current') verifyMcpDependencies(installed)
    assertComposedDump(defaults, phase)
    const configured = cli(project, ['--profile', 'web', '--dump-config']).stdout
    assertComposedDump(configured, phase)
    assertAcpConfigSentinel(configured)
    assert.equal(configured.match(/^\s*- id: deepseek-chat-import\s*$/gm)?.length, 1)
  }

  // Seed a Web profile with the old optional import selection, just as the old plugin manager persisted it.
  cli(releasedProject, dump)
  const original = json(manifest)
  original.dsh.profile.bundles.push(retired)
  writeFileSync(manifest, JSON.stringify(original))
  const oldStock = cli(releasedProject, dump).stdout
  cli(releasedProject, add(previous))
  runHostPhase(script, 'seed', directory, releasedProject)
  checkInstallation(releasedProject, release, oldStock)
  const firstAudit = audit(directory)
  const prior = json(manifest)
  assert(prior.dsh.profile.bundles.includes(retired))
  assert(prior.dsh.profile.bundles.includes(adapter))

  // The new CLI must skip the incompatible bundle until updated. Its own stock composition includes import.
  const stock = cli(repo, dump, join(directory, 'stock')).stdout
  const skipped = cli(repo, dump)
  assert.match(skipped.stderr, /skipping profile bundle "@zaimokuza\/dsh-acp-adapter".*incompatible/)
  assertBundleRemoved(skipped.stdout)
  assertOnlyBundleCompositionChanged(stock, skipped.stdout)
  prior.dsh.profile.bundles = prior.dsh.profile.bundles.filter((name) => name !== retired)
  assert.deepEqual(json(manifest), prior)
  cli(repo, add(next))
  checkInstallation(repo, candidateManifest.version, stock)
  assert.deepEqual(audit(directory), firstAudit)
  runHostPhase(script, 'resume', directory, repo)
  const resumedAudit = audit(directory)
  assert.deepEqual(resumedAudit.slice(0, firstAudit.length), firstAudit)

  // A mistaken downgrade must leave a working candidate and its data in place.
  const updated = json(manifest)
  assert.deepEqual(updated.dsh.profile.bundles, prior.dsh.profile.bundles)
  const rejected = cli(repo, add(previous), env.DSH_HOME, 1)
  assert.match(rejected.stderr, /installation rejected: .*incompatible/)
  assert.deepEqual(json(manifest), updated)
  checkInstallation(repo, candidateManifest.version, stock)
  runHostPhase(script, 'restart', directory, repo)
  cli(repo, [...plugin, 'remove', adapter])
  const removed = cli(repo, dump).stdout
  assertBundleRemoved(removed)
  assertOnlyBundleCompositionChanged(stock, removed)
  assert(!Object.hasOwn(json(manifest).dependencies ?? {}, adapter))
  assert(!json(manifest).dsh.profile.bundles.includes(adapter))
  assert(!existsSync(installed))
  assert.deepEqual(audit(directory), resumedAudit)
  assert.equal(trace(directory).filter((row) => row.method === 'session/prompt').length, 2)
  console.log(JSON.stringify({ release, candidate: candidateManifest.version, candidateSha256: digest(candidate) }))
}

if (process.argv[2] === '--worker') await worker(process.argv[3], process.argv[4], process.argv[5])
else {
  const inputs = upgradeInputs(process.argv.slice(2), release, integrity)
  const directory = mkdtempSync(join(tmpdir(), 'acp-cli-'))
  try {
    verify(directory, inputs)
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}
