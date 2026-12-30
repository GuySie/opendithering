import type { EditSettings } from '../types'
import { srgbToLinear, linearToSrgb, linearToOklab, oklabToLinear } from './colorspace'

// DBS route, stage 1: the user's edit of the photo. Runs on the full-range source in float linear RGB
// (n × 3), before anything panel-specific, so it can't undo the panel fit that follows: whatever comes out
// of here is what Panel mapping, the draft dither and DBS all treat as "the original". Every step keeps
// its result inside [0, 1] by its own means (roll-off, fixed end points, desaturating towards grey), never
// by a hard clip. A neutral edit is skipped entirely.
//
// Order: white balance → exposure → tone curve (brightness, contrast, shadows) → clarity → saturation.

const LR = 0.2126729, LG = 0.7151522, LB = 0.0721750

// Strengths at the ends of the sliders
const WB_TEMPERATURE = 0.5  // stops on red (+) and blue (−) at temperature 1
const WB_TINT = 0.35        // stops on green (−) at tint 1
const SHOULDER_KNEE = 0.5   // exposure > 0: linear values below this are plainly multiplied
const CONTRAST_MAX = 0.75   // share of the square S-curve at contrast ±1
const SHADOWS_MAX = 0.8     // slope change at black at shadows ±1 (< 1 keeps the curve rising)
const CURVE_N = 2048

export function isNeutralEdit(e: EditSettings): boolean {
  return e.exposure === 0 && e.brightness === 0 && e.contrast === 0 && e.shadows === 0 &&
    e.temperature === 0 && e.tint === 0 && e.saturation === 1 && e.clarity === 0
}

const SRGB_TO_LINEAR = (() => {
  const t = new Float32Array(256)
  for (let i = 0; i < 256; i++) t[i] = srgbToLinear(i)
  return t
})()

/** RGBA 8-bit sRGB → float linear RGB, 3 values per pixel. */
export function imageToLinear(img: ImageData): Float32Array {
  const n = img.width * img.height, out = new Float32Array(n * 3), d = img.data
  for (let i = 0, j = 0; i < n * 4; i += 4, j += 3) {
    out[j] = SRGB_TO_LINEAR[d[i]]; out[j + 1] = SRGB_TO_LINEAR[d[i + 1]]; out[j + 2] = SRGB_TO_LINEAR[d[i + 2]]
  }
  return out
}

// linearToSrgb() per channel costs a pow(); at 1200×1600 that is ~0.5 s per conversion. This gives the
// same 8-bit code from a table: a coarse guess, then a step or two along the exact rounding boundaries
// (SRGB_EDGE[k] = the linear value where the code turns from k to k+1).
const SRGB_EDGE = (() => {
  const t = new Float64Array(256)
  for (let k = 0; k < 255; k++) {
    const v = (k + 0.5) / 255
    t[k] = v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
  }
  t[255] = Infinity
  return t
})()
const GUESS_N = 4096
const SRGB_GUESS = (() => {
  const t = new Uint8Array(GUESS_N + 1)
  for (let i = 0; i <= GUESS_N; i++) t[i] = linearToSrgb(i / GUESS_N)
  return t
})()

/** linearToSrgb(), from tables. */
export function linearToSrgb8(x: number): number {
  if (!(x > 0)) return 0
  if (x >= 1) return 255
  let k = SRGB_GUESS[(x * GUESS_N) | 0]
  while (x >= SRGB_EDGE[k]) k++
  while (k > 0 && x < SRGB_EDGE[k - 1]) k--
  return k
}

/** Float linear RGB → opaque RGBA 8-bit sRGB. */
export function linearToImage(lin: Float32Array, width: number, height: number): ImageData {
  const out = new ImageData(width, height), d = out.data
  for (let i = 0, j = 0; j < lin.length; i += 4, j += 3) {
    d[i] = linearToSrgb8(lin[j]); d[i + 1] = linearToSrgb8(lin[j + 1]); d[i + 2] = linearToSrgb8(lin[j + 2]); d[i + 3] = 255
  }
  return out
}

/**
 * The tone curve on lightness v = ∛Y (OKLab L of a grey), as a table over [0, 1]; null when it is the
 * identity. Black and white stay where they are for every setting:
 * - brightness: a gamma, v^(2^−b)
 * - contrast: blend towards (or away from) a square S-curve around v = 0.5
 * - shadows: v + s·v·(1−v)², largest around v = ⅓ and gone by white
 */
export function toneCurve(e: Pick<EditSettings, 'brightness' | 'contrast' | 'shadows'>): Float32Array | null {
  if (e.brightness === 0 && e.contrast === 0 && e.shadows === 0) return null
  const t = new Float32Array(CURVE_N + 1)
  const gamma = Math.pow(2, -e.brightness)
  for (let i = 0; i <= CURVE_N; i++) {
    let v = Math.pow(i / CURVE_N, gamma)
    if (e.contrast !== 0) {
      const s = v < 0.5 ? 2 * v * v : 1 - 2 * (1 - v) * (1 - v)
      v += e.contrast * CONTRAST_MAX * (s - v)
    }
    if (e.shadows !== 0) v += e.shadows * SHADOWS_MAX * v * (1 - v) * (1 - v)
    t[i] = Math.min(1, Math.max(0, v))
  }
  return t
}

/**
 * Exposure above 0 stops: luminance up to the knee is multiplied as asked; above it the curve bends so
 * that the brightest possible input (gain × 1) lands exactly on 1, with matching slope at the knee.
 * White stays white and nothing clips; at gain 1 it is the identity.
 */
function shoulder(Y: number, gain: number): number {
  if (Y <= SHOULDER_KNEE) return Y
  const u = Math.min(1, (Y - SHOULDER_KNEE) / (gain - SHOULDER_KNEE))
  const s = (gain - SHOULDER_KNEE) / (1 - SHOULDER_KNEE)
  return SHOULDER_KNEE + (1 - SHOULDER_KNEE) * (1 - Math.pow(1 - u, s))
}

// A colour brightened past what its saturation allows (a channel above 1) can either keep the new
// luminance and wash out towards white, or keep its saturation and not get lighter at all. Both look wrong
// at +1 stop (orange hair turned cream; or didn't react), so the excess is split: the luminance gives up
// half of it (in the ratio's square root), the rest fades towards the grey of that luminance.
const fitted = new Float64Array(3)
function fit(r: number, g: number, b: number, Y: number): void {
  const m = Math.max(r, g, b), k = 1 / Math.sqrt(m), Y3 = Y * k
  r *= k; g *= k; b *= k
  const t = (1 - Y3) / (m * k - Y3)
  fitted[0] = Y3 + (r - Y3) * t; fitted[1] = Y3 + (g - Y3) * t; fitted[2] = Y3 + (b - Y3) * t
}

/** Box blur of one float plane (edges repeat), two passes of running sums: cost independent of the radius. */
function boxBlurPlane(src: Float32Array, w: number, h: number, r: number): Float32Array {
  const tmp = new Float32Array(src.length), out = new Float32Array(src.length), norm = 1 / (2 * r + 1)
  for (let y = 0; y < h; y++) {
    const row = y * w
    let sum = 0
    for (let dx = -r; dx <= r; dx++) sum += src[row + Math.min(w - 1, Math.max(0, dx))]
    for (let x = 0; x < w; x++) {
      tmp[row + x] = sum * norm
      sum += src[row + Math.min(w - 1, x + r + 1)] - src[row + Math.max(0, x - r)]
    }
  }
  for (let x = 0; x < w; x++) {
    let sum = 0
    for (let dy = -r; dy <= r; dy++) sum += tmp[Math.min(h - 1, Math.max(0, dy)) * w + x]
    for (let y = 0; y < h; y++) {
      out[y * w + x] = sum * norm
      sum += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x]
    }
  }
  return out
}

/** Radius of the clarity blur: 0.4% of the short side (2 px at 480, 5 at 1200), so it scales with the panel. Wider radii drew halos along the flat edges of illustrations. */
export function clarityRadius(w: number, h: number): number {
  return Math.max(2, Math.round(Math.min(w, h) / 250))
}

/**
 * Apply the edit in place to float linear RGB (3 values per pixel). `clarityPx` overrides the clarity radius,
 * for a crop of a larger image (the radius depends on the whole image's size).
 */
export function applyEdit(lin: Float32Array, width: number, height: number, e: EditSettings, clarityPx?: number): void {
  if (isNeutralEdit(e)) return
  const n = width * height

  // White balance: channel gains, normalised so a grey keeps its luminance
  let gr = Math.pow(2, WB_TEMPERATURE * e.temperature), gb = Math.pow(2, -WB_TEMPERATURE * e.temperature)
  let gg = Math.pow(2, -WB_TINT * e.tint)
  const norm = LR * gr + LG * gg + LB * gb
  const gain = Math.pow(2, e.exposure)
  gr *= gain / norm; gg *= gain / norm; gb *= gain / norm
  const curve = toneCurve(e)

  if (gr !== 1 || gg !== 1 || gb !== 1 || curve) {
    for (let j = 0; j < n * 3; j += 3) {
      let r = lin[j] * gr, g = lin[j + 1] * gg, b = lin[j + 2] * gb
      const Y = LR * r + LG * g + LB * b
      if (Y > 1e-9) {
        let Y2 = gain > 1 ? shoulder(Y, gain) : Math.min(1, Y)
        if (curve) {
          const p = Math.cbrt(Y2) * CURVE_N, i0 = Math.min(CURVE_N - 1, p | 0)
          const v = curve[i0] + (curve[i0 + 1] - curve[i0]) * (p - i0)
          Y2 = v * v * v
        }
        // Same factor on all three channels: lightness changes, hue and saturation stay
        const f = Y2 / Y
        r *= f; g *= f; b *= f
        if (Math.max(r, g, b) > 1) { fit(r, g, b, Y2); r = fitted[0]; g = fitted[1]; b = fitted[2] }
      }
      lin[j] = r; lin[j + 1] = g; lin[j + 2] = b
    }
  }

  // Clarity: unsharp mask on lightness with a wide radius, weighted 4v(1−v) so black and white are left alone
  if (e.clarity !== 0) {
    const L = new Float32Array(n)
    for (let i = 0, j = 0; i < n; i++, j += 3) L[i] = Math.cbrt(LR * lin[j] + LG * lin[j + 1] + LB * lin[j + 2])
    const r = clarityPx ?? clarityRadius(width, height)
    const blurred = boxBlurPlane(boxBlurPlane(L, width, height, r), width, height, r)
    for (let i = 0, j = 0; i < n; i++, j += 3) {
      const v = L[i]
      if (v < 1e-4) continue
      const v2 = Math.min(1, Math.max(0, v + e.clarity * 4 * v * (1 - v) * (v - blurred[i])))
      const f = (v2 * v2 * v2) / (v * v * v)
      let rr = lin[j] * f, g = lin[j + 1] * f, b = lin[j + 2] * f
      if (Math.max(rr, g, b) > 1) { fit(rr, g, b, v2 * v2 * v2); rr = fitted[0]; g = fitted[1]; b = fitted[2] }
      lin[j] = rr; lin[j + 1] = g; lin[j + 2] = b
    }
  }

  // Saturation: OKLab chroma, so lightness and hue stay; what leaves sRGB fades back towards its grey
  if (e.saturation !== 1) {
    const s = e.saturation
    for (let j = 0; j < n * 3; j += 3) {
      const [L, a, b] = linearToOklab(lin[j], lin[j + 1], lin[j + 2])
      const c = oklabToLinear(L, a * s, b * s)
      const grey = L * L * L
      let t = 1
      for (let k = 0; k < 3; k++) {
        if (c[k] > 1) t = Math.min(t, (1 - grey) / (c[k] - grey))
        else if (c[k] < 0) t = Math.min(t, grey / (grey - c[k]))
      }
      lin[j] = grey + (c[0] - grey) * t; lin[j + 1] = grey + (c[1] - grey) * t; lin[j + 2] = grey + (c[2] - grey) * t
    }
  }
}
