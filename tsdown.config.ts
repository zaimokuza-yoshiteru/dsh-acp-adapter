/**
 * Browser bundle compatible with the DSH module loader. The official preset at
 * packages/client/tsdown.client.ts is not a public package export, so its loader
 * wrapper, inline CSS and bundle-purity gates are maintained here. The external
 * module table comes from scripts/dsh-platform-snapshot.ts and is checked by
 * verify-dsh-reference.ts against the pinned source scaffold.
 */
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, relative, resolve as resolvePath, sep } from 'node:path'
import { transform } from 'lightningcss'
import { defineConfig } from 'tsdown'
import { coversClientRequest, PLATFORM_EXTERNALS } from './scripts/dsh-platform-snapshot.ts'

const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
  name: string
  version: string
  dsh?: { client?: { external?: unknown } }
}

/**
 * Virtual-id wrapper keeping module CSS away from tsdown's own css pipeline
 * (which requires @tsdown/css). The suffix matters: tsdown's guard matches ids
 * ending in `.css`, so the virtual id must not.
 */
const CSS_VIRTUAL_PREFIX = '\0dsh-css:'
const CSS_VIRTUAL_SUFFIX = '.mjs'

// The module factory exposes class maps. DSH mounts styles in each document that uses the package.
const styles = new Map<string, { path: string; text: string }>()
const packageRoot = dirname(fileURLToPath(import.meta.url))

const declaredExternals = manifest.dsh?.client?.external
const externals = new Set<string>([
  ...PLATFORM_EXTERNALS,
  ...(Array.isArray(declaredExternals) ? declaredExternals.filter((e): e is string => typeof e === 'string') : []),
])

/** Inline-safe wire/type layers (preset INLINE_SAFE): no shared runtime identity. */
const INLINE_SAFE =
  /^(?:@deepseek-ai\/dsh-(?:file-reference|session|llm|tools|brand|deque|output-retention|typert-protocol|util-crypto|util-text-search|util-text-secrets|util-values|util-workspace-path)(?:\/|$)|@deepseek-ai\/dsh-session-reference\/grammar$|@deepseek-ai\/dsh-token-meter\/client$|@deepseek-ai\/dsh-native-command\/types$|@deepseek-ai\/dsh-host-open-in-app\/shared$|@deepseek-ai\/dsh-plugin-manager\/registry$|@deepseek-ai\/dsh-agent-preset-registry\/display$|@deepseek-ai\/dsh-api-workspace-controller\/default-workspace$|@deepseek-ai\/dsh-spill-policy\/notice$)/
/** Vendored framework libraries rescoped into @deepseek-ai (preset VENDORED_LIBRARY). */
const VENDORED_LIBRARY = /^@deepseek-ai\/(cosmokit|schemastery)(\/|$)/
/** Generated descriptor/codec contribution (preset GENERATED_REMOTE). */
const GENERATED_REMOTE = /^@deepseek-ai\/dsh-[a-z0-9]+(?:-[a-z0-9]+)*\/remote$/

const nodeEnv = process.env.NODE_ENV ?? 'production'

// The optional secret-mask UI ships the scanner, but a headless Host does not.
// Inline the same pure helper in both artifacts without requiring another plugin.
const scannerLicense = readFileSync(
  resolvePath(packageRoot, 'node_modules/@deepseek-ai/dsh-util-text-secrets/LICENSE'),
  'utf8',
)
const scannerNotice = '/*! @deepseek-ai/dsh-util-text-secrets\n' + scannerLicense + '*/\n'
const schemaPackage = createRequire(import.meta.url).resolve('@deepseek-ai/schemastery/package.json')
const cosmokitPackage = createRequire(schemaPackage).resolve('@deepseek-ai/cosmokit/package.json')
const schemaNotice = [schemaPackage, cosmokitPackage]
  .map((file) => '/*! ' + readFileSync(resolvePath(dirname(file), 'LICENSE'), 'utf8') + '*/\n')
  .join('')
export default defineConfig([
  {
    entry: { 'config-schema': 'src/host/composition/config-schema.ts' },
    outDir: 'lib/host/composition',
    platform: 'node',
    format: 'esm',
    dts: false,
    clean: false,
    sourcemap: true,
    deps: { alwaysBundle: [VENDORED_LIBRARY] },
    outputOptions: { entryFileNames: 'config-schema.js', banner: schemaNotice },
  },
  {
    entry: { redaction: 'src/contract/redaction.ts' },
    outDir: 'lib/contract',
    platform: 'node',
    format: 'esm',
    dts: false,
    clean: false,
    sourcemap: true,
    deps: { alwaysBundle: ['@deepseek-ai/dsh-util-text-secrets'] },
    outputOptions: { entryFileNames: 'redaction.js', banner: scannerNotice },
  },
  {
    entry: { client: 'src/client/index.ts' },
    // The browser bundle lands next to the host half (single lib/ artifact dir);
    // clean stays off so the tsc-emitted host output survives.
    outDir: 'lib',
    format: 'cjs',
    platform: 'browser',
    // DSH loads the CJS factory in a browser. Rolldown defaults CJS to Node.
    inputOptions: {
      platform: 'browser',
      resolve: {
        conditionNames: [
          nodeEnv === 'development' ? 'development' : 'production',
          'browser',
          'import',
          'module',
          'default',
        ],
      },
    },
    dts: false,
    // Plugin code is fetched outside Vite's module graph, so its own bundle must
    // carry the TS mapping; the host serves the map next to the bundle.
    sourcemap: true,
    clean: false,
    deps: {
      // Requested module-table rows (baseline + dsh.client.external) stay
      // require() calls; matching is exact, like the preset's clientExternals.
      neverBundle: (specifier) => coversClientRequest(externals, specifier),
      // Everything NOT requested from the loader module table must inline.
      alwaysBundle: (specifier) => !coversClientRequest(externals, specifier),
    },
    define: {
      __DSH_ACP_ADAPTER_VERSION__: JSON.stringify(manifest.version),
      'process.env.NODE_ENV': JSON.stringify(nodeEnv),
      'import.meta.env.MODE': JSON.stringify(nodeEnv),
      'import.meta.env': JSON.stringify({ MODE: nodeEnv }),
    },
    plugins: [
      {
        name: 'dsh-client-bundle-purity',
        resolveId(source) {
          if (!source.startsWith('@deepseek-ai/')) return null
          if (coversClientRequest(externals, source)) return null // requested module-table row: external wins
          if (VENDORED_LIBRARY.test(source)) return null // vendored library: inline, no shared identity
          if (INLINE_SAFE.test(source) || GENERATED_REMOTE.test(source)) return null // wire contribution: inline is the point
          throw new Error(
            `client bundle purity: "${source}" is not in the DSH platform snapshot or this package's dsh.client.external, ` +
              'an inline-safe wire layer, or a generated /remote contribution — cross-plugin value imports are forbidden; ' +
              'declare a non-default module request or collaborate through cordis services ' +
              '(type-only imports are erased and never reach this gate)',
          )
        },
      },
      {
        name: 'dsh-client-styles',
        resolveId(source, importer) {
          if (!source.endsWith('.module.css')) return null
          const absolutePath = resolvePath(importer === undefined ? packageRoot : dirname(importer), source)
          const path = relative(packageRoot, absolutePath).split(sep).join('/')
          return CSS_VIRTUAL_PREFIX + path + CSS_VIRTUAL_SUFFIX
        },
        async load(virtualId) {
          if (!virtualId.startsWith(CSS_VIRTUAL_PREFIX)) return null
          const path = virtualId.slice(CSS_VIRTUAL_PREFIX.length, -CSS_VIRTUAL_SUFFIX.length)
          // Keep checkout paths out of generated module comments while watching the real file.
          const absolutePath = resolvePath(packageRoot, path)
          this.addWatchFile(absolutePath)
          const source = await readFile(absolutePath)
          const { code, exports: cssExports } = transform({
            filename: path,
            code: source,
            cssModules: { pattern: '[hash]_[local]' },
            minify: true,
          })
          const classMap: Record<string, string> = {}
          const exportEntries = Object.entries(cssExports ?? {}).sort(([left], [right]) =>
            left < right ? -1 : left > right ? 1 : 0,
          )
          for (const [local, exp] of exportEntries) classMap[local] = exp.name
          styles.set(virtualId, { path, text: code.toString() })
          return `export default ${JSON.stringify(classMap)};`
        },
      },
    ],
    outputOptions: {
      entryFileNames: 'client.js',
      banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(manifest.name)}, factory: (require) => {`,
      footer: (chunk) => {
        const resources = Object.keys(chunk.modules).flatMap((id) => {
          const style = styles.get(id)
          return style ? [`${JSON.stringify(style.path)}: { text: () => ${JSON.stringify(style.text)} }`] : []
        })
        return `return module.exports; }, meta: () => ({ stylesheets: {${resources.join(',')}} }) });`
      },
      intro: scannerNotice + 'var module = { exports: {} }; var exports = module.exports;',
    },
  },
])
