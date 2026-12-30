// Web Worker for the DBS route's full run (edit → panel mapping → draft dither) on an already resized
// photo, so the page stays responsive while it runs. One request at a time; two replies per request:
// the edited photo and panel target first, then the draft. The page stops a run it no longer needs by
// terminate()-ing the worker (a run is synchronous here).

import type { EditSettings, Palette, PanelMapSettings } from '../types'
import type { GamutStats } from './panelmap'
import { buildDbsTarget, draftDbs } from './pipeline'

export interface DbsPrepRequest {
  id: number
  width: number
  height: number
  pixels: Uint8ClampedArray
  palette: Palette
  edit: EditSettings
  panelMap: PanelMapSettings
}

export type DbsPrepReply =
  // `edited` is null when the edit is neutral: the edited photo is then the resized photo itself
  | { id: number; stage: 'target'; edited: Uint8ClampedArray | null; target: Uint8ClampedArray; gamut: GamutStats | null }
  | { id: number; stage: 'draft'; measured: Uint8ClampedArray; ideal: Uint8ClampedArray }

const ctx = self as unknown as Worker

ctx.onmessage = (e: MessageEvent<DbsPrepRequest>) => {
  const { id, width, height, pixels, palette, edit, panelMap } = e.data
  const resized = new ImageData(new Uint8ClampedArray(pixels), width, height)
  const { edited, target, gamut } = buildDbsTarget(resized, palette, edit, panelMap)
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
