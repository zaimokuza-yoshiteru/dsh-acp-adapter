import { describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import os from 'node:os'
import path from 'node:path'
import {
  ACP_FS_MAX_LINES,
  createAcpFileSystemFactory,
  createAcpFileSystemHandlers,
} from '../../../src/runtime/client-capabilities/filesystem.ts'
import { createAcpSidecar } from '../../../src/persistence/sidecar.ts'
import { beginFileSession, localFileObservations } from '../../../src/host/tools/file-observations.ts'

function root(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-fs-'))
}

describe('ACP native filesystem handlers', () => {
  it('reads bounded UTF-8 windows and records real session correlation', async () => {
    const dir = root()
    const file = path.join(dir, 'a.txt')
    fs.writeFileSync(file, 'a\nb\nc\n')
    const audit: unknown[] = []
    const handlers = createAcpFileSystemHandlers({
      profileId: 'codex',
      audit: (event) => {
        audit.push(event)
      },
    })
    await expect(handlers.readTextFile({ sessionId: 'acp-1', path: file, limit: 2 })).resolves.toEqual({
      content: 'a\nb',
    })
    await expect(handlers.readTextFile({ sessionId: 'acp-1', path: file, limit: 0 })).resolves.toEqual({ content: '' })
    expect(audit).toHaveLength(2)
    expect((audit[0] as { acpSessionId: string }).acpSessionId).toBe('acp-1')
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('durably records absolute-path success and I/O failure without storing file contents', async () => {
    const dir = root()
    const sidecar = createAcpSidecar({ root: dir })
    const handlers = createAcpFileSystemHandlers({
      profileId: 'devin',
      audit: (event) => sidecar.append('dsh-fs-audit' as never, { kind: 'filesystem', data: event }),
    })
    const absolutePackage = path.join(process.cwd(), 'package.json')
    await expect(
      handlers.readTextFile({ sessionId: 'acp-devin', path: absolutePackage, limit: 1 }),
    ).resolves.toHaveProperty('content')
    const missing = path.join(dir, 'does-not-exist.json')
    await expect(handlers.readTextFile({ sessionId: 'acp-devin', path: missing })).rejects.toThrow(/failed/)
    const entries = await sidecar.list('dsh-fs-audit' as never)
    expect(entries.filter((entry) => entry.kind === 'filesystem')).toHaveLength(2)
    expect(
      entries.every(
        (entry) => entry.kind !== 'filesystem' || entry.data.path !== absolutePackage || !('content' in entry.data),
      ),
    ).toBe(true)
    expect(entries.filter((entry) => entry.kind === 'filesystem').map((entry) => entry.data.outcome)).toEqual([
      'ok',
      'error',
    ])
    await sidecar.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('atomically creates/overwrites regular files and refuses symlink replacement', async () => {
    const dir = root()
    const file = path.join(dir, 'a.txt')
    const link = path.join(dir, 'link.txt')
    const handlers = createAcpFileSystemHandlers({ profileId: 'codex' })
    await handlers.writeTextFile({ sessionId: 'acp-1', path: file, content: 'one' })
    const mode = fs.statSync(file).mode & 0o777
    await handlers.writeTextFile({ sessionId: 'acp-1', path: file, content: 'two' })
    await expect(
      handlers.writeTextFile({ sessionId: 'acp-1', path: file + path.sep, content: 'bad' }),
    ).rejects.toThrow()
    expect(fs.readFileSync(file, 'utf8')).toBe('two')
    expect(fs.statSync(file).mode & 0o777).toBe(mode)
    const otherDirectory = path.join(dir, 'other')
    fs.mkdirSync(otherDirectory)
    const other = path.join(otherDirectory, 'other.txt')
    fs.writeFileSync(other, 'safe')
    // Windows ordinary users can create a directory junction, not necessarily
    // a file symlink. Both must hit the same lstat link-replacement guard.
    fs.symlinkSync(
      process.platform === 'win32' ? otherDirectory : other,
      link,
      process.platform === 'win32' ? 'junction' : 'file',
    )
    await expect(handlers.writeTextFile({ sessionId: 'acp-1', path: link, content: 'bad' })).rejects.toThrow(/symlink/)
    expect(fs.readFileSync(other, 'utf8')).toBe('safe')
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it.skipIf(process.platform === 'win32')(
    'stages privately and preserves only ordinary executable permissions',
    async () => {
      const dir = root()
      const file = path.join(dir, 'script')
      const handlers = createAcpFileSystemHandlers({
        profileId: 'test',
        io: {
          writeFile: async (...args) => {
            await fs.promises.writeFile(...args)
            const staged = String(args[0])
            expect(fs.statSync(staged).mode & 0o7777).toBe(0o600)
            expect(fs.statSync(path.dirname(staged)).mode & 0o777).toBe(0o700)
          },
        },
      })
      try {
        fs.writeFileSync(file, 'original')
        fs.chmodSync(file, 0o4751)
        await handlers.writeTextFile({ sessionId: 's', path: file, content: 'replacement' })
        expect(fs.statSync(file).mode & 0o7777).toBe(0o751)
        expect(fs.readFileSync(file, 'utf8')).toBe('replacement')
      } finally {
        handlers.dispose()
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },
  )

  it.skipIf(process.platform === 'win32')('preserves a permission-only change during ACP staging', async () => {
    const dir = root()
    const file = path.join(dir, 'shared')
    const request = { sessionId: 's', path: file }
    const handlers = createAcpFileSystemHandlers({
      profileId: 'test',
      io: {
        writeFile: async (...args) => {
          await fs.promises.writeFile(...args)
          fs.chmodSync(file, 0o600)
        },
      },
    })
    try {
      fs.writeFileSync(file, 'original')
      fs.chmodSync(file, 0o644)
      await handlers.readTextFile(request)
      await expect(handlers.writeTextFile({ ...request, content: 'stale' })).rejects.toThrow(/concurrent file change/)
      expect(fs.statSync(file).mode & 0o777).toBe(0o600)
      expect(fs.readFileSync(file, 'utf8')).toBe('original')
      expect(fs.readdirSync(dir)).toEqual(['shared'])
    } finally {
      handlers.dispose()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses to replace a read-only file even in a writable directory', async () => {
    const dir = root()
    const file = path.join(dir, 'protected')
    const handlers = createAcpFileSystemHandlers({ profileId: 'test' })
    try {
      fs.writeFileSync(file, 'original')
      fs.chmodSync(file, 0o444)
      await expect(handlers.writeTextFile({ sessionId: 's', path: file, content: 'new' })).rejects.toThrow(/read-only/)
      expect(fs.readFileSync(file, 'utf8')).toBe('original')
      expect(fs.statSync(file).mode & 0o222).toBe(0)
      expect(fs.readdirSync(dir)).toEqual(['protected'])
    } finally {
      handlers.dispose()
      fs.chmodSync(file, 0o600)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects invalid paths/UTF-8 and aborts before dispatch', async () => {
    const dir = root()
    const invalid = path.join(dir, 'bad')
    fs.writeFileSync(invalid, Buffer.from([0xff]))
    const audit: unknown[] = []
    const handlers = createAcpFileSystemHandlers({
      profileId: 'codex',
      audit: (event) => {
        audit.push(event)
      },
    })
    await expect(handlers.readTextFile({ sessionId: 'acp-1', path: invalid })).rejects.toThrow(/UTF-8/)
    await expect(handlers.readTextFile({ sessionId: 'acp-1', path: 'relative' })).rejects.toThrow(/absolute/)
    expect(audit.length).toBe(2)
    expect((audit[0] as { outcome: string }).outcome).toBe('error')
    expect((audit[1] as { outcome: string }).outcome).toBe('error')
    const controller = new AbortController()
    controller.abort()
    const aborted = createAcpFileSystemHandlers({ profileId: 'codex', signal: controller.signal })
    await expect(
      aborted.writeTextFile({ sessionId: 'acp-1', path: path.join(dir, 'x'), content: 'x' }),
    ).rejects.toThrow(/aborted/)
    const disposed = createAcpFileSystemHandlers({ profileId: 'codex' })
    disposed.dispose()
    await expect(disposed.readTextFile({ sessionId: 'acp-1', path: invalid })).rejects.toThrow(/aborted/)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('audits invalid read windows instead of silently refusing them', async () => {
    const dir = root()
    const file = path.join(dir, 'a.txt')
    fs.writeFileSync(file, 'a\n')
    const audit: Array<{ outcome: string; reason?: string; line?: number; limit?: number }> = []
    const handlers = createAcpFileSystemHandlers({
      profileId: 'codex',
      audit: (event) => {
        audit.push(event)
      },
    })
    await expect(handlers.readTextFile({ sessionId: 'acp-1', path: file, limit: -1 })).rejects.toThrow(/limit/)
    expect(audit.at(-1)?.outcome).toBe('error')
    expect(audit.at(-1)?.reason).toBe('invalid-limit')
    expect(audit.at(-1)?.limit).toBe(-1)
    await expect(
      handlers.readTextFile({ sessionId: 'acp-1', path: file, line: 1, limit: ACP_FS_MAX_LINES + 1 }),
    ).resolves.toEqual({ content: 'a\n' })
    expect(audit.at(-1)).toMatchObject({ outcome: 'ok', line: 1, limit: ACP_FS_MAX_LINES + 1 })
    await expect(
      handlers.readTextFile({ sessionId: 'acp-1', path: file, limit: Number.MAX_SAFE_INTEGER + 1 }),
    ).rejects.toThrow(/safe/)
    expect(audit.at(-1)?.reason).toBe('invalid-limit')
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it.each(['path must be absolute', 'file exceeds 1 bytes', 'line limits exceeded'])(
    'does not classify an I/O failure from its message: %s',
    async (message) => {
      const dir = root()
      const file = path.join(dir, 'a.txt')
      const audit: Array<{ reason?: string }> = []
      const handlers = createAcpFileSystemHandlers({
        profileId: 'codex',
        audit: (event) => {
          audit.push(event)
        },
        io: {
          beforeRead: async () => {
            throw new Error(message)
          },
        },
      })
      try {
        await expect(handlers.readTextFile({ sessionId: 'acp-1', path: file })).rejects.toThrow(message)
        expect(audit).toMatchObject([{ reason: 'io-error' }])
      } finally {
        handlers.dispose()
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },
  )

  it('keeps an I/O failure distinct from a confirmed concurrent write conflict', async () => {
    const dir = root()
    const file = path.join(dir, 'a.txt')
    fs.writeFileSync(file, 'old')
    const audit: Array<{ outcome: string }> = []
    const handlers = createAcpFileSystemHandlers({
      profileId: 'codex',
      audit: (event) => {
        audit.push(event)
      },
      io: {
        writeFile: async () => {
          throw new Error('concurrent file change')
        },
      },
    })
    try {
      await expect(handlers.writeTextFile({ sessionId: 'acp-1', path: file, content: 'new' })).rejects.toThrow(
        'concurrent file change',
      )
      expect(audit).toMatchObject([{ outcome: 'error' }])
      expect(fs.readFileSync(file, 'utf8')).toBe('old')
      expect(fs.readdirSync(dir)).toEqual(['a.txt'])
    } finally {
      handlers.dispose()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('uses a deterministic request deadline and preserves successful write semantics if audit storage fails', async () => {
    const dir = root()
    const file = path.join(dir, 'a.txt')
    fs.writeFileSync(file, 'old')
    const auditErrors: unknown[] = []
    const timeoutAudits: Array<{ outcome: string }> = []
    let blocked = true
    let release = () => {}
    let entered = () => {}
    const reading = new Promise<void>((resolve) => {
      entered = resolve
    })
    const deadline = new AbortController()
    // Exercise the request deadline deterministically; real disk I/O is not a 10 ms benchmark.
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValueOnce(deadline.signal)
      .mockReturnValueOnce(new AbortController().signal)
    const handlers = createAcpFileSystemHandlers({
      profileId: 'codex',
      timeoutMs: 10,
      audit: (event) => {
        timeoutAudits.push(event)
      },
      io: {
        beforeRead: async () =>
          blocked
            ? await new Promise<void>((resolve) => {
                release = resolve
                entered()
              })
            : undefined,
      },
    })
    try {
      const failed = expect(handlers.readTextFile({ sessionId: 'acp-1', path: file })).rejects.toThrow(/failed|aborted/)
      await reading
      expect(timeout).toHaveBeenCalledWith(10)
      deadline.abort(new DOMException('Deadline expired', 'TimeoutError'))
      await failed
      expect(timeoutAudits.at(-1)?.outcome).toBe('timeout')
      blocked = false
      release()
      await expect(handlers.readTextFile({ sessionId: 'acp-1', path: file })).resolves.toEqual({ content: 'old' })
      const writeHandlers = createAcpFileSystemHandlers({
        profileId: 'codex',
        audit: async () => {
          throw new Error('audit store unavailable')
        },
        onAuditError: (error) => {
          auditErrors.push(error)
        },
      })
      await expect(writeHandlers.writeTextFile({ sessionId: 'acp-1', path: file, content: 'new' })).resolves.toEqual({})
      expect(fs.readFileSync(file, 'utf8')).toBe('new')
      expect(auditErrors).toHaveLength(1)
    } finally {
      release()
      timeout.mockRestore()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('bounds a hanging rename and removes its temporary file', async () => {
    const dir = root()
    const file = path.join(dir, 'a.txt')
    fs.writeFileSync(file, 'old')
    const audit: Array<{ outcome: string }> = []
    const handlers = createAcpFileSystemHandlers({
      // 给进入注入 rename 前的真实 lstat/read/write/chmod 留足时间；5ms 在全量
      // 并行套件受调度抖动影响，可能在 rename 之前超时而把本用例误判成 error。
      profileId: 'codex',
      timeoutMs: 1_000,
      audit: (event) => {
        audit.push(event)
      },
      io: { rename: async () => await new Promise<never>(() => {}) },
    })
    await expect(handlers.writeTextFile({ sessionId: 'acp-1', path: file, content: 'new' })).rejects.toThrow(/failed/)
    expect(audit.at(-1)?.outcome).toBe('timeout')
    expect(fs.readFileSync(file, 'utf8')).toBe('old')
    await vi.waitFor(() => expect(fs.readdirSync(dir).filter((entry) => entry.includes('.dsh-acp-'))).toEqual([]))
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('closes a file handle that opens after the aborted read has returned', async () => {
    const dir = root()
    const file = path.join(dir, 'late-open.txt')
    fs.writeFileSync(file, 'late open')
    const controller = new AbortController()
    const openStarted = Promise.withResolvers<void>()
    const releaseOpen = Promise.withResolvers<void>()
    const closed = Promise.withResolvers<void>()
    let lateHandle: Awaited<ReturnType<typeof fs.promises.open>> | undefined
    const handlers = createAcpFileSystemHandlers({
      profileId: 'test',
      signal: controller.signal,
      io: {
        open: async (target, flags) => {
          const handle = await fs.promises.open(target, flags)
          lateHandle = handle
          const close = handle.close.bind(handle)
          vi.spyOn(handle, 'close').mockImplementation(async () => {
            const result = await close()
            closed.resolve()
            return result
          })
          openStarted.resolve()
          await releaseOpen.promise
          return handle
        },
      },
    })
    try {
      const read = handlers.readTextFile({ sessionId: 's', path: file })
      await openStarted.promise
      controller.abort(new DOMException('Stopped', 'AbortError'))
      await expect(read).rejects.toThrow(/aborted/)
      releaseOpen.resolve()
      await closed.promise
      await expect(lateHandle!.stat()).rejects.toMatchObject({ code: 'EBADF' })
    } finally {
      releaseOpen.resolve()
      await lateHandle?.close().catch(() => undefined)
      handlers.dispose()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does not remove unrelated entries in the staging directory after publishing', async () => {
    const dir = root()
    let marker = ''
    const handlers = createAcpFileSystemHandlers({
      profileId: 'test',
      io: {
        writeFile: async (...args) => {
          await fs.promises.writeFile(...args)
          marker = path.join(path.dirname(String(args[0])), 'other')
          fs.writeFileSync(marker, 'keep')
        },
      },
    })
    try {
      await handlers.writeTextFile({ sessionId: 's', path: path.join(dir, 'file'), content: 'new' })
      expect(fs.readFileSync(marker, 'utf8')).toBe('keep')
      expect(fs.readdirSync(path.dirname(marker))).toEqual(['other'])
    } finally {
      handlers.dispose()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does not publish, chmod or clean through a replaced staging directory', async () => {
    const dir = root()
    const other = path.join(dir, 'other')
    let marker = ''
    const handlers = createAcpFileSystemHandlers({
      profileId: 'test',
      io: {
        writeFile: async (...args) => {
          await fs.promises.writeFile(...args)
          const temp = String(args[0])
          const stage = path.dirname(temp)
          fs.renameSync(stage, path.join(dir, 'moved'))
          marker = path.join(other, path.basename(temp))
          fs.writeFileSync(marker, 'keep')
          fs.symlinkSync(other, stage, process.platform === 'win32' ? 'junction' : 'dir')
        },
      },
    })
    try {
      fs.mkdirSync(other)
      const file = path.join(dir, 'file')
      await expect(handlers.writeTextFile({ sessionId: 's', path: file, content: 'new' })).rejects.toThrow(/concurrent/)
      expect(fs.existsSync(file)).toBe(false)
      expect(fs.readFileSync(marker, 'utf8')).toBe('keep')
    } finally {
      handlers.dispose()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('returns a committed write even if cancellation interrupts staging cleanup', async () => {
    const dir = root()
    const file = path.join(dir, 'file')
    const handlers = createAcpFileSystemHandlers({ profileId: 'test' })
    const release = Promise.withResolvers<void>()
    const remove = fs.promises.rmdir
    const spy = vi.spyOn(fs.promises, 'rmdir').mockImplementationOnce(async (directory) => {
      await remove(directory)
      handlers.dispose()
      await release.promise
    })
    try {
      await expect(handlers.writeTextFile({ sessionId: 's', path: file, content: 'new' })).resolves.toEqual({})
      expect(spy).toHaveBeenCalledOnce()
      expect(fs.readFileSync(file, 'utf8')).toBe('new')
    } finally {
      release.resolve()
      spy.mockRestore()
      handlers.dispose()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('removes a private staging directory whose creation outlives cancellation', async () => {
    const dir = root()
    const handlers = createAcpFileSystemHandlers({ profileId: 'test' })
    const create = fs.promises.mkdtemp
    const spy = vi.spyOn(fs.promises, 'mkdtemp').mockImplementationOnce(async (prefix) => {
      const stage = await create(prefix)
      handlers.dispose()
      return stage
    })
    try {
      const write = handlers.writeTextFile({ sessionId: 's', path: path.join(dir, 'file'), content: 'new' })
      await expect(write).rejects.toThrow(/aborted/)
      await vi.waitFor(() => expect(fs.readdirSync(dir)).toEqual([]))
    } finally {
      spy.mockRestore()
      handlers.dispose()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each([false, true])(
    'cleans a late temporary write after cancellation (partial reject=%s)',
    async (rejectAfterWrite) => {
      const dir = root()
      const file = path.join(dir, 'late-write.txt')
      fs.writeFileSync(file, 'original')
      const controller = new AbortController()
      const writeStarted = Promise.withResolvers<void>()
      const releaseWrite = Promise.withResolvers<void>()
      const writeFinished = Promise.withResolvers<void>()
      let writerStarted = false
      let staged = false
      const handlers = createAcpFileSystemHandlers({
        profileId: 'test',
        signal: controller.signal,
        io: {
          writeFile: async (target, data, options) => {
            writerStarted = true
            writeStarted.resolve()
            await releaseWrite.promise
            try {
              await fs.promises.writeFile(target, data, options)
              staged = true
              if (rejectAfterWrite) throw new Error('partial write failed')
            } finally {
              writeFinished.resolve()
            }
          },
        },
      })
      try {
        const write = handlers.writeTextFile({ sessionId: 's', path: file, content: 'replacement' })
        await writeStarted.promise
        controller.abort(new DOMException('Stopped', 'AbortError'))
        await expect(write).rejects.toThrow(/aborted/)
        releaseWrite.resolve()
        await writeFinished.promise
        expect(staged).toBe(true)
        await vi.waitFor(() => expect(fs.readdirSync(dir).filter((name) => name.includes('.dsh-acp-'))).toEqual([]))
        expect(fs.readFileSync(file, 'utf8')).toBe('original')
      } finally {
        releaseWrite.resolve()
        if (writerStarted) await writeFinished.promise
        await vi.waitFor(() => expect(fs.readdirSync(dir).filter((name) => name.includes('.dsh-acp-'))).toEqual([]))
        handlers.dispose()
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },
  )
})

it('streams oversized old files while retaining exact hashes and atomic replacement', async () => {
  const dir = root(),
    file = path.join(dir, 'large.txt')
  const old = Buffer.alloc(256 * 1024, 'x')
  fs.writeFileSync(file, old)
  const audit: Array<{ beforeHash: string | null; afterHash: string | null }> = []
  const fullRead = vi.spyOn(fs.promises, 'readFile')
  const handlers = createAcpFileSystemHandlers({
    profileId: 'test',
    maxBytes: 16,
    audit: (event) => {
      audit.push(event)
    },
  })
  try {
    await handlers.writeTextFile({ sessionId: 's', path: file, content: 'small' })
    expect(fullRead).not.toHaveBeenCalled()
    expect(fs.readFileSync(file, 'utf8')).toBe('small')
    const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
    expect(audit.at(-1)).toMatchObject({ beforeHash: digest(old), afterHash: digest('small') })
  } finally {
    fullRead.mockRestore()
    handlers.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it('retains concurrent-edit detection during streamed old-file hashing', async () => {
  const dir = root(),
    file = path.join(dir, 'file.txt')
  fs.writeFileSync(file, 'original')
  const handlers = createAcpFileSystemHandlers({
    profileId: 'test',
    io: {
      writeFile: async (...args) => {
        await fs.promises.writeFile(...args)
        fs.writeFileSync(file, 'other edit')
      },
    },
  })
  try {
    await expect(handlers.writeTextFile({ sessionId: 's', path: file, content: 'replacement' })).rejects.toThrow(
      'concurrent file change',
    )
    expect(fs.readFileSync(file, 'utf8')).toBe('other edit')
    expect(fs.readdirSync(dir)).toEqual(['file.txt'])
  } finally {
    handlers.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it('preserves an atomic editor save during the last hash of the old file', async () => {
  const dir = root()
  const file = path.join(dir, 'file.txt')
  const saved = path.join(dir, 'editor.tmp')
  const h = createAcpFileSystemHandlers({ profileId: 'fixture' })
  const open = fs.createReadStream
  let count = 0
  const spy = vi.spyOn(fs, 'createReadStream').mockImplementation((...args) => {
    const stream = open(...args)
    if (++count !== 2) return stream
    // Windows may deny replacing an open file. Deliver the original bytes,
    // then save after close but before the hash consumer receives EOF.
    return Readable.from(
      (async function* () {
        const closed = new Promise<void>((resolve) => stream.once('close', resolve))
        yield* stream
        await closed
        await fs.promises.rename(saved, file)
      })(),
    ) as fs.ReadStream
  })
  try {
    fs.writeFileSync(file, 'base')
    fs.writeFileSync(saved, 'USER')
    await expect(h.writeTextFile({ sessionId: 's', path: file, content: 'stale' })).rejects.toThrow(/concurrent/i)
    expect(fs.readFileSync(file, 'utf8')).toBe('USER')
    expect(fs.readdirSync(dir)).toEqual(['file.txt'])
  } finally {
    spy.mockRestore()
    h.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it('preserves a file created by another writer while preparing a new file', async () => {
  const dir = root(),
    file = path.join(dir, 'file.txt')
  const audit: Array<{ outcome: string }> = []
  const handlers = createAcpFileSystemHandlers({
    profileId: 'test',
    audit: (event) => {
      audit.push(event)
    },
    io: {
      writeFile: async (...args) => {
        await fs.promises.writeFile(...args)
        fs.writeFileSync(file, 'other writer', { flag: 'wx' })
      },
    },
  })
  try {
    await expect(handlers.writeTextFile({ sessionId: 's', path: file, content: 'replacement' })).rejects.toThrow(
      'concurrent file change',
    )
    expect(fs.readFileSync(file, 'utf8')).toBe('other writer')
    expect(fs.readdirSync(dir)).toEqual(['file.txt'])
    expect(audit).toMatchObject([{ outcome: 'concurrent-change' }])
  } finally {
    handlers.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it('allows only one of two simultaneous new-file writes to commit', async () => {
  const dir = root(),
    file = path.join(dir, 'file.txt')
  let waiting = 0
  let release = () => {}
  const ready = new Promise<void>((resolve) => {
    release = resolve
  })
  const handlers = createAcpFileSystemHandlers({
    profileId: 'test',
    io: {
      writeFile: async (...args) => {
        await fs.promises.writeFile(...args)
        if (++waiting === 2) release()
        await ready
      },
    },
  })
  try {
    const contents = ['first writer', 'second writer']
    const results = await Promise.allSettled(
      contents.map((content) => handlers.writeTextFile({ sessionId: 's', path: file, content })),
    )
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({
      reason: new Error(
        `ACP fs/write_text_file failed for ${file}: concurrent file change. Read the current file again and merge your changes before retrying.`,
      ),
    })
    expect(fs.readFileSync(file, 'utf8')).toBe(contents[results.findIndex((result) => result.status === 'fulfilled')])
    expect(fs.readdirSync(dir)).toEqual(['file.txt'])
  } finally {
    handlers.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it('allows reading a window from a huge file but rejects whole-file reads that exceed line limits', async () => {
  const dir = root()
  const file = path.join(dir, 'big.txt')
  const lines = new Array(ACP_FS_MAX_LINES + 10).fill(null).map((_, i) => `line-${i + 1}`)
  fs.writeFileSync(file, lines.join('\n'))
  const handlers = createAcpFileSystemHandlers({ profileId: 'codex' })
  try {
    // windowed read should succeed
    const res = await handlers.readTextFile({ sessionId: 'acp-1', path: file, line: 1, limit: 10 })
    expect(res.content.split('\n')).toHaveLength(10)
    // full read should fail with line limits exceeded
    await expect(handlers.readTextFile({ sessionId: 'acp-1', path: file })).rejects.toThrow(/line limits exceeded/)
    // A sentinel limit asks for the same oversized window; it must fail too, not return a shortened file.
    await expect(
      handlers.readTextFile({ sessionId: 'acp-1', path: file, line: 1, limit: Number.MAX_SAFE_INTEGER }),
    ).rejects.toThrow(/line limits exceeded/)
    // The same sentinel is fine once the remaining window fits.
    const tail = await handlers.readTextFile({
      sessionId: 'acp-1',
      path: file,
      line: 11,
      limit: Number.MAX_SAFE_INTEGER,
    })
    expect(tail.content.split('\n')).toHaveLength(ACP_FS_MAX_LINES)
  } finally {
    handlers.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it('admits paged ACP rereads beyond the line cap without counting internal, stale or other session pages', async () => {
  const dir = root()
  const request = { sessionId: 's', path: path.join(dir, 'ledger.txt') }
  const owner = {}
  beginFileSession(owner, true)
  const h = createAcpFileSystemHandlers({ profileId: 'test', observations: localFileObservations(owner) })
  const head = { ...request, limit: ACP_FS_MAX_LINES }
  const tail = { ...request, line: ACP_FS_MAX_LINES + 1 }
  const stale = () => h.writeTextFile({ ...request, content: 'stale' })
  const latest = 'row\n'.repeat(ACP_FS_MAX_LINES) + 'USER\n'
  try {
    fs.writeFileSync(request.path, latest.replace('USER', 'old!'))
    await h.readTextFile(head)
    fs.writeFileSync(request.path, latest)
    await h.readTextFile(tail)
    await expect(stale()).rejects.toThrow()
    await h.readTextFile(head)
    await h.readTextFile(tail, 'internal')
    await expect(stale()).rejects.toThrow()
    await h.readTextFile({ ...tail, sessionId: 'other' })
    await expect(stale()).rejects.toThrow()
    expect(fs.readFileSync(request.path, 'utf8')).toBe(latest)
    await h.readTextFile(head)
    expect((await h.readTextFile(tail)).content).toBe('USER\n')
    await h.writeTextFile({ ...request, content: latest + 'merged' })
    expect(fs.readFileSync(request.path, 'utf8')).toBe(latest + 'merged')
  } finally {
    h.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it.each([1, 2])('aborts and closes old-file hash stream %i without replacing the target', async (pass) => {
  const dir = root(),
    file = path.join(dir, 'file.txt')
  fs.writeFileSync(file, 'original')
  const controller = new AbortController()
  const audits: Array<{ outcome: string }> = []
  const original = fs.createReadStream
  let count = 0
  let stalled: Readable | undefined
  const spy = vi.spyOn(fs, 'createReadStream').mockImplementation((...args) => {
    if (++count !== pass) return original(...args)
    stalled = new Readable({
      read() {
        controller.abort()
      },
      signal: controller.signal,
    })
    return stalled as fs.ReadStream
  })
  const handlers = createAcpFileSystemHandlers({
    profileId: 'test',
    signal: controller.signal,
    audit: (event) => {
      audits.push(event)
    },
  })
  try {
    await expect(handlers.writeTextFile({ sessionId: 's', path: file, content: 'replacement' })).rejects.toThrow(
      /abort/i,
    )
    expect(stalled?.destroyed).toBe(true)
    expect(fs.readFileSync(file, 'utf8')).toBe('original')
    await vi.waitFor(() => expect(fs.readdirSync(dir)).toEqual(['file.txt']))
    expect(audits.at(-1)?.outcome).toBe('aborted')
  } finally {
    spy.mockRestore()
    handlers.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it('refuses an edit saved between read and write until the same session re-reads the file', async () => {
  const dir = root()
  const file = path.join(dir, '订单 甲.ts')
  const audit: unknown[] = []
  const handlers = createAcpFileSystemHandlers({
    profileId: 'generic',
    audit: (event) => {
      audit.push(event)
    },
  })
  const request = { sessionId: 'one', path: file }
  try {
    fs.writeFileSync(file, 'old\nline2')
    const { content } = await handlers.readTextFile(request)
    fs.writeFileSync(file, '// USER-42\n' + content)
    await handlers.readTextFile({ ...request, sessionId: 'two' })
    await handlers.readTextFile({ ...request, line: 1, limit: 1 })
    const write = () => handlers.writeTextFile({ ...request, content: 'replacement' })
    await expect(write()).rejects.toThrow(/concurrent file change.*read/i)
    expect(audit.at(-1)).toMatchObject({ outcome: 'concurrent-change', reason: 'concurrent-change', afterHash: null })
    expect(JSON.stringify(audit)).not.toContain('USER-42')
    await expect(write()).rejects.toThrow(/concurrent file change/)
    expect(fs.readFileSync(file, 'utf8')).toBe('// USER-42\nold\nline2')
    const current = await handlers.readTextFile(request)
    await handlers.writeTextFile({ ...request, content: current.content.replace('old', 'fixed') })
    await handlers.writeTextFile({ ...request, content: '// USER-42\nfixed again' })
    expect(fs.readFileSync(file, 'utf8')).toBe('// USER-42\nfixed again')
    expect(fs.readdirSync(dir)).toEqual([path.basename(file)])
  } finally {
    handlers.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it('preserves a deletion and edits outside the read window, including through directory aliases', async () => {
  const dir = root(),
    real = path.join(dir, 'sub'),
    alias = path.join(dir, 'alias')
  fs.mkdirSync(real)
  fs.symlinkSync(real, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const file = path.join(real, 'summary.mjs')
  const h = createAcpFileSystemHandlers({ profileId: 'claude' })
  const request = { sessionId: 's', path: file, content: 'stale' }
  try {
    fs.writeFileSync(file, 'first\nlast')
    await h.readTextFile({ ...request, path: path.join(alias, 'summary.mjs'), limit: 1 })
    fs.writeFileSync(file, 'first\nUSER')
    await expect(h.writeTextFile(request)).rejects.toThrow(/concurrent file change/)
    await h.readTextFile(request)
    fs.unlinkSync(file)
    await expect(h.writeTextFile(request)).rejects.toThrow(/concurrent file change/)
    expect(fs.existsSync(file)).toBe(false)
    expect(fs.readdirSync(real)).toEqual([])
  } finally {
    h.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it('creates files under the native parent of a directory alias and protects a competing creation', async () => {
  const dir = root()
  const target = path.join(dir, 'packages', 'ui')
  const alias = path.join(dir, 'current')
  const parent = process.platform === 'win32' ? dir : path.dirname(target)
  const other = parent === dir ? path.dirname(target) : dir
  // Keep the spelling a client sends. path.join would remove the parent component.
  const request = { sessionId: 's', path: [alias, '..', 'new.ts'].join(path.sep) }
  const h = createAcpFileSystemHandlers({ profileId: 'fixture' })
  try {
    fs.mkdirSync(target, { recursive: true })
    fs.symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(h.readTextFile(request)).rejects.toThrow(/ENOENT/)
    await h.writeTextFile({ ...request, content: 'created' })
    expect(fs.readFileSync(path.join(parent, 'new.ts'), 'utf8')).toBe('created')
    expect(fs.existsSync(path.join(other, 'new.ts'))).toBe(false)

    const second = { ...request, path: request.path + '.bak' }
    await expect(h.readTextFile(second)).rejects.toThrow(/ENOENT/)
    fs.writeFileSync(path.join(parent, 'new.ts.bak'), 'USER')
    await expect(h.writeTextFile({ ...second, content: 'stale' })).rejects.toThrow(/concurrent file change/)
    expect(fs.readFileSync(path.join(parent, 'new.ts.bak'), 'utf8')).toBe('USER')
    expect(fs.existsSync(path.join(other, 'new.ts.bak'))).toBe(false)
  } finally {
    h.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it.skipIf(process.platform === 'win32')(
  'rejects a missing directory before .. without recording a false absence',
  async () => {
    const dir = root()
    const file = path.join(dir, 'index.ts')
    const invalid = { sessionId: 's', path: dir + '/removed/../index.ts' }
    const h = createAcpFileSystemHandlers({ profileId: 'fixture' })
    try {
      fs.writeFileSync(file, 'USER')
      await h.readTextFile({ sessionId: 's', path: file })
      const directory = { sessionId: 's', path: file + '/.' }
      await expect(h.readTextFile(directory)).rejects.toThrow(/not a regular file/)
      await expect(h.writeTextFile({ ...directory, content: 'stale' })).rejects.toThrow(/not a regular file/)
      await expect(h.readTextFile(invalid)).rejects.toThrow(/ENOENT/)
      await expect(h.writeTextFile({ ...invalid, content: 'stale' })).rejects.toThrow(/ENOENT/)
      expect(fs.readFileSync(file, 'utf8')).toBe('USER')
      await h.writeTextFile({ sessionId: 's', path: file, content: 'USER merged' })
      expect(fs.readFileSync(file, 'utf8')).toBe('USER merged')
    } finally {
      h.dispose()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  },
)

it('protects a file created along with its missing parent directories, even through an alias and reconnect', async () => {
  const dir = root()
  const alias = path.join(dir, 'alias')
  const real = path.join(dir, 'real')
  const relative = path.join('new', 'sub', '订单.txt')
  const request = { sessionId: 's', path: path.join(real, relative) }
  const factory = createAcpFileSystemFactory({ profileId: 'fixture', observations: localFileObservations({}) })
  const first = factory()
  const next = factory()
  try {
    fs.mkdirSync(real)
    fs.symlinkSync(real, alias, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(first.readTextFile({ ...request, path: path.join(alias, relative) })).rejects.toThrow(/ENOENT/)
    first.dispose()
    fs.mkdirSync(path.dirname(request.path), { recursive: true })
    fs.writeFileSync(request.path, 'first\nUSER')
    await expect(next.writeTextFile({ ...request, content: 'old' })).rejects.toThrow(/concurrent file change/)
    await next.readTextFile({ ...request, limit: 1 })
    await expect(next.writeTextFile({ ...request, content: 'old' })).rejects.toThrow(/concurrent file change/)
    expect(fs.readFileSync(request.path, 'utf8')).toBe('first\nUSER')
    const { content } = await next.readTextFile(request)
    await next.writeTextFile({ ...request, content: content + ' merged' })
    expect(fs.readFileSync(request.path, 'utf8')).toBe('first\nUSER merged')
  } finally {
    first.dispose()
    next.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it.each([false, true])('requires a full reread after a directory alias changes target (shared=%s)', async (shared) => {
  const dir = root()
  const alias = path.join(dir, 'workspace')
  const old = path.join(dir, 'old')
  const current = path.join(dir, 'current')
  const link = (target: string) => fs.symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const request = { sessionId: 's', path: path.join(alias, 'file.txt') }
  const h = createAcpFileSystemHandlers({
    profileId: 'fixture',
    ...(shared && { observations: localFileObservations({}) }),
  })
  try {
    fs.mkdirSync(old)
    fs.mkdirSync(current)
    link(old)
    fs.writeFileSync(request.path, 'first\nold')
    await h.readTextFile(request)
    fs.unlinkSync(alias)
    link(current)
    fs.writeFileSync(request.path, 'first\nUSER')
    await expect(h.writeTextFile({ ...request, content: 'stale' })).rejects.toThrow(/read/i)
    await h.readTextFile({ ...request, limit: 1 })
    await expect(h.writeTextFile({ ...request, content: 'stale' })).rejects.toThrow(/read/i)
    expect(fs.readFileSync(request.path, 'utf8')).toBe('first\nUSER')
    const { content } = await h.readTextFile(request)
    await h.writeTextFile({ ...request, content: content + ' merged' })
    expect(fs.readFileSync(request.path, 'utf8')).toBe('first\nUSER merged')
    expect(fs.readFileSync(path.join(old, 'file.txt'), 'utf8')).toBe('first\nold')
  } finally {
    h.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it.each([false, true])('cleans staging if a directory alias moves before publication (replace=%s)', async (replace) => {
  const dir = root()
  const alias = path.join(dir, 'workspace')
  const old = path.join(dir, 'old')
  const current = path.join(dir, 'current')
  const link = (target: string) => fs.symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const request = { sessionId: 's', path: path.join(alias, 'file.txt'), content: 'candidate' }
  const h = createAcpFileSystemHandlers({
    profileId: 'fixture',
    io: {
      writeFile: async (...args) => {
        await fs.promises.writeFile(...args)
        fs.unlinkSync(alias)
        link(current)
      },
    },
  })
  try {
    fs.mkdirSync(old)
    fs.mkdirSync(current)
    link(old)
    if (replace) fs.writeFileSync(request.path, 'old')
    fs.writeFileSync(path.join(current, 'file.txt'), 'USER')
    await expect(h.writeTextFile(request)).rejects.toThrow(/concurrent file change/)
    expect(fs.readFileSync(request.path, 'utf8')).toBe('USER')
    expect(fs.readdirSync(old)).toEqual(replace ? ['file.txt'] : [])
    if (replace) expect(fs.readFileSync(path.join(old, 'file.txt'), 'utf8')).toBe('old')
  } finally {
    h.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it.each([false, true])('keeps edit-internal reads separate across reconnects (shared=%s)', async (shared) => {
  const dir = root()
  const request = { sessionId: 's', path: path.join(dir, 'invoice.mjs') }
  const factory = createAcpFileSystemFactory({
    profileId: 'generic',
    ...(shared && { observations: localFileObservations({}) }),
  })
  const first = factory()
  const next = factory()
  const replace = () => next.writeTextFile({ ...request, content: 'stale' })
  try {
    fs.writeFileSync(request.path, 'header\nUSER')
    expect((await first.readTextFile(request, 'internal')).content).toBe('header\nUSER')
    first.dispose()
    await expect(replace()).rejects.toThrow(/read the entire file/i)
    await next.readTextFile({ ...request, limit: 1 })
    await expect(replace()).rejects.toThrow(/read the entire file/i)
    const current = await next.readTextFile(request)
    await next.writeTextFile({ ...request, content: current.content + ' merged' })
    fs.writeFileSync(request.path, 'another agent')
    await next.readTextFile(request, 'internal')
    await expect(replace()).rejects.toThrow(/concurrent file change/i)
    fs.unlinkSync(request.path)
    await expect(next.readTextFile(request, 'internal')).rejects.toThrow(/ENOENT/)
    await expect(replace()).rejects.toThrow(/concurrent file change/i)
    expect(fs.existsSync(request.path)).toBe(false)
    // A genuinely new file can still be created. A later creation by
    // another writer would invalidate this absence before publication.
    const fresh = { ...request, path: path.join(dir, 'new.txt') }
    await expect(next.readTextFile(fresh, 'internal')).rejects.toThrow(/ENOENT/)
    await next.writeTextFile({ ...fresh, content: 'new' })
    expect(fs.readFileSync(fresh.path, 'utf8')).toBe('new')
  } finally {
    first.dispose()
    next.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it('distinguishes an empty file from empty previews and protects a newly created file after ENOENT', async () => {
  const dir = root()
  const request = { sessionId: 'session', path: path.join(dir, 'empty.txt') }
  const h = createAcpFileSystemHandlers({ profileId: 'fixture' })
  const write = () => h.writeTextFile({ ...request, content: 'new' })
  try {
    await expect(h.readTextFile(request)).rejects.toThrow(/ENOENT/)
    fs.writeFileSync(request.path, 'USER')
    await expect(write()).rejects.toThrow(/concurrent file change/)
    expect((await h.readTextFile(request)).content).toBe('USER')
    fs.writeFileSync(request.path, '')
    for (const slice of [{ limit: 0 }, { line: 999 }]) {
      expect((await h.readTextFile({ ...request, ...slice })).content).toBe('')
      await expect(write()).rejects.toThrow(/concurrent file change/)
    }
    expect((await h.readTextFile(request)).content).toBe('')
    await write()
    expect(fs.readFileSync(request.path, 'utf8')).toBe('new')
  } finally {
    h.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it('does not reset the baseline on reconnect, failed reads, or a ten-line preview hiding an edit on line eleven', async () => {
  const dir = root()
  const request = { sessionId: 'resumed', path: path.join(dir, 'lines.txt') }
  const factory = createAcpFileSystemFactory({ profileId: 'generic' })
  const first = factory()
  const next = factory()
  try {
    const prefix = 'same\n'.repeat(10)
    fs.writeFileSync(request.path, prefix + 'old')
    await first.readTextFile(request)
    first.dispose()
    fs.writeFileSync(request.path, prefix + 'external')
    const stale = () => next.writeTextFile({ ...request, content: prefix + 'new' })
    await expect(stale()).rejects.toThrow(/concurrent file change/)
    await expect(next.readTextFile({ ...request, limit: -1 })).rejects.toThrow()
    await expect(next.readTextFile({ ...request, limit: 10 })).resolves.toEqual({ content: prefix.slice(0, -1) })
    await expect(stale()).rejects.toThrow(/concurrent file change/)
    expect(fs.readFileSync(request.path, 'utf8')).toBe(prefix + 'external')
    const full = await next.readTextFile(request)
    await next.writeTextFile({ ...request, content: full.content + ' merged' })
    expect(fs.readFileSync(request.path, 'utf8')).toBe(prefix + 'external merged')
  } finally {
    first.dispose()
    next.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it.each([false, true])(
  'prevents two ACP clients from concurrently committing replacements (first aborted %s)',
  async (abort) => {
    const dir = root(),
      file = path.join(dir, 'a.txt')
    fs.writeFileSync(file, 'start')
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>()
    const first = createAcpFileSystemHandlers({
      profileId: 'devin',
      io: {
        rename: async (...args) => {
          entered.resolve()
          await release.promise
          if (!abort) await fs.promises.rename(...args)
        },
      },
    })
    const second = createAcpFileSystemHandlers({ profileId: 'codex' })
    const request = { sessionId: 's', path: file }
    try {
      await Promise.all([first.readTextFile(request), second.readTextFile(request)])
      const writing = first.writeTextFile({ ...request, content: 'first' })
      await entered.promise
      if (abort) {
        first.dispose()
        await expect(writing).rejects.toThrow()
      }
      try {
        await expect(second.writeTextFile({ ...request, content: 'second' })).rejects.toThrow(/concurrent file change/)
      } finally {
        release.resolve()
        if (!abort) await writing
      }
      if (abort) {
        await new Promise((resolve) => setImmediate(resolve))
        await second.writeTextFile({ ...request, content: 'second' })
      }
      expect(fs.readFileSync(file, 'utf8')).toBe(abort ? 'second' : 'first')
      expect(fs.readdirSync(dir)).toEqual(['a.txt'])
    } finally {
      release.resolve()
      first.dispose()
      second.dispose()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  },
)
