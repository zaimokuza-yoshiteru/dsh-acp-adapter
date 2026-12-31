import { commandField, singleTargetPathKeys } from './operation-fields.ts'
import { isSensitiveActivityField, redactSecretText } from './redaction.ts'

/** Fields a user can inspect in review history. Commands are display text and are never executable input. */
export interface AcpReviewOperationDetail {
  readonly command?: string
  readonly argv?: readonly string[]
  readonly paths?: readonly string[]
}

const hidden = '<redacted>'
const maxField = 4096
const maxArgs = 32
const maxPaths = 8
const maxArgument = 256
const maxCommand = 1024
const maxListChars = 2048
const control = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu
const url = /\b[a-z][a-z\d+.-]*:\/\/(?:<redacted(?:-[\w-]+)?>|[^\s'"`<>])+/giu
const sensitiveLabel =
  /(?:token|secret|passw(?:or)?d|api[_-]?key|authorization|credentials?|cookies?|private[_-]?key)/iu
const privateMaterial = /-----BEGIN [^-\r\n]*PRIVATE KEY-----|\b(?:data|blob):[^\s]+/iu
const payloadOption =
  /^--(?:headers?|proxy-header|user|proxy-user|oauth2-bearer|cookies?|cookie-jar|data(?:-[a-z]+)?|json|form(?:-string)?|post-data|prompt|instructions?|system(?:-prompt)?|content|body|patch|input|message|eval|script|code)$/iu
const shortPayload = /^-(?:H|u|U|b|d|F)/u
const shellWords = /(?:[^\s"'\\]+|'[^']*'|"(?:\\.|[^"\\])*"|\\.)+/guy

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

/** Keep the remote host. A URL path, signed query, fragment or userinfo can each contain credentials. */
function publicText(value: string): string {
  if (privateMaterial.test(value)) return hidden
  return redactSecretText(
    value.replace(url, (address) => {
      try {
        const target = new URL(address)
        return target.protocol + '//' + target.host
      } catch {
        return hidden
      }
    }),
  ).replace(control, ' ')
}

function quotedValue(value: string): string {
  const first = value[0]
  return (first === '"' || first === "'") && first === value.at(-1) ? value.slice(1, -1) : value
}

function hidesNext(flag: string): boolean {
  return (flag.startsWith('-') && isSensitiveActivityField(flag, undefined)) || payloadOption.test(flag)
}

/** Work on argument boundaries first. A credential passed as the next argument may have no identifying prefix. */
function displayedArgs(args: readonly string[], depth: number): string[] {
  const result: string[] = []
  const programs = args.map((arg) =>
    arg.length > maxField
      ? undefined
      : quotedValue(arg)
          .split(/[\\/]/u)
          .at(-1)
          ?.replace(/\.exe$/iu, '')
          .toLowerCase(),
  )
  const httpClient = programs.some((name) => name && ['curl', 'wget', 'http', 'https'].includes(name))
  const shell = programs.some((name) => name && ['sh', 'bash', 'zsh', 'dash', 'ksh'].includes(name))
  const mkdir = programs.includes('mkdir')
  const interpreter = programs.some(
    (name) => name && /^(?:node|bun|ruby|perl|python[.\d]*|pwsh|powershell)$/u.test(name),
  )
  let next: 'hide' | 'shell' | undefined
  let hidesRest = false
  for (const [i, arg] of args.entries()) {
    if (hidesRest || next) {
      if (next === 'hide' && quotedValue(arg).startsWith('-')) hidesRest = true
      const nested = next === 'shell' && depth === 0 ? commandText(quotedValue(arg), depth + 1) : undefined
      const quoted = quotedValue(arg) !== arg
      result.push(nested && nested.length <= maxArgument ? (quoted ? arg[0] + nested + arg[0] : nested) : hidden)
      next = undefined
      continue
    }
    if (arg.length > maxArgument || privateMaterial.test(arg)) {
      result.push(hidden)
      continue
    }
    const word = quotedValue(arg)
    const equals = word.indexOf('=')
    const flag = equals < 0 ? word : word.slice(0, equals)
    if (
      /^(?:echo|printf|write-output|write-host|devin|claude|codex|gemini|opencode|awk|sed|sqlite3|jq|yq)$/u.test(
        programs[i] ?? '',
      )
    )
      hidesRest = true
    if (
      /^(?:bearer|basic|(?:[\w.-]*(?:token|secret|password|authorization|cookie|api[-_]?key)[\w.-]*):)$/iu.test(word)
    ) {
      result.push(word)
      next = 'hide'
      continue
    }
    if (shell && /^-[a-z]*c$/iu.test(word)) {
      result.push(word)
      next = 'shell'
      continue
    }
    if (
      /^-(?:e|c|command|encodedcommand|file)$/iu.test(word) ||
      ['-H', '-u', '-U', '-m'].includes(word) ||
      (word === '-p' && !mkdir)
    ) {
      result.push(word)
      next = 'hide'
      continue
    }
    if (interpreter && /^-[ec].+/iu.test(word)) {
      result.push(hidden)
      continue
    }
    // The name of an environment override is sufficient evidence for history; its value is private.
    if ((equals >= 0 && /^[a-z_][\w.]*$/iu.test(flag)) || hidesNext(flag)) {
      const name = /^[\w.-]{1,64}$/u.test(flag) ? flag : hidden
      if (name === hidden) hidesRest = true
      result.push(equals < 0 ? name : name + '=' + hidden)
      if (equals < 0) next = 'hide'
    } else if (httpClient && shortPayload.test(word)) {
      result.push(word.slice(0, 2) + (word.length > 2 ? hidden : ''))
      if (word.length === 2) next = 'hide'
    } else if (sensitiveLabel.test(word) && /[:=]/u.test(word)) {
      result.push(hidden)
    } else if (httpClient && /^-[a-z]*[HudFbU]/iu.test(word)) {
      result.push(hidden)
      next = 'hide'
    } else {
      result.push(displayText(arg, maxArgument) ?? '')
    }
  }
  return result
}

/** A conservative lexer for display only. Omit ambiguous quoting, substitutions, scripts and here-documents. */
function commandText(value: unknown, depth = 0): string | undefined {
  if (typeof value !== 'string' || !value.trim() || value.length > maxField) return undefined
  const line = value.trim()
  if (/[\r\n`;&|<>]|\$\(/u.test(line.replaceAll(hidden, '')) || privateMaterial.test(line)) return undefined
  const words: string[] = []
  let i = 0
  while (i < line.length) {
    if (/\s/u.test(line[i]!)) {
      i++
      continue
    }
    shellWords.lastIndex = i
    const match = shellWords.exec(line)
    if (!match || words.length >= maxArgs) return undefined
    // Shell concatenation or escapes can hide a credential flag or the program name (cu"rl", --to\\ken).
    // Permit an ordinary quoted argument or assignment without trying to interpret a shell program.
    const token = match[0]
    const literal = /^(?:[\w.-]+=)?(?:'[^']*'|"[^"\\]*")$/u.test(token)
    if (/['"\\]/u.test(token) && !literal) return undefined
    words.push(token)
    i = shellWords.lastIndex
  }
  const command = displayedArgs(words, depth).join(' ')
  return command.length <= maxCommand ? command : undefined
}

/** Model explanations and old records are untrusted. Stop at an embedded assignment/credential option rather
 * than persisting quoted tails, folded headers, or the remainder of a script under an unfamiliar quoting style. */
function displayText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string' || !value.trim() || value.length > maxField) return undefined
  if (privateMaterial.test(value)) return hidden
  const redacted = publicText(value)
    .replace(
      /(?:\b[a-z_][\w.]*\s*=|(?:^|\s)--[\w-]*(?:token|secret|password|passwd|api[-_]?key|authorization|credential|cookie|private[-_]?key)[\w-]*\b|(?:^|\s)(?:-[HudFbUep]|--(?:prompt|headers?|user|form|data|json|content|body|message|eval|script|code))(?=\s|=)|\b(?:bearer|basic)\s+|(?:密码|口令|密钥|令牌)\s*[:：是为=]|\b(?:authorization|cookie|x-api-key|password|passwd|secret|credentials?|api[-_]?key|token)(?:\s*[:=]|\s+(?:is|equals)\s+))[\s\S]*/iu,
      hidden,
    )
    .trim()
  return redacted.length > maxLength ? redacted.slice(0, maxLength - 1) + '…' : redacted || undefined
}

export function safeReviewExplanation(value: unknown): string | undefined {
  return displayText(value, 300)
}

function pathsOf(values: readonly unknown[]): string[] {
  const paths = new Set<string>()
  let length = 0
  for (const item of values) {
    if (typeof item !== 'string' || !item.trim() || item.length > 512 || /[\r\n]/u.test(item)) continue
    const path = displayText(item, 512)
    if (path && !paths.has(path)) {
      if (length + path.length > maxListChars) break
      paths.add(path)
      length += path.length
    }
    if (paths.size === maxPaths) break
  }
  return [...paths]
}

/** Apply the same allowlist before persistence, when reading an older row and when displaying remote data. */
export function readReviewOperationDetail(input: unknown): AcpReviewOperationDetail | undefined {
  const value = object(input)
  if (!value) return undefined
  const command = commandText(value.command)
  const raw = value.argv
  let displayed: string[] | undefined
  if (
    Array.isArray(raw) &&
    raw.length &&
    raw.length <= maxArgs &&
    Array.from(raw).every((arg) => typeof arg === 'string') &&
    !!raw[0].trim()
  ) {
    // Some records store only options in argv and carry the executable in command.
    if (command && /^[\w.\\/:+-]+$/u.test(command) && command !== raw[0])
      displayed = displayedArgs([command, ...raw], 0).slice(1)
    else if (!value.command || (command && command.split(/\s/u, 1)[0] === raw[0])) displayed = displayedArgs(raw, 0)
  }
  const argv = displayed && displayed.join('').length <= maxListChars ? displayed : undefined
  const paths = Array.isArray(value.paths) ? pathsOf(value.paths.slice(0, maxPaths)) : []
  if (!command && !argv?.length && !paths.length) return undefined
  return { ...(command && { command }), ...(argv?.length && { argv }), ...(paths.length > 0 && { paths }) }
}

export function isCommandName(name: unknown): boolean {
  return typeof name === 'string' && /^(?:bash|pwsh|shell|exec|run_command)$/iu.test(name)
}

/** Only use a native command name when the peer omitted its operation kind. */
export function isCommandOperation(kind: unknown, name: unknown): boolean {
  return kind === 'execute' || (kind == null && isCommandName(name))
}

export function reviewOperationDetail(toolCall: unknown, profile?: string): AcpReviewOperationDetail | undefined {
  const call = object(toolCall)
  if (!call) return undefined
  const raw = call.rawInput
  const input = object(raw)
  const execute = isCommandOperation(call.kind, call.name)
  const executable = execute ? commandField(input, profile) : undefined
  const withArgs =
    typeof executable === 'string' &&
    /^[^\s]+$/u.test(executable) &&
    Array.isArray(input?.args) &&
    input.args.length < maxArgs
      ? [executable, ...input.args]
      : undefined
  const rawPath = (call.kind === 'delete' || call.kind === 'read') && typeof raw === 'string' ? raw : undefined
  const paths: unknown[] = [rawPath]
  for (const key of [...singleTargetPathKeys, 'source_path', 'destination_path']) paths.push(input?.[key])
  if (call.kind === 'move') for (const key of ['source', 'destination', 'from', 'to']) paths.push(input?.[key])
  if (Array.isArray(call.locations)) for (const loc of call.locations.slice(0, maxPaths)) paths.push(object(loc)?.path)
  if (Array.isArray(call.content))
    for (const item of call.content.slice(0, maxPaths))
      if (object(item)?.type === 'diff') paths.push(object(item)?.path)
  return readReviewOperationDetail({
    ...(execute && {
      command: typeof raw === 'string' ? raw : executable,
      argv: Array.isArray(raw) ? raw : (input?.argv ?? withArgs),
    }),
    paths: pathsOf(paths),
  })
}
