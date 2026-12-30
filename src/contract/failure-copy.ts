/** Only adapter-authored phrases and validated time values belong in the collapsed error row. */
export type FailureCopy = { readonly zh: string; readonly en: string }

export const scopedWeeklyLimit = {
  zh: '本次请求适用的每周额度已用完。',
  en: 'This request reached its weekly usage limit.',
}

export function localizedFailure(copy: FailureCopy, zh: boolean): string {
  return zh ? copy.zh : copy.en
}

export function resetTimeCopy(value: string): FailureCopy {
  return { zh: `重置时间为 ${value}。`, en: `Resets at ${value}.` }
}

export function retrySecondsCopy(seconds: number): FailureCopy {
  return { zh: `请在 ${seconds} 秒后重试。`, en: `Retry in ${seconds} s.` }
}

// A persisted message may have been written in another locale. Read only the
// next complete instruction, never search later diagnostics or echo their text.
export function readRetryCopy(suffix: string, sourceZh: boolean): FailureCopy | undefined {
  const text = !sourceZh && suffix.startsWith(' ') ? suffix.slice(1) : suffix
  const seconds = (sourceZh ? /^请在 ([1-9]\d{0,4}) 秒后重试。/ : /^Retry in ([1-9]\d{0,4}) s\.(?= |$)/).exec(text)?.[1]
  if (seconds && Number(seconds) <= 86_400) return retrySecondsCopy(Number(seconds))
  const reset = (sourceZh ? /^重置时间为 ([^。]{23,29})。/ : /^Resets at ([^.]{23,29})\.(?= |$)/).exec(text)?.[1]
  if (
    !reset ||
    !/^\d{4}-\d\d-\d\d (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d UTC(?:[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))?$/.test(reset)
  )
    return
  const date = reset.slice(0, 10)
  if (new Date(date).toJSON()?.startsWith(date)) return resetTimeCopy(reset)
}
