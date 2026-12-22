import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import {
  localProfileFileTools,
  openCodeProjectToolSelection,
} from '../../../src/host/composition/local-profile-file-tools.ts'
import type { AcpAgentConfig } from '../../../src/contract/agent-config.ts'
import { sharedTestSubprocess } from '../../fixtures/subprocess-seam-testing.ts'

it('keeps manual account support separate from native file permissions for every renamed launcher', async () => {
  const { seam } = await sharedTestSubprocess()
  const local = { ok: true, seam: { ...seam, localExecution: true } } as const
  const cwd = process.cwd()
  const profile: AcpAgentConfig = {
    name: 'Team',
    runtime: 'codex',
    command: 'team-agent',
    args: [],
    env: { DEFAULT_AUTH_REQUEST: '', MODEL_PROVIDER: '', CODEX_CONFIG: '' },
    nativeFileTools: ['read'],
    nativeFileWorkspaces: [cwd],
  }
  expect(localProfileFileTools('work', { ...profile, command: 'codex-acp' }, local, cwd)).toEqual(['read'])
  const { runtime: _, ...implicit } = profile
  for (const runtime of ['codex', 'claude', 'devin', 'antigravity'] as const) {
    const args = runtime === 'devin' || runtime === 'antigravity' ? ['acp'] : []
    expect(localProfileFileTools('work', { ...profile, runtime, args }, local, cwd)).toBeUndefined()
    expect(localProfileFileTools(runtime, { ...implicit, args }, local, cwd)).toBeUndefined()
  }
})

it('requires a direct local launch and the exact selected directory, resolving project aliases', async () => {
  const root = await mkdtemp(join(tmpdir(), 'acp-native-file-profile-'))
  try {
    const project = join(root, 'project')
    const nested = join(project, 'nested')
    const file = join(root, 'file')
    const alias = join(root, 'project-alias')
    await mkdir(nested, { recursive: true })
    await writeFile(file, '')
    await symlink(project, alias, 'junction')
    const { seam } = await sharedTestSubprocess()
    const local = { ok: true, seam: { ...seam, localExecution: true } } as const
    const profile: AcpAgentConfig = {
      name: 'Antigravity',
      command: 'agy',
      args: ['acp'],
      env: {},
      nativeFileTools: ['read', 'grep'],
      nativeFileWorkspaces: [project],
    }
    const select = (cwd: string | undefined, changes?: Partial<AcpAgentConfig>) =>
      localProfileFileTools('antigravity', { ...profile, ...changes }, local, cwd)
    expect(select(alias)).toEqual(['read', 'grep'])
    expect(select(project, { nativeFileWorkspaces: [alias] })).toEqual(['read', 'grep'])
    await unlink(alias)
    await symlink(root, alias, 'junction')
    expect(select(alias)).toBeUndefined()
    for (const cwd of [undefined, '.', root, nested, join(root, 'missing')]) expect(select(cwd)).toBeUndefined()
    expect(select(file, { nativeFileWorkspaces: [file] })).toBeUndefined()
    expect(select(project, { nativeFileWorkspaces: [] })).toBeUndefined()
    expect(select(project, { nativeFileTools: [] })).toBeUndefined()
    expect(select(project, { command: 'ssh', args: ['elsewhere', 'agy', 'acp'] })).toBeUndefined()
    expect(select(project, { command: './agy' })).toBeUndefined()
    expect(select(project, { args: ['acp', '--unrecognized-flag'] })).toBeUndefined()
    expect(localProfileFileTools('antigravity', profile, { ok: true, seam }, project)).toBeUndefined()
    expect(localProfileFileTools('antigravity', profile, { ok: false, message: 'absent' }, project)).toBeUndefined()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('selects tools separately for each exact OpenCode project, including a canonical alias', async () => {
  const root = await mkdtemp(join(tmpdir(), 'acp-opencode-project-'))
  try {
    const first = join(root, 'one')
    const second = join(root, 'two')
    await mkdir(first)
    await mkdir(second)
    const alias = join(root, 'alias')
    await symlink(first, alias, 'junction')
    const { seam } = await sharedTestSubprocess()
    const local = { ok: true, seam: { ...seam, localExecution: true } } as const
    const profile = {
      name: 'OpenCode',
      command: 'opencode',
      args: ['acp'],
      env: {},
      openCodeProjectTools: [
        { directory: first, tool: 'todo_write' },
        { directory: second, tool: 'present' },
      ],
    }
    expect(openCodeProjectToolSelection('oc', profile, local, alias)).toEqual(['todo_write'])
    expect(openCodeProjectToolSelection('oc', profile, local, second)).toEqual(['present'])
    expect(openCodeProjectToolSelection('oc', profile, local, root)).toEqual([])
    expect(openCodeProjectToolSelection('oc', { ...profile, command: 'ssh' }, local, first)).toEqual([])
    expect(openCodeProjectToolSelection('oc', profile, { ok: true, seam }, first)).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
