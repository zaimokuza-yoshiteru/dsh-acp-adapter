import { matchesAgentPeer } from '../../../src/contract/agent-peer.ts'
import { expect, it } from 'vitest'
import { isLocalDevinReviewProfile } from '../../../src/contract/devin-review.ts'

it('matches the local Devin ACP entrypoint without treating a wrapper or Cloud session as local', () => {
  expect(isLocalDevinReviewProfile({ command: '/opt/local/bin/devin', args: ['acp'] })).toBe(true)
  expect(isLocalDevinReviewProfile({ command: String.raw`C:\Apps\Devin.exe`, args: ['acp'] })).toBe(true)
  expect(
    isLocalDevinReviewProfile({
      command: 'devin',
      args: ['--permission-mode', 'auto', 'acp', '--process-model', 'in-process', '--model', 'swe-2-high'],
    }),
  ).toBe(true)
  for (const mode of ['normal', 'auto', 'accept-edits', 'smart', 'dangerous', 'yolo', 'bypass', 'autonomous']) {
    for (const flag of [['--permission-mode', mode], [`--permission-mode=${mode}`]]) {
      expect(
        isLocalDevinReviewProfile({
          command: 'devin',
          args: [...flag, '--sandbox', 'acp', '--process-model=in-process', '--model=swe-2-high'],
        }),
      ).toBe(true)
    }
  }
  for (const profile of [
    { command: 'devin', args: ['acp', '--permission-mode=normal'] },
    { command: 'devin', args: ['--permission-mode=ask', 'acp'] },
    { command: 'devin', args: ['--permission-mode=plan', 'acp'] },
    { command: 'devin', args: ['--permission-mode=', 'acp'] },
    { command: 'devin', args: ['acp', 'acp'] },
    { command: 'devin', args: ['--model=acp'] },
    { command: 'devin', args: ['acp', '--cloud'] },
    { command: 'devin', args: ['acp', '--agent-type', 'review'] },
    { command: 'devin', args: ['--config', '/other/config', 'acp'] },
    { command: 'devin', args: ['--model', 'acp'] },
    { command: 'company-devin', args: ['acp'] },
    { command: 'node', args: ['devin.js', 'acp'] },
  ])
    expect(isLocalDevinReviewProfile(profile)).toBe(false)
})

it('identifies Devin by both ACP identity fields across release and custom builds', () => {
  const info = { name: 'affogato', title: 'Devin Agent', version: '3000.14.30821' }
  expect(matchesAgentPeer('devin', info)).toBe(true)
  for (const version of ['3000.14.30820', '3000.16.16', '2026.12.08+local', 'unknown', ''])
    expect(matchesAgentPeer('devin', { ...info, version })).toBe(true)
  expect(matchesAgentPeer('devin', { ...info, title: 'Other Agent' })).toBe(false)
  expect(matchesAgentPeer('devin', { name: info.name, version: info.version })).toBe(false)
  expect(matchesAgentPeer('devin', undefined)).toBe(false)
  expect(matchesAgentPeer('devin', { ...info, name: 'custom' })).toBe(false)
})
