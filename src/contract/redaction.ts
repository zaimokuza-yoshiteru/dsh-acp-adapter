/** Shared redaction for process diagnostics and ACP activity detail. */
import { CredentialScanner } from '@deepseek-ai/dsh-util-text-secrets'

const scanner = new CredentialScanner()

// DSH recognizes provider formats even in unlabelled prose. Keep the stricter
// argument, field and signed URL rules below, including their stable labels.
function maskKnownFormats(text: string): string {
  let offset = 0
  let output = ''
  try {
    while (scanner.find(text, offset)) {
      output += text.slice(offset, scanner.start) + '<redacted>'
      offset = scanner.end
    }
    return offset ? output + text.slice(offset) : text
  } finally {
    // The scanner memoizes its most recent input. Never retain diagnostics.
    scanner.find('', 0)
  }
}

const JWT = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g
const GITHUB = /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}/g
const OPENAI = /\bsk-[A-Za-z0-9_-]{16,}/g
const BEARER = /\bBearer[ \t]+[A-Za-z0-9._~+/=-]{8,}/gi
const BASIC = /\bBasic[ \t]+[A-Za-z0-9+/=]{4,}/gi
const AWS_ACCESS_KEY_ID = /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g
const SLACK = /\bxox[bparsce]-[A-Za-z0-9-]{16,}\b/g
const GOOGLE_API_KEY = /\bAIza[0-9A-Za-z_-]{35}\b/g
const GOOGLE_CLIENT_SECRET = /\bGOCSPX-[A-Za-z0-9_-]{20,}\b/g
const PEM_PRIVATE_KEY = /-----BEGIN ([A-Z0-9 ]{0,40}PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g
export function maskPrivateKeyBlocks(value: string): string {
  return value.replace(PEM_PRIVATE_KEY, '<redacted-private-key>')
}
// Remove authority credentials and signed query values, preserving the rest of the URL.
const URL_USERINFO = /(:\/\/)[^\s\\/?#<>"`]+@/g
const SIGNED_QUERY = /([?&](?:sig|(?:x-amz-|x-goog-)?signature)=)[^&#\s"'`<>\\]+/gi
// Match complete credential options, not flags such as --max-tokens or --tokenizer.
const KEY_NAME = /(?:api|private|access|auth|secret|session|signing|client|subscription|storage[_-]?account)[_-]?key/
const CREDENTIAL_OPTION = new RegExp(
  `--(?:(?:(?:access|api|auth|bearer|refresh|session)[_-]?)?token|${KEY_NAME.source}|password|passwd|(?:client[_-]?)?secret)`,
)
const CREDENTIAL_FLAG = new RegExp(`^${CREDENTIAL_OPTION.source}$`, 'i')
const SENSITIVE_FIELD = new RegExp(
  `(?:token|secret|password|passwd|authorization|${KEY_NAME.source}|cookie|credential)`,
  'i',
)
const NUMERIC_USAGE_FIELDS = new Set([
  'inputtokens',
  'outputtokens',
  'totaltokens',
  'cachereadtokens',
  'cachewritetokens',
  'input_tokens',
  'output_tokens',
  'total_tokens',
  'cache_read_tokens',
  'cache_write_tokens',
])
// Test the name once before consuming it. Two greedy runs surrounding a
// repeated word like "token" have many equivalent splits on long log lines.
const USAGE_NAME = [...NUMERIC_USAGE_FIELDS].join('|')
const USAGE_ARGUMENT = new RegExp(`^(?:${USAGE_NAME})=\\d+(?:,(?:${USAGE_NAME})=\\d+)*$`, 'i')

/** The audit pass also sees CLI options and groups of comma-separated counters. */
export function isPublicTokenArgument(value: string): boolean {
  return USAGE_ARGUMENT.test(value) || /^(?:(?:--)?(?:max-tokens|token-count)=\d+|--tokenizer=[\w.-]+)$/i.test(value)
}

const USAGE_LINE = new RegExp(String.raw`^[ \t]*(?:${USAGE_NAME})[ \t]*[:=][ \t]*\d+[ \t]*$`, 'i')
const HEADER_FIELD_NAME = String.raw`(?=[\w.-]*${SENSITIVE_FIELD.source})[\w.-]+`
const HEADER_LINE = new RegExp(String.raw`^([ \t]*${HEADER_FIELD_NAME}[ \t]*:)[^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*`, 'gim')
// Adjacent shell fragments form one word, e.g. "--token="value. Stop
// before another argument, a command separator or a JSON delimiter.
const WORD_TAIL =
  /(?:(?![,}\]]\s*(?:["}\],]|$))[^\s"'\\|;&)<>]|\\[^\r\n]|'[^'\r\n]*(?:'|$)|"(?:[^"\\\r\n]|\\[^\r\n])*(?:"|$))*/
const QUOTED_HEADER = new RegExp(
  String.raw`(?<!\\)(["'])(${HEADER_FIELD_NAME}[ \t]*[:=])(?:\\[^\r\n]|(?!\1)[^\\\r\n])*(\1|$)${WORD_TAIL.source}`,
  'gim',
)
const ESCAPED_HEADER = new RegExp(String.raw`(\\["'])(${HEADER_FIELD_NAME}[ \t]*:)[^\r\n]*?(\1|$)`, 'gim')
const JSON_HEADER = new RegExp(String.raw`("${HEADER_FIELD_NAME}"\s*:\s*)"(?:\\[\s\S]|[^"\\])*"`, 'gi')
const SENSITIVE_NAME = String.raw`(?=[\w-]*${SENSITIVE_FIELD.source})[\w-]+`
const GROUPED_ASSIGNMENT = new RegExp(String.raw`(?<![\w-])${SENSITIVE_NAME}(["']?)\s*[:=]\s*([\[{])`, 'gi')
// Leave simple assignments and comma-separated usage counters to the
// scalar matcher. Quotes, escapes, lists and shell operators need context.
const COMPOUND_VALUE = /(?=[^\s"'\\|;&]*(?:["'\\`|;]|&&)|[^\s,]*,\S)/
const SHELL_VALUE_PREFIX = new RegExp(
  String.raw`(?:^|[\s;,"'])(?:(?:${CREDENTIAL_OPTION.source}["']?(?:[ \t]+|=))+` +
    String.raw`|(?!(?:${USAGE_NAME})[ \t]*=[ \t]*\d+,[\w-]+=)${SENSITIVE_NAME}[ \t]*=[ \t]*${COMPOUND_VALUE.source})`,
  'gim',
)
// Preserve the command boundary already identified by maskShellValues.
// A bare '&' in a URL still belongs to the value being masked.
const SENSITIVE_ASSIGNMENT = new RegExp(
  String.raw`(?<![\w-])(${SENSITIVE_NAME})(["']?\s*[=:]\s*["']?)(<redacted>(?=&&|[;|])|[^\s"',}{\[]+)`,
  'gi',
)

// A quoted fragment can be part of the value or close an enclosing shell
// command or JSON string. Track the enclosing quote separately so an
// approval still describes what runs after the assignment.
function maskShellValues(text: string): string {
  let offset = 0
  let output = ''
  let outer = ''
  for (const match of text.matchAll(SHELL_VALUE_PREFIX)) {
    if (match.index < offset) continue
    const start = match.index + match[0].length
    for (let i = offset; i < start; i++) {
      const char = text[i]
      if (char === '\\') i++
      else if (char === outer || char === '\n') outer = ''
      else if (!outer && (char === '"' || char === "'")) outer = char
    }
    output += text.slice(offset, start) + '<redacted>'
    let inner = ''
    for (offset = start; offset < text.length; offset++) {
      const char = text[offset]!
      if (char === '\r' || char === '\n') break
      if (char === '\\' && inner !== "'") offset++
      else if (inner) {
        if (char === inner) inner = ''
      } else if ((char === outer && offset > start) || /[\s|;&]/.test(char)) break
      else if (char === '"' || char === "'" || char === '`') inner = char
    }
  }
  return offset ? output + text.slice(offset) : text
}

/** A credential value can span nested objects or lists in a log line.
 * Skip the whole value, including quoted delimiters, before masking scalars.
 * Keep JSON containers valid and consume the rest of an incomplete value. */
function maskGroupedAssignments(text: string): string {
  let offset = 0
  let output = ''
  for (const match of text.matchAll(GROUPED_ASSIGNMENT)) {
    if (match.index < offset) continue
    // A bracket in a CLI option can be literal. Let the shell-word scanner
    // find the end of that argument instead of consuming the next command.
    if (CREDENTIAL_FLAG.test(match[0].split(/[ \t=]/, 1)[0]!)) continue
    const start = match.index + match[0].length - 1
    output += text.slice(offset, start)
    output += match[1] === '"' ? (match[2] === '[' ? '["<redacted>"]' : '{"value":"<redacted>"}') : '<redacted>'
    let depth = 1
    let quote = ''
    for (offset = start + 1; offset < text.length && depth; offset++) {
      const char = text[offset]
      if (char === '\\') offset++
      else if (quote) {
        if (char === quote) quote = ''
      } else if (char === '"' || char === "'") quote = char
      else if (char === '[' || char === '{') depth++
      else if (char === ']' || char === '}') depth--
    }
  }
  return offset ? output + text.slice(offset) : text
}

/** These exact structured counters are public usage metadata, not credentials. */
function isSafeNumericUsageField(key: string, value: unknown): boolean {
  return (
    NUMERIC_USAGE_FIELDS.has(key.toLowerCase()) &&
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0
  )
}

// Only a field name can label a neighbouring value. URLs and command text may also contain "token" or "cookie".
function isSensitiveHeaderName(name: unknown, value: unknown): boolean {
  if (typeof name !== 'string') return false
  const field = name.trim()
  return (
    /^[!#$%&'*+.^_`|~a-zA-Z0-9-]+$/.test(field) && SENSITIVE_FIELD.test(field) && !isSafeNumericUsageField(field, value)
  )
}

export function isSensitiveActivityField(key: string, value: unknown): boolean {
  return SENSITIVE_FIELD.test(key) && !isSafeNumericUsageField(key, value)
}

/** Track header collections during one JSON traversal. Positional arguments can include filenames like "secrets.md". */
export function createSensitiveFieldMatcher() {
  const headerArrays = new WeakSet<unknown[]>()
  return (key: string, value: unknown, parent: unknown): boolean => {
    const inHeaders = Array.isArray(parent) && headerArrays.has(parent)
    if (Array.isArray(value) && (inHeaders || /headers?$/i.test(key))) headerArrays.add(value)
    if (isSensitiveActivityField(key, value)) return true
    if (Array.isArray(parent)) {
      const name = parent[Number(key) - 1]
      if (typeof name === 'string' && CREDENTIAL_FLAG.test(name)) return true
      if (Number(key) % 2 !== 1 || !isSensitiveHeaderName(name, value)) return false
      // Standalone pairs also occur without a containing "headers" property.
      return inHeaders || /^(?:(?:set-)?cookie|(?:proxy-)?authorization|api[_-]?key|x-[a-z0-9_-]+)$/i.test(name.trim())
    }
    if (key !== 'value' || !parent || typeof parent !== 'object') return false
    return (
      ('name' in parent && isSensitiveHeaderName(parent.name, value)) ||
      ('key' in parent && isSensitiveHeaderName(parent.key, value))
    )
  }
}

export function redactSecretText(value: string): string {
  // Mask complete and truncated blocks before a header rule can strip the opening line.
  const headers = maskPrivateKeyBlocks(value)
    .replace(URL_USERINFO, '$1<redacted>@')
    .replace(SIGNED_QUERY, '$1<redacted>')
    .replace(JSON_HEADER, '$1"<redacted>"')
    .replace(ESCAPED_HEADER, '$1$2 <redacted>$3')
    .replace(QUOTED_HEADER, (match, open: string, field: string, close: string, offset: number, text: string) => {
      if (close && USAGE_LINE.test(match.slice(1, -1))) return match
      if (field.endsWith(':')) return open + field + ' <redacted>' + close
      // A shell command after -c can start with an environment assignment.
      // Mask the individual value below so the reviewer still sees the operation.
      if (/(?:^|\s)(?:-[a-z]*c[a-z]*|--command)\s+(?:--\s+)?$/i.test(text.slice(Math.max(0, offset - 64), offset)))
        return match
      return open + field + '<redacted>' + close
    })
  const grouped = maskGroupedAssignments(headers).replace(HEADER_LINE, (line, field: string) =>
    USAGE_LINE.test(line) ? line : field + ' <redacted>',
  )
  const masked = maskShellValues(grouped)
    .replace(JWT, '<redacted-jwt>')
    .replace(GITHUB, '<redacted-token>')
    .replace(OPENAI, '<redacted-token>')
    .replace(AWS_ACCESS_KEY_ID, '<redacted-aws-key>')
    .replace(SLACK, '<redacted-slack-token>')
    .replace(GOOGLE_API_KEY, '<redacted-google-key>')
    .replace(GOOGLE_CLIENT_SECRET, '<redacted-google-secret>')
    .replace(BEARER, 'Bearer <redacted>')
    .replace(BASIC, 'Basic <redacted>')
    .replace(SENSITIVE_ASSIGNMENT, (match, key: string, separator: string, secret: string) => {
      if (secret === '<redacted>\\') return match
      if (NUMERIC_USAGE_FIELDS.has(key.toLowerCase()) && /^\d+$/.test(secret)) return match
      if (isPublicTokenArgument(match)) return match
      if (/^"\s*:\s*$/.test(separator)) return `${key}${separator}"<redacted>"`
      return `${key}${separator}<redacted>`
    })
  return maskKnownFormats(masked)
}
