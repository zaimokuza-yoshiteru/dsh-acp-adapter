import { expect, it, vi } from 'vitest'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { Context } from '@deepseek-ai/cordis'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assertDevinTeamModelRoutes,
  assertDevinTestPrice,
  configuredDevinTestModel,
  verifyDevinTestModel,
} from '../../../scripts/devin-test-model.ts'

const modelId = 'test-model'
const price = '$0.5 / 1M Input · $0.05 / 1M Cached input · $2.5 / 1M Output'

it('requires an explicit model; the legacy local switch must agree if also supplied', () => {
  expect(configuredDevinTestModel({ DEVIN_TEST_MODEL: modelId })).toBe(modelId)
  expect(configuredDevinTestModel({ DSH_E2E_LIVE_DEVIN_MODEL: modelId })).toBe(modelId)
  expect(configuredDevinTestModel({ DEVIN_TEST_MODEL: modelId, DSH_E2E_LIVE_DEVIN_MODEL: modelId })).toBe(modelId)
  for (const id of [undefined, '', ' ', 'test-model ', '-flag', 'model;cmd'])
    expect(() => configuredDevinTestModel({ DEVIN_TEST_MODEL: id })).toThrow(/explicitly/i)
  expect(() => configuredDevinTestModel({ DEVIN_TEST_MODEL: modelId, DSH_E2E_LIVE_DEVIN_MODEL: 'other' })).toThrow(
    /conflicting/i,
  )
})

it('matches the exact CLI model UID and only the current authorized quote', () => {
  const free = { model_uid: modelId, cost_tier: 'Free' }
  const paid = { model_uid: modelId, cost_tier: 'Low cost', cost_summary: price }
  expect(() => assertDevinTestPrice({ models: [free] }, modelId, 'Free')).not.toThrow()
  expect(() => assertDevinTestPrice({ models: [paid] }, modelId, price)).not.toThrow()
  for (const row of [
    paid,
    { ...paid, cost_tier: 'Free' },
    { ...free, model_uid: 'other', label: modelId },
    { model_uid: modelId },
  ])
    expect(() => assertDevinTestPrice([row], modelId, 'Free')).toThrow()
  expect(() => assertDevinTestPrice([paid], modelId, price.replace('$0.5', '$0.4'))).toThrow()
  expect(() => assertDevinTestPrice([free, paid], modelId, price)).toThrow(/one current/)
})

it('checks the actual ACP catalog before starting the bounded read-only CLI price command', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-devin-price-'))
  const ctx = new Context()
  const runtime = new LocalSubprocessRuntime(ctx)
  try {
    // Node treats the first, fixed Devin subcommand ("models") as a script in the actual profile cwd.
    await writeFile(
      join(directory, 'models'),
      [
        "if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(['list','--format','json','--process-model','in-process'])) process.exit(3)",
        "if (process.env.DEVIN_TEST_FIXTURE_ACCOUNT !== 'fixture') process.exit(4)",
        "console.log(JSON.stringify({ models: [{ model_uid: 'test-model', cost_tier: 'Free' }] }))",
      ].join('\n'),
    )
    const spawn = vi.spyOn(runtime, 'spawn')
    const profile = { command: process.execPath, cwd: directory, env: { DEVIN_TEST_FIXTURE_ACCOUNT: 'fixture' } }
    const model = { id: modelId }
    await expect(verifyDevinTestModel([], modelId, runtime, profile, 'Free')).rejects.toThrow(/ACP catalog/)
    expect(spawn).not.toHaveBeenCalled()
    await expect(verifyDevinTestModel([model], modelId, runtime, profile, 'Free')).resolves.toBe(model)
    expect(spawn).toHaveBeenCalledTimes(1)
    await expect(verifyDevinTestModel([model], modelId, runtime, { ...profile, env: {} }, 'Free')).rejects.toThrow(
      /Cannot verify/,
    )
  } finally {
    await ctx.fiber.dispose()
    await rm(directory, { recursive: true, force: true })
  }
})

it('requires the live Lead and teammate routes to match the selected catalog model', () => {
  const route = {
    creationModelId: modelId,
    requestModelIds: [modelId],
  } as const
  // Persisted route evidence remains usable after a completed teammate is
  // disposed and removed from the live Agent registry.
  expect(() => assertDevinTeamModelRoutes(modelId, route, route)).not.toThrow()
  expect(() => assertDevinTeamModelRoutes(modelId, { ...route, creationModelId: 'another-model' }, route)).toThrow(
    'Devin live-test Lead route must use the selected catalog model',
  )
  expect(() => assertDevinTeamModelRoutes(modelId, route, undefined)).toThrow(
    'Devin live-test teammate route must use the selected catalog model',
  )
  expect(() => assertDevinTeamModelRoutes(modelId, route, { ...route, requestModelIds: ['another-model'] })).toThrow(
    'Devin live-test teammate route must use the selected catalog model',
  )
  expect(() => assertDevinTeamModelRoutes(modelId, route, { ...route, requestModelIds: [] })).toThrow(
    'Devin live-test teammate route must include a real request header',
  )
})
