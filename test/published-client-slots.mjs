// Node gets the empty Host entry. Load the published browser factory without mounting the application shell.
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { compileFunction } from 'node:vm'

const require = createRequire(import.meta.url)
const file = require.resolve('@deepseek-ai/dsh-client-ui-slots/client')
let exports
compileFunction(readFileSync(file, 'utf8'), ['window'], { filename: file })({
  __ModuleLoader__: {
    load: ({ factory }) => {
      exports = factory(require)
    },
  },
})
export const { SlotCore, resolveSlotLabel } = exports
