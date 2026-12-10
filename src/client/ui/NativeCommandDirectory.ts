import { createElement as h, useState, type ReactNode } from 'react'
import { Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { AcpNativeCommandDirectory } from '../../contract/remote.ts'
import type { AgentControlTranslate } from './agent-session-controls.ts'
import { ScopedModal } from './ScopedModal.ts'
import css from './AcpAgentControl.module.css'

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
  const needle = query.trim().toLowerCase()
  const commands = directory.commands.filter(({ name, description }) =>
    ('/' + name + ' ' + description).toLowerCase().includes(needle),
  )
  return h(ScopedModal, {
    open: true,
    title: t('agentCommandTitle', { agent: owner }),
    description: t('agentCommandsReadOnly'),
    closeLabel: t('recoveryClose'),
    onClose: close,
    children: h(
      'div',
      { className: css.commands },
      directory.commands.length > 0 &&
        h(Input, {
          type: 'search',
          ...{ 'data-modal-autofocus': '' },
          value: query,
          onChange: (event) => setQuery(event.currentTarget.value),
          placeholder: t('agentCommandSearch'),
          'aria-label': t('agentCommandSearch'),
        }),
      commands.length > 0
        ? h(
            'ul',
            { tabIndex: 0, 'aria-label': t('agentCommands') },
            ...commands.map((command) =>
              h(
                'li',
                { key: command.name },
                h('code', null, '/' + command.name),
                command.description && h('div', null, command.description),
                command.inputHint && h('small', null, t('agentCommandHint', { hint: command.inputHint })),
              ),
            ),
          )
        : h('p', { role: 'status' }, t(directory.commands.length ? 'agentCommandNoMatch' : 'agentCommandEmpty')),
    ),
  })
}
