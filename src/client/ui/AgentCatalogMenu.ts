import { createElement as h, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { IconPlusOutlineMedium, Menu } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { TextSearchIndex } from '@deepseek-ai/dsh-util-text-search'
import { draftFromCatalogEntry, emptyDraft, type AgentDraft } from '../data/logic.ts'
import { catalogEntries, type AcpCatalogEntry } from '../data/catalog.ts'
import type { AcpTranslate } from './agent-settings-types.ts'
import { adapterPackage } from './portal-scope.ts'
import { AgentIcon } from './AgentIcon.ts'
import css from './AcpSection.module.css'

export function AgentCatalogMenu({
  t,
  addTrigger,
  readOnly,
  openAdd,
}: {
  t: AcpTranslate
  addTrigger: RefObject<HTMLButtonElement | null>
  readOnly: boolean
  openAdd(seed: AgentDraft): void
}) {
  const [addMenuOpen, setAddMenuOpen] = useState(false)
  const [query, setQuery] = useState('')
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
  const entries = catalog?.search(query) ?? []
  const verified = entries.filter((entry) => entry.verification === 'adapter-tested')
  const unverified = entries.filter((entry) => entry.verification === 'unverified')
  const catalogItem = (entry: AcpCatalogEntry) => ({
    id: entry.id,
    label: h(
      'span',
      { className: css.catalogEntry, title: entry.name },
      h(AgentIcon, { id: entry.id, size: 17 }),
      h('span', { className: css.catalogName, 'data-acp-catalog-name': '' }, entry.name),
      entry.version === undefined ? null : h('span', { className: css.catalogVersion }, entry.version),
    ),
  })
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
      emptyMessage: t('catalogEmpty'),
      skipAutoFocusOnTouch: true,
    },
    className: css.addMenu ?? '',
    listClassName: css.catalogMenu,
    minWidthFromAnchor: true,
    items: [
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
      const seed = draftFromCatalogEntry(id)
      if (seed !== undefined) openAdd(seed)
    },
    anchor: h(
      'button',
      {
        type: 'button',
        ref: addTrigger,
        'data-dsh-acp-add': '',
        className: css.addButton,
        disabled: readOnly,
        'aria-haspopup': 'menu',
        'aria-expanded': addMenuOpen,
        onClick: () => {
          setQuery('')
          setAddMenuOpen((previous) => !previous)
        },
      },
      h(IconPlusOutlineMedium, { size: 14 }),
      t('addAgent'),
    ),
  })
}
