import { isIdentifiedPlanActivity } from '../../contract/identified-plan.ts'
import type { PropsRenderFactories } from '@deepseek-ai/dsh-client-ui-slots/client'
import { PartialArguments } from '@deepseek-ai/dsh-util-values'
import { windowsPathForComparison } from '../../contract/windows-path.ts'
import { isAbsoluteWorkspacePath, pathPartsOf } from '@deepseek-ai/dsh-util-workspace-path'
import { maxProgramCalls } from '../../contract/program-calls.ts'
import { isToolFileLabel } from '../../contract/tool-files.ts'
import { activityDiffsOf, completeDiffText } from '../../contract/activity-diffs.ts'
import { activityHostTerminalOutcome } from '../../contract/terminal-outcome.ts'
import { activityHostToolControlOutcome } from '../../contract/tool-control-outcome.ts'
import {
  createElement as h,
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  useMemo,
} from 'react'
import type { ReactNode } from 'react'
import type { ToolCallBlock, ChatNodeViewProps, ChatConversationViewNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import {
  Button,
  DiffBlock,
  FileTypeIcon,
  DisclosureRow,
  JsonTree,
  StateDot,
  TerminalBlock,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  DiffHunk,
  StateDotState,
  TerminalBlockLabels,
  TerminalBlockProps,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { AcpJsonStringWrapping } from './json-tree.ts'
import { acpJsonTreeLabels } from './json-tree.ts'
import type { AcpActivityView } from '../data/acp-remote.ts'
import type { AcpActivityNodeData } from './activity-definitions.ts'
export {
  acpPromptAnchorDefinition,
  createAcpActivityDefinition,
  createAcpEffectiveRouteDefinition,
  createAcpLiveActivityDefinition,
} from './activity-definitions.ts'
export type { AcpActivityNodeData } from './activity-definitions.ts'
import { AcpActivityJournalHub, type ActivityJournalFeedback } from '../data/activity-journal.ts'
import { planActivityBody, planTitle } from './PlanActivity.ts'
import { reviewActivityElement } from './ReviewReplyActivityNode.ts'
export { reviewActivityElement } from './ReviewReplyActivityNode.ts'
import css from './AcpActivityNode.module.css'
import { nativeOwner, NativeTerminalOutputNotice, type NativeToolOwner } from './native-tool-renderer.ts'
import type { AcpLocaleKey } from './locales.ts'
import {
  activityOutputJson,
  activityToolOutput,
  mcpApprovalIssue,
  mcpEnvelopeContent,
  type ActivityToolOutputItem,
} from './activity-tool-output.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    acpActivity: import('./locales.ts').AcpLocaleKey
  }
}

type ActivityNode = ChatConversationViewNode & {
  readonly kind: 'acp-activity'
  readonly data: AcpActivityNodeData
}

export type ActivityNodeProps = {
  readonly node: ActivityNode
  readonly sessionId: string
  readonly t: (key: AcpLocaleKey, params?: Record<string, string | number>) => string
  readonly journalHub: AcpActivityJournalHub
  readonly onOpenProjectedChild?: (parentSessionId: string, childSessionId: string) => void
  readonly jsonStringWrapping?: AcpJsonStringWrapping
  readonly renderTool?: (row: AcpActivityView, useDisclosure: ChatNodeViewProps['useDisclosure']) => ReactNode
} & Pick<ChatNodeViewProps, 'openFile' | 'useDisclosure'>

/**
 * Activity is owned by the DSH session that committed the ACP replay payload.
 * A DSH fork may display that payload from a child session, so the current
 * conversation session is not necessarily the journal source. The Host Remote
 * still applies its managed-session access check to this owner id.
 */
export function activityJournalSessionId(
  data: Pick<AcpActivityNodeData, 'ownerDshSessionId'>,
  currentSessionId?: string,
): string {
  return data.ownerDshSessionId === '' ? (currentSessionId ?? '') : data.ownerDshSessionId
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function statusLabel(status: AcpActivityView['status'], t: ActivityNodeProps['t']): string {
  const key = {
    running: 'activity.status.running',
    completed: 'activity.status.completed',
    failed: 'activity.status.failed',
    cancelled: 'activity.status.cancelled',
    unfinished: 'activity.status.unfinished',
  } as const
  return t(key[status])
}

function detailValue(row: AcpActivityView): unknown {
  if (row.rawDetail === undefined) return row.rawDetailRef
  try {
    return JSON.parse(row.rawDetail) as unknown
  } catch {
    return row.rawDetail
  }
}

function hasMeaningfulDetail(value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.trim() !== ''
  if (Array.isArray(value)) return value.some(hasMeaningfulDetail)
  if (record(value)) return Object.values(value).some(hasMeaningfulDetail)
  return true
}

type TerminalDetail = Pick<TerminalBlockProps, 'command' | 'cwd' | 'output' | 'exitCode' | 'signal' | 'running'>

function textContent(value: unknown): readonly string[] {
  if (Array.isArray(value)) return value.flatMap(textContent)
  if (!record(value)) return []
  if (value.type === 'text' && typeof value.text === 'string') return [value.text]
  if (value.type === 'content') return textContent(value.content)
  return []
}

function joinTextContent(parts: readonly string[]): string | undefined {
  let result = ''
  for (const part of parts) {
    if (result !== '' && !result.endsWith('\n') && !part.startsWith('\n')) result += '\n'
    result += part
  }
  return result === '' ? undefined : result
}

function integer(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined
}

/** The official Claude producer emits a display fence alongside raw output.
 * Only unwrap that proven pair, never a fence inferred from terminal text. */
function toolDisplayContent(value: Record<string, unknown>, failed: boolean): unknown {
  if (
    !['claude:Bash', 'claude:Edit', 'claude:Write'].includes(String(value.toolSource)) ||
    typeof value.rawOutput !== 'string' ||
    !Array.isArray(value.content) ||
    value.content.length !== 1
  )
    return value.content
  const atom = value.content[0]
  if (!record(atom) || atom.type !== 'content' || !record(atom.content) || atom.content.type !== 'text')
    return value.content
  const stdout = value.rawOutput
  const wrapped = atom.content.text
  const consoleWrapper = value.toolSource === 'claude:Bash' && wrapped === `\`\`\`console\n${stdout.trimEnd()}\n\`\`\``
  const errorWrapper = failed && wrapped === `\`\`\`\n${stdout}\n\`\`\``
  if (!consoleWrapper && !errorWrapper) return value.content
  return [{ ...atom, content: { ...atom.content, text: stdout } }]
}

/**
 * Project the common ACP execute shapes onto DSH's native terminal surface.
 * Codex reports formatted_output; Devin reports standard ACP text blocks and
 * a standalone exit-status line nested under content[].content.
 */
function terminalDetail(row: AcpActivityView, value: unknown): TerminalDetail | undefined {
  if (!record(value)) return undefined
  const hostOutcome = activityHostTerminalOutcome(value, row.ownerDshSessionId)
  const rawInput = record(value.rawInput) ? value.rawInput : undefined
  const rawOutput = record(value.rawOutput) ? value.rawOutput : undefined
  const command = typeof rawInput?.command === 'string' ? rawInput.command : undefined
  const formatted =
    typeof value.formatted_output === 'string'
      ? value.formatted_output
      : typeof rawOutput?.formatted_output === 'string'
        ? rawOutput.formatted_output
        : undefined

  let nestedExitCode: number | undefined
  const nestedOutput: string[] = []
  for (const part of textContent(toolDisplayContent(value, row.status === 'failed' || row.status === 'cancelled'))) {
    const exit = /^Exited with code (-?\d+)$/.exec(part.trim())
    if (exit?.[1] !== undefined) {
      const parsed = Number(exit[1])
      if (Number.isSafeInteger(parsed)) nestedExitCode = parsed
    } else {
      nestedOutput.push(part)
    }
  }
  if (value.toolKind !== 'execute' && command === undefined && formatted === undefined && nestedExitCode === undefined)
    return undefined
  if (nestedOutput.length === 0) nestedOutput.push(...textContent(value.rawOutput))
  const output =
    formatted ??
    joinTextContent(nestedOutput) ??
    (nestedOutput.length > 0 ? '' : typeof value.rawOutput === 'string' ? value.rawOutput : undefined)
  const exitCode =
    hostOutcome === undefined
      ? (integer(value.exitCode) ??
        integer(value.exit_code) ??
        integer(rawOutput?.exitCode) ??
        integer(rawOutput?.exit_code) ??
        nestedExitCode)
      : (hostOutcome.exitCode ?? undefined)
  const signal =
    hostOutcome === undefined
      ? typeof value.signal === 'string'
        ? value.signal
        : typeof rawOutput?.signal === 'string'
          ? rawOutput.signal
          : undefined
      : (hostOutcome.signal ?? undefined)

  return {
    command: command ?? row.presentation,
    ...(typeof rawInput?.cwd === 'string' ? { cwd: rawInput.cwd } : {}),
    ...(output === undefined ? {} : { output }),
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(signal === undefined ? {} : { signal }),
    running: row.status === 'running',
  }
}

// The native generic error row takes its headline from the first line. Only
// summarize a known failed process. Output text cannot establish an exit status.
function failedCommandSummary(output: string, code: number, t?: ActivityNodeProps['t']): string {
  const exit = t?.('activity.terminal.exitCode', { code }) ?? `exit code: ${code}`
  const lines = output
    .slice(0, 32768)
    .replace(/\u001b\[[0-9;]*m/g, '')
    .split(/\r?\n/)
  const failed = lines.find((line) => /^\s*(?:[✖×✗❌]|not ok |FAIL(?:ED)?\b|AssertionError\b|Error:)/i.test(line))
  return failed ? `[${exit}] ${failed.trim().slice(0, 240)}` : `[${exit}]`
}

function dotState(status: AcpActivityView['status']): StateDotState {
  if (status === 'running') return 'ongoing'
  if (status === 'completed') return 'done'
  if (status === 'cancelled' || status === 'unfinished') return 'warning'
  return 'error'
}

/** Legacy audit rows may be incomplete; never compare their truncated file sides. */
function activityDiffs(row: AcpActivityView, detail: unknown): DiffHunk[] {
  if (row.display !== undefined) {
    const { diffs, hostFileTool } = row.display
    if (!diffs?.length) return []
    // Older journals sometimes derived a creation solely from input.content.
    const first = diffs[0]!
    if (
      !hostFileTool &&
      diffs.length === 1 &&
      first.oldText === null &&
      record(detail) &&
      detail.toolKind === 'edit' &&
      record(detail.rawInput) &&
      (detail.rawInput.path ?? detail.rawInput.file_path) === first.path &&
      detail.rawInput.content === first.newText &&
      !(Array.isArray(detail.content) && detail.content.some((item) => record(item) && item.type === 'diff'))
    )
      return []
    if (
      diffs.some(
        (d) =>
          !completeDiffText(d.path) ||
          !completeDiffText(d.newText) ||
          (d.oldText !== null && !completeDiffText(d.oldText)),
      )
    )
      return []
    return [...diffs]
  }
  if (/\[truncated\]|\[nested value omitted\]|\[redacted\]/.test(row.rawDetail ?? '')) return []
  return activityDiffsOf(detail)
}

/** Use one recorded absolute location only when it identifies the tool's file target. */
function operationFilePath(detail: Record<string, unknown>, target: unknown): string | undefined {
  if (typeof target !== 'string' || target === '' || !Array.isArray(detail.locations) || detail.locations.length !== 1)
    return undefined
  const location = detail.locations[0]
  if (!record(location) || typeof location.path !== 'string' || !isAbsoluteWorkspacePath(location.path))
    return undefined
  const windows =
    /^[A-Za-z]:[/\\]/.test(location.path) ||
    location.path.startsWith('\\\\') ||
    (location.path.startsWith('//') && target.startsWith('\\\\'))
  const absolute = windows ? windowsPathForComparison(location.path) : location.path
  const file = windows ? windowsPathForComparison(target) : target
  if (isAbsoluteWorkspacePath(target)) return absolute === file ? location.path : undefined
  const parts = file.split('/').filter((part) => part !== '.')
  if (parts.length === 0 || parts.some((part) => part === '' || part === '..' || /[*?\[\]]/.test(part)))
    return undefined
  return absolute.endsWith(`/${parts.join('/')}`) ? location.path : undefined
}

// A settled root's relative file_path would open under the session's *current*
// directory. Keep the recorded location when proven, otherwise display only a label.
function deferredFilePreview(row: AcpActivityView, t: ActivityNodeProps['t']) {
  const file = row.detailPaths?.[0]
  if (!file) return {}
  const absolute = isAbsoluteWorkspacePath(file)
  const detail = !absolute && row.detailPaths?.length === 1 ? detailValue(row) : undefined
  const path = record(detail) ? operationFilePath(detail, file) : undefined
  return {
    toolName: row.detailOperation ?? t('activity.title.fileNamed', { file: file.split(/[\\/]/).at(-1) ?? file }),
    rawInput: absolute || path !== undefined ? { file_path: file } : { description: file },
    ...(path !== undefined && { locations: [{ path }] }),
  }
}

function diffLabels(t: ActivityNodeProps['t']) {
  return {
    codeLabel: t('activity.code'),
    wrapLabel: t('activity.wrap'),
    unwrapLabel: t('activity.unwrap'),
    copy: t('activity.copy'),
    copied: t('activity.copied'),
    collapseAria: t('activity.collapse'),
    expandAria: (hidden: number) => t('activity.expandCount', { count: hidden }),
    collapse: t('activity.collapse'),
    expand: (hidden: number) => t('activity.expandCount', { count: hidden }),
  }
}

function terminalLabels(t: ActivityNodeProps['t'], outputNotProvided = false): TerminalBlockLabels {
  return {
    commandLine: (line) => t('activity.terminal.commandLine', { line }),
    signal: (signal) => t('activity.terminal.signal', { signal }),
    exitCode: (code) => t('activity.terminal.exitCode', { code }),
    noExitCode: t('activity.terminal.noExitCode'),
    running: t('activity.status.running'),
    failed: t('activity.status.failed'),
    done: t('activity.status.completed'),
    copy: t('activity.copy'),
    copied: t('activity.copied'),
    noOutput: t(outputNotProvided ? 'activity.terminal.outputNotProvided' : 'activity.terminal.noOutput'),
    collapseAria: t('activity.terminal.collapseAria'),
    collapse: t('activity.collapse'),
    expandAria: (hidden) => t('activity.terminal.expandAria', { count: hidden }),
    expand: (hidden) => t('activity.expandCount', { count: hidden }),
  }
}

function projectionLinkOnly(value: unknown): boolean {
  if (!record(value) || typeof value.projectedChildSessionId !== 'string') return false
  return Object.keys(value).every(
    (key) => key === 'projectedChildSessionId' || key === 'resultCompleteness' || key === 'sourceToolCallId',
  )
}

function projectionMetadata(value: unknown): value is Record<string, unknown> {
  if (!record(value)) return false
  if (typeof value.projectedChildSessionId === 'string') return true
  return typeof value.sourceToolCallId === 'string' && value.projection === 'unavailable'
}

export function completedProjectedChild(row: AcpActivityView):
  | {
      readonly parentSessionId: string
      readonly childSessionId: string
    }
  | undefined {
  // Projection rows are staged before the durable child exists. Refreshing on
  // that running revision races the write, then exact-id deduplication would
  // suppress the completed revision that can actually be listed.
  if (row.status !== 'completed') return undefined
  const detail = detailValue(row)
  if (!record(detail)) return undefined
  if (typeof detail.projectedChildSessionId === 'string') {
    return { parentSessionId: row.ownerDshSessionId, childSessionId: detail.projectedChildSessionId }
  }
  if (typeof detail.childSessionId === 'string' && typeof detail.parentDshSessionId === 'string') {
    return { parentSessionId: detail.parentDshSessionId, childSessionId: detail.childSessionId }
  }
  return undefined
}

export type ActivityPresentationRow = AcpActivityView & {
  readonly reviewLimits?: { readonly reviews: readonly AcpActivityView[]; readonly retryAt: string | undefined }
  readonly projectedChild?: { readonly parentSessionId: string; readonly childSessionId: string }
}

/** Unknown tool outcomes stay in the ACP activity surface; never fabricate a native result block. */
export function usesNativeActivityToolProjection(row: Pick<AcpActivityView, 'kind' | 'status'>): boolean {
  return row.kind === 'tool' && row.status !== 'unfinished'
}

function rootKey(row: AcpActivityView, toolCallId: string): string {
  return JSON.stringify([row.dshSessionId, row.ownerDshSessionId, row.promptAnchorMessageId, toolCallId])
}

function toolCallIdOfRoot(row: AcpActivityView): string | undefined {
  const anchoredPrefix = `${row.promptAnchorMessageId}:tool:`
  if (row.activityId.startsWith(anchoredPrefix)) return row.activityId.slice(anchoredPrefix.length)
  if (row.activityId.startsWith('tool:')) return row.activityId.slice('tool:'.length)
  return undefined
}

function toolContentIdentity(row: AcpActivityView): { readonly toolCallId: string } | undefined {
  const anchoredPrefix = `${row.promptAnchorMessageId}:`
  const relativeId = row.activityId.startsWith(anchoredPrefix)
    ? row.activityId.slice(anchoredPrefix.length)
    : row.activityId
  const contentPrefix = relativeId.startsWith('part:') ? 'part:' : relativeId.startsWith('tool:') ? 'tool:' : undefined
  if (contentPrefix === undefined) return undefined
  const match = /^([\s\S]*):(0|[1-9]\d*):(diff|terminal|resource|content)$/.exec(relativeId.slice(contentPrefix.length))
  if (match === null) return undefined
  const expectedKind =
    match[3] === 'diff' ? 'diff' : match[3] === 'terminal' ? 'terminal' : match[3] === 'resource' ? 'resource' : 'other'
  return row.kind === expectedKind ? { toolCallId: match[1]! } : undefined
}

/** Only adapter-owned metadata identifies a fallback; Agent titles remain wire data. */
function emptyToolPlaceholder(row: AcpActivityView, detail: unknown): boolean {
  if (row.kind !== 'tool' || !record(detail) || detail.titleSource !== 'adapter-fallback') return false
  const { titleSource: _titleSource, ...content } = detail
  return !hasMeaningfulDetail(content)
}

function activityTitle(row: AcpActivityView, t: ActivityNodeProps['t'], detail: unknown = detailValue(row)): string {
  if (row.kind === 'tool' && record(detail) && detail.titleSource === 'adapter-fallback')
    return t('activity.title.tool')
  if (toolContentIdentity(row) === undefined) return row.presentation
  if (row.kind === 'terminal') return t('activity.title.terminal')
  if (row.kind === 'resource') return t('activity.title.resource')
  if (row.kind === 'other') return t('activity.title.output')
  if (row.kind === 'diff') {
    const path =
      record(detail) && typeof detail.path === 'string'
        ? detail.path
        : (row.display?.diffs?.[0]?.path ?? row.detailPaths?.[0])
    const file = path?.split(/[\\/]/).at(-1)
    return file ? t('activity.title.fileNamed', { file }) : t('activity.title.file')
  }
  return row.presentation
}

/**
 * A projected child is navigation metadata for its source Tool call, not a
 * second operation in the parent transcript. Keep the source call, suppress
 * the link-only sidecar row, and suppress the content children already folded
 * into the source call. This leaves exactly one visible row per ACP Tool call.
 */
export function visibleActivityRows(
  rows: readonly AcpActivityView[],
  currentSessionId?: string,
): readonly ActivityPresentationRow[] {
  // Index the first root for each owner once. Content and projection rows
  // may arrive before the root, and different turns may reuse a tool id.
  const roots = new Map<string, AcpActivityView>()
  const projections = new Map<string, AcpActivityView>()
  const hidden = new Set<AcpActivityView>()
  for (const row of rows) {
    if (row.kind === 'tool') {
      const id = toolCallIdOfRoot(row)
      if (id !== undefined) {
        const key = rootKey(row, id)
        if (!roots.has(key)) roots.set(key, row)
      }
    }
    const detail = detailValue(row)
    if (emptyToolPlaceholder(row, detail)) hidden.add(row)
    if (!projectionMetadata(detail)) continue
    hidden.add(row)
    if (typeof detail.sourceToolCallId === 'string') {
      const key = rootKey(row, detail.sourceToolCallId)
      if (!projections.has(key)) projections.set(key, row)
    }
  }
  const children = new Map<AcpActivityView, AcpActivityView>()
  for (const [key, projection] of projections) {
    const root = roots.get(key)
    if (root) children.set(root, projection)
  }
  const visible = rows
    .filter((row) => {
      // Devin can publish an id-only child lifecycle row before the actual
      // delegation evidence arrives. It has no user-visible operation or data;
      // showing the adapter's fallback title would create a transient duplicate.
      if (
        (row.kind === 'review-decision' || row.kind === 'review-decline') &&
        currentSessionId !== undefined &&
        (row.dshSessionId !== currentSessionId || row.ownerDshSessionId !== currentSessionId)
      )
        return false
      if (row.kind === 'plan' && isIdentifiedPlanActivity(row.activityId) && row.status === 'cancelled') return false
      if (hidden.has(row)) return false
      const contentIdentity = row.kind === 'tool' ? undefined : toolContentIdentity(row)
      return contentIdentity === undefined || !roots.has(rootKey(row, contentIdentity.toolCallId))
    })
    .map((row) => {
      const projection = children.get(row)
      const projectedChild = projection === undefined ? undefined : completedProjectedChild(projection)
      return projectedChild === undefined ? row : { ...row, projectedChild }
    })
  return foldLimitReviews(visible)
}

// Only group the review records themselves. Failed file/command rows in
// between keep their original order, details and independent disclosures.
function foldLimitReviews(rows: readonly ActivityPresentationRow[]): readonly ActivityPresentationRow[] {
  const groups = new Map<string, Map<string, AcpActivityView>>()
  for (const row of rows) {
    const limit = row.display?.codexReviewLimit
    if (!limit || row.kind !== 'tool' || row.status !== 'failed' || row.detailDeferred || row.projectedChild) continue
    const id = toolCallIdOfRoot(row)
    if (!id?.startsWith('guardian_assessment:')) continue
    const key = rootKey(row, JSON.stringify([row.contentIndex, limit.group]))
    const group = groups.get(key) ?? new Map<string, AcpActivityView>()
    group.set(id, row)
    groups.set(key, group)
  }
  if (!groups.size) return rows
  const summaries = new Map<AcpActivityView, ActivityPresentationRow>()
  const folded = new Set<AcpActivityView>()
  for (const group of groups.values()) {
    if (group.size < 2) continue
    const reviews = [...group.values()]
    const first = reviews[0]!
    const time = first.display?.codexReviewLimit?.retryAt
    const retryAt = reviews.every((review) => review.display?.codexReviewLimit?.retryAt === time) ? time : undefined
    summaries.set(first, { ...first, reviewLimits: { reviews, retryAt } })
    for (const review of reviews.slice(1)) folded.add(review)
  }
  return rows.filter((row) => !folded.has(row)).map((row) => summaries.get(row) ?? row)
}

function json(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return activityOutputJson(value ?? {})
  } catch {
    return '{}'
  }
}

function contentText(value: unknown): string {
  if (typeof value === 'string') return value
  const text = joinTextContent(textContent(value))
  return text ?? (hasMeaningfulDetail(value) ? json(value) : '')
}

/** Compact summary with explicitly read-only, sidecar-redacted details. */
export function activityRowElement({
  row,
  t,
  onOpenProjectedChild,
  jsonStringWrapping,
  open = false,
  onToggle = () => undefined,
}: {
  readonly row: AcpActivityView
  readonly t: ActivityNodeProps['t']
  readonly onOpenProjectedChild?: (parentSessionId: string, childSessionId: string) => void
  readonly jsonStringWrapping?: AcpJsonStringWrapping
  readonly open?: boolean
  readonly onToggle?: () => void
}): ReactNode {
  const detail = detailValue(row)
  const external = record(detail) && detail.kind === 'dsh-acp-external-subagent' ? detail : undefined
  const projectedChildSessionId =
    record(detail) && typeof detail.projectedChildSessionId === 'string' ? detail.projectedChildSessionId : undefined
  const diffs = activityDiffs(row, detail)
  const terminal = terminalDetail(row, detail)
  const showRawDetail =
    hasMeaningfulDetail(detail) &&
    external === undefined &&
    !projectionLinkOnly(detail) &&
    diffs.length === 0 &&
    terminal === undefined
  const expandable =
    external !== undefined ||
    projectedChildSessionId !== undefined ||
    showRawDetail ||
    diffs.length > 0 ||
    terminal !== undefined ||
    row.display?.unavailable !== undefined
  const body = h(
    'div',
    { className: css.body },
    row.display?.unavailable === undefined
      ? null
      : h('p', null, t(row.display?.unavailable === 'invalid' ? 'activity.detailInvalid' : 'activity.detailTooLarge')),
    external === undefined
      ? null
      : h(
          'div',
          { className: css.externalRecord },
          h(
            'div',
            { className: css.externalSection },
            h('span', { className: css.externalLabel }, t('subagent.task')),
            h(
              'p',
              { className: css.externalText },
              record(external.task) && typeof external.task.text === 'string'
                ? external.task.text
                : t('subagent.unavailable'),
            ),
          ),
          h(
            'div',
            { className: css.externalSection },
            h(
              'span',
              { className: css.externalLabel },
              record(external.result) && external.result.completeness === 'summary'
                ? t('subagent.summary')
                : t('subagent.result'),
            ),
            h(
              'p',
              { className: css.externalText },
              record(external.result) && typeof external.result.text === 'string'
                ? external.result.text
                : t('subagent.unavailable'),
            ),
          ),
        ),
    projectedChildSessionId === undefined || onOpenProjectedChild === undefined
      ? null
      : h(
          Button,
          {
            variant: 'outline',
            size: 'sm',
            className: css.openRecord,
            onClick: () => {
              onOpenProjectedChild(row.ownerDshSessionId, projectedChildSessionId)
            },
          },
          t('subagent.openRecord'),
        ),
    diffs.length === 0 ? null : h(DiffBlock, { diffs, labels: diffLabels(t), className: css.nativeBlock }),
    terminal === undefined
      ? null
      : h(TerminalBlock, {
          ...terminal,
          labels: terminalLabels(t, terminal.output === undefined && !terminal.running),
          className: css.nativeBlock,
        }),
    !showRawDetail
      ? null
      : typeof detail === 'object' && detail !== null
        ? h(JsonTree, {
            data: detail,
            label: t(`activity.kind.${row.kind}` as AcpLocaleKey),
            labels: acpJsonTreeLabels(t),
            ...(jsonStringWrapping === undefined
              ? {}
              : { stringWrapping: { ...jsonStringWrapping, label: t('auditWrapLines') } }),
            expandTopLevel: true,
            className: css.json,
          })
        : h('pre', { className: css.raw }, String(detail)),
  )
  return h(
    DisclosureRow,
    {
      className: css.row,
      rowClassName: css.rowSummary,
      titleClassName: css.presentation,
      icon: h(StateDot, { state: dotState(row.status) }),
      title: activityTitle(row, t),
      open,
      expandable,
      expandOnRowClick: true,
      keepContentWhenOpen: true,
      onToggle,
      collapsedContent: h(
        'span',
        { className: css.status },
        h('span', { className: css.separator, 'aria-hidden': true }),
        statusLabel(row.status, t),
      ),
    },
    body,
  )
}

function ReviewAttempt({
  row,
  t,
  index,
  jsonStringWrapping,
}: {
  row: AcpActivityView
  t: ActivityNodeProps['t']
  index: number
  jsonStringWrapping: AcpJsonStringWrapping | undefined
}) {
  const [open, setOpen] = useState(false)
  return activityRowElement({
    row: { ...row, presentation: t('activity.reviewAttempt', { number: index + 1 }) },
    t,
    open,
    onToggle: () => setOpen(!open),
    ...(jsonStringWrapping && { jsonStringWrapping }),
  })
}

export function ActivityRow(props: {
  readonly row: ActivityPresentationRow
  readonly journalHub?: AcpActivityJournalHub
  readonly t: ActivityNodeProps['t']
  readonly openFile: ActivityNodeProps['openFile']
  readonly onOpenProjectedChild?: (parentSessionId: string, childSessionId: string) => void
  readonly jsonStringWrapping?: AcpJsonStringWrapping
  readonly renderTool?: (row: AcpActivityView, useDisclosure: ChatNodeViewProps['useDisclosure']) => ReactNode
  readonly useDisclosure: ChatNodeViewProps['useDisclosure']
}): ReactNode {
  const { expanded, toggle } = props.useDisclosure()
  const [nativeOpenCount, setNativeOpenCount] = useState(0)
  const open = expanded || nativeOpenCount > 0
  const useNativeDisclosure = props.useDisclosure
  const deferred = props.row.detailDeferred === true
  // Each native tool, program and subcall keeps its own disclosure. Request the
  // deferred record only after the Host has actually opened one of them.
  const useObservedDisclosure = useCallback(
    function useObservedDisclosure() {
      const state = useNativeDisclosure()
      useEffect(() => {
        if (!deferred || !state.expanded) return
        setNativeOpenCount((count) => count + 1)
        return () => setNativeOpenCount((count) => count - 1)
      }, [state.expanded, deferred])
      return state
    },
    [useNativeDisclosure, deferred],
  )
  const [loaded, setLoaded] = useState<AcpActivityView | undefined>(undefined)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const row = props.row
  const child = row.projectedChild
  const onOpenChild = props.onOpenProjectedChild
  const openChild =
    child !== undefined && onOpenChild !== undefined
      ? () => onOpenChild(child.parentSessionId, child.childSessionId)
      : undefined
  const current =
    loaded?.revisionSeq === row.revisionSeq &&
    loaded.activityId === row.activityId &&
    loaded.dshSessionId === row.dshSessionId &&
    loaded.ownerDshSessionId === row.ownerDshSessionId
      ? loaded
      : undefined
  useEffect(() => {
    if (!open || row.detailDeferred !== true || current !== undefined) return
    let active = true
    setFailed(false)
    if (props.journalHub === undefined) {
      setFailed(true)
      return
    }
    void props.journalHub.detail(row).then(
      (detail) => {
        if (active) setLoaded(detail)
      },
      () => {
        if (active) setFailed(true)
      },
    )
    return () => {
      active = false
    }
  }, [
    open,
    row.dshSessionId,
    row.ownerDshSessionId,
    row.activityId,
    row.revisionSeq,
    row.detailDeferred,
    props.journalHub,
    current,
    attempt,
  ])
  if (row.detailDeferred === true && current === undefined) {
    const pendingDetail = open
      ? h(
          'div',
          { className: css.body, role: 'status' },
          props.t(failed ? 'activity.detailLoadFailed' : 'activity.detailLoading'),
          failed
            ? h(
                Button,
                {
                  variant: 'outline',
                  size: 'sm',
                  onClick: () => {
                    setAttempt((value) => value + 1)
                  },
                },
                props.t('activity.detailRetry'),
              )
            : null,
        )
      : null
    if (row.kind === 'review-decline' || row.kind === 'review-decision')
      return reviewActivityElement(row, props.t, open, toggle, pendingDetail)
    if (usesNativeActivityToolProjection(row))
      return h(
        'div',
        null,
        props.renderTool?.(
          {
            ...row,
            rawDetail: JSON.stringify({
              ...deferredFilePreview(row, props.t),
              rawOutput: props.t(failed ? 'activity.detailLoadFailed' : 'activity.detailLoading'),
            }),
          },
          useObservedDisclosure,
        ),
        open && failed
          ? h(
              Button,
              {
                variant: 'outline',
                size: 'sm',
                onClick: () => {
                  setAttempt((value) => value + 1)
                },
              },
              props.t('activity.detailRetry'),
            )
          : null,
      )
    return h(
      DisclosureRow,
      {
        className: css.row,
        title: row.kind === 'plan' ? planTitle(row, props.t) : activityTitle(row, props.t),
        icon: h(StateDot, { state: dotState(row.status) }),
        open,
        expandable: true,
        expandOnRowClick: true,
        onToggle: toggle,
      },
      pendingDetail,
    )
  }
  const full = current ?? row
  const limit = full.display?.codexReviewLimit
  if (limit && full.kind === 'tool' && full.status === 'failed' && !child) {
    const { reviews, retryAt } = row.reviewLimits ?? { reviews: [full], retryAt: limit.retryAt }
    return h(
      'div',
      { className: css.reviewLimit, 'data-acp-review-limit': true },
      h(
        DisclosureRow,
        {
          title:
            reviews.length === 1
              ? props.t('activity.reviewSingle')
              : props.t('activity.reviewLimit', { count: reviews.length }),
          icon: h(StateDot, { state: dotState('failed') }),
          open,
          expandable: true,
          expandOnRowClick: true,
          onToggle: toggle,
        },
        open
          ? h(
              'div',
              { className: css.body },
              ...reviews.map((review, index) =>
                h(ReviewAttempt, {
                  key: review.activityId,
                  row: review,
                  index,
                  t: props.t,
                  jsonStringWrapping: props.jsonStringWrapping,
                }),
              ),
            )
          : null,
      ),
      h(
        'div',
        { className: css.activityHint, role: 'status' },
        retryAt ? props.t('activity.reviewRetry', { time: retryAt }) : props.t('activity.reviewCheck'),
      ),
    )
  }
  if (full.kind === 'review-decline' || full.kind === 'review-decision')
    return reviewActivityElement(full, props.t, open, toggle)
  if (full.kind === 'plan') {
    const body = planActivityBody(full.display, full.display === undefined ? detailValue(full) : undefined, props.t)
    return h(
      DisclosureRow,
      {
        title: planTitle(full, props.t),
        icon: h(StateDot, { state: dotState(full.status) }),
        expandable: body !== null,
        expandOnRowClick: true,
        open,
        onToggle: toggle,
      },
      body,
    )
  }
  if (usesNativeActivityToolProjection(full)) {
    const error = full.status === 'failed' ? mcpApprovalIssue(detailValue(full)) : undefined
    const approval = error && (full.display?.mcpApproval ?? error)
    return h(
      'div',
      null,
      props.renderTool?.(full, useObservedDisclosure),
      approval &&
        h(
          'div',
          { className: css.activityHint, role: 'status', 'data-acp-mcp-approval': approval },
          props.t(`activity.mcpApproval.${approval}`, {
            audit: props.t('auditTitle'),
            permissions: props.t('auditCategoryPermission'),
          }),
        ),
      openChild === undefined
        ? null
        : h(
            Button,
            { variant: 'outline', size: 'sm', className: css.openRecord, onClick: openChild },
            props.t('subagent.openRecord'),
          ),
      full.display?.unavailable === undefined
        ? null
        : h(
            'p',
            { role: 'status' },
            props.t(full.display.unavailable === 'invalid' ? 'activity.detailInvalid' : 'activity.detailTooLarge'),
          ),
    )
  }
  return activityRowElement({ ...props, row: full, open, onToggle: toggle })
}

const UNSETTLED_SOURCE = { getSnapshot: () => undefined, subscribe: () => () => {} }

/** Subscribe to native Step facts: a final marker retires the live journal view. */
export function AcpActivityNode(
  props: ActivityNodeProps & Omit<ChatNodeViewProps<'acp-activity'>, 't'> & PropsRenderFactories,
): ReactNode {
  const location = props.node.location
  const source = location.kind === 'step' ? location.step.data.source('acp-activity') : UNSETTLED_SOURCE
  const settled = useSyncExternalStore(source.subscribe, source.getSnapshot)
  if (props.node.data.settled !== true && settled !== undefined) return null
  return h(AcpActivityContent, {
    ...props,
    renderTool: (row, useDisclosure) => renderNativeActivityTool({ ...props, useDisclosure }, row, props.t),
  })
}

/** Additive ACP activity renderer. Agent-provided presentation is never translated. */
function AcpActivityContent({
  node,
  sessionId,
  journalHub,
  t,
  openFile,
  onOpenProjectedChild,
  jsonStringWrapping,
  renderTool,
  useDisclosure,
}: ActivityNodeProps): ReactNode {
  const [rows, setRows] = useState<readonly ActivityPresentationRow[]>([])
  const [feedback, setFeedback] = useState<ActivityJournalFeedback>('quiet')
  const [canRetry, setCanRetry] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const retryRef = useRef<(() => void) | undefined>(undefined)
  const data = node.data
  useEffect(() => {
    let handle!: ReturnType<AcpActivityJournalHub['acquire']>
    const publish = (): void => {
      const all = handle.snapshot()
      const next = visibleActivityRows(all, sessionId)
      setRows(next)
      setRetrying(handle.retrying())
      setCanRetry(handle.canRetry())
      setFeedback(handle.feedback())
    }
    const ownerSessionId = activityJournalSessionId(data, sessionId)
    handle = journalHub.acquire(ownerSessionId, ownerSessionId, data.promptAnchorMessageId, publish)
    retryRef.current = handle.retry
    publish()
    return () => {
      retryRef.current = undefined
      handle.release()
    }
  }, [data.ownerDshSessionId, data.promptAnchorMessageId, sessionId, journalHub])

  if (rows.length === 0 && feedback === 'quiet') return null
  return h(
    'section',
    { className: css.flow, 'data-acp-activity': true },
    ...rows.map((row) =>
      h(ActivityRow, {
        key: `${row.activityId}:${row.activitySeq}`,
        row,
        t,
        openFile,
        journalHub,
        useDisclosure,
        ...(renderTool === undefined ? {} : { renderTool }),
        ...(jsonStringWrapping === undefined ? {} : { jsonStringWrapping }),
        ...(onOpenProjectedChild === undefined ? {} : { onOpenProjectedChild }),
      }),
    ),
    feedback === 'reconnecting' || feedback === 'initial-read-retrying'
      ? h(
          'div',
          { className: css.status },
          h(StateDot, { state: 'ongoing' }),
          h('span', null, t(feedback === 'reconnecting' ? 'activity.reconnecting' : 'activity.initialReadRetrying')),
        )
      : feedback === 'unavailable'
        ? h(
            'div',
            { className: css.unavailable },
            h(StateDot, { state: 'error' }),
            h('span', null, t('activity.unavailable')),
            canRetry || retrying
              ? h(
                  Button,
                  {
                    variant: 'outline',
                    size: 'sm',
                    disabled: retrying,
                    onClick: () => {
                      retryRef.current?.()
                    },
                  },
                  t('activity.retry'),
                )
              : null,
          )
        : null,
  )
}

/** Reconstruct only the bounded, connected tree recorded by the Host. Old journals may lack it. */
function programSubCalls(value: unknown, t?: ActivityNodeProps['t']): ToolCallBlock[] {
  if (
    !record(value) ||
    typeof value.rootCallId !== 'string' ||
    !Array.isArray(value.calls) ||
    value.calls.length > maxProgramCalls
  )
    return []
  const children = new Map<string, ToolCallBlock[]>()
  const ids = new Set([value.rootCallId])
  for (const row of value.calls) {
    if (
      !record(row) ||
      typeof row.callId !== 'string' ||
      ids.has(row.callId) ||
      typeof row.parentCallId !== 'string' ||
      typeof row.name !== 'string' ||
      typeof row.isError !== 'boolean' ||
      typeof row.seq !== 'number' ||
      !Number.isSafeInteger(row.seq) ||
      typeof row.time !== 'number' ||
      !Number.isFinite(row.time)
    )
      return []
    ids.add(row.callId)
    const siblings = children.get(row.parentCallId) ?? []
    const nested = children.get(row.callId) ?? []
    children.set(row.parentCallId, siblings)
    children.set(row.callId, nested)
    const argsRaw =
      isToolFileLabel(row.file) && !row.file.includes('/') && ['read', 'write', 'edit'].includes(row.name)
        ? JSON.stringify({ file_path: row.file })
        : '{}'
    const notice =
      row.daemonIncompatible === true
        ? 'activity.daemonIncompatible'
        : row.fileVersionIssue === 'unread'
          ? 'activity.programFileUnread'
          : row.fileVersionIssue === 'conflict'
            ? 'activity.programFileConflict'
            : undefined
    siblings.push({
      kind: 'tool-result',
      callId: row.callId,
      parentCallId: row.parentCallId,
      name: row.name,
      seq: row.seq,
      time: row.time,
      callTime: null,
      call: { name: row.name, argsRaw },
      args: PartialArguments.fromText(argsRaw),
      content: row.isError && notice && t ? [{ type: 'text', text: t(notice) }] : [],
      isError: row.isError,
      subCalls: nested,
    })
  }
  const roots = children.get(value.rootCallId) ?? []
  // Each id has exactly one parent. Detached components (including cycles) are never reachable from the root.
  const reachable = (nodes: readonly ToolCallBlock[]): number =>
    nodes.reduce((n, child) => n + 1 + reachable(child.subCalls ?? []), 0)
  return reachable(roots) === value.calls.length ? roots : []
}

/** A wire label can disambiguate tools in history, never authorize one.
 * Preserve foreign server names even if a tool looks like a local shell/file operation.
 * Legacy transports prepended the same nonce to both the server and the tool. */
function activityToolName(name: string, server: unknown) {
  const qualified = /^mcp__([A-Za-z0-9_.-]{1,64}?)__(.+)$/.exec(name)
  if (qualified && server === undefined) {
    server = qualified[1]
    name = qualified[2]!
  }
  const bridge = typeof server === 'string' && /^dshteam_([a-f0-9]{16})$/.exec(server)
  if (bridge && name.startsWith(`${bridge[1]}_`)) name = name.slice(17)
  if (server === 'dsh' || bridge) {
    // A DSH connector keeps its qualified name inside the bridge envelope.
    const nested = /^mcp__([A-Za-z0-9_.-]{1,64}?)__(.+)$/.exec(name)
    if (!nested) return { name }
    server = nested[1]
    name = nested[2]!
  }
  if (server === undefined) return { name }
  const source = typeof server === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(server) ? `MCP · ${server}` : 'MCP'
  return { name, source }
}

/** These display blocks never enter the agent loop, model context or permission system. */
export function nativeActivityToolBlock(
  row: AcpActivityView,
  externalAgentLabel?: string,
  externalAgentStatusLabel?: (status: string) => string,
  translateOutput?: ActivityNodeProps['t'],
  value: unknown = detailValue(row),
): ToolCallBlock {
  if (row.status === 'unfinished')
    throw new Error('An ACP activity without a reported result cannot be projected as a native tool result')
  const detail = record(value) ? value : {}
  const externalDelegations = Array.isArray(detail.externalDelegations)
    ? detail.externalDelegations.flatMap((item) =>
        record(item) && typeof item.label === 'string' && item.label.length > 0
          ? [
              {
                label: item.label,
                status: typeof item.status === 'string' ? item.status : 'unfinished',
              },
            ]
          : [],
      )
    : []
  const raw = detail.rawInput
  const mcp = record(raw) && typeof raw.tool === 'string' && record(raw.arguments)
  let input: unknown = mcp ? raw.arguments : raw
  const presentation = translateOutput === undefined ? row.presentation : activityTitle(row, translateOutput, value)
  let name = typeof detail.toolName === 'string' ? detail.toolName : presentation
  if (detail.toolSource === 'claude:Edit') name = 'edit'
  else if (detail.toolSource === 'claude:Write') name = 'write'
  if (mcp) name = String(raw.tool)
  const reported = activityToolName(name, mcp ? raw.server : undefined)
  name = reported.name
  const command = record(input) ? (input.command ?? input.cmd) : undefined
  const terminal = terminalDetail(row, value)
  const diffs = activityDiffs(row, value)
  const file = record(input) ? (input.file_path ?? input.path) : undefined
  let meta: unknown
  if (reported.source) {
    name = `${reported.source} · ${name}`
  } else if (typeof command === 'string' && (!mcp || /^(bash|pwsh|exec_command|shell)$/i.test(name))) {
    name = /^(pwsh|powershell)$/i.test(name) ? 'pwsh' : 'bash'
    input = {
      ...(record(input) ? input : {}),
      command,
      ...(terminal?.cwd === undefined ? {} : { workdir: terminal.cwd }),
      // Native shell results with unknown exit status use the generic body;
      // do not fabricate a successful exit just to obtain a terminal card.
      ...(terminal?.exitCode === undefined && terminal?.signal === undefined ? {} : { description: presentation }),
    }
  } else if (diffs.length > 0) {
    name = row.display?.hostFileTool ?? (diffs.every((diff) => diff.oldText === null) ? 'write' : 'edit')
    const first = diffs[0]!
    input = {
      ...(record(input) ? input : {}),
      file_path: first.path,
      ...(name === 'write'
        ? { content: first.newText }
        : { old_string: first.oldText ?? '', new_string: first.newText }),
    }
    meta = { diffs }
  } else if (
    row.status === 'completed' &&
    name === 'write' &&
    record(input) &&
    typeof input.file_path === 'string' &&
    typeof input.content === 'string'
  ) {
    // DSH renders a settled write without hunks as a whole-file creation.
    // Keep its arguments and result in the generic view when the prior file is unknown.
    name = 'ACP · write'
  } else if (
    detail.toolKind === 'read' &&
    typeof file === 'string' &&
    record(input) &&
    input.pattern === undefined &&
    input.query === undefined
  ) {
    name = 'read'
    input = { ...(record(input) ? input : {}), file_path: file }
    // Numbered output does not report the file total, even when it starts at 1.
    // Keep that output in the native IO body instead of fabricating Read metadata.
  } else if (
    detail.toolKind === 'read' &&
    detail.toolName === 'exec_command' &&
    raw === undefined &&
    detail.toolSource === undefined &&
    detail.hostProgramCalls === undefined &&
    Array.isArray(detail.locations) &&
    detail.locations.length === 1
  ) {
    // Codex can report a read with a title and one location but no arguments.
    // A location is a display hint, never an openable file argument.
    const location = detail.locations[0]
    const path = record(location) ? location.path : undefined
    if (typeof path === 'string' && isAbsoluteWorkspacePath(path) && !/[/\\]$|\[(redacted|truncated)\]/u.test(path)) {
      const { name: fileName } = pathPartsOf(path)
      if (isToolFileLabel(fileName) && row.presentation.includes(fileName)) {
        name = 'read'
        input = { description: fileName }
      }
    }
  }
  const target = record(input) ? (input.file_path ?? input.path) : undefined
  const path =
    diffs.length <= 1 && (name === 'read' || name === 'write' || name === 'edit')
      ? operationFilePath(detail, target)
      : undefined
  if (path !== undefined) meta = { ...(record(meta) ? meta : {}), path }
  if (externalAgentLabel !== undefined && externalDelegations.length > 0) {
    const labels = externalDelegations.map((item) =>
      externalAgentStatusLabel === undefined
        ? `${item.label} · ${item.status}`
        : `${item.label} · ${externalAgentStatusLabel(item.status)}`,
    )
    name = `${externalAgentLabel} · ${labels.join(', ')} · ${name}`
  }
  const callId = `acp:${row.ownerDshSessionId}:${row.promptAnchorMessageId}:${row.activityId}`
  const argsRaw = input === undefined ? '{}' : typeof input === 'string' ? input : JSON.stringify(input)
  const args = PartialArguments.fromText(argsRaw)
  if (row.status === 'running')
    return { callId, name, phase: 'start', args, argsRaw, turn: 0, step: 0, time: row.time, subCalls: [] }
  const shell = name === 'bash' || name === 'pwsh'
  const hostOutcome = shell ? activityHostTerminalOutcome(value, row.ownerDshSessionId) : undefined
  const hostProcessFailed =
    hostOutcome !== undefined &&
    (hostOutcome.signal !== null || (hostOutcome.exitCode !== null && hostOutcome.exitCode !== 0))
  const subCalls = programSubCalls(detail.hostProgramCalls, translateOutput)
  const rawOutput = subCalls.length
    ? (mcpEnvelopeContent(detail.rawOutput, true) ?? detail.rawOutput)
    : detail.rawOutput
  const display =
    translateOutput === undefined
      ? undefined
      : activityToolOutput(
          shell ? (terminal?.output ?? rawOutput) : rawOutput,
          toolDisplayContent(detail, row.status === 'failed' || row.status === 'cancelled'),
          translateOutput,
          shell ? terminal : undefined,
        )
  let output = display?.text ?? contentText(rawOutput ?? detail.content)
  if (shell && terminal !== undefined) {
    if (translateOutput === undefined) output = terminal.output ?? output
    if (terminal.signal !== undefined) output += `\n[killed by signal: ${terminal.signal}]`
    else if (terminal.exitCode != null) {
      if (
        terminal.exitCode !== 0 &&
        output &&
        (row.status === 'failed' || (hostProcessFailed && row.status !== 'cancelled'))
      ) {
        output = failedCommandSummary(output, terminal.exitCode, translateOutput) + '\n' + output
      } else output += `\n[exit code: ${terminal.exitCode}]`
    }
  }
  // DSH infers exit 0 from a described shell result when a later note
  // obscures its final status line. Its Bash row cannot expand split results.
  // Keep the complete input and output in the generic tool view instead.
  if (
    shell &&
    terminal?.signal === undefined &&
    terminal?.exitCode === undefined &&
    record(input) &&
    input.description !== undefined &&
    input.run_in_background !== true &&
    display &&
    display.items.length > 1
  )
    name = `ACP · ${name}`
  return {
    kind: 'tool-result',
    callId,
    name,
    args,
    seq: row.activitySeq,
    time: row.time,
    callTime: null,
    call: { name, argsRaw },
    content: output === '' ? [] : [{ type: 'text', text: output }],
    isError: row.status === 'failed' || row.status === 'cancelled' || hostProcessFailed,
    subCalls,
    ...(row.status === 'cancelled' ? { error: { name: 'Interrupted', code: 'interrupted' } } : {}),
    ...(meta === undefined ? {} : { meta }),
  }
}

export function renderNativeActivityTool(
  props: Omit<ChatNodeViewProps, 't'> & PropsRenderFactories,
  row: AcpActivityView,
  t: ActivityNodeProps['t'],
): ReactNode {
  return h(NativeActivityTool, { owner: props, row, t })
}

function NativeActivityTool({
  owner,
  row,
  t,
}: {
  owner: Omit<ChatNodeViewProps, 't'> & PropsRenderFactories
  row: AcpActivityView
  t: ActivityNodeProps['t']
}): ReactNode {
  // locale.bind() keeps its identity when the language changes. Resolve this
  // presentation on every render; the disclosure owner below remains stable.
  const detail = useMemo(() => detailValue(row), [row.rawDetail, row.rawDetailRef])
  const block = nativeActivityToolBlock(
    row,
    t('activity.externalAgent'),
    (status) => {
      const statusKey =
        status === 'running' || status === 'completed' || status === 'failed' || status === 'cancelled'
          ? status
          : 'unfinished'
      return t(`activity.externalAgentStatus.${statusKey}` as AcpLocaleKey)
    },
    t,
    detail,
  )
  const props: NativeToolOwner = {
    ...nativeOwner(owner),
    // Sidecar call IDs have no native trajectory event to inspect.
    inspectCall: undefined,
    node: { ...owner.node, kind: 'tool-call', data: { root: block } },
  }
  const supplement = useMemo(() => {
    // Only a successful adapter-projected root diff suppresses generic output.
    // Read has no invented lines metadata; Bash renders the mapped output text.
    // RC.4 still renders applied hunks when the intended arguments are invalid.
    if (
      !('kind' in block) ||
      block.isError ||
      (block.name !== 'write' && block.name !== 'edit') ||
      !record(block.meta) ||
      !Array.isArray(block.meta.diffs) ||
      block.meta.diffs.length === 0
    )
      return []
    if (!record(detail)) return []
    const output = activityToolOutput(detail.rawOutput, detail.content, t)
    const hasDisplayCaption = textContent(detail.content).some((text) => text.trim() !== '')
    return output.hasUnrepresentedSupplement || hasDisplayCaption
      ? output.items.filter((item) => item.kind !== 'diff' && item.text !== '')
      : []
  }, [block, detail, t])
  const deferredWait = useMemo(() => {
    return (
      activityHostToolControlOutcome(detail, row) !== undefined &&
      record(detail) &&
      !(Array.isArray(detail.content) && detail.content.length > 0)
    )
  }, [row, detail])
  // locale.bind() retains identity across native locale changes. Cache only
  // protocol facts; resolve human copy on every render. The authenticated
  // control message and receipt remain in the journal/diagnostics, not the card.
  const control = deferredWait
    ? {
        title: t('activity.control.waitTitle'),
        status: t('activity.control.notExecuted'),
        explanation: t('activity.control.teamReplyQueued'),
      }
    : undefined
  // Keep this owner stable as streamed or deferred content arrives. Changing
  // between the direct tree and this wrapper would discard a user's open state.
  // A program and its source use independent native disclosure hooks, even
  // before the program starts any subcalls.
  if (block.subCalls.length === 0 && block.name !== 'run_code' && block.name !== 'cua_run_code') {
    const card = h(NativeToolWithSupplement, { owner, props, supplement, control })
    const terminal = terminalDetail(row, detail)
    return h(
      NativeTerminalOutputNotice.Provider,
      {
        value:
          terminal !== undefined && !terminal.running && terminal.output === undefined
            ? t('activity.terminal.outputNotProvided')
            : undefined,
      },
      card,
    )
  }
  const tree = owner.renderFactorySlot('acp.native-tool', props)
  const omitted = record(detail) && record(detail.hostProgramCalls) ? detail.hostProgramCalls.omitted : undefined
  return block.subCalls.length > 0 && typeof omitted === 'number' && Number.isSafeInteger(omitted) && omitted > 0
    ? h(Fragment, null, tree, h('span', { className: css.status }, t('activity.subCallsOmitted', { count: omitted })))
    : tree
}

/** One disclosure invocation owns both the native row and its extra content.
 * Calling the bound hook twice creates independent states. This is confined to
 * an ACP root with no subcalls; ordinary native trees retain their own hooks. */
// DSH owns the diff. Keep captions and references in the same disclosure,
// without turning an Agent-supplied path into a delivered file or an action.
function toolSupplement(items: readonly ActivityToolOutputItem[]) {
  return h(
    'div',
    { className: css.toolSupplement, 'data-acp-tool-supplement': true },
    ...items.map(({ kind, text, reference }, index) => {
      if (!reference) return h('div', { key: index, className: css.caption }, text)
      const { name, mime, uri, hint } = reference
      const icon =
        kind === 'image'
          ? h(FileTypeIcon, { kind: 'image', size: 16 })
          : h(FileTypeIcon, { path: name ?? '', size: 16 })
      return h(
        'div',
        { key: index, className: css.reference, 'data-acp-reference': kind },
        h('span', { className: css.referenceIcon, 'aria-hidden': true }, icon),
        h(
          'div',
          null,
          name && h('bdi', { className: css.referenceTitle }, name),
          h('div', null, hint, mime && ' · ', mime && h('bdi', null, mime)),
          uri && h('bdi', { className: css.referenceUri }, uri),
        ),
      )
    }),
  )
}

function NativeToolWithSupplement({
  owner,
  props,
  supplement,
  control,
}: {
  owner: Omit<ChatNodeViewProps, 't'> & PropsRenderFactories
  props: NativeToolOwner
  supplement: readonly ActivityToolOutputItem[]
  control?: { title: string; status: string; explanation: string } | undefined
}): ReactNode {
  const disclosure = owner.useDisclosure()
  const useSharedDisclosure = useCallback(() => disclosure, [disclosure])
  return h(
    'div',
    {
      className: `${css.nativeToolOwner}${supplement.length === 0 ? '' : ` ${css.hasSupplement}`}`,
      'data-acp-tool-supplement-owner': true,
    },
    control === undefined
      ? owner.renderFactorySlot('acp.native-tool', { ...props, useDisclosure: useSharedDisclosure })
      : h(
          DisclosureRow,
          {
            className: css.row,
            rowClassName: css.rowSummary,
            titleClassName: css.presentation,
            title: control.title,
            icon: h(StateDot, { state: 'idle' }),
            open: disclosure.expanded,
            onToggle: disclosure.toggle,
            expandable: true,
            expandOnRowClick: true,
            keepContentWhenOpen: true,
            collapsedContent: h(
              'span',
              { className: css.status },
              h('span', { className: css.separator, 'aria-hidden': true }),
              control.status,
            ),
          },
          h(
            'div',
            { className: css.body, 'data-acp-host-control': 'deferred-team-message' },
            h('p', { className: css.externalText }, control.explanation),
          ),
        ),
    disclosure.expanded && supplement.length > 0 ? toolSupplement(supplement) : null,
  )
}
