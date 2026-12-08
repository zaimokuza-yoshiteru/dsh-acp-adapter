import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

/** For the pinned manual question, verify that only the ACP session supplies MCP servers. */
export async function assertDevinSessionMcpIsolation(cwd: string, configRoot: string): Promise<void> {
  const read = async (path: string): Promise<Record<string, unknown> | undefined> => {
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw new Error('LIVE_DEVIN_MANUAL_CONFIG_UNREADABLE')
    }
    let value: unknown
    try {
      value = JSON.parse(text)
    } catch {
      throw new Error('LIVE_DEVIN_MANUAL_CONFIG_INVALID')
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value))
      throw new Error('LIVE_DEVIN_MANUAL_CONFIG_INVALID')
    return value as Record<string, unknown>
  }
  const configuration = await read(join(configRoot, 'devin', 'mcp_config.json'))
  if (configuration !== undefined) {
    const servers = configuration.mcpServers
    if (
      configuration.read_config_from !== undefined ||
      (servers !== undefined &&
        (servers === null ||
          typeof servers !== 'object' ||
          Array.isArray(servers) ||
          Object.keys(servers).length !== 0))
    )
      throw new Error('LIVE_DEVIN_MANUAL_CONFIG_NOT_ISOLATED')
  }
  for (const name of ['mcp_config.json', 'mcp_config.local.json'])
    if ((await read(join(cwd, '.devin', name))) !== undefined) throw new Error('LIVE_DEVIN_MANUAL_PROJECT_OVERRIDE')
  for (const path of [
    join(configRoot, 'devin', 'config.json'),
    join(cwd, '.devin', 'config.json'),
    join(cwd, '.devin', 'config.local.json'),
  ]) {
    const config = await read(path)
    if (config?.mcpServers !== undefined || config?.read_config_from !== undefined)
      throw new Error('LIVE_DEVIN_MANUAL_CONFIG_IMPORT')
  }
}
