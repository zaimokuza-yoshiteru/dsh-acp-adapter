// Pin failures at the source publication boundary, independent of CPU speed and free disk space.
import { DatabaseSync } from 'node:sqlite'
import { realpathSync, writeSync } from 'node:fs'
import { maintainSidecar } from '../../src/persistence/sidecar-maintenance-operation.ts'

const [fault, file] = process.argv.slice(2)
const sourcePath = realpathSync(file)
const originalExec = DatabaseSync.prototype.exec
const originalPrepare = DatabaseSync.prototype.prepare
function isSource(db) {
  const location = db.location()
  return location !== null && realpathSync(location) === sourcePath
}
DatabaseSync.prototype.exec = function (sql) {
  if (isSource(this)) {
    if (fault === 'sqlite-full' && sql === 'BEGIN IMMEDIATE') {
      const { page_count } = this.prepare('PRAGMA page_count').get()
      originalExec.call(this, `PRAGMA max_page_count=${page_count}`)
    }
    if (fault === 'vacuum-failed' && sql.includes('; VACUUM;'))
      throw Object.assign(new Error('synthetic failure after publication'), { errcode: 13 })
  }
  return originalExec.call(this, sql)
}
DatabaseSync.prototype.prepare = function (sql) {
  const statement = originalPrepare.call(this, sql)
  if (fault === 'interrupt' && isSource(this) && sql.startsWith('UPDATE activity_journal SET raw_detail=')) {
    const run = statement.run.bind(statement)
    statement.run = (...args) => {
      run(...args)
      writeSync(1, 'first revision updated, transaction open\n')
      process.kill(process.pid, 'SIGKILL')
    }
  }
  return statement
}
try {
  maintainSidecar(file, fault === 'sqlite-full' ? 'restore-inline' : 'compact')
  throw new Error('Expected maintenance to be interrupted')
} catch (error) {
  if (fault === 'sqlite-full' && error.errcode === 13) console.log('SQLite returned SQLITE_FULL')
  else if (fault === 'vacuum-failed' && error.code === 'SIDECAR_RECLAIM_PENDING') console.log(error.code)
  else throw error
}
