import { createElement as h, Fragment, useLayoutEffect, useRef, type ComponentProps } from 'react'
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'

const adapterPackage = '@zaimokuza/dsh-acp-adapter'

/** DSH's native Modal portals to the body without retaining its caller's package scope. */
export function ScopedModal(props: ComponentProps<typeof Modal>) {
  const source = useRef<HTMLTemplateElement>(null)
  const content = useRef<HTMLTemplateElement>(null)
  const hasBody = props.children != null
  const hasFooter = props.footer != null
  useLayoutEffect(() => {
    const owner = source.current?.closest('[data-plugin]')?.getAttribute('data-plugin')
    const dialog = content.current?.closest('[role="dialog"][aria-modal="true"]')
    const overlay = dialog?.parentElement
    // @scope rules match descendants of the scope root. Include the card itself
    // by marking this Modal's presentation layer, as DSH's document portal does.
    if (
      owner !== adapterPackage ||
      !overlay?.matches('div[role="presentation"]') ||
      overlay.parentElement !== overlay.ownerDocument.body ||
      dialog?.closest('[data-plugin]')
    )
      return
    overlay.setAttribute('data-plugin', owner)
    return () => {
      if (overlay.getAttribute('data-plugin') === owner) overlay.removeAttribute('data-plugin')
    }
  }, [props.open, hasBody, hasFooter])

  // Templates generate no layout boxes. Keep an absent native body/footer absent.
  const marker = h('template', { ref: content })
  const body = hasBody ? h(Fragment, null, marker, props.children) : props.children
  const footer = !hasBody && hasFooter ? h(Fragment, null, marker, props.footer) : props.footer
  const anchor = props.open ? h('template', { ref: source }) : null
  return h(Fragment, null, anchor, h(Modal, { ...props, children: body, footer }))
}
