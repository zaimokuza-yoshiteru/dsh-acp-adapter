import { randomBytes } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  ApprovalReviewError,
  supportsLocalApprovalReview,
  type ApprovalReviewDecision,
} from '../../../contract/approval-review.ts'
import { isLocalOpenCodeReviewProfile, isOpenCodeReviewModel } from '../../../contract/opencode-review.ts'
import { stopSubprocess } from '../../../runtime/process/cleanup.ts'
import type { SubprocessSeam } from '../../../runtime/process/subprocess.ts'
import type { ApprovalReviewBackend, ApprovalReviewRequest } from '../backend.ts'
import { MAX_REVIEW_OUTPUT_BYTES, readReviewDecision, reviewPrompt } from '../decision.ts'
import { reviewDeadline } from '../deadline.ts'
import { privateReviewSubprocess } from '../subprocess.ts'
import {
  localReviewApi,
  readServerEndpoint,
  textGenerationPath,
  textGenerationResult,
  verifyTextGenerationApi,
} from './review-api.ts'
import { verifyOpenCodeReviewBase, verifyOpenCodeReviewModel } from './review-config.ts'

function isBundledPlugin(value: unknown): boolean {
  if (!value || typeof value !== 'object' || !('source' in value)) return false
  const source = value.source
  return !!source && typeof source === 'object' && 'type' in source && source.type === 'builtin'
}

/** OpenCode's one-shot generation endpoint accepts only model and prompt; no Agent or tools session is created. */
export class OpenCodeReviewer implements ApprovalReviewBackend {
  private readonly lifetime = new AbortController()
  private readonly active = new Set<Promise<unknown>>()

  constructor(
    private readonly subprocess: SubprocessSeam,
    private readonly warn?: (message: string) => void,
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
      !this.subprocess.localExecution ||
      !supportsLocalApprovalReview(process.platform) ||
      !isLocalOpenCodeReviewProfile(profile) ||
      !isOpenCodeReviewModel(model)
    )
      throw new ApprovalReviewError('review-unavailable')
    signal.throwIfAborted()
    this.lifetime.signal.throwIfAborted()
    const prompt = reviewPrompt(task, toolCall, locale)
    const deadline = reviewDeadline(signal, this.lifetime.signal, 20_000)
    const work = this.run(
      profile,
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
      throw error instanceof ApprovalReviewError ? error : new ApprovalReviewError('review-unavailable')
    } finally {
      deadline.close()
      this.active.delete(work)
    }
  }

  async dispose(): Promise<void> {
    this.lifetime.abort()
    await Promise.allSettled([...this.active])
  }

  private async run(
    profile: ApprovalReviewRequest['profile'],
    model: string,
    prompt: string,
    signal: AbortSignal,
    beforeInference: ApprovalReviewRequest['beforeInference'],
    inference: ApprovalReviewRequest['inference'],
  ) {
    const { env, location } = await verifyOpenCodeReviewBase(profile.env)
    const command = await this.subprocess.resolveExecutable(profile.command, profile.env, signal)
    if (!isAbsolute(command)) throw new ApprovalReviewError('unverified-reviewer')
    const binary = await realpath(command)
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-acp-opencode-review-'))
    try {
      signal.throwIfAborted()
      const password = randomBytes(32).toString('base64url')
      const handle = privateReviewSubprocess(this.subprocess).spawn({
        argv: [binary, 'serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0'],
        cwd,
        env: { ...env, OPENCODE_PASSWORD: password },
        signal,
        graceMs: 500,
      })
      void handle.done.catch(() => {})
      handle.stderr?.resume()
      try {
        const url = await readServerEndpoint(handle.stdout, signal)
        const api = localReviewApi(url, password, signal)
        const info = await api('/api/info')
        if (!Array.isArray(info.urls) || !info.urls.includes(url)) throw new ApprovalReviewError('unverified-reviewer')
        verifyTextGenerationApi(await api('/openapi.json', undefined, 4 * 1024 * 1024))
        // Generate binds to global.config, not the process cwd or the business ACP session's directory.
        const base = await realpath(location)
        const scope = `?location%5Bdirectory%5D=${encodeURIComponent(base)}`
        const slash = model.indexOf('/')
        const selected = { providerID: model.slice(0, slash), id: model.slice(slash + 1) }
        // A cold server can publish a partial catalog while its providers activate.
        // Retry only the read; no approval data is sent until one exact model has a verified transport.
        const backoff = [100, 250, 500, 1000]
        for (let attempt = 0; ; attempt++) {
          const models = await api('/api/model' + scope, undefined, 4 * 1024 * 1024)
          if ((models.location as { directory?: unknown } | null)?.directory !== base || !Array.isArray(models.data))
            throw new ApprovalReviewError('unverified-reviewer')
          const matches = models.data.filter((m) => m?.providerID === selected.providerID && m?.id === selected.id)
          if (matches.length === 1) {
            verifyOpenCodeReviewModel(matches[0])
            break
          }
          const wait = backoff[attempt]
          if (matches.length || wait === undefined) throw new ApprovalReviewError('model-unavailable')
          await delay(wait, undefined, { signal })
        }
        const emptyInventory = async () => {
          for (const path of ['/api/plugin', '/api/mcp']) {
            const list = await api(path + scope)
            if (
              (list.location as { directory?: unknown } | null)?.directory !== base ||
              !Array.isArray(list.data) ||
              (path === '/api/mcp'
                ? list.data.length !== 0
                : list.data.some((plugin: unknown) => !isBundledPlugin(plugin)))
            )
              throw new ApprovalReviewError('unverified-reviewer')
          }
        }
        await emptyInventory()
        await beforeInference?.()
        signal.throwIfAborted()
        const output = await api(
          textGenerationPath,
          {
            model: selected,
            prompt,
          },
          undefined,
          inference?.requestAttempt,
        )
        const result = textGenerationResult.safeParse(output)
        if (!result.success || Buffer.byteLength(result.data.data.text) > MAX_REVIEW_OUTPUT_BYTES)
          throw new ApprovalReviewError('invalid-response')
        await emptyInventory()
        signal.throwIfAborted()
        await verifyOpenCodeReviewBase(profile.env)
        signal.throwIfAborted()
        return readReviewDecision(result.data.data.text)
      } finally {
        if (!(await stopSubprocess(handle, { eofGraceMs: 300, exitWaitMs: 2000, warn: this.warn })))
          throw new ApprovalReviewError('unverified-reviewer')
      }
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  }
}
