import { diagnosticReference } from '../data/diagnostics.ts'
import type { AcpProviderHealth } from '../data/logic.ts'
import type { AcpLocaleKey } from './locales.ts'
import type { AcpTranslate } from './agent-settings-types.ts'

/** Localize product-owned probe failures from stable facts; never render host prose verbatim. */
export function healthDiagnostic(
  t: AcpTranslate,
  command: string,
  health: AcpProviderHealth | undefined,
  transportError?: string | undefined,
): { message: string; reference?: string | undefined } | undefined {
  if (transportError !== undefined) {
    return {
      message: t('healthCheckTransportFailed', { reference: '' }),
      reference: diagnosticReference(transportError),
    }
  }
  if (health?.unavailableReason === 'agent-retired') return { message: t('agentRetired') }
  if (health?.probe.status !== 'error') return undefined
  const key: AcpLocaleKey =
    health.probe.failureKind === 'spawn-failure'
      ? 'probeNotInstalled'
      : health.probe.failureKind === 'auth_required'
        ? 'probeAuthRequired'
        : health.probe.failureKind === 'resource-exhausted'
          ? 'probeResourceExhausted'
          : health.probe.failureKind === 'timeout'
            ? 'probeTimeout'
            : health.probe.failureKind === 'crash'
              ? 'probeCrash'
              : health.probe.failureKind === 'aborted'
                ? 'probeCancelled'
                : 'probeProtocolError'
  return { message: t(key, { command, reference: '' }), reference: diagnosticReference(health.probe.message) }
}

/**
 * 产品状态只反映上次检查结果，不承诺持续连接。失败类别仍通过下方诊断和登录
 * 指引展示，但不会伪装成可持续跟踪的外部登录状态。
 */
export function stateText(t: AcpTranslate, state: AcpProviderHealth['state']): string {
  return t(state === 'ready' ? 'stateReady' : 'stateSavedUnverified')
}
