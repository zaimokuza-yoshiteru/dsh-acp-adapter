import { createElement as h, useRef, useState } from 'react'
import { IconSearchOutlineMedium, Menu } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { catalogIdOf } from '../../contract/agent-config.ts'
import { catalogEntries } from '../data/catalog.ts'
import { draftFromCatalogEntry, type AcpAgentConfig, type AgentDraft } from '../data/logic.ts'
import type { AcpSectionWire, AcpTranslate } from './agent-settings-types.ts'
import { AgentIcon } from './AgentIcon.ts'
import css from './AcpSection.module.css'

export function LocalAgentScan({
  t,
  panel,
  agents,
  openAdd,
}: {
  t: AcpTranslate
  panel: Pick<AcpSectionWire, 'scanLocalAgents'>
  agents: Readonly<Record<string, AcpAgentConfig>>
  openAdd(seed: AgentDraft): void
}) {
  const [result, setResult] = useState<'idle' | 'loading' | 'failed' | string[]>('idle')
  const generation = useRef(0)
  const close = () => {
    generation.current++
    setResult('idle')
  }
  const scan = async () => {
    if (result !== 'idle') return close()
    const request = ++generation.current
    setResult('loading')
    try {
      const ids = await panel.scanLocalAgents()
      if (request === generation.current) setResult(ids)
    } catch {
      if (request === generation.current) setResult('failed')
    }
  }
  const configured = new Set(Object.entries(agents).map(([id, config]) => catalogIdOf(id, config)))
  const matches = Array.isArray(result) ? catalogEntries().filter((entry) => result.includes(entry.id)) : []
  const available = matches.filter((entry) => !configured.has(entry.id) && !Object.hasOwn(agents, entry.id))
  const status =
    result === 'loading'
      ? 'scanningLocal'
      : result === 'failed'
        ? 'scanFailed'
        : matches.length === 0
          ? 'scanEmpty'
          : 'scanConfigured'
  return h(Menu, {
    open: result !== 'idle',
    onClose: close,
    portal: true,
    align: 'end',
    dense: true,
    maxVisibleRows: 8,
    className: css.addMenu ?? '',
    anchor: h(
      'button',
      {
        type: 'button',
        className: css.addButton,
        onClick: scan,
        'aria-haspopup': 'menu',
        'aria-expanded': result !== 'idle',
        'aria-busy': result === 'loading',
      },
      h(IconSearchOutlineMedium, { size: 14 }),
      t('scanLocal'),
    ),
    items: available.length
      ? [
          { type: 'label', id: 'scan-heading', text: t('scanFound', { count: available.length }) },
          ...available.map(({ id, name }) => ({ id, label: name, icon: h(AgentIcon, { id, size: 17 }) })),
        ]
      : [],
    children: available.length
      ? null
      : h(
          'div',
          {
            role: 'status',
            style: {
              padding: '8px 12px',
              maxWidth: 'min(260px, 70vw)',
              whiteSpace: 'normal',
              fontSize: 13,
              lineHeight: 1.5,
            },
          },
          t(status),
        ),
    onSelect: (id: string) => {
      close()
      const seed = draftFromCatalogEntry(id)
      if (seed) openAdd(seed)
    },
  })
}
