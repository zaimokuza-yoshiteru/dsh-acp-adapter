import { request } from 'node:http'
import type { Readable } from 'node:stream'
import { z } from 'zod'
import { ApprovalReviewError } from '../../../contract/approval-review.ts'

export const textGenerationPath = '/api/experimental/generate/text'

function field(value: unknown, ...keys: string[]): unknown {
  for (const key of keys) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined
    value = (value as Record<string, unknown>)[key]
  }
  return value
}

/** Only resolve local schema references from the bounded document returned by this worker. */
function localSchema(document: unknown, schema: unknown): unknown {
  const ref = field(schema, '$ref')
  if (ref === undefined) return schema
  const name = typeof ref === 'string' && /^#\/components\/schemas\/([^/~]+)$/.exec(ref)?.[1]
  return name ? field(document, 'components', 'schemas', name) : undefined
}

function hasClosedFields(schema: unknown, ...keys: string[]): boolean {
  const properties = field(schema, 'properties')
  return (
    field(schema, 'type') === 'object' &&
    field(schema, 'additionalProperties') === false &&
    properties !== null &&
    typeof properties === 'object' &&
    Object.keys(properties).length === keys.length &&
    keys.every((key) => Object.hasOwn(properties, key))
  )
}

/** Verify the running worker advertises a stateless, text-only operation before sending approval data. */
export function verifyTextGenerationApi(document: unknown): void {
  const route = ['paths', textGenerationPath, 'post']
  const json = ['content', 'application/json', 'schema']
  const request = localSchema(document, field(document, ...route, 'requestBody', ...json))
  const response = localSchema(document, field(document, ...route, 'responses', '200', ...json))
  const data = localSchema(document, field(response, 'properties', 'data'))
  const model = field(request, 'properties', 'model')
  const variants = field(model, 'anyOf')
  const models = Array.isArray(variants) ? variants.filter((item) => field(item, 'type') !== 'null') : [model]
  const ref = models.length === 1 && localSchema(document, models[0])
  if (
    field(document, ...route, 'operationId') !== 'experimental.generate.text' ||
    !hasClosedFields(request, 'model', 'prompt') ||
    field(request, 'properties', 'prompt', 'type') !== 'string' ||
    field(ref, 'type') !== 'object' ||
    field(localSchema(document, field(ref, 'properties', 'providerID')), 'type') !== 'string' ||
    field(localSchema(document, field(ref, 'properties', 'id')), 'type') !== 'string' ||
    !hasClosedFields(response, 'data') ||
    !hasClosedFields(data, 'text') ||
    field(data, 'properties', 'text', 'type') !== 'string'
  )
    throw new ApprovalReviewError('unverified-reviewer')
}

export const textGenerationResult = z.strictObject({ data: z.strictObject({ text: z.string() }) })

/** The only permitted destination comes from the just-spawned CLI over its private stdout. */
export function readServerEndpoint(stdout: Readable | undefined, signal: AbortSignal): Promise<string> {
  if (!stdout) return Promise.reject(new Error('Missing OpenCode server output'))
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    let text = ''
    const cleanup = () => {
      stdout.off('data', onData)
      stdout.off('end', fail)
      stdout.off('error', fail)
      signal.removeEventListener('abort', fail)
    }
    const fail = () => {
      cleanup()
      reject(new Error('Invalid OpenCode server announcement'))
    }
    const onData = (chunk: Buffer) => {
      if (text.length + chunk.length > 1024) return fail()
      text += chunk.toString('utf8')
      if (!text.includes('\n')) return
      try {
        const { url } = JSON.parse(text.trim()) as { url: unknown }
        if (typeof url !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(url) || !new URL(url).port)
          return fail()
        cleanup()
        stdout.resume()
        resolve(url)
      } catch {
        fail()
      }
    }
    stdout.on('data', onData)
    stdout.once('end', fail)
    stdout.once('error', fail)
    signal.addEventListener('abort', fail, { once: true })
  })
}

/** Direct loopback only. Do not follow redirects, use inherited proxies, log bodies or transport the prompt in argv. */
export function localReviewApi(origin: string, password: string, signal: AbortSignal) {
  const authorization = `Basic ${Buffer.from('opencode:' + password).toString('base64')}`
  return (
    path: string,
    body?: unknown,
    byteLimit = 16384,
    onRequestAttempt?: () => void,
  ): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const req = request(
        origin + path,
        {
          method: body === undefined ? 'GET' : 'POST',
          agent: false,
          signal,
          headers: { authorization, 'content-type': 'application/json', accept: 'application/json' },
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.destroy()
            reject(new Error('OpenCode review API rejected the request'))
            return
          }
          const parts: Buffer[] = []
          let size = 0
          res.on('error', reject)
          res.on('data', (chunk: Buffer) => {
            size += chunk.length
            if (size > byteLimit) res.destroy(new Error('OpenCode result limit exceeded'))
            else parts.push(chunk)
          })
          res.on('end', () => {
            try {
              const result: unknown = JSON.parse(Buffer.concat(parts).toString('utf8'))
              if (!result || typeof result !== 'object' || Array.isArray(result))
                throw Error('Invalid OpenCode API result')
              resolve(result as Record<string, unknown>)
            } catch (error) {
              reject(error)
            }
          })
        },
      )
      req.once('error', reject)
      if (onRequestAttempt) req.once('finish', onRequestAttempt)
      req.end(body === undefined ? undefined : JSON.stringify(body))
    })
}
