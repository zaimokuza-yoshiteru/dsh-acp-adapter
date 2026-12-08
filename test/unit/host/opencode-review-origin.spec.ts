import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  verifyOpenCodeActorOrigin,
  verifyOpenCodeReviewModel,
} from '../../../src/host/approval-review/opencode/review-config.ts'

describe.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')('OpenCode actor config sources', () => {
  let home: string
  let cwd: string
  let config: string
  let env: Record<string, string>

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'opencode-actor-origin-'))
    cwd = join(home, 'work', 'actor')
    config = join(home, 'config', 'opencode')
    env = { HOME: home, XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data') }
    await mkdir(cwd, { recursive: true })
  })
  afterEach(async () => {
    await rm(home, { recursive: true, force: true })
  })

  const verify = () => verifyOpenCodeActorOrigin({ env }, cwd)
  const unavailable = { code: 'unverified-reviewer' }

  it.each(['global', 'explicit'])('rechecks personal project overlays in the %s config directory', async (source) => {
    if (source === 'explicit') {
      config = join(home, 'alternate')
      env.OPENCODE_CONFIG_DIR = config
    }
    const overlay = join(config, 'project', 'opaque-project-id')
    const file = join(overlay, 'opencode.jsonc')
    await verify()
    await mkdir(overlay, { recursive: true })
    await writeFile(file, '{ /* local preferences */ "model": "example/model", }')
    await verify()
    await writeFile(file, '{"plugins":["fixture-extension"]}')
    await expect(verify()).rejects.toMatchObject(unavailable)
    await rm(file)
    await verify()
  })

  it.each(['tools', 'plugin'])('checks file-based %s added after the actor starts', async (source) => {
    const directory = join(config, 'project', 'project-id', source)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'README.md'), 'Documentation')
    await verify()
    await writeFile(join(directory, 'example.ts'), '// Inert fixture')
    await expect(verify()).rejects.toMatchObject(unavailable)
  })

  it('declines a linked personal project directory whose identity cannot be established', async () => {
    const projects = join(config, 'project')
    await mkdir(projects, { recursive: true })
    await verify()
    await symlink(cwd, join(projects, 'project-id'))
    await expect(verify()).rejects.toMatchObject(unavailable)
  })

  it.each(['{env:FIXTURE_SETTING}', '{file:example-setting}'])(
    'declines unresolved config substitution %s',
    async (value) => {
      await verify()
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ model: value })
      await expect(verify()).rejects.toMatchObject(unavailable)
    },
  )

  it('rechecks raw request body overlays on the provider and the effective model', async () => {
    const transport = { package: '@opencode/ai/providers/openai-compatible' }
    verifyOpenCodeReviewModel({ ...transport, body: {} })
    const body = { fixture: true }
    expect(() => verifyOpenCodeReviewModel({ ...transport, body })).toThrow()
    for (const provider of [{ ...transport, body }, { models: { example: { ...transport, body } } }]) {
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ providers: { example: provider } })
      await expect(verify()).rejects.toMatchObject(unavailable)
    }
  })

  it.each(['opencode.db', 'opencode-preview.db'])(
    'checks saved Console config sources in %s without reading credential values',
    async (name) => {
      const data = join(home, 'data', 'opencode')
      await mkdir(data, { recursive: true })
      const db = new DatabaseSync(join(data, name))
      try {
        db.exec(
          'CREATE TABLE account_state(active_org_id); CREATE TABLE control_account(active); CREATE TABLE kv(key,value)',
        )
        db.exec("CREATE TABLE credential(integration_id); INSERT INTO credential VALUES ('other')")
        await verify()
        db.exec("INSERT INTO credential VALUES ('opencode')")
        await expect(verify()).rejects.toMatchObject(unavailable)
      } finally {
        db.close()
      }
    },
  )
})
