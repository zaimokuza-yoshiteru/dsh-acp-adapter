import { expect, it, vi } from 'vitest'
import type { ToolExecutionSuccess } from '@deepseek-ai/dsh-tools'
import { revisitForgePanel } from '../../../src/host/tools/forge-panel.ts'
import { nativeToolProvider } from '../../../src/host/tools/native-tool-provider.ts'
import { hasLocalToolHost } from '../../../src/host/handoff/execution-host.ts'

vi.mock('../../../src/host/tools/native-tool-provider.ts', () => ({ nativeToolProvider: vi.fn() }))
vi.mock('../../../src/host/handoff/execution-host.ts', () => ({ hasLocalToolHost: vi.fn() }))

function fixture() {
  vi.mocked(nativeToolProvider).mockReturnValue('native')
  vi.mocked(hasLocalToolHost).mockReturnValue(true)
  const agent = { id: 'chat', session: {} }
  const revisit = vi.fn(async (_id: string, _signal: AbortSignal) => {})
  const services: Record<string, unknown> = {
    agents: { get: () => agent },
    workingDirectory: { get: () => '/project' },
    forgePanel: { revisit },
  }
  const ctx = { get: (key: string) => services[key] }
  const controller = new AbortController()
  const run = (command: unknown, patch: Record<string, unknown> = {}, name = 'bash') => {
    const result = {
      isError: false,
      content: [],
      value: {
        cwd: '/project',
        kind: 'foreground',
        exitCode: 0,
        signal: null,
        aborted: false,
        timedOut: false,
        ...patch,
      },
    } as ToolExecutionSuccess
    revisitForgePanel(ctx as never, agent as never, { name } as never, command, result, controller.signal)
  }
  return { run, controller, services, revisit }
}

it('only asks the followed panel to reinspect and does not forward a remote, URL or branch', () => {
  const { run, controller, revisit } = fixture()
  for (const command of [
    'git push -u origin branch',
    'git switch main',
    'git checkout work',
    'gh pr create --fill',
    'glab mr create --fill',
  ]) {
    run(command, {}, command.startsWith('glab') ? 'pwsh' : 'bash')
    expect(revisit).toHaveBeenLastCalledWith('chat', controller.signal)
  }
  expect(revisit).toHaveBeenCalledTimes(5)
})

it('ignores output, unconfirmed results, other workspaces, replaced providers and stale owners', () => {
  const { run, controller, revisit, services } = fixture()
  for (const command of [
    undefined,
    'git push --dry-run',
    'git push -n origin',
    'echo git push',
    'git push || true',
    'git push; echo ok',
    'git status',
    'gh pr view',
    'https://github.com/a/b/pull/1',
  ])
    run(command, { stdout: { text: 'https://github.com/a/b/pull/1' } })
  for (const patch of [
    { cwd: '/elsewhere' },
    { kind: 'background' },
    { kind: 'promoted' },
    { exitCode: null },
    { exitCode: 1 },
    { signal: 'SIGINT' },
    { stopped: 'timeout' },
    { aborted: true },
    { timedOut: true },
  ])
    run('git push', patch)
  run('git push', {}, 'external')
  vi.mocked(nativeToolProvider).mockReturnValueOnce(undefined)
  run('git push')
  vi.mocked(hasLocalToolHost).mockReturnValueOnce(false)
  run('git push')
  const agents = services.agents
  services.agents = { get: () => ({ id: 'chat' }) }
  run('git push')
  services.agents = agents
  controller.abort()
  run('git push')
  expect(revisit).not.toHaveBeenCalled()
})

it('never retries the tool if the optional panel goes away', () => {
  const { run, revisit, services } = fixture()
  revisit.mockRejectedValueOnce(new Error('unmounted'))
  run('git push')
  delete services.forgePanel
  run('git push')
  expect(revisit).toHaveBeenCalledTimes(1)
})
