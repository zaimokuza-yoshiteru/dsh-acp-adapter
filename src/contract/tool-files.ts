import { redactSecretText } from './redaction.ts'

/** A log-only, turn-local summary. Paths are display labels, never open-file targets. */
export const toolFilesRecord = 'plugin:dsh-acp-adapter/tool-files'
export const maxToolFiles = 32
export interface ToolFiles {
  turn: number
  files: string[]
  truncated?: true
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    [toolFilesRecord]: ToolFiles
  }
}

export function isToolFileLabel(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    !/[\\:\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value) &&
    value.split('/').every((part) => part.trim() !== '' && part !== '..' && part !== '.') &&
    redactSecretText(value) === value
  )
}
