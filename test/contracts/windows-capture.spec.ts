import { describe, expect, it } from 'vitest'
import {
  assertCaptureSurface,
  assertFixtureImage,
  captureDesktopIssue,
  captureProbeIssue,
} from '../../scripts/windows-capture.ts'

describe('Windows fixture capture', () => {
  it('requires a known active default desktop owned by this user', () => {
    const desktop = { wtsState: 0, inputDesktop: 'default', sameUser: true }
    expect(captureDesktopIssue(desktop)).toBeUndefined()
    expect(captureDesktopIssue({ ...desktop, sameUser: false })).toMatch(/different/)
    expect(captureDesktopIssue({ ...desktop, sameUser: null })).toMatch(/unknown/)
    expect(captureDesktopIssue({ ...desktop, wtsState: -1 })).toMatch(/active/)
    expect(captureDesktopIssue({ ...desktop, inputDesktop: 'other' })).toMatch(/locked/)
    expect(captureDesktopIssue({ ...desktop, inputDesktop: 'access-denied' })).toMatch(/denied/)
  })

  it('separates known platform limitations from unexpected capture failures', () => {
    expect(captureProbeIssue('IsSupported', 'unsupported')).toMatch(/unsupported/)
    expect(captureProbeIssue('IsSupported', '80040154')).toMatch(/registered/)
    expect(captureProbeIssue('IsSupported', '8007000E')).toMatch(/8007000E/)
    expect(captureProbeIssue('CreateForWindow', '80070005')).toMatch(/denied/)
    expect(captureProbeIssue('D3D11CreateDevice', '887A0004')).toMatch(/D3D11/)
    expect(() => captureProbeIssue('IsSupported', '80004005')).toThrow(/80004005/)
    expect(() => captureProbeIssue('ReadFrame', '8007000E')).toThrow(/ReadFrame/)
    expect(() => captureProbeIssue('ReadFrame', '80070005')).toThrow(/ReadFrame/)
  })

  it('requires matching dimensions and both fixture colors in the right order', () => {
    const sample = {
      width: 360,
      height: 260,
      colors: [
        [211, 35, 191],
        [26, 190, 69],
      ],
    }
    assertFixtureImage(sample, 360, 260)
    const padded = { ...sample, frameWidth: 346, frameHeight: 253, surfaceWidth: 360, surfaceHeight: 260 }
    assertCaptureSurface(padded)
    expect(() => assertCaptureSurface({ ...padded, frameWidth: 361 })).toThrow(/content width/)
    expect(() => assertCaptureSurface({ ...padded, frameHeight: 0 })).toThrow(/content height/)
    expect(() => assertCaptureSurface({ ...padded, surfaceWidth: 359 })).toThrow(/capture width/)
    expect(() => assertFixtureImage(sample, 346, 253)).toThrow(/capture width/)
    expect(() => assertFixtureImage(sample, 0, 260)).toThrow(/width/)
    expect(() => assertFixtureImage(sample, 360, 261)).toThrow(/height/)
    for (const colors of [
      [],
      [[210, 35, 190]],
      [...sample.colors].reverse(),
      [
        [0, 0, 0],
        [0, 0, 0],
      ],
    ]) {
      expect(() => assertFixtureImage({ ...sample, colors }, 360, 260)).toThrow(/colors/)
    }
  })
})
