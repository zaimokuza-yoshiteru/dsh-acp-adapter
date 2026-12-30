/** Shared before tag creation and in Actions. Unrecognized suffixes must never become npm tags. */
export function releaseChannel(version: string) {
  const parts = /^(\d+)\.(\d+)\.(\d+)(?:-(alpha|rc)(?:\.\d+)+)?$/.exec(version)
  if (!parts || version.split(/[.-]/).some((part) => /^0\d/.test(part))) return undefined
  return parts[4] === 'rc' ? 'next' : parts[4] === 'alpha' ? 'alpha' : 'stable'
}
