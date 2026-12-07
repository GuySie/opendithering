// Colour Direct Binary Search (DBS) — iterative refinement of an existing dithered image.
//
// Minimises perceived error E = Σ_ch Σ_m ((p_ch ∗ e_ch)(m))², where e = halftone − target in
// YyCxCz (a linear transform of XYZ, so the eye-model blur averages light correctly) and
// p_ch is a per-channel Gaussian eye model: narrow for luminance, wider for chrominance.
// Each pass visits every pixel in raster order and tries toggling it to every other palette
// colour and swapping it with each differing 8-neighbour, accepting the change with the
// largest decrease in E. ΔE for a trial is O(1) via the cached correlation c_pe = c_pp ∗ e.
//
// References: Analoui & Allebach (1992); Lieberman & Allebach (1997); Agar & Allebach (2005);
// Flohr, Kolpatzik & Allebach (YyCxCz); Kolpatzik & Bouman (1992, luminance/chrominance CSFs).
//
// Pure module (no DOM beyond ImageData) so it can run in a Web Worker and in the Node benchmark.

import type { Palette } from '../types'
import { srgbToLinear, linearToYyCxCz, linearToXyz } from '../processing/colorspace'

export interface DbsParams {
  viewingDistanceCm: number
  ppi: number
  maxPasses: number
  /** Called after each pass with the number of accepted changes, the current E and the
   *  current palette indices (the live buffer: copy it to keep it). */
  onPass?: (pass: number, accepted: number, E: number, idx: Uint8Array) => void
  /** Use the palette's measured mixing model (if it has one): see makeMixingEngine. */
  useMixing?: boolean
}

/** The image a refine works on: an ImageData, or just its pixels (workers get plain slabs). */
export interface DbsImage { data: Uint8ClampedArray; width: number; height: number }

/** Restricts a refine to rows [y0, y1) of the image it is given (a strip's slab, see "Strips" below). */
interface RowRange { y0: number; y1: number }

interface RefineResult {
  idx: Uint8Array
  stats: DbsStats
  /** Σ e·c_pe over the visited rows before the search: those rows' share of E. */
  energy: number
  /** Sum of the accepted changes' ΔE. */
  deltaE: number
}

export interface DbsStats {
  passes: number
  acceptedPerPass: number[]
  initialE: number
  finalE: number
  sigmaLum: number
  sigmaChroma: number
  ms: number
  /** True when the palette's measured mixing model was used. */
  mixing?: boolean
  /** Strips the image was split into (dbsRefineStrips / the worker pool); absent for the raster search. */
  strips?: number
  /** Workers used by the pool. */
  workers?: number
}

// Kolpatzik & Bouman exponential CSF decay constants, exp(−α·f) with f in cycles/degree.
// Luminance α derives from Näsänen's model at 11 cd/m²: 1 / (0.525·ln 11 + 3.91) ≈ 0.193.
const ALPHA_LUM = 0.193
const ALPHA_CHROMA = 0.419

const LINEAR = Float64Array.from({ length: 256 }, (_, v) => srgbToLinear(v))

function toYyCxCz(r: number, g: number, b: number, out: Float64Array, o: number): void {
  const [y, cx, cz] = linearToYyCxCz(LINEAR[r], LINEAR[g], LINEAR[b])
  out[o] = y; out[o + 1] = cx; out[o + 2] = cz
}

/** Eye-model Gaussian σ in pixels for a CSF decay constant at the given viewing geometry. */
export function eyeSigmaPx(alpha: number, viewingDistanceCm: number, ppi: number): number {
  const pixelDeg = (180 / Math.PI) * (2.54 / ppi) / viewingDistanceCm
  return (alpha / (2 * Math.PI)) / pixelDeg
}

/**
 * 1-D autocorrelation of a normalised, sampled Gaussian of the given σ.
 * Returns q with q[radius + d] = Σ_i k[i]·k[i+d] for d ∈ [−radius, radius] (radius = 2·ceil(3σ)).
 * The 2-D c_pp is separable: c_pp(dx, dy) = q[dx]·q[dy].
 */
function gaussianAutocorr(sigma: number): { q: Float64Array; radius: number } {
  const r = Math.max(1, Math.ceil(3 * sigma))
  const k = new Float64Array(2 * r + 1)
  let sum = 0
  for (let i = -r; i <= r; i++) { k[i + r] = Math.exp(-(i * i) / (2 * sigma * sigma)); sum += k[i + r] }
  for (let i = 0; i < k.length; i++) k[i] /= sum

  const radius = 2 * r
  const q = new Float64Array(2 * radius + 1)
  for (let d = -radius; d <= radius; d++) {
    let s = 0
    for (let i = 0; i < k.length; i++) {
      const j = i + d
      if (j >= 0 && j < k.length) s += k[i] * k[j]
    }
    q[d + radius] = s
  }
  return { q, radius }
}

/**
 * c = c_pp ∗ e for one channel, via two separable 1-D passes. Outside the image e is 0.
 * Only rows [y0, y1) of the result are computed (the rest stay 0).
 */
function correlate(e: Float64Array, w: number, h: number, q: Float64Array, radius: number, y0 = 0, y1 = h): Float64Array {
  // Horizontal pass, for the rows the vertical pass will read
  const ty0 = Math.max(0, y0 - radius), ty1 = Math.min(h, y1 + radius)
  const tmp = new Float64Array(w * h)
  for (let y = ty0; y < ty1; y++) {
    const row = y * w
    for (let x = 0; x < w; x++) {
      let s = 0
      const lo = x < radius ? -x : -radius, hi = x + radius >= w ? w - 1 - x : radius
      for (let d = lo, i = row + x + lo, qi = lo + radius; d <= hi; d++, i++, qi++) s += q[qi] * e[i]
      tmp[row + x] = s
    }
  }
  // Vertical pass, row by row: each output row accumulates its source rows in order of d
  const out = new Float64Array(w * h)
  for (let y = y0; y < y1; y++) {
    const lo = Math.max(-radius, -y), hi = Math.min(radius, h - 1 - y)
    const o = y * w
    for (let d = lo; d <= hi; d++) {
      const qd = q[d + radius], t = (y + d) * w
      for (let x = 0; x < w; x++) out[o + x] += qd * tmp[t + x]
    }
  }
  return out
}

interface ChannelModel { q: Float64Array; radius: number }

/** E = Σ_ch ⟨e_ch, c_pp,ch ∗ e_ch⟩, computed from scratch. */
function totalError(errs: Float64Array[], models: ChannelModel[], w: number, h: number): number {
  let E = 0
  for (let ch = 0; ch < 3; ch++) {
    const c = correlate(errs[ch], w, h, models[ch].q, models[ch].radius)
    const e = errs[ch]
    for (let i = 0; i < e.length; i++) E += e[i] * c[i]
  }
  return E
}

// How far (in rows) from a visited pixel a trial reads c_pe: its swap partner (1) and, with the
// mixing model, the partner's direct neighbours (2).
const READ_MARGIN = 2

const NEIGHBOURS: [number, number][] = [
  [-1, -1], [0, -1], [1, -1],
  [-1,  0],          [1,  0],
  [-1,  1], [0,  1], [1,  1],
]

/** Raster-order DBS over the whole image, single-threaded: the reference search. */
export function dbsRefine(
  target: DbsImage,
  initIdx: Uint8Array,
  palette: Palette,
  params: DbsParams,
): { idx: Uint8Array; stats: DbsStats } {
  const { idx, stats } = makeEngine(palette, params, target.width)(target, initIdx, params.maxPasses, undefined, params.onPass)
  return { idx, stats }
}

type OnPass = NonNullable<DbsParams['onPass']>
type EngineParams = Pick<DbsParams, 'viewingDistanceCm' | 'ppi' | 'useMixing'>

/**
 * A search set up for one palette, viewing geometry and image width, to be run on any number of
 * images (strip slabs) of that width. Everything a pixel visit calls is created once here and
 * reads the current image through variables that run() assigns: a worker runs hundreds of strip
 * jobs, and functions created afresh per job would be re-optimised by the JS engine every time
 * (measured: ~30% slower).
 */
type Engine = (target: DbsImage, initIdx: Uint8Array, maxPasses: number, rows?: RowRange, onPass?: OnPass) => RefineResult

function makeEngine(palette: Palette, params: EngineParams, w: number): Engine {
  return params.useMixing && palette.mixing ? makeMixingEngine(palette, params, w) : makeLinearEngine(palette, params, w)
}

const NO_FLOATS = new Float64Array(0)

function makeLinearEngine(palette: Palette, params: EngineParams, w: number): Engine {
  const K = palette.colors.length

  // Palette in YyCxCz
  const P = new Float64Array(K * 3)
  palette.colors.forEach((c, i) => toYyCxCz(c.measured[0], c.measured[1], c.measured[2], P, i * 3))

  // Eye model: channel 0 = luminance (Yy), channels 1–2 = chrominance (Cx, Cz)
  const sigmaLum = eyeSigmaPx(ALPHA_LUM, params.viewingDistanceCm, params.ppi)
  const sigmaChroma = eyeSigmaPx(ALPHA_CHROMA, params.viewingDistanceCm, params.ppi)
  const lum = gaussianAutocorr(sigmaLum)
  const chroma = gaussianAutocorr(sigmaChroma)
  const models: ChannelModel[] = [lum, chroma, chroma]
  const q0 = models.map(m => m.q[m.radius] * m.q[m.radius]) // c_pp(0, 0) per channel

  // Swap constant per channel and neighbour direction: c_pp(0) − c_pp(dx, dy)
  const swapConst = models.map((m, ch) => NEIGHBOURS.map(([dx, dy]) =>
    q0[ch] - m.q[m.radius + dx] * m.q[m.radius + dy]))

  // The image being refined (assigned by run)
  let h = 0
  // c_pe interleaved per pixel ([Yy, Cx, Cz] at m·3): a trial reads all three channels of a
  // pixel at once, and Cx/Cz share the chroma kernel, so one sweep updates both.
  let cpe = NO_FLOATS

  // Add a·c_pp(· − m) into the luminance channel of c_pe, clipped to the image.
  // Walks each kernel row with running indices instead of recomputing them per element.
  const qL = lum.q, rL = lum.radius
  const addLum = (mx: number, my: number, a: number) => {
    if (a === 0) return
    const y0 = Math.max(0, my - rL), y1 = Math.min(h - 1, my + rL)
    const x0 = Math.max(0, mx - rL), x1 = Math.min(w - 1, mx + rL)
    const qx0 = rL + x0 - mx
    for (let y = y0; y <= y1; y++) {
      const fy = a * qL[rL + y - my]
      let ci = (y * w + x0) * 3
      for (let qi = qx0, qEnd = qx0 + x1 - x0; qi <= qEnd; qi++, ci += 3) cpe[ci] += fy * qL[qi]
    }
  }

  // Add a1·c_pp(· − m) and a2·c_pp(· − m) into both chrominance channels in one sweep.
  const qC = chroma.q, rC = chroma.radius
  const addChroma = (mx: number, my: number, a1: number, a2: number) => {
    if (a1 === 0 && a2 === 0) return
    const y0 = Math.max(0, my - rC), y1 = Math.min(h - 1, my + rC)
    const x0 = Math.max(0, mx - rC), x1 = Math.min(w - 1, mx + rC)
    const qx0 = rC + x0 - mx
    for (let y = y0; y <= y1; y++) {
      const qy = qC[rC + y - my]
      const f1 = a1 * qy, f2 = a2 * qy
      let ci = (y * w + x0) * 3 + 1
      for (let qi = qx0, qEnd = qx0 + x1 - x0; qi <= qEnd; qi++, ci += 3) {
        const qv = qC[qi]
        cpe[ci] += f1 * qv
        cpe[ci + 1] += f2 * qv
      }
    }
  }

  const EPS = 1e-9

  return function run(target, initIdx, maxPasses, rows, onPass) {
    const t0 = performance.now()
    h = target.height
    const N = w * h
    const idx = new Uint8Array(initIdx)

    // Target in YyCxCz
    const g = new Float64Array(N * 3)
    for (let i = 0; i < N; i++) toYyCxCz(target.data[i * 4], target.data[i * 4 + 1], target.data[i * 4 + 2], g, i * 3)

    // Error and correlation buffers per channel
    const buildErr = (): Float64Array[] => {
      const errs = [new Float64Array(N), new Float64Array(N), new Float64Array(N)]
      for (let i = 0; i < N; i++) {
        const p = idx[i] * 3
        errs[0][i] = P[p] - g[i * 3]
        errs[1][i] = P[p + 1] - g[i * 3 + 1]
        errs[2][i] = P[p + 2] - g[i * 3 + 2]
      }
      return errs
    }
    const errs = buildErr()
    // With a row range, c_pe is only needed (and only correct) on the rows a trial can read.
    const ya = rows ? rows.y0 : 0, yb = rows ? rows.y1 : h
    const ca = Math.max(0, ya - READ_MARGIN), cb = Math.min(h, yb + READ_MARGIN)
    cpe = new Float64Array(N * 3)
    let E = 0
    for (let ch = 0; ch < 3; ch++) {
      const c = correlate(errs[ch], w, h, models[ch].q, models[ch].radius, ca, cb)
      const e = errs[ch]
      for (let i = ca * w; i < cb * w; i++) cpe[i * 3 + ch] = c[i]
      for (let i = ya * w; i < yb * w; i++) E += e[i] * c[i]
    }
    const initialE = E

    const acceptedPerPass: number[] = []
    for (let pass = 0; pass < maxPasses; pass++) {
      let accepted = 0
      for (let y = ya; y < yb; y++) {
        for (let x = 0; x < w; x++) {
          const m = y * w + x
          const k = idx[m]
          const pk = k * 3
          const c0 = cpe[m * 3], c1 = cpe[m * 3 + 1], c2 = cpe[m * 3 + 2]

          let bestDE = -EPS, bestKind = 0, bestJ = 0, bestN = 0, bestDir = 0

          // Toggles
          for (let j = 0; j < K; j++) {
            if (j === k) continue
            const pj = j * 3
            const a0 = P[pj] - P[pk], a1 = P[pj + 1] - P[pk + 1], a2 = P[pj + 2] - P[pk + 2]
            const dE = q0[0] * a0 * a0 + q0[1] * a1 * a1 + q0[2] * a2 * a2
              + 2 * (a0 * c0 + a1 * c1 + a2 * c2)
            if (dE < bestDE) { bestDE = dE; bestKind = 1; bestJ = j }
          }

          // Swaps with differing 8-neighbours
          for (let d = 0; d < 8; d++) {
            const nx = x + NEIGHBOURS[d][0], ny = y + NEIGHBOURS[d][1]
            if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue
            const n = ny * w + nx
            const kn = idx[n]
            if (kn === k) continue
            const pn = kn * 3
            const a0 = P[pn] - P[pk], a1 = P[pn + 1] - P[pk + 1], a2 = P[pn + 2] - P[pk + 2]
            const dE =
              2 * a0 * a0 * swapConst[0][d] + 2 * a0 * (c0 - cpe[n * 3]) +
              2 * a1 * a1 * swapConst[1][d] + 2 * a1 * (c1 - cpe[n * 3 + 1]) +
              2 * a2 * a2 * swapConst[2][d] + 2 * a2 * (c2 - cpe[n * 3 + 2])
            if (dE < bestDE) { bestDE = dE; bestKind = 2; bestN = n; bestDir = d }
          }

          if (bestKind === 0) continue
          accepted++
          E += bestDE

          if (bestKind === 1) {
            const pj = bestJ * 3
            addLum(x, y, P[pj] - P[pk])
            addChroma(x, y, P[pj + 1] - P[pk + 1], P[pj + 2] - P[pk + 2])
            idx[m] = bestJ
          } else {
            const kn = idx[bestN]
            const pn = kn * 3
            const nx = x + NEIGHBOURS[bestDir][0], ny = y + NEIGHBOURS[bestDir][1]
            const a0 = P[pn] - P[pk], a1 = P[pn + 1] - P[pk + 1], a2 = P[pn + 2] - P[pk + 2]
            addLum(x, y, a0)
            addLum(nx, ny, -a0)
            addChroma(x, y, a1, a2)
            addChroma(nx, ny, -a1, -a2)
            idx[m] = kn
            idx[bestN] = k
          }
        }
      }
      acceptedPerPass.push(accepted)
      onPass?.(pass + 1, accepted, E, idx)
      if (accepted === 0) break
    }

    // Recompute E from scratch rather than trusting the running sum (also catches drift bugs).
    // A strip can't: its slab doesn't hold the whole image (dbsRefineStrips does it at the end).
    const finalE = rows ? E : totalError(buildErr(), models, w, h)
    cpe = NO_FLOATS

    return {
      idx,
      energy: initialE,
      deltaE: E - initialE,
      stats: {
        passes: acceptedPerPass.length,
        acceptedPerPass,
        initialE,
        finalE,
        sigmaLum,
        sigmaChroma,
        ms: performance.now() - t0,
      },
    }
  }
}

// --- DBS with the panel's measured mixing model ---
// Linear mixing (the path above) assumes a pixel looks like its ink whatever surrounds it. Measured on a real
// Spectra 6 panel it doesn't: a pixel's XYZ light is multiplied by exp(−k) for every directly adjacent pixel of
// a different ink, with k specific to the ink pair and channel (Palette.mixing; CLAUDE.md "Panel mixing
// measurements"). So a pixel's *effective* colour depends on its ink and its 4 neighbours' inks: precomputed for
// every combination (6⁵ for Spectra 6) as YyCxCz. The error is effective colour − target. Changing one pixel
// changes the effective colour of itself and its 4 neighbours (a swap: up to 8 pixels), so a trial's
// ΔE = Σ_ch [ Σ_i 2·a_i·c_pe(i) + Σ_i Σ_j a_i·a_j·c_pp(i−j) ] over that small set, a_i being the change in
// pixel i's effective colour. The pairwise c_pp terms are fixed per set geometry and precomputed.

const N4: [number, number][] = [[0, -1], [0, 1], [-1, 0], [1, 0]]  // up, down, left, right

/** YyCxCz of a pixel of ink a with neighbours u, d, l, r (a missing neighbour counts as ink a), flat: index ((((a·K+u)·K+d)·K+l)·K+r)·3. */
export function buildMixingLut(palette: Palette): Float64Array {
  const K = palette.colors.length
  const xyz = palette.colors.map(c => linearToXyz(srgbToLinear(c.measured[0]), srgbToLinear(c.measured[1]), srgbToLinear(c.measured[2])))
  const att = new Float64Array(K * K * 3).fill(1)
  const byName = new Map(palette.colors.map((c, i) => [c.name, i]))
  for (const [pair, k] of Object.entries(palette.mixing!.neighbourAttenuation)) {
    const [a, b] = pair.split('/').map(n => byName.get(n))
    if (a === undefined || b === undefined) continue
    for (let ch = 0; ch < 3; ch++) att[(a * K + b) * 3 + ch] = att[(b * K + a) * 3 + ch] = Math.exp(-k[ch])
  }
  const lut = new Float64Array(K ** 5 * 3)
  for (let a = 0; a < K; a++) for (let u = 0; u < K; u++) for (let d = 0; d < K; d++) for (let l = 0; l < K; l++) for (let r = 0; r < K; r++) {
    const f = [0, 1, 2].map(ch => att[(a * K + u) * 3 + ch] * att[(a * K + d) * 3 + ch] * att[(a * K + l) * 3 + ch] * att[(a * K + r) * 3 + ch])
    const X = xyz[a][0] * f[0], Y = xyz[a][1] * f[1], Z = xyz[a][2] * f[2]
    const o = ((((a * K + u) * K + d) * K + l) * K + r) * 3
    lut[o] = 116 * Y; lut[o + 1] = 500 * (X / D65_X - Y); lut[o + 2] = 200 * (Y - Z / D65_Z)
  }
  return lut
}
const D65_X = 0.95047, D65_Z = 1.08883

function makeMixingEngine(palette: Palette, params: EngineParams, w: number): Engine {
  const K = palette.colors.length
  const lut = buildMixingLut(palette)

  const sigmaLum = eyeSigmaPx(ALPHA_LUM, params.viewingDistanceCm, params.ppi)
  const sigmaChroma = eyeSigmaPx(ALPHA_CHROMA, params.viewingDistanceCm, params.ppi)
  const lum = gaussianAutocorr(sigmaLum)
  const chroma = gaussianAutocorr(sigmaChroma)
  const models: ChannelModel[] = [lum, chroma, chroma]
  const cpp = (ch: number, dx: number, dy: number): number => {
    const { q, radius } = models[ch]
    return Math.abs(dx) > radius || Math.abs(dy) > radius ? 0 : q[radius + dx] * q[radius + dy]
  }

  // The image being refined (assigned by run)
  let h = 0
  let idx = new Uint8Array(0)
  let eff = NO_FLOATS, cpe = NO_FLOATS

  // lut offset of pixel (x, y) under the current idx
  const codeAt = (x: number, y: number): number => {
    const p = y * w + x, a = idx[p]
    const u = y > 0 ? idx[p - w] : a, d = y < h - 1 ? idx[p + w] : a
    const l = x > 0 ? idx[p - 1] : a, r = x < w - 1 ? idx[p + 1] : a
    return ((((a * K + u) * K + d) * K + l) * K + r) * 3
  }

  const qL = lum.q, rL = lum.radius, qC = chroma.q, rC = chroma.radius
  const addLum = (mx: number, my: number, a: number) => {
    if (a === 0) return
    const y0 = Math.max(0, my - rL), y1 = Math.min(h - 1, my + rL), x0 = Math.max(0, mx - rL), x1 = Math.min(w - 1, mx + rL)
    const qx0 = rL + x0 - mx
    for (let y = y0; y <= y1; y++) {
      const fy = a * qL[rL + y - my]
      let ci = (y * w + x0) * 3
      for (let qi = qx0, qEnd = qx0 + x1 - x0; qi <= qEnd; qi++, ci += 3) cpe[ci] += fy * qL[qi]
    }
  }
  const addChroma = (mx: number, my: number, a1: number, a2: number) => {
    if (a1 === 0 && a2 === 0) return
    const y0 = Math.max(0, my - rC), y1 = Math.min(h - 1, my + rC), x0 = Math.max(0, mx - rC), x1 = Math.min(w - 1, mx + rC)
    const qx0 = rC + x0 - mx
    for (let y = y0; y <= y1; y++) {
      const qy = qC[rC + y - my], f1 = a1 * qy, f2 = a2 * qy
      let ci = (y * w + x0) * 3 + 1
      for (let qi = qx0, qEnd = qx0 + x1 - x0; qi <= qEnd; qi++, ci += 3) { const qv = qC[qi]; cpe[ci] += f1 * qv; cpe[ci + 1] += f2 * qv }
    }
  }

  // Affected-set geometries (offsets from the visited pixel m) and their pairwise c_pp, per channel.
  interface Geometry { dx: Int8Array; dy: Int8Array; C: Float64Array[] }
  const makeGeometry = (offs: [number, number][]): Geometry => {
    const n = offs.length
    const C = [0, 1, 2].map(ch => {
      const c = new Float64Array(n * n)
      for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) c[i * n + j] = cpp(ch, offs[i][0] - offs[j][0], offs[i][1] - offs[j][1])
      return c
    })
    return { dx: Int8Array.from(offs.map(o => o[0])), dy: Int8Array.from(offs.map(o => o[1])), C }
  }
  const toggleGeom = makeGeometry([[0, 0], ...N4])
  const swapGeoms = NEIGHBOURS.map(([sx, sy]) => {
    const set: [number, number][] = [[0, 0], [sx, sy]]
    for (const [bx, by] of [[0, 0], [sx, sy]]) for (const [ox, oy] of N4) {
      const o: [number, number] = [bx + ox, by + oy]
      if (!set.some(s => s[0] === o[0] && s[1] === o[1])) set.push(o)
    }
    return makeGeometry(set)
  })

  // Scratch for one trial: per affected slot, the pixel index (−1 = outside the image) and the change a.
  const MAXS = 10
  const sp = new Int32Array(MAXS), sa = new Float64Array(MAXS * 3)
  /** ΔE of the trial already written into idx, over geometry G around (x, y); fills sp/sa. */
  const trialDE = (G: Geometry, x: number, y: number): number => {
    const n = G.dx.length
    let dE = 0
    for (let i = 0; i < n; i++) {
      const px = x + G.dx[i], py = y + G.dy[i]
      if (px < 0 || px >= w || py < 0 || py >= h) { sp[i] = -1; sa[i * 3] = sa[i * 3 + 1] = sa[i * 3 + 2] = 0; continue }
      const p = py * w + px, o = codeAt(px, py)
      sp[i] = p
      for (let ch = 0; ch < 3; ch++) {
        const a = lut[o + ch] - eff[p * 3 + ch]
        sa[i * 3 + ch] = a
        dE += 2 * a * cpe[p * 3 + ch]
      }
    }
    for (let ch = 0; ch < 3; ch++) {
      const C = G.C[ch]
      for (let i = 0; i < n; i++) {
        const ai = sa[i * 3 + ch]
        if (ai === 0) continue
        let s = 0
        for (let j = 0; j < n; j++) s += C[i * n + j] * sa[j * 3 + ch]
        dE += ai * s
      }
    }
    return dE
  }
  const commit = (G: Geometry): void => {
    for (let i = 0; i < G.dx.length; i++) {
      const p = sp[i]
      if (p < 0) continue
      const a0 = sa[i * 3], a1 = sa[i * 3 + 1], a2 = sa[i * 3 + 2]
      if (a0 === 0 && a1 === 0 && a2 === 0) continue
      const px = p % w, py = (p - px) / w
      addLum(px, py, a0); addChroma(px, py, a1, a2)
      eff[p * 3] += a0; eff[p * 3 + 1] += a1; eff[p * 3 + 2] += a2
    }
  }

  const EPS = 1e-9

  return function run(target, initIdx, maxPasses, rows, onPass) {
    const t0 = performance.now()
    h = target.height
    const N = w * h
    idx = new Uint8Array(initIdx)

    const g = new Float64Array(N * 3)
    for (let i = 0; i < N; i++) toYyCxCz(target.data[i * 4], target.data[i * 4 + 1], target.data[i * 4 + 2], g, i * 3)

    eff = new Float64Array(N * 3)
    const effectiveAll = (): void => {
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const o = codeAt(x, y), p = (y * w + x) * 3
        eff[p] = lut[o]; eff[p + 1] = lut[o + 1]; eff[p + 2] = lut[o + 2]
      }
    }
    const errorsFromEff = (): Float64Array[] => {
      const errs = [new Float64Array(N), new Float64Array(N), new Float64Array(N)]
      for (let i = 0; i < N; i++) for (let ch = 0; ch < 3; ch++) errs[ch][i] = eff[i * 3 + ch] - g[i * 3 + ch]
      return errs
    }
    effectiveAll()
    const errs = errorsFromEff()
    const ya = rows ? rows.y0 : 0, yb = rows ? rows.y1 : h
    const ca = Math.max(0, ya - READ_MARGIN), cb = Math.min(h, yb + READ_MARGIN)
    cpe = new Float64Array(N * 3)
    let E = 0
    for (let ch = 0; ch < 3; ch++) {
      const c = correlate(errs[ch], w, h, models[ch].q, models[ch].radius, ca, cb)
      const e = errs[ch]
      for (let i = ca * w; i < cb * w; i++) cpe[i * 3 + ch] = c[i]
      for (let i = ya * w; i < yb * w; i++) E += e[i] * c[i]
    }
    const initialE = E

    const acceptedPerPass: number[] = []
    for (let pass = 0; pass < maxPasses; pass++) {
      let accepted = 0
      for (let y = ya; y < yb; y++) {
        for (let x = 0; x < w; x++) {
          const m = y * w + x
          const k = idx[m]
          let bestDE = -EPS, bestKind = 0, bestJ = 0, bestD = 0
          for (let j = 0; j < K; j++) {
            if (j === k) continue
            idx[m] = j
            const dE = trialDE(toggleGeom, x, y)
            if (dE < bestDE) { bestDE = dE; bestKind = 1; bestJ = j }
          }
          idx[m] = k
          for (let d = 0; d < 8; d++) {
            const nx = x + NEIGHBOURS[d][0], ny = y + NEIGHBOURS[d][1]
            if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue
            const n = ny * w + nx, kn = idx[n]
            if (kn === k) continue
            idx[m] = kn; idx[n] = k
            const dE = trialDE(swapGeoms[d], x, y)
            idx[m] = k; idx[n] = kn
            if (dE < bestDE) { bestDE = dE; bestKind = 2; bestD = d }
          }
          if (bestKind === 0) continue
          accepted++
          E += bestDE
          if (bestKind === 1) {
            idx[m] = bestJ
            trialDE(toggleGeom, x, y); commit(toggleGeom)
          } else {
            const n = (y + NEIGHBOURS[bestD][1]) * w + x + NEIGHBOURS[bestD][0], kn = idx[n]
            idx[m] = kn; idx[n] = k
            trialDE(swapGeoms[bestD], x, y); commit(swapGeoms[bestD])
          }
        }
      }
      acceptedPerPass.push(accepted)
      onPass?.(pass + 1, accepted, E, idx)
      if (accepted === 0) break
    }

    // Recompute E from scratch (also catches drift in the incremental bookkeeping); a strip can't, see makeLinearEngine
    let finalE = E
    if (!rows) { effectiveAll(); finalE = totalError(errorsFromEff(), models, w, h) }
    const result = idx
    idx = new Uint8Array(0); eff = cpe = NO_FLOATS
    return {
      idx: result,
      energy: initialE,
      deltaE: E - initialE,
      stats: { passes: acceptedPerPass.length, acceptedPerPass, initialE, finalE, sigmaLum, sigmaChroma, ms: performance.now() - t0, mixing: true },
    }
  }
}

// --- Strips: the same search, split so that several workers can run it at once ---
// The image is cut into horizontal strips, and a pass visits them top to bottom: the raster order of
// dbsRefine(), one strip per job. Each job is self-contained and runs on a slab: its strip's rows plus a
// halo large enough to compute c_pe exactly on the rows its trials read.
//
// An accepted change only alters c_pe within the eye model's reach (the chroma kernel's radius, plus a few
// rows for swaps and the mixing model's neighbours), and every strip is three times taller than that. So a
// job only depends on the strips next to it: it can start once the strip above has finished the same pass
// and the strip below the pass before. The worker pool (dbs-pool.ts) starts jobs by that rule, so several
// passes move down the image at once, a few strips apart, and every job still sees exactly what it would
// see in the one-by-one order. The result is therefore the same on every machine, whatever its number of
// workers, and it is dbsRefine()'s result (c_pe is recomputed per job instead of carried along, which could
// flip a near-tie; none seen).
//
// Earlier design, dropped: even strips first, then odd ones (more jobs can run at once). In the first pass
// the even strips were refined next to neighbours that weren't yet, and their edge rows took up part of the
// neighbours' error with a different ink mix. Those rows stayed visible as lines after 30 passes.

export interface DbsStrip { y0: number; y1: number }
export interface DbsPlan {
  strips: DbsStrip[]
  /** Rows of context a job needs above and below its strip. */
  halo: number
}

const MIN_STRIP_ROWS = 64

export function dbsPlan(height: number, params: Pick<DbsParams, 'viewingDistanceCm' | 'ppi'>): DbsPlan {
  // The widest kernel is the chroma autocorrelation (same radius rule as gaussianAutocorr).
  const reach = 2 * Math.max(1, Math.ceil(3 * eyeSigmaPx(ALPHA_CHROMA, params.viewingDistanceCm, params.ppi)))
  // Trials read c_pe up to READ_MARGIN rows outside the strip; that needs the error within `reach` of those
  // rows, and with the mixing model the error of a row needs the inks one row further. One row to spare.
  const halo = reach + READ_MARGIN + 2
  // Jobs running at the same time are a whole strip apart, and a slab may reach only into the strips next
  // to its own, so any height ≥ halo would do. Taller strips spend less of each job on its halo.
  const minRows = Math.max(MIN_STRIP_ROWS, 3 * halo)
  const count = Math.max(1, Math.floor(height / minRows))
  const strips: DbsStrip[] = []
  for (let i = 0; i < count; i++) strips.push({ y0: Math.round(i * height / count), y1: Math.round((i + 1) * height / count) })
  return { strips, halo }
}

export type DbsStripParams = Pick<DbsParams, 'viewingDistanceCm' | 'ppi' | 'useMixing'>

/** One strip's work, self-contained so it can be posted to a worker. Rows are relative to the slab. */
export interface DbsStripJob {
  rgba: Uint8ClampedArray
  idx: Uint8Array
  width: number
  height: number
  y0: number
  y1: number
  palette: Palette
  params: DbsStripParams
  /** false = only measure the strip's share of E. */
  search: boolean
}

export interface DbsStripResult {
  /** The slab's indices after the search. */
  idx: Uint8Array
  accepted: number
  deltaE: number
  /** The strip's share of E before the search. */
  energy: number
}

const slabTop = (plan: DbsPlan, i: number): number => Math.max(0, plan.strips[i].y0 - plan.halo)

export function dbsCutStrip(target: DbsImage, idx: Uint8Array, plan: DbsPlan, i: number,
  palette: Palette, params: DbsStripParams, search: boolean): DbsStripJob {
  const w = target.width, { y0, y1 } = plan.strips[i]
  const top = slabTop(plan, i), bottom = Math.min(target.height, y1 + plan.halo)
  return {
    rgba: target.data.slice(top * w * 4, bottom * w * 4),
    idx: idx.slice(top * w, bottom * w),
    width: w, height: bottom - top, y0: y0 - top, y1: y1 - top,
    palette, params: { viewingDistanceCm: params.viewingDistanceCm, ppi: params.ppi, useMixing: params.useMixing }, search,
  }
}

// The engine for the jobs this thread is running: a refine's jobs all share palette, geometry and width.
let stripEngine: { key: string; run: Engine } | null = null

export function dbsRunStrip(job: DbsStripJob): DbsStripResult {
  const { viewingDistanceCm, ppi, useMixing } = job.params
  const key = JSON.stringify([job.width, viewingDistanceCm, ppi, !!useMixing, job.palette.colors.map(c => c.measured), job.palette.mixing])
  if (stripEngine?.key !== key) stripEngine = { key, run: makeEngine(job.palette, job.params, job.width) }
  const r = stripEngine.run({ data: job.rgba, width: job.width, height: job.height }, job.idx, job.search ? 1 : 0, { y0: job.y0, y1: job.y1 })
  return { idx: r.idx, accepted: r.stats.acceptedPerPass[0] ?? 0, deltaE: r.deltaE, energy: r.energy }
}

/** Copy a finished strip back: its own rows and one row either side (a swap partner can be just outside). */
export function dbsMergeStrip(idx: Uint8Array, width: number, height: number, plan: DbsPlan, i: number, result: DbsStripResult): void {
  const top = slabTop(plan, i)
  const a = Math.max(0, plan.strips[i].y0 - 1), b = Math.min(height, plan.strips[i].y1 + 1)
  idx.set(result.idx.subarray((a - top) * width, (b - top) * width), a * width)
}

/**
 * The strip search, run one job at a time on this thread. Same result as the worker pool
 * (dbs-pool.ts), which runs several passes' jobs at once; used by the benchmark and scripts.
 */
export function dbsRefineStrips(target: DbsImage, initIdx: Uint8Array, palette: Palette, params: DbsParams): { idx: Uint8Array; stats: DbsStats } {
  const t0 = performance.now()
  const w = target.width, h = target.height
  const idx = new Uint8Array(initIdx)
  const plan = dbsPlan(h, params)
  const run = (i: number, search: boolean) => dbsRunStrip(dbsCutStrip(target, idx, plan, i, palette, params, search))
  const measure = () => plan.strips.reduce((sum, _, i) => sum + run(i, false).energy, 0)

  const initialE = measure()
  let E = initialE
  const acceptedPerPass: number[] = []
  for (let pass = 0; pass < params.maxPasses; pass++) {
    let accepted = 0
    for (let i = 0; i < plan.strips.length; i++) {
      const r = run(i, true)
      dbsMergeStrip(idx, w, h, plan, i, r)
      accepted += r.accepted
      E += r.deltaE
    }
    acceptedPerPass.push(accepted)
    params.onPass?.(pass + 1, accepted, E, idx)
    if (accepted === 0) break
  }
  return { idx, stats: dbsStripStats(params, palette, plan, acceptedPerPass, initialE, measure(), performance.now() - t0) }
}

export function dbsStripStats(params: DbsParams, palette: Palette, plan: DbsPlan, acceptedPerPass: number[],
  initialE: number, finalE: number, ms: number): DbsStats {
  const stats: DbsStats = {
    passes: acceptedPerPass.length, acceptedPerPass, initialE, finalE,
    sigmaLum: eyeSigmaPx(ALPHA_LUM, params.viewingDistanceCm, params.ppi),
    sigmaChroma: eyeSigmaPx(ALPHA_CHROMA, params.viewingDistanceCm, params.ppi),
    ms, strips: plan.strips.length,
  }
  if (params.useMixing && palette.mixing) stats.mixing = true
  return stats
}

/** Map each pixel of a measured-colour dithered image back to its palette index. */
export function indicesFromMeasured(img: DbsImage, palette: Palette): Uint8Array {
  const map = new Map<number, number>()
  palette.colors.forEach((c, i) => map.set((c.measured[0] << 16) | (c.measured[1] << 8) | c.measured[2], i))
  const N = img.width * img.height
  const out = new Uint8Array(N)
  for (let i = 0; i < N; i++) {
    const r = img.data[i * 4], g = img.data[i * 4 + 1], b = img.data[i * 4 + 2]
    const hit = map.get((r << 16) | (g << 8) | b)
    if (hit !== undefined) { out[i] = hit; continue }
    // Not an exact palette colour (shouldn't happen for pipeline output) — fall back to nearest
    let best = 0, bestD = Infinity
    palette.colors.forEach((c, j) => {
      const dr = r - c.measured[0], dg = g - c.measured[1], db = b - c.measured[2]
      const d = dr * dr + dg * dg + db * db
      if (d < bestD) { bestD = d; best = j }
    })
    out[i] = best
  }
  return out
}

/** Render palette indices as a measured-colour ImageData. */
export function measuredFromIndices(idx: Uint8Array, width: number, height: number, palette: Palette): ImageData {
  const out = new ImageData(width, height)
  for (let i = 0; i < idx.length; i++) {
    const [r, g, b] = palette.colors[idx[i]].measured
    out.data[i * 4] = r; out.data[i * 4 + 1] = g; out.data[i * 4 + 2] = b; out.data[i * 4 + 3] = 255
  }
  return out
}
