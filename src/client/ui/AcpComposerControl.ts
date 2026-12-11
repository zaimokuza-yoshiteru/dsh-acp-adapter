import { createElement as h, Fragment, type ComponentProps } from 'react'
import { MountedAcpAgentControl } from './AcpAgentControl.ts'
import { useAccountPlanControl, type AccountPlanProps } from './AccountPlanControl.ts'

/** One toolbar entry owns session settings and the account panel it opens. */
export function AcpComposerControl(props: ComponentProps<typeof MountedAcpAgentControl> & AccountPlanProps) {
  const plan = useAccountPlanControl(props)
  return h(
    Fragment,
    null,
    h(MountedAcpAgentControl, {
      ...props,
      accountPlan: plan.action ? { action: plan.action, triggerProps: plan.triggerProps } : undefined,
    }),
    plan.panel,
  )
}
