import { createElement as h, useState, type ReactNode } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ConversationNodeDefinitionInput } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { DisclosureRow, FileTypeIcon } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { isToolFileLabel, maxToolFiles, toolFilesRecord, type ToolFiles } from '../../contract/tool-files.ts'
import css from './AcpActivityNode.module.css'

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface ConversationTurnDataMap {
    'acp-tool-files': ToolFiles
  }
}

function validRecord(data: unknown): data is ToolFiles {
  if (typeof data !== 'object' || data === null || !('turn' in data) || !('files' in data)) return false
  return (
    typeof data.turn === 'number' &&
    Number.isSafeInteger(data.turn) &&
    data.turn >= 1 &&
    Array.isArray(data.files) &&
    data.files.length > 0 &&
    data.files.length <= maxToolFiles &&
    data.files.every(isToolFileLabel) &&
    (!('truncated' in data) || data.truncated === true)
  )
}

/** Optional turn artifact. Prefer the native workspace summary whenever available. */
export const acpToolFilesDefinition: ConversationNodeDefinitionInput<ToolFiles | null> = {
  kind: 'acp-tool-files',
  match: {
    [toolFilesRecord](event) {
      if (!('ignorable' in event) || !event.ignorable || !validRecord(event.data)) return null
      return { id: String(event.data.turn), role: 'start' }
    },
    'workspace/changes'(event) {
      const data: unknown = event.data
      if (typeof data !== 'object' || data === null || !('turn' in data) || !Number.isSafeInteger(data.turn))
        return null
      return { id: String(data.turn), role: 'start' }
    },
  },
  start: (_, { event }) => (String(event.type) === toolFilesRecord && validRecord(event.data) ? event.data : null),
  update: ({ state }, { event }) => {
    if (!state || String(event.type) !== toolFilesRecord || !validRecord(event.data)) return null
    if (state.truncated) return state
    const files = new Set([...state.files, ...event.data.files])
    const truncated = event.data.truncated || files.size > maxToolFiles
    if (!truncated && files.size === state.files.length) return state
    return { turn: state.turn, files: [...files].slice(0, maxToolFiles), ...(truncated && { truncated: true }) }
  },
  buildLocationData: ({ state }, scope, previous) => {
    if (scope !== 'turn' || !state) return null
    if (previous?.kind === 'turn' && previous.key === 'acp-tool-files' && previous.value === state) return previous
    return { kind: 'turn', turn: state.turn, key: 'acp-tool-files', value: state }
  },
}

type FileProps = PropsLocale<'acpActivity'> & {
  useShowCodeDiff: (select: (enabled: boolean) => boolean) => boolean
}

export function AcpToolFiles(props: PropsRuntime<'conversation.chat.turnTail'> & FileProps): ReactNode {
  const files = props.turn.data.get('acp-tool-files')
  return files ? h(ConfirmedFiles, { files, t: props.t, useShowCodeDiff: props.useShowCodeDiff }) : null
}

function ConfirmedFiles({ files, t, useShowCodeDiff }: FileProps & { files: ToolFiles }): ReactNode {
  const [open, setOpen] = useState(false)
  if (!useShowCodeDiff((value) => value)) return null
  const [first] = files.files
  const single = files.files.length === 1 && !files.truncated
  const title = single
    ? t('activity.fileChange', { file: first! })
    : t(files.truncated ? 'activity.fileChangesLimited' : 'activity.fileChanges', { count: files.files.length })
  return h(
    'div',
    { className: css.changedFiles, 'data-acp-tool-files': files.turn, 'data-turn-card': true },
    h(
      DisclosureRow,
      {
        title,
        icon: single ? h(FileTypeIcon, { path: first!, size: 20 }) : h(FileTypeIcon, { kind: 'code', size: 20 }),
        open,
        expandable: !single,
        expandOnRowClick: !single,
        onToggle: () => setOpen((value) => !value),
      },
      open
        ? h(
            'ul',
            null,
            files.files.map((path) =>
              h('li', { key: path }, h(FileTypeIcon, { path, size: 16 }), h('bdi', null, path)),
            ),
          )
        : null,
    ),
  )
}
