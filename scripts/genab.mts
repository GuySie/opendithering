// Render a panel-sized PNG the way the app's DBS route does (edit → panel mapping → Dizzy draft → DBS), for
// A/B comparisons of DBS variants on the panel. Node via tsx:
//
//   npx tsx scripts/genab.mts IN.png OUT.png [--search strips|raster] [--linear] [--distance CM]
//                                            [--passes 10] [--lift 0.5] [--palette spectra6-guysie-7in09]
//                                            [--edit '{"exposure":0.5}'] [--pre-dbs]
//
// --edit takes EditSettings fields as JSON (default: the neutral edit). --pre-dbs renders the way Auto Tune
// did before the routes (Pre-DBS preset, gamut mapping, then highlight lift on DBS's copy of the target),
// to compare against.
//   npx tsx scripts/genab.mts split LEFT.png RIGHT.png OUT.png     # left half of one, right half of the other
//
// IN.png must already be at panel size (scripts/crop-panel.py). OUT.png is in the firmware's ideal colours,
// ready for `measure-mixing.py show` or a BLE upload. --search strips (default) is what the app's worker pool
// produces; raster is the whole-image reference search. Without --linear the calibration's mixing model is
// used when it has one, at 25 cm (40 cm with --linear), as in the app. Prints one JSON line of stats:
// seconds, E, ink shares and the share of neighbouring pixel pairs with different inks (a grain measure).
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

if (argv[0] === 'split') {
  const [, leftFile, rightFile, outFile] = argv
  const left = readPng(leftFile), right = readPng(rightFile)
  if (left.width !== right.width || left.height !== right.height) throw new Error('split: the two images differ in size')
  const out = new PNG({ width: left.width, height: left.height })
  for (let y = 0; y < left.height; y++) for (let x = 0; x < left.width; x++) {
    const i = (y * left.width + x) * 4
    const src = x < left.width / 2 ? left.data : right.data
    for (let c = 0; c < 4; c++) out.data[i + c] = src[i + c]
  }
  writeFileSync(outFile, PNG.sync.write(out))
  process.exit(0)
}

const opt = (name: string, def: string): string => { const i = argv.indexOf('--' + name); return i >= 0 ? argv[i + 1] : def }
const flags = ['search', 'distance', 'passes', 'lift', 'palette', 'edit']
const files = argv.filter((a, i) => !a.startsWith('--') && !flags.includes((argv[i - 1] ?? '').slice(2)))
const [inFile, outFile] = files
if (!inFile || !outFile) throw new Error('usage: genab.mts IN.png OUT.png [options] (see the header of this file)')

const { getPalette } = await import('../src/palettes/index')
const { applyAdjustments, ditherStep, buildDbsTarget, draftDbs } = await import('../src/processing/pipeline')
const { applyHighlightLift, HIGHLIGHT_TINT_TOLERANCE } = await import('../src/processing/tone')
const { PRE_DBS_PRESET, NEUTRAL_EDIT, DEFAULT_PANEL_MAP } = await import('../src/types')
const { dbsRefine, dbsRefineStrips, indicesFromMeasured } = await import('../src/dithering/dbs')

const palette = getPalette(opt('palette', 'spectra6-guysie-7in09'))
const linear = argv.includes('--linear')
const useMixing = !linear && !!palette.mixing
const search = opt('search', 'strips')
const png = readPng(inFile)
const W = png.width, H = png.height
let img = new ImageData(new Uint8ClampedArray(png.data), W, H)
const lift = parseFloat(opt('lift', '0.5'))
const preDbs = argv.includes('--pre-dbs')

let dithered: ImageData
if (preDbs) {
  applyAdjustments(img, palette, PRE_DBS_PRESET)
  dithered = ditherStep(new ImageData(new Uint8ClampedArray(img.data), W, H), palette, PRE_DBS_PRESET)
  applyHighlightLift(img.data, palette, lift, HIGHLIGHT_TINT_TOLERANCE, true)
} else {
  const edit = { ...NEUTRAL_EDIT, ...JSON.parse(opt('edit', '{}')) }
  img = buildDbsTarget(img, palette, edit, { ...DEFAULT_PANEL_MAP, highlightLift: lift }).target
  dithered = draftDbs(img, palette).measured
}
const params = {
  viewingDistanceCm: parseFloat(opt('distance', useMixing ? '25' : '40')),
  ppi: Math.hypot(W, H) / 7.09,
  maxPasses: parseInt(opt('passes', '10')),
  useMixing,
}
const { idx, stats } = (search === 'raster' ? dbsRefine : dbsRefineStrips)(img, indicesFromMeasured(dithered, palette), palette, params)

const out = new PNG({ width: W, height: H })
const counts = new Array(palette.colors.length).fill(0)
let differing = 0
for (let i = 0; i < W * H; i++) {
  const c = palette.colors[idx[i]].ideal
  out.data[i * 4] = c[0]; out.data[i * 4 + 1] = c[1]; out.data[i * 4 + 2] = c[2]; out.data[i * 4 + 3] = 255
  counts[idx[i]]++
  if (i % W && idx[i] !== idx[i - 1]) differing++
  if (i >= W && idx[i] !== idx[i - W]) differing++
}
writeFileSync(outFile, PNG.sync.write(out))
console.log(JSON.stringify({
  out: outFile, pipeline: preDbs ? 'pre-dbs' : 'dbs-route', search, mixing: useMixing, distanceCm: params.viewingDistanceCm, seconds: +(stats.ms / 1000).toFixed(1),
  passes: stats.passes, lastPassAccepted: stats.acceptedPerPass.at(-1), initialE: stats.initialE, finalE: stats.finalE,
  inks: Object.fromEntries(palette.colors.map((c, i) => [c.name, +(100 * counts[i] / (W * H)).toFixed(2)])),
  differingNeighbours: +(100 * differing / ((W - 1) * H + W * (H - 1))).toFixed(2),
}))
