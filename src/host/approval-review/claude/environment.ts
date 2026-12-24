import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { ApprovalReviewError } from '../../../contract/approval-review.ts'
import { isReviewEnvironmentKey } from '../subprocess.ts'

const unavailable = () => new ApprovalReviewError('unverified-reviewer')
const credential = /^(?:ANTHROPIC_(?:API_KEY|AUTH_TOKEN)|CLAUDE_CODE_OAUTH_TOKEN)$/
const transport = /^(?:ANTHROPIC_(?:BASE_URL|MODEL|DEFAULT_(?:OPUS|SONNET|HAIKU|FABLE)_MODEL)|NODE_EXTRA_CA_CERTS)$/
const unsupported = /^(?:CLAUDE_CODE_(?:EXECUTABLE|USE_|OAUTH_TOKEN_FILE_DESCRIPTOR)|ANTHROPIC_)/

/** --restricted deliberately skips user settings. Keep only a static transport from that same profile.
 * Never source a credential helper, copy a login file, or redirect another account's credential. */
async function staticSettings(dir: string): Promise<Record<string, string>> {
  const file = await open(
    join(dir, 'settings.json'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw unavailable()
  })
  if (!file) return {}
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > 1024 * 1024 || info.uid !== process.getuid?.() || info.mode & 0o022)
      throw unavailable()
    const data = z.record(z.string(), z.unknown()).parse(JSON.parse(await file.readFile('utf8')))
    if (
      Object.keys(data).some((key) =>
        /Helper$|^aws(?:CredentialExport|AuthRefresh)$|^gcpAuthRefresh$|^modelOverrides$/.test(key),
      )
    )
      throw unavailable()
    return z.record(z.string(), z.string()).parse(data.env ?? {})
  } finally {
    await file.close()
  }
}

export async function claudeEnvironment(profile: Record<string, string>) {
  const home = profile.HOME ?? process.env.HOME ?? homedir()
  const dir = profile.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR ?? join(home, '.claude')
  if (!isAbsolute(home) || !isAbsolute(dir)) throw unavailable()
  const settings = await staticSettings(dir)
  const env: Record<string, string> = {
    HOME: home,
    ...(profile.CLAUDE_CONFIG_DIR || process.env.CLAUDE_CONFIG_DIR ? { CLAUDE_CONFIG_DIR: dir } : {}),
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK: '1',
    CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: '1',
    CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: '1',
  }
  for (const [key, value] of Object.entries({ ...process.env, ...profile })) {
    if (!value || (credential.test(key) && !Object.hasOwn(profile, key))) continue
    if (isReviewEnvironmentKey(key) || transport.test(key) || credential.test(key)) env[key] = value
    else if (unsupported.test(key)) throw unavailable()
  }
  for (const [key, value] of Object.entries(settings)) {
    if (!value) continue
    if (credential.test(key) || transport.test(key)) {
      if (env[key] && env[key] !== value) throw unavailable()
      env[key] = value
    } else if (unsupported.test(key)) throw unavailable()
  }
  if (Object.keys(env).filter((key) => credential.test(key)).length > 1) throw unavailable()
  if (env.ANTHROPIC_BASE_URL) {
    const target = URL.parse(env.ANTHROPIC_BASE_URL)
    if (
      !target ||
      target.username ||
      target.password ||
      (target.protocol !== 'https:' &&
        !(target.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)))
    )
      throw unavailable()
    // An endpoint must be paired with an explicit credential at the same authority level.
    if (
      ![profile, settings].some(
        (source) =>
          source.ANTHROPIC_BASE_URL === env.ANTHROPIC_BASE_URL &&
          (source.ANTHROPIC_API_KEY || source.ANTHROPIC_AUTH_TOKEN),
      )
    )
      throw unavailable()
  }
  if (env.PATH?.split(':').some((folder) => !isAbsolute(folder))) throw unavailable()
  return env
}
