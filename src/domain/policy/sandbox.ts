/**
 * ACP 原生访问策略。
 *
 * Agent 自己管理工具、凭证、skills 与 data home。插件不会在 ACP 子进程外再模拟
 * 一层沙箱。调用方用固定的 `danger-full-access` 标记 CLI 原生启动方式；
 * 输入区的 DSH 权限预设另由宿主管理，执行桥接的 DSH 工具时仍会生效。
 */

/// <reference types="node" />

import { AcpSpawnPlanError } from './errors.ts'

export type AcpSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

export interface AcpSpawnPlan {
  readonly argv: string[]
  readonly env: Record<string, string>
}

export { AcpSpawnPlanError } from './errors.ts'
export type { AcpSpawnPlanErrorCode } from './errors.ts'

export const ACP_NATIVE_XDG_ENV_KEYS: readonly string[] = [
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
]

export interface AcpSpawnPlanOptions {
  readonly mode: AcpSandboxMode
  readonly argv: readonly string[]
  readonly env: Record<string, string>
}

/** 生成原生启动计划；不包装 argv，也不重定向 Agent data home。 */
export function buildAcpSpawnPlan(options: AcpSpawnPlanOptions): AcpSpawnPlan {
  if (options.argv.length === 0) {
    throw new AcpSpawnPlanError('ACP_SPAWN_CONFIG', 'spawn plan requires a non-empty argv (argv[0] is the executable)')
  }
  if (options.mode !== 'danger-full-access') {
    throw new AcpSpawnPlanError(
      'ACP_SPAWN_CONFIG',
      `ACP sessions require Native Agent Access; received DSH permission mode "${options.mode}"`,
    )
  }
  return {
    argv: [...options.argv],
    env: { ...options.env },
  }
}
