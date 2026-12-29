import { describe, expect, it } from 'vitest'
import { CodexBrowserCompletion } from '../../../src/agents/codex.ts'

function render(parts: string[]) {
  const message = new CodexBrowserCompletion()
  return parts.map((part) => message.push(part)).join('') + message.finish()
}

function checkSplits(source: string, expected: string) {
  expect(render([source])).toBe(expected)
  expect(render(source.split(''))).toBe(expected)
  for (let i = 0; i <= source.length; i++) expect(render([source.slice(0, i), source.slice(i)])).toBe(expected)
}

describe('Codex browser completion messages', () => {
  const marker = '::browser-complete{title="已检查 \\"tabs\\" and \\\\{links} 🌍"}'
  const full = marker.padEnd(512)

  it.each([marker, ' \r\n\t    ' + marker + ' \t\r\n', full, marker.padStart(512)])(
    'reserves only the whole message %j',
    (source) => checkSplits(source, ''),
  )

  it.each([
    marker + ' is literal.',
    marker + '\n\nAfter',
    'Before\n' + marker + '\nAfter',
    marker + '\n' + marker,
    '- a\n  ~~~\n\tcode\n  ' + marker + '\n  ~~~\n\n' + marker,
    '-\n  ~~~\n  ' + marker + '\n' + marker,
    'text\n    code `test\n' + marker + '\nend`\n\n' + marker,
    '## title `\n' + marker,
    '- ' + marker,
    '> ' + marker,
    '`' + marker + '`',
    '```text\n' + marker + '\n```',
    '\u00a0' + marker,
    marker + '\u2028',
    '::browser-complete{title="unfinished}',
    '::browser-complete{foo="x"}',
    '::browser-complete{title="a" title="b"}',
    '::browser-complete{title="a" state="done"}',
    '::browser-complete{ title="x"}',
    '::Browser-complete{title="x"}',
    '::bro',
    ' \t\r\n',
    full + ' ',
    ...['', ' \u3000', '\\n', '\\t', '\\q', '\0', '\x1f', '\x7f', '\n', '\t', '\u2028', '\u2029'].map(
      (title) => '::browser-complete{title="' + title + '"}',
    ),
  ])('preserves literal and malformed messages %j', (source) => checkSplits(source, source))

  it('releases the candidate immediately on every C1 control, including NEXT LINE', () => {
    const prefix = '::browser-complete{title="Checked'
    for (let code = 0x80; code <= 0x9f; code++) {
      const control = String.fromCharCode(code)
      const source = prefix + control + 'tabs"}'
      checkSplits(source, source)
      const message = new CodexBrowserCompletion()
      expect(message.push(prefix)).toBe('')
      expect(message.push(control)).toBe(prefix + control)
      expect(message.push(marker)).toBe(marker)
      expect(message.finish()).toBe('')
    }
  })

  it('previews without consuming and releases the entire candidate on the first mismatch', () => {
    const message = new CodexBrowserCompletion()
    expect(message.push('::bro')).toBe('')
    expect(message.hasPendingText).toBe(true)
    expect(message.push(marker.slice(5) + '\n')).toBe('')
    expect(message.hasPendingText).toBe(false)
    expect(message.push('x')).toBe(marker + '\nx')
    expect(message.push(marker)).toBe(marker)
    expect(message.finish()).toBe('')
  })

  it('passes through immediately at unit 513 and whenever completion becomes impossible', () => {
    for (const [candidate, mismatch] of [
      [full, ' '],
      ['::bro', 'X'],
      ['::browser-complete{title="a\\', 'n'],
    ] as const) {
      const message = new CodexBrowserCompletion()
      expect(message.push(candidate)).toBe('')
      expect(message.push(mismatch)).toBe(candidate + mismatch)
      expect(message.push(marker)).toBe(marker)
      expect(message.finish()).toBe('')
    }
  })
})
