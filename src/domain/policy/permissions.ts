/** Native ACP permission bridge through DSH's user-question surface. */
import { randomUUID } from 'node:crypto'
import { Buffer } from 'node:buffer'
import type * as acp from '@agentclientprotocol/sdk'
import {
  readExternalPolicyDecision,
  type AcpElicitationPolicyRequest,
  type AcpExternalPolicyDecision,
  type AcpExternalPolicyExplanation,
  type AcpExternalPolicyRequest,
} from '../../contract/permission-policy.ts'
import { devinChangesPermissionMode } from '../../contract/devin-review.ts'
import {
  commandField,
  commandKeysFor,
  displayCommandKeys,
  singleTargetPathKeys,
} from '../../contract/operation-fields.ts'
import {
  antigravityMcpDispatch,
  nativeAntigravityPermission,
  antigravityEscalated,
  antigravityPathConflict,
  isAntigravityInteractionCall,
} from '../../agents/antigravity.ts'
import { automaticOnceOption, reviewPermissionRisk, type PermissionRiskReviewer } from './permission-review.ts'
import type {
  AcpNativeQuestionUnavailable,
  AcpNativeUserQuestionService,
  AcpPermissionQuestionService,
} from './elicitation.ts'
import { permissionQuestionTranslation, type AcpQuestionText } from '../../contract/permission-question.ts'
import { permissionCopy, type PermissionCopy } from './permission-copy.ts'
import { redactActivityValue } from '../observability/redaction.ts'
import { permissionOperation, type PermissionOperation } from './permission-operation.ts'
import {
  ACP_PERMISSION_AUDIT_KIND,
  createPermissionAskedAudit,
  createPermissionDecidedAudit,
  redactSecretText,
  type AcpPermissionAuditData,
  type AcpPermissionDecidedAuditData,
  type AcpPermissionPresentation,
} from './events.ts'

export type { AcpApprovalOutcome } from './events.ts'
const ACP_PERMISSION_OPTIONS_MAX = 128
const ACP_PERMISSION_ID_MAX_BYTES = 512

const dshTeamPresentation = Symbol('dsh-team-permission-presentation')
interface DshTeamPermissionPresentation {
  readonly tool: 'subagent' | 'subagent_fork' | 'subagent_oar' | 'send_message'
  readonly workspace?: string
}

/**
 * Only the live DSH bridge may attach this presentation hint after resolving
 * its own tool definition. Wire metadata and cached display names cannot forge
 * the symbol. It grants no authority and is deliberately absent from JSON.
 */
export function withDshTeamPermissionPresentation<T extends acp.ToolCallUpdate>(
  call: T,
  presentation: DshTeamPermissionPresentation,
): T {
  return Object.defineProperty({ ...call }, dshTeamPresentation, { value: Object.freeze({ ...presentation }) })
}

export interface AcpPermissionAuditRecord {
  readonly kind: typeof ACP_PERMISSION_AUDIT_KIND
  readonly time: number
  readonly data: Exclude<AcpPermissionAuditData, { phase: 'bridge' | 'pre-tool' | 'codebuddy-review' }>
}
export interface AcpPermissionAuditChannel {
  append(record: AcpPermissionAuditRecord): Promise<void>
}
export type AcpNativeQuestionProfile = 'antigravity'
/** The Host boundary validates the live Agent before entering the public policy service. */
export interface AcpExternalPermissionPolicyRequest extends Omit<AcpExternalPolicyRequest, 'agent'> {
  readonly agent: unknown
}
/** Private absence of an answerer; a public policy returning null is malformed. */
export const NO_EXTERNAL_POLICY = Symbol('no-external-approval-policy')
export interface AcpNativeApprovalService {
  evaluateElicitation?(
    request: Omit<AcpElicitationPolicyRequest, 'agent'> & { readonly agent: unknown },
  ): Promise<AcpExternalPolicyDecision | typeof NO_EXTERNAL_POLICY>
  evaluateExternal?(
    request: AcpExternalPermissionPolicyRequest,
  ): Promise<AcpExternalPolicyDecision | typeof NO_EXTERNAL_POLICY>
  evaluateBinary?(
    request: AcpExternalPermissionPolicyRequest,
  ): Promise<AcpExternalPolicyDecision | typeof NO_EXTERNAL_POLICY>
  request(req: {
    /** Local identity of this ACP request, distinct from the Agent's reusable tool call id. */
    readonly requestId?: string
    readonly agent: unknown
    readonly toolName: string
    readonly callId?: unknown
    readonly reason?: string
    readonly displayReason?: { readonly en: string; readonly zh: string }
    readonly signal?: AbortSignal
    /** Tool input at the approval boundary, after runtime normalization; absent when not supplied here. */
    readonly toolArgs?: unknown
    /** Recognized string command from execute input at this boundary; absent for other or unrecognized inputs. */
    readonly commandLine?: string
  }): Promise<'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'>
}
/** Ephemeral context for an independently admitted prompt on the same ACP connection. */
export interface AcpPermissionFeedback {
  readonly text: string
  readonly unattended?: true
  readonly isCurrentOwner: () => boolean
  /** An AI refusal must survive all delivery guards before its explanation becomes prompt context. */
  readonly selectedOptionId?: string
}
/** Only the executing DSH suite's parser can supply a patch target. */
export interface AcpPatchTarget {
  readonly kind: 'add' | 'update' | 'delete'
  readonly path: string
  readonly moveTo?: string
}
export interface AcpNativePermissionBridgeDeps {
  readonly isUnattended?: () => boolean
  readonly patchTargets?: readonly AcpPatchTarget[]
  readonly verifiedToolName?: string
  readonly transportKind?: acp.ToolCallUpdate['kind']
  readonly onPolicyDenial?: (feedback: AcpPermissionFeedback) => void
  /** Local elicitation can also use the approval card, but its synthetic choices are not an ACP request. */
  readonly syntheticApproval?: boolean
  readonly userQuestions?: AcpNativeUserQuestionService
  /** External permission-only presentation; ordinary interaction calls keep their native owner. */
  readonly permissionQuestions?: AcpPermissionQuestionService
  readonly approval?: AcpNativeApprovalService
  readonly nativeQuestionProfile?: AcpNativeQuestionProfile
  /** Resolved by the adapter runtime, never from Agent-supplied metadata. */
  readonly permissionProfile?: string | undefined
  readonly riskReviewer?: PermissionRiskReviewer
  /** The Host user explicitly chose to answer this class of DSH tool requests. */
  readonly humanReviewOnly?: true | 'review-unavailable' | 'review-model-unavailable'
  readonly getAgent: () => unknown
  /** Applies until the answer returns. Historical refusal feedback follows the Session owner. */
  readonly requestCurrent?: () => boolean
  readonly locale?: string
  readonly log?: (message: string) => void
  readonly onUnavailable?: (issue: AcpNativeQuestionUnavailable) => void | Promise<void>
  readonly audit?: AcpPermissionAuditChannel
  readonly now?: () => number
}

// Only the policy owner can withdraw an audited selection or recheck its owner and reviewer.
type PendingPermissionResponse = acp.RequestPermissionResponse & {
  withdraw?: () => Promise<unknown>
  reviewCurrent?: () => boolean
}

export function confirmPermissionResponse(
  response: PendingPermissionResponse,
  current?: () => boolean,
  delivered?: () => void,
): boolean {
  try {
    if ((current && !current()) || response.reviewCurrent?.() === false) return false
    delivered?.()
    return true
  } catch (error) {
    // A failed check must withdraw the decision even before the caller receives it.
    if (response.outcome.outcome === 'selected') void discardPermissionResponse(response).catch(() => {})
    throw error
  }
}

export async function discardPermissionResponse(
  response: PendingPermissionResponse,
): Promise<acp.RequestPermissionResponse> {
  await response.withdraw?.()
  return cancelled()
}

function cancelled(): acp.RequestPermissionResponse {
  return { outcome: { outcome: 'cancelled' } }
}
function assertBounds(toolCallId: string, options: readonly acp.PermissionOption[]): void {
  if (Buffer.byteLength(toolCallId, 'utf8') > ACP_PERMISSION_ID_MAX_BYTES)
    throw new Error('toolCallId exceeds ACP permission identity limit')
  if (options.length > ACP_PERMISSION_OPTIONS_MAX) throw new Error('ACP permission option count exceeds limit')
  const ids = new Set<string>()
  for (const option of options) {
    if (option.optionId.length === 0 || ids.has(option.optionId))
      throw new Error('ACP permission optionId is empty or duplicated')
    if (Buffer.byteLength(option.optionId, 'utf8') > ACP_PERMISSION_ID_MAX_BYTES)
      throw new Error('optionId exceeds ACP permission identity limit')
    ids.add(option.optionId)
  }
}

/** Reject this request only when its wire options unambiguously identify a one-time denial. */
export function rejectPermissionOnce(request: acp.RequestPermissionRequest): acp.RequestPermissionResponse {
  try {
    assertBounds(request.toolCall.toolCallId, request.options)
  } catch {
    return cancelled()
  }
  const rejects = request.options.filter((option) => option.kind === 'reject_once')
  return rejects.length === 1 ? { outcome: { outcome: 'selected', optionId: rejects[0]!.optionId } } : cancelled()
}

function safeText(value: string, max = 180): string {
  const clean = redactSecretText(value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`
}
/**
 * Keep the operation the user is approving complete while preventing control
 * characters (notably terminal escape sequences) from acting on the native
 * question surface. Unlike audit summaries, approval text must not redact or
 * truncate command arguments: doing either would make the displayed operation
 * differ from the one the Agent asked to execute.
 */
function visibleCommand(value: string): string {
  return value.replace(/[\r\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, (character) => {
    const code = character.charCodeAt(0)
    return `\\x${code.toString(16).padStart(2, '0')}`
  })
}
function commandText(raw: unknown, profile?: string): string | undefined {
  return typeof raw === 'string' ? raw : commandField(recordValue(raw), profile)
}
export function commandOf(tool: acp.RequestPermissionRequest['toolCall']): string | undefined {
  return commandText(tool.rawInput)
}
/** Preserve argument boundaries without creating a shell command for the native approval policy. */
export function commandArgumentsOf(raw: unknown): string[] | undefined {
  const argv = Array.isArray(raw) ? raw : recordValue(raw)?.argv
  return Array.isArray(argv) &&
    typeof argv[0] === 'string' &&
    argv[0].trim().length > 0 &&
    argv.every((v) => typeof v === 'string')
    ? argv
    : undefined
}

function displayedCommand(tool: acp.RequestPermissionRequest['toolCall'], copy: PermissionCopy, profile?: string) {
  if (tool.kind !== 'execute') return
  const keys = commandKeysFor(profile)
  const command = commandText(tool.rawInput, profile)
  const input = recordValue(tool.rawInput)
  if (command !== undefined)
    return { label: copy.command, value: command, key: keys.find((key) => input?.[key] === command) }
  const argv = commandArgumentsOf(tool.rawInput)
  if (argv) return { label: copy.commandArguments, value: JSON.stringify(argv), key: 'argv' }
}

function markdownCodeBlock(value: string): string {
  let longestFence = 0
  for (const match of value.matchAll(/`+/g)) longestFence = Math.max(longestFence, match[0].length)
  const fence = '`'.repeat(Math.max(3, longestFence + 1))
  return `${fence}\n${value}\n${fence}`
}
function recordValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}
/** Keep both input and target facts; neither is a replacement for the other. */
function permissionInputDetail(
  tool: acp.RequestPermissionRequest['toolCall'],
  command: ReturnType<typeof displayedCommand>,
): string | undefined {
  let input = tool.rawInput
  if (command !== undefined) {
    const record = recordValue(input)
    if (record === undefined)
      input = undefined // The complete string or argument array is displayed separately.
    else {
      const remaining = Object.fromEntries(Object.entries(record).filter(([key]) => key !== command.key))
      input = Object.keys(remaining).length === 0 ? undefined : remaining
    }
  }
  const details =
    tool.locations === undefined
      ? input
      : input === undefined
        ? tool.locations
        : { rawInput: input, locations: tool.locations }
  if (details === undefined) return undefined
  return visibleCommand(typeof details === 'string' ? details : JSON.stringify(details, null, 2))
}
function permissionQuestionDetail(
  tool: acp.RequestPermissionRequest['toolCall'],
  copy: PermissionCopy,
  profile?: string,
): string | undefined {
  const parts: string[] = []
  const command = displayedCommand(tool, copy, profile)
  if (tool.kind === 'execute') {
    parts.push(
      command === undefined
        ? copy.unknownCommand
        : `${command.label}:\n\n${markdownCodeBlock(visibleCommand(command.value))}`,
    )
  }
  const detail = permissionInputDetail(tool, command)
  if (detail !== undefined) parts.push(`${copy.details}:\n\n${markdownCodeBlock(detail)}`)
  return parts.length === 0 ? undefined : parts.join('\n\n')
}
/** Shorten only a literal prefix of the displayed working directory. Never resolve a link or "..". */
function approvalPath(path: string, directory: unknown): string {
  if (typeof directory !== 'string' || directory.length < 2) return path
  const separator = /^[A-Za-z]:\\/.test(directory) ? '\\' : directory.startsWith('/') ? '/' : undefined
  if (
    !separator ||
    path.startsWith('//') ||
    (separator === '/' ? path.includes('\\') : path.includes('/')) ||
    /(?:^|[/\\])\.{1,2}(?:[/\\]|$)/.test(path)
  )
    return path
  const prefix = directory.endsWith(separator) ? directory : directory + separator
  const relative = path.slice(prefix.length)
  return path.startsWith(prefix) && relative && !relative.startsWith(separator) ? '.' + separator + relative : path
}

/** Recognize file and mode directives before shortening a patch. An unknown format stays visible verbatim. */
function patchScope(patch: string): readonly string[] | undefined {
  const scope = new Set<string>()
  const lines = patch.split(/\r?\n/)
  const applyPatch = lines[0] === '*** Begin Patch'
  let inGitHunk = false
  for (const line of lines) {
    if (line.startsWith('diff --git ')) inGitHunk = false
    if (line.startsWith('@@')) inGitHunk = true
    const directive = applyPatch
      ? /^\*\*\* (?:Add File|Update File|Delete File|Move to): \S/.test(line)
      : /^(?:diff --git |(?:rename|copy) (?:from|to) |(?:old|new|new file|deleted file) mode )\S/.test(line) ||
        ((!inGitHunk || !patch.startsWith('diff --git ')) && /^(?:---|\+\+\+) \S/.test(line))
    if (directive) {
      scope.add(line)
    } else if (!(
      line === '' ||
      /^[+ -]|^@@/.test(line) ||
      /^\*\*\* (?:Begin Patch|End Patch|End of File)$/.test(line) ||
      line === '\\ No newline at end of file' ||
      /^index [a-f\d]+\.\.[a-f\d]+(?: [0-7]{6})?$/i.test(line) ||
      /^(?:dis)?similarity index \d+%$/.test(line)
    ))
      return undefined
  }
  return [...scope]
}

function fileOperation(name: string | null | undefined, copy: PermissionCopy): string | undefined {
  switch (name?.startsWith('mcp__') ? /^mcp__[^\s]+?__(\w+)$/.exec(name)?.[1] : name) {
    case 'edit':
    case 'client_edit_file':
    case 'replace_file_content':
      return copy.editFile
    case 'client_create_file':
      return copy.createFile
    case 'write':
    case 'write_to_file':
      return copy.writeFile
    case 'patch':
    case 'apply_patch':
      return copy.applyPatch
    default:
      return undefined
  }
}

/** Summarize file text only on cards with a full disclosure. Unknown authorization fields stay in the question. */
function filePermissionText(
  tool: acp.ToolCallUpdate,
  copy: PermissionCopy,
  realDevin: boolean,
  surface: 'approval' | 'question',
  patchTargets?: readonly AcpPatchTarget[],
) {
  const input = recordValue(tool.rawInput)
  if (!input) return
  if (surface === 'question' && patchTargets?.length && typeof input.input === 'string') {
    const { input: body, ...other } = input
    const paths = new Set<string>()
    const summary = patchTargets.map(({ kind, path, moveTo }) => {
      paths.add(path)
      if (moveTo !== undefined) {
        paths.add(moveTo)
        return `${copy.moveFile}: ${visibleCommand(path)} → ${visibleCommand(moveTo)}`
      }
      const label = kind === 'delete' ? copy.deleteFile : kind === 'add' ? copy.createFile : copy.editFile
      return `${label}: ${visibleCommand(path)}`
    })
    const shown = new Set(['input', 'toolSummary'])
    if (typeof input.sandbox_permissions === 'string' && typeof input.justification === 'string') {
      // Present verified operations before the Agent's free text. Keep the reason on one line.
      summary.unshift(`${copy.sandboxAccess}: ${visibleCommand(input.sandbox_permissions)}`)
      const reason = JSON.stringify(input.justification).replace(
        /[\u2028-\u202e\u2066-\u2069]/gu,
        (char) => '\\u' + char.charCodeAt(0).toString(16),
      )
      summary.push(`${copy.justification}: ${visibleCommand(reason)}`)
      shown.add('sandbox_permissions')
      shown.add('justification')
    }
    const details = [`${copy.patch}\n\n${markdownCodeBlock(visibleCommand(body))}`]
    if (Object.keys(other).length || tool.locations?.length)
      details.push(permissionRequestDetail({ ...tool, rawInput: other })!)
    return {
      title: paths.size === 1 ? copy.applyPatch : copy.patchFiles(paths.size),
      shown,
      paths: [],
      summary,
      detail: details.join('\n\n'),
    }
  }
  const operation = fileOperation(tool.name ?? tool.title, copy)
  const read = tool.kind === 'read'
  if (!read && tool.kind !== 'edit' && !((tool.kind == null || tool.kind === 'other') && operation !== undefined))
    return
  const pathKeys = singleTargetPathKeys.filter(
    (key) => typeof input[key] === 'string' && (input[key] as string).trim() !== '',
  )
  const distinctPaths = new Set(pathKeys.map((key) => input[key] as string))
  // When aliases disagree, the original input must identify which field named each target.
  const paths = distinctPaths.size === 1 ? [...distinctPaths] : []
  const shown = new Set<string>(paths.length ? pathKeys : [])
  if (read) {
    if (paths.length !== 1) return
    return { title: undefined, shown, paths, summary: [], detail: undefined }
  }
  const patch = typeof input.patch === 'string' ? patchScope(input.patch) : undefined
  if (pathKeys.length === 0 && !tool.locations?.length && !patch?.length) return
  const bodies = [
    ['content', copy.content],
    ['code_content', copy.content],
    ['CodeContent', copy.content],
    ['old_string', copy.beforeEdit],
    ['TargetContent', copy.beforeEdit],
    ['new_string', copy.afterEdit],
    ['ReplacementContent', copy.afterEdit],
    ['patch', copy.patch],
  ] as const
  const otherInput = { ...input }
  const summary: string[] = []
  if (typeof input.overwrite === 'boolean') {
    shown.add('overwrite')
    summary.push(input.overwrite ? copy.overwriteFile : copy.preserveFile)
  }
  const details: string[] = []
  for (const [key, label] of bodies) {
    const body = input[key]
    if (typeof body !== 'string' || (key === 'patch' && patch === undefined)) continue
    shown.add(key)
    delete otherInput[key]
    const ambiguous = bodies.some(
      ([other, otherLabel]) => other !== key && otherLabel === label && typeof input[other] === 'string',
    )
    const bodyLabel = ambiguous ? `${label} (\`${key}\`)` : label
    if (surface === 'approval') {
      // The native two-button surface has no separate source disclosure.
      summary.push(`${bodyLabel}: ${body === '' ? copy.previewLines(0) : visibleCommand(body)}`)
      continue
    }
    const lines = body.replace(/\r\n/g, '\n').split('\n')
    if (lines.at(-1) === '') lines.pop()
    const preview = visibleCommand(lines.slice(0, 2).join('\n'))
    if (body === '') {
      summary.push(`${label}: ${copy.previewLines(0)}`)
    } else if (lines.length <= 2 && preview.length <= 120) {
      summary.push(`${label}: ${visibleCommand(body)}`)
    } else {
      summary.push(`${label} (${copy.previewLines(lines.length)}): ${preview.slice(0, 120)}…`)
      if (key === 'patch' && patch) for (const directive of patch) summary.push(visibleCommand(directive))
    }
    details.push(`${bodyLabel}\n\n${markdownCodeBlock(visibleCommand(body))}`)
  }
  if (surface === 'question') {
    details.push(permissionRequestDetail({ ...tool, rawInput: otherInput })!)
  }
  // Devin describes a pending native write in the past tense. Only replace its
  // exact known title when the request has a single, matching write target.
  const pendingDevinWrite =
    realDevin &&
    tool.kind === 'edit' &&
    (tool.name == null || tool.name === 'write') &&
    pathKeys[0] === 'file_path' &&
    typeof input.content === 'string' &&
    Object.keys(input).every((key) => key === 'file_path' || key === 'content') &&
    tool.title === `Wrote ${input.file_path}` &&
    !tool.locations?.some((location) => location.path !== input.file_path) &&
    !tool.content?.some((item) => item.type === 'diff' && item.path !== input.file_path)
  return {
    title: pendingDevinWrite ? copy.writeFile : tool.title ? fileOperation(tool.title, copy) : operation,
    shown,
    paths,
    summary,
    detail: details.join('\n\n'),
  }
}

// Presentation only. The outer request and authority passed to policy, auditing
// and the Agent stay intact. Do not infer a trusted tool from its title.
function verifiedOperation(tool: acp.ToolCallUpdate, name: string | undefined, copy: PermissionCopy) {
  const search = name === 'glob' || name === 'grep'
  const lookup = name === 'read' || search
  if (
    !name ||
    (tool.kind !== 'execute' &&
      !(lookup && tool.kind === 'other') &&
      !(name === 'read' && tool.kind === 'read') &&
      !(search && tool.kind === 'search'))
  )
    return
  const input = recordValue(tool.rawInput)
  if (!input) return
  const wrapped = Object.hasOwn(input, 'arguments')
  if (
    wrapped &&
    (input.tool !== name ||
      typeof input.server !== 'string' ||
      Object.keys(input).length !== 3 ||
      tool._meta?.is_mcp_tool_call !== true)
  )
    return
  const args = wrapped ? recordValue(input.arguments) : input
  if (!args) return
  // Some peers report a verified lookup as 'other'. Ambiguous target fields
  // still need their full labels and values on the fallback question.
  if (lookup && displayCommandKeys.some((key) => Object.hasOwn(args, key))) return
  const target = name === 'read' ? args.file_path : search ? args.pattern : undefined
  if (typeof target === 'string' && target.trim()) {
    const aliases = name === 'read' ? singleTargetPathKeys : ['query', 'regex']
    if (aliases.some((key) => Object.hasOwn(args, key) && args[key] !== target)) return
    if (name === 'read' && tool.locations?.some((location) => location.path !== target)) return
    const label = name === 'read' ? copy.readTarget : name === 'glob' ? copy.globTarget : copy.grepTarget
    return { label, value: target, field: name === 'read' ? 'file_path' : 'pattern', args }
  }
  if (wrapped && (name === 'bash' || name === 'pwsh') && typeof args.command === 'string' && args.command.trim())
    return { label: copy.command, value: args.command, field: 'command', args }
}

// Keep the usual one or two deliverables above the scope choices. Unknown
// fields must fall back to the full input, even if only one entry has them.
function deliveryLines(files: unknown, copy: PermissionCopy): string[] | undefined {
  if (!Array.isArray(files) || !files.length) return
  const lines: string[] = []
  for (const item of files) {
    const file = recordValue(item)
    if (!file || typeof file.path !== 'string' || !file.path.trim()) return
    if (Object.keys(file).some((key) => key !== 'path' && key !== 'description')) return
    if (file.description !== undefined && typeof file.description !== 'string') return
    const note = file.description === undefined ? '' : ' · ' + JSON.stringify(file.description)
    lines.push(visibleCommand(`${copy.filePath}: ${JSON.stringify(file.path)}${note}`))
  }
  return lines
}

/** Keep targets and unknown scope visible; verified Team task prose stays in raw-request details. */
function permissionFacts(
  tool: acp.RequestPermissionRequest['toolCall'],
  projection: PermissionOperation,
  copy: PermissionCopy,
  surface: 'approval' | 'question' | 'scope',
  profile?: string,
  file?: ReturnType<typeof filePermissionText>,
  verifiedToolName?: string,
): string {
  const command = displayedCommand(tool, copy, profile)
  const operation = !command && surface !== 'approval' ? verifiedOperation(tool, verifiedToolName, copy) : undefined
  const title = file?.title ?? tool.title ?? tool.name
  const lines: string[] = []
  const query = verifiedToolName === 'session_search' ? recordValue(tool.rawInput)?.query : undefined
  const showQuery = typeof query === 'string' && query.trim() !== '' && title === verifiedToolName
  if (operation) {
    lines.push(`${operation.label}: ${visibleCommand(operation.value)}`)
    if (title && title !== verifiedToolName) lines.push(visibleCommand(title))
  } else if (showQuery) lines.push(copy.sessionQuery(visibleCommand(JSON.stringify(query))))
  else if (typeof title === 'string' && title.trim() !== '' && title !== command?.value)
    lines.push(visibleCommand(surface === 'approval' ? redactSecretText(title) : title))
  else if (command === undefined && surface !== 'scope')
    lines.push(copy.actions[tool.kind ?? ''] ?? copy.restrictedOperation)
  // Only verified DSH tools get scope hints. A same-named Agent tool may have different access.
  if (verifiedToolName && Object.hasOwn(copy.sessionScope, verifiedToolName))
    lines.push(copy.sessionScope[verifiedToolName as keyof typeof copy.sessionScope])
  const terminalScope =
    verifiedToolName && Object.hasOwn(copy.terminalScope, verifiedToolName)
      ? copy.terminalScope[verifiedToolName as keyof typeof copy.terminalScope]
      : undefined
  if (terminalScope) lines.push(terminalScope)
  const conflictingPaths = profile === 'antigravity' && antigravityPathConflict(tool)
  if (conflictingPaths) lines.push(copy.conflictingPaths)
  // An unverified lookup envelope retains the transport warning and its full scope.
  const ambiguousLookup =
    surface === 'question' &&
    (verifiedToolName === 'read' || verifiedToolName === 'glob' || verifiedToolName === 'grep') &&
    tool._meta?.is_mcp_tool_call === true &&
    Object.hasOwn(recordValue(tool.rawInput) ?? {}, 'arguments')
  if (!operation && (projection.channel === 'shell' || ambiguousLookup) && (command || !conflictingPaths)) {
    lines.push(command === undefined ? copy.unknownCommand : `${command.label}: ${visibleCommand(command.value)}`)
  }

  let input = operation?.args ?? tool.rawInput
  // Keep unknown MCP fields opaque. Scope forms and verified lookups have their own display rules.
  const opaque = projection.channel === 'generic-mcp' && surface !== 'scope' && !operation && !showQuery
  const record = opaque ? undefined : recordValue(input)
  let directory: string | undefined
  if (record !== undefined) {
    const team =
      surface === 'question'
        ? (tool as { readonly [dshTeamPresentation]?: DshTeamPermissionPresentation })[dshTeamPresentation]
        : undefined
    const presented = new Set<string>()
    if (surface === 'scope' && verifiedToolName === 'present') {
      const files = deliveryLines(record.files, copy)
      if (files) {
        lines.push(...files)
        presented.add('files')
      }
    }
    if (operation) presented.add(operation.field)
    if (showQuery) presented.add('query')
    if (tool.kind === 'execute' && typeof record.description === 'string') {
      lines.push(visibleCommand(record.description))
      presented.add('description')
    }
    const field = (key: string, label: string): boolean => {
      const value = record[key]
      if (typeof value !== 'string' || value.trim() === '') return false
      lines.push(`${label}: ${visibleCommand(value)}`)
      presented.add(key)
      return true
    }
    if (team !== undefined && team.tool !== 'send_message') {
      field('name', copy.member)
      field('description', copy.responsibility)
      field('provider', copy.provider)
      field('model', copy.model)
      field('agent', copy.agent)
      if (team.workspace !== undefined) lines.push(`${copy.workspace}: ${visibleCommand(team.workspace)}`)
      if (typeof record.prompt === 'string') presented.add('prompt')
    } else if (team?.tool === 'send_message' && field('agent', copy.recipient)) {
      if (typeof record.message === 'string') presented.add('message')
    }
    directory = !team && typeof record.cwd === 'string' ? record.cwd : undefined
    if (directory !== undefined) lines.push(`${copy.directory}: ${visibleCommand(directory)}`)
    if (profile === 'antigravity' && tool.kind === 'execute') {
      // Presentation normalization retains the wire fields beside command/cwd.
      // Only remove exact duplicates; conflicting values remain approval facts.
      if (command !== undefined && record.command === command.value && record.CommandLine === command.value)
        presented.add('CommandLine')
      if (directory !== undefined && directory.trim() !== '' && record.Cwd === directory) presented.add('Cwd')
      const wait = record.WaitMsBeforeAsync
      // Antigravity's run_command schema defines a synchronous wait before
      // backgrounding, up to 10000 ms; this is not a command execution deadline.
      if (typeof wait === 'number' && Number.isInteger(wait) && wait >= 0 && wait <= 10_000) {
        lines.push(copy.backgroundWait(wait))
        presented.add('WaitMsBeforeAsync')
      }
    }
    if (file && !operation) {
      for (const path of file.paths) lines.push(`${copy.filePath}: ${visibleCommand(approvalPath(path, directory))}`)
      lines.push(...file.summary)
    }
    const remaining = Object.fromEntries(
      Object.entries(record).filter(
        ([key]) =>
          key !== command?.key &&
          !presented.has(key) &&
          !(key === 'cwd' && directory !== undefined) &&
          !file?.shown.has(key),
      ),
    )
    input = Object.keys(remaining).length === 0 ? undefined : remaining
  } else if (command !== undefined) {
    input = undefined
  }
  const locations = tool.locations?.filter(
    (entry) => !file?.paths.includes(entry.path) || Object.keys(entry).some((key) => key !== 'path'),
  )
  if (locations?.length) {
    lines.push(
      `${copy.locations}: ${locations
        .map((location) => {
          // A vendor can attach extra scope to a location. Keep that whole entry available.
          if (Object.keys(location).some((key) => key !== 'path' && key !== 'line'))
            return visibleCommand(JSON.stringify(location))
          const path = approvalPath(location.path, directory)
          return visibleCommand(`${path}${location.line == null ? '' : `:${location.line}`}`)
        })
        .join(surface === 'approval' ? ' · ' : '\n')}`,
    )
  }
  // Unknown input can itself be the requested scope (for example Codex's
  // additional sandbox permissions). Never move it exclusively into a disclosure.
  if (input !== undefined)
    lines.push(`${copy.input}: ${visibleCommand(typeof input === 'string' ? input : JSON.stringify(input, null, 2))}`)
  return lines.join('\n')
}

function permissionRequestDetail(tool: acp.RequestPermissionRequest['toolCall']): string | undefined {
  if (tool.rawInput === undefined && tool.locations === undefined) return undefined
  return markdownCodeBlock(
    visibleCommand(JSON.stringify({ rawInput: tool.rawInput, locations: tool.locations }, null, 2)),
  )
}

/** Codex sends the operation on the correlated tool call, not on the scope form.
 * Build a display-only copy. Never substitute it for the input used by policy. */
export function elicitationOperation(name: string, call: acp.ToolCallUpdate, copy: PermissionCopy) {
  const input = recordValue(call.rawInput)
  if (call._meta?.is_mcp_tool_call !== true || input?.tool !== name || typeof input.server !== 'string') return
  // The live DSH lease verified the outer route and the heading already names
  // the tool. Keep nested server/tool arguments and any extra envelope scope.
  const { server: _server, tool: _tool, ...payload } = input
  const rawInput = redactActivityValue(
    Object.keys(payload).length === 1 && Object.hasOwn(payload, 'arguments') ? payload.arguments : payload,
  )
  const display = {
    toolCallId: call.toolCallId,
    kind: name === 'bash' || name === 'pwsh' ? ('execute' as const) : ('other' as const),
    rawInput,
  }
  const facts = permissionFacts(display, permissionOperation(display, name), copy, 'scope', undefined, undefined, name)
  if (!facts) return
  return { facts, detail: markdownCodeBlock(facts) }
}

function requestId(): string {
  return `dsh-acp-permission-${randomUUID()}`
}

/** Render names as user-facing text while keeping the response map exact. */
function optionLabels(
  options: readonly acp.PermissionOption[],
  copy: PermissionCopy,
  surface: 'permission' | 'devin' | 'interaction',
): readonly string[] {
  // Option names can specify different authority at their end. Keep the complete
  // choice; audit redaction and display truncation must not erase that scope.
  const names = options.map((option) => visibleCommand(option.name).trim())
  const counts = new Map<string, number>()
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1)
  // Antigravity also transports ordinary questions as allow_once options.
  // Only permission choices need a scope when the Agent's labels are ambiguous.
  const scopes = new Map<acp.PermissionOption['kind'], string>([
    ['allow_once', copy.allowOnce],
    ['allow_always', copy.allowAlways],
    ['reject_once', copy.rejectOnce],
    ['reject_always', copy.rejectAlways],
  ])
  const withScope = (name: string, index: number) => {
    if (surface === 'interaction') return name || copy.agentOption
    const { kind, optionId } = options[index]!
    const scope =
      surface === 'devin' && kind === 'allow_once' && devinChangesPermissionMode(optionId)
        ? copy.changePermissionMode
        : scopes.get(kind)
    if (!scope) return name || copy.agentOption
    // A bare verb is already part of the localized scope. Keep any more specific wording.
    if (
      scope !== copy.changePermissionMode &&
      ((kind.startsWith('allow_') && ['Allow', '允许'].includes(name)) ||
        (kind.startsWith('reject_') && ['Reject', 'Deny', '拒绝'].includes(name)))
    )
      return scope
    return name && name !== scope ? `${name} · ${scope}` : scope
  }
  const choices = names.map((name, index) => (name && counts.get(name) === 1 ? name : withScope(name, index)))
  const scopeCollision = choices.some((choice, index) => choice !== names[index] && counts.has(choice))
  counts.clear()
  for (const choice of choices) counts.set(choice, (counts.get(choice) ?? 0) + 1)
  const seen = new Map<string, number>()
  const labels = choices.map((name) => {
    if (counts.get(name) === 1) return name
    const ordinal = (seen.get(name) ?? 0) + 1
    seen.set(name, ordinal)
    return `${name} · ${copy.option(ordinal)}`
  })
  // Agent wording may itself match another generated scope or ordinal. Restore
  // each option's actual scope before numbering the full set in that rare case.
  if (!scopeCollision && new Set(labels).size === labels.length) return labels
  return names.map((name, index) => `${index + 1}. ${withScope(name, index)}`)
}

/** Preserve custom Agent wording. Standard button labels only need their one-time scope. */
function binaryChoiceLine(scope: string, option: acp.PermissionOption): string | undefined {
  const name = visibleCommand(option.name)
  const standard =
    option.kind === 'allow_once'
      ? ['Allow', 'Allow once', '允许', '允许一次', '本次允许']
      : ['Reject', 'Reject once', 'Deny', 'Deny once', '拒绝', '拒绝一次', '本次拒绝']
  return standard.includes(name) ? undefined : `${scope}: ${name}`
}

/** The native binary card must not discard an offered decision or authorization scope. */
function binaryApprovalOptions(options: readonly acp.PermissionOption[]):
  | {
      allow: acp.PermissionOption
      reject?: acp.PermissionOption
    }
  | undefined {
  const allows = options.filter((option) => option.kind === 'allow_once')
  const rejects = options.filter((option) => option.kind === 'reject_once')
  if (allows.length !== 1 || rejects.length > 1 || options.length !== allows.length + rejects.length) return undefined
  const names = options.map((option) => visibleCommand(option.name).trim())
  if (names.some((name) => name === '') || new Set(names).size !== names.length) return undefined
  return { allow: allows[0]!, ...(rejects[0] === undefined ? {} : { reject: rejects[0] }) }
}

export function createAcpNativePermissionHandler(
  deps: AcpNativePermissionBridgeDeps,
): (params: acp.RequestPermissionRequest, signal?: AbortSignal) => Promise<acp.RequestPermissionResponse> {
  const copy = permissionCopy(deps.locale)
  return async (params, signal) => {
    const id = requestId()
    const nativeInteractionCall =
      deps.nativeQuestionProfile === 'antigravity' && isAntigravityInteractionCall(params.toolCall)
    if (
      deps.permissionProfile === 'antigravity' &&
      !deps.syntheticApproval &&
      !nativeInteractionCall &&
      deps.verifiedToolName === undefined &&
      !deps.humanReviewOnly
    )
      params = { ...params, toolCall: nativeAntigravityPermission(params.toolCall) }
    let evaluate: AcpNativeApprovalService['evaluateExternal']
    const realDevin = deps.permissionProfile === 'devin' && !deps.syntheticApproval
    const actor = deps.permissionProfile ?? 'opencode'
    const escalated =
      actor === 'antigravity' && (antigravityEscalated(params._meta) || antigravityEscalated(params.toolCall._meta))
    const humanReviewOnly = deps.humanReviewOnly || escalated
    const reviewer =
      !deps.syntheticApproval && !humanReviewOnly && deps.riskReviewer?.actor === actor ? deps.riskReviewer : undefined
    let humanCard = reviewer !== undefined || !!humanReviewOnly
    let reviewCall = params.toolCall
    const team = (params.toolCall as { readonly [dshTeamPresentation]?: DshTeamPermissionPresentation })[
      dshTeamPresentation
    ]
    let agent: unknown
    try {
      assertBounds(params.toolCall.toolCallId, params.options)
      // The native binary approval waterfall can be answered automatically. A change
      // of Devin's future permission mode needs the original labeled question.
      if (
        realDevin &&
        params.options.some((option) => option.kind === 'allow_once' && devinChangesPermissionMode(option.optionId))
      )
        humanCard = true
      if (!nativeInteractionCall && !deps.syntheticApproval && (!realDevin || deps.verifiedToolName !== undefined)) {
        evaluate =
          binaryApprovalOptions(params.options) === undefined
            ? deps.approval?.evaluateExternal
            : deps.approval?.evaluateBinary
      }
      agent = deps.getAgent()
      if (evaluate !== undefined || humanCard) {
        // Keep the policy facts, audit and eventual option mapping on the same
        // snapshot, including while the first durable append is pending.
        params = structuredClone(params)
        reviewCall = reviewer?.toolCall === undefined ? params.toolCall : structuredClone(reviewer.toolCall)
      }
    } catch {
      deps.log?.('dsh-acp native permission rejected by bounds')
      return cancelled()
    }
    const append = async (data: AcpPermissionAuditRecord['data']): Promise<boolean> => {
      if (deps.audit === undefined) return true
      try {
        await deps.audit.append({ kind: ACP_PERMISSION_AUDIT_KIND, time: deps.now?.() ?? Date.now(), data })
        return true
      } catch {
        try {
          deps.log?.(
            data.phase === 'decision-withdrawn'
              ? 'dsh-acp: failed to persist a confirmed permission withdrawal'
              : 'dsh-acp native permission audit write failed',
          )
        } catch {
          // The Host logger can retire with the original Agent. Cancellation must still reach ACP.
        }
        return false
      }
    }
    const displayProfile = deps.permissionProfile ?? deps.nativeQuestionProfile
    const operation = permissionOperation(
      params.toolCall,
      deps.verifiedToolName,
      deps.permissionProfile === 'antigravity' ? { mcpDispatch: antigravityMcpDispatch(params.toolCall) } : undefined,
    )
    const displayCall = {
      ...params.toolCall,
      ...(operation.displayKind !== undefined && { kind: operation.displayKind }),
    }
    const display = team ? withDshTeamPermissionPresentation(displayCall, team) : displayCall
    const fileText = (text: PermissionCopy, surface: 'approval' | 'question', targets?: readonly AcpPatchTarget[]) =>
      operation.channel === 'generic-mcp' ? undefined : filePermissionText(display, text, realDevin, surface, targets)
    const current = () => !signal?.aborted && deps.getAgent() === agent && deps.requestCurrent?.() !== false
    const cancelForAuditFailure = async () => {
      if (current()) {
        try {
          await deps.onUnavailable?.({
            code: 'ACP_PERMISSION_AUDIT_UNAVAILABLE',
            message: copy.permissionAuditFailed,
          })
        } catch {
          deps.log?.('dsh-acp permission audit failure reporting unavailable')
        }
      }
      return cancelled()
    }
    if (
      !(await append(
        createPermissionAskedAudit({
          requestId: id,
          agentSessionId: params.sessionId,
          toolCall: params.toolCall,
          options: params.options,
        }),
      ))
    )
      return cancelForAuditFailure()
    let humanPolicyReason: ((text: PermissionCopy) => string) | undefined
    if (humanCard && deps.humanReviewOnly === 'review-unavailable') humanPolicyReason = (text) => text.reviewUnavailable
    if (humanCard && deps.humanReviewOnly === 'review-model-unavailable')
      humanPolicyReason = (text) => text.reviewFailures['model-unavailable']
    let denialReason: string | undefined
    let presentation: AcpPermissionPresentation | undefined
    const decide = async (
      init: {
        readonly outcome: 'selected' | 'cancelled'
        readonly optionId?: string
        readonly selectedOptionKind?: acp.PermissionOption['kind']
        readonly note?: string
      },
      decisionVia: NonNullable<AcpPermissionDecidedAuditData['decisionVia']> = 'native-question',
      writeFailure: 'cancel' | 'ask' = 'cancel',
      selectionCurrent = current,
    ): Promise<acp.RequestPermissionResponse> => {
      const ok = await append(
        createPermissionDecidedAudit({
          requestId: id,
          agentSessionId: params.sessionId,
          toolCallId: params.toolCall.toolCallId,
          ...init,
          decisionVia,
          ...(presentation === undefined ? {} : { presentation }),
        }),
      )
      if (!ok) return writeFailure === 'ask' ? cancelled() : cancelForAuditFailure()
      const response: PendingPermissionResponse =
        init.outcome === 'cancelled' ? cancelled() : { outcome: { outcome: 'selected', optionId: init.optionId! } }
      if (init.outcome === 'selected' && deps.audit) {
        let withdrawal: Promise<boolean> | undefined
        Object.defineProperty(response, 'withdraw', {
          value: () =>
            (withdrawal ??= append({
              phase: 'decision-withdrawn',
              requestId: id,
              agentSessionId: params.sessionId,
              toolCallId: params.toolCall.toolCallId,
              outcome: 'cancelled',
            }).then((stored) => {
              // Other delivery guards share this attempt, and can retry a failed durable write.
              if (!stored) withdrawal = undefined
              return stored
            })),
        })
      }
      if (!confirmPermissionResponse(response, current)) return discardPermissionResponse(response)
      if (init.outcome === 'selected') Object.defineProperty(response, 'reviewCurrent', { value: selectionCurrent })
      if (denialReason !== undefined && decisionVia === 'external-policy') {
        const tool = safeText(params.toolCall.name ?? params.toolCall.title ?? params.toolCall.kind ?? copy.acpTool)
        deps.onPolicyDenial?.({
          text: copy.policyDenial(tool, safeText(params.toolCall.toolCallId), denialReason),
          isCurrentOwner: () => deps.getAgent() === agent,
        })
      }
      return response
    }
    if (signal !== undefined && signal.aborted) return decide({ outcome: 'cancelled', note: 'cancelled' })
    if (agent === undefined || !current()) return decide({ outcome: 'cancelled', note: 'agent-unavailable' })
    const binary = binaryApprovalOptions(params.options)
    const nativeInteractionQuestion =
      nativeInteractionCall &&
      params.options.length > 0 &&
      params.options.every((option) => option.kind === 'allow_once')

    let policyDeferredToHuman = false
    if (evaluate !== undefined) {
      let parsed: AcpExternalPolicyExplanation
      try {
        const policy = await evaluate.call(deps.approval, {
          agent,
          requestId: id,
          profile: deps.permissionProfile ?? 'generic',
          ...(deps.verifiedToolName !== undefined && { dshTool: { name: deps.verifiedToolName } }),
          ...(deps.transportKind !== undefined && { transportKind: deps.transportKind }),
          params,
          ...(signal === undefined ? {} : { signal }),
        })
        parsed = policy === NO_EXTERNAL_POLICY ? { decision: 'not-applicable' } : readExternalPolicyDecision(policy)
        policyDeferredToHuman = policy !== NO_EXTERNAL_POLICY && parsed.decision === 'not-applicable'
      } catch {
        parsed = { decision: 'failed' }
      }
      if (!current()) parsed = { decision: 'cancelled' }
      const outcome = parsed.decision
      const reason = parsed.reason && safeText(parsed.reason, 512)
      if (reason) {
        if (outcome === 'deny-once' || outcome === 'cancelled') denialReason = reason
        else if (outcome === 'not-applicable') humanPolicyReason = (text) => text.policyReason(reason)
      }
      if (outcome === 'failed') {
        try {
          await deps.onUnavailable?.({
            code: 'ACP_PERMISSION_POLICY_UNAVAILABLE',
            message: copy.permissionPolicyUnavailable,
          })
        } catch {
          deps.log?.('dsh-acp permission policy failure reporting unavailable')
        }
      }
      if (outcome === 'cancelled' || outcome === 'failed')
        return decide({ outcome: 'cancelled', note: `policy-${outcome}` }, 'external-policy')
      if (outcome === 'allow-once' || outcome === 'deny-once') {
        const kind = outcome === 'allow-once' ? 'allow_once' : 'reject_once'
        const option = automaticOnceOption(params.options, kind, realDevin)
        if (option && (outcome === 'deny-once' || !humanReviewOnly))
          return decide({ outcome: 'selected', optionId: option.optionId, selectedOptionKind: kind }, 'external-policy')
        // An ambiguous allow needs the full human choice; an unrepresentable
        // denial must never offer a later human grant as a fallback.
        if (outcome === 'deny-once')
          return decide({ outcome: 'cancelled', note: 'policy-deny-unrepresentable' }, 'external-policy')
        // A withheld grant must go to a person regardless of the rule's wording.
        // Do not show an approval that never took effect or offer it to a reviewer.
        policyDeferredToHuman = true
      }
    }

    if (reviewer !== undefined && !policyDeferredToHuman) {
      const via = `${reviewer.agent}-ai` as const
      const outcome = await reviewPermissionRisk(
        reviewer,
        params,
        reviewCall,
        id,
        current,
        deps.audit === undefined ? undefined : append,
        deps.now ?? Date.now,
        signal,
        display,
      )
      if (outcome.kind === 'cancel' || !current()) return decide({ outcome: 'cancelled', note: 'cancelled' }, via)
      if (outcome.kind === 'allow' || outcome.kind === 'deny') {
        const response = await decide(
          {
            outcome: 'selected',
            optionId: outcome.optionId,
            selectedOptionKind: outcome.kind === 'deny' ? 'reject_once' : 'allow_once',
          },
          via,
          'ask',
          () => current() && reviewer.modelAvailable?.() !== false && reviewer.intentCurrent?.() !== false,
        )
        if (response.outcome.outcome === 'selected') {
          if (!confirmPermissionResponse(response)) return discardPermissionResponse(response)
          if (outcome.kind === 'deny') {
            const tool = safeText(params.toolCall.name ?? params.toolCall.title ?? params.toolCall.kind ?? copy.acpTool)
            const explanation = outcome.alternative
              ? copy.reviewAlternative(outcome.reason, outcome.alternative)
              : outcome.reason
            deps.onPolicyDenial?.({
              text: copy.reviewDenial(tool, safeText(params.toolCall.toolCallId), explanation),
              selectedOptionId: outcome.optionId,
              isCurrentOwner: () => deps.getAgent() === agent,
            })
          }
          return response
        }
        if (!current()) return response
        humanPolicyReason = (text) => text.reviewAuditUnavailable
      } else humanPolicyReason = outcome.reason
    }

    if (deps.isUnattended?.()) {
      const reject = nativeInteractionCall ? undefined : automaticOnceOption(params.options, 'reject_once', realDevin)
      const response = await decide(
        reject
          ? { outcome: 'selected', optionId: reject.optionId, selectedOptionKind: 'reject_once' }
          : { outcome: 'cancelled' },
        'unattended-delegation',
      )
      if (response.outcome.outcome === 'selected' && !confirmPermissionResponse(response))
        return discardPermissionResponse(response)
      if (response.outcome.outcome === 'selected' || current()) {
        const name = params.toolCall.name
        const tool =
          deps.verifiedToolName ?? (name && /^[\w.-]{1,80}$/.test(name) ? name : (params.toolCall.kind ?? copy.acpTool))
        deps.onPolicyDenial?.({
          text: nativeInteractionCall ? copy.unattendedQuestion : copy.unattendedPermission(tool),
          unattended: true,
          ...(reject && { selectedOptionId: reject.optionId }),
          isCurrentOwner: () => deps.getAgent() === agent,
        })
      }
      return response
    }
    // The native two-button approval renders only its reason. Route a verified
    // patch to DSH's fixed-choice question with disclosure when available.
    // Keep the complete reason on hosts without that surface.
    const patchTargets =
      deps.verifiedToolName === 'apply_patch' && !deps.syntheticApproval ? deps.patchTargets : undefined
    const disclosePatch = patchTargets?.length && deps.permissionQuestions !== undefined
    if (
      !humanCard &&
      !disclosePatch &&
      !nativeInteractionQuestion &&
      deps.approval !== undefined &&
      binary !== undefined
    ) {
      try {
        // A shell name alone can explain the card but cannot enable native command policy.
        const commandLine =
          operation.channel === 'shell' &&
          (params.toolCall.kind === 'execute' || deps.verifiedToolName === 'bash' || deps.verifiedToolName === 'pwsh')
            ? commandText(params.toolCall.rawInput, deps.permissionProfile)
            : undefined
        // The native buttons already spell out these exact one-time choices.
        // Keep any nonstandard option, and leave independent Agent tools untouched.
        const standardHostChoices =
          deps.verifiedToolName !== undefined &&
          binary.allow.name === 'Allow this operation' &&
          binary.reject?.name === 'Reject this operation'
        const reason = (text: PermissionCopy) =>
          [
            ...(humanPolicyReason === undefined ? [] : [humanPolicyReason(text)]),
            permissionFacts(
              display,
              operation,
              text,
              'approval',
              displayProfile,
              fileText(text, 'approval'),
              deps.verifiedToolName,
            ),
            standardHostChoices ? undefined : binaryChoiceLine(text.allowOnce, binary.allow),
            standardHostChoices
              ? undefined
              : binary.reject === undefined
                ? text.rejectCancels
                : binaryChoiceLine(text.rejectOnce, binary.reject),
          ]
            .filter((line) => line !== undefined)
            .join('\n')
        const displayReason = { en: reason(permissionCopy('en')), zh: reason(permissionCopy('zh')) }
        const outcome = await deps.approval.request({
          ...(!deps.syntheticApproval && { requestId: id }),
          agent,
          toolName: params.toolCall.name ?? params.toolCall.kind ?? copy.acpTool,
          callId: params.toolCall.toolCallId,
          ...(params.toolCall.rawInput === undefined ? {} : { toolArgs: params.toolCall.rawInput }),
          ...(commandLine === undefined ? {} : { commandLine }),
          reason: copy === permissionCopy('zh') ? displayReason.zh : displayReason.en,
          displayReason,
          ...(signal === undefined ? {} : { signal }),
        })
        if (outcome === 'allowed-once')
          return decide(
            { outcome: 'selected', optionId: binary.allow.optionId, selectedOptionKind: binary.allow.kind },
            'native-approval',
          )
        if (outcome === 'rejected' && binary.reject !== undefined)
          return decide(
            { outcome: 'selected', optionId: binary.reject.optionId, selectedOptionKind: binary.reject.kind },
            'native-approval',
          )
        return decide({ outcome: 'cancelled', note: outcome }, 'native-approval')
      } catch {
        deps.log?.('dsh-acp native approval unavailable')
        // Continue to the generic native question only when it is available;
        // this preserves uncommon ACP option vocabularies without reviving a
        // plugin-owned permission surface.
      }
    }
    if (nativeInteractionCall && !nativeInteractionQuestion && binary !== undefined)
      return decide({ outcome: 'cancelled', note: 'native-approval-unavailable' }, 'native-approval')
    const questions = humanCard
      ? deps.permissionQuestions
      : nativeInteractionCall
        ? deps.userQuestions
        : (deps.permissionQuestions ?? deps.userQuestions)
    if (questions === undefined) return decide({ outcome: 'cancelled', note: 'question-service-unavailable' })
    const questionId = `acp-permission:${id}`
    try {
      // Only the composer's presentation changes. The fallback question and
      // the answer map retain the original Agent order.
      const ongoing = (o: acp.PermissionOption) => o.kind === 'allow_always' || o.kind === 'reject_always'
      const options = params.options
      const render = (text: PermissionCopy): AcpQuestionText => {
        const file = nativeInteractionQuestion ? undefined : fileText(text, 'question', patchTargets)
        const detail = nativeInteractionQuestion
          ? permissionQuestionDetail(display, text, displayProfile)
          : (file?.detail ?? permissionRequestDetail(display))
        return {
          question: nativeInteractionQuestion
            ? params.toolCall.title!
            : [
                escalated ? text.antigravityEscalation : undefined,
                humanPolicyReason?.(text),
                permissionFacts(display, operation, text, 'question', displayProfile, file, deps.verifiedToolName),
              ]
                .filter((part) => part !== undefined)
                .join('\n\n'),
          ...(nativeInteractionQuestion ? {} : { header: text.permission }),
          ...(detail === undefined ? {} : { detail }),
          options: optionLabels(
            options,
            text,
            nativeInteractionQuestion ? 'interaction' : realDevin ? 'devin' : 'permission',
          ).map((label) => ({ label })),
        }
      }
      const question = render(copy)
      const labels = new Map(question.options!.map(({ label }, index) => [label, options[index]!]))
      const alternate = copy === permissionCopy('en') ? 'zh' : 'en'
      const questionRequest = {
        agent,
        questions: [
          {
            ...question,
            id: questionId,
            ...(options.some(ongoing) && { acpScopes: options.map((o) => o.kind) }),
            acpTranslation: permissionQuestionTranslation(alternate, question, render(permissionCopy(alternate))),
          },
        ],
        ...(signal === undefined ? {} : { signal }),
      }
      const answer =
        questions === deps.permissionQuestions
          ? await deps.permissionQuestions.ask(questionRequest, (value) => {
              presentation = value
            })
          : await questions.ask(questionRequest)
      if (signal !== undefined && signal.aborted) return decide({ outcome: 'cancelled', note: 'cancelled' })
      const selected = answer.answers.find((item) => item.id === questionId)
      if (selected === undefined || selected.custom !== undefined || selected.selected.length !== 1)
        return decide({
          outcome: 'cancelled',
          note: selected?.custom === undefined ? 'cancelled' : 'custom-option-unsupported',
        })
      const option = labels.get(selected.selected[0]!)
      if (option === undefined) return decide({ outcome: 'cancelled', note: 'invalid-option-id' })
      return decide({ outcome: 'selected', optionId: option.optionId, selectedOptionKind: option.kind })
    } catch (error: unknown) {
      if (signal?.aborted) return decide({ outcome: 'cancelled', note: 'cancelled' })
      if (recordValue(error)?.code === 'DELEGATED_CALLER') {
        try {
          await deps.onUnavailable?.({
            code: 'ACP_DELEGATED_QUESTION_UNAVAILABLE',
            message: nativeInteractionQuestion
              ? copy.delegatedQuestionUnavailable
              : copy.delegatedPermissionUnavailable,
          })
        } catch {
          deps.log?.('dsh-acp unavailable permission reporting failed')
        }
        return decide({ outcome: 'cancelled', note: 'delegated-question-unavailable' })
      }
      deps.log?.('dsh-acp native permission question cancelled')
      return decide({ outcome: 'cancelled', note: 'question-error' })
    }
  }
}
