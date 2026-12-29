import { type DelegationInteraction } from '../../contract/delegation.ts'
import type { RenderFactorySlot } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { AgentDraft } from '../data/logic.ts'
import type { AccountTarget } from './account-query.ts'
import type { AcpLocaleKey } from './locales.ts'
import type { AcpPanelSnapshot } from '../data/stores/panel-store.ts'
import { type AcpAccountUsageView } from '../../contract/account-usage.ts'
import type { CatalogMatch } from '../../contract/catalog-command.ts'
import type { AcpStorageView } from '../../contract/remote.ts'
import type { ApprovalReviewSelection, ReviewHighRiskAction } from '../../contract/approval-review.ts'

/** The section's translate seat (slot renderer binds it from the entry's `locale` declaration). */
export type AcpTranslate = (key: AcpLocaleKey, params?: Record<string, string | number>) => string

/** The framework-synthesized selector hook over the entry's store (PropsStore share). */
export type UsePanelStore = <S>(selector: (snapshot: AcpPanelSnapshot) => S, equal?: (a: S, b: S) => boolean) => S

/** The controller wire handed to the section (bound in apply; plain callbacks). */
export interface AcpSectionWire {
  readonly openModelSettings?: (() => void) | undefined
  formatLocale?(): string
  storageUsage(): Promise<AcpStorageView>
  scanLocalAgents(): Promise<CatalogMatch[]>
  scheduleStorageCompaction(enabled: boolean): Promise<AcpStorageView>
  accountUsage(
    target: AccountTarget,
    refresh: boolean,
    peek?: boolean,
    automatic?: boolean,
  ): Promise<AcpAccountUsageView>
  /** Passing true probes the configured Agents. The default reads their saved health. */
  refreshHealth(recheck?: boolean): void
  refreshAgentHealth(agentId: string): void
  saveAgent(editingId: string | undefined, draft: AgentDraft): Promise<string | undefined>
  deleteAgent(id: string): Promise<string | undefined>
  notifyOutcome?(outcome: 'saved' | 'save-failed' | 'deleted' | 'delete-failed'): void
  setSessionTool(name: 'createAgentSessionTool' | 'handoffHistoryTool', enabled: boolean): Promise<string | undefined>
  setDelegationInteraction(value: DelegationInteraction): Promise<string | undefined>
  setFollowParentMode(value: boolean): Promise<string | undefined>
  setExpandAgentSettings(enabled: boolean): Promise<string | undefined>
  setAiApproval(enabled: boolean): Promise<string | undefined>
  setHighRiskAction(action: ReviewHighRiskAction): Promise<string | undefined>
  selectReviewModel(selection: ApprovalReviewSelection, enable: boolean): Promise<string | undefined>
  /**
   * 删除确认提示：该 profile 的既有会话 binding 计数；undefined = 计数不可
   * 得（RPC 失败/畸形），提示影响未知并提供重试。
   */
  countBoundSessions(id: string): Promise<number | undefined>
}

/** Injected props of the section; Partial because the renderer erases the share boundary. */
export type DirectoryPicker = {
  render: RenderFactorySlot
  factory: 'directory.browser.web' | 'directory.browser.native'
}

export interface InputEvent {
  target: { value: string }
}
