import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isCodeBuddyReviewModel, isLocalCodeBuddyReviewProfile } from '../../../src/contract/codebuddy-review.ts'
import { CodeBuddyReviewer } from '../../../src/host/approval-review/codebuddy/index.ts'
import { reviewJsonLines } from '../../../src/host/approval-review/review-json-lines.ts'
import type { AcpSubprocessSpawnSpec, SubprocessSeam } from '../../../src/runtime/process/subprocess.ts'

const model = 'deepseek-v4.1-flash'
const key = 'fixture-api-key'
const profile = { command: 'codebuddy', args: ['--acp'], env: { CODEBUDDY_API_KEY: key } }
const unsafePaths = ['', '.', 'bin:/usr/bin', '/usr/bin::/bin', ':/bin', '/bin:', '/bin:./tools', '/bin\0']
const decision = JSON.stringify({ effect: 'routine', authorization: 'within_scope', reason: 'Read the file.' })
const roots: string[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true })
})

it('requires direct CodeBuddy, one explicit personal API key and a native model ID', () => {
  expect(isLocalCodeBuddyReviewProfile(profile)).toBe(true)
  expect(
    isLocalCodeBuddyReviewProfile({
      ...profile,
      command: '/test path/codebuddy-code',
      env: { ...profile.env, CODEBUDDY_INTERNET_ENVIRONMENT: 'internal' },
    }),
  ).toBe(true)
  for (const config of [
    { command: 'npx' },
    { command: './codebuddy' },
    { args: ['--acp', '--resume'] },
    { env: {} },
    { env: { ...profile.env, CODEBUDDY_INTERNET_ENVIRONMENT: 'selfhosted' } },
    { env: { ...profile.env, CODEBUDDY_BASE_URL: 'https://example.test' } },
    { env: { ...profile.env, NODE_OPTIONS: '--require=fixture' } },
    ...unsafePaths.map((PATH) => ({ env: { ...profile.env, PATH } })),
  ])
    expect(isLocalCodeBuddyReviewProfile({ ...profile, ...config })).toBe(false)
  expect([model, 'fast-model', 'custom-local:my-model', '--help', 'x\nm'].map(isCodeBuddyReviewModel)).toEqual([
    true,
    true,
    false,
    false,
    false,
  ])
})

it('bounds complete and unterminated CLI output, handles split UTF-8 and strips malformed frames from diagnostics', async () => {
  const parse = async (chunks: Buffer[]) => {
    const frames = []
    for await (const frame of reviewJsonLines(Readable.from(chunks), new AbortController().signal)) frames.push(frame)
    return frames
  }
  const msg = Buffer.from('{"value":"你好"}\n')
  await expect(parse([msg.subarray(0, 11), msg.subarray(11)])).resolves.toEqual([{ value: '你好' }])
  for (const data of [
    Buffer.from('{"secret":"private"'),
    Buffer.from('[]\n'),
    Buffer.from('{}'),
    Buffer.from([123, 255, 125, 10]),
    Buffer.alloc(512 * 1024 + 1),
  ]) {
    await expect(parse([data])).rejects.toMatchObject({
      code: 'unverified-reviewer',
      message: 'Approval review unavailable',
    })
  }
})

type Scenario =
  | 'normal'
  | 'unverified'
  | 'old'
  | 'account'
  | 'enterprise'
  | 'missing'
  | 'duplicate'
  | 'revoked'
  | 'mcp'
  | 'model'
  | 'tool'
  | 'otherSession'
  | 'trailing'
  | 'denied'
  | 'invalid'
  | 'exit'
  | 'cleanup'
  | 'waiting'

function fixture(mode: Scenario = 'normal', path?: string, version = '2.191.3') {
  const root = mkdtempSync(join(tmpdir(), 'dsh-test-cbc-'))
  roots.push(root)
  mkdirSync(join(root, 'bin'))
  const binary = join(root, 'bin', 'codebuddy')
  writeFileSync(binary, '')
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: '@tencent-ai/codebuddy-code', version: mode === 'old' ? '2.161.2' : version }),
  )
  const specs: AcpSubprocessSpawnSpec[] = []
  const messages: string[] = []
  const controller = new AbortController()
  const inference = { requestAttempt: vi.fn(), usage: vi.fn() }
  const beforeInference = vi.fn(async () => {
    if (mode === 'revoked') controller.abort()
  })
  const started = Promise.withResolvers<void>()
  const resolveExecutable = vi.fn(async () => binary)
  const seam: SubprocessSeam = {
    ...(mode !== 'unverified' && { localExecution: true as const }),
    resolveExecutable,
    spawn(spec) {
      specs.push(spec)
      const { argv, cwd } = spec
      const session_id = argv[argv.indexOf('--session-id') + 1]
      const stdin = new PassThrough(),
        stdout = new PassThrough()
      const emit = (frame: object) => stdout.write(JSON.stringify(frame) + '\n')
      stdin.on('data', (b) => {
        const msg = JSON.parse(String(b))
        if (msg.type === 'control_request') {
          started.resolve()
          if (mode === 'waiting') return
          emit({
            type: 'control_response',
            response: {
              request_id: msg.request_id,
              subtype: 'success',
              response: {
                currentModelId: model,
                models:
                  mode === 'missing' ? [] : mode === 'duplicate' ? [{ id: model }, { id: model }] : [{ id: model }],
                account: {
                  type: 'personal',
                  token: mode === 'account' ? 'other' : key,
                  ...(mode === 'enterprise' && { enterpriseId: 'fixture' }),
                },
              },
            },
          })
          return
        }
        messages.push(msg.message.content)
        const result = mode === 'invalid' ? '{"risk":"low"}' : decision
        // This inventory is static even with an empty tool whitelist on the real CLI.
        emit({
          type: 'system',
          subtype: 'init',
          session_id,
          cwd,
          model,
          tools: ['Read'],
          mcp_servers: mode === 'mcp' ? [{}] : [],
          permissionMode: 'dontAsk',
          output_style: 'default',
        })
        if (mode === 'normal')
          emit({
            type: 'assistant',
            session_id,
            parent_tool_use_id: null,
            message: { role: 'assistant', model, content: [{ type: 'thinking', thinking: 'not an answer' }] },
          })
        emit({
          type: 'assistant',
          session_id: mode === 'otherSession' ? 'other' : session_id,
          parent_tool_use_id: null,
          message: {
            model: mode === 'model' ? 'other' : model,
            role: 'assistant',
            content: [{ type: mode === 'tool' ? 'tool_use' : 'text', text: result }],
          },
        })
        emit({
          type: 'result',
          session_id,
          result,
          subtype: 'success',
          is_error: false,
          permission_denials: mode === 'denied' ? [{}] : [],
          modelUsage: { [model]: {} },
          _meta: { 'codebuddy.ai/finishReason': 'stop' },
          usage: { input_tokens: 27, output_tokens: 13 },
        })
        if (mode === 'trailing') emit({ type: 'control_request', session_id })
        stdout.end()
      })
      return {
        stdin,
        stdout,
        stderr: undefined,
        done: Promise.resolve({ exitCode: mode === 'exit' ? 1 : 0, signal: null }),
        terminate() {},
        waitForExit: async () => mode !== 'cleanup',
      }
    },
  }
  const reviewer = new CodeBuddyReviewer(seam, vi.fn())
  const run = () =>
    reviewer.review({
      profile: path === undefined ? profile : { ...profile, env: { ...profile.env, PATH: path } },
      model,
      task: 'Read @sample.txt',
      toolCall: { toolCallId: 'test', name: 'Read', rawInput: { path: 'sample.txt' } },
      locale: 'en',
      signal: controller.signal,
      inference,
      beforeInference,
    })
  return { specs, messages, inference, beforeInference, run, started: started.promise, reviewer, resolveExecutable }
}

describe.skipIf(process.platform === 'win32')('independent CodeBuddy reviewer', () => {
  beforeEach(() => {
    // pnpm exec injects ./node_modules/.bin. Model a desktop Host with an absolute search path.
    vi.stubEnv('PATH', '/usr/bin:/bin')
  })

  it('rejects an unsafe or absent inherited PATH before resolving the executable', async () => {
    const { run, resolveExecutable, specs } = fixture()
    for (const path of [undefined, ...unsafePaths.filter((value) => !value.includes('\0'))]) {
      vi.stubEnv('PATH', path)
      await expect(run()).rejects.toMatchObject({ code: 'unverified-reviewer' })
    }
    expect(resolveExecutable).not.toHaveBeenCalled()
    expect(specs).toHaveLength(0)
  })

  it.each([true, false])('pins the verified PATH for lookup and spawn (explicit override: %s)', async (override) => {
    const path = '/opt/Code Buddy/bin:/usr/bin'
    vi.stubEnv('PATH', override ? '.' : path)
    const { run, resolveExecutable, specs } = fixture('normal', override ? path : undefined)
    const pending = run()
    vi.stubEnv('PATH', './changed')
    await expect(pending).resolves.toMatchObject({ risk: 'not_high' })
    expect(resolveExecutable).toHaveBeenCalledWith('codebuddy', { PATH: path }, expect.any(AbortSignal))
    expect(specs[0]?.env?.PATH).toBe(path)
  })

  it('does not infer support for an unverified patch release', async () => {
    const { run, specs } = fixture('normal', undefined, '2.191.5')
    await expect(run()).rejects.toMatchObject({ code: 'unverified-reviewer' })
    expect(specs).toHaveLength(0)
  })

  it.each(['2.191.3', '2.191.6'])(
    'uses a private session after verifying CodeBuddy %s and its catalog',
    async (version) => {
      const { run, inference, beforeInference, specs, messages } = fixture('normal', undefined, version)
      await expect(Promise.all([run(), run()])).resolves.toMatchObject([{ risk: 'not_high' }, { risk: 'not_high' }])
      expect(beforeInference).toHaveBeenCalledTimes(2)
      expect(inference.requestAttempt).toHaveBeenCalledTimes(2)
      expect(inference.usage).toHaveBeenCalledWith({ inputTokens: 27, outputTokens: 13, totalTokens: 40 })
      expect(messages[0]).toContain('\\u0040sample.txt')
      expect(new Set(specs.map((s) => s.cwd)).size).toBe(2)
      expect(new Set(specs.map((s) => s.argv[s.argv.indexOf('--session-id') + 1])).size).toBe(2)
      for (const { argv, env, cwd } of specs) {
        expect(argv).toEqual(expect.arrayContaining(['--strict-mcp-config', '--no-session-persistence']))
        expect(argv[argv.indexOf('--tools') + 1]).toBe('')
        expect(argv[argv.indexOf('--setting-sources') + 1]).toBe('project')
        expect(argv.join(' ')).not.toMatch(/sample\.txt|fixture-api-key/)
        expect(env?.CODEBUDDY_API_KEY).toBe(key)
        expect(existsSync(cwd)).toBe(false)
      }
    },
  )
  it.each(['unverified', 'old', 'account', 'enterprise', 'missing', 'duplicate', 'revoked'] as const)(
    'sends no task for %s',
    async (mode) => {
      const { run, messages, inference, specs } = fixture(mode)
      if (mode === 'account' || mode === 'enterprise')
        await expect(run()).rejects.toMatchObject({
          code: 'unverified-review-account',
          message: 'Approval review unavailable',
        })
      else await expect(run()).rejects.toBeDefined()
      expect(inference.requestAttempt).not.toHaveBeenCalled()
      expect(messages).toHaveLength(0)
      if (mode === 'old' || mode === 'unverified') expect(specs).toHaveLength(0)
    },
  )
  it.each(['mcp', 'model', 'tool', 'otherSession', 'trailing', 'denied', 'invalid', 'exit', 'cleanup'] as const)(
    'withholds the decision for %s',
    async (mode) => {
      const { run, inference } = fixture(mode)
      await expect(run()).rejects.toMatchObject({
        code: mode === 'invalid' ? 'invalid-response' : 'unverified-reviewer',
      })
      expect(inference.requestAttempt).toHaveBeenCalledOnce()
    },
  )
  it('aborts a pending handshake and waits for the private workspace to close', async () => {
    const { run, started, reviewer, specs, messages } = fixture('waiting')
    const result = expect(run()).rejects.toMatchObject({ name: 'AbortError' })
    await started
    await reviewer.dispose()
    await result
    expect(messages).toHaveLength(0)
    expect(existsSync(specs[0]!.cwd)).toBe(false)
  })
})
