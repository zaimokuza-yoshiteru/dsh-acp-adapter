import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { addAbortSignal } from 'node:stream'
import type { SessionConfigOption } from '@agentclientprotocol/sdk'
import type { Usage } from '@agentclientprotocol/sdk/unstable'
import {
  ApprovalReviewError,
  supportsLocalApprovalReview,
  type ApprovalReviewDecision,
} from '../../../contract/approval-review.ts'
import { isDevinReviewModel, isLocalDevinReviewProfile } from '../../../contract/devin-review.ts'
import { AcpClientConnection } from '../../../protocol/v1/connection.ts'
import { stopSubprocess } from '../../../runtime/process/cleanup.ts'
import { waitWithin } from '../../../runtime/process/timeout.ts'
import { matchesAgentPeer } from '../../../contract/agent-peer.ts'
import type { SubprocessSeam } from '../../../runtime/process/subprocess.ts'
import type { ApprovalReviewBackend, ApprovalReviewRequest } from '../backend.ts'
import { MAX_REVIEW_OUTPUT_BYTES, readReviewDecision, reviewPrompt } from '../decision.ts'
import { reviewDeadline } from '../deadline.ts'
import { privateReviewSubprocess } from '../subprocess.ts'
import { assertEmptyReviewRegistry } from './review-extensions.ts'
import { openReviewWorkspace } from './review-workspace.ts'

interface Worker {
  conn: AcpClientConnection
  workspace: Awaited<ReturnType<typeof openReviewWorkspace>>
  violation: AbortController
  sessions: Set<string>
}

function reviewModel(options: readonly SessionConfigOption[] | null | undefined): string | undefined {
  const models = options?.filter((option) => option.category === 'model')
  const selected = models?.length === 1 ? models[0] : undefined
  return selected?.type === 'select' ? selected.currentValue : undefined
}

/** Devin exposes the built-in ACP role contract through its local CLI help, before login or inference. */
async function assertToolFreeSummarizer(
  host: SubprocessSeam,
  binary: string,
  cwd: string,
  searchPath: string | undefined,
  lifetime: AbortSignal,
) {
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(3000)])
  const handle = host.spawn({
    argv: [binary, 'acp', '--help'],
    cwd,
    env: { HOME: cwd, LC_ALL: 'C', ...(searchPath === undefined ? {} : { PATH: searchPath }) },
    signal,
    graceMs: 500,
  })
  const unavailable = () => new ApprovalReviewError('unverified-reviewer')
  void handle.done.catch(() => {})
  try {
    handle.stdin?.end()
    handle.stderr?.resume()
    if (!handle.stdout) throw unavailable()
    let help = ''
    handle.stdout.setEncoding('utf8')
    for await (const chunk of addAbortSignal(signal, handle.stdout)) {
      help += chunk
      if (help.length > 32_768) throw unavailable()
    }
    const result = await waitWithin(handle.done, 1000)
    // Match the role's own declaration. Another role or an unrelated mention of "no tools" is insufficient.
    const role = help.split(/^[ \t]*--/m).find((section) => section.startsWith('agent-type '))
    const entry = role?.split(/^[ \t]*-[ \t]+/m).find((line) => line.startsWith('summarizer:'))
    const summary = entry?.replaceAll(/\s+/g, ' ').split('.', 1)[0]
    if (
      result?.exitCode !== 0 ||
      result.signal !== null ||
      !summary ||
      !/^summarizer: (?:a )?(?:summarizer(?: agent)? (?:with no tools|without tools|that (?:has|uses) no tools)|tool[- ]free summarizer(?: agent)?)$/i.test(
        summary.trim(),
      )
    )
      throw unavailable()
    signal.throwIfAborted()
  } finally {
    if (!(await stopSubprocess(handle, { eofGraceMs: 0, exitWaitMs: 1000 }))) throw unavailable()
  }
}

/** An idle reviewer can handle the next approval; overlapping or cancelled requests never share a transport. */
export class DevinReviewer implements ApprovalReviewBackend {
  private readonly lifetime = new AbortController()
  private readonly active = new Set<Promise<unknown>>()
  private readonly idle = new Map<string, { worker: Worker; timer: NodeJS.Timeout }>()
  private closing?: Promise<void>

  constructor(
    private readonly subprocess: SubprocessSeam,
    private readonly onProcessWarn?: (message: string) => void,
  ) {}

  async review({
    profile,
    model,
    task,
    toolCall,
    locale,
    signal,
    beforeInference,
    inference,
  }: ApprovalReviewRequest): Promise<ApprovalReviewDecision> {
    if (
      this.subprocess.localExecution !== true ||
      !supportsLocalApprovalReview(process.platform) ||
      !isLocalDevinReviewProfile(profile) ||
      !isDevinReviewModel(model)
    )
      throw new ApprovalReviewError('review-unavailable')
    signal.throwIfAborted()
    this.lifetime.signal.throwIfAborted()
    const prompt = reviewPrompt(task, toolCall, locale)
    const env = { ...profile.env }
    const key = createHash('sha256')
      .update(JSON.stringify([profile.command, model, Object.entries(env).sort(([a], [b]) => a.localeCompare(b))]))
      .digest('hex')
    const deadline = reviewDeadline(signal, this.lifetime.signal, 15_000)
    const work = this.run(
      profile.command,
      env,
      key,
      model,
      prompt,
      deadline.signal,
      () => deadline.beforeInference(beforeInference),
      inference,
    )
    this.active.add(work)
    try {
      const decision = await work
      deadline.signal.throwIfAborted()
      return decision
    } catch (error) {
      deadline.signal.throwIfAborted()
      // Server errors can quote approval data or include private authentication diagnostics.
      throw error instanceof ApprovalReviewError ? error : new ApprovalReviewError('review-unavailable')
    } finally {
      deadline.close()
      this.active.delete(work)
    }
  }

  dispose(): Promise<void> {
    this.lifetime.abort()
    return (this.closing ??= (async () => {
      const closing = [...this.idle.values()].map(({ worker, timer }) => {
        clearTimeout(timer)
        return this.closeWorker(worker)
      })
      this.idle.clear()
      await Promise.allSettled([...this.active, ...closing])
    })())
  }

  private async openWorker(
    command: string,
    env: Record<string, string>,
    model: string,
    signal: AbortSignal,
  ): Promise<Worker> {
    const resolved = await this.subprocess.resolveExecutable(command, env, signal)
    if (!isAbsolute(resolved)) throw new ApprovalReviewError('unverified-reviewer')
    const binary = await realpath(resolved)
    signal.throwIfAborted()
    const workspace = await openReviewWorkspace(env)
    let conn: AcpClientConnection | undefined
    try {
      signal.throwIfAborted()
      const host = privateReviewSubprocess(this.subprocess)
      await assertToolFreeSummarizer(host, binary, workspace.cwd, workspace.env.PATH, signal)
      signal.throwIfAborted()
      const violation = new AbortController()
      conn = new AcpClientConnection(
        {
          argv: [
            binary,
            '--config',
            workspace.configPath,
            'acp',
            '--agent-type',
            'summarizer',
            '--model',
            model,
            '--process-model',
            'in-process',
          ],
          cwd: workspace.cwd,
          env: workspace.env,
          subprocess: host,
        },
        {
          ...(this.onProcessWarn ? { onProcessWarn: this.onProcessWarn } : {}),
          onPermissionRequest: () => {
            violation.abort(new ApprovalReviewError('unverified-reviewer'))
            return { outcome: { outcome: 'cancelled' } }
          },
        },
      )
      const init = await conn.initialize({ signal })
      if (!matchesAgentPeer('devin', init.agentInfo)) throw new ApprovalReviewError('unverified-reviewer')
      return { conn, workspace, violation, sessions: new Set() }
    } catch (e) {
      try {
        await conn?.close()
      } finally {
        await workspace.close()
      }
      throw e
    }
  }

  private async run(
    command: string,
    env: Record<string, string>,
    key: string,
    model: string,
    prompt: string,
    deadline: AbortSignal,
    beforeInference: ApprovalReviewRequest['beforeInference'],
    inference: ApprovalReviewRequest['inference'],
  ) {
    const idle = this.idle.get(key)
    if (idle) {
      clearTimeout(idle.timer)
      this.idle.delete(key)
    }
    let worker = idle?.worker
    if (worker && !worker.conn.isTransportAvailable) {
      await this.closeWorker(worker)
      worker = undefined
    }
    if (!worker) {
      deadline.throwIfAborted()
      worker = await this.openWorker(command, env, model, deadline)
    }
    let reusable = false
    try {
      const { conn, violation } = worker
      const signal = AbortSignal.any([deadline, violation.signal])
      signal.throwIfAborted()
      const session = await conn.newSession({}, { signal })
      const selected = reviewModel(session.configOptions)
      if (selected === undefined || !session.sessionId || worker.sessions.has(session.sessionId))
        throw new ApprovalReviewError('unverified-reviewer')
      if (selected !== model) throw new ApprovalReviewError('model-unavailable')
      worker.sessions.add(session.sessionId)
      const root = worker.workspace.root
      await assertEmptyReviewRegistry(root)
      const mcp = await this.readText(worker, session.sessionId, model, '/mcp', signal)
      if (mcp.text.trim() !== 'No MCP servers are configured.') throw new ApprovalReviewError('unverified-reviewer')
      await assertEmptyReviewRegistry(root)
      signal.throwIfAborted()
      await beforeInference?.()
      signal.throwIfAborted()
      const result = await this.readText(worker, session.sessionId, model, prompt, signal, inference, mcp.usage)
      const decision = readReviewDecision(result.text)
      await assertEmptyReviewRegistry(root)
      // Release each session before reusing the process. Discard a process that cannot prove session teardown.
      if (conn.agentCapabilities?.sessionCapabilities?.close) {
        await conn.closeSession(session.sessionId, { signal })
        reusable = true
      }
      signal.throwIfAborted()
      return decision
    } catch (error) {
      worker.violation.signal.throwIfAborted()
      throw error
    } finally {
      if (reusable && !deadline.aborted && !this.idle.has(key) && worker.sessions.size < 32) {
        const retiring = worker
        const timer = setTimeout(() => {
          this.idle.delete(key)
          const done = this.closeWorker(retiring)
          this.active.add(done)
          void done
            .catch(() => this.onProcessWarn?.('Devin review cleanup failed'))
            .finally(() => this.active.delete(done))
        }, 30_000)
        timer.unref()
        this.idle.set(key, { worker, timer })
      } else await this.closeWorker(worker)
    }
  }

  private async readText(
    worker: Worker,
    id: string,
    model: string,
    prompt: string,
    signal: AbortSignal,
    inference?: ApprovalReviewRequest['inference'],
    preflight?: Usage | null,
  ): Promise<{ text: string; usage: Usage | null | undefined }> {
    const { conn, violation } = worker
    let output = ''
    let bytes = 0
    const result = await conn.prompt(
      id,
      [{ type: 'text', text: prompt }],
      ({ sessionId, update }) => {
        if (
          update.sessionUpdate === 'tool_call' ||
          update.sessionUpdate === 'tool_call_update' ||
          update.sessionUpdate === 'subagent_spawned'
        ) {
          violation.abort(new ApprovalReviewError('unverified-reviewer'))
          return
        }
        if (sessionId !== id) return
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
          bytes += Buffer.byteLength(update.content.text)
          if (bytes <= MAX_REVIEW_OUTPUT_BYTES) output += update.content.text
          else violation.abort(new ApprovalReviewError('invalid-response'))
        } else if (
          update.sessionUpdate === 'agent_message_chunk' ||
          (update.sessionUpdate === 'config_option_update' && reviewModel(update.configOptions) !== model)
        ) {
          violation.abort(new ApprovalReviewError('unverified-reviewer'))
        }
      },
      { signal, ...(inference && { onRequestAttempt: inference.requestAttempt }) },
    )
    // v1 peers differ on turn versus session totals. With one fresh session and
    // a confirmed zero /mcp baseline, either interpretation names this exact prompt.
    if (
      inference &&
      preflight?.totalTokens === 0 &&
      preflight.inputTokens === 0 &&
      preflight.outputTokens === 0 &&
      result.usage
    ) {
      const { inputTokens, outputTokens, totalTokens } = result.usage
      if ([inputTokens, outputTokens, totalTokens].every((n) => Number.isSafeInteger(n) && n >= 0))
        inference.usage({ inputTokens, outputTokens, totalTokens })
    }
    signal.throwIfAborted()
    if (result.stopReason !== 'end_turn') throw new ApprovalReviewError('invalid-response')
    return { text: output, usage: result.usage }
  }

  private async closeWorker(worker: Worker) {
    try {
      await worker.conn.close()
      if (!worker.conn.isCleanupConfirmed) throw new ApprovalReviewError('unverified-reviewer')
    } finally {
      await worker.workspace.close()
    }
  }
}
