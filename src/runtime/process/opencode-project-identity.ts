import { createHash } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'

export const openCodeIdentityModule = import.meta.url

/** The isolated probe and the business plugin both run this inside OpenCode itself.
 * A package-manager launcher may delegate serve and acp to different executables. */
export function openCodeProjectIdentity(): string | undefined {
  try {
    const main = (globalThis as { Bun?: { main?: string } }).Bun?.main?.replaceAll('\\', '/')
    // Standalone Bun embeds its entry in a virtual filesystem. An arbitrary source
    // script run by a shared Bun interpreter would require a dependency identity too.
    if (!main || !/^(?:\/\$bunfs\/|[a-z]:\/~bun\/)/i.test(main)) return undefined
    const executable = realpathSync(process.execPath)
    const { dev, ino, size, ctimeNs } = statSync(executable, { bigint: true })
    return createHash('sha256')
      .update(JSON.stringify([executable, main, ...[dev, ino, size, ctimeNs].map(String)]))
      .digest('hex')
  } catch {
    return undefined
  }
}
