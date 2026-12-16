import type {} from '@deepseek-ai/dsh-session-title-llm'
import { withSessionFacts } from '../../support/session-facts.ts'
import { describe, expect, it } from 'vitest'
import { markAgentLoopRequest, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { admitCurrentStep, AcpAdmissionError } from '../../../src/domain/session/current-step-admission.ts'

const user = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })

function request(messages: GenerateOptions['messages']): GenerateOptions {
  return markAgentLoopRequest({ provider: 'acp-devin', model: 'm', messages })
}

describe('current-step ACP admission', () => {
  it('preserves logged plugin context in durable order while excluding old input', () => {
    const old = user('old')
    const current = user('current')
    const injected = { ...user('skill'), source: { kind: 'test-plugin' as const, plugin: 'skill' } }
    const session = withSessionFacts({
      header: { cwd: '/workspace' },
      inheritedEventCount: 0,
      snapshotEvents: () => [
        { type: 'user/message', seq: 0, data: old },
        { type: 'step/start', seq: 1, data: { turn: 2, step: 0 } },
        { type: 'user/message', seq: 2, data: injected },
        { type: 'user/message', seq: 3, data: current },
      ],
    })
    const proof: Array<{
      acceptedMessageIds: readonly string[]
      anchorMessageId: string
      projectionFiltered: boolean
    }> = []
    expect(admitCurrentStep(request([current, old, injected]), session, (value) => proof.push(value))).toEqual([
      injected,
      current,
    ])
    expect(proof[0]?.acceptedMessageIds).toEqual([String(injected.id), String(current.id)])
    expect(proof[0]?.anchorMessageId).toBe(String(current.id))
    expect(proof[0]?.projectionFiltered).toBe(true)
  })

  it('lets a manual follow-up supersede queued restart messages without removing plugin context', () => {
    const continuation = () =>
      createUserMessage({
        source: { kind: 'session-auto-resume' } as never,
        content: [{ type: 'text', text: 'continue' }],
      })
    const first = continuation()
    const latest = continuation()
    const context = createUserMessage({
      source: { kind: 'test-plugin', plugin: 'review' },
      content: [{ type: 'text', text: 'context' }],
    })
    const direct = user('continue')
    for (const messages of [
      [first, latest, context],
      [first, direct, latest, context],
      [direct, latest, context],
    ]) {
      const session = withSessionFacts({
        snapshotEvents: () => [
          { type: 'step/start', seq: 0, data: { turn: 2, step: 0 } },
          ...messages.map((data, index) => ({ type: 'user/message', seq: index + 1, data })),
        ],
      })
      const anchor = messages.includes(direct) ? direct : latest
      expect(
        admitCurrentStep(request(messages), session, (proof) => {
          expect(proof.anchorMessageId).toBe(anchor.id)
          expect(proof.acceptedMessageIds).toEqual([anchor.id, context.id])
        }),
      ).toEqual([anchor, context])
    }
  })

  it('fails closed when no step is open', () => {
    const message = user('current')
    expect(() =>
      admitCurrentStep(
        request([message]),
        withSessionFacts({
          header: { cwd: '/workspace' },
          inheritedEventCount: 0,
          snapshotEvents: () => [{ type: 'user/message', seq: 0, data: message }],
        }),
      ),
    ).toThrowError(new AcpAdmissionError('ACP_NO_OPEN_STEP'))
  })

  it('admits a copied request after DSH finalizes adapter options', () => {
    const message = user('current')
    const original = request([message])
    // DSH may replace the request envelope while resolving defaults, projecting
    // images, or filtering replay state. Admission therefore relies on durable
    // session/message evidence rather than process-local object identity.
    const copied: GenerateOptions = { ...original, messages: [...original.messages] }
    const proofs: Array<{ projectionFiltered: boolean }> = []
    expect(
      admitCurrentStep(
        copied,
        withSessionFacts({
          header: { cwd: '/workspace' },
          inheritedEventCount: 0,
          snapshotEvents: () => [
            { type: 'step/start', seq: 1, data: { turn: 1, step: 0 } },
            { type: 'user/message', seq: 2, data: message },
          ],
        }),
        (proof) => proofs.push(proof),
      ),
    ).toEqual([message])
    expect(proofs[0]?.projectionFiltered).toBe(false)
  })

  it('旁路 auxiliary purpose before provenance and does not inspect/send ACP input', () => {
    expect(
      admitCurrentStep({ provider: 'acp-devin', model: 'm', purpose: 'session-title', messages: [] }, undefined),
    ).toEqual([])
  })

  it('keeps proof bounded for long history', () => {
    const old = Array.from({ length: 1000 }, (_, index) => user(`old-${index}`))
    const injected = { ...user('skill'), source: { kind: 'test-plugin' as const, plugin: 'skill' } }
    const first = user('first')
    const second = user('second')
    const events = [
      ...old.map((message, index) => ({ type: 'user/message', seq: index + 1, data: message })),
      { type: 'step/start', seq: 2001, data: { turn: 2, step: 0 } },
      { type: 'user/message', seq: 2002, data: injected },
      { type: 'user/message', seq: 2003, data: second },
      { type: 'user/message', seq: 2004, data: first },
    ]
    const proofs: any[] = []
    const admitted = admitCurrentStep(
      request([first, ...old, injected, second]),
      withSessionFacts({
        header: { cwd: '/workspace' },
        inheritedEventCount: 0,
        snapshotEvents: () => events,
      }),
      (proof) => proofs.push(proof),
    )
    expect(admitted).toEqual([injected, second, first])
    expect(proofs[0]?.projectionFiltered).toBe(true)
    expect(JSON.stringify(proofs[0])).not.toContain(String(old[0]?.id))
  })

  it('admits plugin-only follow-up steps without replaying earlier user messages', () => {
    const earlier = user('already dispatched')
    const followup = createUserMessage({
      content: [{ type: 'text', text: 'Verify the result' }],
      source: { kind: 'test-plugin', plugin: 'review' },
    })
    const unlogged = user('not admitted by the host')
    expect(
      admitCurrentStep(
        request([earlier, unlogged, followup]),
        withSessionFacts({
          inheritedEventCount: 0,
          snapshotEvents: () => [
            { type: 'step/start', seq: 1, data: { turn: 1, step: 1 } },
            { type: 'user/message', seq: 2, data: earlier },
            { type: 'step/end', seq: 3, data: { turn: 1, step: 1 } },
            { type: 'step/start', seq: 4, data: { turn: 1, step: 2 } },
            { type: 'user/message', seq: 5, data: followup },
          ],
        }),
      ),
    ).toEqual([followup])
  })

  it('admits a scheduled reminder as logged current-step input', () => {
    const reminder = createUserMessage({
      content: [{ type: 'text', text: 'This is a scheduled message from the user: check the report.' }],
      source: { kind: 'schedule' } as never,
    })

    expect(
      admitCurrentStep(
        request([reminder]),
        withSessionFacts({
          inheritedEventCount: 0,
          snapshotEvents: () => [
            { type: 'step/start', seq: 1, data: { turn: 2, step: 0 } },
            { type: 'user/message', seq: 2, data: reminder },
          ],
        }),
      ),
    ).toEqual([reminder])
  })
})
