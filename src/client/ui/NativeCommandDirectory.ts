import { createElement as h, useMemo, useState, type CSSProperties, type ReactNode } from 'react'
import { IconSearchOutlineMedium, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { TextSearchIndex } from '@deepseek-ai/dsh-util-text-search'
import type { AcpNativeCommandDirectory } from '../../contract/remote.ts'
import type { AgentControlTranslate } from './agent-session-controls.ts'
import { ScopedModal } from './ScopedModal.ts'
import css from './NativeCommandDirectory.module.css'

/** The native peer owns these names, including ones that also name DSH commands. */
export function NativeCommandDirectory({
  directory,
  owner,
  t,
  close,
}: {
  directory: AcpNativeCommandDirectory
  owner: string
  t: AgentControlTranslate
  close: () => void
}): ReactNode {
  const [query, setQuery] = useState('')
  // Preserve peer order for ties, including same-named commands with different arguments.
  const commandIndex = useMemo(
    () =>
      new TextSearchIndex(Array.from(directory.commands.entries()), ([, command]) => ({
        fuzzy: [command.name, '/' + command.name],
        substring: [command.description, command.inputHint],
      })),
    [directory.commands],
  )
  const commands = commandIndex.search(query)
  return h(ScopedModal, {
    open: true,
    className: css.dialog!,
    contentClassName: css.content!,
    title: t('agentCommandTitle', { agent: owner }),
    description: t('agentCommandsReadOnly'),
    closeLabel: t('recoveryClose'),
    onClose: close,
    children: h(
      'div',
      {
        className: css.commands,
        style: { '--acp-command-count': directory.commands.length } as CSSProperties,
      },
      directory.commands.length > 0 &&
        h(Input, {
          type: 'search',
          className: css.search!,
          icon: h(IconSearchOutlineMedium, { size: 16 }),
          ...{ 'data-modal-autofocus': '' },
          value: query,
          onChange: (event) => setQuery(event.currentTarget.value),
          placeholder: t('agentCommandSearchPlaceholder'),
          'aria-label': t('agentCommandSearch'),
        }),
      commands.length > 0
        ? h(
            'ul',
            // Scope pending End-key scrolling to the previous results while the search input keeps focus.
            { key: query, className: css.results, tabIndex: 0, 'aria-label': t('agentCommands') },
            ...commands.map(([index, command]) =>
              h(
                'li',
                { key: index },
                h('code', null, '/' + command.name),
                h(
                  'div',
                  null,
                  command.description && h('p', null, command.description),
                  command.inputHint && h('small', null, t('agentCommandHint', { hint: command.inputHint })),
                ),
              ),
            ),
          )
        : h(
            'p',
            { role: 'status', className: css.results },
            t(directory.commands.length ? 'agentCommandNoMatch' : 'agentCommandEmpty'),
          ),
    ),
  })
}
