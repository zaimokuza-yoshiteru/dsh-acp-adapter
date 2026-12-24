import { lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { AcpAgentConfig } from '../../contract/agent-config.ts'
import { cliReviewer } from '../../contract/review-cli.ts'
import { profileLaunchIdentityHash } from './launch-fingerprint.ts'
import { acpCanonicalHash16 } from '../../persistence/sidecar.ts'

/** Only review consent depends on CLI routing files. Do not open a credential file
 * during discovery or invalidate ordinary session bindings on a settings edit. */
export function reviewIdentity(id: string, profile: AcpAgentConfig): string | undefined {
  const launch = profileLaunchIdentityHash(id, profile)
  const source = cliReviewer(id, profile)
  if (source !== 'claude' && source !== 'codex') return launch
  const env = profile.env
  const home = env.HOME ?? process.env.HOME ?? homedir()
  const file =
    source === 'claude'
      ? join(env.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR ?? join(home, '.claude'), 'settings.json')
      : join(env.CODEX_HOME ?? process.env.CODEX_HOME ?? join(home, '.codex'), 'config.toml')
  if (!isAbsolute(file)) return undefined
  try {
    const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false })
    if (stat && !stat.isFile()) return undefined
    // A replacement, including an atomic rename or an edit that preserves mtime,
    // requires the user to select the destination again. Never return a file path.
    return stat ? acpCanonicalHash16([launch, file, String(stat.dev), String(stat.ino), String(stat.ctimeNs)]) : launch
  } catch {
    return undefined
  }
}
