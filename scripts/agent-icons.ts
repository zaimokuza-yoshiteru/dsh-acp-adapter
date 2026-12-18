// No dependencies: release and manual Registry sync run before pnpm install.
import { createHash } from 'node:crypto'
import artwork from '../assets/agent-icons/icons.json' with { type: 'json' }
import sources from '../assets/agent-icons/sources.json' with { type: 'json' }

type Source = {
  registrySha256: string
  reference?: string
  review?: string
} & ({ aliasOf: string } | { source: string; sha256: string })

const digest = /^[a-f0-9]{64}$/
const png = 'data:image/png;base64,'

export function validateIconSources(
  icons: Record<string, string> = artwork,
  entries: Record<string, Source> = sources,
) {
  const marks = new Map(Object.entries(icons))
  for (const [id, entry] of Object.entries(entries)) {
    if (!digest.test(entry.registrySha256) || (entry.review !== 'retained' && !entry.reference?.startsWith('https://')))
      throw new Error(`Missing icon reference or Registry hash for ${id}`)
    if ('aliasOf' in entry) {
      if (!Object.hasOwn(icons, entry.aliasOf)) throw new Error(`Unknown icon alias target for ${id}`)
      continue
    }
    const mark = marks.get(id)
    if (!mark || !entry.source.startsWith('https://')) throw new Error(`Missing icon or source for ${id}`)
    const bytes = mark.startsWith(png) ? Buffer.from(mark.slice(png.length), 'base64') : mark
    if (Buffer.isBuffer(bytes) && png + bytes.toString('base64') !== mark)
      throw new Error(`Invalid PNG encoding for ${id}`)
    if (createHash('sha256').update(bytes).digest('hex') !== entry.sha256)
      throw new Error(`Unreviewed icon change for ${id}`)
    marks.delete(id)
  }
  if (marks.size) throw new Error(`Missing icon provenance for ${[...marks.keys()].join(', ')}`)
}

// Only hash bytes from the fixed ACP origin. Never follow a URL from the catalog or load image code.
async function registryHash(url: string, deadline: AbortSignal) {
  const signal = AbortSignal.any([deadline, AbortSignal.timeout(5000)])
  const response = await fetch(url, { signal, redirect: 'error' })
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    return
  }
  let size = 0
  const hash = createHash('sha256')
  for await (const part of response.body) {
    size += part.length
    if (size > 65536) return
    hash.update(part)
  }
  return size ? hash.digest('hex') : undefined
}

export async function auditRegistryIcons(
  agents: readonly { id: string; icon?: unknown }[],
  online: boolean,
  frozen?: Readonly<Record<string, string>>,
) {
  const known = new Map<string, Source>(Object.entries(sources))
  const review: Record<string, string> = {}
  const hashes: Record<string, string> = {}
  const unconfirmed: string[] = []
  const queue: string[] = []
  const base = 'https://cdn.agentclientprotocol.com/registry/v1/latest/'
  for (const { id, icon } of agents) {
    const entry = known.get(id)
    known.delete(id)
    if (entry?.review === 'unconfirmed') unconfirmed.push(id)
    if (!entry) review[id] = 'no reviewed icon'
    else if (icon !== base + id + '.svg') review[id] = 'unexpected icon URL'
    else if (online) queue.push(id)
  }
  for (const [id, entry] of known) if (entry.review !== 'retained') review[id] = 'absent from catalog'
  const deadline = AbortSignal.timeout(20000)
  async function worker() {
    for (let id; (id = queue.shift());) {
      const value = frozen ? frozen[id] : await registryHash(base + id + '.svg', deadline).catch(() => undefined)
      if (!value || !digest.test(value)) review[id] = 'unavailable'
      else {
        hashes[id] = value
        if (value !== sources[id as keyof typeof sources].registrySha256) review[id] = 'changed artwork'
      }
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker))
  return { online, hashes, review, unconfirmed }
}
