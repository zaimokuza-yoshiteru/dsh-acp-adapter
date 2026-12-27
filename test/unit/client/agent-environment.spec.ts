import { redactSecrets } from '@deepseek-ai/dsh-settings'
import { expect, it } from 'vitest'
import {
  ACP_SETTINGS_NS,
  draftFromAgent,
  withSavedEnvironment,
  type AcpSettings,
} from '../../../src/client/data/logic.ts'
import { accountOptions, accountRevision, accountTarget } from '../../../src/client/ui/account-query.ts'
import { Config } from '../../../src/host/composition/config.ts'

const privateValue = 'private-test-marker'
const profile = (command: string, args: string[], extra = {}) => ({
  name: command,
  command,
  args,
  env: { LAB_TAG: privateValue, EMPTY: '', ...extra },
})
const agents = {
  devin: profile('devin', ['acp']),
  codex: profile('codex-acp', [], { CODEX_CONFIG: privateValue }),
  claude: profile('claude-agent-acp', [], { ANTHROPIC_CUSTOM_HEADERS: privateValue }),
  antigravity: profile('agy', ['acp']),
  opencode: profile('opencode', ['acp'], { OPENCODE_CONFIG_CONTENT: privateValue }),
  codebuddy: profile('codebuddy', ['--acp'], { CODEBUDDY_BASE_URL: 'https://internal.invalid/' + privateValue }),
}

function projected(source = agents, revision = 1) {
  const live = Config({ agents: source, accountPolicies: { claude: { query: true } } })
  const values = Object.fromEntries(Object.entries(live).map(([key, ref]) => [key, ref.get()]))
  const { value, secrets } = redactSecrets(Config as never, values)
  const view = { ns: ACP_SETTINGS_NS, revision, secrets }
  const form = { status: 'ready' as const, writable: true, revision, value: value as AcpSettings }
  return { live, view, form, snapshot: withSavedEnvironment(form, view) }
}

it('uses the Host secret role for every variable, including JSON, custom names and empty values', () => {
  const { live, view, form, snapshot } = projected()
  expect(JSON.stringify([view, form, snapshot])).not.toContain(privateValue)
  expect(snapshot.status).toBe('ready')
  for (const [id, config] of Object.entries(agents)) {
    expect(live.agents.get()[id]?.env).toEqual(config.env)
    expect(form.value.agents[id]?.env).toEqual({})
    const draft = draftFromAgent(id, snapshot.value!.agents[id]!)
    expect(draft.savedEnvKeys).toEqual(Object.keys(config.env))
    expect(draft.envText).toBe('')
    expect(draft.savedEnvRevision).toEqual(expect.any(String))
  }
})

it('keeps account eligibility and enterprise portals scoped while hiding credential and endpoint values', () => {
  const { snapshot } = projected()
  const options = (id: string, model?: string) => accountOptions(id, snapshot.value!.agents[id]!, model)
  expect(options('devin').provider).toBe('devin')
  expect(options('codex').provider).toBeUndefined()
  expect(options('claude').provider).toBeUndefined()
  expect(options('antigravity').provider).toBe('antigravity')
  expect(options('opencode', 'opencode-go/example').links.map((row) => row.site)).toEqual(['opencode-billing'])
  expect(options('codebuddy').links).toEqual([])
  const china = projected({
    ...agents,
    codebuddy: profile('codebuddy', ['--acp'], { CODEBUDDY_INTERNET_ENVIRONMENT: 'internal' }),
  })
  expect(accountOptions('codebuddy', china.snapshot.value!.agents.codebuddy!).links.map((row) => row.site)).toEqual([
    'cn',
  ])
})

it('keeps the edited Agent, its account and its saved variables stable across unrelated settings changes', () => {
  const initial = projected()
  const devin = initial.snapshot.value!.agents.devin!
  const changed = projected({ ...agents, claude: profile('claude-agent-acp', [], { LAB_TAG: 'changed' }) }, 2)
  expect(changed.snapshot.value!.agents.devin).toEqual(devin)
  expect(accountRevision(accountTarget('devin', devin), changed.snapshot)).toBe(2)
  const sameValues = projected({ ...agents, claude: profile('claude-agent-acp', []) })
  expect(sameValues.snapshot.value!.agents.claude!.savedEnv!.revision).not.toBe(devin.savedEnv!.revision)
})

it('invalidates redacted launches on rotation and refuses mismatched or incomplete settings layers', () => {
  const { snapshot, form, view } = projected()
  const target = accountTarget('devin', snapshot.value!.agents.devin!)
  expect(accountRevision(target, snapshot)).toBe(1)
  const rotated = projected({ ...agents, devin: profile('devin', ['acp'], { LAB_TAG: 'replacement' }) }, 2)
  expect(() => accountRevision(target, rotated.snapshot)).toThrow()
  for (const invalid of [undefined, { ...view, revision: 2 }, { ...view, ns: 'other' }, { ...view, secrets: [] }]) {
    expect(withSavedEnvironment(form, invalid)).toMatchObject({ writable: false, value: undefined })
  }
  const policies = form.value.accountPolicies!
  policies.devin = { ...policies.devin!, envRevision: '' }
  expect(withSavedEnvironment(form, view)).toMatchObject({ writable: false, value: undefined })
})
