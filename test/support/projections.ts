/** Mock a live registry read. Missing keys have no metadata, just as in DSH. */
export function liveProjectionSnapshot(values: object | undefined) {
  const meta = Object.fromEntries(
    Object.keys(values ?? {}).map((key) => [key, { registered: true, error: false, seq: 0 }]),
  )
  return { values: values ?? {}, meta, asOfSeq: 0 }
}
