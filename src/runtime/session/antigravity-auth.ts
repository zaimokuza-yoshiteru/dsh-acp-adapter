import { antigravityCompatibility, supportsPersonalOAuth } from '../../agents/antigravity.ts'
import type { AcpClientConnection } from '../../protocol/v1/connection.ts'
import { AcpClientError } from '../../protocol/v1/errors.ts'
import { raceAbort } from './prompt-permission.ts'

export interface AntigravityOAuth {
  readonly zh: boolean
  current(): boolean
  confirm(signal: AbortSignal): Promise<'authorize' | 'cancel' | 'unavailable'>
}

/** Only the live connection can advertise a method. Discovery never grants consent. */
export async function authorizeAntigravity(
  auth: AntigravityOAuth,
  connection: AcpClientConnection,
  signal: AbortSignal,
  retry: () => Promise<unknown>,
): Promise<void> {
  signal.throwIfAborted()
  const { zh } = auth
  const cancelled = () =>
    new AcpClientError(
      'auth_required',
      zh
        ? '已取消 Antigravity ACP 授权。消息未发送。'
        : 'Antigravity ACP authorization cancelled. No message was sent.',
    )
  if (!supportsPersonalOAuth(connection.authMethods))
    throw new AcpClientError(
      'auth_required',
      zh
        ? 'Antigravity 未提供 oauth-personal。请检查启动器，按该版本的说明登录。'
        : 'Antigravity did not offer oauth-personal. Check the launcher and sign in using the instructions for this version.',
    )

  const consentSignal = AbortSignal.any([signal, AbortSignal.timeout(120_000)])
  const consent = await raceAbort(
    auth.confirm(consentSignal).catch(() => 'unavailable' as const),
    consentSignal,
    () => 'cancel' as const,
  )
  signal.throwIfAborted()
  if (consentSignal.aborted)
    throw new AcpClientError(
      'timeout',
      zh ? '等待确认授权超时。消息未发送。' : 'ACP authorization confirmation timed out. No message was sent.',
    )
  if (consent === 'unavailable')
    throw new AcpClientError(
      'auth_required',
      zh ? '请在 DSH 交互会话中授权 Antigravity ACP。' : 'Start an interactive DSH chat to authorize Antigravity ACP.',
    )
  if (consent !== 'authorize' || !auth.current()) throw cancelled()
  try {
    await connection.authenticate(antigravityCompatibility.authMethod, { signal })
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof AcpClientError && error.kind === 'aborted') throw cancelled()
    const timeout = error instanceof AcpClientError && error.kind === 'timeout'
    throw new AcpClientError(
      timeout ? 'timeout' : 'auth_required',
      zh
        ? `Antigravity ACP 授权${timeout ? '超时' : '失败'}。消息未发送。若浏览器未打开，请在主机的可信 ACP 客户端选择 oauth-personal，手动打开该客户端提供的 Google 授权页面。勿分享链接或验证码。`
        : `Antigravity ACP authorization ${timeout ? 'timed out' : 'failed'}. No message was sent. If no browser opened, select oauth-personal in a trusted ACP client on the host and open its Google sign-in page manually. Keep links and codes private.`,
    )
  }
  signal.throwIfAborted()
  if (!auth.current()) throw cancelled()
  try {
    await retry()
  } catch (error) {
    signal.throwIfAborted()
    const timeout = error instanceof AcpClientError && error.kind === 'timeout'
    throw new AcpClientError(
      timeout ? 'timeout' : 'protocol-error',
      zh
        ? `授权成功，但重试创建会话${timeout ? '超时' : '失败'}。消息未发送，请检查 Agent 连接。`
        : `Antigravity authorization succeeded, but the session/new retry ${timeout ? 'timed out' : 'failed'}. No message was sent. Check the Agent connection.`,
    )
  }
}
