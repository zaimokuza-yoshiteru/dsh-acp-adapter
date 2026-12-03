import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'

export interface DevinCatalogModel {
  readonly id: string
}

export interface DevinModelRouteEvidence {
  readonly creationModelId: string | undefined
  readonly requestModelIds: readonly (string | undefined)[]
}

/** Only fixed, account-independent messages from the model preflight may reach the CI log. */
export class DevinModelPreflightError extends Error {}

/** Read the authorized route only inside an opted-in test, never during suite discovery. */
export function configuredDevinTestModel(environment: NodeJS.ProcessEnv = process.env): string {
  const primary = environment.DEVIN_TEST_MODEL
  const legacy = environment.DSH_E2E_LIVE_DEVIN_MODEL
  if (primary !== undefined && legacy !== undefined && primary !== legacy)
    throw new Error('Conflicting DEVIN_TEST_MODEL and DSH_E2E_LIVE_DEVIN_MODEL')
  const model = primary ?? legacy
  if (model === undefined || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(model))
    throw new Error('Explicitly set DEVIN_TEST_MODEL to the exact authorized model ID')
  return model
}

/** Fail closed on missing or ambiguous price rows. Never include account catalog output in errors. */
export function assertDevinTestPrice(catalog: unknown, modelId: string, authorizedCost: string): void {
  const rows: Record<string, unknown>[] = []
  const visit = (value: unknown) => {
    if (value === null || typeof value !== 'object') return
    if (Array.isArray(value)) return value.forEach(visit)
    const record = value as Record<string, unknown>
    if (record.model_uid === modelId) rows.push(record)
    else Object.values(record).forEach(visit)
  }
  visit(catalog)
  const row = rows[0]
  if (rows.length !== 1 || !row)
    throw new DevinModelPreflightError('Cannot verify one current Devin CLI price for the selected model')
  if (authorizedCost === 'Free' && row.cost_tier === 'Free' && !row.cost_summary) return
  if (
    typeof row.cost_summary === 'string' &&
    row.cost_summary === authorizedCost &&
    /\$\d+(?:\.\d+)? \/ 1M Input/.test(authorizedCost) &&
    /\$\d+(?:\.\d+)? \/ 1M Output/.test(authorizedCost)
  )
    return
  throw new DevinModelPreflightError(
    'Current Devin CLI price does not match the authorized cost. Check devin models list --format json',
  )
}

/** Check the authenticated ACP route and ask the very same CLI/account for its price before inference. */
export async function verifyDevinTestModel<T extends DevinCatalogModel>(
  models: readonly T[],
  modelId: string,
  subprocess: Pick<SubprocessRuntime, 'resolveExecutable' | 'spawn'>,
  profile: { command: string; cwd: string; env: Record<string, string> },
  authorizedCost = process.env.DEVIN_TEST_COST ?? 'Free',
): Promise<T> {
  const model = models.find((entry) => entry.id === modelId)
  if (!model)
    throw new DevinModelPreflightError(
      'Configured Devin live-test model is unavailable in the authenticated ACP catalog',
    )
  let catalog: unknown
  try {
    const signal = AbortSignal.timeout(30_000)
    const executable = await subprocess.resolveExecutable(profile.command, profile.env, signal)
    const handle = subprocess.spawn({
      argv: [executable, 'models', 'list', '--format', 'json', '--process-model', 'in-process'],
      cwd: profile.cwd,
      env: profile.env,
      signal,
      graceMs: 500,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 2_000_000 }, stderr: { maxBytes: 4096 } },
    })
    const result = await handle.done
    const output = handle.collected.stdout?.readFrom(0)
    if (result.exitCode !== 0 || !output || output.lossy) throw new Error()
    catalog = JSON.parse(output.text)
  } catch {
    throw new DevinModelPreflightError('Cannot verify the current Devin CLI price; no model request has been sent')
  }
  assertDevinTestPrice(catalog, model.id, authorizedCost)
  return model
}

/** Assert one live route uses the selected catalog model without echoing IDs. */
export function assertDevinModelRoute(
  role: 'Lead' | 'teammate',
  selectedModelId: string,
  actualModelId: string | undefined,
): void {
  if (actualModelId !== selectedModelId) {
    throw new Error(`Devin live-test ${role} route must use the selected catalog model`)
  }
}

/** Assert both live Team routes created and sent real requests with the selected model. */
export function assertDevinTeamModelRoutes(
  selectedModelId: string,
  lead: DevinModelRouteEvidence | undefined,
  teammate: DevinModelRouteEvidence | undefined,
): void {
  assertDevinModelRouteEvidence('Lead', selectedModelId, lead)
  assertDevinModelRouteEvidence('teammate', selectedModelId, teammate)
}

/** Validate persisted route facts, which remain available after an Agent is disposed. */
export function assertDevinModelRouteEvidence(
  role: 'Lead' | 'teammate',
  selectedModelId: string,
  evidence: DevinModelRouteEvidence | undefined,
): void {
  assertDevinModelRoute(role, selectedModelId, evidence?.creationModelId)
  if (evidence === undefined || evidence.requestModelIds.length === 0) {
    throw new Error(`Devin live-test ${role} route must include a real request header`)
  }
  for (const requestModelId of evidence.requestModelIds) {
    assertDevinModelRoute(role, selectedModelId, requestModelId)
  }
}
