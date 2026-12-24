import { describe, expect, it, vi } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import {
  AcpPromptContentError,
  reboundAgentInstructions,
  skillRouteForTools,
  toAcpPrompt,
  validImageLimits,
  undeliveredHistoryText,
} from '../../../src/domain/session/prompt-content.ts'

const limits = {
  maxImageBytes: 1024,
  maxImagesPerMessage: 4,
  maxMessageImageBytes: 4096,
  maxImagePixels: 1024,
  maxImageDimension: 1024,
  mediaTypes: ['image/png'],
} as const

const text = (value: string) =>
  createUserMessage({ content: [{ type: 'text', text: value }], source: { kind: 'user' } })
/** Test fixture for DSH plugin context source augmentation, not included in the adapter's compile-time deps. */
function asContextUserMessage(message: unknown): UserMessage {
  return message as UserMessage
}

const skillCatalog = (value: string): UserMessage => {
  const message = createUserMessage({ content: [{ type: 'text', text: value }], source: { kind: 'user' } })
  return asContextUserMessage({
    ...message,
    source: { kind: 'skill-catalog', form: 'catalog', entries: [{ name: 'review', description: 'Review code' }] },
  })
}

const instructions = (value: string, source: Record<string, unknown> = {}): UserMessage =>
  asContextUserMessage({
    ...text(value),
    source: { kind: 'agent-instructions', form: 'instructions', changes: [], ...source },
  })

describe('blank rebind instruction context', () => {
  it('retains the effective instruction sequence, including scopes before a later baseline, and deduplicates current input', () => {
    const baseline = instructions('baseline A', { baseline: true })
    const nested = instructions('nested B', { changes: [{ action: 'set', scope: 'nested', path: 'nested/AGENTS.md' }] })
    const replacement = instructions('baseline A2 replaces the earlier baseline', { baseline: true })
    const changed = instructions('changed A', { changes: [{ action: 'replace', scope: '.', path: 'AGENTS.md' }] })
    const removed = instructions('removed B', {
      changes: [{ action: 'remove', scope: 'nested', path: 'nested/AGENTS.md' }],
    })
    const current = instructions('current C')
    const history = [baseline, text('old user secret'), nested, replacement, changed, removed, current]

    expect(reboundAgentInstructions([text('Continue'), current], history)).toEqual([
      baseline,
      nested,
      replacement,
      changed,
      removed,
    ])
  })

  it('uses only the supplied projected text instructions and rejects other source forms, roles and block types', () => {
    const original = instructions('unprojected original')
    const projected = { ...original, content: [{ type: 'text' as const, text: 'effective projected guidance' }] }
    const mixed = instructions('not a text-only instruction')
    const history = [
      text('source.kind=agent-instructions is ordinary user text'),
      instructions('wrong form', { form: 'notice' }),
      instructions('wrong source', { kind: 'runtime-context' }),
      { role: 'user', content: [{ type: 'text', text: 'request-only input has no durable source' }] },
      { ...instructions('missing stable id'), id: '' },
      { ...instructions('wrong role'), role: 'assistant' },
      { ...mixed, content: [...mixed.content, { type: 'reasoning', text: 'private' }] },
      projected,
      projected,
    ] as Parameters<typeof reboundAgentInstructions>[1]

    expect(reboundAgentInstructions([], history)).toEqual([projected])
    expect(reboundAgentInstructions([], [projected])).not.toContain(original)
    expect(reboundAgentInstructions([], [])).toEqual([])
  })

  it('adds historical instructions only through the explicit rebind option without making empty current input dispatchable', async () => {
    const baseline = instructions('retained baseline')
    const current = instructions('current delta')
    const task = text('Continue')
    const history = [text('old private user'), baseline, task, current]
    const options = { imageEnabled: false, signal: new AbortController().signal }
    const rebound = await toAcpPrompt([task, current], { ...options, reboundAgentInstructions: history })
    const reboundText = rebound.filter((block) => block.type === 'text').map((block) => block.text)
    expect(reboundText.filter((value) => value.trim() !== '')).toEqual([
      'retained baseline',
      'Continue',
      'current delta',
    ])
    const ordinary = await toAcpPrompt([task, current], options)
    expect(ordinary).toEqual([
      { type: 'text', text: 'Continue' },
      { type: 'text', text: 'current delta' },
    ])
    await expect(
      toAcpPrompt([createUserMessage({ content: [], source: { kind: 'user' } })], {
        ...options,
        reboundAgentInstructions: history,
      }),
    ).rejects.toThrow('no supported content')
    await expect(
      toAcpPrompt([skillCatalog('old skills')], {
        ...options,
        skillRoute: 'disabled',
        reboundAgentInstructions: history,
      }),
    ).rejects.toThrow('no supported content')
  })
})

describe('prompt content conversion', () => {
  it('forwards the native child closing answer without turning its reasoning into prompt text', async () => {
    const message = createUserMessage({
      source: {
        kind: 'subagent-settled',
        form: 'notice',
        senderSessionId: 'child' as never,
        summary: 'Child finished',
      },
      content: [
        { type: 'text', text: 'Child finished' },
        { type: 'reasoning', text: 'private thoughts' },
        { type: 'text', text: '2' },
      ],
    })
    expect(await toAcpPrompt([message], { imageEnabled: false, signal: new AbortController().signal })).toEqual([
      { type: 'text', text: 'Child finished' },
      { type: 'text', text: '2' },
    ])
    await expect(
      toAcpPrompt([{ ...message, source: { kind: 'user' } }], {
        imageEnabled: false,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('reasoning')
  })
  it('carries complete host instructions and logged plugin input without advertising executable tools', async () => {
    const context = createUserMessage({
      content: [{ type: 'text', text: 'Current project guidance' }],
      source: { kind: 'test-plugin', plugin: 'guidance' },
    })
    const result = await toAcpPrompt([context, text('Continue')], {
      system: 'Apply the repository conventions.\nKeep the full instruction text.',
      imageEnabled: false,
      signal: new AbortController().signal,
    })
    expect(result).toEqual([
      {
        type: 'text',
        text: expect.stringContaining('Apply the repository conventions.\nKeep the full instruction text.'),
      },
      { type: 'text', text: 'Current project guidance' },
      { type: 'text', text: 'Continue' },
    ])
    expect(result[0]).toMatchObject({ text: expect.stringContaining('do not add tools or grant permissions') })
    const cleared = await toAcpPrompt([text('Continue')], {
      system: '',
      imageEnabled: false,
      signal: new AbortController().signal,
    })
    expect(cleared[0]).toMatchObject({ text: expect.stringContaining('No additional host instructions.') })
    await expect(
      toAcpPrompt([], {
        system: 'Instructions alone cannot trigger a dispatch',
        imageEnabled: false,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('no supported content')
  })

  it('separates generated host and model context while preserving adjacent original text blocks', async () => {
    const original = createUserMessage({
      content: [
        { type: 'text', text: 'first-original-block' },
        { type: 'text', text: 'second-original-block' },
      ],
      source: { kind: 'user' },
    })
    const result = await toAcpPrompt([original], {
      system: 'generated-host-instructions',
      modelContextSnapshots: [{ source: 'runtime-context', text: 'generated-model-context' }],
      imageEnabled: false,
      signal: new AbortController().signal,
    })
    const textBlocks = result.filter(
      (block): block is Extract<(typeof result)[number], { type: 'text' }> => block.type === 'text',
    )
    const joinedByTheACPConsumer = textBlocks.map((block) => block.text).join('')

    expect(textBlocks.slice(-2).map((block) => block.text)).toEqual(['first-original-block', 'second-original-block'])
    expect(textBlocks[0]?.text).toMatch(/skill-catalog: no current snapshot; do not apply older DSH skill names\.\n\n$/)
    expect(textBlocks[1]?.text).toMatch(/^\n\nCurrent host instructions/)
    expect(textBlocks[1]?.text).toMatch(/generated-host-instructions\n\n$/)
    expect(joinedByTheACPConsumer).toContain(
      'skill-catalog: no current snapshot; do not apply older DSH skill names.\n\n\n\nCurrent host instructions',
    )
    expect(joinedByTheACPConsumer).toContain('generated-host-instructions\n\nfirst-original-blocksecond-original-block')

    const catalog = skillCatalog('original-catalog-block')
    const ptc = await toAcpPrompt([catalog], {
      skillRoute: 'ptc',
      modelContextSnapshots: [{ source: 'skill-catalog', id: String(catalog.id), text: 'original-catalog-block' }],
      imageEnabled: false,
      signal: new AbortController().signal,
    })
    const joinedPtcByTheACPConsumer = ptc
      .filter((block): block is Extract<(typeof ptc)[number], { type: 'text' }> => block.type === 'text')
      .map((block) => block.text)
      .join('')
    expect(joinedPtcByTheACPConsumer).toContain('original-catalog-block\n\nFor any instruction above to call `skill`')
    expect(joinedPtcByTheACPConsumer).toMatch(/This note adds no tools or permissions\.(?:\n\n)+$/)
  })

  it('delimits an admitted Host context snapshot from surrounding user input without changing its text', async () => {
    const task = text('original-task')
    const runtimeContext = asContextUserMessage({
      ...createUserMessage({
        content: [{ type: 'text', text: 'host-runtime-snapshot' }],
        source: { kind: 'user' },
      }),
      source: { kind: 'runtime-context' },
    })
    const next = text('next-user-block')
    const result = await toAcpPrompt([task, runtimeContext, next], {
      modelContextSnapshots: [
        { source: 'runtime-context', id: String(runtimeContext.id), text: 'host-runtime-snapshot' },
      ],
      imageEnabled: false,
      signal: new AbortController().signal,
    })
    const textBlocks = result.filter(
      (block): block is Extract<(typeof result)[number], { type: 'text' }> => block.type === 'text',
    )
    const joinedByTheACPConsumer = textBlocks.map((block) => block.text).join('')
    const originalContentBlocks = textBlocks.filter((block) =>
      ['original-task', 'host-runtime-snapshot', 'next-user-block'].includes(block.text),
    )

    expect(joinedByTheACPConsumer).toContain('original-task\n\nhost-runtime-snapshot\n\nnext-user-block')
    expect(joinedByTheACPConsumer.match(/host-runtime-snapshot/g)).toHaveLength(1)
    expect(originalContentBlocks.map((block) => block.text)).toEqual([
      'original-task',
      'host-runtime-snapshot',
      'next-user-block',
    ])
  })

  it('does not let separators make an empty synthetic Host context dispatchable', async () => {
    const emptyRuntimeContext = asContextUserMessage({
      ...createUserMessage({ content: [], source: { kind: 'user' } }),
      source: { kind: 'runtime-context' },
    })
    await expect(
      toAcpPrompt([emptyRuntimeContext], {
        imageEnabled: false,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('no supported content')
  })

  it('projects complete current DSH snapshots, deduplicates admitted snapshots, and clears absent entries', async () => {
    const current = skillCatalog('Current catalog')
    const result = await toAcpPrompt([text('Do it'), current], {
      modelContextSnapshots: [
        { source: 'skill-catalog', id: String(current.id), text: 'Current catalog' },
        { source: 'runtime-context', id: 'old-context', text: 'Mode: read-only.' },
      ],
      skillRoute: 'direct',
      imageEnabled: false,
      signal: new AbortController().signal,
    })
    expect(result[0]).toMatchObject({
      text: expect.stringContaining('skill-catalog: supplied below.'),
    })
    expect(result[0]).toMatchObject({ text: expect.stringContaining('Mode: read-only.') })
    expect(result.filter((block) => block.type === 'text' && block.text === 'Current catalog')).toHaveLength(1)

    const disabled = await toAcpPrompt([text('Continue')], {
      modelContextSnapshots: [{ source: 'skill-catalog', id: 'old', text: 'Previously available skill' }],
      skillRoute: 'disabled',
      imageEnabled: false,
      signal: new AbortController().signal,
    })
    const disabledText = disabled.map((block) => (block.type === 'text' ? block.text : '')).join('\n')
    expect(disabledText).toContain('no direct `skill` or PTC `run_code` entry point is available')
    expect(disabledText).not.toContain('Previously available skill')

    await expect(
      toAcpPrompt([], {
        modelContextSnapshots: [{ source: 'runtime-context', id: 'context', text: 'Mode: read-only.' }],
        skillRoute: 'direct',
        imageEnabled: false,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('no supported content')
  })

  it('uses exact Host source and content to match a replacement snapshot across message IDs', async () => {
    const catalog = 'workspace-skill with a DSH-only rule'
    const current = skillCatalog(catalog)
    const options = {
      modelContextSnapshots: [{ source: 'skill-catalog' as const, id: 'new-checkpoint-id', text: catalog }],
      imageEnabled: false,
      signal: new AbortController().signal,
    }
    const joined = async (messages: UserMessage[]) =>
      (await toAcpPrompt(messages, options)).flatMap((block) => (block.type === 'text' ? block.text : [])).join('')
    const matched = await joined([text('task'), current])
    expect(matched.split(catalog)).toHaveLength(2)
    expect(matched).toContain('skill-catalog: supplied below.')
    expect((await joined([text(catalog)])).split(catalog)).toHaveLength(3)
    for (const message of [
      asContextUserMessage({ ...current, source: { kind: 'runtime-context' } }),
      asContextUserMessage({ ...current, source: { kind: 'skill-catalog', form: 'invalid' } }),
    ]) {
      expect((await joined([text('task'), message])).split(catalog)).toHaveLength(2)
    }
    const changed = await joined([
      text('task'),
      current,
      { ...skillCatalog('superseded'), id: options.modelContextSnapshots[0]!.id as UserMessage['id'] },
    ])
    expect(changed).toContain(`[skill-catalog]\n${catalog}`)
    expect(changed).not.toContain('superseded')

    const split = {
      ...current,
      content: [
        { type: 'text' as const, text: 'one' },
        { type: 'text' as const, text: 'two' },
      ],
    }
    const acrossBlocks = await toAcpPrompt([text('task'), split], {
      ...options,
      modelContextSnapshots: [{ source: 'skill-catalog', id: 'different', text: 'one\ntwo' }],
    })
    expect(acrossBlocks[0]).toMatchObject({ text: expect.stringContaining('[skill-catalog]\none\ntwo') })
  })

  it('keeps only active snapshots and one PTC route hint through catalog replacement or removal', async () => {
    const stale = skillCatalog('Old workspace-only catalog')
    const cleared = skillCatalog('No skills are currently available.')
    const runtime = asContextUserMessage({ ...text('Old working directory'), source: { kind: 'runtime-context' } })
    const options = { imageEnabled: false, signal: new AbortController().signal, skillRoute: 'ptc' as const }
    const updated = await toAcpPrompt([stale, runtime, text('task'), cleared], {
      ...options,
      modelContextSnapshots: [
        { source: 'skill-catalog', text: 'No skills are currently available.' },
        { source: 'runtime-context', text: 'New working directory' },
      ],
    })
    const joined = updated.map((block) => (block.type === 'text' ? block.text : '')).join('')
    expect(joined).not.toContain('Old')
    expect(joined).toContain('New working directory')
    expect(joined.match(/No skills are currently available/g)).toHaveLength(1)
    expect(joined.match(/tools[.]skill/g)).toHaveLength(1)

    const revoked = await toAcpPrompt([text('task'), stale, runtime], { ...options, modelContextSnapshots: [] })
    expect(JSON.stringify(revoked)).not.toContain('Old')
    expect(JSON.stringify(revoked)).not.toContain('tools.skill')
  })

  it('delivers an explicit skill invocation even without model access, but never as historical user prose', async () => {
    const invocation = (body: string) =>
      asContextUserMessage({
        ...text(body),
        source: { kind: 'skill-invocation', name: 'review', form: 'instructions' },
      })
    const current = [text('/review current'), invocation('<skill_content>current</skill_content>')]
    const result = await toAcpPrompt(current, {
      skillRoute: 'disabled',
      imageEnabled: false,
      signal: new AbortController().signal,
      undeliveredHistory: [text('/review previous'), invocation('stale instructions'), ...current],
    })
    const joined = result.map((block) => (block.type === 'text' ? block.text : '')).join('')
    expect(joined).toContain('/review previous')
    expect(joined).not.toContain('stale instructions')
    expect(joined).toContain('/review current\n\n<skill_content>current</skill_content>')
    expect(joined.match(/<skill_content>/g)).toHaveLength(1)
  })

  it('checks the actual call shape before teaching the Agent to call a tool named skill', () => {
    const name = { type: 'string' }
    const properties = { name, verbose: { type: 'boolean' } }
    const route = (parameters: Record<string, unknown>) => skillRouteForTools([{ name: 'skill', parameters }])
    expect(route({ type: 'object', properties, required: ['name'] })).toBe('direct')
    expect(route({ type: 'object', properties: { name: { oneOf: [name, { type: 'null' }] } } })).toBe('direct')
    expect(route({ type: 'object', properties: {} })).toBe('disabled')
    expect(route({ type: 'object', properties, required: ['name', 'verbose'] })).toBe('disabled')
    expect(route({ type: 'object', properties: { name: { type: 'number' } } })).toBe('disabled')
    expect(route({ type: 'object', properties: { name: { type: 'string', const: 'other' } } })).toBe('disabled')
    const tool = { name: 'skill', parameters: { type: 'object', properties } }
    expect(skillRouteForTools([tool, tool])).toBe('disabled')
  })

  it('routes current and snapshot skill catalogs only through the request tools', async () => {
    const catalog = skillCatalog('Catalog: call the skill tool to load `review`.')

    const skill = { name: 'skill', parameters: { type: 'object', properties: { name: { type: 'string' } } } }
    const program = { name: 'run_code', parameters: { type: 'object' } }
    expect(skillRouteForTools([skill, program])).toBe('direct')
    expect(skillRouteForTools([program])).toBe('ptc')
    expect(skillRouteForTools([])).toBe('disabled')

    const direct = await toAcpPrompt([catalog], {
      skillRoute: 'direct',
      skillCatalogAvailable: true,
      imageEnabled: false,
      signal: new AbortController().signal,
    })
    expect(direct.map((block) => (block.type === 'text' ? block.text : ''))).toContain(
      'Catalog: call the skill tool to load `review`.',
    )

    const ptc = await toAcpPrompt([catalog], {
      skillRoute: 'ptc',
      skillCatalogAvailable: true,
      imageEnabled: false,
      signal: new AbortController().signal,
    })
    const ptcText = ptc.map((block) => (block.type === 'text' ? block.text : '')).join('\n')
    expect(ptcText).toContain('Catalog: call the skill tool to load `review`.')
    expect(ptcText).toContain('For any instruction above to call `skill`, use only `tools.skill(...)`')
    expect(ptcText.indexOf('For any instruction above to call `skill`')).toBeGreaterThan(
      ptcText.indexOf('Catalog: call the skill tool to load `review`.'),
    )
    expect(ptcText.toLowerCase().match(/for any instruction above to call `skill`/g)).toHaveLength(1)

    const disabled = await toAcpPrompt([text('Continue. Please explain the skill command.'), catalog], {
      skillRoute: 'disabled',
      skillCatalogAvailable: true,
      imageEnabled: false,
      signal: new AbortController().signal,
    })
    const disabledText = disabled.map((block) => (block.type === 'text' ? block.text : '')).join('\n')
    expect(disabledText).toContain('no direct `skill` or PTC `run_code` entry point is available')
    expect(disabledText).toContain('Continue. Please explain the skill command.')
    expect(disabledText).not.toContain('Catalog: call the skill tool to load `review`.')
    await expect(
      toAcpPrompt([catalog], {
        skillRoute: 'disabled',
        skillCatalogAvailable: true,
        imageEnabled: false,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('no supported content')

    const ptcWithoutSkillScope = await toAcpPrompt([text('Continue'), catalog], {
      skillRoute: 'ptc',
      skillCatalogAvailable: false,
      imageEnabled: false,
      signal: new AbortController().signal,
    })
    const ptcWithoutSkillScopeText = ptcWithoutSkillScope
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n')
    expect(ptcWithoutSkillScopeText).toContain('the `skill` tool is not available in this Agent scope')
    expect(ptcWithoutSkillScopeText).not.toContain('tools.skill(...)')
    expect(ptcWithoutSkillScopeText).not.toContain('Catalog: call the skill tool to load `review`.')

    const oldSnapshotPtc = await toAcpPrompt([text('Continue')], {
      modelContextSnapshots: [{ source: 'skill-catalog', id: 'old', text: 'Old catalog: review' }],
      skillRoute: 'ptc',
      imageEnabled: false,
      signal: new AbortController().signal,
    })
    const oldSnapshotPtcText = oldSnapshotPtc.map((block) => (block.type === 'text' ? block.text : '')).join('\n')
    expect(oldSnapshotPtcText).toContain('Old catalog: review')
    expect(oldSnapshotPtcText).toContain('For any instruction above to call `skill`, use only `tools.skill(...)`')
    expect(oldSnapshotPtcText.indexOf('For any instruction above to call `skill`')).toBeGreaterThan(
      oldSnapshotPtcText.indexOf('Old catalog: review'),
    )
    expect(oldSnapshotPtcText.toLowerCase().match(/for any instruction above to call `skill`/g)).toHaveLength(1)
  })

  it('preserves text ordering and reads durable images into ACP blocks', async () => {
    const image = { attachmentId: 'att-1' as never, mediaType: 'image/png' as const, bytes: 3, width: 1, height: 1 }
    const readImage = vi.fn().mockResolvedValue({ ref: image, data: Uint8Array.of(1, 2, 3) })

    await expect(
      toAcpPrompt(
        [
          text('before'),
          createUserMessage({ content: [{ type: 'image', attachment: image }], source: { kind: 'user' } }),
          text('after'),
        ],
        { imageEnabled: true, attachments: { readImage, imageLimits: limits }, signal: new AbortController().signal },
      ),
    ).resolves.toEqual([
      { type: 'text', text: 'before' },
      { type: 'image', data: 'AQID', mimeType: 'image/png' },
      { type: 'text', text: 'after' },
    ])
    expect(readImage).toHaveBeenCalledWith(image, expect.any(AbortSignal))
  })

  it('rejects image input before reading when the negotiated capability or local store is missing', async () => {
    const image = { attachmentId: 'att-2' as never, mediaType: 'image/png' as const, bytes: 1, width: 1, height: 1 }
    const message = createUserMessage({ content: [{ type: 'image', attachment: image }], source: { kind: 'user' } })
    await expect(
      toAcpPrompt([message], { imageEnabled: false, signal: new AbortController().signal }),
    ).rejects.toBeInstanceOf(AcpPromptContentError)
    await expect(toAcpPrompt([message], { imageEnabled: true, signal: new AbortController().signal })).rejects.toThrow(
      'attachment storage is unavailable',
    )
  })

  it('enforces aggregate declaration limits and validates stored bytes before producing a prompt', async () => {
    const first = { attachmentId: 'att-a' as never, mediaType: 'image/png' as const, bytes: 3, width: 1, height: 1 }
    const second = { attachmentId: 'att-b' as never, mediaType: 'image/png' as const, bytes: 3, width: 1, height: 1 }
    const message = createUserMessage({ content: [{ type: 'image', attachment: first }], source: { kind: 'user' } })
    await expect(
      toAcpPrompt([message], {
        imageEnabled: true,
        attachments: { readImage: vi.fn(), imageLimits: { ...limits, maxMessageImageBytes: 2 } },
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('prompt images exceed')
    await expect(
      toAcpPrompt(
        [
          createUserMessage({
            content: [
              { type: 'image', attachment: first },
              { type: 'image', attachment: second },
            ],
            source: { kind: 'user' },
          }),
        ],
        {
          imageEnabled: true,
          attachments: { readImage: vi.fn(), imageLimits: { ...limits, maxImagesPerMessage: 1 } },
          signal: new AbortController().signal,
        },
      ),
    ).rejects.toThrow('prompt images exceed')

    const mismatched = vi.fn().mockResolvedValue({ ref: { ...first, bytes: 4 }, data: Uint8Array.of(1, 2, 3, 4) })
    await expect(
      toAcpPrompt([message], {
        imageEnabled: true,
        attachments: { readImage: mismatched, imageLimits: limits },
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('stored image bytes')
  })

  it('rejects empty and unsupported content, and validates limit shape', async () => {
    await expect(
      toAcpPrompt([createUserMessage({ content: [], source: { kind: 'user' } })], {
        imageEnabled: true,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('no supported content')
    expect(validImageLimits(limits)).toBe(true)
    expect(validImageLimits({ ...limits, maxImageBytes: 0 })).toBe(false)
    expect(validImageLimits({ ...limits, mediaTypes: ['text/plain'] as never })).toBe(false)
  })
})

describe('undelivered conversation for a first Agent session', () => {
  const message = (role: 'user' | 'assistant', id: string, text: string, kind = 'user') =>
    ({ role, id, source: { kind }, content: [{ type: 'text', text }] }) as never

  it('keeps user and assistant text in order and excludes current input and host-supplied context', () => {
    const current = message('user', 'now', 'present input')
    const text = undeliveredHistoryText(
      [current],
      [
        message('user', 'i', 'AGENTS rules', 'agent-instructions'),
        message('user', 'c', 'runtime facts', 'runtime-context'),
        message('user', 'a', 'first question'),
        message('assistant', 'b', 'relayed answer'),
        { role: 'tool', id: 't', content: [{ type: 'text', text: 'tool output' }] } as never,
        current,
      ],
    )
    expect(text).toContain('[User]\nfirst question\n\n[Assistant]\nrelayed answer')
    for (const absent of ['AGENTS rules', 'runtime facts', 'tool output', 'present input'])
      expect(text).not.toContain(absent)
  })

  it('does not reintroduce a superseded wakeup or a LiveShare visitor as earlier owner input', () => {
    const viewer = asContextUserMessage({
      ...text('visitor request'),
      source: { kind: 'user', principal: { kind: 'share-viewer' } },
    })
    const wakeup = message('user', 'old', 'obsolete continuation', 'session-auto-resume')
    const human = text('ordinary user says session-auto-resume')
    expect(undeliveredHistoryText([], [viewer, wakeup, human])).toEqual(undeliveredHistoryText([], [human]))
    expect(undeliveredHistoryText([], [viewer, wakeup])).toBeUndefined()
  })

  it('does not label generated context or request-only input as earlier user messages', () => {
    const projected = ['instructions', 'catalog', 'snapshot', 'recall'].map((form) =>
      asContextUserMessage({ ...text('generated ' + form), source: { kind: 'plugin', form } }),
    )
    const relay = asContextUserMessage({ ...text('relay text'), source: { kind: 'im', form: 'relay' } })
    const ordinary = text('I wrote <skill_content>myself</skill_content>')
    const requestOnly = { role: 'user' as const, content: [{ type: 'text' as const, text: 'transient context' }] }
    expect(undeliveredHistoryText([], [...projected, relay, ordinary, requestOnly])).toBe(
      undeliveredHistoryText([], [relay, ordinary]),
    )
    expect(undeliveredHistoryText([], [relay, ordinary])).toContain('relay text')
    expect(undeliveredHistoryText([], [ordinary])).toContain('<skill_content>myself</skill_content>')
  })

  it('returns nothing when only the current input exists', () => {
    const current = message('user', 'now', 'present input')
    expect(undeliveredHistoryText([current], [current])).toBeUndefined()
  })

  it('names attachments it cannot carry and keeps the newest entries within the bound', () => {
    const image = { role: 'user', id: 'img', source: { kind: 'user' }, content: [{ type: 'image' }] } as never
    expect(undeliveredHistoryText([], [image])).toContain('[image attachment not included]')
    const many = Array.from({ length: 12 }, (_, index) =>
      message('user', `m${index}`, `${index}:${'x'.repeat(11_000)}`),
    )
    const text = undeliveredHistoryText([], many)!
    expect(text).toContain('earlier message(s) omitted')
    expect(text).toContain('11:')
    expect(text).not.toContain('\n0:')
    expect(text.length).toBeLessThan(70_000)
  })
})
