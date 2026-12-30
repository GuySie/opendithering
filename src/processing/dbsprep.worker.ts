// Web Worker for a full run on an already resized photo, so the page stays responsive while it runs:
// the DBS route's edit → panel mapping → draft dither, or the Quick route's adjustments → dither. One request at a time; two replies per request:
// the edited photo and panel target first, then the draft. The page stops a run it no longer needs by
// terminate()-ing the worker (a run is synchronous here).

import type { EditSettings, Palette, PanelMapSettings, ProcessingSettings } from '../types'
import type { GamutStats } from './panelmap'
import { applyAdjustments, buildDbsTarget, ditherStep, draftDbs, swapToIdeal } from './pipeline'

export interface DbsPrepRequest {
  id: number
  width: number
  height: number
  pixels: Uint8ClampedArray
  palette: Palette
  /** What to run: the DBS route's stages, or the Quick route's pipeline (steps 1.5–9 of runPipeline) */
  job: { route: 'dbs'; edit: EditSettings; panelMap: PanelMapSettings } | { route: 'quick'; settings: ProcessingSettings }
}

export type DbsPrepReply =
  // `edited` is null when the edit is neutral (the edited photo is then the resized photo itself) and in the Quick route
  | { id: number; stage: 'target'; edited: Uint8ClampedArray | null; target: Uint8ClampedArray; gamut: GamutStats | null }
  | { id: number; stage: 'draft'; measured: Uint8ClampedArray; ideal: Uint8ClampedArray }

const ctx = self as unknown as Worker

ctx.onmessage = (e: MessageEvent<DbsPrepRequest>) => {
  const { id, width, height, pixels, palette, job } = e.data
  const resized = new ImageData(new Uint8ClampedArray(pixels), width, height)
  if (job.route === 'quick') {
    // The same calls as runPipeline() after its resize
    applyAdjustments(resized, palette, job.settings)
    const target = new Uint8ClampedArray(resized.data)
    ctx.postMessage({ id, stage: 'target', gamut: null, edited: null, target } satisfies DbsPrepReply, [target.buffer])
    const measured = ditherStep(resized, palette, job.settings)
    const ideal = swapToIdeal(measured, palette)
    ctx.postMessage({ id, stage: 'draft', measured: measured.data, ideal: ideal.data } satisfies DbsPrepReply,
      [measured.data.buffer, ideal.data.buffer])
    return
  }
  const { edited, target, gamut } = buildDbsTarget(resized, palette, job.edit, job.panelMap)
  // Copies go to the page; the draft below still needs `target`
  const first: DbsPrepReply = {
    id, stage: 'target', gamut,
    edited: edited === resized ? null : edited.data,
    target: new Uint8ClampedArray(target.data),
  }
  ctx.postMessage(first, first.edited ? [first.edited.buffer, first.target.buffer] : [first.target.buffer])

  const draft = draftDbs(target, palette)
  const second: DbsPrepReply = { id, stage: 'draft', measured: draft.measured.data, ideal: draft.ideal.data }
  ctx.postMessage(second, [second.measured.buffer, second.ideal.buffer])
}
