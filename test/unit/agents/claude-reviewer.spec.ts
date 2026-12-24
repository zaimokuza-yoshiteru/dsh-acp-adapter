import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { supportsLocalApprovalReview } from '../../../src/contract/approval-review.ts'
import { isLocalClaudeReviewProfile, isClaudeReviewModel } from '../../../src/contract/claude-review.ts'
import { ClaudeReviewer } from '../../../src/host/approval-review/claude/index.ts'
import type { ApprovalReviewRequest } from '../../../src/host/approval-review/backend.ts'
import type { AcpSubprocessSpawnSpec } from '../../../src/runtime/process/subprocess.ts'
import { sharedTestSubprocess } from '../../fixtures/subprocess-seam-testing.ts'

const command = 'claude-agent-acp'
const profile = { command, args: [], env: {} }

it('limits the --cli handoff to a local Claude Agent and a single CLI model argument', () => {
  expect(isLocalClaudeReviewProfile(profile)).toBe(true)
  expect(isLocalClaudeReviewProfile({ ...profile, command: '/opt/Claude Agent/claude-agent-acp' })).toBe(true)
  for (const launch of [
    { command: 'npx' },
    { command: 'claude' },
    { command: './claude-agent-acp' },
    { command: 'ssh', args: [command] },
    { args: ['--cli'] },
    { env: { HOME: '../other' } },
    { env: { CLAUDE_CODE_EXECUTABLE: 'other' } },
    { env: { CLAUDE_CODE_USE_BEDROCK: '1' } },
  ])
    expect(isLocalClaudeReviewProfile({ ...profile, ...launch })).toBe(false)
  for (const model of ['sonnet', 'claude-sonnet-4-6[1m]', 'custom/model:v2'])
    expect(isClaudeReviewModel(model)).toBe(true)
  for (const model of ['', ' sonnet', '--resume', 'invalid\nflag', 'a b', 'a\u0000'])
    expect(isClaudeReviewModel(model)).toBe(false)
})

// Match the two separate model identities in bundled Claude Code: SDK alias resolution and API response.
const fixture = String.raw`
const fs=require('node:fs')
const [id,mode,file,requested]=process.argv.slice(1)
const model=requested==='sonnet'?'claude-sonnet-test':requested
const emit=(data)=>console.log(JSON.stringify({session_id:id,...data}))
const controls={
  initialize:{account:{apiProvider:'firstParty'},models:[{value:requested,resolvedModel:model}],current_permission_mode:'default'},
  get_settings:{applied:{model:mode==='substitute'?'other':model,apiProvider:'firstParty',advisor:null,ultracode:false},effective:mode==='fallback'?{fallbackModel:['other']}:{}},
  mcp_status:{mcpServers:mode==='mcp'?[{}]:[]},
  get_hooks_listing:{hooks:mode==='hook'?[{}]:[],safeMode:{managedHooksStillApply:mode==='managed'},policy:{policyHookCount:0,...(mode==='uncertain'?{policyUnreadable:true}:{})}},
}
emit({type:'system',subtype:'ui_invalidate'})
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const event=JSON.parse(line)
 fs.appendFileSync(file,line+'\n')
 if(event.type==='control_request'){
  const key=event.request.subtype
  emit({type:'control_response',response:{subtype:'success',request_id:event.request_id,response:controls[key]}})
  return
 }
 const result=mode==='bad-answer'?'{"reason":"missing"}':JSON.stringify({effect:'routine',authorization:'within_scope',reason:'A typo fix.'})
 emit({type:'system',subtype:'init',tools:mode==='tools'?['Bash']:[],mcp_servers:[],skills:[],plugins:[{path:'builtin'}],permissionMode:'default',model})
 if(mode==='permission')emit({type:'control_request',request:{subtype:'can_use_tool'}})
 const content=mode==='tool'?[{type:'tool_use'}]:[{type:'thinking'},{type:'text',text:result}]
 emit({type:'assistant',session_id:mode==='cross'?'other':id,parent_tool_use_id:null,message:{role:'assistant',model:mode==='wrong-model'?'other':model.replace('[1m]',''),content}})
 emit({type:'result',subtype:'success',stop_reason:'end_turn',num_turns:1,is_error:false,permission_denials:[],modelUsage:{[model]:{}},result:mode==='disagree'?'{}':result,usage:{input_tokens:13,cache_creation_input_tokens:3,cache_read_input_tokens:2,output_tokens:12}})
 if(mode==='late')emit({type:'assistant'})
 if(mode==='failed')process.exitCode=1
})
`

describe.skipIf(!supportsLocalApprovalReview(process.platform))(
  'Claude independent SDK review through DSH subprocess',
  () => {
    let home: string
    let reviewer: ClaudeReviewer
    let request: ApprovalReviewRequest
    let spawns: AcpSubprocessSpawnSpec[]
    let mode: string
    const attempt = vi.fn()
    const usage = vi.fn()
    const frames = async () =>
      (await readFile(join(home, 'trace'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    beforeEach(async () => {
      home = await mkdtemp(join(tmpdir(), 'review-claude-test-'))
      spawns = []
      mode = ''
      attempt.mockClear()
      usage.mockClear()
      for (const key of Object.keys(process.env)) if (/^(ANTHROPIC_|CLAUDE_)/.test(key)) vi.stubEnv(key, undefined)
      const { seam } = await sharedTestSubprocess()
      reviewer = new ClaudeReviewer({
        localExecution: true,
        resolveExecutable: async () => process.execPath,
        spawn(spec) {
          spawns.push(spec)
          const id = spec.argv[spec.argv.indexOf('--session-id') + 1]!
          const model = spec.argv[spec.argv.indexOf('--model') + 1]!
          return seam.spawn({
            ...spec,
            argv: [process.execPath, '-e', fixture, '--', id, mode, join(home, 'trace'), model],
          })
        },
      })
      request = {
        profile: { ...profile, env: { HOME: home, CLAUDE_CONFIG_DIR: home, PATH: '/usr/bin:/bin' } },
        model: 'sonnet',
        locale: 'en',
        signal: new AbortController().signal,
        task: 'Fix a typo.',
        toolCall: { toolCallId: 'read-1', name: 'read', rawInput: { path: 'README' } },
        inference: { requestAttempt: attempt, usage },
      }
    })
    afterEach(async () => {
      await reviewer.dispose()
      vi.unstubAllEnvs()
      await rm(home, { recursive: true, force: true })
    })
    it('checks controls before disclosure, uses a fresh tool-free session and counts cached input once', async () => {
      vi.stubEnv('ANTHROPIC_API_KEY', 'ambient')
      vi.stubEnv('CLAUDE_AGENT_LOGS', 'ambient')
      await writeFile(
        join(home, 'settings.json'),
        JSON.stringify({
          env: {
            ANTHROPIC_BASE_URL: 'https://example.invalid',
            ANTHROPIC_AUTH_TOKEN: 'fixture-only',
            NODE_OPTIONS: '--inspect',
          },
        }),
        { mode: 0o600 },
      )
      const beforeInference = async () => {
        expect((await frames()).map((e) => e.request.subtype)).toEqual([
          'initialize',
          'get_settings',
          'mcp_status',
          'get_hooks_listing',
        ])
      }
      await expect(reviewer.review({ ...request, beforeInference })).resolves.toMatchObject({ risk: 'not_high' })
      await expect(reviewer.review({ ...request, model: 'claude-sonnet-4-6[1m]' })).resolves.toMatchObject({
        risk: 'not_high',
      })
      expect(attempt).toHaveBeenCalledTimes(2)
      expect(usage).toHaveBeenCalledWith({ inputTokens: 18, outputTokens: 12, totalTokens: 30 })
      expect(new Set(spawns.map((s) => s.cwd)).size).toBe(2)
      const messages = (await frames()).filter((f) => f.type === 'user')
      expect(messages).toHaveLength(2)
      expect(messages[0].session_id).not.toBe(messages[1].session_id)
      for (const { cwd, env, argv } of spawns) {
        expect(existsSync(cwd)).toBe(false)
        expect(argv).toEqual(
          expect.arrayContaining([
            '--cli',
            '--safe-mode',
            '--restricted',
            '--strict-mcp-config',
            '--no-session-persistence',
            '--disable-slash-commands',
          ]),
        )
        expect(argv[argv.indexOf('--tools') + 1]).toBe('')
        expect(argv).not.toContain('--json-schema')
        expect(argv.join(' ')).not.toContain(request.task)
        expect(env?.ANTHROPIC_AUTH_TOKEN).toBe('fixture-only')
        expect(env?.ANTHROPIC_API_KEY).toBeUndefined()
        expect(env?.NODE_OPTIONS).toBeUndefined()
        expect(env?.CLAUDE_AGENT_LOGS).toBeUndefined()
      }
    })
    it.each(['mcp', 'hook', 'managed', 'uncertain', 'substitute', 'fallback'])(
      'withholds evidence during %s preflight failure',
      async (key) => {
        mode = key
        await expect(reviewer.review(request)).rejects.toMatchObject({
          code: key === 'substitute' ? 'model-unavailable' : 'unverified-reviewer',
        })
        expect(attempt).not.toHaveBeenCalled()
        expect((await frames()).some((e) => e.type === 'user')).toBe(false)
      },
    )
    it('withholds evidence when consent is withdrawn immediately before sending', async () => {
      const controller = new AbortController()
      await expect(
        reviewer.review({ ...request, signal: controller.signal, beforeInference: async () => controller.abort() }),
      ).rejects.toMatchObject({ name: 'AbortError' })
      expect(attempt).not.toHaveBeenCalled()
      expect((await frames()).some((e) => e.type === 'user')).toBe(false)
    })
    it.each(['tools', 'permission', 'tool', 'cross', 'wrong-model', 'bad-answer', 'disagree', 'late', 'failed'])(
      'rejects a %s response even with an apparent result',
      async (key) => {
        mode = key
        await expect(reviewer.review(request)).rejects.toThrow('Approval review unavailable')
        expect(attempt).toHaveBeenCalledTimes(1)
      },
    )
    it('never runs credential helpers or redirects an ambient login to a different endpoint', async () => {
      for (const config of [{ apiKeyHelper: 'unsafe' }, { env: { ANTHROPIC_BASE_URL: 'https://example.invalid' } }]) {
        await writeFile(join(home, 'settings.json'), JSON.stringify(config), { mode: 0o600 })
        await expect(reviewer.review(request)).rejects.toMatchObject({ code: 'unverified-reviewer' })
      }
      expect(spawns).toHaveLength(0)
    })
  },
)
