import { SessionId } from '@deepseek-ai/dsh-session'
import { encodeSessionReferenceUri, formatSessionReferenceMention } from '@deepseek-ai/dsh-session-reference/grammar'
import { expect, it } from 'vitest'
import { draftReferences, referenceScope } from '../../../src/client/ui/reference-scope.ts'

it('identifies cross-workspace chips and bare URIs without interpreting labels or exposing hidden sources', () => {
  const local = SessionId('same')
  const target = SessionId('target')
  const other = SessionId('其他/编程')
  const hidden = SessionId('hidden')
  const workspaces = [{ sessionIds: [target, local] }, { sessionIds: [other] }]
  const chip = formatSessionReferenceMention({ sessionId: local, label: 'other' })
  const remote = encodeSessionReferenceUri(other)
  const scope = (draft: string) => referenceScope(target, workspaces, draftReferences(draft))
  expect(scope('plain text')).toBe('same')
  expect(scope(chip + ' ' + chip)).toBe('same')
  const tricky = formatSessionReferenceMention({ sessionId: local, label: 'name] \\ ' + remote })
  expect(scope(tricky)).toBe('same')
  expect(scope(tricky + ' ' + remote)).toBe('cross')
  expect(scope(chip + ' ' + remote)).toBe('cross')
  expect(scope(formatSessionReferenceMention({ sessionId: other, label: 'same' }))).toBe('cross')
  expect(scope(encodeSessionReferenceUri(hidden))).toBe('unknown')
  expect(referenceScope(hidden, workspaces, remote)).toBe('unknown')
})
