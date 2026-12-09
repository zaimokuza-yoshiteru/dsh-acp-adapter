import { describe, expect, it } from 'vitest'
import baseline from '../../fixtures/launch-identity-before-descriptor-removal.json' with { type: 'json' }
import type { AcpLaunchFingerprintInput } from '../../../src/domain/session/launch-fingerprint.ts'
import type { AcpStubAgentConfig } from '../../../src/domain/session/agent-config.ts'
import {
  ACP_PROFILE_INSTANCE,
  acpLaunchEnvironment,
  acpLaunchFingerprint,
  acpLaunchFingerprintsCompatible,
  acpSessionLaunchCanContinue,
  requiresNativeWindowsRestore,
  profileLaunchIdentityHash,
} from '../../../src/domain/session/launch-fingerprint.ts'
import { acpCanonicalHash16 } from '../../../src/persistence/sidecar.ts'

const HOME = '/home/tester'

describe('acpLaunchEnvironment（Native-first）', () => {
  it('仅传递 profile 显式 env（父环境由 DSH scrubbed subprocess 提供）', async () => {
    const config: AcpStubAgentConfig = {
      name: 'Custom',
      command: 'custom-acp',
      args: [],
      env: { HTTPS_PROXY: 'http://profile-proxy', PROFILE_ONLY: 'yes' },
    }
    await expect(
      acpLaunchEnvironment({
        config,
      }),
    ).resolves.toEqual({
      HTTPS_PROXY: 'http://profile-proxy',
      PROFILE_ONLY: 'yes',
    })
  })
})

function baseConfig(): AcpStubAgentConfig {
  return {
    name: 'Codex',
    command: 'codex-acp',
    args: [],
    env: { ZED_LIKE: '1', ALPHA: '2' },
    runtime: 'codex',
  }
}

function baseInput() {
  return {
    profileId: 'codex',
    config: baseConfig(),
    env: { PATH: '/usr/bin' } as Record<string, string | undefined>,
  }
}

describe('acpLaunchFingerprint（Native 会话连续性）', () => {
  it('相同输入恒等，profile、runtime 或显式配置变化会改变指纹', () => {
    const base = acpLaunchFingerprint(baseInput())
    expect(acpLaunchFingerprint(baseInput())).toEqual(base)
    expect(acpCanonicalHash16(acpLaunchFingerprint({ ...baseInput(), profileId: 'codex-alt' }))).not.toBe(
      acpCanonicalHash16(base),
    )
    expect(
      acpCanonicalHash16(acpLaunchFingerprint({ ...baseInput(), config: { ...baseConfig(), runtime: 'codebuddy' } })),
    ).not.toBe(acpCanonicalHash16(base))
    expect(base.envKeys).toEqual(['ALPHA', 'ZED_LIKE'])
    expect(JSON.stringify(base)).not.toContain('"1"')
  })

  it('不接管 Agent 凭证引用；executable override 只记录存在性', () => {
    const secret = 'sk-test-SECRET-value-never-persisted'
    const config: AcpStubAgentConfig = {
      name: 'Claude',
      command: 'claude-agent-acp',
      args: [],
      env: {},
      runtime: 'claude',
    }
    const withValues = acpLaunchFingerprint({
      profileId: 'claude',
      config,
      env: { ANTHROPIC_API_KEY: secret, CLAUDE_CODE_EXECUTABLE: '/opt/claude/bin/claude' },
    })
    expect(withValues.envRefs).toBeNull()
    expect(withValues.executableOverride).toEqual({ name: 'CLAUDE_CODE_EXECUTABLE', present: true })
    expect(JSON.stringify(withValues)).not.toContain(secret)
    expect(JSON.stringify(withValues)).not.toContain('/opt/claude/bin/claude')
    const withoutValues = acpLaunchFingerprint({ profileId: 'claude', config, env: {} })
    expect(acpCanonicalHash16(withValues)).not.toBe(acpCanonicalHash16(withoutValues))
  })

  it('Native 状态目录环境进入指纹，但不保留原始路径', () => {
    const first = acpLaunchFingerprint({
      ...baseInput(),
      env: { HOME, CODEX_HOME: '/home/tester/.codex-a', XDG_STATE_HOME: '/state-a' },
    })
    expect(first.nativeStateEnv).toEqual(
      expect.arrayContaining([
        { key: 'HOME', present: true, hash16: expect.stringMatching(/^[0-9a-f]{16}$/) },
        { key: 'CODEX_HOME', present: true, hash16: expect.stringMatching(/^[0-9a-f]{16}$/) },
        { key: 'XDG_STATE_HOME', present: true, hash16: expect.stringMatching(/^[0-9a-f]{16}$/) },
        { key: 'KIMI_CODE_HOME', present: false },
      ]),
    )
    expect(JSON.stringify(first)).not.toContain('/home/tester/.codex-a')
    const moved = acpLaunchFingerprint({
      ...baseInput(),
      env: { HOME, CODEX_HOME: '/home/tester/.codex-b', XDG_STATE_HOME: '/state-a' },
    })
    expect(acpCanonicalHash16(first)).not.toBe(acpCanonicalHash16(moved))
  })

  it('通用自定义 profile 仍生成完整、稳定的 Native 指纹', () => {
    const fp = acpLaunchFingerprint({
      profileId: 'plain',
      config: { name: 'Plain', command: 'plain-acp', args: ['--x'], env: {} },
      env: {},
    })
    expect(fp).toMatchObject({
      profileId: 'plain',
      descriptorId: null,
      adapterVersion: null,
      wrappedCliVersion: null,
      envRefs: null,
      executableOverride: null,
    })
    expect(acpCanonicalHash16(fp)).not.toBe(acpCanonicalHash16({ command: 'plain-acp', args: ['--x'], envKeys: [] }))
  })

  it('legacy Antigravity-named generic profiles keep a generic launch identity', () => {
    const config: AcpStubAgentConfig = { name: 'Custom', command: 'custom-acp', args: [], env: {} }
    const legacyId = acpLaunchFingerprint({ profileId: 'antigravity-acp', config, env: {} })
    expect(legacyId).toMatchObject({ descriptorId: null, executableOverride: null })
    expect(acpLaunchFingerprintsCompatible({ ...legacyId, adapterVersion: '1.6.2' }, legacyId)).toBe(true)
    expect(acpLaunchFingerprint({ profileId: 'antigravity', config, env: {} })).toMatchObject({
      descriptorId: null,
      executableOverride: null,
    })
  })
})

describe('effective launch environment identity', () => {
  it.each(['HOME', 'CODEX_HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_DATA_HOME'])(
    'tracks inherited %s in both fingerprints',
    (key) => {
      const config = baseConfig()
      const first = { [key]: '/first' },
        second = { [key]: '/second' }
      const fingerprint = (env: Record<string, string>) => acpLaunchFingerprint({ ...baseInput(), config, env })
      expect(fingerprint(first)).not.toEqual(fingerprint(second))
      expect(profileLaunchIdentityHash('codex', config, first)).not.toBe(
        profileLaunchIdentityHash('codex', config, second),
      )
    },
  )

  it('uses explicit state and executable overrides consistently, without forwarding parent secrets', async () => {
    const config: AcpStubAgentConfig = {
      name: 'Claude',
      command: 'claude-agent-acp',
      args: [],
      runtime: 'claude',
      env: { HOME: '/fixed', CLAUDE_CODE_EXECUTABLE: '/fixed/claude' },
    }
    const input = { profileId: 'claude', config }
    const first = { HOME: '/old', TOKEN: 'secret' },
      second = { HOME: '/new' }
    expect(acpLaunchFingerprint({ ...input, env: first })).toEqual(acpLaunchFingerprint({ ...input, env: second }))
    expect(profileLaunchIdentityHash('claude', config, first)).toBe(profileLaunchIdentityHash('claude', config, second))
    expect(acpLaunchFingerprint({ ...input, env: {} }).executableOverride?.present).toBe(true)
    expect(await acpLaunchEnvironment({ config })).toEqual(config.env)
  })
})

describe('Windows native state directories', () => {
  const profile = { name: 'Devin', command: 'devin.exe', args: ['acp'], env: {} }
  const windows = (env: Record<string, string>, explicit: Record<string, string> = {}) =>
    acpLaunchFingerprint({ platform: 'win32', profileId: 'local', config: { ...profile, env: explicit }, env })

  it.each(['USERPROFILE', 'APPDATA', 'LOCALAPPDATA'])('compares the effective %s without retaining its path', (key) => {
    const first = windows({ [key]: 'C:\\User A\\Native' })
    const same = windows({ [key.toLowerCase()]: 'c:/User A/Native' })
    const moved = windows({ [key]: 'D:/User B/Native' })
    expect(acpSessionLaunchCanContinue(first, same)).toBe(true)
    expect(acpSessionLaunchCanContinue(first, moved)).toBe(false)
    expect(acpLaunchFingerprintsCompatible(first, moved)).toBe(false)
    expect(JSON.stringify(first)).not.toContain('User A')

    const override = { [key.toLowerCase()]: 'D:/pinned' }
    expect(windows({ [key]: 'C:/ambient' }, override)).toEqual(windows({ [key]: 'C:/different' }, override))
    expect(acpSessionLaunchCanContinue(windows({}, override), windows({}, { [key]: 'D:/different' }))).toBe(false)
  })

  it('uses the last case-insensitive profile override just like the Windows subprocess provider', () => {
    const pinned = windows({}, { AppData: 'D:/one', APPDATA: 'D:/two' })
    expect(pinned).toEqual(windows({ APPDATA: 'C:/ambient' }, { appdata: 'D:/two' }))
    expect(acpSessionLaunchCanContinue(pinned, windows({}, { APPDATA: 'D:/two', AppData: 'D:/one' }))).toBe(false)
  })

  it('does not attach the ambient Devin AppData roots to unrelated Agents or the host user home to WSL', () => {
    const current = (command: string, value: string) =>
      acpLaunchFingerprint({
        ...baseInput(),
        platform: 'win32',
        config: { name: 'Other', command, args: [], env: {} },
        env: { APPDATA: value, LOCALAPPDATA: value, USERPROFILE: command === 'wsl.exe' ? value : 'C:/user' },
      })
    for (const command of ['other.exe', 'wsl.exe'])
      expect(current(command, 'C:/original')).toEqual(current(command, 'C:/other'))
    const posix = (dir: string) =>
      acpLaunchFingerprint({
        profileId: 'devin',
        platform: 'linux',
        config: profile,
        env: { APPDATA: dir, USERPROFILE: dir },
      })
    expect(posix('/one')).toEqual(posix('/two'))
  })

  it.each([
    ['wsl.exe', true],
    ['C:\\Windows\\System32\\OpenSSH\\ssh.exe', true],
    ['docker.exe', true],
    ['opencode', false],
  ] as const)('keeps the previous execution identity for %s with localExecution=%s', (command, localExecution) => {
    const config = { ...profile, command, args: ['server-a'], env: { https_proxy: 'server-a', Mx_Profile: 'work' } }
    const input = { profileId: 'local', config, localExecution }
    const saved = acpLaunchFingerprint({ ...input, platform: 'linux', env: {} })
    const current = acpLaunchFingerprint({
      ...input,
      platform: 'win32',
      env: { USERPROFILE: 'D:/changed', APPDATA: 'D:/other' },
    })
    expect(current).toEqual(saved)
    expect(acpLaunchFingerprintsCompatible(saved, current)).toBe(true)
    expect(current.envKeys).toContain('https_proxy')
    expect(current.nativeStateEnv?.some(({ key }) => key === 'USERPROFILE')).toBe(false)
    const moved = acpLaunchFingerprint({
      ...input,
      platform: 'win32',
      env: {},
      config: { ...config, env: { ...config.env, Mx_Profile: 'another-account' } },
    })
    expect(acpSessionLaunchCanContinue(saved, moved)).toBe(false)
    if (localExecution) {
      expect(acpSessionLaunchCanContinue(saved, { ...current, args: ['server-b'] })).toBe(false)
    }
  })

  it('retains bounded continuation only for a format-only migration when an inherited root was unrecorded', () => {
    // The previous implementation treated key casing like POSIX and did not record Windows ambient roots.
    const legacy = acpLaunchFingerprint({
      profileId: 'local',
      platform: 'linux',
      config: {
        ...profile,
        env: { AppData: 'C:/my-data', CodeX_HoMe: 'C:/explicit' },
      },
      env: { CODEX_HOME: 'C:/ambient' },
    })
    const same = windows({ USERPROFILE: 'C:/user' }, { APPDATA: 'C:/my-data', CODEX_HOME: 'C:/explicit' })
    expect(requiresNativeWindowsRestore(legacy, same)).toBe(false)
    for (const changed of [
      { ...same, command: 'other.exe' },
      { ...same, args: ['acp', '--verbose'] },
      { ...same, executableOverride: { name: 'CUSTOM', present: true } },
      windows({}, { APPDATA: 'C:/my-data', CODEX_HOME: 'C:/explicit', DEBUG: 'on' }),
    ]) {
      expect(acpSessionLaunchCanContinue(legacy, changed)).toBe(true)
      expect(requiresNativeWindowsRestore(legacy, changed)).toBe(true)
    }
    expect(acpLaunchFingerprintsCompatible(legacy, same)).toBe(false)
    expect(acpSessionLaunchCanContinue(legacy, same)).toBe(true)
    expect(acpSessionLaunchCanContinue(legacy, windows({}, { APPDATA: 'C:/other', CODEX_HOME: 'C:/explicit' }))).toBe(
      false,
    )
    expect(acpSessionLaunchCanContinue(legacy, windows({}, { CODEX_HOME: 'C:/explicit' }))).toBe(false)
    const explicit = { USERPROFILE: 'C:/user', APPDATA: 'C:/roaming', LOCALAPPDATA: 'C:/local' }
    const known = acpLaunchFingerprint({
      profileId: 'local',
      platform: 'linux',
      config: { ...profile, env: explicit },
      env: {},
    })
    expect(acpSessionLaunchCanContinue(known, windows({}, explicit))).toBe(true)
    expect(requiresNativeWindowsRestore(known, windows({}, explicit))).toBe(false)
    expect(requiresNativeWindowsRestore(same, windows({}))).toBe(false)
  })
})

describe('registry reference upgrade continuity', () => {
  it('permits ordinary launcher maintenance only for the same installed session destination', () => {
    const input = baseInput()
    const before = acpLaunchFingerprint(input)
    const after = acpLaunchFingerprint({
      ...input,
      config: { ...input.config, command: '/opt/wrapper', args: ['--verbose'], env: { LOG_LEVEL: 'debug' } },
    })
    expect(acpSessionLaunchCanContinue(before, after)).toBe(true)
    expect(acpLaunchFingerprintsCompatible(before, after)).toBe(false)
    for (const config of [
      { ...input.config, [ACP_PROFILE_INSTANCE]: 'new-install' },
      { ...input.config, runtime: 'claude' as const },
      { ...input.config, env: { CODEX_HOME: '/other' } },
      { ...input.config, env: { OPENAI_BASE_URL: 'https://other.example' } },
      { ...input.config, env: { ANTHROPIC_API_KEY: 'different-key' } },
      { ...input.config, args: ['--account', 'work'] },
      { ...input.config, command: 'ssh', args: ['other', 'agent'] },
    ])
      expect(acpSessionLaunchCanContinue(before, acpLaunchFingerprint({ ...input, config }))).toBe(false)
    expect(acpSessionLaunchCanContinue({ ...before, nativeStateEnv: null }, after)).toBe(false)
  })

  it('ignores retired reference versions, retaining execution identity fields', () => {
    const current = acpLaunchFingerprint(baseInput())
    const old = { ...current, adapterVersion: '1.6.2', wrappedCliVersion: '0.36.1' }
    expect(acpCanonicalHash16(old)).not.toBe(acpCanonicalHash16(current))
    expect(acpLaunchFingerprintsCompatible(old, current)).toBe(true)
    for (const changed of [
      { command: 'other' },
      { args: ['--other'] },
      { profileId: 'renamed' },
      { descriptorId: 'claude' },
      { explicitEnv: [] },
      { nativeStateEnv: [] },
      { envRefs: [{ key: 'KEY', present: true }] },
      { executableOverride: { name: 'OVERRIDE', present: true } },
    ])
      expect(acpLaunchFingerprintsCompatible(old, { ...current, ...changed }), JSON.stringify(changed)).toBe(false)
    const { nativeStateEnv: _, ...incomplete } = current
    expect(acpLaunchFingerprintsCompatible(incomplete, current)).toBe(false)
    expect(old.adapterVersion).toBe('1.6.2')
  })
})

// Captured from the pre-refactor implementation, with an explicit environment.
// Checks the whole persisted identity, not just the new runtime lookup.
describe('persisted identity across descriptor removal', () => {
  it.each(baseline)(
    'preserves the previous fingerprint for $input.profileId / $input.config.name',
    ({ input, expectedHash }) => {
      expect(
        acpCanonicalHash16(acpLaunchFingerprint({ ...(input as AcpLaunchFingerprintInput), platform: 'linux' })),
      ).toBe(expectedHash)
    },
  )
})
