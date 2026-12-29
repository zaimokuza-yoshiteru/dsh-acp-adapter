import type { Context, Fiber } from '@deepseek-ai/cordis'
import { captureExecution } from '../composition/fiber-owner.ts'

/** A new registration per activation keeps previously captured tool steps revoked after a toggle. */
export function watchSessionTool(
  owner: Context,
  scope: Context,
  enabled: () => boolean,
  mount: (child: Context, current: () => boolean) => void,
) {
  let active: Fiber | undefined
  let generation = 0
  const ownerCurrent = captureExecution(owner)
  const scopeCurrent = captureExecution(scope)
  const refresh = async () => {
    if (!ownerCurrent() || !scopeCurrent() || enabled() === Boolean(active)) return
    const activation = ++generation
    if (active) {
      const previous = active
      active = undefined
      await previous.dispose()
    } else {
      const fiber = scope.plugin((child) => {
        const childCurrent = captureExecution(child)
        mount(child, () => ownerCurrent() && scopeCurrent() && childCurrent() && generation === activation && enabled())
      })
      active = fiber
      await fiber
    }
  }
  scope.effect(() => owner.on('loader/volatile-update', refresh))
  return refresh()
}
