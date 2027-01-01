import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tool-registry-native'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, symbols, type Component } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { AttachmentId, type ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import WebRuntime from '@deepseek-ai/dsh-web'
import * as webApi from '@deepseek-ai/dsh-web-deepseek-api'
import * as toolWeb from '@deepseek-ai/dsh-tool-web'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { createDshToolBridge } from '../../../src/host/tools/bridge.ts'

// fetch is intercepted below; no external request is allowed through.
const apiBase = 'https://api.deepseek.com/v1/tools'
const unavailableImage = 'https://source.invalid/missing.png'
const cleanup: Array<() => unknown | Promise<unknown>> = []

afterEach(async () => {
  try {
    for (const close of cleanup.splice(0).reverse()) await close()
  } finally {
    vi.unstubAllGlobals()
  }
})

/** Keep native MCP traffic local; every provider request is answered without a network call. */
function captureApi() {
  const nativeFetch = globalThis.fetch
  const requests: Array<{ endpoint: string; headers: Headers; body: Record<string, unknown> }> = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.protocol === 'http:' && url.hostname === '127.0.0.1') return nativeFetch(input, init)
      if (url.origin !== new URL(apiBase).origin || typeof init?.body !== 'string') {
        throw new Error(`Unexpected non-local request: ${url.origin}${url.pathname}`)
      }
      const request = JSON.parse(init.body)
      requests.push({ endpoint: url.href, headers: new Headers(init.headers), body: request })
      if (request.image?.url === unavailableImage)
        return Response.json(
          { error: { message: "unable to fetch image from 'image.url'", type: 'invalid_request_error' } },
          { status: 400 },
        )
      const body = url.pathname.endsWith('/search')
        ? {
            results: [
              {
                url: 'https://source.invalid/article',
                title: 'Native source',
                snippet: 'Source excerpt',
                date: null,
                ...(request.type === 'text_to_image' || request.type === 'image_to_image'
                  ? { image: { url: 'https://source.invalid/original.png', image_alt: 'Image result' } }
                  : {}),
              },
            ],
          }
        : { content: '# Native fetched page' }
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
    }),
  )
  return requests
}

/** Use the Loader's actual volatile-only save path, rather than changing a test-owned selector. */
async function livePlugin(ctx: Context, plugin: Component, id: string, config: Record<string, unknown>) {
  ctx.loader.builtins[id] = plugin
  const options = { id, name: `cordis:${id}`, config }
  const entry = ctx.loader.resolve(await ctx.loader.create(options))
  const fiber = entry.fiber!
  await fiber
  return {
    fiber,
    entry,
    async update(patch: Record<string, unknown>) {
      await entry.update({ config: { ...entry.options.config, ...patch } })
      await entry.fiber!
    },
  }
}

async function harness(
  webConfig: { searchProvider?: string; fetchProvider?: string } = {
    searchProvider: 'deepseek-search-api',
    fetchProvider: 'deepseek-fetch-api',
  },
) {
  const requests = captureApi()
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await ctx.use(Loader)
  await ctx.use(SessionStore)
  await ctx.use(MemorySessionDataService)
  await ctx.use(SessionProjectionRegistry)
  await ctx.use(AgentRegistry)
  await ctx.use(SystemPrompt, {})
  await ctx.use(ToolRuntime)
  ctx.tools.setRoot(new NativeToolRegistry())
  const selection = await livePlugin(ctx, WebRuntime, 'web', webConfig)
  let apiKey: string | undefined = 'test-host-api-key'
  const resolveCredential = vi.fn(async (_reference: string) => {
    await Promise.resolve()
    return apiKey === undefined ? undefined : { value: apiKey }
  })
  // These two external credential seams contain only dummy values. The native
  // provider, not this fixture, chooses which seam the initiating Session may use.
  ctx.provide('credentials', {
    resolve: resolveCredential,
    describe: async () => ({ configured: apiKey !== undefined }),
  } as never)
  const resolveAccountToken = vi.fn(async (_endpoint: string) => ({
    headers: { 'x-dsh-auth-token': 'test-native-account-token' },
    revoked: new AbortController().signal,
    reject: async () => {},
  }))
  const requireWeb = createRequire(import.meta.resolve('@deepseek-ai/dsh-web-deepseek-api'))
  const { default: auth } = await import(pathToFileURL(requireWeb.resolve('@deepseek-ai/dsh-deepseek-auth')).href)
  await ctx.use(auth)
  ctx.effect(() => ctx.deepseekAuth.registerSource({ kind: 'account', resolve: resolveAccountToken }))
  const provider = await livePlugin(ctx, webApi, 'web-deepseek-api', {})
  await ctx.use(toolWeb, {})

  async function connect(id: string, question: string, route = 'acp-test') {
    const session = await createLiveSession(ctx, { id: SessionId(id) })
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('request/context', { provider: route, model: 'test-model' })
    const appendQuestion = (text: string) => {
      session.append(
        'user/message',
        createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }),
        { surfaceOp: 'append' },
      )
    }
    appendQuestion(question)
    // No loop or model is mounted. The real registry supplies initiator scope;
    // only the unused driver-facing methods are fixture handles.
    const agent = {
      id: session.id,
      session,
      ctx,
      options: { provider: route, model: 'test-model' },
      model: { current: () => ({ provider: route, model: 'test-model' }) },
      status: 'idle',
      inbox: { nextStep: [], nextTurn: [] },
      steer: vi.fn(),
      inject: vi.fn(),
    } as unknown as Agent
    cleanup.push(ctx.agents.enter(agent))
    await ctx.agents.announce(agent, 'startup')
    const signal = new AbortController().signal
    const modelSelection = { provider: route, model: 'test-model' }
    const toolStep = ToolStep.capture(ctx.tools, agent)
    const admission = {
      agent,
      toolStep,
      signal,
      turn: 1,
      step: 1,
      isActive: () => true,
    }
    const assembly = await ctx.systemPrompt.assemble({ scope: agent, agent, modelSelection, signal, toolStep })
    const lease = await createDshToolBridge(
      ctx,
      id,
      { mcpCapabilities: { http: true } },
      undefined,
      assembly.tools,
      (caller) => (caller === agent ? admission : undefined),
    )
    if (lease === undefined)
      return {
        session,
        appendQuestion,
        listedTools: [] as string[],
        nativeSearch: undefined,
        search: async (_query: string | Record<string, unknown>): Promise<never> => {
          throw new Error('No admitted web search')
        },
        fetch: async (_url: string): Promise<never> => {
          throw new Error('No admitted web fetch')
        },
      }
    cleanup.push(() => lease.close())
    const server = lease.servers[0]
    if (server === undefined || !('url' in server)) throw new Error('Expected a local HTTP MCP server')
    const client = new Client({ name: `web-provider-${id}`, version: '1' })
    cleanup.push(() => client.close())
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url)))
    lease.beginPrompt(new AbortController().signal)
    return {
      session,
      appendQuestion,
      listedTools: (await client.listTools()).tools.map((tool) => tool.name).sort(),
      nativeSearch: async (args: Record<string, unknown>) => {
        const { results } = await ctx.agents.withInitiator(agent, () =>
          ctx.tools.execute({
            calls: [
              {
                type: 'tool-call',
                id: ToolCallId('direct-search'),
                name: 'web_search',
                arguments: JSON.stringify(args),
              },
            ],
            agent,
            signal,
          }),
        )
        return results[0]!.result
      },
      search: (query: string | Record<string, unknown>) =>
        client.callTool({ name: 'web_search', arguments: typeof query === 'string' ? { queries: [query] } : query }),
      fetch: (url: string) => client.callTool({ name: 'web_fetch', arguments: { url } }),
    }
  }

  return {
    ctx,
    requests,
    selection,
    provider,
    resolveCredential,
    resolveAccountToken,
    connect,
    setApiKey(value: string | undefined) {
      apiKey = value
    },
  }
}

describe('published web providers through the ACP native-tool bridge', () => {
  it('uses the native default Search API for ACP and DeepSeek routes alike', async () => {
    const h = await harness({})
    const serverSideSearch = vi.fn(async ({ query }: { query: string }) => ({
      content: query,
      sources: [],
      truncated: false,
    }))
    h.ctx.web.registerSearchProvider({ id: 'deepseek-official', available: () => true, search: serverSideSearch })
    const routes = ['acp-codebuddy', 'acp-opencode', 'acp-deepseek-official', 'deepseek-official', 'deepseek-account']
    for (const route of routes) {
      const caller = await h.connect(`selection-${route}`, 'Test question', route)
      const result = await caller.search(route)
      expect(result.isError, route).not.toBe(true)
    }
    expect(h.requests.map(({ endpoint, body }) => [endpoint, body.query])).toEqual(
      routes.map((route) => [`${apiBase}/search`, route]),
    )
    expect(serverSideSearch).not.toHaveBeenCalled()
  })

  it('passes native image search through MCP and bounds an attachment lookup to the calling session', async () => {
    const h = await harness({})
    const image: ImageAttachmentRef = {
      attachmentId: AttachmentId('sha256:' + 'a'.repeat(64)),
      mediaType: 'image/png',
      bytes: 3,
      width: 1,
      height: 1,
    }
    const readImage = vi.fn(async () => ({ ref: image, data: Uint8Array.of(1, 2, 3) }))
    h.ctx.provide('attachments', { readImage } as never)
    const caller = await h.connect('image-search', 'Find a diagram', 'acp-devin')
    const other = await h.connect('different-session', 'Unrelated request', 'acp-codex')
    caller.session.append(
      'user/message',
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'image', attachment: image }] }),
      { surfaceOp: 'append' },
    )
    const byText = await caller.search({ queries: ['agent diagram'], type: 'image' })
    expect(byText.isError, JSON.stringify(byText.content)).not.toBe(true)
    expect(byText.content).toContainEqual(
      expect.objectContaining({ type: 'text', text: expect.stringContaining('https://source.invalid/original.png') }),
    )
    const args = { image: { source: image.attachmentId } }
    expect((await other.search(args)).isError).toBe(true)
    expect(readImage).not.toHaveBeenCalled()
    expect(h.requests).toHaveLength(1)
    await h.provider.update({ sendOriginalQuestion: false })
    const byImage = await caller.search(args)
    expect(byImage.isError, JSON.stringify(byImage.content)).not.toBe(true)
    expect(readImage).toHaveBeenCalledOnce()
    expect(h.requests.map(({ body }) => body)).toMatchObject([
      { type: 'text_to_image', query: 'agent diagram' },
      { type: 'image_to_image', image: { base64: 'AQID' } },
    ])
    expect(h.requests[1]?.body).not.toHaveProperty('ori_question')
  })

  it('preserves the native image search failure and recovery advice in the MCP response', async () => {
    const h = await harness({})
    const caller = await h.connect('image-url', 'Look up a diagram')
    const args = { image: { source: unavailableImage } }
    const native = await caller.nativeSearch!(args)
    const mcp = await caller.search(args)
    expect(native.isError).toBe(true)
    expect(mcp.isError).toBe(true)
    expect(mcp.content).toEqual(native.content)
    expect(JSON.stringify(mcp.content)).toContain('image.source')
    expect(JSON.stringify(mcp.content)).not.toContain('test-host-api-key')
    expect(h.requests).toHaveLength(2)
    expect(h.requests[0]?.body).toMatchObject({ type: 'image_to_image', image: { url: unavailableImage } })
    expect(h.requests[1]?.body).toEqual(h.requests[0]?.body)
  })

  it('uses the current native Session human prompt and preserves native web tools and output', async () => {
    const h = await harness()
    const caller = await h.connect('current-question', 'Earlier question')
    caller.appendQuestion('  What changed\n\tin DeepSeek?  ')
    caller.session.append(
      'user/message',
      createUserMessage({ source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'Injected context' }] }),
      { surfaceOp: 'append' },
    )
    expect(caller.listedTools).toEqual(['web_fetch', 'web_search'])
    const result = await caller.search('release changes')
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true)
    expect(result.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'text', text: expect.stringContaining('Source excerpt') }),
      ]),
    )
    expect(h.requests[0]).toMatchObject({
      endpoint: `${apiBase}/search`,
      body: {
        query: 'release changes',
        count: webApi.DEEPSEEK_DEFAULT_COUNT,
        need_content: false,
        ori_question: 'What changed in DeepSeek?',
      },
    })
    caller.appendQuestion('A follow-up in the same Session')
    expect((await caller.search('follow-up')).isError).not.toBe(true)
    expect(h.requests[1]?.body.ori_question).toBe('A follow-up in the same Session')
    expect(h.ctx.agents.currentInitiator()).toBeUndefined()
  })

  it('isolates concurrent ACP Session initiators and omits a question outside an initiator', async () => {
    const h = await harness()
    const first = await h.connect('first-session', 'Question from first Session')
    const second = await h.connect('second-session', 'Question from second Session')
    const results = await Promise.all([first.search('first-query'), second.search('second-query')])
    expect(results.every((result) => result.isError !== true)).toBe(true)
    expect(new Map(h.requests.map(({ body }) => [body.query, body.ori_question]))).toEqual(
      new Map([
        ['first-query', 'Question from first Session'],
        ['second-query', 'Question from second Session'],
      ]),
    )
    await h.ctx.web.search({ query: 'no-session-query' })
    expect(h.requests.at(-1)?.body).not.toHaveProperty('ori_question')
    expect(h.ctx.agents.currentInitiator()).toBeUndefined()
  })

  it('honors the native question-sharing opt-out on the next ACP search without remounting', async () => {
    const h = await harness()
    const caller = await h.connect('question-opt-out', 'Private human question')
    expect((await caller.search('before')).isError).not.toBe(true)
    expect(h.requests[0]?.body.ori_question).toBe('Private human question')
    await h.provider.update({ sendOriginalQuestion: false })
    expect(Object.is(h.provider.entry.fiber, h.provider.fiber)).toBe(true)
    expect((await caller.search('after')).isError).not.toBe(true)
    expect(h.requests[1]?.body).not.toHaveProperty('ori_question')
  })

  it.each(['acp-test', 'deepseek-account'])(
    'keeps Search and Fetch credential routing owned by the initiating %s Session',
    async (route) => {
      const h = await harness()
      const caller = await h.connect(`credential-${route}`, 'Credential routing question', route)
      expect((await caller.search('credential-query')).isError).not.toBe(true)
      h.setApiKey('test-rotated-host-key')
      const fetched = await caller.fetch('https://requested.invalid/article')
      expect(fetched.isError).not.toBe(true)
      expect(fetched.content).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'text', text: expect.stringContaining('# Native fetched page') }),
        ]),
      )
      expect(h.requests.map(({ endpoint }) => endpoint)).toEqual([`${apiBase}/search`, `${apiBase}/fetch`])
      expect(h.requests[1]?.body).toEqual({ url: 'https://requested.invalid/article' })
      // No native model route is mounted in this bridge fixture. The host uses the
      // API key first even when the stored request names deepseek-account.
      expect(h.resolveAccountToken).not.toHaveBeenCalled()
      expect(h.resolveCredential.mock.calls.map(([reference]) => reference)).toEqual([
        'DEEPSEEK_API_KEY',
        'DEEPSEEK_API_KEY',
      ])
      expect(h.requests.map(({ headers }) => headers.get('authorization'))).toEqual([
        'Bearer test-host-api-key',
        'Bearer test-rotated-host-key',
      ])
      expect(h.requests.every(({ headers }) => !headers.has('x-dsh-auth-token'))).toBe(true)
    },
  )

  it('keeps explicit API-key billing fail-closed when an ACP Session has no API credential', async () => {
    const h = await harness()
    h.setApiKey(undefined)
    await h.provider.update({ searchBilling: 'api-key', fetchBilling: 'api-key' })
    const caller = await h.connect('missing-api-credential', 'Missing credential question')
    expect(caller.listedTools).toEqual([])
    expect(h.resolveCredential).not.toHaveBeenCalled()
    expect(h.resolveAccountToken).not.toHaveBeenCalled()
    expect(h.requests).toEqual([])
  })

  it('honors native auto billing account fallback for an ACP Session without an API key', async () => {
    const h = await harness()
    h.setApiKey(undefined)
    const caller = await h.connect('native-auto-fallback', 'Native account fallback')
    expect(caller.listedTools).toEqual(['web_fetch', 'web_search'])
    expect((await caller.search('account-fallback')).isError).not.toBe(true)
    expect((await caller.fetch('https://requested.invalid/article')).isError).not.toBe(true)
    expect(h.requests).toHaveLength(2)
    for (const { headers } of h.requests) {
      expect(headers.get('x-dsh-auth-token')).toBe('test-native-account-token')
      expect(headers.has('authorization')).toBe(false)
    }
    expect(h.resolveAccountToken).toHaveBeenCalled()
  })

  it('uses per-capability custom API endpoints without falling back to the signed-in account', async () => {
    const h = await harness()
    await h.provider.update({
      searchBaseURL: apiBase,
      fetchBaseURL: apiBase,
      searchApiKeyEnv: 'CUSTOM_WEB_KEY',
      fetchApiKeyEnv: 'CUSTOM_WEB_KEY',
    })
    const caller = await h.connect('own-endpoints', 'Own endpoint question')
    expect((await caller.search('custom-key')).isError).not.toBe(true)
    expect(h.resolveCredential).toHaveBeenCalledWith('CUSTOM_WEB_KEY')
    expect(h.resolveAccountToken).not.toHaveBeenCalled()
    h.setApiKey(undefined)
    const unconfigured = await h.connect('own-endpoints-missing-key', 'No key')
    expect(unconfigured.listedTools).toEqual([])
    expect(h.resolveAccountToken).not.toHaveBeenCalled()
    expect(h.requests).toHaveLength(1)
  })

  it('keeps base-provider selection until a native save, then switches both capabilities without remounting', async () => {
    const h = await harness({ searchProvider: 'deepseek-official', fetchProvider: 'http' })
    // Only the old backends are scripted; provider selection, the live save,
    // native tools, the ACP bridge, and the new API producer are production code.
    const oldSearch = vi.fn(async () => ({ content: 'Old search backend', sources: [], truncated: false }))
    const oldFetch = vi.fn(async ({ url }: { url: string }) => ({
      url,
      statusCode: 200,
      body: { kind: 'text' as const, content: 'Old fetch backend' },
      truncated: false,
    }))
    h.ctx.web.registerSearchProvider({ id: 'deepseek-official', available: () => true, search: oldSearch })
    h.ctx.web.registerFetchProvider({ id: 'http', available: () => true, fetch: oldFetch })
    const caller = await h.connect('provider-selection', 'Selection question')
    const search = () => caller.search('selected-query')
    const fetchPage = () => caller.fetch('https://requested.invalid/article')
    for (const result of await Promise.all([search(), fetchPage()])) expect(result.isError).not.toBe(true)
    expect(oldSearch).toHaveBeenCalledOnce()
    expect(oldFetch).toHaveBeenCalledOnce()
    expect(h.requests).toEqual([])
    expect(h.resolveCredential).not.toHaveBeenCalled()

    const webOwner = h.selection.fiber.id
    // Service reads return caller-traced proxies; compare their published origin.
    const webService = Reflect.get(h.ctx.web, symbols.original)
    expect(webService !== undefined).toBe(true)
    // Cordis 4.1 keeps raw update input separately. Volatile-only saves retain
    // the effective references consumed by the existing Web service instance.
    const liveConfig = h.selection.fiber.effectiveConfig
    await h.selection.update({ searchProvider: 'deepseek-search-api', fetchProvider: 'deepseek-fetch-api' })
    expect(Object.is(h.selection.entry.fiber, h.selection.fiber)).toBe(true)
    expect(h.selection.entry.fiber?.id).toBe(webOwner)
    expect(Object.is(Reflect.get(h.ctx.web, symbols.original), webService)).toBe(true)
    expect(Object.is(h.selection.entry.fiber?.effectiveConfig, liveConfig)).toBe(true)
    expect(h.selection.entry.fiber?.rawConfig).toEqual({
      searchProvider: 'deepseek-search-api',
      fetchProvider: 'deepseek-fetch-api',
    })
    for (const result of await Promise.all([search(), fetchPage()])) expect(result.isError).not.toBe(true)
    expect(h.requests.map(({ endpoint }) => endpoint).sort()).toEqual([`${apiBase}/fetch`, `${apiBase}/search`])
    expect(oldSearch).toHaveBeenCalledOnce()
    expect(oldFetch).toHaveBeenCalledOnce()

    await h.selection.update({ searchProvider: 'deepseek-official', fetchProvider: 'http' })
    for (const result of await Promise.all([search(), fetchPage()])) expect(result.isError).not.toBe(true)
    expect(oldSearch).toHaveBeenCalledTimes(2)
    expect(oldFetch).toHaveBeenCalledTimes(2)
    expect(h.requests).toHaveLength(2)
    expect(h.selection.entry.fiber?.id).toBe(webOwner)
    expect(Object.is(Reflect.get(h.ctx.web, symbols.original), webService)).toBe(true)
    expect(Object.is(h.selection.entry.fiber?.effectiveConfig, liveConfig)).toBe(true)
    expect(h.selection.entry.fiber?.rawConfig).toEqual({ searchProvider: 'deepseek-official', fetchProvider: 'http' })
    expect(caller.listedTools).toEqual(['web_fetch', 'web_search'])
  })
})
