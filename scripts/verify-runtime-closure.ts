import { existsSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { dirname, join, normalize } from 'node:path'
import ts from 'typescript'

/** Scan emitted code. A development-only dependency or a hoisted copy from
 * another plugin can otherwise make an incomplete package appear to work. */
export function findMissingRuntimeImports(
  files: readonly string[],
  readFile: (file: string) => string,
  packages: ReadonlySet<string>,
) {
  const actual = new Set(files.map(normalizeFile))
  const failures = []
  for (const file of actual) {
    if (!/\.[cm]?js$/.test(file)) continue
    let source
    try {
      source = readFile(file)
    } catch {
      failures.push({ file, specifier: '<file-unreadable>', resolved: file })
      continue
    }
    for (const { fileName: specifier } of ts.preProcessFile(source, true, true).importedFiles) {
      if (isBuiltin(specifier)) continue
      if (!specifier.startsWith('.')) {
        const name = specifier
          .split('/')
          .slice(0, specifier.startsWith('@') ? 2 : 1)
          .join('/')
        if (!packages.has(name)) failures.push({ file, specifier, resolved: '<undeclared package>' })
        else if (!canResolveExport(specifier)) failures.push({ file, specifier, resolved: '<missing package export>' })
        continue
      }
      const resolved = resolveRuntimeImport(file, specifier)
      if (resolved === undefined || !runtimeCandidates(file, resolved).some((candidate) => actual.has(candidate))) {
        failures.push({ file, specifier, resolved: resolved ?? '<outside-package>' })
      }
    }
  }
  return failures
}

function normalizeFile(file: string) {
  return String(file).replaceAll('\\', '/').replace(/^\.\//, '')
}

function resolveRuntimeImport(file: string, specifier: string) {
  const base = normalize(join(dirname(file), specifier)).replaceAll('\\', '/')
  if (base === '..' || base.startsWith('../')) return undefined
  return base
}

function canResolveExport(specifier: string) {
  try {
    // Node resolves a missing file URL too. Check it without executing the module.
    return existsSync(new URL(import.meta.resolve(specifier)))
  } catch {
    return false
  }
}

function runtimeCandidates(file: string, resolved: string) {
  // The package ships .js and .mjs as ESM. Only CommonJS probes extensions.
  if (!file.endsWith('.cjs') || /\.[cm]?js$/.test(resolved) || resolved.endsWith('.json')) return [resolved]
  return [resolved, `${resolved}.js`, `${resolved}/index.js`]
}
