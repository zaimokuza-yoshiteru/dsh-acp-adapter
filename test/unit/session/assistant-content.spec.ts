import { describe, expect, it } from 'vitest'
import { nonTextContentFallback } from '../../../src/domain/session/assistant-content.ts'

describe('ACP answer resource previews', () => {
  it('keeps safe location hints inside an inert notice and drops credentials, query, fragment and direction overrides', () => {
    const preview = nonTextContentFallback({
      type: 'resource_link',
      name: 'Report\u202e [open](file:///private/report.docx)',
      mimeType: 'application/pdf',
      uri: 'https://private-user:private-pass@example.test/report?access=private-query#private-fragment',
    })
    expect(preview).toContain('Report')
    expect(preview).toContain('https://example.test/report')
    expect(preview).not.toMatch(/private-|\u202e/)
    // A bare URL in an inline code span would still be an active link in DSH.
    expect(preview).toMatch(/^`\[ACP resource: [^`\n]+\]`$/)
  })

  it('sanitizes a signed URL repeated as a title and hides inline resource payloads', () => {
    const uri = 'https://PRIVATE_USER:PRIVATE_PASSWORD@example.test/export.xlsx?signature=PRIVATE_LINK#PRIVATE_SECTION'
    const preview = nonTextContentFallback({ type: 'resource_link', name: 'Report', title: uri, uri })
    expect(preview).toContain('export.xlsx')
    expect(preview).not.toContain('PRIVATE')
    const embedded = nonTextContentFallback({
      type: 'resource',
      resource: {
        uri: 'file:///work/notes.txt',
        text:
          'Document\n' +
          uri +
          '\n![input](data:image/png;base64,PRIVATE_IMAGE)\nblob:https://example.test/PRIVATE_BLOB',
      },
    })
    expect(embedded).toContain('Document')
    expect(embedded).not.toMatch(/PRIVATE|data:image\/png|blob:https/)
  })

  it.each([
    'data:text/plain;base64,PRIVATE_BYTES',
    'blob:https://example.test/PRIVATE_BYTES',
    'javascript:PRIVATE_BYTES',
    'https://example.test/\nPRIVATE_BYTES',
  ])('omits untrusted image locations: %s', (uri) => {
    const preview = nonTextContentFallback({ type: 'image', mimeType: 'image/png', data: 'PRIVATE_IMAGE', uri })
    expect(preview).toContain('ACP image (image/png)')
    expect(preview).not.toContain('PRIVATE')
  })

  it('prevents embedded Markdown from ending the literal preview and loading a file or image', () => {
    const preview = nonTextContentFallback({
      type: 'resource',
      resource: {
        uri: 'memory://notes?session=private',
        mimeType: 'text/markdown',
        text:
          'Visible\n~~~\n````\n![file](file:///work/image.png)\nAuthorization: Bearer PRIVATE_VALUE\n' +
          'x'.repeat(5000),
      },
    })
    const [opening, ...lines] = preview.split('\n')
    expect(opening).toMatch(/^~{4,}$/)
    expect(lines.pop()).toBe(opening)
    expect(preview).toContain('memory://notes')
    expect(preview).toContain('Visible\n~~~\n````\n![file](file:///work/image.png)')
    expect(preview).not.toMatch(/session=private|PRIVATE_VALUE/)
    expect(preview).toContain('[ACP text resource truncated]')
    expect(preview.length).toBeLessThan(4500)
  })

  it('keeps backticks and Markdown in a resource name inside a single literal block', () => {
    const preview = nonTextContentFallback({
      type: 'resource_link',
      name: '`demo` ![image](file:///work/image.png)',
      uri: 'file:///work/demo.xlsx',
    })
    expect(preview).toMatch(/^~~~\n\[ACP resource: `demo` .*file:\/\/\/work\/demo\.xlsx.*\]\n~~~$/)
  })
})
