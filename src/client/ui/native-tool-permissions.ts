/** Hand this composer's permission menu to DSH, including its full-access risk confirmation. */
export function openNativeToolPermissions(trigger: HTMLButtonElement | null, signal: AbortSignal): Promise<boolean> {
  const replacement = trigger?.closest<HTMLElement>('[data-acp-permission-replacement]')
  const composer = replacement?.closest('[data-composer-card]')
  const buttons = composer?.querySelectorAll<HTMLButtonElement>('[data-slot="conversation.input.permission"] button')
  const native = buttons?.length === 1 ? buttons[0] : undefined
  if (!trigger?.isConnected || !replacement || !native || native.disabled || signal.aborted)
    return Promise.resolve(false)
  const anchor = native.parentElement?.style.getPropertyValue('anchor-name')
  const doc = native.ownerDocument
  const win = doc.defaultView
  if (!anchor || !win || replacement.hasAttribute('data-acp-native-permissions-open')) return Promise.resolve(false)

  return new Promise((resolve) => {
    let menu: HTMLElement | undefined
    let confirmation: Element | null = null
    let frame: number | undefined
    const findMenu = () =>
      Array.from(doc.querySelectorAll<HTMLElement>('[role="menu"]')).find(
        (element) => element.style.getPropertyValue('position-anchor') === anchor,
      )
    const finish = () => {
      observer.disconnect()
      if (frame !== undefined) win.cancelAnimationFrame(frame)
      signal.removeEventListener('abort', abort)
      replacement.removeAttribute('data-acp-native-permissions-open')
      if (!signal.aborted && trigger.isConnected && (doc.activeElement === native || doc.activeElement === doc.body))
        trigger.focus({ preventScroll: true })
    }
    const abort = () => {
      // A replacement occupant must never receive a click intended for the original menu.
      if (native.isConnected && !native.disabled && (menu ?? findMenu())?.isConnected) native.click()
      finish()
      resolve(false)
    }
    const observeMenu = () => {
      if (menu) {
        if (menu.isConnected) return
        // The native picker disables its trigger while the acknowledgement dialog owns focus.
        if (native.disabled) confirmation ??= doc.activeElement?.closest('[role="dialog"]') ?? null
        if (!confirmation?.isConnected) finish()
        return
      }
      menu = findMenu()
      if (!menu) return
      if (doc.activeElement === native)
        menu.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true })
      resolve(true)
    }
    // DSH portals both the menu and its confirmation directly to this document's body.
    const observer = new MutationObserver(observeMenu)
    observer.observe(doc.body, { childList: true })
    signal.addEventListener('abort', abort, { once: true })
    replacement.setAttribute('data-acp-native-permissions-open', '')
    native.focus({ preventScroll: true })
    native.click()
    frame = win.requestAnimationFrame(() => {
      observeMenu()
      if (!menu) {
        finish()
        resolve(false)
      }
    })
  })
}
