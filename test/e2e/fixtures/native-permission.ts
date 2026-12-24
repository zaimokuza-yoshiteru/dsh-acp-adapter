import { LlmAdapter } from '@deepseek-ai/dsh-llm'

export class NativePermissionFixture extends LlmAdapter {
  response = 'NATIVE_DONE'
  requests: Parameters<LlmAdapter['stream']>[0][] = []
  providerInfo(id: string) {
    return { id, name: 'Native permission control' }
  }
  async listModels(provider: string) {
    return ['a', 'b'].map((id) => ({ provider, id, name: id }))
  }
  async *stream(options: Parameters<LlmAdapter['stream']>[0]): ReturnType<LlmAdapter['stream']> {
    this.requests.push(options)
    const text = this.response
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
