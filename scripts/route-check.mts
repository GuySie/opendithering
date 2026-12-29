// npm run check:routes — guards the two routes' processing. Node via tsx:
//
//   npx tsx scripts/route-check.mts [--update] [--print] [IMAGE.png ...]
//
// Quick dither is frozen: every preset's adjusted target and dithered output on a synthetic image is hashed
// and compared with scripts/fixtures/route-hashes.json (recorded from the code before the routes existed).
// DBS render: the neutral edit must leave the photo untouched, every edit must stay inside [0, 1] without
// clipping, white must land on the panel's white, every target colour must be inside the panel's gamut, and
// the target's hash on the synthetic image is recorded too.
//
// --update rewrites the fixture (only after a deliberate change to a route's output); --print lists the
// Quick hashes of the given PNGs (not stored: for a before/after comparison on real images).
import { readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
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
// Dizzy and others draw random numbers: seed them so a run can be repeated
let seed = 1
const reseed = () => { seed = 1 }
Math.random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 }

const { getPalette } = await import('../src/palettes/index')
const { applyAdjustments, ditherStep, buildDbsTarget } = await import('../src/processing/pipeline')
const { PRESETS, NEUTRAL_EDIT, DEFAULT_PANEL_MAP } = await import('../src/types')
const { imageToLinear, applyEdit, toneCurve } = await import('../src/processing/edit')
const { buildGamut, inGamut } = await import('../src/processing/gamut')
const { srgbToLinear } = await import('../src/processing/colorspace')

const argv = process.argv.slice(2)
const files = argv.filter(a => !a.startsWith('--'))
const fixtureFile = new URL('./fixtures/route-hashes.json', import.meta.url)

/** Grey ramp, hue sweep at three lightnesses, near-blacks and near-whites, with a little fixed noise. */
function synthetic(): ImageData {
  const W = 240, H = 160, img = new ImageData(W, H)
  let s = 7
  const rnd = () => { s = (s * 1103515245 + 12345) >>> 0; return s / 4294967296 }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const u = x / (W - 1), band = Math.floor(y / 32), i = (y * W + x) * 4
    let rgb: number[]
    if (band === 0) rgb = [u, u, u]
    else if (band <= 3) {
      const h = u * 6, c = [1, 0.6, 0.3][band - 1], m = [0, 0.3, 0.05][band - 1]
      const f = (n: number) => { const k = (n + h) % 6; return m + c * (1 - Math.max(0, Math.min(k, 4 - k, 1))) }
      rgb = [f(5), f(3), f(1)]
    } else rgb = u < 0.5 ? [u * 0.12, u * 0.1, u * 0.2] : [0.85 + u * 0.15, 0.88 + u * 0.12, 0.8 + u * 0.2]
    for (let c = 0; c < 3; c++) img.data[i + c] = Math.round(255 * Math.min(1, Math.max(0, rgb[c] + (rnd() - 0.5) * 0.02)))
    img.data[i + 3] = 255
  }
  return img
}

function hashes(src: ImageData, paletteId: string): Record<string, string> {
  const palette = getPalette(paletteId), out: Record<string, string> = {}
  for (const [name, settings] of Object.entries(PRESETS)) {
    const img = new ImageData(new Uint8ClampedArray(src.data), src.width, src.height)
    applyAdjustments(img, palette, settings)
    reseed()
    const dithered = ditherStep(new ImageData(new Uint8ClampedArray(img.data), img.width, img.height), palette, settings)
    const h = (d: Uint8ClampedArray) => createHash('sha256').update(d).digest('hex').slice(0, 16)
    out[name] = `${h(img.data)} ${h(dithered.data)}`
  }
  return out
}

const PALETTES = ['spectra6-guysie', 'spectra6-guysie-7in09', 'bwry-opendisplay', 'grayscale4-default']
const now: Record<string, Record<string, string>> = {}
for (const p of PALETTES) now[p] = hashes(synthetic(), p)

// ── DBS render route ──
let failed = 0
const check = (ok: boolean, what: string) => { if (!ok) { failed++; console.error('FAILED: ' + what) } }
const sha = (d: Uint8ClampedArray) => createHash('sha256').update(d).digest('hex').slice(0, 16)
{
  const src = synthetic(), W = src.width, H = src.height
  const copy = () => new ImageData(new Uint8ClampedArray(src.data), W, H)
  now.dbs = {}
  for (const p of ['spectra6-guysie', 'spectra6-guysie-7in09']) {
    const palette = getPalette(p), gamut = buildGamut(palette)!
    const { edited, target } = buildDbsTarget(copy(), palette, NEUTRAL_EDIT, DEFAULT_PANEL_MAP)
    check(sha(edited.data) === sha(src.data), `${p}: the neutral edit changed the photo`)
    let outside = 0
    for (let i = 0; i < target.data.length; i += 4) {
      if (!inGamut(gamut, [srgbToLinear(target.data[i]), srgbToLinear(target.data[i + 1]), srgbToLinear(target.data[i + 2])])) outside++
    }
    check(outside === 0, `${p}: ${outside} target pixels are outside the panel's gamut`)
    const white = new ImageData(new Uint8ClampedArray([255, 255, 255, 255]), 1, 1)
    const w = buildDbsTarget(white, palette, NEUTRAL_EDIT, DEFAULT_PANEL_MAP).target.data
    const pw = palette.colors.find(c => c.name === 'white')!.measured
    check(w[0] === pw[0] && w[1] === pw[1] && w[2] === pw[2], `${p}: white maps to ${[w[0], w[1], w[2]]}, the panel's white is ${pw}`)
    now.dbs[p] = sha(target.data)
  }
  // Every slider at both ends, alone and all together: values stay in [0, 1] and finite, white stays white
  // unless exposure is lowered, black stays black
  const ends: Record<string, number[]> = {
    exposure: [-2, 2], brightness: [-1, 1], contrast: [-1, 1], shadows: [-1, 1], temperature: [-1, 1], tint: [-1, 1], saturation: [0, 2], clarity: [-1, 1],
  }
  const edits: Record<string, number>[] = []
  for (const [k, vs] of Object.entries(ends)) for (const v of vs) edits.push({ [k]: v })
  for (const side of [0, 1]) edits.push(Object.fromEntries(Object.entries(ends).map(([k, vs]) => [k, vs[side]])))
  for (const e of edits) {
    const edit = { ...NEUTRAL_EDIT, ...e }, lin = imageToLinear(copy())
    applyEdit(lin, W, H, edit)
    let lo = Infinity, hi = -Infinity, bad = 0
    for (const v of lin) { if (!Number.isFinite(v)) bad++; if (v < lo) lo = v; if (v > hi) hi = v }
    check(bad === 0 && lo >= -1e-6 && hi <= 1 + 1e-6, `edit ${JSON.stringify(e)}: values ${lo}…${hi}, ${bad} not finite`)
    const curve = toneCurve(edit)
    if (curve) {
      let rising = curve[0] === 0 && curve[curve.length - 1] === 1
      for (let i = 1; i < curve.length; i++) if (curve[i] < curve[i - 1]) rising = false
      check(rising, `edit ${JSON.stringify(e)}: the tone curve must rise from 0 to 1`)
    }
    now.dbs['edit ' + JSON.stringify(e)] = sha(new Uint8ClampedArray(new Float32Array(lin).map(v => Math.round(v * 255))))
  }
}

if (argv.includes('--print')) {
  for (const file of files) {
    const png = PNG.sync.read(readFileSync(file))
    console.log(file, JSON.stringify(hashes(new ImageData(new Uint8ClampedArray(png.data), png.width, png.height), 'spectra6-guysie-7in09')))
  }
}
if (argv.includes('--update')) {
  writeFileSync(fixtureFile, JSON.stringify(now, null, 2) + '\n')
  console.log('fixture written' + (failed ? `; ${failed} DBS route checks failed` : ''))
} else {
  const want = JSON.parse(readFileSync(fixtureFile, 'utf8'))
  let bad = 0
  for (const p of Object.keys(now)) for (const [name, h] of Object.entries(now[p])) {
    if (want[p]?.[name] !== h) { bad++; console.error(`DIFFERS: ${p} / ${name}: ${h} (recorded ${want[p]?.[name]})`) }
  }
  console.log(bad ? `${bad} outputs differ from the recorded ones` : 'Quick and DBS route outputs match the recorded hashes')
  console.log(failed ? `${failed} DBS route checks failed` : 'DBS route checks passed')
  process.exit(bad || failed ? 1 : 0)
}
