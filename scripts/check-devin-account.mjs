/** Compare a read-only native Devin plan with the built adapter on the published DSH subprocess provider. */
import { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { resolveSubprocessSeam } from '../lib/host/composition/subprocess.js'
import { AccountUsageService } from '../lib/remote/account/service.js'
import { devinCredentialsPath, devinLiveEnvironment, writeDevinLiveCredentials } from './devin-live-auth.ts'

const command = process.argv[2]
if (!command || !isAbsolute(command)) throw new Error('Pass the absolute Devin executable path')
const token = process.env.WINDSURF_API_KEY
delete process.env.WINDSURF_API_KEY
const user = userInfo()
const root = await mkdtemp(join(tmpdir(), 'dsh-devin-account-'))
const ctx = new Context()
let removeCredentials
let account
let stage = 'prepare isolated native login'
try {
  const env = devinLiveEnvironment(
    root,
    process.platform === 'win32'
      ? { username: user.username, home: user.homedir, appData: process.env.APPDATA }
      : undefined,
  )
  removeCredentials = await writeDevinLiveCredentials(devinCredentialsPath(process.platform, env.HOME, env), token)

  stage = 'read native Devin plan'
  const native = spawnSync(command, ['auth', 'status', '--process-model', 'in-process'], {
    env: { ...process.env, ...env },
    cwd: tmpdir(),
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    maxBuffer: 512 * 1024,
    timeout: 15_000,
    windowsHide: true,
  })
  if (native.status !== 0 || !native.stdout) throw new Error()
  const nativePlan = stripVTControlCharacters(native.stdout)
    .split(/\r?\n/)
    .map((line) => /^\s*Plan:\s*(.+?)\s*$/i.exec(line)?.[1])
    .find(Boolean)
  if (!nativePlan) throw new Error()

  stage = 'resolve published DSH local subprocess'
  await ctx.plugin(LocalSubprocessRuntime)
  const provider = resolveSubprocessSeam(ctx)
  if (!provider.ok || !provider.seam.localExecution) throw new Error()
  stage = 'compare adapter and native plans'
  const profiles = new Map([['devin', { name: 'Devin', command, args: ['acp'], env }]])
  account = new AccountUsageService(provider, () => profiles)
  const view = await account.read('devin', true)
  if (view.provider !== 'devin' || view.status !== 'ready' || view.plan !== nativePlan) throw new Error()
} catch {
  // The native response may include the account name and email. Only report the failed stage.
  throw new Error('Devin account check failed to ' + stage)
} finally {
  try {
    await removeCredentials?.()
  } finally {
    try {
      await account?.close()
      await ctx.fiber.dispose()
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 3 })
    }
  }
}
console.log('Devin account: built adapter plan matched native auth status. No inference requested.')
