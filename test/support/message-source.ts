/** An independently installed plugin may contribute its own durable message source. */
import type {} from '@deepseek-ai/dsh-llm/types'
declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'test-plugin': { kind: 'test-plugin'; plugin: string }
  }
}
