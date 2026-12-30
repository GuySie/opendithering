import type { Palette, PanelMapSettings } from '../types'
import { rec709Luminance, linearToOklab, oklabToLinear, rgbToOklab } from './colorspace'
import { linearToSrgb8 } from './edit'
import { liftLinear, panelWhiteAdaptation, makeHighlightLift, highlightLiftWeight, CAP_LIFT_START, HIGHLIGHT_KNEE } from './tone'
import type { ShadowCap } from './tone'
import { applyGamutMapping, buildGamut } from './gamut'

/** How much of a mapped photo the panel can't show (null for palettes without a colour gamut: BW, greys). */
export interface GamutStats {
  /** Share of pixels (0–1) whose colour is outside the panel's gamut after white point, range and lift */
  outside: number
  /** Mean OKLab ΔE×100 those pixels are moved by to get inside */
  meanShift: number
  /** The largest such move */
  maxShift: number
}

// DBS route, stage 2: fit the edited photo (float linear RGB, 3 values per pixel) to the panel and return
// the 8-bit target that the draft dither and DBS both aim for. One pass in float, rounded once:
//
//   1. white point + range compression (the same maths as mapToPanelWhitePoint / compressDynamicRange,
//      with the shadow chroma cap), or nothing for images already prepared for the panel
//   2. highlight lift: near-whites towards the panel's white (part of the target here, so the draft and
//      the left "Panel target" view show it too; in the Quick-era code it only changed DBS's own copy)
//   3. gamut mapping, last, so nothing after it can push a colour back out of the panel's gamut
//
// The edit stage before this never needs to know the panel; nothing after this changes tone or colour.

const LR = 0.2126729, LG = 0.7151522, LB = 0.0721750

/** `stats.gamut` is filled in when a `stats` object is passed (also when gamut mapping is switched off). */
export function applyPanelMapping(lin: Float32Array, width: number, height: number, palette: Palette, s: PanelMapSettings,
  stats?: { gamut: GamutStats | null }): ImageData {
  const out = new ImageData(width, height), d = out.data
  const blackColor = palette.colors.find(c => c.name === 'black') ?? palette.colors[0]
  const whiteColor = palette.colors.find(c => c.name === 'white') ?? palette.colors[palette.colors.length - 1]
  const blackY = rec709Luminance(...blackColor.measured)
  const range = rec709Luminance(...whiteColor.measured) - blackY

  const whitepoint = s.mapping === 'whitepoint'
  const A = whitepoint ? panelWhiteAdaptation(palette) : null
  const neutral = A ? A.map(row => row[0] + row[1] + row[2]) : [1, 1, 1]
  const cap: ShadowCap | null = s.capShadowChroma ? { strength: s.shadowChromaStrength, neutral } : null
  const lift = s.mapping !== 'off' && s.highlightLift > 0
    ? makeHighlightLift(palette, s.highlightLift, s.liftTolerance, whitepoint) : null

  // The highlight lift only touches the top of the panel's lightness range; skip the OKLab round trip for
  // everything clearly below its knee (OKLab L is within a few percent of ∛Y for any colour that light)
  const liftFromY = lift ? Math.pow(0.85 * (lift.Lb + HIGHLIGHT_KNEE * (lift.Lw - lift.Lb)), 3) : Infinity
  const off = s.mapping === 'off'
  const a00 = A ? A[0][0] : 1, a01 = A ? A[0][1] : 0, a02 = A ? A[0][2] : 0
  const a10 = A ? A[1][0] : 0, a11 = A ? A[1][1] : 1, a12 = A ? A[1][2] : 0
  const a20 = A ? A[2][0] : 0, a21 = A ? A[2][1] : 0, a22 = A ? A[2][2] : 1

  for (let i = 0, j = 0; j < lin.length; i += 4, j += 3) {
    let r = lin[j], g = lin[j + 1], b = lin[j + 2]
    if (!off) {
      if (A) {
        const r0 = r, g0 = g
        r = a00 * r0 + a01 * g0 + a02 * b; g = a10 * r0 + a11 * g0 + a12 * b; b = a20 * r0 + a21 * g0 + a22 * b
      }
      const Y = LR * r + LG * g + LB * b
      if (Y >= 1e-6) {
        const newY = blackY + Y * range, scale = newY / Y
        if (cap && scale > CAP_LIFT_START) {
          const p = liftLinear([r, g, b], scale, cap)
          r = p[0]; g = p[1]; b = p[2]
        } else {
          r *= scale; g *= scale; b *= scale
        }
        if (newY > liftFromY && lift) {
          const [L, la, lb] = linearToOklab(r, g, b)
          const u = highlightLiftWeight(lift, L, la, lb)
          if (u > 0) {
            const p = oklabToLinear(L + (lift.Lw - L) * u, la + (lift.aw - la) * u, lb + (lift.bw - lb) * u)
            r = p[0]; g = p[1]; b = p[2]
          }
        }
      } else if (A) {
        // Exact black is left alone in both modes, as in the Quick route's mapping
        r = 0; g = 0; b = 0
      }
    }
    d[i] = linearToSrgb8(r); d[i + 1] = linearToSrgb8(g); d[i + 2] = linearToSrgb8(b); d[i + 3] = 255
  }

  if (stats) {
    const mapped = new Uint8ClampedArray(d)
    applyGamutMapping(mapped, palette, 0.5, 'nearest')
    stats.gamut = buildGamut(palette) ? gamutStats(d, mapped) : null
    if (s.gamutMapping) d.set(mapped)
  } else if (s.gamutMapping) {
    applyGamutMapping(d, palette, 0.5, 'nearest')
  }
  return out
}

/** Compare an image before and after gamut mapping: mapping only moves colours that were outside. */
function gamutStats(before: Uint8ClampedArray, after: Uint8ClampedArray): GamutStats {
  const shifts = new Map<number, number>() // per colour that moved: OKLab ΔE×100
  let outside = 0, sum = 0, max = 0
  for (let i = 0; i < before.length; i += 4) {
    if (before[i] === after[i] && before[i + 1] === after[i + 1] && before[i + 2] === after[i + 2]) continue
    const key = (before[i] << 16) | (before[i + 1] << 8) | before[i + 2]
    let dE = shifts.get(key)
    if (dE === undefined) {
      const p = rgbToOklab(before[i], before[i + 1], before[i + 2]), q = rgbToOklab(after[i], after[i + 1], after[i + 2])
      dE = 100 * Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2])
      shifts.set(key, dE)
    }
    outside++; sum += dE
    if (dE > max) max = dE
  }
  const n = before.length / 4
  return { outside: outside / n, meanShift: outside ? sum / outside : 0, maxShift: max }
}
