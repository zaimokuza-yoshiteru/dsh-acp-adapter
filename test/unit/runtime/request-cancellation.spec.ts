import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { AcpSessionRuntime } from '../../../src/runtime/session/session-runtime.ts'
import { sharedTestSubprocess } from '../../fixtures/subprocess-seam-testing.ts'

// Two live questions in one turn. Numeric and string IDs with the same text
// are distinct JSON-RPC requests. The peer echoes what actually crossed stdio.
it.each(['permission', 'form'] as const)(
  'cancels just the requested %s, even if its handler answers late',
  async (kind) => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-acp-cancel-request-'))
    const script = String.raw`
    const send = msg => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...msg})+'\n')
    const sessionId = 'one'
    const text = text => send({method:'session/update',params:{sessionId,update:{
      sessionUpdate:'agent_message_chunk',content:{type:'text',text}
    }}})
    const replies = []
    let turn
    require('node:readline').createInterface({input: process.stdin}).on('line', line=>{
      const {id, method, result} = JSON.parse(line)
      if (method==='initialize') send({id,result:{protocolVersion:1,agentCapabilities:{}}})
      if (method==='session/new') send({id,result:{sessionId}})
      if (method==='session/prompt') {
        turn=id
        send({id:17,method:'session/request_permission',params:{sessionId,toolCall:{toolCallId:'op'},
          options:[{kind:'allow_once',name:'Yes',optionId:'yes'}]}})
        send({id:'17',method:'elicitation/create',params:{sessionId,mode:'form',message:'Color?',
          requestedSchema:{type:'object',properties:{color:{type:'string'}}}}})
        const timer=setInterval(()=>{
          if (!require('node:fs').existsSync('ready')) return
          clearInterval(timer)
          send({method:'$/cancel_request',params:{requestId:${kind === 'permission' ? '17' : '"17"'}}})
          text('answer')
        },5)
      }
      if (!method && (id===17 || id==='17')) {
        replies.push({id,result})
        if(replies.length===2) {
          text(JSON.stringify(replies))
          send({id:turn,result:{stopReason:'end_turn'}})
        }
      }
    })
  `
    const argv = [process.execPath, '-e', script]
    const release = Promise.withResolvers<void>()
    const signals = new Map<string, AbortSignal | undefined>()
    const wait = (name: string, signal?: AbortSignal) => {
      signals.set(name, signal)
      if (signals.size === 2) writeFileSync(join(cwd, 'ready'), '')
      return release.promise
    }
    const runtime = new AcpSessionRuntime({
      profileId: 'questions',
      cwd,
      config: { command: argv[0]!, args: argv.slice(1), env: {} },
      subprocess: (await sharedTestSubprocess()).seam,
      prepareLaunch: async () => ({ argv, env: {}, spawnPlan: { argv, env: {} } }),
      onPermissionRequest: async (_, signal) => {
        await wait('permission', signal)
        return { outcome: { outcome: 'selected', optionId: 'yes' } }
      },
      onElicitationRequest: async (_, signal) => {
        await wait('form', signal)
        return { action: 'accept', content: { color: 'blue' } }
      },
    })
    try {
      let answers: unknown
      let cancelled: string[] = []
      await runtime.prompt([{ type: 'text', text: 'Ask both' }], ({ update }) => {
        if (update.sessionUpdate !== 'agent_message_chunk' || update.content.type !== 'text') return
        if (update.content.text === 'answer') {
          cancelled = [...signals].filter(([, s]) => s?.aborted).map(([name]) => name)
          release.resolve()
        } else answers = JSON.parse(update.content.text)
      })
      expect(answers).toEqual(
        expect.arrayContaining([
          {
            id: 17,
            result: {
              outcome: kind === 'permission' ? { outcome: 'cancelled' } : { outcome: 'selected', optionId: 'yes' },
            },
          },
          {
            id: '17',
            result: kind === 'form' ? { action: 'cancel' } : { action: 'accept', content: { color: 'blue' } },
          },
        ]),
      )
      expect(cancelled).toEqual([kind])
    } finally {
      release.resolve()
      await runtime.close()
      rmSync(cwd, { recursive: true, force: true })
    }
  },
)
