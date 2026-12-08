import type { AcpReviewOperationDetail } from '../../contract/review-operation-detail.ts'

/** Present each original argv boundary, including empty arguments. This text is never executed. */
export function formatReviewArguments(argv: readonly string[]): string {
  return argv.map((arg) => (/^[\w./:=@%+,~-]+$/u.test(arg) ? arg : JSON.stringify(arg))).join(' ')
}

/** Older entries may store just the executable and an argv array with or without argv[0]. */
export function reviewCommandPreview(detail: AcpReviewOperationDetail | undefined): string | undefined {
  const command = detail?.command
  const argv = detail?.argv
  if (!argv?.length) return command
  if (!command || command === argv[0]) return formatReviewArguments(argv)
  if (/^[\p{L}\p{N}_./\\:@%+,~-]+$/u.test(command)) return formatReviewArguments([command, ...argv])
  return command
}
