import { lstat, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { supportsCodeBuddyReview } from '../../../contract/codebuddy-review.ts'
import { ApprovalReviewError } from '../../../contract/approval-review.ts'

const unverified = () => new ApprovalReviewError('unverified-reviewer')

async function requireAbsent(path: string) {
  if (
    await lstat(path).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw unverified()
    })
  )
    throw unverified()
}

/** CodeBuddy init lists the full built-in inventory even with --tools ''. Only the verified
 * npm releases have been tested for an empty wire tool set and rejection of unsolicited tools. */
export async function verifiedCodeBuddyBinary(path: string): Promise<string> {
  if (!isAbsolute(path)) throw unverified()
  const binary = await realpath(path)
  const root = dirname(dirname(binary))
  if (binary !== join(root, 'bin', 'codebuddy')) throw unverified()
  const file = join(root, 'package.json')
  const info = await lstat(file)
  if (!info.isFile() || info.size > 256 * 1024) throw unverified()
  const pkg = JSON.parse(await readFile(file, 'utf8'))
  if (pkg?.name !== '@tencent-ai/codebuddy-code' || !supportsCodeBuddyReview(pkg.version)) throw unverified()
  await requireAbsent(join(root, 'customization.json'))
  return binary
}

export async function codeBuddyWorkspace(profile: Readonly<Record<string, string>>) {
  // Do not silently change the destination by dropping an inherited routing or policy override.
  for (const key of Object.keys(process.env)) {
    if (/^(?:CODEBUDDY_|WORKBUDDY_|ACC_PRODUCT_CONFIG)/i.test(key) && !Object.hasOwn(profile, key)) throw unverified()
  }
  const managed =
    process.platform === 'darwin'
      ? ['/Library/Application Support/CodeBuddyCode', '/Library/Application Support/CodeBuddy']
      : ['/etc/codebuddy-code', '/etc/codebuddy']
  for (const path of managed) await requireAbsent(path)
  const base = await realpath(tmpdir())
  for (let path = base; ; path = dirname(path)) {
    for (const name of ['.git', '.codebuddy', '.workbuddy', '.agents', 'CODEBUDDY.md', 'AGENTS.md']) {
      await requireAbsent(join(path, name))
    }
    if (dirname(path) === path) break
  }

  const root = await mkdtemp(join(base, 'dsh-acp-codebuddy-review-'))
  const close = () => rm(root, { recursive: true, force: true })
  const cwd = join(root, 'work')
  const home = join(root, 'home')
  const tmp = join(root, 'tmp')
  try {
    for (const path of [cwd, home, tmp]) await mkdir(path, { mode: 0o700 })
    const env = {
      ...profile,
      HOME: home,
      TMPDIR: tmp,
      CODEBUDDY_CONFIG_DIR: join(home, '.codebuddy'),
      WORKBUDDY_CONFIG_DIR: join(home, '.workbuddy'),
      CODEBUDDY_CREDENTIALS_IN_MEMORY: '1',
      CODEBUDDY_MAX_RETRIES: '0',
      CODEBUDDY_API_KEY_HELPER_DISABLED: '1',
      CODEBUDDY_DISABLE_CUSTOM_MODELS_FILE: '1',
      CODEBUDDY_DISABLE_PLUGIN_INSTALLS: '1',
      CODEBUDDY_DISABLE_REMOTE_CONTROL: '1',
      CODEBUDDY_DISABLE_WORKFLOWS: '1',
      CODEBUDDY_DISABLE_HOT_RELOAD: '1',
      CODEBUDDY_DISABLE_BUILTIN_SUBAGENTS: '1',
      CODEBUDDY_DISABLE_AUTO_MEMORY: '1',
      CODEBUDDY_DISABLE_PARENT_MEMORY: '1',
      CODEBUDDY_DISABLE_LOCAL_STORAGE: '1',
      CODEBUDDY_DISABLE_FILE_LOGS: '1',
      CODEBUDDY_CODE_DISABLE_ROW_SUMMARY: '1',
      CODEBUDDY_CODE_DISABLE_SESSION_SUMMARY: '1',
    }
    return { cwd, env, close }
  } catch (error) {
    await close()
    throw error
  }
}
