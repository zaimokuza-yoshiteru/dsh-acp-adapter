/** ACP protocol streams, command outcomes and bounded host-managed process cleanup. */
/// <reference types="node" />

import { PassThrough } from 'node:stream'
import type { Readable, Writable } from 'node:stream'
import {
  DEFAULT_STDERR_MAX_BYTES,
  DEFAULT_STDERR_MAX_LINES,
  StderrPrivateKeyScanner,
  StderrRing,
  defaultRedactStderrLine,
} from './stderr.ts'
import type { AcpSubprocessHandle, SubprocessSeam } from './subprocess.ts'
import { observeSubprocessExit, stopSubprocess } from './cleanup.ts'
import { processWarningReporter } from './warnings.ts'
import { isSubprocessLaunchFailure } from './subprocess.ts'
import { waitWithin } from './timeout.ts'
import type { AcpProcessExit, AcpProcessOptions } from './types.ts'

/** 拆除梯子第 1 级缺省：stdin EOF 后的等待窗口（毫秒）。 */
export const DEFAULT_EOF_GRACE_MS = 500
/** 拆除梯子第 2 级缺省：provider 的终止宽限（spawn spec 的 graceMs，毫秒）。 */
export const DEFAULT_TERM_GRACE_MS = 2_000
/**
 * 拆除梯子末级缺省：terminate 之后等待托管范围退出证明的上限（毫秒）。
 * 无法证明范围退出时告警后 resolve，
 * 绝不为退出证明挂死 DSH shutdown。
 */
export const DEFAULT_EXIT_WAIT_MS = 10_000
/** 崩溃分类时等待退出事实收割的上限（对端 stdout EOF 后 close 通常紧随）。 */
const CRASH_EXIT_HARVEST_MS = 500
/** waitForExit 超时后给退出事实（done 结算）的兜底收割窗口（毫秒）。 */
const EXIT_FACT_GRACE_MS = 500

/** 把 seam 拒绝值归一成 Error（seam 契约的 reject 恒为 Error；非 Error 是防御兜底）。 */
function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

/**
 * 一条 ACP agent 子进程：经 {@link SubprocessSeam} spawn，拥有 stdio/stderr 环/
 * 退出事实与拆除梯子。协议面（initialize 协商、typed RPC、错误分类、probe）由
 * src/protocol/v1/connection.ts 的 `AcpClientConnection` 在本类之上组合。
 * 用毕必须 {@link close}（幂等），否则子进程残留（宿主服务 dispose 另有兜底，
 * 但那不是本类放弃拆除的理由）。
 */
export class AcpAgentProcess {
  /** 最终 argv[0]（调用方解析 wrapArgv/spawnPlan 后的可执行文件）。 */
  readonly command: string
  /** spawn 同步抛错时无句柄；流违约仍保留句柄用于清理。 */
  private readonly handle: AcpSubprocessHandle | undefined
  /** 协议层接管的 stdin（spawn 失败路径上是 PassThrough 哑流：SDK 接线不炸，帧流入黑洞）。 */
  private readonly stdinStream: Writable
  /** 协议层接管的 stdout（同上失败路径为哑流）。 */
  private readonly stdoutStream: Readable
  private readonly eofGraceMs: number
  private readonly termGraceMs: number
  private readonly exitWaitMs: number
  /** 进程半的响亮告警通道（缺省落 console.error——无 hook 也要响亮）。 */
  private readonly onWarn: (message: string) => void
  private readonly stderrRing: StderrRing
  private stderrSuppressed = false
  private readonly stderrLeftoverCap: number
  private stderrFrame = ''
  private stderrFrameBytes = 0
  private stderrFrameOverflow = false
  private stderrLineScanner: StderrPrivateKeyScanner | undefined
  private stderrVisibleFrameStartMarker: string | undefined
  private stderrPendingCarriageReturn = false
  private stderrLineActive = false
  private processFailureError: Error | undefined
  private syncSpawnFailure: Error | undefined
  private exitInfo: AcpProcessExit | null = null
  readonly exitPromise: Promise<AcpProcessExit>
  /**
   * 启动或 provider 失败臂（同步抛错或 done reject）：协议层所有 RPC
   * 与之竞速。构造时已挂兜底 catch，未被竞速消费不触发 unhandledRejection。
   */
  readonly failureArm: Promise<never>
  private cleanupConfirmed = false
  private closing = false
  private closePromise: Promise<void> | undefined

  constructor(
    args: { argv: readonly string[]; cwd: string; env: Record<string, string>; subprocess: SubprocessSeam },
    options: AcpProcessOptions = {},
  ) {
    const command = args.argv[0]
    if (command === undefined || command === '') {
      throw new Error('AcpAgentProcess requires a non-empty argv (argv[0] is the executable)')
    }
    this.command = command
    this.eofGraceMs = options.eofGraceMs ?? DEFAULT_EOF_GRACE_MS
    this.termGraceMs = options.termGraceMs ?? DEFAULT_TERM_GRACE_MS
    this.exitWaitMs = options.exitWaitMs ?? DEFAULT_EXIT_WAIT_MS
    this.onWarn = processWarningReporter(options.onProcessWarn)
    this.stderrRing = new StderrRing(
      options.stderrMaxLines ?? DEFAULT_STDERR_MAX_LINES,
      options.stderrMaxBytes ?? DEFAULT_STDERR_MAX_BYTES,
      options.redactStderrLine ?? defaultRedactStderrLine,
    )
    this.stderrLeftoverCap = Math.max(0, (options.stderrMaxBytes ?? DEFAULT_STDERR_MAX_BYTES) - 1)

    // 结构化 spawn：argv 直达 seam，不经 shell（堵注入面； 经 spawnPlan/wrapArgv
    // 包 confine——spawnPlan 存在时其 env 整体替换 spec.env，由连接层在传入前解析）。
    // graceMs = 拆除梯子第 2 级的升级间隔（terminate 的 SIGTERM→SIGKILL 定时由 seam 持有）。
    // env = profile 显式覆盖；subprocess service 负责 scrubbed parent env 底座。
    let handle: AcpSubprocessHandle | undefined
    let syncFailure: Error | undefined
    try {
      handle = args.subprocess.spawn({
        argv: args.argv,
        cwd: args.cwd,
        env: args.env,
        graceMs: this.termGraceMs,
      })
      // seam 契约：pipe/pipe/pipe 由窄化适配器固定，流恒在场；缺场 = 实现违约，
      // 按 spawn 级失败处理（先 terminate 收回已 spawn 的进程，再落入失败态）。
      if (handle.stdin === undefined || handle.stdout === undefined || handle.stderr === undefined) {
        handle.terminate()
        throw new Error('subprocess implementation dropped a piped protocol stream')
      }
    } catch (error: unknown) {
      syncFailure = toError(error)
    }
    this.handle = handle
    this.syncSpawnFailure = syncFailure
    // spawn 失败路径的哑流：连接层构造即接线（Writable.toWeb 等），失败必须经
    // failureArm 延迟暴露给 initialize 分类，而非构造即炸穿。
    this.stdinStream = handle?.stdin ?? new PassThrough()
    this.stdoutStream = handle?.stdout ?? new PassThrough()

    this.exitPromise = new Promise<AcpProcessExit>((resolve) => {
      let settled = false
      const settle = (exit: AcpProcessExit): void => {
        if (settled) return
        settled = true
        resolve(exit)
      }
      if (handle === undefined) {
        settle({ code: null, signal: null })
        return
      }
      handle.done.then(
        (outcome) => {
          this.exitInfo = { code: outcome.exitCode, signal: outcome.signal }
          this.flushStderrLeftover()
          settle(this.exitInfo)
        },
        // 启动或 provider 失败没有退出事实；清理仍必须观察并终止托管范围。
        () => {
          settle({ code: null, signal: null })
        },
      )
    })

    this.failureArm = new Promise<never>((_resolve, reject) => {
      if (syncFailure !== undefined) {
        this.processFailureError = syncFailure
        reject(syncFailure)
        return
      }
      handle?.done.catch((error: unknown) => {
        this.processFailureError = toError(error)
        reject(this.processFailureError)
      })
    })
    // 未被 initialize 竞速消费时（构造后从未 initialize）不触发 unhandledRejection
    void this.failureArm.catch(() => {})

    if (handle !== undefined) {
      // stdin 的 'error'（对端退出后写 EPIPE）必须吞掉，否则 Node 把未处理流错误抛成进程级异常
      this.stdinStream.on('error', () => {})
      handle.stderr?.setEncoding('utf8')
      handle.stderr?.on('data', (chunk: string) => {
        if (!this.stderrSuppressed) this.ingestStderr(chunk)
      })
      handle.stderr?.once('end', () => {
        if (!this.stderrSuppressed) this.flushStderrLeftover()
      })
    }
  }

  /** 协议层接管 stdio 的缝：子进程 stdin（SDK ndJsonStream 的可写端）。 */
  get stdin(): Writable {
    return this.stdinStream
  }

  /** 协议层接管 stdio 的缝：子进程 stdout（SDK ndJsonStream 的可读端）。 */
  get stdout(): Readable {
    return this.stdoutStream
  }

  /** 退出事实；进程仍在运行（或 spawn 失败从未存在）时为 null。 */
  get exited(): AcpProcessExit | null {
    return this.exitInfo
  }

  /** True only after the provider confirms that the entire managed range exited. */
  get isCleanupConfirmed(): boolean {
    return this.cleanupConfirmed
  }

  /** Recheck the same provider-owned range after an inconclusive teardown. */
  async confirmExit(): Promise<boolean> {
    if (!this.closePromise) return false
    await this.closePromise
    if (!this.handle || this.cleanupConfirmed) return true
    this.cleanupConfirmed = await observeSubprocessExit(this.handle, this.exitWaitMs)
    return this.cleanupConfirmed
  }

  /** close 是否已发起。 */
  get isClosed(): boolean {
    return this.closePromise !== undefined
  }

  /** 拆除梯子是否已进场（close 首段同步置位；crash 分类据此区分主动拆除）。 */
  get isClosing(): boolean {
    return this.closing
  }

  /** Provider failure remains observable even after successful ACP initialization. */
  get failure(): Error | undefined {
    return this.processFailureError
  }

  /** Only synchronous launch or explicit OS executable failures prove a spawn failure. */
  get spawnFailure(): Error | undefined {
    return (
      this.syncSpawnFailure ??
      (isSubprocessLaunchFailure(this.processFailureError) ? this.processFailureError : undefined)
    )
  }

  /** Keep draining the pipe, but never retain output from a sensitive exchange. */
  suppressStderr(): void {
    this.stderrSuppressed = true
    this.stderrFrame = ''
  }

  /** 脱敏后的 stderr 环形缓冲快照（供健康/诊断端点与 crash 分类）。 */
  stderrLines(): string[] {
    return this.stderrRing.snapshot()
  }

  /** Idempotent EOF → provider termination → bounded managed-range exit observation. */
  close(): Promise<void> {
    this.closePromise ??= this.teardown()
    return this.closePromise
  }

  /** stdout EOF 后退出事实通常紧随；给上限等待收割 exit code + signal。 */
  async harvestExit(): Promise<AcpProcessExit | undefined> {
    if (this.exitInfo !== null) return this.exitInfo
    if (this.processFailureError !== undefined) return undefined
    return await waitWithin(this.exitPromise, CRASH_EXIT_HARVEST_MS)
  }

  private async teardown(): Promise<void> {
    this.closing = true
    if (this.handle !== undefined) {
      // A settled command (including provider failure) may leave live range members.
      this.cleanupConfirmed = await stopSubprocess(this.handle, {
        eofGraceMs: this.eofGraceMs,
        exitWaitMs: this.exitWaitMs,
        warn: this.onWarn,
      })
    }
    await waitWithin(this.exitPromise, EXIT_FACT_GRACE_MS)
  }

  private ingestStderr(chunk: string): void {
    let index = 0
    if (this.stderrPendingCarriageReturn) {
      this.stderrPendingCarriageReturn = false
      if (chunk.startsWith('\n')) {
        this.finishStderrLine()
        index = 1
      } else {
        this.startStderrFrameAfterCarriageReturn()
      }
    }

    while (index < chunk.length) {
      const lf = chunk.indexOf('\n', index)
      const cr = chunk.indexOf('\r', index)
      const next = lf < 0 ? cr : cr < 0 ? lf : Math.min(lf, cr)
      if (next < 0) {
        this.appendStderrText(chunk.slice(index))
        return
      }
      this.appendStderrText(chunk.slice(index, next))
      if (chunk[next] === '\n') {
        this.finishStderrLine()
        index = next + 1
        continue
      }
      this.stderrLineActive = true
      if (next + 1 === chunk.length) {
        this.stderrPendingCarriageReturn = true
        return
      }
      if (chunk[next + 1] === '\n') {
        this.finishStderrLine()
        index = next + 2
      } else {
        this.startStderrFrameAfterCarriageReturn()
        index = next + 1
      }
    }
  }

  private flushStderrLeftover(): void {
    if (this.stderrPendingCarriageReturn || this.stderrLineActive) this.finishStderrLine()
  }

  private scannerForStderrLine(): StderrPrivateKeyScanner {
    if (this.stderrLineScanner === undefined) {
      this.stderrLineScanner = new StderrPrivateKeyScanner(this.stderrRing.privateKeyEndMarker)
      this.stderrVisibleFrameStartMarker = this.stderrRing.privateKeyEndMarker
    }
    return this.stderrLineScanner
  }

  private appendStderrText(text: string): void {
    if (text.length === 0) return
    this.stderrLineActive = true
    this.scannerForStderrLine().push(text)
    if (this.stderrFrameOverflow) return
    const textBytes = Buffer.byteLength(text, 'utf8')
    if (this.stderrFrameBytes + textBytes > this.stderrLeftoverCap) {
      this.stderrFrame = ''
      this.stderrFrameBytes = 0
      this.stderrFrameOverflow = true
      return
    }
    this.stderrFrame += text
    this.stderrFrameBytes += textBytes
  }

  private startStderrFrameAfterCarriageReturn(): void {
    this.stderrLineActive = true
    const scanner = this.scannerForStderrLine()
    scanner.clearCarry()
    this.stderrVisibleFrameStartMarker = scanner.openEndMarker
    this.stderrFrame = ''
    this.stderrFrameBytes = 0
    this.stderrFrameOverflow = false
  }

  private finishStderrLine(): void {
    const scanner = this.scannerForStderrLine()
    if (this.stderrFrameOverflow) {
      this.stderrRing.pushTruncatedLine(scanner.openEndMarker)
    } else {
      this.stderrRing.setPrivateKeyEndMarker(this.stderrVisibleFrameStartMarker)
      this.stderrRing.push(this.stderrFrame)
      this.stderrRing.setPrivateKeyEndMarker(scanner.openEndMarker)
    }
    this.stderrFrame = ''
    this.stderrFrameBytes = 0
    this.stderrFrameOverflow = false
    this.stderrLineScanner = undefined
    this.stderrVisibleFrameStartMarker = undefined
    this.stderrPendingCarriageReturn = false
    this.stderrLineActive = false
  }
}
