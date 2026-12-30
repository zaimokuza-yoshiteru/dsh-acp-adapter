import { appendFileSync } from 'node:fs'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { CallToolResultSchema } from '@modelcontextprotocol/core'
import type { MockSession, PromptMessage, MockPeer } from './types.ts'

export const CREATOR_PLAN = 'E2E_CREATOR_PLAN '
export const CREATOR_TOOL = 'e2e_creator_fixture'
export const CREATOR_BUNDLE = '@local/acp-creator-fixture'
export interface CreatorPlan {
  label: string
  fixtureAvailable: boolean
  /** Plugin creation uses Agent Mode. The history-only fixtures use direct MCP tools. */
  program?: boolean
  requiredTools?: string[]
  calls: { name: string; arguments?: Record<string, unknown> }[]
}
export interface CreatorRecord {
  label: string
  sessionId: string
  kind: 'directory' | 'call' | 'complete' | 'failure'
  names?: string[]
  model?: string | null
  name?: string
  text?: string
}

/** Only the external Agent is scripted: discovery, skill loading and bundle changes execute on the real Host. */
export async function creatorTurn(session: MockSession, msg: PromptMessage, peer: MockPeer): Promise<boolean> {
  const line = msg.params.prompt
    .filter((block) => block.type === 'text')
    .flatMap((block) => block.text.split('\n'))
    .find((line) => line.startsWith(CREATOR_PLAN))
  if (line === undefined) return false
  const plan = JSON.parse(line.slice(CREATOR_PLAN.length)) as CreatorPlan
  const output = process.env.MOCK_CREATOR_RESULTS
  if (output === undefined) throw new Error('MOCK_CREATOR_RESULTS is required')
  const record = (entry: Omit<CreatorRecord, 'label' | 'sessionId'>) =>
    appendFileSync(output, `${JSON.stringify({ label: plan.label, sessionId: session.id, ...entry })}\n`)
  const client = new Client({ name: 'creator-flow-fixture', version: '1' })
  const controller = new AbortController()
  session.turn = {
    cancelled: false,
    cancel() {
      this.cancelled = true
      controller.abort()
    },
  }
  try {
    const server = session.mcpServers?.[0]
    if (server === undefined) throw new Error('Creator session has no DSH tools bridge')
    await client.connect(
      server.type === 'http'
        ? new StreamableHTTPClientTransport(new URL(server.url))
        : new StdioClientTransport({
            command: server.command,
            args: server.args,
            env: Object.fromEntries(server.env.map(({ name, value }) => [name, value])),
            stderr: 'pipe',
          }),
    )
    const invoke = async (key: string, call: CreatorPlan['calls'][number], tool?: string) => {
      const toolCallId = `creator-${plan.label}-${key}`
      peer.sendUpdate(session.id, {
        sessionUpdate: 'tool_call',
        toolCallId,
        title: call.name,
        name: `mcp__${server.name}__${call.name}`,
        kind: 'other',
        status: 'in_progress',
        rawInput: call.arguments ?? {},
      })
      const result = CallToolResultSchema.parse(
        await client.callTool({ name: call.name, arguments: call.arguments ?? {} }, { signal: controller.signal }),
      )
      const text = result.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n')
      peer.sendUpdate(session.id, {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: result.isError ? 'failed' : 'completed',
        rawOutput: result,
      })
      // Preserve denied history reads as receipts, even when the turn fails.
      if (tool !== undefined) record({ kind: 'call', name: tool, text })
      if (result.isError) throw new Error(`${call.name}: ${text}`)
      return text
    }
    let names = (await client.listTools()).tools.map(({ name }) => name)
    if (plan.program) {
      if (!names.includes('run_code') || names.includes('plugin_manager') || names.includes(CREATOR_TOOL))
        throw new Error('Agent Mode must expose plugin tools through run_code')
      const catalog: unknown = JSON.parse(
        await invoke('catalog', {
          name: 'run_code',
          arguments: {
            description: 'List available plugin tools',
            code: 'inspect(JSON.stringify(Object.keys(tools)))',
          },
        }),
      )
      if (!Array.isArray(catalog) || catalog.some((item) => typeof item !== 'string'))
        throw new Error('Invalid program tool directory')
      names = catalog
    }
    record({
      kind: 'directory',
      names,
      model: session.configOptions?.find((option) => option.id === 'model')?.currentValue ?? null,
    })
    for (const name of plan.requiredTools ?? ['skill', 'cordis_inspect', 'plugin_manager']) {
      if (!names.includes(name)) throw new Error(`Required capability missing: ${name}`)
    }
    if (names.includes(CREATOR_TOOL) !== plan.fixtureAvailable)
      throw new Error(`Fixture catalog did not match enabled state: ${plan.fixtureAvailable}`)
    for (const [index, call] of plan.calls.entries()) {
      const text = await invoke(
        String(index),
        plan.program
          ? {
              name: 'run_code',
              arguments: {
                description: `Check plugin tool ${call.name}`,
                code: `inspect(await tools[${JSON.stringify(call.name)}](${JSON.stringify(call.arguments ?? {})}))`,
              },
            }
          : call,
        call.name,
      )
      if (call.name === 'plugin_manager' && JSON.parse(text).application !== 'applied')
        throw new Error(`Plugin change did not apply live: ${text}`)
      if (call.name === CREATOR_TOOL && !text.includes('E2E_CREATOR_CAPABILITY_OK'))
        throw new Error('Installed fixture did not execute')
    }
    record({ kind: 'complete' })
    peer.sendUpdate(session.id, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: `E2E_CREATOR_DONE ${plan.label}` },
    })
  } catch (error) {
    record({ kind: 'failure', text: String(error) })
    peer.sendUpdate(session.id, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: `E2E_CREATOR_FAILED ${plan.label}` },
    })
  } finally {
    session.turn = null
    await client.close()
    peer.respond(msg.id, { stopReason: controller.signal.aborted ? 'cancelled' : 'end_turn' })
  }
  return true
}
