import type { ProcessingSettings, Palette } from '../types'
import { srgbToLinear, linearToSrgb, rec709Luminance, rgbToOklab, oklabToRgb, linearToOklab, oklabToLinear } from './colorspace'

// --- Shadow chroma cap ---
// Both DRC modes lift brightness by multiplying linear RGB by newY/Y, which keeps a colour's R:G:B balance.
// That scales OKLab L, a and b by the same factor (scale^(1/3)), so where the lift brightens (scale > 1:
// only colours darker than about the panel's black) it raises chroma along with lightness: a near-black
// with an invisible tint, e.g. (13,13,24) at chroma 0.023, becomes a visible navy (29,29,47) at 0.034.
// With the cap, the lifted colour keeps the pre-lift a and b, i.e. its chroma is capped at the source's:
// the lift then fixes lightness without adding colour. Saturated darks (navy, deep red) never gain chroma
// beyond the source's, so they keep their colour, unlike adding a neutral floor (dark red 0.101 → 0.033).

// Strength fades the capped colour further towards the mode's neutral grey (`neutral`: the linear RGB of
// that grey at Y = 1 — plain grey in brightness-only mode, the panel white's tint in white point mode) by
// scale^(−strength). The more a colour was lifted, the more of its tint goes: true near-blacks (lifted
// ~40×) end up neutral, a blue-black (~3×) keeps part of it. Strength 0 is the plain cap; colours the lift
// does not brighten are never touched.

// The cap is phased in with the lift factor: none up to CAP_LIFT_START, full from CAP_LIFT_FULL, smoothstep
// between. Keeping the source's absolute chroma is right for an invisible tint on a true near-black, but a
// real dark colour lifted to a lighter shade with the same chroma looks less saturated than in the source.
// The two differ in how far below the panel's black they sit, not in chroma: on the guysie 7.09" palette the
// astronaut's near-black sky (OKLab L 0.093, chroma 0.047) and the mermaid's blue-black hair (0.116, 0.035)
// are lifted ~16× and ~8×, while a forest's dark reds (0.207, 0.061) and a navy winter sky (0.195, 0.028)
// are lifted ~1.7–2×. Unweighted, the cap took the dark reds' perceived chroma from 0.042 to 0.034.
export const CAP_LIFT_START = 2
export const CAP_LIFT_FULL = 4

/** Shadow chroma cap settings for one DRC run; null = off. */
export interface ShadowCap { strength: number; neutral: number[] }

/** Lift `pre` (linear RGB) by `scale`; with a cap, move the lifted a/b towards pre's (faded by strength), weighted by how far it was lifted. */
export function liftLinear(pre: number[], scale: number, cap: ShadowCap | null): number[] {
  const post = [pre[0] * scale, pre[1] * scale, pre[2] * scale]
  if (!cap || scale <= CAP_LIFT_START) return post
  const t = Math.min(1, (scale - CAP_LIFT_START) / (CAP_LIFT_FULL - CAP_LIFT_START))
  const w = t * t * (3 - 2 * t)
  let [, a, b] = linearToOklab(pre[0], pre[1], pre[2])
  const [L, ap, bp] = linearToOklab(post[0], post[1], post[2])
  if (cap.strength > 0) {
    const Y = 0.2126729 * post[0] + 0.7151522 * post[1] + 0.0721750 * post[2]
    const n = cap.neutral
    const [, an, bn] = linearToOklab(n[0] * Y, n[1] * Y, n[2] * Y)
    const f = Math.pow(scale, -cap.strength)
    a = an + (a - an) * f
    b = bn + (b - bn) * f
  }
  return oklabToLinear(L, ap + (a - ap) * w, bp + (b - bp) * w)
}

// --- Dynamic range compression ---
// Maps pixel luminance into the display's actual [black, white] luminance range
// so that pure black pixels map to the display's real black level, not 0,0,0.

export function compressDynamicRange(data: Uint8ClampedArray, palette: Palette, capShadowChroma = false, shadowChromaStrength = 0): void {
  const cap: ShadowCap | null = capShadowChroma ? { strength: shadowChromaStrength, neutral: [1, 1, 1] } : null
  // Find the black and white palette entries by name
  const blackColor = palette.colors.find(c => c.name === 'black') ?? palette.colors[0]
  const whiteColor = palette.colors.find(c => c.name === 'white') ?? palette.colors[palette.colors.length - 1]

  const blackY = rec709Luminance(...blackColor.measured)
  const whiteY = rec709Luminance(...whiteColor.measured)
  const range = whiteY - blackY

  for (let i = 0; i < data.length; i += 4) {
    const lr = srgbToLinear(data[i])
    const lg = srgbToLinear(data[i + 1])
    const lb = srgbToLinear(data[i + 2])

    const Y = 0.2126729 * lr + 0.7151522 * lg + 0.0721750 * lb
    if (Y < 1e-6) continue

    const newY = blackY + Y * range
    const scale = newY / Y

    const out = liftLinear([lr, lg, lb], scale, cap)
    data[i]     = linearToSrgb(out[0])
    data[i + 1] = linearToSrgb(out[1])
    data[i + 2] = linearToSrgb(out[2])
  }
}

// --- Panel white point mapping ---
// Alternative to plain compressDynamicRange (settings.drcMode === 'whitepoint'). compressDynamicRange only
// scales brightness and keeps the source's colour balance, so pure white becomes a *neutral* grey at the
// panel's white luminance — a colour the panel can't show when its white is tinted (measured Spectra 6
// whites are slightly green), which DBS then fakes with dots of other colours (a pink cast on white).
// Here the colour balance is first adapted to the panel's white (Bradford chromatic adaptation from D65 to
// the panel white's chromaticity), then brightness is compressed exactly as compressDynamicRange does.
// Source white lands exactly on the panel's measured white; greys keep the panel white's tint.
// The panel's *black* point is deliberately not mapped: black point compensation adds the panel black's
// (purplish) tint to every colour and visibly desaturates dark saturated colours (hair chroma 0.095 → 0.074
// on the test illustration), while the brightness-only scaling keeps them saturated.
// Runs after tone mapping (see applyAdjustments) so the curve can't dim white.

type Mat3 = number[][]
const BRADFORD: Mat3 = [[0.8951, 0.2664, -0.1614], [-0.7502, 1.7135, 0.0367], [0.0389, -0.0685, 1.0296]]
const RGB_TO_XYZ: Mat3 = [[0.4124564, 0.3575761, 0.1804375], [0.2126729, 0.7151522, 0.0721750], [0.0193339, 0.1191920, 0.9503041]]

const mul3 = (a: Mat3, b: Mat3): Mat3 => a.map(row => [0, 1, 2].map(j => row[0] * b[0][j] + row[1] * b[1][j] + row[2] * b[2][j]))
const apply3 = (m: Mat3, v: number[]) => m.map(row => row[0] * v[0] + row[1] * v[1] + row[2] * v[2])
function inv3(m: Mat3): Mat3 {
  const [[a, b, c], [d, e, f], [g, h, i]] = m
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g
  const det = a * A + b * B + c * C
  return [
    [A / det, -(b * i - c * h) / det, (b * f - c * e) / det],
    [B / det, (a * i - c * g) / det, -(a * f - c * d) / det],
    [C / det, -(a * h - b * g) / det, (a * e - b * d) / det],
  ]
}

/** Chromatic adaptation (linear RGB matrix) from D65 white to the panel white's chromaticity, at Y = 1. */
export function panelWhiteAdaptation(palette: Palette): Mat3 {
  const whiteColor = palette.colors.find(c => c.name === 'white') ?? palette.colors[palette.colors.length - 1]
  const wl = whiteColor.measured.map(srgbToLinear)
  const Yw = 0.2126729 * wl[0] + 0.7151522 * wl[1] + 0.0721750 * wl[2]
  const toLms = mul3(BRADFORD, RGB_TO_XYZ)
  const ls = apply3(toLms, [1, 1, 1])
  const lw = apply3(toLms, wl.map(v => v / Yw))
  const diag: Mat3 = [0, 1, 2].map(i => [0, 1, 2].map(j => (i === j ? lw[i] / ls[i] : 0)))
  return mul3(inv3(toLms), mul3(diag, toLms))
}

export function mapToPanelWhitePoint(data: Uint8ClampedArray, palette: Palette, capShadowChroma = false, shadowChromaStrength = 0): void {
  const A = panelWhiteAdaptation(palette)
  // The mode's neutral: a source grey after adaptation, i.e. the panel white's tint (Y = 1 by construction)
  const cap: ShadowCap | null = capShadowChroma ? { strength: shadowChromaStrength, neutral: apply3(A, [1, 1, 1]) } : null
  // Brightness compression as in compressDynamicRange, but on the adapted float values: the adapted white
  // exceeds 1.0 in some channels before compression, so an 8-bit round-trip in between would clip its hue.
  const blackColor = palette.colors.find(c => c.name === 'black') ?? palette.colors[0]
  const whiteColor = palette.colors.find(c => c.name === 'white') ?? palette.colors[palette.colors.length - 1]
  const blackY = rec709Luminance(...blackColor.measured)
  const range = rec709Luminance(...whiteColor.measured) - blackY
  const cache = new Map<number, number>()
  for (let i = 0; i < data.length; i += 4) {
    const key = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2]
    let v = cache.get(key)
    if (v === undefined) {
      const o = apply3(A, [srgbToLinear(data[i]), srgbToLinear(data[i + 1]), srgbToLinear(data[i + 2])])
      const Y = 0.2126729 * o[0] + 0.7151522 * o[1] + 0.0721750 * o[2]
      const scale = Y < 1e-6 ? 0 : (blackY + Y * range) / Y
      // The cap compares against the adapted colour, so greys keep the panel white's tint (no pink cast)
      const p = liftLinear(o, scale, cap)
      v = (linearToSrgb(p[0]) << 16) | (linearToSrgb(p[1]) << 8) | linearToSrgb(p[2])
      cache.set(key, v)
    }
    data[i] = v >> 16; data[i + 1] = (v >> 8) & 255; data[i + 2] = v & 255
  }
}

// --- Highlight lift (DBS refine target only) ---
// Near-white colours usually land below the panel's white after DRC + tone mapping, and DBS — which
// mixes in linear light, as the eye does — reproduces that faithfully with a sprinkling of dark dots,
// making light areas look dim and noisy (error diffusion in OKLab overshoots towards white instead).
// This knee blends colours in the top of the panel's lightness range towards the panel's measured
// white, in OKLab: lightness rises and faint tints fade together, like printing near-white as paper
// white. Only near-whites are affected: colours below HIGHLIGHT_KNEE of the black→white OKLab L range,
// and clearly coloured ones, are untouched, so light colours with a real tint (skin, a pale blue sky, a
// sunlit green hill) keep their colour. `tintTolerance` is the OKLab chroma at which the lift has faded out
// completely; it starts fading at 60% of that. Whites are ~0.000, faintly tinted off-whites ~0.01, while
// skin (~0.04) and pale blues (~0.03) need to stay above the tolerance.

export const HIGHLIGHT_KNEE = 0.65
export const HIGHLIGHT_TINT_TOLERANCE = 0.025

// The tint is measured against what a *neutral* source colour becomes in the DRC mode (`whiteTintedGreys`):
// plain grey in brightness-only mode, and in white point mode a scaled-down copy of the panel's white — whose
// OKLab a/b scale with L, so the neutral at lightness L is (aw, bw)·L/Lw. Measuring absolute chroma instead
// made the gate treat every near-white as tinted on a panel with a tinted white: guysie 7.09" white has
// chroma 0.022, inside the 0.015–0.025 fade, so neutral greys (0.020) were barely lifted and a faintly cool
// off-white (0.026, but 0.005 from the panel's white) not at all, while cream (0.012) was.
/** One highlight lift's constants: the panel's black/white in OKLab and the tint gate. */
export interface HighlightLift { strength: number; lo: number; hi: number; Lb: number; Lw: number; aw: number; bw: number; whiteTintedGreys: boolean }

export function makeHighlightLift(palette: Palette, strength: number, tintTolerance = HIGHLIGHT_TINT_TOLERANCE, whiteTintedGreys = false): HighlightLift {
  const hi = Math.max(tintTolerance, 1e-4), lo = 0.6 * hi
  const labs = palette.colors.map(c => ({ c, L: rgbToOklab(...c.measured)[0] })).sort((a, b) => a.L - b.L)
  const Lb = labs[0].L
  const white = labs[labs.length - 1]
  const [Lw, aw, bw] = rgbToOklab(...white.c.measured)
  return { strength, lo, hi, Lb, Lw, aw, bw, whiteTintedGreys }
}

/** How far (0–1) the OKLab colour is blended towards the panel's white. */
export function highlightLiftWeight(h: HighlightLift, L: number, a: number, b: number): number {
  const t = Math.min(1, Math.max(0, ((L - h.Lb) / (h.Lw - h.Lb) - HIGHLIGHT_KNEE) / (1 - HIGHLIGHT_KNEE)))
  const k = h.whiteTintedGreys ? L / h.Lw : 0
  const c = Math.min(1, Math.max(0, (Math.hypot(a - h.aw * k, b - h.bw * k) - h.lo) / (h.hi - h.lo)))
  return h.strength * t * t * (3 - 2 * t) * (1 - c * c * (3 - 2 * c))
}

export function applyHighlightLift(data: Uint8ClampedArray, palette: Palette, strength: number, tintTolerance = HIGHLIGHT_TINT_TOLERANCE, whiteTintedGreys = false): void {
  if (strength <= 0) return
  const h = makeHighlightLift(palette, strength, tintTolerance, whiteTintedGreys)
  const { Lw, aw, bw } = h
  const cache = new Map<number, number>()
  for (let i = 0; i < data.length; i += 4) {
    const key = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2]
    let v = cache.get(key)
    if (v === undefined) {
      const [L, a, b] = rgbToOklab(data[i], data[i + 1], data[i + 2])
      const u = highlightLiftWeight(h, L, a, b)
      if (u <= 0) {
        v = key
      } else {
        const [r, g, bl] = oklabToRgb(L + (Lw - L) * u, a + (aw - a) * u, b + (bw - b) * u)
        v = (r << 16) | (g << 8) | bl
      }
      cache.set(key, v)
    }
    data[i] = v >> 16; data[i + 1] = (v >> 8) & 255; data[i + 2] = v & 255
  }
}

// --- Tone mapping ---

function applyContrast(v: number, contrast: number): number {
  return Math.min(255, Math.max(0, Math.round((v - 128) * contrast + 128)))
}

// Parametric S-curve: compresses highlights, lifts shadows, strength controls blend
function sCurve(v: number, strength: number, shadowBoost: number, highlightCompress: number, midpoint: number): number {
  const t = v / 255

  // Shadows: lift
  const shadow = t < midpoint
    ? t + shadowBoost * Math.pow(1 - t / midpoint, 2) * midpoint
    : t

  // Highlights: compress
  const highlight = shadow > midpoint
    ? midpoint + Math.pow((shadow - midpoint) / (1 - midpoint), highlightCompress) * (1 - midpoint)
    : shadow

  // Blend between identity and shaped curve by strength
  const result = t * (1 - strength) + highlight * strength
  return Math.min(255, Math.max(0, Math.round(result * 255)))
}

export function applyToneMapping(data: Uint8ClampedArray, s: ProcessingSettings): void {
  if (s.toneMode === 'contrast') {
    for (let i = 0; i < data.length; i += 4) {
      data[i]     = applyContrast(data[i],     s.contrast)
      data[i + 1] = applyContrast(data[i + 1], s.contrast)
      data[i + 2] = applyContrast(data[i + 2], s.contrast)
    }
  } else {
    for (let i = 0; i < data.length; i += 4) {
      data[i]     = sCurve(data[i],     s.strength, s.shadowBoost, s.highlightCompress, s.midpoint)
      data[i + 1] = sCurve(data[i + 1], s.strength, s.shadowBoost, s.highlightCompress, s.midpoint)
      data[i + 2] = sCurve(data[i + 2], s.strength, s.shadowBoost, s.highlightCompress, s.midpoint)
    }
  }
}

// --- Saturation (HSL) ---

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255, gn = g / 255, bn = b / 255
  const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn)
  const l = (max + min) / 2
  if (max === min) return [0, 0, l]
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h = 0
  if (max === rn)      h = (gn - bn) / d + (gn < bn ? 6 : 0)
  else if (max === gn) h = (bn - rn) / d + 2
  else                 h = (rn - gn) / d + 4
  return [h / 6, s, l]
}

function hue2rgb(p: number, q: number, t: number): number {
  if (t < 0) t += 1
  if (t > 1) t -= 1
  if (t < 1/6) return p + (q - p) * 6 * t
  if (t < 1/2) return q
  if (t < 2/3) return p + (q - p) * (2/3 - t) * 6
  return p
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  if (s === 0) {
    const v = Math.round(l * 255)
    return [v, v, v]
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s
  const p = 2 * l - q
  return [
    Math.round(hue2rgb(p, q, h + 1/3) * 255),
    Math.round(hue2rgb(p, q, h) * 255),
    Math.round(hue2rgb(p, q, h - 1/3) * 255),
  ]
}

export function applySaturation(data: Uint8ClampedArray, saturation: number): void {
  for (let i = 0; i < data.length; i += 4) {
    const [h, s, l] = rgbToHsl(data[i], data[i + 1], data[i + 2])
    const [r, g, b] = hslToRgb(h, Math.min(1, s * saturation), l)
    data[i] = r; data[i + 1] = g; data[i + 2] = b
  }
}

export function applyHueSatBands(data: Uint8ClampedArray, bands: readonly number[]): void {
  for (let i = 0; i < data.length; i += 4) {
    const [h, s, l] = rgbToHsl(data[i], data[i + 1], data[i + 2])
    if (s === 0) continue
    const hDeg = h * 360
    const bandIdx = Math.floor(hDeg / 60) % 6
    const nextBand = (bandIdx + 1) % 6
    const t = (hDeg % 60) / 60
    const multiplier = (1 - t) * bands[bandIdx] + t * bands[nextBand]
    const [r, g, b] = hslToRgb(h, Math.min(1, s * multiplier), l)
    data[i] = r; data[i + 1] = g; data[i + 2] = b
  }
}

// --- Exposure ---

export function applyExposure(data: Uint8ClampedArray, exposure: number): void {
  for (let i = 0; i < data.length; i += 4) {
    data[i]     = Math.min(255, Math.round(data[i]     * exposure))
    data[i + 1] = Math.min(255, Math.round(data[i + 1] * exposure))
    data[i + 2] = Math.min(255, Math.round(data[i + 2] * exposure))
  }
}

export function applyChannelGains(data: Uint8ClampedArray, redGain: number, greenGain: number, blueGain: number): void {
  for (let i = 0; i < data.length; i += 4) {
    data[i]     = Math.min(255, Math.round(data[i]     * redGain))
    data[i + 1] = Math.min(255, Math.round(data[i + 1] * greenGain))
    data[i + 2] = Math.min(255, Math.round(data[i + 2] * blueGain))
  }
}

// --- Clarity (midtone-weighted unsharp mask) ---
// Sharpens or softens the image before dithering. The effect is weighted by
// 4·L·(1−L), peaking at 50% grey and fading to zero at pure black/white, so
// quantised shadows/highlights are unaffected while midtone edges are enhanced.

// Two-pass separable box blur. Returns a new Float32Array (n*4, RGBA stride) of blurred RGB values.
// Alpha channel is left as 0; only R/G/B are meaningful.
export function boxBlur(data: Uint8ClampedArray, width: number, height: number, radius: number): Float32Array {
  const n = width * height
  const r = Math.max(1, Math.round(radius))
  const tmp = new Float32Array(n * 3)
  const out = new Float32Array(n * 4)

  // Horizontal pass: data (stride 4) → tmp (stride 3)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sr = 0, sg = 0, sb = 0, count = 0
      for (let dx = -r; dx <= r; dx++) {
        const nx = Math.min(width - 1, Math.max(0, x + dx))
        const i = (y * width + nx) * 4
        sr += data[i]; sg += data[i + 1]; sb += data[i + 2]; count++
      }
      const t = (y * width + x) * 3
      tmp[t] = sr / count; tmp[t + 1] = sg / count; tmp[t + 2] = sb / count
    }
  }

  // Vertical pass: tmp (stride 3) → out (stride 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sr = 0, sg = 0, sb = 0, count = 0
      for (let dy = -r; dy <= r; dy++) {
        const ny = Math.min(height - 1, Math.max(0, y + dy))
        const t = (ny * width + x) * 3
        sr += tmp[t]; sg += tmp[t + 1]; sb += tmp[t + 2]; count++
      }
      const b = (y * width + x) * 4
      out[b] = sr / count; out[b + 1] = sg / count; out[b + 2] = sb / count
    }
  }

  return out
}

export function applyClarity(data: Uint8ClampedArray, width: number, height: number, amount: number, radius = 2): void {
  if (amount === 0) return

  const n = width * height
  const r = Math.max(1, Math.min(4, Math.round(radius)))
  const blurred = boxBlur(data, width, height, r)

  // Apply unsharp mask with midtone weighting
  for (let i = 0; i < n; i++) {
    const pi = i * 4
    const bi = i * 4
    const origR = data[pi], origG = data[pi + 1], origB = data[pi + 2]
    const L = rec709Luminance(origR / 255, origG / 255, origB / 255)
    const midtoneWeight = 4 * L * (1 - L)
    const blend = amount * midtoneWeight
    data[pi]     = Math.min(255, Math.max(0, Math.round(origR + (origR - blurred[bi])     * blend)))
    data[pi + 1] = Math.min(255, Math.max(0, Math.round(origG + (origG - blurred[bi + 1]) * blend)))
    data[pi + 2] = Math.min(255, Math.max(0, Math.round(origB + (origB - blurred[bi + 2]) * blend)))
  }
}
