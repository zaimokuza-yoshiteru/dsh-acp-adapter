import { readFileSync } from 'node:fs'
import { parse } from 'yaml'

export function loadWorkflow(file: string) {
  const path = /\.ya?ml$/.test(file) ? file : file + '.yml'
  return parse(readFileSync(new URL(`../../.github/workflows/${path}`, import.meta.url), 'utf8'))
}
