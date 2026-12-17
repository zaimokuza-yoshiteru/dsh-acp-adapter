import { expect, it } from 'vitest'
import { PLATFORM_EXTERNALS } from '../../scripts/dsh-platform-snapshot.ts'
import { verifyPlatformSource } from '../../scripts/dsh-platform-source.ts'

const [first, ...rest] = PLATFORM_EXTERNALS
const preloaded = `export const PRELOADED_CLIENT_EXTERNALS = ${JSON.stringify(rest)} as const`

it('reads only top-level exported platform literals and ignores comments without executing the module', () => {
  verifyPlatformSource(`
    // export const PLATFORM_MODULES = ['decoy'] as const
    throw new Error('must never run')
    export const PLATFORM_MODULES: readonly string[] = (
      [/* 'not a module' */ '${first}',] as const
    ) satisfies readonly string[]
    ${preloaded}
  `)
})

it('rejects ambiguous, computed and changed platform lists', () => {
  const check = (expression: string) =>
    verifyPlatformSource(`export const PLATFORM_MODULES = ${expression}\n${preloaded}`)
  expect(() => verifyPlatformSource(preloaded)).toThrow('PLATFORM_MODULES')
  expect(() => check(`['${first}']\n${preloaded}`)).toThrow('PRELOADED_CLIENT_EXTERNALS')
  expect(() => check(`['${first}', ...dynamic]`)).toThrow('string literals')
  expect(() => check(`['${first}', '${first}']`)).toThrow('Duplicate')
  expect(() => check("['new-module']")).toThrow(/removed-by-host=.*missing-from-snapshot=.*new-module/)
})
