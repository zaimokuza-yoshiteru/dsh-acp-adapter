import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { ApprovalReviewError } from '../../../contract/approval-review.ts'
import { isCodexReviewModel, isLocalCodexReviewProfile } from '../../../contract/codex-review.ts'
import { stopSubprocess } from '../../../runtime/process/cleanup.ts'
import type { ApprovalReviewRequest } from '../backend.ts'
import { IsolatedCliReviewer, type IsolatedReviewRequest } from '../isolated-cli.ts'
import { reviewJsonLines } from '../review-json-lines.ts'
import { isReviewEnvironmentKey, privateReviewSubprocess } from '../subprocess.ts'
import { reviewConversation } from './protocol.ts'

const unavailable = () => new ApprovalReviewError('unverified-reviewer')

/** Let the configured CLI use its own login. Never import an unrelated parent key or loader override. */
function codexEnvironment(profile: ApprovalReviewRequest['profile']) {
  const home = profile.env.HOME ?? process.env.HOME ?? homedir()
  const env: Record<string, string> = { HOME: home }
  const root = profile.env.CODEX_HOME ?? process.env.CODEX_HOME
  if (root !== undefined) env.CODEX_HOME = root
  for (const key of ['CODEX_PATH', 'CODEX_CONFIG', 'MODEL_PROVIDER', 'DEFAULT_AUTH_REQUEST', 'OPENAI_BASE_URL']) {
    if (profile.env[key] ?? process.env[key]) throw unavailable()
  }
  for (const [key, value] of Object.entries(profile.env)) {
    if (isReviewEnvironmentKey(key) || key === 'OPENAI_API_KEY' || key === 'CODEX_API_KEY') env[key] = value
    else if (key !== 'HOME' && key !== 'CODEX_HOME') throw unavailable()
  }
  if (
    !isLocalCodexReviewProfile({ ...profile, env }) ||
    (env.PATH ?? process.env.PATH)?.split(':').some((dir) => !isAbsolute(dir))
  )
    throw unavailable()
  return env
}

/** Each decision owns one fresh app server and one ephemeral, isolated thread. */
export class CodexReviewer extends IsolatedCliReviewer {
  protected accepts(request: ApprovalReviewRequest) {
    return isLocalCodexReviewProfile(request.profile) && isCodexReviewModel(request.model)
  }

  protected async run({ profile, model, beforeInference, inference, signal }: IsolatedReviewRequest, prompt: string) {
    const env = codexEnvironment(profile)
    const command = await this.subprocess.resolveExecutable(profile.command, env, signal)
    if (!isAbsolute(command)) throw unavailable()
    const binary = await realpath(command)
    const cwd = await mkdtemp(join(await realpath(tmpdir()), 'dsh-acp-codex-review-'))
    try {
      signal.throwIfAborted()
      const handle = privateReviewSubprocess(this.subprocess).spawn({
        argv: [binary, 'cli', 'app-server', '--stdio', '--disable', 'plugins', '--disable', 'apps'],
        cwd,
        env,
        signal,
        graceMs: 500,
      })
      void handle.done.catch(() => {})
      handle.stderr?.on('error', () => {}).resume()
      handle.stdin?.on('error', () => handle.stdout?.destroy(unavailable()))
      try {
        if (!handle.stdin || !handle.stdout) throw unavailable()
        const frames = reviewJsonLines(handle.stdout, signal)
        try {
          return await reviewConversation(frames, handle.stdin, cwd, model, prompt, beforeInference, inference)
        } finally {
          await frames.return(undefined)
        }
      } finally {
        if (!(await stopSubprocess(handle, { eofGraceMs: 300, exitWaitMs: 2000, warn: this.warn }))) throw unavailable()
      }
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  }
}
