import { assertDevinSessionMcpIsolation } from '../../scripts/devin-live-mcp-config.ts'
import { verifyDevinTestModel, type DevinCatalogModel } from '../../scripts/devin-test-model.ts'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  copyDevinLiveCredentials,
  devinCredentialsPath,
  devinLiveEnvironment,
  writeDevinLiveCredentials,
} from '../../scripts/devin-live-auth.ts'

import type { AcpRemoteService } from '../../src/remote/service.ts'
import { required } from './required.ts'
import type { DevinManualApprovalContext } from './live-devin-team-approval.ts'

export interface DevinLiveFixtureContext extends DevinManualApprovalContext {
  readonly tempDirectory: string
}

export async function devinCatalogCommand(remote: Pick<AcpRemoteService, 'health'>, id: string) {
  // Saving the profile already checked the connection. A targeted health request would require a new probe.
  const { providers } = await remote.health()
  return required(
    providers.find((entry) => entry.id === id),
    'Missing Devin catalog profile',
  ).command
}

/** Use the same project directory that the desktop adopts when it opens the workspace. */
export async function verifyDesktopDevinTestModel(
  host: { workspaceCwd: string; ctx: { subprocess: SubprocessRuntime } },
  models: readonly DevinCatalogModel[],
  modelId: string,
  profile: { command: string; env: Record<string, string> },
  authorizedCost?: string,
): Promise<void> {
  const cwd = join(host.workspaceCwd, 'workspace')
  await mkdir(cwd, { recursive: true })
  await verifyDevinTestModel(models, modelId, host.ctx.subprocess, { ...profile, cwd }, authorizedCost)
}

/** Isolate credentials, native configuration and history; DSH MCP belongs to each ACP session. */
export async function prepareLiveDevinEnvironment<T extends Readonly<Record<string, string>>>(
  authMode: string | undefined,
  forwarded: T,
  source = { platform: process.platform, home: homedir(), environment: process.env },
) {
  if (authMode !== undefined && authMode !== 'existing') throw new Error('LIVE_AUTH_MODE_INVALID')
  const root = await mkdtemp(join(tmpdir(), 'dsh-live-devin-auth-'))
  const dispose = () => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  try {
    const paths = devinLiveEnvironment(root)
    const { WINDSURF_API_KEY: token, ...envOverrides } = forwarded
    if (authMode === 'existing')
      await copyDevinLiveCredentials(devinCredentialsPath(source.platform, source.home, source.environment), root)
    else await writeDevinLiveCredentials(devinCredentialsPath(source.platform, paths.HOME, paths), token)
    const tempDirectory = join(root, 'tmp')
    await mkdir(tempDirectory, { mode: 0o700 })
    const env = {
      ...envOverrides,
      ...paths,
      TMPDIR: tempDirectory,
      TMP: tempDirectory,
      TEMP: tempDirectory,
    }
    const configRoot = source.platform === 'win32' ? env.APPDATA : env.XDG_CONFIG_HOME
    const assertIsolatedSessionMcp = (cwd: string) => assertDevinSessionMcpIsolation(cwd, configRoot)
    return { env, dispose, assertIsolatedSessionMcp }
  } catch (error) {
    await dispose()
    throw error
  }
}
