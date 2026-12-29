import type { Context } from '@deepseek-ai/cordis'
import { registerNonFileGuard } from '../tools/native-file-routing.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from './session-facts.ts'
import { acpForkMessage } from '../../contract/fork-messages.ts'
import { hostLocale } from './host-locale.ts'
import { acpAgentIdFromRoute } from '../../domain/session/agent-config.ts'
import { serviceIdentity } from './service-identity.ts'
import { captureExecution } from './fiber-owner.ts'

/** Guard Git effects early and use native directory admission for every direct caller. */
export function installWorkingDirectoryGuard(
  ctx: Context,
  adapterFor: (profileId: string) =>
    | {
        workingDirectoryChangeDenial(sessionId: string, owner: object): string | undefined
        canReturnToBoundDirectory(sessionId: string, owner: object, target: string): Promise<boolean>
      }
    | undefined,
  isForeignProvider: (provider: string) => boolean,
  readBinding?: (sessionId: SessionId) => Promise<unknown | undefined>,
): void {
  const profileOf = (agent: Agent): string | undefined => {
    const provider =
      agent.session.requestHeader()?.config.provider ?? agent.model?.current()?.provider ?? agent.options.provider
    if (provider === undefined) return
    const profileId = acpAgentIdFromRoute(provider)
    if (profileId === undefined) return
    // A missing route can still own a retained ACP transcript. A route that
    // another adapter serves is native unless this session records ACP execution.
    if (isForeignProvider(provider) && !ctx.get('acpSessionFacts')?.read(agent.session).acpReplaySeen) return
    return profileId
  }
  // A seeded child can have its parent's header before its own first request.
  const beforeOwnRequest = (agent: Agent): boolean =>
    agent.session.requestHeader() === undefined ||
    ctx.get('acpSessionFacts')?.read(agent.session).soleRequestProvider === null
  const denialFor = (agent: Agent, requireRunning = false): HarnessError | undefined => {
    const profileId = profileOf(agent)
    if (profileId === undefined) return
    const adapter = adapterFor(profileId)
    if (adapter === undefined)
      return new HarnessError(
        `ACP_WORKING_DIRECTORY_UNAVAILABLE: ${acpForkMessage(hostLocale(ctx), 'directoryRouteUnavailable')}`,
        'ACP_WORKING_DIRECTORY_UNAVAILABLE',
      )
    const denial = adapter.workingDirectoryChangeDenial(agent.id, agent.session)
    if (denial !== undefined) return new HarnessError(denial, 'ACP_WORKING_DIRECTORY_UNSUPPORTED')
    // A settled Session has no active ACP stream to own the existing fork handoff.
    if (requireRunning && agent.status !== 'running')
      return new HarnessError(acpForkMessage(hostLocale(ctx), 'directoryIdle'), 'ACP_WORKING_DIRECTORY_UNSUPPORTED')
    return undefined
  }
  ctx.inject(['tools'], (child) =>
    registerNonFileGuard(child, (exec) => {
      if (exec.agent === undefined) return
      if (exec.name !== 'enter_worktree' && exec.name !== 'exit_worktree') return
      const denial = denialFor(exec.agent, true)
      if (denial !== undefined) return { reason: denial.message, info: { name: denial.name, code: denial.code } }
    }),
  )
  ctx.inject(['workingDirectory', 'fs'], (child) => {
    const guardCurrent = captureExecution(child)
    child.on('working-directory/access', async ({ agent, path, signal }, next) => {
      const profileId = profileOf(agent)
      if (profileId === undefined || path === '') return next()
      const registry = child.get('agents', false)
      const initialEntry = registry?.get(agent.id)
      const agentCurrent = captureExecution(agent.ctx)
      const registryIdentity = serviceIdentity(registry)
      const ownerChanged = () =>
        new HarnessError(
          acpForkMessage(hostLocale(child), 'directoryOwnerChanged'),
          'ACP_WORKING_DIRECTORY_UNAVAILABLE',
        )
      const assertOwner = (allowUnpublished = false) => {
        signal.throwIfAborted()
        if (!guardCurrent() || !agentCurrent()) throw ownerChanged()
        const activeRegistry = child.get('agents', false)
        const registered = activeRegistry?.get(agent.id)
        // Native child setup sets its initial directory before agents.enter().
        const unpublished =
          allowUnpublished && initialEntry === undefined && registered === undefined && beforeOwnRequest(agent)
        if (
          profileOf(agent) !== profileId ||
          serviceIdentity(activeRegistry) !== registryIdentity ||
          (registry !== undefined && registered !== agent && !unpublished)
        )
          throw ownerChanged()
      }
      const stateUnavailable = (cause: unknown) => {
        assertOwner(true)
        return new HarnessError(
          acpForkMessage(hostLocale(child), 'directoryStateUnavailable'),
          'ACP_WORKING_DIRECTORY_UNAVAILABLE',
          { cause },
        )
      }
      const current = child.workingDirectory.get(agent.session)
      const original = agent.session.header.cwd ?? child.workingDirectory.defaultDirectory
      // A normal ensure validates this same path; no ACP handoff is needed,
      // including initial system-prompt assembly before an ACP binding exists.
      if (path === null && current === original) return next()
      let target = await child.fs.resolve(path ?? current, { cwd: current, signal })
      let info = await child.fs.stat(target, signal)
      signal.throwIfAborted()
      if (path === null) {
        if (info?.type === 'directory') return next()
        // ensure may restore the origin. Admit that transition before its native commit.
        target = await child.fs.resolve(original, { cwd: original, signal })
        info = await child.fs.stat(target, signal)
        signal.throwIfAborted()
      }
      // Preserve the native invalid/missing-directory error and its no-commit behavior.
      if (info?.type !== 'directory') return next()
      const currentTarget = await child.fs.resolve(current, { signal })
      if (child.fs.processPath(target) === child.fs.processPath(currentTarget)) return next()
      assertOwner(true)
      if (beforeOwnRequest(agent) && readBinding !== undefined) {
        let binding: unknown
        try {
          binding = await readBinding(agent.id)
        } catch (cause) {
          throw stateUnavailable(cause)
        }
        assertOwner(true)
        if (binding === undefined && beforeOwnRequest(agent)) return next()
      }
      assertOwner()
      const denial = denialFor(agent, true)
      if (denial !== undefined) {
        const adapter = adapterFor(profileId)
        if (!adapter || agent.status !== 'idle') throw denial
        let canReturn: boolean
        try {
          canReturn = await adapter.canReturnToBoundDirectory(agent.id, agent.session, child.fs.processPath(target))
        } catch (cause) {
          throw stateUnavailable(cause)
        }
        assertOwner()
        if (!canReturn || adapterFor(profileId) !== adapter || agent.status !== 'idle') throw denial
      }
      return next()
    })
  })
}
