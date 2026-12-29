/**
 * The ACP settings panel's controller: the one impure seam between the
 * pure logic module and the component tree. It owns the settings-scope
 * subscription and the dshAcp Remote calls (the bypass-endpoint
 * fetches are gone). Every decision is
 * delegated to logic.ts; this file only moves data.
 *
 * store discipline: the controller is glue, not a store. It keeps the
 * authoritative private projection (revision fencing and refresh guards read
 * it) and publishes every transition through the baked store actions bound at
 * `attach` time — the plugin bundle configuration entry declares `store:
 * createAcpPanelStore`, and the inject factory receives the framework-baked
 * actions and hands them here. Attach replays the full projection (`resync`)
 * so a re-created entry store catches up in one publish; while unattached the
 * controller still tracks state and simply has no mirror.
 * @module @zaimokuza/dsh-acp-adapter/client/controller
 */

import {
  decodeBoundSessions,
  decodeHealthResponse,
  decodeHostVersionMismatch,
  errorMessageOf,
  panelSettingsOf,
  validateAgentDraft,
} from './logic.ts'
import type { AcpAgentConfig, AcpProviderHealth, AcpScopeSnapshot, AgentDraft } from './logic.ts'
import type { ApprovalReviewSelection, ReviewHighRiskAction } from '../../contract/approval-review.ts'
import { acpProbeConfigKey } from '../../contract/agent-config.ts'
import type { AcpRemoteLike } from './acp-remote.ts'
import type { AcpPanelSnapshot, AcpPanelStoreActions, HealthState } from './stores/panel-store.ts'

/** Structural face of the Alpha client settings scope, narrowed to what the panel reads. */
export interface SettingsScopeLike {
  getSnapshot(): AcpScopeSnapshot
  subscribe(listener: () => void): () => void
}

/** One path-addressed settings edit (Alpha Generated Remote settings operation). */
export type AcpSettingsOp = import('@deepseek-ai/dsh-settings/types').SettingsPathOpView

export interface AcpPanelControllerDeps {
  /** The native plugin configuration form, including its revision and write capability. */
  scope: SettingsScopeLike
  /** Settings wire face (write side: path-addressed mutate with revision fencing). */
  mutate(ops: AcpSettingsOp[], expectedRevision?: number): Promise<boolean>
  /** A Host-side move answers without values. Refresh the native form after it settles. */
  reload(): Promise<void>
  refusedMessage: () => string
  /** The mounted dshAcp remote namespace; see ./acp-remote.ts. */
  remote: AcpRemoteLike
}

export class AcpPanelController {
  private scopeSnapshot: AcpScopeSnapshot
  private health: HealthState = {
    status: 'idle',
    rows: [],
    fetchedAt: undefined,
    message: undefined,
    checkingAgentIds: [],
    agentErrors: {},
  }
  private sink: AcpPanelStoreActions | null = null
  private readonly unsubscribeScope: () => void
  private readonly remote: AcpRemoteLike
  private readonly write: AcpPanelControllerDeps['mutate']
  private readonly reload: AcpPanelControllerDeps['reload']
  private readonly refusedMessage: () => string
  private readonly pendingChecks = new Set<string>()
  private readonly changedDuringRead = new Set<string>()
  private readonly activeAgentChecks = new Map<string, symbol>()
  private disposed = false

  constructor(deps: AcpPanelControllerDeps) {
    this.scopeSnapshot = deps.scope.getSnapshot()
    this.write = deps.mutate
    this.reload = deps.reload
    this.refusedMessage = deps.refusedMessage
    this.remote = deps.remote
    this.unsubscribeScope = deps.scope.subscribe(() => {
      const previous = this.scopeSnapshot.value?.agents
      this.scopeSnapshot = deps.scope.getSnapshot()
      const current = this.scopeSnapshot.value?.agents
      let reread = false
      if (previous && current) {
        for (const [id, config] of Object.entries(previous)) {
          const next = current[id]
          if (next !== config && (!next || acpProbeConfigKey(next) !== acpProbeConfigKey(config)))
            this.forgetAgentHealth(id)
          else if (next && config.savedEnv?.revision !== next.savedEnv?.revision) {
            // Only a change in this profile's hidden environment affects its check.
            this.forgetAgentHealth(id)
            reread = true
          }
        }
      }
      this.sink?.resync(this.project())
      if (reread && this.health.status === 'ready') void this.refreshHealth()
    })
  }

  /**
   * Bind the framework-baked store actions (inject factory) and replay the
   * authoritative projection into the fresh store. Re-attach replaces the
   * sink and resyncs again (entry reload path).
   * @param actions - the panel store's baked write set.
   */
  attach(actions: AcpPanelStoreActions): void {
    this.sink = actions
    this.sink.resync(this.project())
  }

  /** Drop the scope subscription and the mirror; the controller publishes nothing afterwards. */
  dispose(): void {
    this.disposed = true
    this.pendingChecks.clear()
    this.activeAgentChecks.clear()
    this.unsubscribeScope()
    this.sink = null
  }

  /**
   * Call the `dshAcp/health` Remote method. Concurrent refreshes fold into the
   * in-flight one; any failure — transport, host-side throw, or a
   * contract-violating payload — lands in 'unreachable' with its message, the
   * graceful-degradation posture for an absent host half.
   * @param recheck - true = 「重新检查」（收尾：host 丢弃 probe 缓存并重探，
   *   面板按钮路径）；false/省略 = 只读缓存视图（面板打开路径，不 spawn probe）。
   */
  async refreshHealth(recheck = false): Promise<void> {
    if (this.disposed || this.health.status === 'loading' || this.health.checkingAgentIds.length > 0) return
    // A passive progress read must not lock unrelated cards or replace a newer edit/check.
    if (!recheck && this.health.status === 'ready' && this.health.rows.some((row) => row.checking))
      return this.readHealth(false, this.health)
    const checkingAgentIds = recheck ? Object.keys(this.scopeSnapshot.value?.agents ?? {}).sort() : []
    this.health = { ...this.health, status: 'loading', message: undefined, checkingAgentIds }
    this.sink?.healthLoading(checkingAgentIds)
    try {
      await this.readHealth(recheck)
    } finally {
      this.changedDuringRead.clear()
      for (const id of this.pendingChecks) {
        this.pendingChecks.delete(id)
        void this.refreshAgentHealth(id, 'saved')
      }
    }
  }

  private async readHealth(recheck: boolean, following?: HealthState): Promise<void> {
    const stale = () => this.disposed || (following !== undefined && this.health !== following)
    try {
      const result = await this.remote.health(recheck ? { recheck: true } : undefined)
      if (stale()) return
      if (!result.ok) {
        this.failHealth(result.error.message)
        return
      }
      const resultRows = decodeHealthResponse(result.value)
      if (resultRows === undefined) {
        this.failHealth('malformed dshAcp/health payload')
        return
      }
      const rows = resultRows.filter((row) => !this.changedDuringRead.has(row.id))
      const fetchedAt = Date.now()
      const hostVersion = decodeHostVersionMismatch(result.value)
      this.health = {
        status: 'ready',
        rows,
        fetchedAt,
        message: undefined,
        checkingAgentIds: [],
        agentErrors: recheck ? {} : this.health.agentErrors,
        ...(hostVersion === undefined ? {} : { hostVersion }),
        ...(result.value?.nativeReviewCatalogs && { nativeReviewCatalogs: result.value.nativeReviewCatalogs }),
        ...(result.value?.localReviewUnavailable === true ? { localReviewUnavailable: true } : {}),
      }
      this.sink?.healthReady(this.health)
    } catch (error: unknown) {
      if (!stale()) this.failHealth(errorMessageOf(error))
    }
  }

  /**
   * Re-probe exactly one configured agent. Different agents may run in
   * parallel; the same agent and a panel-wide refresh are deduplicated. Only
   * the returned target row is merged, preventing out-of-order concurrent
   * responses from rolling another agent back to an older snapshot.
   */
  async refreshAgentHealth(agentId: string, source: 'manual' | 'saved' = 'manual'): Promise<void> {
    if (this.disposed || this.health.status === 'loading' || this.activeAgentChecks.has(agentId)) return
    const check = Symbol()
    this.activeAgentChecks.set(agentId, check)
    this.health = {
      ...this.health,
      checkingAgentIds: [...this.health.checkingAgentIds, agentId].sort(),
    }
    this.sink?.agentHealthLoading(agentId)
    try {
      const result = await this.remote.health({
        recheck: true,
        agentId,
        ...(source === 'saved' && { afterSave: true }),
      })
      if (this.activeAgentChecks.get(agentId) !== check) return
      if (!result.ok) {
        this.failAgentHealth(agentId, result.error.message)
        return
      }
      const rows = decodeHealthResponse(result.value)
      const row = rows?.find((candidate) => candidate.id === agentId)
      if (row === undefined) {
        this.failAgentHealth(agentId, `health response did not contain agent ${JSON.stringify(agentId)}`)
        return
      }
      const fetchedAt = Date.now()
      this.health = {
        ...this.health,
        status: 'ready',
        rows: mergeHealthRow(this.health.rows, row),
        fetchedAt,
        message: undefined,
        checkingAgentIds: this.health.checkingAgentIds.filter((id) => id !== agentId),
        agentErrors: withoutKey(this.health.agentErrors, agentId),
      }
      this.sink?.agentHealthReady(agentId, row, fetchedAt)
    } catch (error: unknown) {
      if (this.activeAgentChecks.get(agentId) === check) this.failAgentHealth(agentId, errorMessageOf(error))
    } finally {
      if (this.activeAgentChecks.get(agentId) === check) this.activeAgentChecks.delete(agentId)
    }
  }

  /**
   * Write one agent (add, edit, or rename) through the settings wire, fenced
   * by the revision the panel read at. A rename with hidden variables is
   * one Host-side edit. The draft MUST
   * already pass validation — the form gates its save button on it; a failure
   * here is a wiring bug and throws rather than degrading into a silent no-op.
   * @param editingId - the row being edited (undefined while adding).
   * @param draft - the staged form text.
   * @returns the host's refusal message, or undefined once the write landed.
   */
  async saveAgent(editingId: string | undefined, draft: AgentDraft): Promise<string | undefined> {
    const agents = this.scopeSnapshot.value?.agents ?? {}
    const revision = this.scopeSnapshot.revision
    const previous = editingId === undefined ? undefined : agents[editingId]
    if (
      this.disposed ||
      this.scopeSnapshot.status !== 'ready' ||
      !this.scopeSnapshot.writable ||
      revision === undefined ||
      (editingId !== undefined && !previous) ||
      // The profile token catches hidden rotations. The namespace revision
      // below still fences the write itself against a concurrent mutation.
      draft.savedEnvRevision !== previous?.savedEnv?.revision
    )
      return this.refusedMessage()
    const validation = validateAgentDraft(draft, agents, editingId)
    if (validation.config === undefined) {
      throw new Error(
        `AcpPanelController.saveAgent called with an invalid draft (first failure: ${validation.id?.key ?? validation.name?.key ?? validation.command?.key ?? validation.env?.key ?? validation.runtime?.key ?? 'unknown'})`,
      )
    }
    const id = draft.id.trim()
    // Only the model selector changes this preference. A fresh launch probe may
    // invalidate the catalog, but must not silently select another reviewer.
    if (previous?.openCodeReviewModel !== undefined)
      validation.config.openCodeReviewModel = previous.openCodeReviewModel
    const { args, nativeFileTools, nativeFileWorkspaces, openCodeProjectTools, ...profile } = validation.config
    const value = {
      ...profile,
      args: [...args],
      ...(nativeFileTools && { nativeFileTools: [...nativeFileTools] }),
      ...(nativeFileWorkspaces && { nativeFileWorkspaces: [...nativeFileWorkspaces] }),
      ...(openCodeProjectTools && {
        openCodeProjectTools: openCodeProjectTools.map(({ directory, tool }) => ({ directory, tool })),
      }),
    }
    const removed = draft.removedEnvKeys ?? []
    const savedKeys = previous?.savedEnv?.keys ?? Object.keys(previous?.env ?? {})
    if (removed.some((key) => !savedKeys.includes(key))) return this.refusedMessage()
    let failure: string | undefined
    let reloading: Promise<void> | undefined
    if (editingId !== undefined && editingId !== id && savedKeys.length) {
      let accepted = false
      try {
        accepted = (await this.remote.renameAgent(editingId, id, revision, value, removed)).ok
      } catch {
        // Do not echo transport errors containing write-only request data.
      }
      // The mirror can be queued behind model discovery. Once committed,
      // start the targeted check without waiting for that second round trip.
      reloading = this.reload().catch(() => {})
      if (!accepted) failure = this.refusedMessage()
    } else {
      const ops: AcpSettingsOp[] = []
      if (editingId !== undefined && editingId !== id) ops.push({ op: 'unset', path: ['agents', editingId] })
      if (previous && savedKeys.length) {
        const { env, ...fields } = value
        for (const [key, field] of Object.entries(fields)) {
          if (JSON.stringify(field) !== JSON.stringify(previous[key as keyof AcpAgentConfig]))
            ops.push({ op: 'set', path: ['agents', id, key], value: field })
        }
        for (const key of Object.keys(previous)) {
          if (Object.hasOwn(value, key) || key === 'savedEnv' || key === 'accountPolicy') continue
          // An unset would restore inherited consent for the previous launcher.
          if (key === 'autoRefreshAccount') ops.push({ op: 'set', path: ['agents', id, key], value: false })
          else ops.push({ op: 'unset', path: ['agents', id, key] })
        }
        for (const key of removed)
          if (!Object.hasOwn(env, key)) ops.push({ op: 'unset', path: ['agents', id, 'env', key] })
        for (const [key, field] of Object.entries(env))
          ops.push({ op: 'set', path: ['agents', id, 'env', key], value: field })
      } else ops.push({ op: 'set', path: ['agents', id], value })
      if (ops.length) failure = await this.mutate(ops)
    }
    if (failure === undefined && !this.disposed) {
      if (editingId !== undefined && editingId !== id) {
        this.forgetAgentHealth(editingId)
        this.sink?.resync(this.project())
      }
      if (
        editingId !== id ||
        !previous ||
        removed.length ||
        Object.keys(value.env).length ||
        acpProbeConfigKey(previous) !== acpProbeConfigKey(validation.config)
      ) {
        if (this.health.status === 'loading') this.pendingChecks.add(id)
        else void this.refreshAgentHealth(id, 'saved')
      }
    }
    if (reloading) await reloading
    return failure
  }

  /**
   * Remove one agent. The unset names its path, so a stale panel cannot delete
   * a row it is not looking at beyond the revision fence.
   * @param id - the agent to remove.
   * @returns the host's refusal message, or undefined once the removal landed.
   */
  async deleteAgent(id: string): Promise<string | undefined> {
    const failure = await this.mutate([{ op: 'unset', path: ['agents', id] }])
    if (failure === undefined) {
      this.forgetAgentHealth(id)
      this.sink?.resync(this.project())
    }
    return failure
  }

  async setSessionTool(
    name: 'createAgentSessionTool' | 'handoffHistoryTool',
    enabled: boolean,
  ): Promise<string | undefined> {
    return this.mutate([{ op: 'set', path: [name], value: enabled }])
  }

  async setDelegationInteraction(
    value: import('../../contract/delegation.ts').DelegationInteraction,
  ): Promise<string | undefined> {
    return this.mutate([{ op: 'set', path: ['delegationInteraction'], value }])
  }

  async setFollowParentMode(value: boolean): Promise<string | undefined> {
    return this.mutate([{ op: 'set', path: ['followParentMode'], value }])
  }

  async setExpandAgentSettings(enabled: boolean): Promise<string | undefined> {
    return this.mutate([{ op: 'set', path: ['expandAgentSettings'], value: enabled }])
  }

  async setAiApproval(enabled: boolean): Promise<string | undefined> {
    return this.mutate(this.approvalToggleOps(enabled))
  }

  private approvalToggleOps(enabled: boolean): AcpSettingsOp[] {
    const current = this.scopeSnapshot.value
    const ops: AcpSettingsOp[] = [{ op: 'set', path: ['aiApproval'], value: enabled }]
    if (current?.highRiskAction === undefined && (enabled || current?.aiApproval)) {
      // Preserve the pre-upgrade human decision when an existing user disables and re-enables review.
      ops.push({ op: 'set', path: ['highRiskAction'], value: current?.aiApproval ? 'ask' : 'deny' })
    }
    return ops
  }

  async setHighRiskAction(action: ReviewHighRiskAction): Promise<string | undefined> {
    if (!this.scopeSnapshot.value?.aiApproval) return this.refusedMessage()
    return this.mutate([{ op: 'set', path: ['highRiskAction'], value: action }])
  }

  async selectReviewModel(selection: ApprovalReviewSelection, enable: boolean): Promise<string | undefined> {
    const row = this.health.rows.find((item) => item.id === selection.profileId)
    const native = this.health.nativeReviewCatalogs?.find((item) => item.profileId === selection.profileId)
    const models =
      native?.models ??
      (row && Object.hasOwn(this.scopeSnapshot.value?.agents ?? {}, selection.profileId)
        ? (row.reviewModels ?? row.devinReviewModels ?? row.openCodeReviewModels)
        : undefined)
    if (
      this.health.localReviewUnavailable ||
      (native?.identity ?? row?.reviewIdentity) !== selection.identity ||
      !models?.some((entry) => entry.id === selection.model)
    )
      return this.refusedMessage()
    const operations: AcpSettingsOp[] = [{ op: 'set', path: ['reviewSelection'], value: { ...selection } }]
    if (enable) operations.push(...this.approvalToggleOps(true))
    return this.mutate(operations)
  }

  /**
   * 删除确认提示：该 profile 的既有会话 binding 计数（dshAcp/boundSessions）。
   * RPC 失败/载荷畸形/应答张冠李戴一律归 undefined——计数是确认的增强提示
   * 而非删除门，缺失时面板退回无计数的基础文案（绝不把失败冒充成 0）。
   */
  async countBoundSessions(id: string): Promise<number | undefined> {
    try {
      const result = await this.remote.boundSessions(id)
      if (!result.ok) return undefined
      const view = decodeBoundSessions(result.value)
      return view !== undefined && view.agentId === id ? view.count : undefined
    } catch {
      return undefined
    }
  }

  private async mutate(ops: AcpSettingsOp[]): Promise<string | undefined> {
    const revision = this.scopeSnapshot.revision
    try {
      return (await this.write(ops, revision)) ? undefined : this.refusedMessage()
    } catch {
      return this.refusedMessage()
    }
  }

  private failHealth(message: string): void {
    // A later retry of one card cannot confirm the other checks in a failed batch.
    const failed = Object.fromEntries(this.health.checkingAgentIds.map((id) => [id, message]))
    const agentErrors = { ...this.health.agentErrors, ...failed }
    this.health = { ...this.health, status: 'unreachable', message, checkingAgentIds: [], agentErrors }
    this.sink?.healthUnreachable(message, agentErrors)
  }

  /** An obsolete check must not update a newly saved configuration that uses the same id. */
  private forgetAgentHealth(id: string): void {
    if (this.health.status === 'loading') this.changedDuringRead.add(id)
    this.pendingChecks.delete(id)
    this.activeAgentChecks.delete(id)
    this.health = {
      ...this.health,
      rows: this.health.rows.filter((row) => row.id !== id),
      checkingAgentIds: this.health.checkingAgentIds.filter((checking) => checking !== id),
      agentErrors: withoutKey(this.health.agentErrors, id),
    }
  }

  private failAgentHealth(agentId: string, message: string): void {
    this.health = {
      ...this.health,
      checkingAgentIds: this.health.checkingAgentIds.filter((id) => id !== agentId),
      agentErrors: { ...this.health.agentErrors, [agentId]: message },
    }
    this.sink?.agentHealthFailed(agentId, message)
  }

  private project(): AcpPanelSnapshot {
    return { settings: panelSettingsOf(this.scopeSnapshot), health: this.health }
  }
}

function withoutKey(values: Record<string, string>, key: string): Record<string, string> {
  const next = { ...values }
  delete next[key]
  return next
}

function mergeHealthRow(rows: readonly AcpProviderHealth[], row: AcpProviderHealth): readonly AcpProviderHealth[] {
  const index = rows.findIndex((candidate) => candidate.id === row.id)
  if (index < 0) return [...rows, row].sort((left, right) => left.id.localeCompare(right.id))
  return rows.map((candidate, candidateIndex) => (candidateIndex === index ? row : candidate))
}
