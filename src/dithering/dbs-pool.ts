// Runs the DBS strip search (see "Strips" in dbs.ts) on a pool of workers: each phase's strips are
// independent, so they are handed out to whichever worker is free. The result is the same as
// dbsRefineStrips() whatever the number of workers.
//
// No DOM or Worker constructor in here: the caller supplies spawn(), so the same code runs on Web
// Workers in the app and on worker_threads in Node scripts.

import type { Palette } from '../types'
import { dbsPlan, dbsPhases, dbsCutStrip, dbsMergeStrip, dbsStripStats } from './dbs'
import type { DbsImage, DbsParams, DbsStats, DbsStripJob, DbsStripResult } from './dbs'

/** What the pool needs from a worker: a Web Worker fits as is. */
export interface DbsWorkerLike {
  postMessage(message: unknown, transfer: Transferable[]): void
  terminate(): void
  // `any` so that a DOM Worker, whose handlers take full MessageEvent/ErrorEvent objects, is assignable
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onmessage: ((e: any) => void) | null
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onerror: ((e: any) => void) | null
}

/** Sent to a worker; it answers with a DbsWorkerReply carrying the same id. */
export interface DbsWorkerRequest { id: number; job: DbsStripJob }
export interface DbsWorkerReply { id: number; result: DbsStripResult }

export interface DbsPoolOptions {
  spawn: () => DbsWorkerLike
  /** Upper limit on workers; fewer are started when a phase has fewer strips. */
  workers: number
  /** Fraction of the whole run that is done (0–1), after every finished strip. */
  onProgress?: (fraction: number) => void
}

export class DbsCancelled extends Error {
  constructor() { super('DBS refine cancelled'); this.name = 'DbsCancelled' }
}

export interface DbsPoolRun {
  /** Rejects with DbsCancelled after cancel(), or with the worker's error. */
  result: Promise<{ idx: Uint8Array; stats: DbsStats }>
  cancel: () => void
}

export function dbsRefinePool(target: DbsImage, initIdx: Uint8Array, palette: Palette, params: DbsParams, options: DbsPoolOptions): DbsPoolRun {
  const t0 = performance.now()
  const w = target.width, h = target.height
  const idx = new Uint8Array(initIdx)
  const plan = dbsPlan(h, params), phases = dbsPhases(plan)
  const count = Math.max(1, Math.min(options.workers, phases[0].length))

  const workers: DbsWorkerLike[] = []
  let fail: (reason: Error) => void = () => {}
  const failed = new Promise<never>((_, reject) => { fail = reject })
  failed.catch(() => {}) // only matters while a batch is racing against it
  const stop = (reason: Error) => {
    for (const worker of workers) worker.terminate()
    workers.length = 0
    fail(reason)
  }

  let nextId = 0
  const waiting = new Map<number, (result: DbsStripResult) => void>()
  const idle: DbsWorkerLike[] = []
  const queue: (() => void)[] = []
  const release = (worker: DbsWorkerLike) => { idle.push(worker); queue.shift()?.() }
  for (let i = 0; i < count; i++) {
    const worker = options.spawn()
    worker.onmessage = (e: { data: DbsWorkerReply }) => {
      const reply = e.data
      const done = waiting.get(reply.id)
      waiting.delete(reply.id)
      release(worker)
      done?.(reply.result)
    }
    worker.onerror = (e: { message?: string }) => stop(new Error(e.message || 'DBS worker failed'))
    workers.push(worker)
    idle.push(worker)
  }

  /** Run one strip on the next free worker. The slab is cut only then, from the indices as they are. */
  const runStrip = (i: number, search: boolean): Promise<DbsStripResult> => new Promise(resolve => {
    const start = () => {
      const worker = idle.pop()!
      const job = dbsCutStrip(target, idx, plan, i, palette, params, search)
      const id = nextId++
      waiting.set(id, resolve)
      const request: DbsWorkerRequest = { id, job }
      worker.postMessage(request, [job.rgba.buffer, job.idx.buffer])
    }
    if (idle.length) start(); else queue.push(start)
  })
  const measure = async (): Promise<number> =>
    (await Promise.race([Promise.all(plan.strips.map((_, i) => runStrip(i, false))), failed]))
      .reduce((sum, r) => sum + r.energy, 0)

  const main = async (): Promise<{ idx: Uint8Array; stats: DbsStats }> => {
    const initialE = await measure()
    let E = initialE
    const acceptedPerPass: number[] = []
    let rowsDone = 0
    for (let pass = 0; pass < params.maxPasses; pass++) {
      let accepted = 0
      for (const phase of phases) {
        await Promise.race([Promise.all(phase.map(async i => {
          const r = await runStrip(i, true)
          dbsMergeStrip(idx, w, h, plan, i, r)
          accepted += r.accepted
          E += r.deltaE
          rowsDone += plan.strips[i].y1 - plan.strips[i].y0
          options.onProgress?.(rowsDone / (h * params.maxPasses))
        })), failed])
      }
      acceptedPerPass.push(accepted)
      params.onPass?.(pass + 1, accepted, E, idx)
      if (accepted === 0) break
    }
    const finalE = await measure()
    const stats = dbsStripStats(params, palette, plan, acceptedPerPass, initialE, finalE, performance.now() - t0)
    stats.workers = count
    for (const worker of workers) worker.terminate()
    return { idx, stats }
  }

  return { result: main(), cancel: () => stop(new DbsCancelled()) }
}
