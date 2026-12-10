import { resolve } from 'node:path'
import { inspectSidecar } from './sidecar-maintenance-operation.ts'
import { compactSidecar } from './sidecar-maintenance.ts'

const [mode, file, ...rest] = process.argv.slice(2)
if (!file || rest.length !== 0 || (mode !== 'compact' && mode !== 'restore-inline' && mode !== 'inspect')) {
  console.error('Usage: node sidecar-maintenance-cli.js <inspect|compact|restore-inline> <path-to-sidecar.sqlite>')
  process.exitCode = 2
} else {
  try {
    const path = resolve(file)
    if (mode === 'inspect') console.log(JSON.stringify(inspectSidecar(path), null, 2))
    else {
      const { beforeBytes, afterBytes, compressedRevisions } = await compactSidecar(path, mode)
      const revisions = mode === 'compact' ? { compressedRevisions } : { restoredRevisions: compressedRevisions }
      console.log(JSON.stringify({ beforeBytes, afterBytes, ...revisions }, null, 2))
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Sidecar maintenance failed')
    process.exitCode = 1
  }
}
