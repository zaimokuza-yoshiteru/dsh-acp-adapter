import { ConversationNavigation } from './coordinator/conversation-navigation.ts'
import { approvalDraftRevision, createApprovalPreview } from './coordinator/approval-preview.ts'
/** Native browser integration for ACP sessions and activity. */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ComposerChainProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { ClientRemoteAccess } from '@deepseek-ai/dsh-api-remote-access/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import {
  independentSessionNavigation,
  localSessionDirectory,
  reconcileIndependentChild,
  openIndependentChild,
  sourcePresetUnavailable,
  type IndependentSessionAction,
  isConversationRetained,
  openSubagentAside,
} from './coordinator/native-session-navigation.ts'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { AcpActivityNode } from './ui/AcpActivityNode.ts'
import { installStatsSupport } from './ui/statistics.ts'
import { installTimelineSupport } from './ui/timeline.ts'
import {
  acpPromptAnchorDefinition,
  createAcpEffectiveRouteDefinition,
  followAcpActivityDefinitions,
} from './ui/activity-definitions.ts'
import { installNativePermissionControl } from './ui/native-permission-control.ts'
import { installMemberModelPickerGuard } from './ui/member-model-picker.ts'
import { installNativeToolRenderer } from './ui/native-tool-renderer.ts'
import { installAcpAssistantStream } from './ui/AcpAssistantStream.ts'
import { installAcpFileLinks } from './ui/acp-file-links.ts'
import { AcpActivityJournalHub } from './data/activity-journal.ts'
import { AcpUiFeedback, followAcpQuestionLimitations, type AcpUiOutcome } from './data/feedback.ts'
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import { UnroutedHistoryDock } from './ui/UnroutedHistoryDock.ts'
import { RemovedAgentBlocks, RemovedAgentDock } from './ui/RemovedAgentDock.ts'
import { UnsentModelSwitchInput } from './ui/UnsentModelSwitchInput.ts'
import { SessionHandoffClient } from './coordinator/session-handoff.ts'
import { SessionTransferNotice } from './ui/SessionTransferNotice.ts'
import { HandoffComposer, HandoffDock } from './ui/SessionHandoff.ts'
import { AcpToolFiles, acpToolFilesDefinition } from './ui/AcpToolFiles.ts'
import { automaticHandoffInputDefinition } from './ui/handoff-input-definition.ts'
import { CrossBackendCoordinator } from './coordinator/cross-backend-coordinator.ts'
import { AcpNativeForkCoordinator, type NativeForkFailure } from './coordinator/native-fork.ts'
import { createNativeForkJournal } from './coordinator/native-fork-journal.ts'
import { CreatedSessionDock } from './ui/CreatedSessionDock.ts'
import { CrossBackendSurface } from './ui/CrossBackendModal.ts'
import { AcpOutcomeToast } from './ui/AcpOutcomeToast.ts'
import { AcpRecoveryDock, DeliveryStatusAction } from './ui/AcpRecoveryDock.ts'
import { AcpNativeForkRecovery } from './ui/AcpNativeForkRecovery.ts'
import { AccountPlanControl } from './ui/AccountPlanControl.ts'
import { accountRevision } from './ui/account-query.ts'
import { createComposerReview, createComposerSnapshot } from './data/stores/composer-review.ts'
import { AcpChatModeNotice, MountedAcpAgentControl } from './ui/AcpAgentControl.ts'
import {
  AcpExternalSubagentComposer,
  followExternalSubagentRecords,
  selectExternalSubagentRecord,
} from './ui/AcpExternalSubagentComposer.ts'
import type { SessionAccessSource } from './ui/session-action-access.ts'
import { AcpDelegationOption, AcpDelegationPane } from './ui/AcpTeamManagement.ts'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-ui-subagent/client'
import { CreatedAgentSessions } from './ui/CreatedAgentSessions.ts'
import { AcpTeamApprovals } from './ui/AcpTeamApprovals.ts'
import type { AcpTeamApprovalActions } from './ui/AcpTeamApprovals.ts'
import { followNativeSubagentUi } from './ui/native-team-ui-lifecycle.ts'
import { resolveCrossBackendLocation } from './data/cross-backend-controller.ts'
import { AcpPanelController } from './data/controller.ts'
import { createComposerCatalog } from './coordinator/composer-catalog.ts'
import { ManagedAcpRouteCatalog } from './data/managed-routes.ts'
import { createAcpPanelStore } from './data/stores/panel-store.ts'
import type { AcpPanelStoreActions } from './data/stores/panel-store.ts'
import { AcpSection } from './ui/AcpSection.ts'
import { AcpPermissionQuestion, createAcpPermissionQuestionStore } from './ui/acp-permission-question.ts'
import { isAcpPermissionQuestion } from './ui/permission-question-carrier.ts'
import { nativeRequestAttribute, revealChildRequest } from './ui/reveal-child-request.ts'
import { actionableChildRequest, teamRequestSource } from './ui/team-approval-actions.ts'
import type { AcpSectionWire } from './ui/AcpSection.ts'
import { ACP_SETTINGS_NS, withSavedEnvironment } from './data/logic.ts'
import type { AcpSettings, AcpScopeSnapshot } from './data/logic.ts'
import { IconQuestionOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { createAcpAuditEntry } from './ui/AcpAuditEntry.ts'
import { AcpAuditNavigation, auditAccessCurrent } from './ui/audit-view-visibility.ts'
import { createAcpJsonStringWrapping, type AcpJsonStringWrapping } from './ui/json-tree.ts'
import { en, zh } from './ui/locales.ts'
import type { AcpRemoteLike, AcpRecoveryView } from './data/acp-remote.ts'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { IWorkspaces } from '@deepseek-ai/dsh-api-workspace-controller/client'
import contribution from '../../lib/typert.remote-client.js'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    acpActivity: import('./ui/locales.ts').AcpLocaleKey
    'settings.acp': import('./ui/locales.ts').AcpLocaleKey
  }
}

export const inject = [
  'uiConversation',
  'contextMenus',
  'modules',
  'slots',
  'locale',
  'remote',
  'remoteAccess',
  'sessions',
  'workspaces',
  'uiWorkspace',
  'layout',
  'sidebarRight',
  'configForms',
  'remote:models',
  'remote:settings',
  'remote:session',
  'remote:workspace',
] as const

const forkOutcomes: Readonly<Record<NativeForkFailure, AcpUiOutcome>> = {
  'workspace-attach': 'fork-workspace-attach-failed',
  storage: 'fork-storage-failed',
  'access-denied': 'fork-access-denied',
  'auth-required': 'fork-auth-required',
  unavailable: 'fork-unavailable',
  'fork-unsupported': 'fork-unsupported',
  'fork-history-unsupported': 'fork-history-unsupported',
  'invalid-seed': 'fork-invalid-seed',
  'source-conflict': 'fork-source-conflict',
  'child-bound': 'fork-child-bound',
  'source-unavailable': 'fork-source-unavailable',
  'child-changed': 'fork-child-changed',
}

/** Normalize ACP presentation facts and compose the registered native UI. */
async function registerUi(ctx: ClientContext): Promise<void> {
  const navigation = new ConversationNavigation(ctx)
  const acpRemote: AcpRemoteLike = ctx.remote.dshAcp
  const form = ctx.configForms.get<AcpSettings>(ACP_SETTINGS_NS)
  const mirror = ctx.configForms.describe()
  let last: { source: AcpScopeSnapshot; projected: AcpScopeSnapshot } | undefined
  const settingsScope = {
    subscribe: (listener: () => void) => form.subscribe(listener),
    getSnapshot() {
      const source = form.getSnapshot()
      if (last?.source === source) return last.projected
      const view = mirror.getSnapshot().view?.namespaces.find(({ ns }) => ns === ACP_SETTINGS_NS)
      const projected = withSavedEnvironment(source, view)
      last = { source, projected }
      return projected
    },
  }
  const sessionAccessSource: SessionAccessSource = (sessionId, action) => {
    // Host and Client merge different RemoteAccess faces into Cordis Context.
    // This UI reads only the published Client source, and never grants on absence.
    const access = ctx.get('remoteAccess') as unknown as ClientRemoteAccess | undefined
    return typeof access?.source === 'function' ? access.source('session', sessionId, action) : undefined
  }
  ctx.slots.inject('conversation.session.header.utilities', () =>
    ctx.slots.register(
      {
        name: 'conversation.session.header.utilities',
        id: 'dsh-acp-created-sessions',
        order: 50,
        locale: 'acpActivity',
        inject: (source) => ({
          access: sessionAccessSource,
          hooks: { agentSettings: settingsScope },
          navigate: (id: SessionId) => navigation.from(source)(id),
          load: async (source: string) => {
            const result = await acpRemote.createdAgentSessions(source)
            if (!result.ok) throw result.error
            return result.value
          },
        }),
      },
      CreatedAgentSessions,
    ),
  )
  const journalHub = new AcpActivityJournalHub(acpRemote, ctx.remote)
  const sessions = ctx.get('sessions') as unknown as ISessions
  const workspaces = ctx.get('workspaces') as unknown as IWorkspaces
  const openProjectedChild = (parentSessionId: string, childSessionId: string): void => {
    openSubagentAside(ctx.sidebarRight, {
      parentSessionId: parentSessionId as SessionId,
      childSessionId: childSessionId as SessionId,
      mode: 'one-shot',
    })
  }
  const managedRoutes = new ManagedAcpRouteCatalog(async () => {
    const result = await acpRemote.ownedProviderRoutes()
    return result.ok ? result.value : undefined
  })
  ctx.effect(() => {
    const updated = ctx.remote.$on('llm/adapters-updated', () => {
      void managedRoutes.refresh()
    })
    const reset = ctx.on('connection/reset', () => managedRoutes.reset())
    return () => {
      updated()
      reset()
      managedRoutes.dispose()
    }
  }, 'dsh-acp: managed route catalogue')
  await managedRoutes.refresh()
  const panelController = new AcpPanelController({
    scope: settingsScope,
    mutate: (ops, revision) => form.mutate(ops, revision),
    reload: () => mirror.ensure({ refresh: true }),
    refusedMessage: () => ctx.locale.bind('settings.acp')('settingsWriteRefused'),
    remote: acpRemote,
  })
  const feedback = new AcpUiFeedback()
  const sessionTitle = (id: string) => {
    const summary = sessions.list.getSnapshot().byId[id as SessionId]
    return summary?.title ?? summary?.displayTitle ?? null
  }
  const nativeFork = new AcpNativeForkCoordinator({
    fork: (source, onCreated, options) => ctx.uiWorkspace.forkSession(source, onCreated, options),
    scope: (source) => acpRemote.nativeForkScope(source),
    unsupported: (source, atSeq, scope) => acpRemote.nativeForkUnsupported(source, atSeq, scope),
    prepare: (source, atSeq, scope, operationId, child) =>
      acpRemote.prepareNativeFork(source, atSeq, scope, operationId, child),
    journal: (scope, source, atSeq) => createNativeForkJournal(() => sessionStorage, scope, source, atSeq),
    register: (child, source, atSeq, handle, scope) =>
      acpRemote.registerNativeFork(child, source, atSeq, handle, scope),
    open: (child) => ctx.uiWorkspace.openSession(child),
    failed: (source, child, reason) =>
      feedback.report(reason === undefined ? 'fork-failed' : forkOutcomes[reason], {
        id: child ?? source,
        // A refused fork stays in the source conversation. A recovery
        // notice still needs the exact child id to locate that branch.
        title: child === undefined ? sessionTitle(source) : null,
      }),
  })
  ctx.effect(() => nativeFork.dispose, 'dsh-acp: native fork coordinator')
  ctx.effect(
    () =>
      followAcpQuestionLimitations((listener) => ctx.remote.$on('api-session/error', listener), feedback, sessionTitle),
    'dsh-acp: child question limitation feedback',
  )
  const jsonStringWrapping = createAcpJsonStringWrapping()
  const formatLocale = () => {
    const { active } = ctx.locale.getLocale()
    return active === 'zh' ? 'zh-CN' : active
  }
  const modelSettings = () => {
    const navigation = ctx.get('settingsNavigation', false) as { open(target: { section: string }): void } | undefined
    if (!navigation || typeof navigation.open !== 'function') return undefined
    return ctx.slots
      .entriesOfSlot('settings.section')
      .some((entry) => entry.options.id === 'models' && entry.module === '@deepseek-ai/dsh-client-ui-settings-models')
      ? navigation
      : undefined
  }
  const panelWire: AcpSectionWire = {
    get openModelSettings() {
      return modelSettings() ? () => modelSettings()?.open({ section: 'models' }) : undefined
    },
    formatLocale,
    storageUsage: async () => {
      const result = await acpRemote.storageUsage()
      if (!result.ok) throw result.error
      return result.value
    },
    scanLocalAgents: async () => {
      const result = await acpRemote.scanLocalAgents()
      if (!result.ok) throw result.error
      return result.value
    },
    scheduleStorageCompaction: async (enabled) => {
      const result = await acpRemote.scheduleStorageCompaction(enabled)
      if (!result.ok) throw result.error
      return result.value
    },
    accountUsage: async (target, refresh, peek, automatic) => {
      const revision = accountRevision(target, settingsScope.getSnapshot())
      const result = await acpRemote.accountUsage(target.id, refresh, peek, automatic, revision)
      if (!result.ok) throw new Error('Account information unavailable')
      accountRevision(target, settingsScope.getSnapshot())
      return result.value
    },
    refreshHealth: (recheck) => {
      void panelController.refreshHealth(recheck)
    },
    refreshAgentHealth: (agentId) => {
      void panelController.refreshAgentHealth(agentId)
    },
    saveAgent: (editingId, draft) => panelController.saveAgent(editingId, draft),
    deleteAgent: (id) => panelController.deleteAgent(id),
    notifyOutcome: feedback.report,
    setSessionTool: (name, enabled) => panelController.setSessionTool(name, enabled),
    setDelegationInteraction: (value) => panelController.setDelegationInteraction(value),
    setFollowParentMode: (enabled) => panelController.setFollowParentMode(enabled),
    setExpandAgentSettings: (enabled) => panelController.setExpandAgentSettings(enabled),
    setAiApproval: (enabled) => panelController.setAiApproval(enabled),
    setHighRiskAction: (action) => panelController.setHighRiskAction(action),
    selectReviewModel: (selection, enable) => panelController.selectReviewModel(selection, enable),
    countBoundSessions: (id) => panelController.countBoundSessions(id),
  }
  ctx.uiConversation.events.register(createAcpEffectiveRouteDefinition())
  ctx.uiConversation.events.register(acpPromptAnchorDefinition)
  ctx.uiConversation.events.register(automaticHandoffInputDefinition)
  ctx.uiConversation.events.register(acpToolFilesDefinition)
  ctx.slots.inject('conversation.chat.turnTail', () =>
    ctx.slots.register(
      {
        name: 'conversation.chat.turnTail',
        id: 'dsh-acp-tool-files',
        locale: 'acpActivity',
        inject: () => ({ hooks: { showCodeDiff: ctx.configForms.developerTools.enabled } }),
      },
      AcpToolFiles,
    ),
  )
  ctx.effect(
    () => followAcpActivityDefinitions(managedRoutes, (definition) => ctx.uiConversation.events.register(definition)),
    'dsh-acp: route-owned activity history',
  )
  ctx.effect(() => ctx.locale.register('acpActivity', { zh, en }), 'dsh-acp: activity dictionaries')
  ctx.effect(() => ctx.locale.register('settings.acp', { zh, en }), 'dsh-acp: settings dictionaries')
  ctx.slots.inject('conversation.composer', () =>
    followExternalSubagentRecords(sessions.list, (records) =>
      ctx.slots.register(
        {
          name: 'conversation.composer',
          priority: -11,
          select: (owner: ComposerChainProps) => selectExternalSubagentRecord(owner, records),
          locale: 'acpActivity',
        },
        AcpExternalSubagentComposer,
      ),
    ),
  )
  ctx.slots.inject('conversation.composer', () =>
    ctx.slots.register(
      {
        name: 'conversation.composer',
        priority: -1,
        select: ({ pendingInteraction }: ComposerChainProps) =>
          isAcpPermissionQuestion(pendingInteraction) ? pendingInteraction : null,
        locale: 'acpActivity',
        store: createAcpPermissionQuestionStore,
      },
      (props) =>
        AcpPermissionQuestion({
          ...props,
          language: ctx.locale.resolveText({ en: 'en', zh: 'zh' }) === 'zh' ? 'zh' : 'en',
        }),
    ),
  )
  ctx.effect(
    () => () => {
      panelController.dispose()
    },
    'dsh-acp: settings controller',
  )
  ctx.slots.inject('plugins.bundle.config', () =>
    ctx.slots.register(
      {
        name: 'plugins.bundle.config',
        key: '@zaimokuza/dsh-acp-adapter',
        locale: 'settings.acp',
        store: createAcpPanelStore,
        inject: (actions: AcpPanelStoreActions) => {
          panelController.attach(actions)
          return {
            panel: panelWire,
            hooks: {
              projectDirectoryFlow: {
                getSnapshot: () => ctx.slots.entries('workspace.picker.directoryFlow').length > 0,
                subscribe: (changed: () => void) => ctx.slots.subscribe('workspace.picker.directoryFlow', changed),
              },
            },
          }
        },
      },
      AcpSection,
    ),
  )
  const audit = new AcpAuditNavigation(
    (target) =>
      ctx.sidebarRight.mounted.getSnapshot() === target.sessionId &&
      isConversationRetained(sessions, target.sessionId) &&
      auditAccessCurrent(target, sessionAccessSource),
  )
  const auditT = ctx.locale.bind('acpActivity')
  ctx.effect(() => {
    const unregister = ctx.contextMenus.register(audit.menu(ctx.locale, () => auditT('auditOpen')))
    return () => {
      unregister()
      audit.dispose()
    }
  }, 'dsh-acp: session troubleshooting')
  ctx.slots.inject('contextMenu.icon', () =>
    ctx.slots.register({ name: 'contextMenu.icon', key: 'dsh-acp.troubleshooting' }, IconQuestionOutlineRegular),
  )
  ctx.slots.inject('conversation.session.header.utilities', () =>
    ctx.slots.register(
      {
        name: 'conversation.session.header.utilities',
        id: 'dsh-acp-troubleshooting',
        order: 100,
        locale: 'acpActivity',
        inject: () => ({
          hooks: { routeOwnership: managedRoutes.store, mountedSession: ctx.sidebarRight.mounted },
          claim: audit.claim,
          feedback,
          pendingHuman: (id: string) => {
            const pending = ctx
              .get('uiSession', false)
              ?.pendingInteractions.getSnapshot()
              .get(id as SessionId)
            return pending &&
              (pending.kind === 'question' || pending.kind === 'approval' || pending.kind === 'plan-review') &&
              actionableChildRequest(pending)
              ? pending
              : undefined
          },
        }),
      },
      createAcpAuditEntry(acpRemote, jsonStringWrapping, formatLocale),
    ),
  )
  const removedAgents = new RemovedAgentBlocks((id) => sessions.scope(id)?.get('conversation')?.blocks)
  const onBlankRebound = (id: SessionId) => {
    if (removedAgents.source(id) !== undefined) void managedRoutes.refresh()
  }
  installMemberModelPickerGuard(
    ctx,
    sessions,
    acpRemote,
    () => feedback.report('member-model-unavailable'),
    () => feedback.report('member-model-check-failed'),
    { routes: managedRoutes.store, settings: settingsScope },
    (id, target) => {
      const provider = removedAgents.source(id)
      if (provider === undefined) return false
      if (provider === null) feedback.report('agent-check-required')
      else coordinator.offerForRemovedAgent(id, provider, target)
      return true
    },
  )
  installNativeToolRenderer(ctx)
  installAcpFileLinks(ctx, sessions)
  installAcpAssistantStream(ctx, {
    journalHub,
    t: ctx.locale.bind('acpActivity'),
    jsonStringWrapping,
    onOpenProjectedChild: openProjectedChild,
    forkAt: (sessionId, seq) => {
      void nativeFork.fork(sessionId as SessionId, seq)
    },
  })
  ctx.slots.inject('conversation.chat.node', () =>
    ctx.slots.register(
      {
        name: 'conversation.chat.node',
        key: 'acp-activity',
        locale: 'acpActivity',
        inject: (): {
          readonly journalHub: AcpActivityJournalHub
          readonly onOpenProjectedChild: (parentSessionId: string, childSessionId: string) => void
          readonly jsonStringWrapping: AcpJsonStringWrapping
        } => ({
          journalHub,
          onOpenProjectedChild: openProjectedChild,
          jsonStringWrapping,
        }),
      },
      AcpActivityNode,
    ),
  )
  // Only display and default selection share the native directory. Actions revalidate at dispatch.
  const { connect, defaults, modelCatalog } = createComposerCatalog()
  const transitionModelLabels = {
    modelCatalog,
    profileName: (provider: string) => {
      const profiles = settingsScope.getSnapshot().value?.agents
      const id = Object.keys(profiles ?? {}).find((candidate) => `acp-${candidate}` === provider)
      return id === undefined ? undefined : profiles?.[id]?.name
    },
  }

  const openHandoffSession = (id: string) => openIndependentChild(ctx, id as SessionId)
  const handoffs = new SessionHandoffClient(
    (session, command) => acpRemote.handoff(session, command),
    (source, destination) => {
      if (
        ctx.sidebarRight.mounted.getSnapshot() === source &&
        document.visibilityState !== 'hidden' &&
        !document.activeElement?.closest('[data-sidebar-right-session]') &&
        sessionAccessSource(destination, 'session/follow')?.getSnapshot()
      )
        openHandoffSession(destination)
    },
    () => ctx.layout.beginNavigation(),
  )
  ctx.slots.inject('conversation.input.dock', () =>
    ctx.slots.register(
      {
        name: 'conversation.input.dock',
        id: 'dsh-acp-session-transfer-notice',
        order: 87,
        locale: 'acpActivity',
        inject: () => ({
          defaults,
          hooks: { routeOwnership: managedRoutes.store, agentSettings: settingsScope },
        }),
      },
      SessionTransferNotice,
    ),
  )
  ctx.on('connection/reset', () => handoffs.reconnect())
  ctx.effect(() => () => handoffs.dispose(), 'dsh-acp: session handoffs')
  const coordinator = new CrossBackendCoordinator(ctx, managedRoutes.store, handoffs, navigation)
  ctx.slots.inject('conversation.input.dock', () =>
    ctx.slots.register(
      {
        name: 'conversation.input.dock',
        id: 'dsh-acp-session-handoff',
        order: 88,
        locale: 'acpActivity',
        inject: (source) => ({
          client: handoffs,
          openSession: (id: string) => navigation.from(source)(id as SessionId),
          access: sessionAccessSource,
        }),
      },
      HandoffDock,
    ),
  )
  ctx.slots.inject('conversation.composer', () => {
    const mounted = new Map<string, () => void>()
    const sync = () => {
      const drafts = new Set(handoffs.draftDestinations())
      for (const [id, dispose] of mounted) {
        if (!drafts.has(id)) {
          dispose()
          mounted.delete(id)
        }
      }
      for (const id of drafts) {
        if (mounted.has(id)) continue
        const access = ctx.get('remoteAccess') as unknown as ClientRemoteAccess | undefined
        const source = handoffs.get(id)?.sourceSessionId
        if (!access || !source) continue
        const unmount = access.whenResourceAccess('session', id, 'dshAcp/handoff', () =>
          access.whenResourceAccess('session', source, 'session/events', () =>
            access.whenResourceAccess('session', id, 'session/events', () =>
              ctx.slots.register(
                {
                  name: 'conversation.composer',
                  priority: -2,
                  locale: 'acpActivity',
                  select: (owner: ComposerChainProps) =>
                    owner.sessionId === id && !owner.pendingInteraction ? true : null,
                  inject: () => ({
                    client: handoffs,
                    language: (): 'zh' | 'en' =>
                      ctx.locale.resolveText({ en: 'en', zh: 'zh' }) === 'zh' ? 'zh' : 'en',
                    ...transitionModelLabels,
                    hooks: { agentSettings: settingsScope, routeOwnership: managedRoutes.store },
                  }),
                },
                HandoffComposer,
              ),
            ),
          ),
        )
        mounted.set(id, unmount)
      }
    }
    const unsubscribe = handoffs.subscribe(sync)
    sync()
    return () => {
      unsubscribe()
      for (const dispose of mounted.values()) dispose()
    }
  })
  // DSH owns the member tree and model preferences. Only mount the extra actions on demand.
  ctx.inject(['remote:subagents', 'uiSession', 'uiSession:sessionStatus'], (teamCtx) => {
    const loadMembers = async (sessionId: SessionId) => {
      const result = await acpRemote.teamMembers(sessionId)
      if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code })
      return result.value
    }
    teamCtx.effect(
      () =>
        followNativeSubagentUi(teamCtx.slots, () => {
          const owner = new AbortController()
          const unmount = teamCtx.effect(function* () {
            yield teamCtx.slots.inject('conversation.input.model.options', () =>
              teamCtx.slots.register(
                {
                  name: 'conversation.input.model.options',
                  id: 'acp-delegation',
                  locale: 'acpActivity',
                  inject: () => ({ remote: acpRemote, loadMembers, owns: managedRoutes.owns }),
                },
                AcpDelegationOption,
              ),
            )
            yield teamCtx.slots.inject('conversation.input.model.pane', () =>
              teamCtx.slots.register(
                {
                  name: 'conversation.input.model.pane',
                  key: 'acp-delegation',
                  locale: 'acpActivity',
                  inject: () => ({
                    ownerSignal: owner.signal,
                    remote: acpRemote,
                    loadMembers,
                    isCurrent: (sessionId: SessionId) => isConversationRetained(sessions, sessionId),
                    sessionAccessSource,
                    openModels:
                      ctx.get('pluginNavigation', false) &&
                      ctx.slots
                        .entries('plugins.item')
                        .some(
                          (entry) =>
                            entry.module === '@deepseek-ai/dsh-client-ui-settings-subagent' &&
                            entry.options.id === 'subagent',
                        )
                        ? () => ctx.get('pluginNavigation', false)?.openItem('subagent')
                        : undefined,
                    async interruptMember(member: SessionId) {
                      const result = await teamCtx.remote.subagents.interruptByUser(member)
                      if (!result.ok) throw new Error(result.error.message)
                    },
                  }),
                },
                AcpDelegationPane,
              ),
            )
          }, 'dsh-acp: native subagent settings')
          return () => {
            owner.abort()
            void unmount()
          }
        }),
      'dsh-acp: native subagent UI lifecycle',
    )
  })
  ctx.inject(['uiSession', 'uiSession:sessionStatus'], (approvalCtx) => {
    const preview = createApprovalPreview(ctx.sidebarRight, (child) => {
      const binding = sessions.binding(child)
      return approvalDraftRevision(binding && ctx.get('conversation')?.input.for(binding.ctx).state.getSnapshot())
    })
    approvalCtx.effect(() => () => preview.dispose(), 'dsh-acp: approval preview')
    const actions: AcpTeamApprovalActions = {
      status: approvalCtx.uiSession.sessionStatus,
      isCurrent: (sessionId) => isConversationRetained(sessions, sessionId),
      async loadChildren(parent) {
        const result = await acpRemote.approvalChildren(parent)
        if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code })
        return result.value
      },
      async openMember(parent, child, pending, button, signal) {
        // The root can be docked beside another main Session. Navigation belongs to
        // the clicked occurrence; replacing either it or the main Session cancels the lookup.
        const main = ctx.sidebarRight.mounted.getSnapshot()
        const navigation = AbortSignal.any([signal, preview.signal])
        const occurrence = button.closest<HTMLElement>('[data-conversation-session]')
        const sourceVisible = () =>
          occurrence?.dataset.conversationSession === parent &&
          button.isConnected &&
          button.checkVisibility({ visibilityProperty: true, opacityProperty: true })
        const active = () =>
          main !== undefined &&
          !navigation.aborted &&
          ctx.sidebarRight.mounted.getSnapshot() === main &&
          isConversationRetained(sessions, parent) &&
          actions.status.getSnapshot().get(pending.sessionId)?.pendingInteraction === pending &&
          actionableChildRequest(pending)
        if (!active() || !sourceVisible()) return
        const children = await actions.loadChildren(parent)
        const current = children.find(
          (entry) =>
            entry.sessionId === child.sessionId &&
            entry.parentSessionId === child.parentSessionId &&
            entry.mode === child.mode,
        )
        if (!active() || !sourceVisible() || current === undefined) return
        const address = {
          parentSessionId: current.parentSessionId as SessionId,
          childSessionId: current.sessionId as SessionId,
          mode: current.mode,
        }
        if (current.mode === 'continuable' && nativeRequestAttribute(pending.kind)) {
          preview.open(parent, address, button)
          await revealChildRequest(button.ownerDocument, pending, active, navigation)
        } else openSubagentAside(ctx.sidebarRight, address)
      },
      resolveReason: (reason) => (reason === undefined ? undefined : ctx.locale.resolveText(reason)),
    }
    approvalCtx.slots.inject('conversation.input.dock', () =>
      approvalCtx.slots.register(
        {
          name: 'conversation.input.dock',
          id: 'acp-team-approvals',
          order: 95,
          locale: 'acpActivity',
          inject: (sessionId) => ({
            ...actions,
            requests: teamRequestSource(sessionId, sessions.list, approvalCtx.uiSession.pendingInteractions),
          }),
        },
        AcpTeamApprovals,
      ),
    )
  })
  const openIndependentSession = independentSessionNavigation(
    sessions,
    (source) => {
      const row = sessions.list.getSnapshot().byId[source]
      return resolveCrossBackendLocation(
        source,
        workspaces.list.getSnapshot().items,
        localSessionDirectory(sessions, source),
        row?.projectionValues?.agentPreset,
      )
    },
    navigation.from,
    (child, location) => reconcileIndependentChild(ctx, child, location),
    (preset) => sourcePresetUnavailable(ctx, preset),
    (repair, child, current) => repair.run(ctx, child, current),
  )
  ctx.inject(['modelDirectories'], (scope) => {
    scope.effect(() => connect(scope.modelDirectories.catalogState), 'dsh-acp: native model directory')
    scope.slots.inject('conversation.input.dock', () =>
      scope.slots.register(
        {
          name: 'conversation.input.dock',
          id: 'dsh-acp-removed-agent',
          order: 84,
          locale: 'acpActivity',
          inject: (sessionId) => ({
            directory: scope.modelDirectories.directoryFor(sessionId).store,
            blocks: removedAgents,
            remote: acpRemote,
            managed: managedRoutes,
          }),
        },
        RemovedAgentDock,
      ),
    )
    return scope.slots.inject('conversation.input.dock', () =>
      scope.slots.register(
        {
          name: 'conversation.input.dock',
          id: 'dsh-acp-unrouted-history',
          order: 85,
          locale: 'acpActivity',
          inject: (sessionId) => ({
            directory: scope.modelDirectories.directoryFor(sessionId).store,
            watchPicker: coordinator.watchPicker,
            hooks: { routeOwnership: managedRoutes.store },
            openIndependent: (current: () => boolean, action: IndependentSessionAction) =>
              openIndependentSession(sessionId, () => current() && isConversationRetained(sessions, sessionId), action),
          }),
        },
        UnroutedHistoryDock,
      ),
    )
  })
  ctx.slots.inject('conversation.input.dock', () =>
    ctx.slots.register(
      {
        name: 'conversation.input.dock',
        id: 'dsh-acp-unsent-model-switch',
        order: 87,
        locale: 'acpActivity',
        inject: () => ({ remote: acpRemote, sessionAccessSource }),
      },
      UnsentModelSwitchInput,
    ),
  )
  ctx.slots.inject('conversation.input.dock', () =>
    ctx.slots.register(
      {
        name: 'conversation.input.dock',
        id: 'dsh-acp-created-session',
        order: 86,
        locale: 'acpActivity',
        inject: () => ({ coordinator, sessionAccessSource }),
      },
      CreatedSessionDock,
    ),
  )
  installTimelineSupport(ctx, managedRoutes)
  installStatsSupport(ctx)
  ctx.effect(() => coordinator.start(), 'dsh-acp: model transition coordinator')
  ctx.slots.inject('shell.overlay', () =>
    ctx.slots.register(
      {
        name: 'shell.overlay',
        id: 'dsh-acp-native-fork-recovery',
        locale: 'acpActivity',
        inject: () => ({ coordinator: nativeFork }),
      },
      AcpNativeForkRecovery,
    ),
  )
  ctx.slots.inject('shell.overlay', () =>
    ctx.slots.register(
      {
        name: 'shell.overlay',
        id: 'dsh-acp-cross-backend-confirmation',
        locale: 'acpActivity',
        inject: () => ({
          coordinator,
          ...transitionModelLabels,
          attachDocument: navigation.attachDocument,
          sessionAccessSource,
          language: (): 'zh' | 'en' => (ctx.locale.resolveText({ en: 'en', zh: 'zh' }) === 'zh' ? 'zh' : 'en'),
        }),
      },
      CrossBackendSurface,
    ),
  )
  ctx.slots.inject('shell.overlay', () =>
    ctx.slots.register(
      {
        name: 'shell.overlay',
        id: 'dsh-acp-operation-outcomes',
        locale: 'acpActivity',
        inject: (): { readonly feedback: AcpUiFeedback } => ({ feedback }),
      },
      AcpOutcomeToast,
    ),
  )
  const composerState = () => ({
    planOpen: createSnapshotStore(false),
    review: createComposerReview(),
    delivery: createComposerSnapshot<AcpRecoveryView>(),
  })
  const composerStates = new WeakMap<object, ReturnType<typeof composerState>>()
  const forComposer = (sessionId: SessionId) => {
    const binding = sessions.binding(sessionId)
    if (!binding) return composerState()
    let state = composerStates.get(binding)
    if (!state) {
      state = composerState()
      composerStates.set(binding, state)
    }
    return state
  }
  ctx.slots.inject('conversation.chat.user-actions', () =>
    ctx.slots.register(
      {
        name: 'conversation.chat.user-actions',
        id: 'dsh-acp-delivery-status',
        locale: 'acpActivity',
        inject: (sessionId) => ({ hooks: { delivery: forComposer(sessionId).delivery.store } }),
      },
      DeliveryStatusAction,
    ),
  )
  ctx.slots.inject('conversation.input.dock', () =>
    ctx.slots.register(
      {
        name: 'conversation.input.dock',
        id: 'dsh-acp-recovery',
        order: 90,
        locale: 'acpActivity',
        inject: (sessionId) => ({
          publishDelivery: forComposer(sessionId).delivery.publish,
          onBlankRebound,
          remote: acpRemote,
          sessionAccessSource,
          streamFactory: ctx.remote,
          hooks: { routeOwnership: managedRoutes.store, auditTarget: audit.target },
          openAudit: audit.open,
          createNewSession: openIndependentSession,
        }),
      },
      AcpRecoveryDock,
    ),
  )
  ctx.slots.inject('conversation.input.left', () =>
    ctx.slots.register(
      {
        name: 'conversation.input.left',
        id: 'dsh-acp-account-plan',
        order: 90,
        locale: 'acpActivity',
        inject: (sessionId) => {
          const { planOpen, review } = forComposer(sessionId)
          return {
            defaults,
            hooks: {
              routeOwnership: managedRoutes.store,
              accountSettings: settingsScope,
              planOpen,
              reviewStatus: review.store,
            },
            setOpen: planOpen.set,
            read: panelWire.accountUsage,
            formatLocale,
            readReviews: async (id: string, beforeSeq?: number) => {
              const result = await acpRemote.recentApprovalReviews(id, beforeSeq)
              if (!result.ok) throw result.error
              return result.value
            },
          }
        },
      },
      AccountPlanControl,
    ),
  )
  installNativePermissionControl(ctx, managedRoutes, defaults, () => feedback.report('agent-permission-mode'))
  ctx.slots.inject('conversation.input.dock', () =>
    ctx.slots.register(
      {
        name: 'conversation.input.dock',
        id: 'dsh-acp-chat-mode',
        order: 83,
        locale: 'acpActivity',
        inject: () => ({ defaults, hooks: { routeOwnership: managedRoutes.store } }),
      },
      AcpChatModeNotice,
    ),
  )
  ctx.slots.inject('conversation.input.left', () =>
    ctx.slots.register(
      {
        name: 'conversation.input.left',
        id: 'dsh-acp-agent-control',
        order: 80,
        locale: 'acpActivity',
        inject: (sessionId) => ({
          publishReview: forComposer(sessionId).review.publish,
          remote: acpRemote,
          sessionAccessSource,
          streamFactory: ctx.remote,
          hooks: {
            routeOwnership: managedRoutes.store,
            agentSettings: settingsScope,
          },
          nativeStopLabel: () => ctx.locale.bind('conversation')('input.stop'),
          feedback,
          defaults,
        }),
      },
      MountedAcpAgentControl,
    ),
  )
}

/** Mount the generated namespace before starting the fiber that consumes it. */
export async function apply(ctx: ClientContext): Promise<() => Promise<void>> {
  const disposeRemote = await ctx.remote.$mount(contribution)
  const ui = ctx.inject([...inject, 'remote:dshAcp'], registerUi)
  try {
    await ui
  } catch (error) {
    await ui.dispose()
    await disposeRemote()
    throw error
  }
  return async () => {
    await ui.dispose()
    await disposeRemote()
  }
}

// Public payload types referenced by the generated ./remote declarations.
export type * from '../contract/remote.ts'
