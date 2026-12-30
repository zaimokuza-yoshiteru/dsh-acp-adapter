import assert from 'node:assert/strict'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-tools'

// The packed Windows fixture uses a raw-only provider (agentPreset: false).
// Verify the Web default before switching only this empty session to direct calls.
export async function prepareWindowsCua(ctx: Context, agent: Agent) {
  assert.equal(ctx.agentPresets.composedPreset(agent.ctx), 'ptc')
  assert.ok(ctx.tools.get('run_code', agent), 'Expected the program entry in the default session')
  assert.ok(ctx.tools.getRegistration('cua', agent), 'Windows DSH did not register the native CUA tool')
  assert.equal(ctx.tools.get('cua', agent), undefined, 'PTC exposed a raw CUA entry')
  await ctx.agentPresets.select(agent, 'standard')
  assert.ok(ctx.tools.get('cua', agent), 'Raw-only provider missing from the direct-tool session')
}

type Desktop = { wtsState: number; inputDesktop: string; sameUser: boolean | null }

// Discovery and session-only consent still have coverage on a shared desktop.
// Capturing pixels additionally requires a positively identified desktop owner.
export function captureDesktopIssue(desktop: Desktop): string | undefined {
  if (desktop.wtsState !== 0) return 'no active Windows session'
  if (desktop.inputDesktop === 'access-denied') return 'input desktop access denied'
  if (desktop.inputDesktop !== 'default') return 'input desktop locked or unknown'
  if (desktop.sameUser !== true) return desktop.sameUser === false ? 'different desktop user' : 'unknown desktop user'
}

// Restrict exceptions to known capability probes. Unexpected errors and all
// failures after capture starts must fail the check.
export function captureProbeIssue(stage: string, hresult: string): string {
  if (stage === 'IsSupported') {
    if (hresult === 'unsupported') return 'Windows Graphics Capture is unsupported'
    if (hresult === '80040154') return 'Windows Graphics Capture is not registered'
    if (hresult === '8007000E') return 'Windows failed to query capture support (0x8007000E)'
  }
  if (stage === 'D3D11CreateDevice' && hresult === '887A0004') return 'no supported D3D11 hardware device'
  if (['IsSupported', 'CreateForWindow', 'StartCapture'].includes(stage) && hresult === '80070005')
    return 'capture access denied by Windows at ' + stage
  throw new Error('Windows capture control failed at ' + stage + ' (0x' + hresult + ')')
}

type Samples = { width: number; height: number; colors: number[][] }

// WGC can leave padding around the content. A decoded DSH PNG, in contrast,
// must always match its declared pixel dimensions exactly.
export function assertCaptureSurface(
  sample: Samples & { surfaceWidth: number; surfaceHeight: number; frameWidth: number; frameHeight: number },
) {
  const { frameWidth, frameHeight, surfaceWidth, surfaceHeight } = sample
  assert.ok(Number.isSafeInteger(frameWidth) && frameWidth >= 4 && frameWidth <= surfaceWidth, 'Invalid content width')
  assert.ok(
    Number.isSafeInteger(frameHeight) && frameHeight >= 4 && frameHeight <= surfaceHeight,
    'Invalid content height',
  )
  assertFixtureImage(sample, surfaceWidth, surfaceHeight)
}

export function assertFixtureImage(sample: Samples, expectedWidth: number, expectedHeight: number) {
  assert.ok(
    Number.isSafeInteger(sample.width) && sample.width > 0 && sample.width === expectedWidth,
    `Invalid capture width: ${sample.width} (expected ${expectedWidth})`,
  )
  assert.ok(
    Number.isSafeInteger(sample.height) && sample.height > 0 && sample.height === expectedHeight,
    `Invalid capture height: ${sample.height} (expected ${expectedHeight})`,
  )
  for (const [i, expected] of [
    [210, 35, 190],
    [25, 190, 70],
  ].entries()) {
    const rgb = sample.colors[i]
    assert.ok(
      rgb && expected.every((value, channel) => Math.abs((rgb[channel] ?? NaN) - value) <= 12),
      'Capture did not contain the fixture colors',
    )
  }
}
