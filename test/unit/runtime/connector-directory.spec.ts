import type { RequestPermissionRequest } from '@agentclientprotocol/sdk'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { expect, it } from 'vitest'
import { bridgeToolIdentity } from '../../../src/host/tools/bridge-tool-identity.ts'
import { ToolDirectoryOwner } from '../../../src/host/tools/tool-directory-owner.ts'

function tool(name: string) {
  return defineTool({
    name,
    description: 'Read one fixture item',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async () => 'fixture',
  })
}

it.each(['codex', 'claude'])(
  'scopes %s approval to the exact connector and its advertised generation',
  async (peer) => {
    // DSH qualifies imported tools before advertising them on its own ACP bridge.
    const names = ['mcp__alpha__read', 'mcp__beta__read', 'read']
    const active = new Map(names.map((name) => [name, tool(name)]))
    const definitions = new Map(active)
    const directory = new ToolDirectoryOwner({
      agent: { id: 'session' } as Agent,
      tools: { get: (name) => active.get(name) },
      definitions,
      lifetime: new AbortController().signal,
      isConnectionAvailable: () => true,
    })
    directory.beginPrompt(new AbortController().signal)
    const { inspectPermission, definitionOf } = bridgeToolIdentity(peer, 'dsh', definitions, directory)
    const requests = names.map((name): RequestPermissionRequest => ({
      sessionId: 'session',
      toolCall: {
        toolCallId: name,
        ...(peer === 'codex'
          ? { _meta: { is_mcp_tool_call: true }, rawInput: { server: 'dsh', tool: name, arguments: {} } }
          : { _meta: { claudeCode: { toolName: `mcp__dsh__${name}` } } }),
      },
      options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }],
    }))
    const valid = (request: RequestPermissionRequest) =>
      directory.validatePermission(request, () => definitionOf(request.toolCall))
    for (const request of requests)
      expect(await inspectPermission(request)).toMatchObject({
        reason: 'approval-required',
        verifiedToolName: request.toolCall.toolCallId,
      })
    expect(requests.map(valid)).toEqual([true, true, true])

    // Reconnect with byte-identical tool names and schemas. A late answer is
    // already invalid before tools/change, and cannot revive on a later swap.
    active.set('mcp__alpha__read', tool('mcp__alpha__read'))
    expect(requests.map(valid)).toEqual([false, true, true])
    directory.revokeStaleTools()
    expect(requests.map((request) => directory.permissionSignal(request)?.aborted)).toEqual([true, false, false])
    active.set('mcp__alpha__read', definitions.get('mcp__alpha__read')!)
    expect(requests.map(valid)).toEqual([false, true, true])
    expect(await inspectPermission(requests[0]!)).toMatchObject({ reason: 'invalid-tool-name' })
    expect(directory.needsRefresh()).toBe(true)
  },
)
