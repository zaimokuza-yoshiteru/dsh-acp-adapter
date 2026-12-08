import { constants } from 'node:fs'
import { chmod, copyFile, lstat, mkdir, open, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative } from 'node:path'

/** Official CLI credential location; no configuration or history discovery. */
export function devinCredentialsPath(
  platform: NodeJS.Platform,
  home: string,
  environment: Readonly<Record<string, string | undefined>>,
): string {
  if (platform === 'win32') {
    if (!environment.APPDATA) throw new Error('LIVE_AUTH_APPDATA_REQUIRED')
    return join(environment.APPDATA, 'devin', 'credentials.toml')
  }
  return join(environment.XDG_DATA_HOME || join(home, '.local', 'share'), 'devin', 'credentials.toml')
}

/** Copy only an explicitly authorized credential file into the disposable run's private data root. */
export async function copyDevinLiveCredentials(source: string, isolatedRoot: string): Promise<void> {
  const info = await lstat(source)
  if (!info.isFile() || info.size === 0 || info.size > 64 * 1024) throw new Error('LIVE_AUTH_FILE_INVALID')
  const destination = join(isolatedRoot, 'native-data', 'devin', 'credentials.toml')
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
  await copyFile(source, destination, constants.COPYFILE_EXCL)
  await chmod(destination, 0o600)
}

/** The Windows CLI also resolves Known Folders from the loaded ordinary-user profile. */
export function devinLiveEnvironment(
  root: string,
  windowsAccount?: { username: string; home: string; appData?: string },
) {
  let home = join(root, 'native-home')
  let data = join(root, 'native-data')
  if (windowsAccount) {
    const { username, home: profile, appData } = windowsAccount
    if (username !== 'dsh-acp-ci' || !isAbsolute(profile) || !appData || !isAbsolute(appData))
      throw new Error('LIVE_CONFIG_WINDOWS_USER_INVALID')
    const path = relative(profile, appData)
    if (!path || path.split(/[\\/]/)[0] === '..' || isAbsolute(path))
      throw new Error('LIVE_CONFIG_WINDOWS_USER_INVALID')
    home = profile
    data = appData
  }
  return {
    HOME: home,
    USERPROFILE: home,
    APPDATA: data,
    LOCALAPPDATA: join(root, 'native-cache'),
    XDG_CONFIG_HOME: join(root, 'native-config'),
    XDG_DATA_HOME: data,
    XDG_CACHE_HOME: join(root, 'native-cache'),
  }
}

/** Create only this run's native login file. Never replace an existing account credential. */
export async function writeDevinLiveCredentials(destination: string, token: string | undefined) {
  if (!token) throw new Error('LIVE_CONFIG_TOKEN_REQUIRED')
  if (/[\u0000-\u001f\u007f]/.test(token)) throw new Error('LIVE_CONFIG_TOKEN_INVALID')
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
  const file = await open(destination, 'wx', 0o600)
  const dispose = () => rm(destination, { force: true })
  try {
    try {
      await file.writeFile(`windsurf_api_key = ${JSON.stringify(token)}\n`)
    } finally {
      await file.close()
    }
  } catch (error) {
    await dispose()
    throw error
  }
  return dispose
}
