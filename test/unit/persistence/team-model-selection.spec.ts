import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ACP_SIDECAR_DB_FILENAME, createAcpSidecar, type AcpSidecar } from '../../../src/persistence/sidecar.ts'
import { ACP_CONFIG_IDENTIFIER_MAX } from '../../../src/contract/config-options.ts'
import { acpDeclaredModelRoute } from '../../../src/contract/model-selection.ts'

let root = ''
let store: AcpSidecar

function dbFile(): string {
  return path.join(root, ACP_SIDECAR_DB_FILENAME)
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-team-model-selection-'))
  store = createAcpSidecar({ root })
})

afterEach(async () => {
  await store.dispose().catch(() => undefined)
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe('RC.5 member model selection upgrade', () => {
  const id = SessionId('member')
  const currentSchema =
    'CREATE TABLE member_model_selections (dsh_session_id TEXT PRIMARY KEY, binding_key TEXT NOT NULL, model_id TEXT NOT NULL, session_seq INTEGER, native_selection_key TEXT) STRICT'
  function fixture(schema: string, values: (string | number | null)[]) {
    const db = new DatabaseSync(dbFile())
    try {
      db.exec(schema)
      db.prepare(`INSERT INTO member_model_selections VALUES (${values.map(() => '?').join(',')})`).run(...values)
    } finally {
      db.close()
    }
  }

  it('migrates the old three-column table without overriding an unrelated pending choice', async () => {
    fixture(
      'CREATE TABLE member_model_selections (dsh_session_id TEXT PRIMARY KEY,binding_key TEXT NOT NULL,model_id TEXT NOT NULL) STRICT',
      [id, 'binding', 'model'],
    )
    const selection = { bindingKey: 'binding', model: 'model' }
    expect(await store.readMemberModelSelection(id)).toEqual(selection)
    await store.clearMemberModelSelection(id, { ...selection, model: 'different' })
    await store.dispose()
    store = createAcpSidecar({ root })
    expect(await store.readMemberModelSelection(id)).toEqual(selection)
    await store.clearMemberModelSelection(id, selection)
    expect(await store.readMemberModelSelection(id)).toBeUndefined()
  })

  it('compares the complete native cut, session and binding before consuming an escaped model', async () => {
    const model = acpDeclaredModelRoute('dsh-acp:'.padEnd(ACP_CONFIG_IDENTIFIER_MAX, 'x'))
    const selection = { bindingKey: 'b', model, sessionSeq: 42, nativeSelectionKey: '["provider","model",null]' }
    fixture(currentSchema, [id, 'b', model, 42, selection.nativeSelectionKey])
    expect(await store.readMemberModelSelection(id)).toEqual(selection)
    for (const stale of [
      { bindingKey: 'other' },
      { sessionSeq: 41 },
      { nativeSelectionKey: 'other' },
      { model: 'other' },
    ]) {
      await store.clearMemberModelSelection(id, { ...selection, ...stale })
      expect(await store.readMemberModelSelection(id)).toEqual(selection)
    }
    expect(await store.readMemberModelSelection(SessionId('other'))).toBeUndefined()
    await store.clearMemberModelSelection(id, selection)
    expect(await store.readMemberModelSelection(id)).toBeUndefined()
  })

  it('leaves databases without legacy choices free of the retired table', async () => {
    const fixture = new DatabaseSync(dbFile())
    fixture.exec('CREATE TABLE retained (marker TEXT)')
    fixture.close()
    expect(await store.readMemberModelSelection(id)).toBeUndefined()
    await store.clearMemberModelSelection(id, { bindingKey: 'b', model: 'm' })
    const db = new DatabaseSync(dbFile())
    try {
      expect(
        db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('member_model_selections','retained')").all(),
      ).toEqual([{ name: 'retained' }])
    } finally {
      db.close()
    }
  })

  it('rejects unsafe session ids and ignores malformed imported records', async () => {
    fixture(currentSchema, [id, 'b', 'model', -1, null])
    expect(await store.readMemberModelSelection(id)).toBeUndefined()
    await expect(store.readMemberModelSelection(SessionId('../escape'))).rejects.toThrow(TypeError)
  })
})
