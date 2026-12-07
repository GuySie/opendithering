// Web Worker that runs DBS strip jobs for the pool in dbs-pool.ts: one request in, one reply out.
// A job is synchronous, so the worker can't process a cancel message mid-run — the pool cancels
// by terminate()-ing its workers.

import { dbsRunStrip } from './dbs'
import type { DbsWorkerRequest, DbsWorkerReply } from './dbs-pool'

const ctx = self as unknown as Worker

ctx.onmessage = (e: MessageEvent<DbsWorkerRequest>) => {
  const reply: DbsWorkerReply = { id: e.data.id, result: dbsRunStrip(e.data.job) }
  ctx.postMessage(reply, [reply.result.idx.buffer])
}
