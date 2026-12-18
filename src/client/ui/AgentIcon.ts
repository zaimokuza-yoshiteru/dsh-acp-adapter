import { createElement as h } from 'react'
import { IconTerminalOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { catalogIdOf, type AcpAgentConfig } from '../../contract/agent-config.ts'
import type { AcpScopeSnapshot } from '../data/logic.ts'
import artwork from '../../../assets/agent-icons/icons.json' with { type: 'json' }

type Identity = Pick<AcpAgentConfig, 'catalogId' | 'runtime'>
type Mark = { key: string; url: string; monochrome: boolean }
const cache = new Map<string, Mark>()

export function iconProfiles(state: AcpScopeSnapshot) {
  return state.status === 'ready' && state.writable ? state.value?.agents : undefined
}

/** Keep commands and environment data out of elements passed to other slots. */
export function profileIcon(id: string, profile: Identity | undefined, size = 16) {
  // A profile ID can be reused. Only a readable profile can resolve its catalog identity.
  return h(AgentIcon, { id: profile ? catalogIdOf(id, profile) : undefined, size })
}

/** Only fixed artwork is eligible. A profile name, executable or remote URL is never an image source. */
function agentMark(catalog: string): Mark | undefined {
  const key = catalog === 'opencode-v2' ? 'opencode' : catalog === 'kimi' ? 'kimi-code' : catalog
  if (!Object.hasOwn(artwork, key)) return
  const found = cache.get(key)
  if (found) return found
  const image = artwork[key as keyof typeof artwork]
  const mark = {
    key,
    url: image.startsWith('data:image/png;base64,') ? image : `data:image/svg+xml,${encodeURIComponent(image)}`,
    monochrome: image.includes('currentColor'),
  }
  cache.set(key, mark)
  return mark
}

/** Inline sizing also works inside the native model selector and portaled menus outside the plugin's CSS scope. */
export function AgentIcon({ id, size = 18 }: { id: string | undefined; size?: number }) {
  const mark = id ? agentMark(id) : undefined
  const style = { display: 'inline-flex', flex: 'none', width: size, height: size, verticalAlign: 'middle' }
  const attrs = { 'aria-hidden': true, 'data-acp-agent-icon': mark?.key ?? 'custom' }
  if (!mark) return h('span', { ...attrs, style }, h(IconTerminalOutlineMedium, { size }))
  if (mark.monochrome)
    return h('span', {
      ...attrs,
      style: {
        ...style,
        // Keep the inherited system foreground when forced colors suppress backgrounds.
        forcedColorAdjust: 'preserve-parent-color',
        backgroundColor: 'currentColor',
        mask: `url("${mark.url}") center / contain no-repeat`,
      },
    })
  return h('img', { ...attrs, style, alt: '', draggable: false, src: mark.url })
}
