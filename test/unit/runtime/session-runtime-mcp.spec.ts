import type * as acp from '@agentclientprotocol/sdk'
import * as atomic from '@deepseek-ai/dsh-atomic-write'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { prepareOpenCodeProjectPermissions } from '../../../src/runtime/process/opencode-project-permissions.ts'
import type { AcpMcpLease } from '../../../src/runtime/session/mcp-lease.ts'
import { AcpSessionRuntime } from '../../../src/runtime/session/session-runtime.ts'
import { sharedTestSubprocess } from '../../fixtures/subprocess-seam-testing.ts'

vi.mock('@deepseek-ai/dsh-atomic-write', { spy: true })

it.each(['http', 'stdio'] as const)(
  'supplies negotiated %s MCP servers to new and cold-loaded sessions',
  async (transport) => {
    const root = await mkdtemp(join(tmpdir(), 'acp-session-mcp-'))
    const log = join(root, 'requests.jsonl')
    const capabilities = { loadSession: true, mcpCapabilities: { http: transport === 'http' } }
    const script = `
    const fs = require('node:fs');
    const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const request = JSON.parse(line);
      if (request.method === 'initialize') send({ jsonrpc: '2.0', id: request.id, result: {
        protocolVersion: 1, agentCapabilities: ${JSON.stringify(capabilities)}
      }});
      else if (request.method === 'session/new' || request.method === 'session/load') {
        fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(request) + '\\n');
        send({ jsonrpc: '2.0', id: request.id, result: { sessionId: 'saved-session' } });
      }
    });
  `
    const argv = [process.execPath, '-e', script]
    let generation = 0
    const leaseCloses = [vi.fn(async () => {}), vi.fn(async () => {})]
    const servers = (index: number): acp.McpServer[] =>
      transport === 'http'
        ? [{ type: 'http', name: 'dsh', url: `http://127.0.0.1:1234/lease-${index}`, headers: [] }]
        : [
            {
              name: 'dsh',
              command: process.execPath,
              args: ['session-mcp.js'],
              env: [{ name: 'LEASE', value: String(index) }],
            },
          ]
    const createMcpLease = vi.fn(
      async (advertised: acp.AgentCapabilities | undefined): Promise<AcpMcpLease | undefined> => {
        expect(advertised).toEqual(capabilities)
        const index = generation++
        return {
          servers: servers(index),
          signal: new AbortController().signal,
          beginPrompt() {},
          endPrompt() {},
          close: leaseCloses[index]!,
        }
      },
    )
    const runtime = new AcpSessionRuntime({
      profileId: 'devin',
      config: { command: process.execPath, args: argv.slice(1), env: {} },
      subprocess: (await sharedTestSubprocess()).seam,
      cwd: root,
      prepareLaunch: async () => ({ argv, env: {}, spawnPlan: { argv, env: {} } }),
      mcpKey: () => 'unchanged-visible-directory',
      createMcpLease,
    })
    try {
      // A provider withdrawn during startup must not leave the conversation
      // permanently connected without the tools it was supposed to receive.
      createMcpLease.mockResolvedValueOnce(undefined)
      await expect(runtime.start()).rejects.toMatchObject({ code: 'ACP_PROMPT_NOT_DISPATCHED' })
      await expect(stat(log)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(runtime.acpSessionId).toBeUndefined()
      await runtime.start()
      await runtime.close()
      expect(leaseCloses[0]).toHaveBeenCalledOnce()
      await expect(runtime.restore({ agentSessionId: 'saved-session' })).resolves.toBe('loaded')
      const requests = (await readFile(log, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      expect(requests.map((request) => request.method)).toEqual(['session/new', 'session/load'])
      expect(requests.map((request) => request.params.mcpServers)).toEqual([servers(0), servers(1)])
      expect(createMcpLease).toHaveBeenCalledTimes(3)
      expect(leaseCloses[1]).not.toHaveBeenCalled()
    } finally {
      await runtime.close()
      await rm(root, { recursive: true, force: true })
    }
    expect(leaseCloses[1]).toHaveBeenCalledOnce()
  },
)

it('continues session/new with the native MCP server and releases an unpublished optional OpenCode lease on close', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'opencode-lease-failure-'))
  const settings = await prepareOpenCodeProjectPermissions({
    env: { OPENCODE_CONFIG_CONTENT: '{}' },
    directory: cwd,
    executableIdentity: 'a'.repeat(64),
  })
  expect(settings).toBeDefined()
  try {
    const plugin = JSON.parse(settings!.env.OPENCODE_CONFIG_CONTENT!).plugins[0]
    // Force the private write to fail after the plugin entry already exists.
    const realAtomic = await vi.importActual<typeof atomic>('@deepseek-ai/dsh-atomic-write')
    vi.mocked(atomic.writeFileAtomic).mockImplementationOnce((_file, bytes, options) =>
      realAtomic.writeFileAtomic(join(plugin.package, 'index.js', 'lease.json'), bytes, options),
    )
    const server: acp.McpServer = {
      type: 'http',
      name: 'dshteam_0123456789abcdef',
      url: 'http://127.0.0.1:3210/' + 'f'.repeat(64),
      headers: [],
    }
    const warn = vi.fn()
    const log = join(cwd, 'session-new.json')
    const script = `
      const fs = require('node:fs');
      require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
        const req=JSON.parse(line);
        const reply=result=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,result})+'\\n');
        if(req.method==='initialize') reply({protocolVersion:1,agentCapabilities:{mcpCapabilities:{http:true}},agentInfo:{name:'OpenCode',version:'nightly'}});
        if(req.method==='session/new'){
          const plugin=JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).plugins.at(-1);
          fs.writeFileSync(${JSON.stringify(log)},JSON.stringify({
            servers:req.params.mcpServers,
            lateLoaderCanStillReadEntry:fs.existsSync(require('node:path').join(plugin.package,'index.js')),
            published:fs.existsSync(plugin.options.file)
          }));
          reply({sessionId:'ordinary-session'});
        }
      });
    `
    const argv = [process.execPath, '-e', script]
    const runtime = new AcpSessionRuntime({
      profileId: 'opencode',
      cwd,
      config: { command: argv[0]!, args: argv.slice(1), env: {} },
      subprocess: (await sharedTestSubprocess()).seam,
      prepareLaunch: async () => ({
        argv,
        env: settings!.env,
        spawnPlan: { argv, env: settings!.env },
        openCodeProjectPermissions: settings!,
        close: settings!.close,
      }),
      createMcpLease: async () => ({
        servers: [server],
        signal: new AbortController().signal,
        openCodeProjectToolNames: () => ['todo_write'],
        beginPrompt() {},
        endPrompt() {},
        close: async () => {},
      }),
      onProcessWarn: warn,
    })
    try {
      await runtime.start()
      expect(JSON.parse(await readFile(log, 'utf8'))).toEqual({
        servers: [server],
        lateLoaderCanStillReadEntry: true,
        published: false,
      })
      expect(warn).toHaveBeenCalledWith(
        'OpenCode project tool permissions unavailable. Continuing with native permissions.',
      )
    } finally {
      await runtime.close()
    }
    await expect(stat(plugin.package)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await settings?.close()
    await rm(cwd, { recursive: true, force: true })
  }
})
