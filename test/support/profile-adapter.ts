import { createUserMessage, markAgentLoopRequest, type GenerateOptions, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { AcpSidecar } from '../../src/persistence/sidecar.ts'

export const user = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })

export const request = (id: string, message: UserMessage): GenerateOptions =>
  markAgentLoopRequest({ provider: 'acp-test', model: 'model-a', sessionId: id as never, messages: [message] })

/** These provider fixtures supply the runtime explicitly and never spawn a subprocess. */
export const seam = (): { ok: true; seam: never } => ({ ok: true, seam: undefined as never })

export function ledgerFor(sidecar: AcpSidecar) {
  return {
    begin: (record: Parameters<AcpSidecar['beginDispatch']>[0]) => sidecar.beginDispatch(record),
    settle: (sessionId: string, key: string) => sidecar.settleDispatch(sessionId as never, key),
    read: (sessionId: string, key: string) => sidecar.readDispatch(sessionId as never, key),
  }
}

export async function drain(iterable: AsyncIterable<unknown>): Promise<void> {
  for await (const _chunk of iterable) {
    // Settlement runs as the consumer exhausts the stream.
  }
}
