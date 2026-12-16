import { createElement as h, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { IconSearchOutlineMedium, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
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
  const list = useRef<HTMLUListElement>(null)
  const needle = query.trim().toLowerCase()
  // A peer may advertise the same name with different descriptions or arguments.
  const commands = Array.from(directory.commands.entries()).filter(([, { name, description, inputHint }]) =>
    `/${name} ${description} ${inputHint ?? ''}`.toLowerCase().includes(needle),
  )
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
          onChange: (event) => {
            if (list.current) list.current.scrollTop = 0
            setQuery(event.currentTarget.value)
          },
          placeholder: t('agentCommandSearchPlaceholder'),
          'aria-label': t('agentCommandSearch'),
        }),
      commands.length > 0
        ? h(
            'ul',
            { ref: list, className: css.results, tabIndex: 0, 'aria-label': t('agentCommands') },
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
