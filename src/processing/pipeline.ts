import type { ProcessingSettings, Palette, ResizeMode, EditSettings, PanelMapSettings } from '../types'
import { PRE_DBS_PRESET } from '../types'
import { imageToLinear, linearToImage, applyEdit, isNeutralEdit } from './edit'
import { applyPanelMapping } from './panelmap'
import type { GamutStats } from './panelmap'
import { resizeImage } from './resize'
import { compressDynamicRange, applyToneMapping, applySaturation, applyHueSatBands, applyExposure, applyChannelGains, applyClarity, mapToPanelWhitePoint } from './tone'
import { getAlgorithm } from '../dithering/index'
import { applyGamutMapping } from './gamut'

export interface PipelineInput {
  source: HTMLImageElement | ImageBitmap
  srcWidth: number
  srcHeight: number
  dstWidth: number
  dstHeight: number
  resizeMode: ResizeMode
  cropOffsetX?: number // 0–1, position within overflow for cover/none modes; default 0.5 (centered)
  cropOffsetY?: number
  palette: Palette
  settings: ProcessingSettings
}

export interface PipelineResult {
  /** Dithered image with measured palette colors (for preview — realistic device appearance) */
  measured: ImageData
  /** Dithered image with ideal palette colors (for export — correct for firmware) */
  ideal: ImageData
  /** The adjusted image just before dithering (input to the dithering step, and the DBS refine target) */
  target: ImageData
}

export function runPipeline(input: PipelineInput): PipelineResult {
  const { source, srcWidth, srcHeight, dstWidth, dstHeight, resizeMode, cropOffsetX, cropOffsetY, palette, settings } = input

  // 1. Resize
  const resized = resizeImage(source, srcWidth, srcHeight, dstWidth, dstHeight, resizeMode, cropOffsetX, cropOffsetY)

  // 1.5–6. Tone and colour adjustments
  applyAdjustments(resized, palette, settings)
  const target = new ImageData(new Uint8ClampedArray(resized.data), resized.width, resized.height)

  // 8. Dithering — produces output with measured palette colors
  const measured = ditherStep(resized, palette, settings)

  // 9. Palette swap: measured → ideal (for export)
  const ideal = swapToIdeal(measured, palette)

  return { measured, ideal, target }
}

// ── DBS route ────────────────────────────────────────────────────────────
// Edit (the user's taste, on the full-range photo) → Panel mapping (automatic, from the calibration) →
// one target. A fast error-diffusion draft of that target is the live preview and DBS's starting point.

/**
 * The draft's dithering: Floyd-Steinberg in OKLab (only the dithering fields are read). Pre-DBS used Dizzy,
 * which takes about four times as long per update; DBS ends in the same place from either.
 */
export const DBS_DRAFT_SETTINGS: ProcessingSettings = { ...PRE_DBS_PRESET, ditherAlgorithm: 'floyd-steinberg' }

export interface DbsPipelineInput extends Omit<PipelineInput, 'settings'> {
  edit: EditSettings
  panelMap: PanelMapSettings
}

export interface DbsPipelineResult extends PipelineResult {
  /** The photo after the user's edit, before panel mapping (what the result should look like, panel aside) */
  edited: ImageData
}

/** The edited photo, the panel target, and how much of the photo is outside the panel's gamut. */
export interface DbsTarget { edited: ImageData; target: ImageData; gamut: GamutStats | null }

/** Stages 1 and 2 on an already resized image: the edited photo and the panel target. No canvas needed. */
export function buildDbsTarget(resized: ImageData, palette: Palette, edit: EditSettings, panelMap: PanelMapSettings): DbsTarget {
  const lin = imageToLinear(resized)
  let edited = resized
  if (!isNeutralEdit(edit)) {
    applyEdit(lin, resized.width, resized.height, edit)
    edited = linearToImage(lin, resized.width, resized.height)
  }
  const stats: { gamut: GamutStats | null } = { gamut: null }
  const target = applyPanelMapping(lin, resized.width, resized.height, palette, panelMap, stats)
  return { edited, target, gamut: stats.gamut }
}

/** Resize, then stages 1 and 2: fast (no dithering), so the app can show the edit before the draft is ready. */
export function prepareDbs(input: DbsPipelineInput): DbsTarget {
  const { source, srcWidth, srcHeight, dstWidth, dstHeight, resizeMode, cropOffsetX, cropOffsetY, palette, edit, panelMap } = input
  const resized = resizeImage(source, srcWidth, srcHeight, dstWidth, dstHeight, resizeMode, cropOffsetX, cropOffsetY)
  return buildDbsTarget(resized, palette, edit, panelMap)
}

/** The draft: an error-diffusion dither of the panel target, the live preview and DBS's starting point. */
export function draftDbs(target: ImageData, palette: Palette): { measured: ImageData; ideal: ImageData } {
  const measured = ditherStep(new ImageData(new Uint8ClampedArray(target.data), target.width, target.height), palette, DBS_DRAFT_SETTINGS)
  return { measured, ideal: swapToIdeal(measured, palette) }
}

export function runDbsPipeline(input: DbsPipelineInput): DbsPipelineResult {
  const { edited, target } = prepareDbs(input)
  return { ...draftDbs(target, input.palette), target, edited }
}

/** Step 8: dither the adjusted image with the selected algorithm (handles Expand palette). */
export function ditherStep(img: ImageData, palette: Palette, settings: ProcessingSettings): ImageData {
  const algorithm = getAlgorithm(settings.ditherAlgorithm)

  // Optionally expand the palette with pure primaries for wider gamut snap-points.
  // The primaries are internal snap-points only: after dithering we remap any pixel
  // that landed on a primary back to the nearest original palette measured color so
  // that preview and export are unaffected by the expansion.
  const workingPalette = settings.expandPalette ? expandWithPrimaries(palette) : palette

  let measured = algorithm.dither(img, workingPalette, settings.errorSpace, settings.distSpace, settings.ditherStrength, settings.localVarianceDetection, {
    serpentine:          settings.serpentine           ? 1 : 0,
    knoxAlpha:           settings.knoxAlpha           ?? 0.5,
    knoxFringe:          settings.knoxFringe           ?? 0.04,
    knoxEdgeSensitivity: settings.knoxEdgeSensitivity  ?? 4.0,
    riemersmaQueueSize:  settings.riemersmaQueueSize   ?? 16,
    dizzyDiagonalWeight: settings.dizzyDiagonalWeight  ?? 0.1,
  })

  if (workingPalette !== palette) {
    measured = remapToOriginalPalette(measured, palette)
  }

  return measured
}

/**
 * Steps 1.5–6.5 of the pipeline (clarity, DRC, tone mapping, saturation + hue bands, exposure,
 * channel gains, gamut mapping), applied in place. Exported so DBS refine and the benchmark can rebuild the
 * exact pre-dither target without going through resize.
 */
export function applyAdjustments(img: ImageData, palette: Palette, settings: ProcessingSettings): void {
  // 1.5 Clarity (midtone-weighted unsharp mask)
  if (settings.clarity !== 0) {
    applyClarity(img.data, img.width, img.height, settings.clarity, settings.clarityRadius)
  }

  if (settings.compressDynamicRange && settings.drcMode === 'whitepoint') {
    // 2–3 (white point mode): tone curve on the full-range source first, so it can't dim white (255 stays
    // 255), then adapt the colour balance to the panel's white and compress brightness into its range
    applyToneMapping(img.data, settings)
    mapToPanelWhitePoint(img.data, palette, settings.capShadowChroma, settings.shadowChromaStrength)
  } else {
    // 2. Dynamic range compression
    if (settings.compressDynamicRange) {
      compressDynamicRange(img.data, palette, settings.capShadowChroma, settings.shadowChromaStrength)
    }

    // 3. Tone mapping
    applyToneMapping(img.data, settings)
  }

  // 4. Saturation
  applySaturation(img.data, settings.saturation)
  if (settings.hueSatBands.some(v => v !== 1)) applyHueSatBands(img.data, settings.hueSatBands)

  // 5. Exposure
  applyExposure(img.data, settings.exposure)

  // 6. Channel gains (color grading)
  applyChannelGains(img.data, settings.redGain, settings.greenGain, settings.blueGain)

  // 6.5 Gamut mapping — pull colours the panel can't reproduce onto its gamut boundary
  if (settings.gamutMapping) applyGamutMapping(img.data, palette, settings.gamutMappingBalance, settings.gamutMappingMethod)
}

const PURE_PRIMARIES: [number, number, number][] = [
  [0, 0, 0],
  [255, 255, 255],
  [255, 0, 0],
  [0, 255, 0],
  [0, 0, 255],
  [255, 255, 0],
]

function expandWithPrimaries(palette: Palette): Palette {
  const extras = PURE_PRIMARIES
    .filter(rgb => !palette.colors.some(c => c.measured[0] === rgb[0] && c.measured[1] === rgb[1] && c.measured[2] === rgb[2]))
    .map(rgb => ({ name: `primary-${rgb.join('-')}`, measured: rgb as [number, number, number], ideal: rgb as [number, number, number] }))
  if (extras.length === 0) return palette
  return { ...palette, colors: [...palette.colors, ...extras] }
}

function remapToOriginalPalette(dithered: ImageData, originalPalette: Palette): ImageData {
  const originalKeys = new Set(originalPalette.colors.map(c =>
    (c.measured[0] << 16) | (c.measured[1] << 8) | c.measured[2]
  ))

  // For each primary not already in the original palette, find its nearest original measured color
  const remapTable = new Map<number, [number, number, number]>()
  for (const rgb of PURE_PRIMARIES) {
    const key = (rgb[0] << 16) | (rgb[1] << 8) | rgb[2]
    if (originalKeys.has(key)) continue
    let bestColor = originalPalette.colors[0].measured
    let bestDist = Infinity
    for (const c of originalPalette.colors) {
      const dr = rgb[0] - c.measured[0], dg = rgb[1] - c.measured[1], db = rgb[2] - c.measured[2]
      const d = dr * dr + dg * dg + db * db
      if (d < bestDist) { bestDist = d; bestColor = c.measured }
    }
    remapTable.set(key, bestColor)
  }

  if (remapTable.size === 0) return dithered

  const out = new ImageData(dithered.width, dithered.height)
  for (let i = 0; i < dithered.data.length; i += 4) {
    const key = (dithered.data[i] << 16) | (dithered.data[i + 1] << 8) | dithered.data[i + 2]
    const remap = remapTable.get(key)
    if (remap) {
      out.data[i] = remap[0]; out.data[i + 1] = remap[1]; out.data[i + 2] = remap[2]
    } else {
      out.data[i] = dithered.data[i]; out.data[i + 1] = dithered.data[i + 1]; out.data[i + 2] = dithered.data[i + 2]
    }
    out.data[i + 3] = 255
  }
  return out
}

export function swapToIdeal(src: ImageData, palette: Palette): ImageData {
  // Build a Map from measured color key to ideal color for O(1) lookup
  const map = new Map<number, [number, number, number]>()
  for (const color of palette.colors) {
    const key = (color.measured[0] << 16) | (color.measured[1] << 8) | color.measured[2]
    map.set(key, color.ideal)
  }

  const out = new ImageData(src.width, src.height)
  for (let i = 0; i < src.data.length; i += 4) {
    const key = (src.data[i] << 16) | (src.data[i + 1] << 8) | src.data[i + 2]
    const ideal = map.get(key)
    if (ideal) {
      out.data[i] = ideal[0]; out.data[i + 1] = ideal[1]; out.data[i + 2] = ideal[2]
    } else {
      out.data[i] = src.data[i]; out.data[i + 1] = src.data[i + 1]; out.data[i + 2] = src.data[i + 2]
    }
    out.data[i + 3] = 255
  }
  return out
}
