import { expect, it } from 'vitest'
import { availableLaunchers, scannedDraft } from '../../../src/client/ui/LocalAgentScan.ts'

const custom = { name: 'Custom', command: 'custom', args: [], env: {} }
const codex = { id: 'codex-acp', command: 'codex-acp' }
it('separates user ids from runtime identity, without overwriting a custom profile', () => {
  const agents = { 'codex-acp': custom, 'codex-acp-2': custom }
  expect(availableLaunchers([codex], agents).get(codex.id)).toBe(codex.command)
  const seed = scannedDraft(codex.id, codex.command, agents)!
  expect(seed).toMatchObject({ id: 'codex-acp-3', command: codex.command, runtime: 'codex', catalogId: codex.id })
  expect(availableLaunchers([codex], { custom: { ...custom, runtime: 'codex' } }).size).toBe(0)
})
it('accepts the alternate CodeBuddy command but not returned paths or unknown commands', () => {
  const buddy = { id: 'codebuddy-code', command: 'codebuddy' }
  expect(scannedDraft(buddy.id, buddy.command, {})).toMatchObject({
    command: 'codebuddy',
    argsText: '--acp',
    runtime: 'codebuddy',
  })
  expect(
    availableLaunchers(
      [
        { ...buddy, command: '/bin/codebuddy' },
        { ...codex, command: 'custom' },
      ],
      {},
    ).size,
  ).toBe(0)
  expect(scannedDraft('codex-acp', 'custom', {})).toBeUndefined()
})
