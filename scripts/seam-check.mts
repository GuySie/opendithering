// Check the strip search for lines at strip boundaries: per pass, how far a row's mean colour error and ink
// shares deviate from the rows 4–7 away, on the rows around strip boundaries vs all rows.
//   npx tsx scripts/seam-check.mts IN.png strips|raster   (env: PPI, PASSES, OUT=export-colour PNG)
// IN.png must be panel-sized (scripts/crop-panel.py). Settings as Auto Tune (see genab.mts).
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
const { PNG } = createRequire(import.meta.url)('pngjs')

class NodeImageData {
  data: Uint8ClampedArray; width: number; height: number
  constructor(a: Uint8ClampedArray | number, b: number, c?: number) {
    if (typeof a === 'number') { this.width = a; this.height = b; this.data = new Uint8ClampedArray(a * b * 4) }
    else { this.data = a; this.width = b; this.height = c ?? a.length / 4 / b }
  }
}
;(globalThis as { ImageData?: unknown }).ImageData = NodeImageData
// Dizzy visits pixels in random order: seed it so a render can be repeated
let seed = 1
Math.random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 }

const readPng = (file: string) => PNG.sync.read(readFileSync(file)) as { data: Buffer; width: number; height: number }
const argv = process.argv.slice(2)
const [inFile, search] = argv
const { getPalette } = await import('../src/palettes/index')
const { applyAdjustments, ditherStep } = await import('../src/processing/pipeline')
const { applyHighlightLift, HIGHLIGHT_TINT_TOLERANCE } = await import('../src/processing/tone')
const { PRE_DBS_PRESET } = await import('../src/types')
const { dbsRefine, dbsRefineStrips, indicesFromMeasured, dbsPlan } = await import('../src/dithering/dbs')
const palette = getPalette('spectra6-guysie-7in09')
const png = readPng(inFile), W = png.width, H = png.height
const img = new ImageData(new Uint8ClampedArray(png.data), W, H)
applyAdjustments(img, palette, PRE_DBS_PRESET)
const dithered = ditherStep(new ImageData(new Uint8ClampedArray(img.data), W, H), palette, PRE_DBS_PRESET)
applyHighlightLift(img.data, palette, 0.5, HIGHLIGHT_TINT_TOLERANCE, true)
const lin = (v: number) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }
const pl = palette.colors.map((c: any) => c.measured.map(lin))
const params: any = { viewingDistanceCm: 25, ppi: +(process.env.PPI ?? Math.hypot(W, H) / 7.09), maxPasses: +(process.env.PASSES ?? 8), useMixing: true }
const bounds: number[] = dbsPlan(H, params).strips.slice(1).map((s: any) => s.y0)
const report = (label: string, idx: Uint8Array) => {
  // per row: mean (output − target) in linear RGB, and ink shares
  const m = new Float64Array(H * 3), ink = new Float64Array(H * 6)
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = y * W + x; ink[y * 6 + idx[i]] += 1 / W; for (let c = 0; c < 3; c++) m[y * 3 + c] += (pl[idx[i]][c] - lin(img.data[i * 4 + c])) / W }
  const s = (a: Float64Array, n: number, y: number) => { let t = 0; for (let c = 0; c < n; c++) { let r = 0; for (const o of [-7, -6, -5, -4, 4, 5, 6, 7]) r += a[(y + o) * n + c] / 8; t += Math.abs(a[y * n + c] - r) } return t }
  const stat = (rows: number[]) => { let a = 0, b = 0, mx = 0; for (const y of rows) { const v = s(m, 3, y); a += v; b += s(ink, 6, y); if (v > mx) mx = v } return [a / rows.length * 1000, mx * 1000, b / rows.length * 100] }
  const all: number[] = []; for (let y = 8; y < H - 8; y++) all.push(y)
  const out: any = { label }
  for (const off of [-2, -1, 0, 1]) { const [a, mx, b] = stat(bounds.map(y => y + off)); out['row' + off] = `${a.toFixed(2)} (max ${mx.toFixed(2)}) ink ${b.toFixed(2)}` }
  const [a, , b] = stat(all); out.allRows = `${a.toFixed(2)} ink ${b.toFixed(2)}`
  let d = 0; for (let i = 0; i < W * H; i++) { if (i % W && idx[i] !== idx[i - 1]) d++; if (i >= W && idx[i] !== idx[i - W]) d++ }
  out.grain = +(100 * d / ((W - 1) * H + W * (H - 1))).toFixed(2); out.s = Math.round(performance.now() / 1000)
  console.log(JSON.stringify(out))
}
const init = indicesFromMeasured(dithered, palette)
report(search + ' start', init)
params.onPass = (p: number, a: number, e: number, idx: Uint8Array) => report(`${search} pass ${p} acc ${a} E ${Math.round(e)}`, idx)
const res = (search === 'raster' ? dbsRefine : dbsRefineStrips)(img, init, palette, params)
if (process.env.OUT) { const o = new PNG({ width: W, height: H }); for (let i = 0; i < W * H; i++) { const c = palette.colors[res.idx[i]].ideal; o.data[i * 4] = c[0]; o.data[i * 4 + 1] = c[1]; o.data[i * 4 + 2] = c[2]; o.data[i * 4 + 3] = 255 } writeFileSync(process.env.OUT, PNG.sync.write(o)) }
