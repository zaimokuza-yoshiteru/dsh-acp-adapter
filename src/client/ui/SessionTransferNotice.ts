import { createElement as h, useMemo } from 'react'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-store'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { acpAgentIdFromRoute } from '../../contract/agent-config.ts'
import type { AcpScopeSnapshot } from '../data/logic.ts'
import { includesRoute, type UseRouteOwnership } from '../data/managed-routes.ts'
import { draftReferences, referenceScope } from '../data/reference-scope.ts'
import { selectedAgentProvider, useComposerDefault, type ComposerDefaultProvider } from './composer-provider.ts'
import css from './SessionHandoff.module.css'

type Props = PropsRuntime<'conversation.input.dock'> &
  PropsLocale<'acpActivity'> &
  ComposerDefaultProvider & {
    useRouteOwnership: UseRouteOwnership
    useAgentSettings: SnapshotSelectorHook<AcpScopeSnapshot>
  }

// Do not load the default catalog or subscribe to workspaces for ordinary text.
export function SessionTransferNotice(props: Props) {
  const legacy = props.useProjection('acpExecution', (view) => view?.legacyToolEnvironment === true)
  const references = props.useInput(({ draft }) => draftReferences(draft))
  return legacy || references ? h(Notice, { ...props, legacy, references }) : null
}

function Notice({
  sessionId,
  useProjection,
  useRouteOwnership,
  useWorkspaces,
  useAgentSettings,
  getDefaultProvider,
  watchDefaultProvider,
  references,
  legacy,
  t,
}: Props & { legacy: boolean; references: string }) {
  const fallback = useComposerDefault(getDefaultProvider, watchDefaultProvider)
  const provider = selectedAgentProvider(useProjection('modelSelection'), fallback)
  const owned = useRouteOwnership((routes) => includesRoute(routes.providers, provider))
  const id = provider && owned ? acpAgentIdFromRoute(provider) : undefined
  const name = useAgentSettings((state) =>
    id && state.status === 'ready' ? state.value?.agents?.[id]?.name : undefined,
  )
  const workspaces = useWorkspaces((state) => state.items)
  const scope = useMemo(() => referenceScope(sessionId, workspaces, references), [sessionId, workspaces, references])
  if (!id || (!legacy && scope === 'same')) return null
  return h(
    'div',
    { className: css.dock, role: 'status' },
    legacy && h('span', { 'data-acp-legacy-tool-environment': '' }, t('legacyToolEnvironment')),
    scope !== 'same' &&
      h(
        'span',
        { 'data-acp-reference-scope': scope },
        t(scope === 'cross' ? 'crossWorkspaceReference' : 'unknownWorkspaceReference', { agent: name || id }),
      ),
  )
}
