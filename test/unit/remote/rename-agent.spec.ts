import { expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { renameAgent } from '../../../src/remote/rename-agent.ts'
import { ACP_SETTINGS_NS } from '../../../src/contract/agent-config.ts'

const base = { name: 'Source', command: 'agent', args: [], env: { SHARED: 'base-value' } }
const expression = { __jsExpr: 'fixture.lookup' }
const original = { ...base, env: { PATH: expression, LABEL: 'original', DROP: 'synthetic' } }
const other = { ...base, env: { LABEL: 'unrelated' } }
const edited = { ...base, name: 'New label', env: { LABEL: 'replacement', EMPTY: '' } }

function fixture(inherited: Record<string, unknown> = {}) {
  const current = { agents: { source: original, other }, aiApproval: false }
  const commit = vi.fn()
  const describe = vi.fn(() => [{ ns: ACP_SETTINGS_NS, revision: 3 }])
  const entry = { options: { id: ACP_SETTINGS_NS, name: '@zaimokuza/dsh-acp-adapter' } }
  const edit = vi.fn(async (_entry, change) => commit(change(current, inherited)))
  const settings = { describe, writable: true }
  const editor = { entries: () => [entry], edit }
  const ctx = { get: (name: string) => (name === 'settings' ? settings : editor) } as unknown as Context
  const move = (source = 'source', target = 'target', revision = 3, remove = ['DROP']) =>
    renameAgent(ctx, () => {}, source, target, revision, edited, remove)
  return { move, current, commit, settings, edit }
}

it('moves only the named source, preserves raw expressions, applies explicit changes and restores inheritance', async () => {
  const h = fixture({ agents: { source: base } })
  await expect(h.move()).resolves.toBeUndefined()
  expect(h.commit).toHaveBeenCalledExactlyOnceWith({
    agents: { source: base, other, target: { ...edited, env: { ...edited.env, PATH: expression } } },
    aiApproval: false,
  })
  expect(h.current.agents.source).toEqual(original)
})

it('fails closed on missing or occupied IDs, stale revisions, absent keys and read-only settings', async () => {
  const h = fixture({ agents: { inherited: base } })
  for (const operation of [
    () => h.move('absent'),
    () => h.move('source', 'source'),
    () => h.move('source', 'other'),
    () => h.move('source', 'inherited'),
    () => h.move('source', 'bad.id'),
    () => h.move('source', 'target', 2),
    () => h.move('source', 'target', 3, ['SHARED']),
  ])
    await expect(operation()).rejects.toBeDefined()
  h.settings.writable = false
  await expect(h.move()).rejects.toBeDefined()
  expect(h.commit).not.toHaveBeenCalled()
})

it('never forwards a provider rejection that includes raw configuration', async () => {
  const h = fixture()
  h.edit.mockRejectedValueOnce(new Error('could not serialize synthetic-value'))
  await expect(h.move()).rejects.toMatchObject({ message: 'Agent settings could not be saved' })
})
