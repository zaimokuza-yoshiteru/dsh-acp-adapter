import { describe, expect, it } from 'vitest'
import { accountUsageLinks, accountUsageProvider } from '../../../src/contract/account-usage.ts'
import type { AcpAgentConfig } from '../../../src/contract/agent-config.ts'

const buddy: AcpAgentConfig = { name: 'My Agent', command: 'codebuddy', args: ['--acp'], env: {} }
const links = (config: Partial<AcpAgentConfig>, model?: string) =>
  accountUsageLinks('custom', { ...buddy, ...config }, model)

describe('manual account usage guides', () => {
  it('recognizes the Windows Antigravity executable in the browser and on its local Host', () => {
    const config = { ...buddy, args: ['acp', '--stdio'] }
    for (const command of [
      'agy.exe',
      'agy.cmd',
      'C:\\Program Files\\谷歌\\AGY.EXE',
      '\\\\host\\tools\\agy.exe',
      '//host/tools/agy.exe',
    ]) {
      expect(accountUsageProvider('custom', { ...config, command })).toBe('antigravity')
      expect(accountUsageProvider('custom', { ...config, command }, 'win32')).toBe('antigravity')
    }
    for (const command of ['.\\agy.exe', 'C:agy.exe', 'proxy-agy.exe'])
      expect(accountUsageProvider('custom', { ...config, command }, 'win32')).toBeUndefined()
    expect(accountUsageProvider('custom', { ...config, command: '/opt/agy.exe' }, 'linux')).toBeUndefined()
    expect(
      accountUsageProvider('custom', { ...config, command: 'agy.exe', args: ['acp', '--login'] }, 'win32'),
    ).toBeUndefined()
  })

  it('only queries direct Claude ACP and OpenCode CLI profiles', () => {
    for (const [command, args, provider] of [
      ['claude-agent-acp', [], 'claude'],
      ['opencode', ['acp'], 'opencode'],
    ] as const) {
      const config = { ...buddy, command, args: [...args] }
      expect(accountUsageProvider('custom', config)).toBe(provider)
      for (const extra of [
        { args: [...args, '--custom'] },
        { command: './' + command },
        { command: 'npx' },
        { runtime: 'devin' as const },
      ])
        expect(accountUsageProvider('custom', { ...config, ...extra })).toBeUndefined()
    }
    expect(links({}).every((link) => link.url.endsWith('/profile/plan'))).toBe(true)
  })

  it('offers both CodeBuddy sites when login region is unknown, even with a localized CLI', () => {
    expect(links({ env: { LANG: 'zh_CN.UTF-8' } }).map((link) => link.site)).toEqual(['cn', 'intl'])
    expect(
      links({
        command: 'npx.cmd',
        args: ['--yes', '@tencent-ai/codebuddy-code@2.185.0', '--acp'],
        runtime: 'codebuddy',
      }),
    ).toEqual(links({}))
    expect(accountUsageProvider('custom', buddy)).toBeUndefined()
  })

  it('only offers the cbc alias public guides for an explicit CodeBuddy ACP profile', () => {
    const config = { ...buddy, runtime: 'codebuddy' as const }
    for (const command of ['cbc', 'C:/Tools/CBC.cmd', '/usr/local/bin/cbc', 'cbc.exe']) {
      const alias = { ...config, command }
      expect(links(alias)).toEqual(links({}))
      expect(links({ ...alias, env: { CODEBUDDY_INTERNET_ENVIRONMENT: 'selfhosted' } })).toEqual([])
      expect(accountUsageProvider('custom', alias)).toBeUndefined()
    }
    expect(links({ command: 'cbc' })).toEqual([])
    expect(links({ ...config, command: 'cbc', args: ['--acp', '--extra'] })).toEqual([])
  })

  it('respects explicit public regions and omits unsuitable tenant or proxy guides', () => {
    expect(links({ env: { CODEBUDDY_INTERNET_ENVIRONMENT: 'internal' } }).map((link) => link.site)).toEqual(['cn'])
    expect(links({ env: { CODEBUDDY_BASE_URL: 'https://www.codebuddy.ai/v1' } }).map((link) => link.site)).toEqual([
      'intl',
    ])
    const deployments: Record<string, string>[] = [
      { CODEBUDDY_INTERNET_ENVIRONMENT: 'selfhosted' },
      { CODEBUDDY_INTERNET_ENVIRONMENT: 'ioa' },
      { CODEBUDDY_INTERNET_ENVIRONMENT: 'internal', CODEBUDDY_BASE_URL: 'https://www.codebuddy.ai' },
      { CODEBUDDY_BASE_URL: 'https://www.codebuddy.ai.example.test/' },
      { CODEBUDDY_BASE_URL: 'https://www.codebuddy.ai@example.test/' },
    ]
    for (const env of deployments) expect(links({ env })).toEqual([])
  })

  it('offers only CodeBuddy guides valid on both case-sensitive and Windows Hosts', () => {
    const sites = (env: Record<string, string>) => links({ env }).map((link) => link.site)
    expect(sites({ codebuddy_internet_environment: 'internal' })).toEqual(['cn'])
    expect(sites({ CodeBuddy_Base_Url: 'https://www.codebuddy.ai/v1' })).toEqual(['intl'])
    expect(sites({ codebuddy_internet_environment: 'ioa' })).toEqual([])
    expect(sites({ codebuddy_base_url: 'https://private.example' })).toEqual([])
    expect(
      sites({ CODEBUDDY_BASE_URL: 'https://www.codebuddy.cn', codebuddy_base_url: 'https://www.codebuddy.ai' }),
    ).toEqual([])
    expect(
      sites({ codebuddy_base_url: 'https://private.example', CODEBUDDY_BASE_URL: 'https://www.codebuddy.cn' }),
    ).toEqual(['cn'])
  })

  it('only links OpenCode billing for a concrete OpenCode provider model', () => {
    const config = { command: '/installed/opencode', args: ['acp'] }
    for (const model of ['opencode-go/sample', 'opencode/sample'])
      expect(links(config, model)).toEqual([
        { site: 'opencode-billing', url: 'https://opencode.ai/docs/console/billing/' },
      ])
    for (const model of [undefined, 'opencode-go/', 'openrouter/vendor/model', 'dsh-acp:current-config'])
      expect(links(config, model)).toEqual([{ site: 'opencode-providers', url: 'https://opencode.ai/docs/providers/' }])
  })

  it('covers the official Claude launcher without inferring billing from a model or login', () => {
    const claude = links({ command: 'C:\\bin\\claude-agent-acp.exe', args: [], runtime: 'claude' })
    expect(claude[0]?.url).toBe('https://code.claude.com/docs/en/costs')
    expect(links({ command: 'npx', args: ['@agentclientprotocol/claude-agent-acp@0.108.1'] })).toEqual(claude)
  })

  it('keeps unsupported, conflicting and lookalike launches out', () => {
    expect(links({ command: 'npx', args: ['@other/copilot', '--acp'] })).toEqual([])
    expect(links({ command: 'copilot', args: ['--acp'], runtime: 'devin' })).toEqual([])
    expect(links({ command: 'sh', args: ['-c', 'codebuddy --acp'], runtime: 'codebuddy' })).toEqual([])
    expect(links({ command: 'copilot', args: ['--acp', '--unknown'] })).toEqual([])
    expect(links({ command: 'claude-agent-acp', args: [], runtime: 'devin' })).toEqual([])
    expect(links({ runtime: 'kimi' })).toEqual([])
  })

  it('shows the same billing guide for local and registry GitHub Copilot launches without querying an account', () => {
    const direct = { ...buddy, command: 'copilot', args: ['--acp'] }
    const expected = [
      {
        site: 'provider',
        url: 'https://docs.github.com/en/copilot/how-tos/manage-and-track-spending/monitor-ai-usage',
      },
    ]
    expect(links(direct)).toEqual(expected)
    expect(links({ command: 'npx.cmd', args: ['-y', '@github/copilot@1.0.114', '--acp'] })).toEqual(expected)
    expect(accountUsageProvider('github-copilot-cli', direct)).toBeUndefined()
  })
})
