import ts from 'typescript'
import { PLATFORM_EXTERNALS } from './dsh-platform-snapshot.ts'

/** Inspect exported literal lists without loading the browser shell or executing the checkout. */
export function verifyPlatformSource(text: string): void {
  const source = ts.createSourceFile('platform.ts', text, ts.ScriptTarget.Latest)
  const constants = source.statements
    .filter(ts.isVariableStatement)
    .filter(
      (statement) =>
        statement.declarationList.flags & ts.NodeFlags.Const &&
        statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword),
    )
    .flatMap((statement) => statement.declarationList.declarations)

  function strings(name: string) {
    const matches = constants.filter((item) => ts.isIdentifier(item.name) && item.name.text === name)
    let value = matches[0]?.initializer
    while (
      value &&
      (ts.isAsExpression(value) || ts.isSatisfiesExpression(value) || ts.isParenthesizedExpression(value))
    )
      value = value.expression
    if (matches.length !== 1 || !value || !ts.isArrayLiteralExpression(value))
      throw new Error(`Expected one exported literal array for ${name}`)
    return value.elements.map((entry) => {
      if (!ts.isStringLiteralLike(entry)) throw new Error(`Expected only string literals in ${name}`)
      return entry.text
    })
  }

  const rows = [...strings('PLATFORM_MODULES'), ...strings('PRELOADED_CLIENT_EXTERNALS')]
  const actual = new Set(rows)
  if (actual.size !== rows.length || new Set(PLATFORM_EXTERNALS).size !== PLATFORM_EXTERNALS.length)
    throw new Error('Duplicate DSH platform module')
  const missing = PLATFORM_EXTERNALS.filter((name) => !actual.has(name))
  const extra = rows.filter((name) => !PLATFORM_EXTERNALS.includes(name))
  if (missing.length || extra.length)
    throw new Error(
      `DSH platform snapshot drift: removed-by-host=${JSON.stringify(missing)} missing-from-snapshot=${JSON.stringify(extra)}`,
    )
}
