import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { AcpSessionRuntime } from '../../../src/runtime/session/session-runtime.ts'
import { sharedTestSubprocess } from '../../fixtures/subprocess-seam-testing.ts'

// Opt in to a local release check. Real binaries negotiate and create ephemeral
// sessions through the adapter runtime. No model prompt is needed for a catalog.
const provider = process.env.DSH_NATIVE_COMMAND_AGENT
const peers: Record<string, readonly [string, ...string[]]> = {
  devin: ['devin', 'acp'],
  codebuddy: ['codebuddy', '--acp'],
  codex: ['codex-acp'],
  claude: ['claude-agent-acp'],
  antigravity: ['agy', 'acp'],
  opencode: ['opencode', 'acp'],
  copilot: ['copilot', '--acp', '--stdio'],
}
it.skipIf(!provider)(
  'reads the selected real Agent command directory from its own connection',
  async () => {
    const peer = peers[provider!]
    if (!peer) throw new Error('Unknown DSH_NATIVE_COMMAND_AGENT')
    const { seam, raw } = await sharedTestSubprocess()
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-native-directory-'))
    const command = await raw.resolveExecutable(process.env.DSH_NATIVE_COMMAND_BINARY ?? peer[0], {})
    const argv = [command, ...peer.slice(1)]
    const env: Record<string, string> = {}
    if (provider === 'codex') {
      env.CODEX_HOME = join(cwd, 'codex-home')
      await mkdir(env.CODEX_HOME)
      await writeFile(join(env.CODEX_HOME, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'test-only' }), {
        mode: 0o600,
      })
    }
    const runtime = new AcpSessionRuntime({
      cwd,
      profileId: provider!,
      subprocess: seam,
      config: { command, args: argv.slice(1), env },
      prepareLaunch: async () => ({ argv, env, spawnPlan: { argv, env } }),
    })
    try {
      await runtime.initialize(AbortSignal.timeout(45_000))
      const version = runtime.agentInfo?.version
      let creationFailed = false
      try {
        await runtime.start(AbortSignal.timeout(45_000))
      } catch (error) {
        if (provider !== 'copilot' || !String(error).includes('session/new')) throw error
        creationFailed = true
      }
      if (creationFailed) expect(runtime.nativeCommands).toBeUndefined()
      else await vi.waitFor(() => expect(runtime.nativeCommands?.commands.length).toBeGreaterThan(0), { timeout: 8000 })
      const commands = runtime.nativeCommands?.commands ?? []
      expect(new Set(commands.map((item) => item.name)).size).toBe(commands.length)
      const receipt = {
        provider,
        version,
        created: !creationFailed,
        count: commands.length,
        argumentHints: commands.filter((item) => item.inputHint).length,
        sha256: createHash('sha256').update(JSON.stringify(commands)).digest('hex'),
        containsPlan: commands.some((item) => item.name === 'plan'),
        prompts: 0,
      }
      if (process.env.DSH_E2E_EVIDENCE_DIR) {
        await mkdir(process.env.DSH_E2E_EVIDENCE_DIR, { recursive: true })
        await writeFile(
          join(process.env.DSH_E2E_EVIDENCE_DIR, provider + '-catalog.json'),
          JSON.stringify(receipt, null, 2),
        )
      }
    } finally {
      await runtime.close()
      await rm(cwd, { recursive: true, force: true })
    }
    expect(runtime.nativeCommands).toBeUndefined()
  },
  65_000,
)
