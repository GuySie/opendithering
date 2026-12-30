export interface PaletteColor {
  name: string
  measured: [number, number, number] // sRGB as seen on physical device
  measuredLab?: [number, number, number] // original instrument L*a*b* (D65/2°, absolute); when present, the registry derives `measured` from it
  ideal: [number, number, number]     // sRGB the firmware expects
}

export interface Palette {
  id: string
  name: string
  colors: PaletteColor[]
  /** How this panel's inks really mix, measured (CLAUDE.md "Panel mixing measurements"); used by DBS refine. */
  mixing?: PaletteMixing
}

/**
 * Measured ink interaction: a pixel's XYZ light is multiplied by exp(−k) for every directly adjacent
 * (4-neighbour) pixel of a different ink, with k specific to the ink pair and channel (negative = lighter).
 * Keys are unordered pairs of palette colour names, "a/b".
 */
export interface PaletteMixing {
  neighbourAttenuation: Record<string, [number, number, number]>
  source: string
}

export interface PaletteGroup {
  id: string       // e.g. 'spectra6'
  name: string     // e.g. 'Spectra 6 (6-color)' — used in Custom palette-type picker
  variants: Palette[]  // index 0 = default measured variant; ideal appended by registry
}

export interface DisplayPreset {
  id: string
  name: string
  manufacturer: string
  width: number
  height: number
  paletteGroupId: string
  paletteVariantId?: string  // calibration to select with this preset; default: the group's first variant
  rawFormat?: 'el285tw2'     // panel-native .bin export offered for this preset (src/export/el285tw2.ts)
  quarterTurn?: 90 | 270     // Rotation used when the image's orientation isn't the panel's; default 270
  diagonalInches?: number  // physical screen diagonal; used to derive PPI for DBS refine
}

export type ResizeMode = 'cover' | 'contain' | 'stretch' | 'none'
export type ToneMode = 'contrast' | 'scurve'
export type DrcMode = 'luminance' | 'whitepoint'
export type ColorSpace = 'rgb' | 'cielab' | 'oklab' | 'oklab-chroma'

export interface ProcessingSettings {
  exposure: number              // 0.5–2.0, default 1.0
  saturation: number            // 0.5–2.0, default 1.0
  compressDynamicRange: boolean // default true
  drcMode: DrcMode              // 'luminance' = scale brightness only (default); 'whitepoint' = adapt colour balance to the panel's measured white first, so source white lands exactly on it (tone curve runs first)
  capShadowChroma: boolean      // default false (true in Pre-DBS); where DRC brightens (near-blacks), keep the pre-lift OKLab a/b so the lift can't add colour
  shadowChromaStrength: number  // 0–1, default 0.25; with the cap, fade lifted colours further towards the mode's neutral by scale^(−strength)
  toneMode: ToneMode
  contrast: number              // 0.5–2.0 (contrast mode)
  strength: number              // 0.0–1.0 (scurve mode)
  shadowBoost: number           // 0.0–1.0 (scurve mode)
  highlightCompress: number     // 0.5–5.0 (scurve mode)
  midpoint: number              // 0.3–0.7 (scurve mode)
  errorSpace: ColorSpace
  distSpace: ColorSpace
  ditherStrength: number         // 0.0–1.0, how much error is forwarded
  localVarianceDetection: boolean // reduce diffusion strength in flat areas
  expandPalette: boolean         // append pure primaries to working palette
  redGain: number                // 0.5–2.0, per-channel color grading
  greenGain: number              // 0.5–2.0
  blueGain: number               // 0.5–2.0
  ditherAlgorithm: string
  serpentine: boolean             // alternate scan direction each row (default true)
  knoxAlpha: number              // 0.0–1.0, tone-dependency strength for Eschbach & Knox
  knoxFringe: number             // 0.00–0.15, fringe field magnitude for Eschbach & Knox
  knoxEdgeSensitivity: number    // 0.5–8.0, cross-edge suppression sensitivity for Eschbach & Knox
  riemersmaQueueSize: number     // 4–64, error history queue length for Riemersma
  dizzyDiagonalWeight: number    // 0.0–1.0, diagonal neighbour weight for Dizzy
  clarity: number                // -1.0–1.0, unsharp mask strength (0 = off, positive = sharpen, negative = blur)
  clarityRadius: number          // 1–4, box blur radius for unsharp mask (larger = coarser features sharpened)
  hueSatBands: [number, number, number, number, number, number]  // per-hue sat multipliers [Red, Yellow, Green, Cyan, Blue, Magenta], default [1,1,1,1,1,1]
  gamutMapping: boolean          // map out-of-gamut target colours onto the palette's hull before dithering
  gamutMappingBalance: number    // 0–1, 'grey' method only: 0 = keep lightness (desaturate), 1 = keep more saturation (move towards mid lightness)
  gamutMappingMethod: 'nearest' | 'grey' // 'nearest' = closest reproducible colour in YyCxCz (keeps saturation, like DBS); 'grey' = move towards the neutral axis
}

export interface DitheringAlgorithm {
  id: string
  name: string
  dither(src: ImageData, palette: Palette, errorSpace: ColorSpace, distSpace: ColorSpace, strength: number, localVariance?: boolean, extraParams?: Record<string, number>): ImageData
}

/** Which pipeline an image goes through: today's adjustments + error diffusion, or Edit → Panel mapping → DBS. */
export type Route = 'quick' | 'dbs'

/**
 * DBS route, stage 1: the user's edit of the photo, applied to the full-range source before anything
 * panel-specific (src/processing/edit.ts). Kept per image; presets never touch it.
 */
export interface EditSettings {
  exposure: number     // stops (−2…2), linear light; highlights roll off instead of clipping
  brightness: number   // −1…1, midtone curve: black and white stay fixed
  contrast: number     // −1…1, S-curve around mid grey: black and white stay fixed
  shadows: number      // −1…1, lifts or deepens the dark tones only
  temperature: number  // −1…1, positive = warmer
  tint: number         // −1…1, positive = towards magenta
  saturation: number   // 0…2, OKLab chroma multiplier
  clarity: number      // −1…1, local contrast in the midtones
}

export const NEUTRAL_EDIT: EditSettings = {
  exposure: 0, brightness: 0, contrast: 0, shadows: 0, temperature: 0, tint: 0, saturation: 1, clarity: 0,
}

/**
 * DBS route, stage 2: fitting the edited photo to the panel (src/processing/panelmap.ts). Follows from
 * the calibration, so the defaults are meant to be left alone; one set for all images.
 */
export interface PanelMapSettings {
  mapping: 'whitepoint' | 'luminance' | 'off'  // see "Panel white point mapping"; off = image already prepared for the panel
  capShadowChroma: boolean
  shadowChromaStrength: number  // 0–1
  highlightLift: number         // 0–1, near-whites towards the panel's white
  liftTolerance: number         // OKLab chroma at which the lift has faded out
  gamutMapping: boolean         // closest colour in the panel's gamut, always the last step
}

// What Auto Tune used: Pre-DBS's mapping plus its 50% highlight lift
export const DEFAULT_PANEL_MAP: PanelMapSettings = {
  mapping: 'whitepoint', capShadowChroma: true, shadowChromaStrength: 0.25,
  highlightLift: 0.5, liftTolerance: 0.025, gamutMapping: true,
}

/** One route's output for an image. */
export interface RouteResult {
  dithered: ImageData
  ideal?: ImageData
  target?: ImageData
  edited?: ImageData
  refined?: boolean
}

export interface ImageFile {
  id: string
  name: string
  original: ImageData
  dithered: ImageData | null
  ideal?: ImageData
  target?: ImageData  // adjusted pre-dither image from the last pipeline run (DBS refine target)
  refined?: boolean   // dithered/ideal hold a DBS-refined result (cleared by the next pipeline run)
  width: number   // display target width (after resize)
  height: number  // display target height (after resize)
  cropOffsetX: number // 0–1, position of the crop window within the source image's horizontal overflow (cover/none modes only); 0.5 = centered
  cropOffsetY: number // 0–1, same for vertical overflow
  edit?: EditSettings // DBS route: this image's edit (absent = neutral)
  edited?: ImageData  // DBS route: the image after the edit, before panel mapping (left preview)
  /** DBS route: how much of the edited photo is outside the panel's gamut (set with `target`) */
  gamutStats?: { outside: number; meanShift: number; maxShift: number } | null
  saved?: Partial<Record<Route, RouteResult>> // the other route's last result, put back when switching to it
}

export const BALANCED_PRESET: ProcessingSettings = {
  exposure: 1.0,
  saturation: 1.3,
  compressDynamicRange: true,
  toneMode: 'scurve',
  contrast: 1.0,
  strength: 0.9,
  shadowBoost: 0.0,
  highlightCompress: 1.5,
  midpoint: 0.5,
  errorSpace: 'oklab',
  distSpace: 'oklab',
  ditherStrength: 1.0,
  localVarianceDetection: false,
  expandPalette: false,
  redGain: 1.0,
  greenGain: 1.0,
  blueGain: 1.0,
  ditherAlgorithm: 'floyd-steinberg',
  serpentine: true,
  knoxAlpha: 0.5,
  knoxFringe: 0.04,
  knoxEdgeSensitivity: 4.0,
  riemersmaQueueSize: 16,
  dizzyDiagonalWeight: 0.1,
  clarity: 0.0,
  clarityRadius: 2,
  hueSatBands: [1, 1, 1, 1, 1, 1],
  drcMode: 'luminance',
  capShadowChroma: false,
  shadowChromaStrength: 0.25,
  gamutMapping: false,
  gamutMappingBalance: 0.5,
  gamutMappingMethod: 'nearest',
}

export const VIVID_PRESET: ProcessingSettings = {
  exposure: 1.1,
  saturation: 1.6,
  compressDynamicRange: false,
  toneMode: 'scurve',
  contrast: 1.0,
  strength: 0.7,
  shadowBoost: 0.1,
  highlightCompress: 1.3,
  midpoint: 0.5,
  errorSpace: 'rgb',
  distSpace: 'rgb',
  ditherStrength: 1.0,
  localVarianceDetection: false,
  expandPalette: false,
  redGain: 1.0,
  greenGain: 1.0,
  blueGain: 1.0,
  ditherAlgorithm: 'floyd-steinberg',
  serpentine: true,
  knoxAlpha: 0.5,
  knoxFringe: 0.04,
  knoxEdgeSensitivity: 4.0,
  riemersmaQueueSize: 16,
  dizzyDiagonalWeight: 0.1,
  clarity: 0.0,
  clarityRadius: 2,
  hueSatBands: [1, 1, 1, 1, 1, 1],
  drcMode: 'luminance',
  capShadowChroma: false,
  shadowChromaStrength: 0.25,
  gamutMapping: false,
  gamutMappingBalance: 0.5,
  gamutMappingMethod: 'nearest',
}

export const SOFT_PRESET: ProcessingSettings = {
  exposure: 1.0,
  saturation: 1.1,
  compressDynamicRange: true,
  toneMode: 'contrast',
  contrast: 0.9,
  strength: 0.9,
  shadowBoost: 0.0,
  highlightCompress: 1.5,
  midpoint: 0.5,
  errorSpace: 'rgb',
  distSpace: 'rgb',
  ditherStrength: 1.0,
  localVarianceDetection: false,
  expandPalette: false,
  redGain: 1.0,
  greenGain: 1.0,
  blueGain: 1.0,
  ditherAlgorithm: 'stucki',
  serpentine: true,
  knoxAlpha: 0.5,
  knoxFringe: 0.04,
  knoxEdgeSensitivity: 4.0,
  riemersmaQueueSize: 16,
  dizzyDiagonalWeight: 0.1,
  clarity: 0.0,
  clarityRadius: 2,
  hueSatBands: [1, 1, 1, 1, 1, 1],
  drcMode: 'luminance',
  capShadowChroma: false,
  shadowChromaStrength: 0.25,
  gamutMapping: false,
  gamutMappingBalance: 0.5,
  gamutMappingMethod: 'nearest',
}

export const GRAYSCALE_PRESET: ProcessingSettings = {
  exposure: 1.0,
  saturation: 0.0,
  compressDynamicRange: true,
  toneMode: 'contrast',
  contrast: 1.0,
  strength: 0.9,
  shadowBoost: 0.0,
  highlightCompress: 1.5,
  midpoint: 0.5,
  errorSpace: 'oklab',
  distSpace: 'oklab',
  ditherStrength: 1.0,
  localVarianceDetection: false,
  expandPalette: false,
  redGain: 1.0,
  greenGain: 1.0,
  blueGain: 1.0,
  ditherAlgorithm: 'dizzy',
  serpentine: true,
  knoxAlpha: 0.5,
  knoxFringe: 0.04,
  knoxEdgeSensitivity: 4.0,
  riemersmaQueueSize: 16,
  dizzyDiagonalWeight: 0.1,
  clarity: 0.0,
  clarityRadius: 2,
  hueSatBands: [1, 1, 1, 1, 1, 1],
  drcMode: 'luminance',
  capShadowChroma: false,
  shadowChromaStrength: 0.25,
  gamutMapping: false,
  gamutMappingBalance: 0.5,
  gamutMappingMethod: 'nearest',
}

export const NONE_PRESET: ProcessingSettings = {
  exposure: 1.0,
  saturation: 1.0,
  compressDynamicRange: false,
  toneMode: 'contrast',
  contrast: 1.0,
  strength: 0.0,
  shadowBoost: 0.0,
  highlightCompress: 1.0,
  midpoint: 0.5,
  errorSpace: 'rgb',
  distSpace: 'rgb',
  ditherStrength: 1.0,
  localVarianceDetection: false,
  expandPalette: false,
  redGain: 1.0,
  greenGain: 1.0,
  blueGain: 1.0,
  ditherAlgorithm: 'floyd-steinberg',
  serpentine: true,
  knoxAlpha: 0.5,
  knoxFringe: 0.04,
  knoxEdgeSensitivity: 4.0,
  riemersmaQueueSize: 16,
  dizzyDiagonalWeight: 0.1,
  clarity: 0.0,
  clarityRadius: 2,
  hueSatBands: [1, 1, 1, 1, 1, 1],
  drcMode: 'luminance',
  capShadowChroma: false,
  shadowChromaStrength: 0.25,
  gamutMapping: false,
  gamutMappingBalance: 0.5,
  gamutMappingMethod: 'nearest',
}

// Starting point for the DBS refine workflow: Balanced, but with settings that mostly compensated for
// error diffusion's flaws neutralised. DBS reproduces its target faithfully, so a 1.3 saturation boost
// over-saturates and pushes out-of-gamut colours further out (more edge halos), and the panel white point
// mapping makes white backgrounds reproducible. Contrast mode at 1.0 = no tone curve: in white point mode
// the S-curve acts as a real contrast curve, so it's left for the user to add to taste.
export const PRE_DBS_PRESET: ProcessingSettings = {
  ...BALANCED_PRESET,
  drcMode: 'whitepoint',
  toneMode: 'contrast',
  contrast: 1.0,
  saturation: 1.0,
  ditherAlgorithm: 'dizzy', // the error-diffusion result is DBS's starting point
  gamutMapping: true,       // closest-colour clip: keeps DBS's saturation, removes out-of-gamut edge halos
  gamutMappingMethod: 'nearest',
  capShadowChroma: true,    // the lift to the panel's black mustn't turn invisible source tints into colour (blue skies/hair)
}

export type PresetName = 'balanced' | 'predbs' | 'vivid' | 'soft' | 'grayscale' | 'none' | 'custom'

export const PRESETS: Record<Exclude<PresetName, 'custom'>, ProcessingSettings> = {
  balanced: BALANCED_PRESET,
  predbs: PRE_DBS_PRESET,
  vivid: VIVID_PRESET,
  soft: SOFT_PRESET,
  grayscale: GRAYSCALE_PRESET,
  none: NONE_PRESET,
}
