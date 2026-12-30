import { describe, expect, it } from 'vitest'
import {
  isSensitiveActivityField,
  redactActivityValue,
  redactSecretText,
} from '../../../../src/domain/observability/redaction.ts'

describe('shared secret redaction', () => {
  it('masks access keys and prefixed credentials in diagnostics and saved tool output', () => {
    const fields = { access_key: 'one', authKey: 'two', _token: 'three', '0_api_key': 'four' }
    const safe = 'access_key=<redacted> authKey=<redacted> _token=<redacted> 0_api_key=<redacted>'
    expect(redactSecretText('access_key=one authKey=two _token=three 0_api_key=four')).toBe(safe)
    expect(redactSecretText(safe)).toBe(safe)
    expect(redactActivityValue({ ...fields, inputTokens: 42, key: 'setting' })).toEqual({
      access_key: '[redacted]',
      authKey: '[redacted]',
      _token: '[redacted]',
      '0_api_key': '[redacted]',
      inputTokens: 42,
      key: 'setting',
    })
  })

  it('masks the same key options in argv and command text, leaving neighboring arguments visible', () => {
    for (const option of ['--access-key', '--auth_key', '--private-key', '--secret-key']) {
      const argv = ['tool', option, 'private value', '--json']
      expect(redactActivityValue(argv)).toEqual(['tool', option, '[redacted]', '--json'])
      const safe = `tool ${option} <redacted> --json`
      expect(redactSecretText(`tool ${option} "private value" --json`)).toBe(safe)
      expect(redactSecretText(`tool "${option}" "private value" --json`)).toBe(`tool "${option}" <redacted> --json`)
      expect(redactSecretText(safe)).toBe(safe)
    }
    const publicArgs = 'tool --access-key-file example.txt --private-key-path fixture.pem --keymap dvorak'
    expect(redactSecretText(publicArgs)).toBe(publicArgs)
    const counts = 'tool --max-tokens=100 --token-count=5 --tokenizer=standard'
    expect(redactSecretText(counts)).toBe(counts)
  })

  it('masks complete assignment values including quotes, escaped spaces and adjacent fragments', () => {
    for (const value of [
      "'first private'",
      '"first private"',
      'first\\ private',
      'first" private"',
      'first",private"',
      '[first private]',
      '{first private}',
      '`first private`',
      'first,private',
    ]) {
      const safe = 'access_key=<redacted> tool --json'
      expect(redactSecretText(`access_key=${value} tool --json`)).toBe(safe)
      expect(redactSecretText(safe)).toBe(safe)
    }
    expect(redactSecretText('tool "access_key=first private" --ok')).toBe('tool "access_key=<redacted>" --ok')
  })

  it('leaves JSON string boundaries intact for an inline credential', () => {
    const input = '{"message":"invalid token=PRIVATE","status":"failed"}'
    expect(redactSecretText(input)).toBe(input.replace('PRIVATE', '<redacted>'))
  })

  it('keeps nested credential values out of saved activity text without dropping independent fields', () => {
    const payload = {
      token: ['first', { nested: 'private' }],
      credentials: { profile: { label: 'private } ]' }, key: 'private' },
      nested: { password: 123456 },
      visible: { message: 'Keep me', inputTokens: 24 },
    }
    const clean = redactSecretText(JSON.stringify(payload))
    expect(clean).not.toMatch(/first|private|123456/)
    expect(JSON.parse(clean).visible).toEqual(payload.visible)
    expect(redactSecretText(clean)).toBe(clean)
    for (const value of ['[first, [second], private]', '{nested:{a:1}, key:private}', JSON.stringify(payload)]) {
      const safe = 'prefix token=<redacted> --ok'
      expect(redactSecretText('prefix token=' + value + ' --ok')).toBe(safe)
    }
    expect(redactSecretText('access_key=[first, [private], private')).toBe('access_key=<redacted>')
    expect(redactSecretText('inputTokens=2,outputTokens=1')).toBe('inputTokens=2,outputTokens=1')
  })

  it('keeps long hyphenated labels unchanged unless they name a credential value', () => {
    const label = 'a-token-'.repeat(256) + 'id'
    expect(redactSecretText(label)).toBe(label)
    expect(redactSecretText(label + '=private')).toBe(label + '=<redacted>')
  })

  it('masks unlabelled provider formats in prose and structured activity without hiding counters', () => {
    const secrets = ['glpat-' + 'a'.repeat(20), 'npm_' + 'b'.repeat(36), 'hf_' + 'c'.repeat(30)]
    const value = 'Before ' + secrets.join(' / ') + ' after'
    const safe = 'Before <redacted> / <redacted> / <redacted> after'
    expect(redactSecretText(value)).toBe(safe)
    expect(redactSecretText(safe)).toBe(safe)
    expect(redactActivityValue({ text: value, inputTokens: 13 })).toEqual({ text: safe, inputTokens: 13 })
    expect(redactSecretText('npm_config glpat-short hf_user')).toBe('npm_config glpat-short hf_user')
  })

  it('redacts credential arguments in command text and argv at any position', () => {
    const argv = ['cli', '--token', 'private value', '--json', '--api-key', 'second', '--verbose']
    const command = String.raw`cli --token 'private '\''value' --json --api-key "second value" --verbose`
    const safe = 'cli --token <redacted> --json --api-key <redacted> --verbose'
    expect(redactActivityValue({ rawInput: { action: { argv } }, content: [{ text: 'Action: ' + command }] })).toEqual({
      rawInput: {
        action: { argv: ['cli', '--token', '[redacted]', '--json', '--api-key', '[redacted]', '--verbose'] },
      },
      content: [{ text: 'Action: ' + safe }],
    })
    expect(redactSecretText(String.raw`--access-token escaped\ value --password="two words" --ok`)).toBe(
      '--access-token <redacted> --password=<redacted> --ok',
    )
    expect(redactSecretText('Action: cli --token private --ok\nStatus: Denied')).toBe(
      'Action: cli --token <redacted> --ok\nStatus: Denied',
    )
    expect(redactSecretText('cli --password --token private')).not.toContain('private')
    expect(redactSecretText(safe)).toBe(safe)
    const ordinary = 'token expired --token-count 3 --tokenizer normal --max-tokens 20 inputTokens=42'
    expect(redactSecretText(ordinary)).toBe(ordinary)
    expect(redactActivityValue(ordinary.split(' '))).toEqual(ordinary.split(' '))
  })

  it('masks signed query values without hiding the host, adjacent parameters or ordinary prose', () => {
    const signed = 'https://example.invalid/file?sig=a%2Bb%3D&part=2&X-Amz-Signature=body==#fragment'
    const safe = 'https://example.invalid/file?sig=<redacted>&part=2&X-Amz-Signature=<redacted>#fragment'
    expect(redactSecretText(signed)).toBe(safe)
    expect(redactSecretText(safe)).toBe(safe)
    expect(redactSecretText('sig=display https://example.invalid/?signal=on&signature=private&ok=1')).toBe(
      'sig=display https://example.invalid/?signal=on&signature=<redacted>&ok=1',
    )
  })

  it('removes only user information from URL authorities, including encoded credentials', () => {
    const suffix = 'example.invalid:8443/@owner/report?email=a@b.example#@anchor'
    for (const userInfo of ['user:pass', 'token-only', 'user%40org:p%3Aa%2Fs', ':pass', 'user:p@ss']) {
      const safe = `https://<redacted>@${suffix}`
      expect(redactSecretText(`https://${userInfo}@${suffix}`)).toBe(safe)
      expect(redactSecretText(safe)).toBe(safe)
    }
    const publicUrls = `https://${suffix} https://example.invalid?email=a@b.example https://example.invalid#@anchor`
    expect(redactSecretText(publicUrls)).toBe(publicUrls)
  })

  it('hides the entire private key even when a header would swallow the opening line', () => {
    for (const text of [
      'Private-Key: -----BEGIN PRIVATE KEY-----\nSYNTHETIC_BODY\n-----END PRIVATE KEY-----',
      'private_key=-----BEGIN RSA PRIVATE KEY-----\nSYNTHETIC_BODY',
    ])
      expect(redactSecretText(text)).not.toContain('SYNTHETIC_BODY')
  })

  it('redacts common AWS, Slack, Google, and PEM credential forms', () => {
    const awsId = 'AKIAIOSFODNN7EXAMPLE'
    const slack = ['xoxb', '1'.repeat(12), '2'.repeat(12), 'a'.repeat(24)].join('-')
    const googleApiKey = `AIza${'A'.repeat(35)}`
    const googleClientSecret = `GOCSPX-${'a'.repeat(28)}`
    const privateKey = '-----BEGIN PRIVATE KEY-----\nprivate-key-body\n-----END PRIVATE KEY-----'
    const input = [
      `access key ${awsId}`,
      `Slack token ${slack}`,
      `Google key ${googleApiKey}`,
      `Google client secret ${googleClientSecret}`,
      'AWS_SECRET_ACCESS_KEY=aws-secret-value',
      privateKey,
    ].join('\n')
    const redacted = redactSecretText(input)

    expect(redacted).not.toContain(awsId)
    expect(redacted).not.toContain(slack)
    expect(redacted).not.toContain(googleApiKey)
    expect(redacted).not.toContain(googleClientSecret)
    expect(redacted).not.toContain('aws-secret-value')
    expect(redacted).not.toContain('private-key-body')
    expect(redacted).toContain('<redacted-aws-key>')
    expect(redacted).toContain('<redacted-slack-token>')
    expect(redacted).toContain('<redacted-google-key>')
    expect(redacted).toContain('<redacted-google-secret>')
    expect(redacted).toContain('<redacted-private-key>')
  })

  it('redacts bare sensitive assignments, preserves exact numeric usage, and leaves ordinary text alone', () => {
    expect(redactSecretText('token=secret-value password=hunter2 apiKey=abc123')).toBe(
      'token=<redacted> password=<redacted> apiKey=<redacted>',
    )
    expect(redactSecretText('inputTokens=42 outputTokens=7 ordinary text remains')).toBe(
      'inputTokens=42 outputTokens=7 ordinary text remains',
    )
    expect(redactSecretText('AKIA-short xoxb-public AIza-short is ordinary text')).toBe(
      'AKIA-short xoxb-public AIza-short is ordinary text',
    )
  })

  it('only exempts non-negative safe-integer counters with the exact usage field names', () => {
    expect(isSensitiveActivityField('inputTokens', 42)).toBe(false)
    expect(isSensitiveActivityField('cacheReadTokens', 0)).toBe(false)
    expect(isSensitiveActivityField('inputTokens', '42')).toBe(true)
    expect(isSensitiveActivityField('input_tokens', 42)).toBe(false)
    expect(redactSecretText('input_tokens: 42')).toBe('input_tokens: 42')
    expect(redactSecretText('input_tokens: 42 PRIVATE')).not.toContain('PRIVATE')
    expect(redactSecretText('input_tokens: 42\n  PRIVATE')).not.toContain('PRIVATE')
    expect(isSensitiveActivityField('output_tokens', 'private')).toBe(true)
    expect(redactSecretText('input_tokens=PRIVATE,output_tokens=3')).not.toContain('PRIVATE')
    expect(isSensitiveActivityField('inputTokens', -1)).toBe(true)
    expect(isSensitiveActivityField('outputTokens', Number.MAX_SAFE_INTEGER + 1)).toBe(true)
    expect(isSensitiveActivityField('token', 42)).toBe(true)
    expect(isSensitiveActivityField('accessToken', 'secret-value')).toBe(true)
  })

  it('redacts JSON api_key and password and preserves credentials objects and numeric usage fields', () => {
    const jsonApi = '{"api_key": "abc123secretvalue"}'
    const redactedApi = redactSecretText(jsonApi)
    expect(redactedApi).not.toContain('abc123secretvalue')
    expect(redactedApi).toContain('api_key')

    const jsonPassword = '{"password":"hunter2"}'
    const redactedPass = redactSecretText(jsonPassword)
    expect(redactedPass).not.toContain('hunter2')

    const creds = '{"credentials": {"a":1}}'
    const redactedCreds = redactSecretText(creds)
    expect(redactedCreds).toContain('{"credentials": {')

    const usage = '{"inputTokens": 123}'
    const redactedUsage = redactSecretText(usage)
    expect(redactedUsage).toContain('"inputTokens": 123')
  })

  it('redacts Authorization: Basic credentials without leaking base64', () => {
    const header = 'Authorization: Basic dXNlcjpwYXNz'
    const redacted = redactSecretText(header)
    expect(redacted).not.toContain('dXNlcjpwYXNz')
    expect(redacted).toContain('Authorization')

    const shortHeader = 'Authorization: Basic dTpw'
    const shortRedacted = redactSecretText(shortHeader)
    expect(shortRedacted).toContain('<redacted>')
    expect(shortRedacted).not.toContain('dTpw')
    for (const token of ['OnA=', 'dTo=', 'Og==']) {
      const result = redactSecretText(`Authorization: Basic ${token}`)
      expect(result).toContain('<redacted>')
      expect(result).not.toContain(token)
    }
  })
})
