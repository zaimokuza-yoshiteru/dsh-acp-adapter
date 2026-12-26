import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import type { MockSession } from './types.ts'
import { waitForFileGate } from './file-gate.ts'

const members = ['amber', 'blue'] as const
const reviews = new WeakMap<MockSession, Map<string, string>>()

/** The gates control only completion time. Results reach the lead via native
 * subagent notices or steering, never by reading the test evidence. */
export async function reviewProgress(
  directory: string,
  session: MockSession,
  prompt: string,
  call: (tool: string, args?: Record<string, unknown>) => Promise<unknown>,
  say: (text: string) => void,
) {
  const record = (event: string, detail?: string) =>
    appendFileSync(join(directory, 'trace.jsonl'), JSON.stringify({ time: Date.now(), event, detail }) + '\n')
  const turn = session.turn!
  const member = /E2E_TEAM_PROGRESS_REVIEW (amber|blue)/.exec(prompt)?.[1]
  if (member) {
    const text = String(await call('read', { file_path: join(session.cwd, member + '.txt') }))
    const result = /SAMPLE-[0-9]+/.exec(text)?.[0]
    if (!result) throw new Error('No review sample in the read tool result')
    record('read', member + '=' + result)
    const controller = new AbortController()
    const cancel = turn.cancel.bind(turn)
    turn.cancel = () => {
      controller.abort()
      cancel()
    }
    if (!(await waitForFileGate(join(directory, member + '-release'), controller.signal, 'Review gate timed out')))
      return
    record('finish', member + '=' + result)
    say('E2E_TEAM_PROGRESS_RESULT ' + member + '=' + result)
    return
  }
  const first = !reviews.has(session)
  const results = reviews.get(session) ?? new Map<string, string>()
  reviews.set(session, results)
  const receive = (text: string, transport: 'prompt' | 'steering') => {
    for (const row of text.matchAll(/E2E_TEAM_PROGRESS_RESULT (amber|blue)=(SAMPLE-[0-9]+)/g)) {
      record('received', row[1] + '=' + row[2])
      results.set(row[1]!, row[2]!)
    }
    if (text.includes('E2E_TEAM_PROGRESS_QUERY')) {
      const pending = members.filter((name) => !results.has(name)).join(', ') || 'none'
      record('question', transport)
      record('pending', pending)
      say('Reviewers still pending: ' + pending + '.')
    }
  }
  turn.steer = (blocks) =>
    receive(blocks.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n'), 'steering')
  receive(prompt, 'prompt')
  if (first && prompt.includes('E2E_TEAM_PROGRESS_START')) {
    for (const name of members) {
      record('dispatch', name)
      await call('subagent', {
        name,
        description: 'Review ' + name + '.txt',
        prompt: 'E2E_TEAM_PROGRESS_REVIEW ' + name,
      })
    }
    await call('list_agents')
    record('waiting')
    const wait = String(await call('wait_agent', { timeout_ms: 30_000 }))
    record('wait-returned', wait.includes('"timedOut":false') ? 'input' : 'other')
    if (process.env.MOCK_HOLD_LEAD === '1') {
      // Keep the request open at the MCP result boundary to observe atomic
      // steering separately from the ordinary wait-return / next-prompt race.
      const controller = new AbortController()
      const cancel = turn.cancel.bind(turn)
      turn.cancel = () => {
        controller.abort()
        cancel()
      }
      await waitForFileGate(join(directory, 'lead-release'), controller.signal, 'Lead gate timed out', 15_000)
    }
  }
  if (turn.cancelled) return
  if (results.size === members.length) {
    const summary = members.map((name) => name + '=' + results.get(name)).join(', ')
    record('summary', summary)
    say('Completed reviews: ' + summary + '.')
  } else {
    say('Received ' + results.size + ' of 2 reviews.')
  }
}
