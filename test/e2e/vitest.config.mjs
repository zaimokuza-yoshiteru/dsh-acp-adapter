import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const host = process.env.DSH_UPSTREAM_CHECKOUT ?? resolve(root, '../reference/deepseek-harness')
const requireHost = createRequire(resolve(host, 'package.json'))
const requireWeb = createRequire(resolve(host, 'apps/web/package.json'))
const requirePublishedHost = createRequire(
  createRequire(resolve(root, 'package.json')).resolve('@deepseek-ai/dsh/package.json'),
)
const { default: tsconfigPaths } = await import(pathToFileURL(requireHost.resolve('vite-tsconfig-paths')).href)
const { standardDecoratorPlugin, vitestExecArgv } = await import(pathToFileURL(resolve(host, 'vitest.shared.ts')).href)

// Reuse the pinned host's real Loader scaffold and source resolver. The browser
// consumes built DSH and adapter bundles; no React or UI primitive stubs exist.
export default {
  root,
  plugins: [tsconfigPaths({ projects: [resolve(host, 'tsconfig.base.json')], loose: true }), standardDecoratorPlugin()],
  resolve: {
    alias: {
      '#host-scaffold': resolve(host, 'apps/web/tests/scaffold.ts'),
      '#host-support': resolve(host, 'apps/web/tests/support.ts'),
      // Node-side projection and jsdom checks use the implementations behind the browser Loader's /client entries.
      '@deepseek-ai/dsh-client-ui-primitives/client': resolve(
        host,
        'packages/client/ui-primitives/src/client/index.ts',
      ),
      '@deepseek-ai/dsh-client-ui-slots/client': resolve(host, 'packages/client/ui-slots/src/client/index.ts'),
      // The source scaffold imports include directly; its web workspace may only
      // receive it transitively. Resolve the pinned Host's actual installation.
      '@deepseek-ai/cordis-plugin-include': requirePublishedHost.resolve('@deepseek-ai/cordis-plugin-include'),
      '#host-acp': requirePublishedHost.resolve('@deepseek-ai/dsh-acp'),
      '@deepseek-ai/dsh-tool-testkit': requireWeb.resolve('@deepseek-ai/dsh-tool-testkit'),
      playwright: requireWeb.resolve('playwright'),
    },
  },
  test: {
    include: ['test/e2e/**/*.e2e.ts'],
    execArgv: vitestExecArgv,
    fileParallelism: false,
    testTimeout: 90_000,
    hookTimeout: 120_000,
    retry: 0,
  },
}
