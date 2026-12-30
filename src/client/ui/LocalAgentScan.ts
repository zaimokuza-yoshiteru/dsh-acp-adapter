import { effectiveRuntimeOf } from '../../contract/agent-config.ts'
import { catalogCandidates, type CatalogMatch } from '../../contract/catalog-command.ts'
import { catalogEntryOf } from '../data/catalog.ts'
import { draftFromCatalogEntry, type AcpAgentConfig, type AgentDraft } from '../data/logic.ts'

type Agents = Readonly<Record<string, AcpAgentConfig>>

/** A launcher name proves neither login nor ACP support. Retain the catalog's trust label. */
export function availableLaunchers(matches: CatalogMatch[], agents: Agents): Map<string, string> {
  const found = new Map<string, string>()
  for (const { id, command } of matches) {
    const entry = catalogEntryOf(id)
    if (!entry || !catalogCandidates(id, entry.command).includes(command)) continue
    if (
      Object.entries(agents).some(([key, config]) =>
        entry.runtime
          ? effectiveRuntimeOf(key, config) === entry.runtime
          : config.catalogId === id ||
            (config.command === command && JSON.stringify(config.args) === JSON.stringify(entry.args)),
      )
    )
      continue
    found.set(id, command)
  }
  return found
}

/** A user-chosen profile id need not be the identity of the Agent. */
export function scannedDraft(id: string, command: string, agents: Agents): AgentDraft | undefined {
  const draft = draftFromCatalogEntry(id)
  if (!draft || !catalogCandidates(id, draft.command).includes(command)) return
  let suffix = 2
  while (Object.hasOwn(agents, draft.id)) draft.id = id + '-' + suffix++
  return { ...draft, command }
}
