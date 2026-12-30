import { createElement as h, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { IconPlusOutlineMedium, IconSearchOutlineMedium, Menu } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { TextSearchIndex } from '@deepseek-ai/dsh-util-text-search'
import { draftFromCatalogEntry, emptyDraft, type AcpAgentConfig, type AgentDraft } from '../data/logic.ts'
import { catalogEntries, type AcpCatalogEntry } from '../data/catalog.ts'
import type { CatalogMatch } from '../../contract/catalog-command.ts'
import { availableLaunchers, scannedDraft } from './LocalAgentScan.ts'
import type { AcpSectionWire, AcpTranslate } from './agent-settings-types.ts'
import { adapterPackage } from './portal-scope.ts'
import { AgentIcon } from './AgentIcon.ts'
import css from './AcpSection.module.css'

export function AgentCatalogMenu({
  t,
  scan,
  addTrigger,
  readOnly,
  openAdd,
}: {
  t: AcpTranslate
  scan?: { panel: Pick<AcpSectionWire, 'scanLocalAgents'>; agents: Readonly<Record<string, AcpAgentConfig>> }
  addTrigger: RefObject<HTMLButtonElement | null>
  readOnly: boolean
  openAdd(seed: AgentDraft): void
}) {
  const [open, setAddMenuOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [result, setResult] = useState<CatalogMatch[] | 'loading' | 'failed'>('loading')
  const addMenuOpen = open && !readOnly
  const scanPanel = scan?.panel
  useEffect(() => {
    if (!addMenuOpen || !scanPanel) return
    let current = true
    void scanPanel.scanLocalAgents().then(
      (matches) => {
        if (current) setResult(matches)
      },
      () => {
        if (current) setResult('failed')
      },
    )
    return () => {
      current = false
    }
  }, [addMenuOpen, scanPanel])
  const addFooter = useRef<HTMLSpanElement>(null)
  // The native search field and footer share this menu's own portaled card.
  // Scope the card (including its anchor width), even when search has no matches.
  useLayoutEffect(() => {
    if (!addMenuOpen) return
    const owner = addTrigger.current?.closest('[data-plugin]')?.getAttribute('data-plugin')
    const card = addFooter.current?.closest('[data-menu-popup]')
    if (owner !== adapterPackage || !card || card.closest('[data-plugin]')) return
    card.setAttribute('data-plugin', owner)
    return () => {
      if (card.getAttribute('data-plugin') === owner) card.removeAttribute('data-plugin')
    }
  }, [addMenuOpen, addTrigger])
  useEffect(() => {
    const trigger = addTrigger.current
    if (!addMenuOpen || trigger === null) return
    const close = () => {
      if (addFooter.current?.closest('[role="menu"]')?.parentElement?.contains(trigger.ownerDocument.activeElement))
        trigger.focus({ preventScroll: true })
      setAddMenuOpen(false)
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.intersectionRatio === 0) close()
    })
    observer.observe(trigger)
    // Scrolling the trigger into view can queue a scroll event that arrives after the click.
    const anchorAtOpen = trigger.getBoundingClientRect()
    const onScroll = (event: Event) => {
      if (!(event.target instanceof Node) || !event.target.contains(trigger)) return
      const anchor = trigger.getBoundingClientRect()
      if (anchor.top !== anchorAtOpen.top || anchor.left !== anchorAtOpen.left) close()
    }
    const doc = trigger.ownerDocument
    doc.addEventListener('scroll', onScroll, true)
    return () => {
      observer.disconnect()
      doc.removeEventListener('scroll', onScroll, true)
    }
  }, [addMenuOpen, addTrigger])
  const customAgentItemId = 'custom'
  const catalog = useMemo(
    () =>
      addMenuOpen
        ? new TextSearchIndex(catalogEntries(), (entry) => ({
            fuzzy: [entry.name, entry.id],
            substring: [entry.command],
          }))
        : undefined,
    [addMenuOpen],
  )
  const matches = scan ? availableLaunchers(Array.isArray(result) ? result : [], scan.agents) : undefined
  const entries = (catalog?.search(query) ?? []).filter((entry) => !matches || matches.has(entry.id))
  const emptyMessage =
    !matches || matches.size
      ? t('catalogEmpty')
      : result === 'loading'
        ? t('scanningLocal')
        : result === 'failed'
          ? t('scanFailed')
          : result.length === 0
            ? t('scanEmpty')
            : t('scanConfigured')
  const verified = entries.filter((entry) => entry.verification === 'adapter-tested')
  const unverified = entries.filter((entry) => entry.verification === 'unverified')
  const catalogItem = (entry: AcpCatalogEntry) => {
    const detail = matches?.get(entry.id) ?? entry.version
    return {
      id: entry.id,
      label: h(
        'span',
        { className: css.catalogEntry, title: entry.name },
        h(AgentIcon, { id: entry.id, size: 17 }),
        h('span', { className: css.catalogName, 'data-acp-catalog-name': '' }, entry.name),
        detail === undefined ? null : h('span', { className: css.catalogVersion }, detail),
      ),
    }
  }
  return h(Menu, {
    open: addMenuOpen,
    portal: true,
    align: 'end',
    dense: true,
    maxVisibleRows: 10,
    search: {
      label: t('catalogSearch'),
      value: query,
      onChange: setQuery,
      clearLabel: t('catalogClear'),
      emptyMessage,
      skipAutoFocusOnTouch: true,
    },
    className: css.addMenu ?? '',
    listClassName: css.catalogMenu,
    minWidthFromAnchor: true,
    items: [
      ...(matches && entries.length
        ? [{ type: 'label' as const, id: 'scan-heading', text: t('scanFound', { count: entries.length }) }]
        : []),
      ...(verified.length === 0
        ? []
        : [
            {
              type: 'label' as const,
              id: 'verified-label',
              text: t('catalogVerified', { count: verified.length }),
            },
          ]),
      ...verified.map(catalogItem),
      ...(verified.length === 0 || unverified.length === 0
        ? []
        : [{ type: 'separator' as const, id: 'verification-divider' }]),
      ...(unverified.length === 0
        ? []
        : [
            {
              type: 'label' as const,
              id: 'unverified-label',
              text: t('catalogUnverified', { count: unverified.length }),
            },
          ]),
      ...unverified.map(catalogItem),
    ],
    footer: [
      {
        id: customAgentItemId,
        label: h(
          'span',
          { className: css.catalogEntry, ref: addFooter },
          h(IconPlusOutlineMedium, { size: 16 }),
          t('addCustom'),
        ),
      },
    ],
    onClose: () => {
      setAddMenuOpen(false)
    },
    onSelect: (id: string) => {
      setAddMenuOpen(false)
      if (id === customAgentItemId) {
        openAdd(emptyDraft())
        return
      }
      const seed = scan ? scannedDraft(id, matches?.get(id) ?? '', scan.agents) : draftFromCatalogEntry(id)
      if (seed !== undefined) openAdd(seed)
    },
    anchor: h(
      'button',
      {
        type: 'button',
        ref: addTrigger,
        ...(scan
          ? {
              'data-dsh-acp-scan': '',
              title: t('scanHint'),
              'aria-busy': addMenuOpen && result === 'loading',
            }
          : { 'data-dsh-acp-add': '' }),
        className: css.addButton,
        disabled: readOnly,
        'aria-haspopup': 'menu',
        'aria-expanded': addMenuOpen,
        onClick: () => {
          setQuery('')
          if (scan) setResult('loading')
          setAddMenuOpen((previous) => !previous)
        },
      },
      h(scan ? IconSearchOutlineMedium : IconPlusOutlineMedium, { size: 14 }),
      t(scan ? 'scanLocal' : 'addAgent'),
    ),
  })
}
