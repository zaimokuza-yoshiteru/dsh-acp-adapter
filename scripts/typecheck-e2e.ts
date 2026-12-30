#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const host = process.env.DSH_UPSTREAM_CHECKOUT ?? resolve(root, '../reference/deepseek-harness')
const requireHost = createRequire(join(host, 'apps/web/package.json'))
const requirePublishedHost = createRequire(
  createRequire(join(root, 'package.json')).resolve('@deepseek-ai/dsh/package.json'),
)
const acpPackage = '@deepseek-ai/dsh-acp/package.json'
const output = join(root, '.local/e2e-types')
mkdirSync(output, { recursive: true })

// Derive the test API from the selected host, rather than hand-maintaining a
// second scaffold contract or typechecking upstream host and client in one program.
for (const name of ['scaffold', 'support']) {
  const source = join(host, `apps/web/tests/${name}.ts`)
  const result = ts.transpileDeclaration(readFileSync(source, 'utf8'), {
    fileName: source,
    compilerOptions: { target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext },
  })
  // Keep the isolated signatures in a .ts input so skipLibCheck cannot hide missing imports.
  writeFileSync(join(output, `${name}.ts`), result.outputText)
}

// These test-only types belong to the exact host build. Resolve before tsc so a
// missing artifact cannot fall back to an unrelated package in the adapter's tree.
const hostTypes = (directory: string, entry = 'index') => [
  realpathSync(join(host, 'packages', directory, 'lib/types', entry + '.d.ts')),
]
const config = {
  extends: join(root, 'tsconfig.tools.json'),
  compilerOptions: {
    lib: ['ES2024', 'DOM', 'DOM.Iterable'],
    erasableSyntaxOnly: false,
    paths: {
      // Generated Typert declarations refer back to this package. Resolve the current
      // sources even when no bundle exists or lib/types belongs to an earlier build.
      '@zaimokuza/dsh-acp-adapter/client': [join(root, 'src/client/index.ts')],
      '#host-scaffold': [join(output, 'scaffold.ts')],
      '#host-support': [join(output, 'support.ts')],
      '#host-acp': [join(dirname(requirePublishedHost.resolve(acpPackage)), requirePublishedHost(acpPackage).types)],
      '@deepseek-ai/dsh-launch-environment': hostTypes('util/launch-environment'),
      '@deepseek-ai/dsh-session-snapshot': hostTypes('test-support/session-snapshot'),
      '@deepseek-ai/dsh-tool-testkit': hostTypes('test-support/tool-testkit'),
      '@deepseek-ai/dsh-llm-replay': hostTypes('test-support/llm-replay'),
      '@deepseek-ai/dsh-client-web/src/window-drag/regions.ts': hostTypes('client/web', 'window-drag/regions'),
      playwright: [join(dirname(requireHost.resolve('playwright/package.json')), 'index.d.ts')],
    },
  },
  include: [join(root, 'test/e2e/**/*.ts'), join(root, 'src/**/*.ts')].map((path) => path.replaceAll('\\', '/')),
  exclude: [],
}
const path = join(output, 'tsconfig.json')
writeFileSync(path, JSON.stringify(config, null, 2))
execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', path, '--pretty', 'false'], {
  cwd: root,
  stdio: 'inherit',
})
