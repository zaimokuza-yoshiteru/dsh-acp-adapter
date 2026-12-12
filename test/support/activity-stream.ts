export function activityStreamFactory(hooks: { accept?: () => void; dispose?: () => void } = {}) {
  return {
    $stream<Item>(options: { readonly open: (signal: AbortSignal) => AsyncIterable<Item> }) {
      const controller = new AbortController()
      const stream = (async function* () {
        for await (const value of options.open(controller.signal)) {
          yield {
            generation: 1,
            value,
            signal: controller.signal,
            accept: () => {
              hooks.accept?.()
            },
          }
        }
      })()
      return {
        signal: controller.signal,
        restart: () => controller.abort(),
        [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
        dispose: async () => {
          hooks.dispose?.()
          controller.abort()
        },
      }
    },
  }
}
