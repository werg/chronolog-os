//! `os-runtime/src/db.mjs` for a browser machine: the drive's `/chronolog/db/*` files answer that
//! SQL is not served live in a browser yet (a shared machine command's `chronolog sql` still is).
export { isReadStatement, renderRows, ROW_FORMATS, SqlError, sqlErrorFrom } from '../../../../vm/src/machine-host/sql-text.mjs'
import { SqlError } from '../../../../vm/src/machine-host/sql-text.mjs'
export const DEFAULT_SQL_TOPIC = 'db'
export const isSqlTopic = topic => topic === 'db' || (typeof topic === 'string' && topic.startsWith('db/'))
const unavailable = () => { throw new SqlError('unavailable', 'SQL is not served by a live machine in a browser: run it as a command on the shared machine') }
export const sqlExec = async () => unavailable()
export const sqlQuery = async () => unavailable()
export const sqlRun = async () => unavailable()
