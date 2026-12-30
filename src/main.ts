import type { ProcessingSettings, ResizeMode, PresetName, ImageFile, Route, EditSettings, PanelMapSettings } from './types'
import { PRESETS, BALANCED_PRESET, NEUTRAL_EDIT, DEFAULT_PANEL_MAP } from './types'
import { DISPLAY_PRESETS, presetPpi } from './displays/presets'
import { getAllPaletteGroups, getPaletteGroup, getPaletteVariant } from './palettes/index'
import { getAllAlgorithms } from './dithering/index'
import { runPipeline, buildDbsTarget, draftDbs, swapToIdeal } from './processing/pipeline'
import { resizeImage } from './processing/resize'
import { applyEdit, imageToLinear, linearToImage, isNeutralEdit, clarityRadius } from './processing/edit'
import { applyPanelMapping } from './processing/panelmap'
import type { GamutStats } from './processing/panelmap'
import type { DbsPrepRequest, DbsPrepReply } from './processing/dbsprep.worker'
import { getCropWindow } from './processing/resize'
import { indicesFromMeasured, measuredFromIndices } from './dithering/dbs'
import type { DbsStats } from './dithering/dbs'
import { dbsRefinePool, DbsCancelled } from './dithering/dbs-pool'
import type { DbsPoolRun } from './dithering/dbs-pool'
import type { Palette } from './types'
import { isSupported as bleIsSupported, requestDevice as bleRequestDevice, connectDevice as bleConnect, reconnectDevice as bleReconnect, encodeImage as bleEncode, sendImage as bleSend, checkCompatibility as bleCheckCompatibility, fastUploadHint as bleFastUploadHint, describeDevice as bleDescribeDevice, type OdDeviceInfo, type OdConnection } from './ble/opendisplay'
import type { OdLink } from './ble/opendisplay-link'
import { isSupported as giciskyIsSupported, connectDevice as giciskyConnect, encodeImage as giciskyEncode, sendImage as gickySend, getDeviceInfoForPreset as giciskyDeviceInfo } from './ble/gicisky'
import type { GiciskyConnection } from './ble/gicisky'
import { OdAuthError, parseKeyInput } from './ble/opendisplay-crypto'
import { OdDisconnectedError } from './ble/opendisplay-link'
import type { Bloomin8Frame, Bloomin8Step } from './ble/bloomin8'
import { downscaleLinear } from './processing/preview'

// ── State ──────────────────────────────────────────────────────────────────

let images: ImageFile[] = []
let activeId: string | null = null
// Two routes, chosen with the switch at the top of the settings. Quick dither is the classic pipeline
// (adjustments → error diffusion, live); DBS render is Edit → Panel mapping → draft → DBS. Each has its
// own settings and its own result per image; Upload, Display and Export are shared.
let route: Route = localStorage.getItem('route') === 'dbs' ? 'dbs' : 'quick'
// Quick route
let settings: ProcessingSettings = { ...BALANCED_PRESET }
// DBS route: the panel mapping is one set for all images (it follows from the panel); the edit is per image
let panelMap: PanelMapSettings = { ...DEFAULT_PANEL_MAP }
let leftView: 'edited' | 'target' = 'edited' // what the left preview shows in the DBS route
let resizeMode: ResizeMode = 'cover'
type OrientationMode = 'auto' | 'landscape' | 'portrait'
let orientationMode: OrientationMode = 'auto'
let displayWidth = 800
let displayHeight = 480
let paletteGroupId       = 'spectra6'
let calibrationVariantId = 'spectra6-guysie'
let debounceTimer: ReturnType<typeof setTimeout> | null = null
let showIdealPreview = false
// DBS refine: viewing geometry describes the panel, not the look, so it lives outside
// ProcessingSettings (presets don't reset it).
let dbsViewingDistanceCm = 40
let dbsPpi = 127
let dbsUseMixing = true // use the calibration's measured mixing model (Palette.mixing) in DBS refine, when it has one
// With the mixing model, DBS has a reason to clump same-ink dots (fewer ink boundaries = less light lost), which
// the 40 cm eye model underrates: on the panel the clumps showed as coarse grain. At 25 cm the sharper eye model
// keeps the grain acceptable while keeping the colour gain (panel A/B, girl-on-deck illustration, 2026-11-22).
const DBS_DISTANCE_DEFAULT = 40
const DBS_DISTANCE_MIXING = 25
let mixingDistanceApplied = false
const DBS_DEFAULT_PASSES = 10
let dbsMaxPasses = DBS_DEFAULT_PASSES // 1–30, upper bound on DBS passes (stops earlier if a pass changes nothing)
let dbsRun: DbsPoolRun | null = null // the running refine (a pool of workers), if any
let activePreset: Exclude<PresetName, 'custom'> = 'balanced'
let bleProtocol: 'opendisplay' | 'gicisky' = 'opendisplay'
type BleState =
  | { protocol: 'opendisplay'; link: OdLink; info: OdDeviceInfo }
  | { protocol: 'gicisky';     conn: GiciskyConnection }
  | null
let bleState: BleState = null
// The OpenDisplay device last connected, kept across link drops so an upload
// can reconnect without the chooser (the firmware drops a client after 120 s
// without commands). Forgotten on an explicit Disconnect or protocol switch.
let odRemembered: { device: BluetoothDevice; info: OdDeviceInfo } | null = null
let bleError: string | null = null  // last connect/upload failure, shown until the next attempt
let bleDetails = ''                 // status tooltip while connected
let bleConnectedNote = ''           // e.g. ' (encrypted)'
let odMasterKey: Uint8Array | null = null    // from the key field
let odKeyDeviceName: string | null = null      // from a device link in the key field: limits the chooser to it

// ── DOM refs ──────────────────────────────────────────────────────────────

const dropZone         = el<HTMLDivElement>('dropZone')
const fileInput        = el<HTMLInputElement>('fileInput')
const thumbnailStrip   = el<HTMLDivElement>('thumbnailStrip')
const presetSelect     = el<HTMLSelectElement>('presetSelect')
const presetLabel      = el<HTMLSpanElement>('presetLabel')
const presetTrigger    = el<HTMLButtonElement>('presetTrigger')
const customDims       = el<HTMLDivElement>('customDims')
const dimWidth         = el<HTMLInputElement>('dimWidth')
const dimHeight        = el<HTMLInputElement>('dimHeight')
const paletteSelect       = el<HTMLSelectElement>('paletteSelect')
const calibrationSelect   = el<HTMLSelectElement>('calibrationSelect')
const paletteSwatches     = el<HTMLDivElement>('paletteSwatches')
const resizeModeSelect = el<HTMLSelectElement>('resizeMode')
const cropWidget         = el<HTMLDivElement>('cropWidget')
const cropWidgetViewport = el<HTMLDivElement>('cropWidgetViewport')
const cropWidgetCanvas   = el<HTMLCanvasElement>('cropWidgetCanvas')
const cropBox            = el<HTMLDivElement>('cropBox')
const toneModeSelect   = el<HTMLSelectElement>('toneMode')
const panelContrast    = el<HTMLDivElement>('panelContrast')
const panelScurve      = el<HTMLDivElement>('panelScurve')
const algorithmSelect     = el<HTMLSelectElement>('algorithmSelect')
const panelKnoxAlpha      = el<HTMLDivElement>('panelKnoxAlpha')
const panelRiemersmaQueue = el<HTMLDivElement>('panelRiemersmaQueue')
const panelDizzyDiagonal  = el<HTMLDivElement>('panelDizzyDiagonal')
const panelColorMatching  = el<HTMLDivElement>('panelColorMatching')
const panelLocalVariance  = el<HTMLDivElement>('panelLocalVariance')
const panelSerpentine     = el<HTMLDivElement>('panelSerpentine')
const serpentineCheck     = el<HTMLInputElement>('serpentineCheck')
const SERPENTINE_ALGORITHMS = new Set(['floyd-steinberg', 'atkinson', 'burkes', 'jarvis', 'sierra', 'stucki', 'knox'])
const colorPresetSel      = el<HTMLSelectElement>('colorPreset')
const errorSpaceSel       = el<HTMLSpanElement>('errorSpaceSel')
const distSpaceSel        = el<HTMLSpanElement>('distSpaceSel')
const colorSpaceLabel: Record<string, string> = { rgb: 'RGB', cielab: 'CIELAB', oklab: 'OKLab', 'oklab-chroma': 'OKLab chroma-aware' }
const localVarianceCheck  = el<HTMLInputElement>('localVarianceDetection')
const expandPaletteCheck  = el<HTMLInputElement>('expandPalette')
const gamutMappingCheck   = el<HTMLInputElement>('gamutMappingCheck')
const panelGamutBalance   = el<HTMLDivElement>('panelGamutBalance')
const gamutMethodSelect   = el<HTMLSelectElement>('gamutMethodSelect')
const rowGamutBalance     = el<HTMLDivElement>('rowGamutBalance')
const canvasOrig       = el<HTMLCanvasElement>('canvasOriginal')
const canvasDith       = el<HTMLCanvasElement>('canvasDithered')
const canvasOrigFit    = el<HTMLCanvasElement>('canvasOriginalFit')
const canvasDithFit    = el<HTMLCanvasElement>('canvasDitheredFit')
const viewportOrig     = el<HTMLDivElement>('viewportOrig')
const viewportDith     = el<HTMLDivElement>('viewportDith')
const emptyState       = el<HTMLDivElement>('emptyState')
const previewPanels    = el<HTMLDivElement>('previewPanels')
const procOverlay      = el<HTMLDivElement>('processingOverlay')
const refineOverlay    = el<HTMLDivElement>('refineOverlay')
const paletteBadge         = el<HTMLSpanElement>('paletteBadge')
const ditheredPanelLabel   = el<HTMLSpanElement>('ditheredPanelLabel')
const previewToggleBtns    = Array.from(document.querySelectorAll<HTMLButtonElement>('#ditheredToggle .preview-toggle-btn'))
const leftViewBtns         = Array.from(document.querySelectorAll<HTMLButtonElement>('#leftViewToggle .preview-toggle-btn'))
const btnDownloadMain  = el<HTMLButtonElement>('btnDownloadMain')
const btnDownloadArrow = el<HTMLButtonElement>('btnDownloadArrow')
const splitDownloadMenu = el<HTMLDivElement>('splitDownloadMenu')
const btnDownloadZip   = el<HTMLButtonElement>('btnDownloadZip')
const btnUploadDevice       = el<HTMLButtonElement>('btnUploadDevice')
const btnUploadDeviceArrow  = el<HTMLButtonElement>('btnUploadDeviceArrow')
const splitUploadMenu       = el<HTMLDivElement>('splitUploadMenu')
const btnConnectDevice        = el<HTMLButtonElement>('btnConnectDevice')
const btnDisconnectDevice     = el<HTMLButtonElement>('btnDisconnectDevice')
const btnProtocolOpenDisplay  = el<HTMLButtonElement>('btnProtocolOpenDisplay')
const btnProtocolGicisky      = el<HTMLButtonElement>('btnProtocolGicisky')
const bleStatus             = el<HTMLParagraphElement>('bleStatus')
const bleStatusText         = el<HTMLSpanElement>('bleStatusText')
const bleCompatHint         = el<HTMLParagraphElement>('bleCompatHint')
const bleRotation           = el<HTMLSelectElement>('bleRotation')
const orientationSelect     = el<HTMLSelectElement>('orientationSelect')
const odKeyInput            = el<HTMLInputElement>('odKeyInput')
const odKeyStatus           = el<HTMLSpanElement>('odKeyStatus')
const rotationWarn          = el<HTMLParagraphElement>('rotationWarn')

;(() => {
  function browserName(): string {
    if ((navigator as Navigator & { userAgentData?: { brands: { brand: string }[] } }).userAgentData) {
      const brands = (navigator as Navigator & { userAgentData: { brands: { brand: string }[] } }).userAgentData.brands
      if (brands.some(b => b.brand === 'Microsoft Edge')) return 'Edge'
      if (brands.some(b => b.brand === 'Google Chrome')) return 'Chrome'
      if (brands.some(b => b.brand === 'Chromium')) return 'Chromium'
    }
    const ua = navigator.userAgent
    if (ua.includes('Firefox')) return 'Firefox'
    if (ua.includes('Safari') && !ua.includes('Chrome')) return 'Safari'
    if (ua.includes('Edg/')) return 'Edge'
    if (ua.includes('Chrome')) return 'Chrome'
    return 'your browser'
  }
  const name = browserName()
  bleCompatHint.textContent = navigator.bluetooth
    ? `BLE upload is supported in ${name}.`
    : `BLE upload is not supported in ${name}. Try Chrome or Edge.`
})()
const checkCDR         = el<HTMLInputElement>('checkCDR')
const drcModeSelect    = el<HTMLSelectElement>('drcModeSelect')
const panelDrcMode     = el<HTMLDivElement>('panelDrcMode')
const checkShadowChroma = el<HTMLInputElement>('checkShadowChroma')
const rowShadowChromaStrength = el<HTMLDivElement>('rowShadowChromaStrength')
const debugDbs         = el<HTMLDivElement>('debugDbs')
const btnRefineDbs     = el<HTMLButtonElement>('btnRefineDbs')

function el<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T
}

// ── Palette helpers ───────────────────────────────────────────────────────

function populateCalibrationSelect(groupId: string) {
  calibrationSelect.innerHTML = ''
  for (const v of getPaletteGroup(groupId).variants) {
    const opt = document.createElement('option')
    opt.value = v.id
    opt.textContent = v.name
    calibrationSelect.appendChild(opt)
  }
  calibrationSelect.value = calibrationVariantId
}

function renderSwatches() {
  paletteSwatches.innerHTML = ''
  const palette = getPaletteVariant(paletteGroupId, calibrationVariantId)
  // The measured mixing model belongs to one calibration (the panel it was measured on)
  el<HTMLLabelElement>('rowDbsMixing').hidden = !palette.mixing
  syncMixingDistance()
  for (const c of palette.colors) {
    const swatch = document.createElement('span')
    swatch.className = 'swatch'
    swatch.title = c.name

    const top = document.createElement('span')
    top.className = 'swatch-measured'
    const [mr, mg, mb] = c.measured
    top.style.backgroundColor = `rgb(${mr},${mg},${mb})`

    const bot = document.createElement('span')
    bot.className = 'swatch-ideal'
    const [ir, ig, ib] = c.ideal
    bot.style.backgroundColor = `rgb(${ir},${ig},${ib})`

    swatch.appendChild(top)
    swatch.appendChild(bot)
    paletteSwatches.appendChild(swatch)
  }
}

// ── Populate selects ──────────────────────────────────────────────────────

function populateSelects() {
  // Hidden select — flat options for value/change-handler compatibility
  for (const p of DISPLAY_PRESETS) {
    const opt = document.createElement('option')
    opt.value = p.id
    opt.textContent = p.name
    presetSelect.appendChild(opt)
  }

  // Palette types (for Custom preset)
  for (const g of getAllPaletteGroups()) {
    const opt = document.createElement('option')
    opt.value = g.id
    opt.textContent = g.name
    paletteSelect.appendChild(opt)
  }
  paletteSelect.value = paletteGroupId

  populateCalibrationSelect(paletteGroupId)

  // Algorithms
  for (const a of getAllAlgorithms()) {
    if (a.id === 'bayer4' || a.id === 'bayer8') continue
    const opt = document.createElement('option')
    opt.value = a.id
    opt.textContent = a.name
    algorithmSelect.appendChild(opt)
  }
  algorithmSelect.value = settings.ditherAlgorithm
}

// ── Cascade device select ─────────────────────────────────────────────────

const cascadeMenu = document.createElement('div')
cascadeMenu.className = 'cascade-menu'
cascadeMenu.hidden = true
document.body.appendChild(cascadeMenu)

let activeSubmenu: HTMLElement | null = null
let hideSubTimer: ReturnType<typeof setTimeout> | null = null
const submenuFor = new Map<HTMLElement, HTMLElement>()

function cancelSubHide() {
  if (hideSubTimer) { clearTimeout(hideSubTimer); hideSubTimer = null }
}

function showSub(item: HTMLElement, sub: HTMLElement) {
  cancelSubHide()
  if (activeSubmenu && activeSubmenu !== sub) activeSubmenu.hidden = true
  const rect = item.getBoundingClientRect()
  sub.hidden = false
  const subW = sub.offsetWidth
  const subH = sub.offsetHeight
  let left = rect.right + 3
  if (left + subW > window.innerWidth - 4) left = Math.max(4, rect.left - subW - 3)
  let top = rect.top
  if (top + subH > window.innerHeight - 4) top = Math.max(4, window.innerHeight - subH - 4)
  sub.style.top  = `${top}px`
  sub.style.left = `${left}px`
  activeSubmenu = sub
}

function scheduleSub() {
  cancelSubHide()
  hideSubTimer = setTimeout(() => {
    if (activeSubmenu) activeSubmenu.hidden = true
    activeSubmenu = null
    hideSubTimer = null
  }, 200)
}

function closeCascade() {
  if (hideSubTimer) { clearTimeout(hideSubTimer); hideSubTimer = null }
  if (activeSubmenu) { activeSubmenu.hidden = true; activeSubmenu = null }
  cascadeMenu.hidden = true
}

function updatePresetLabel() {
  const preset = DISPLAY_PRESETS.find(p => p.id === presetSelect.value)
  if (preset) presetLabel.textContent = preset.manufacturer
    ? `${preset.manufacturer} — ${preset.name}`
    : preset.name
}

function buildCascadeMenu() {
  const groups = new Map<string, typeof DISPLAY_PRESETS>()
  for (const p of DISPLAY_PRESETS) {
    const key = p.manufacturer || ''
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(p)
  }

  for (const [manufacturer, presets] of groups) {
    const item = document.createElement('div')
    item.className = 'cascade-item'

    if (!manufacturer) {
      item.textContent = 'Custom'
      item.addEventListener('click', e => { e.stopPropagation(); applyPreset('custom') })
    } else {
      const nameEl = document.createElement('span')
      nameEl.textContent = manufacturer
      const arrowEl = document.createElement('span')
      arrowEl.className = 'cascade-arrow'
      arrowEl.textContent = '›'
      item.append(nameEl, arrowEl)

      const sub = document.createElement('div')
      sub.className = 'cascade-submenu'
      sub.hidden = true
      document.body.appendChild(sub)

      for (const p of presets) {
        const opt = document.createElement('div')
        opt.className = 'cascade-option'
        opt.textContent = p.name
        opt.dataset.id = p.id
        opt.addEventListener('click', e => { e.stopPropagation(); applyPreset(p.id) })
        sub.appendChild(opt)
      }

      submenuFor.set(item, sub)
      item.addEventListener('click', e => { e.stopPropagation(); showSub(item, sub) })
      sub.addEventListener('pointermove', () => cancelSubHide())
      sub.addEventListener('pointerleave', () => scheduleSub())
    }
    cascadeMenu.appendChild(item)
  }

  // Hover handling is delegated via pointermove rather than per-item
  // mouseenter/mouseleave: some browsers (Arc) fail to synthesize boundary
  // events over fixed-position overlays, but continuous move events still fire.
  cascadeMenu.addEventListener('pointermove', e => {
    const item = (e.target as HTMLElement).closest<HTMLElement>('.cascade-item')
    if (!item) return
    const sub = submenuFor.get(item)
    if (!sub) { scheduleSub(); return }
    if (activeSubmenu === sub && !sub.hidden) cancelSubHide()
    else showSub(item, sub)
  })
  cascadeMenu.addEventListener('pointerleave', () => scheduleSub())
}

function applyPreset(id: string) {
  presetSelect.value = id
  presetSelect.dispatchEvent(new Event('change'))
  closeCascade()
}

presetTrigger.addEventListener('click', e => {
  e.stopPropagation()
  if (!cascadeMenu.hidden) { closeCascade(); return }
  const rect = presetTrigger.getBoundingClientRect()
  cascadeMenu.style.top      = `${rect.bottom + 3}px`
  cascadeMenu.style.left     = `${rect.left}px`
  cascadeMenu.style.minWidth = `${rect.width}px`
  document.querySelectorAll<HTMLElement>('.cascade-option').forEach(opt => {
    opt.classList.toggle('active', opt.dataset.id === presetSelect.value)
  })
  cascadeMenu.hidden = false
})

document.addEventListener('click', () => closeCascade())

// ── Upload ─────────────────────────────────────────────────────────────────

dropZone.addEventListener('click', () => fileInput.click())
dropZone.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') fileInput.click() })

dropZone.addEventListener('dragover', e => { e.preventDefault(); dropZone.classList.add('drag-over') })
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'))

document.addEventListener('dragover', e => { e.preventDefault() })
document.addEventListener('dragleave', e => {
  if (e.relatedTarget === null) dropZone.classList.remove('drag-over')
})
document.addEventListener('drop', e => {
  e.preventDefault()
  dropZone.classList.remove('drag-over')
  if (e.dataTransfer?.files?.length) loadFiles(e.dataTransfer.files)
})

fileInput.addEventListener('change', () => {
  if (fileInput.files) loadFiles(fileInput.files)
  fileInput.value = ''
})

async function loadFiles(fileList: FileList) {
  for (const file of Array.from(fileList)) {
    if (!file.type.startsWith('image/')) continue
    const id = crypto.randomUUID()
    const bitmap = await createImageBitmap(file)
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width; canvas.height = bitmap.height
    const ctx = canvas.getContext('2d')!
    ctx.drawImage(bitmap, 0, 0)
    const original = ctx.getImageData(0, 0, bitmap.width, bitmap.height)

    const img: ImageFile = {
      id,
      name: file.name,
      original,
      dithered: null,
      width: bitmap.width,
      height: bitmap.height,
      cropOffsetX: 0.5,
      cropOffsetY: 0.5,
    }
    images.push(img)
    addThumbnail(img, bitmap)
    bitmap.close()
  }
  if (images.length > 0) activateImage(images[images.length - 1].id)
  updateExportButtons()
}

function addThumbnail(img: ImageFile, bitmap: ImageBitmap) {
  const thumb = document.createElement('img')
  thumb.className = 'thumb'
  thumb.alt = img.name

  // Draw thumbnail
  const tc = document.createElement('canvas')
  const SIZE = 52
  tc.width = SIZE; tc.height = SIZE
  const tctx = tc.getContext('2d')!
  const ratio = bitmap.width / bitmap.height
  let tw = SIZE, th = SIZE
  if (ratio > 1) { th = SIZE / ratio } else { tw = SIZE * ratio }
  tctx.drawImage(bitmap, (SIZE - tw) / 2, (SIZE - th) / 2, tw, th)
  thumb.src = tc.toDataURL()

  thumb.dataset.id = img.id
  thumb.addEventListener('click', () => activateImage(img.id))
  thumbnailStrip.appendChild(thumb)
}

function activateImage(id: string) {
  activeId = id
  thumbnailStrip.querySelectorAll('.thumb').forEach(t => {
    ;(t as HTMLElement).classList.toggle('active', (t as HTMLElement).dataset.id === id)
  })
  const img = images.find(i => i.id === id)!

  if (applyOrientation()) invalidateAll()
  updateCropWidget()

  syncEditControls()
  if (img.dithered) {
    refreshOriginalView()
    refreshDitheredView()
  } else {
    showOriginal(img.original)
    scheduleProcess()
  }

  emptyState.hidden = true
  previewPanels.hidden = false
  updateRefineOverlay()
  debugDbs.hidden = true

  updateRefineButton()
}

function checkRotationConflict() {
  const preset = DISPLAY_PRESETS.find(p => p.id === presetSelect.value)
  if (!preset || preset.id === 'custom') { rotationWarn.hidden = true; return }
  const deg = parseInt(bleRotation.value)
  const outW = (deg === 90 || deg === 270) ? displayHeight : displayWidth
  const outH = (deg === 90 || deg === 270) ? displayWidth  : displayHeight
  if (outW === preset.width && outH === preset.height) {
    rotationWarn.hidden = true
  } else {
    rotationWarn.textContent = `Rotation outputs ${outW}×${outH} px but device expects ${preset.width}×${preset.height}`
    rotationWarn.hidden = false
  }
}

/** The display's native size: the preset's, or the typed Custom dimensions. */
function nativeDims(): [number, number] {
  const preset = DISPLAY_PRESETS.find(p => p.id === presetSelect.value)
  if (preset && preset.id !== 'custom') return [preset.width, preset.height]
  return [parseInt(dimWidth.value) || 800, parseInt(dimHeight.value) || 480]
}

/**
 * Sets the working (crop) dimensions from the native size and the Orientation setting:
 * Auto follows the active image, Landscape/Portrait force it. When the crop is turned
 * against the panel, width and height are swapped and Rotation gets a quarter turn so the
 * output fits the panel again; otherwise Rotation is 0° or 180°. A rotation the user picked
 * that already fits (180° unswapped, 90° swapped) is kept. Returns whether the dims changed.
 */
function applyOrientation(): boolean {
  const [w, h] = nativeDims()
  const nativePortrait = h > w
  const activeImg = images.find(i => i.id === activeId)
  const wantPortrait =
    orientationMode === 'portrait' ? true :
    orientationMode === 'landscape' ? false :
    activeImg ? activeImg.original.height > activeImg.original.width : nativePortrait
  const swap = w !== h && wantPortrait !== nativePortrait
  const deg = parseInt(bleRotation.value)
  const turn = DISPLAY_PRESETS.find(p => p.id === presetSelect.value)?.quarterTurn ?? 270
  // The previous preset's default turn isn't the user's choice, so it doesn't carry over
  const staleDefault = swap && turn !== lastQuarterTurn && deg === lastQuarterTurn
  if (swap !== (deg === 90 || deg === 270) || staleDefault) bleRotation.value = swap ? String(turn) : '0'
  lastQuarterTurn = turn
  const [newW, newH] = swap ? [h, w] : [w, h]
  const changed = newW !== displayWidth || newH !== displayHeight
  displayWidth = newW
  displayHeight = newH
  checkRotationConflict()
  return changed
}

/** Default quarter turn of the preset applyOrientation() last ran for. */
let lastQuarterTurn = 270

function rotatePixels(
  pixels: Uint8ClampedArray, width: number, height: number, degrees: number
): { data: Uint8ClampedArray; width: number; height: number } {
  if (degrees === 0) return { data: pixels, width, height }
  const out = new Uint8ClampedArray(pixels.length)
  if (degrees === 180) {
    const total = width * height
    for (let i = 0; i < total; i++) {
      const src = (total - 1 - i) * 4
      const dst = i * 4
      out[dst] = pixels[src]; out[dst+1] = pixels[src+1]; out[dst+2] = pixels[src+2]; out[dst+3] = pixels[src+3]
    }
    return { data: out, width, height }
  }
  // 90° or 270° CW: output dims are swapped
  for (let oy = 0; oy < width; oy++) {
    for (let ox = 0; ox < height; ox++) {
      const srcIdx = degrees === 90
        ? ((height - 1 - ox) * width + oy) * 4
        : (ox * width + (width - 1 - oy)) * 4
      const dstIdx = (oy * height + ox) * 4
      out[dstIdx] = pixels[srcIdx]; out[dstIdx+1] = pixels[srcIdx+1]
      out[dstIdx+2] = pixels[srcIdx+2]; out[dstIdx+3] = pixels[srcIdx+3]
    }
  }
  return { data: out, width: height, height: width }
}

// ── Canvas rendering ───────────────────────────────────────────────────────

function putImageData(canvas: HTMLCanvasElement, data: ImageData) {
  canvas.width = data.width
  canvas.height = data.height
  canvas.getContext('2d')!.putImageData(data, 0, 0)
  const view = fitViews.find(v => v.native === canvas)
  if (view) {
    view.data = data
    view.renderedKey = ''
    scheduleFitRender()
  }
}

// ── Fit view: averaged downscale ──────────────────────────────────────────
//
// The full-size canvases stay the source of truth (zoom and pan work on them
// at 1:1). Unzoomed, an image larger than the viewport is shown through a
// second canvas holding a linear-light area average at device-pixel size
// (downscaleLinear in processing/preview.ts): CSS-shrinking the full canvas
// with `image-rendering: pixelated` is nearest neighbour, which shows one
// pixel in several and aliases dither patterns (DBS's worst) into speckle and
// moiré the panel doesn't have.

interface FitView {
  viewport: HTMLDivElement
  native: HTMLCanvasElement
  fit: HTMLCanvasElement
  data: ImageData | null
  renderedKey: string  // data + output size last drawn into `fit`
}

const fitViews: FitView[] = [
  { viewport: viewportOrig, native: canvasOrig, fit: canvasOrigFit, data: null, renderedKey: '' },
  { viewport: viewportDith, native: canvasDith, fit: canvasDithFit, data: null, renderedKey: '' },
]

let fitRenderPending = false
function scheduleFitRender() {
  if (fitRenderPending) return
  fitRenderPending = true
  requestAnimationFrame(() => {
    fitRenderPending = false
    for (const v of fitViews) renderFitView(v)
  })
}

// Canvas border (1px each side, border-box sizing), see .canvas-viewport canvas
const FIT_BORDER = 2

/** The size a w×h image has in a pane's fit view: in CSS pixels and in device pixels. Null while the pane has no size. */
function fitSize(v: FitView, w: number, h: number): { cssW: number; cssH: number; outW: number; outH: number } | null {
  const availW = v.viewport.clientWidth - FIT_BORDER
  const availH = v.viewport.clientHeight - FIT_BORDER
  if (availW <= 0 || availH <= 0) return null
  const scale = Math.min(1, availW / w, availH / h)
  const cssW = w * scale, cssH = h * scale
  const dpr = window.devicePixelRatio || 1
  return { cssW, cssH, outW: Math.max(1, Math.round(cssW * dpr)), outH: Math.max(1, Math.round(cssH * dpr)) }
}

function renderFitView(v: FitView) {
  // Zoomed shows the full canvas; the fit view is redrawn on leaving zoom
  // (the viewport resizes back, which the ResizeObserver reports).
  if (zoomed || !v.data) return
  const { width: w, height: h } = v.data
  const size = fitSize(v, w, h)
  if (!size) return
  const { cssW, cssH, outW, outH } = size
  v.fit.style.imageRendering = ''
  // Enough device pixels for every image pixel: the full canvas shows it
  // exactly, nothing to average.
  if (outW >= w && outH >= h) {
    v.viewport.classList.remove('fit-active')
    return
  }
  const key = `${outW}x${outH}`
  if (v.renderedKey !== key) {
    const small = downscaleLinear(v.data, outW, outH)
    v.fit.width = outW
    v.fit.height = outH
    v.fit.getContext('2d')!.putImageData(small, 0, 0)
    v.renderedKey = key
  }
  v.fit.style.width = `${cssW + FIT_BORDER}px`
  v.fit.style.height = `${cssH + FIT_BORDER}px`
  v.viewport.classList.add('fit-active')
}

const fitResizeObserver = new ResizeObserver(() => scheduleFitRender())
for (const v of fitViews) fitResizeObserver.observe(v.viewport)

// Browser zoom or moving to a screen with another pixel density changes
// devicePixelRatio without resizing the viewport in CSS pixels.
function watchDevicePixelRatio() {
  matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener('change', () => {
    scheduleFitRender()
    watchDevicePixelRatio()
  }, { once: true })
}
watchDevicePixelRatio()

function showOriginal(data: ImageData) {
  putImageData(canvasOrig, data)
}

function showDithered(data: ImageData) {
  putImageData(canvasDith, data)
  procOverlay.hidden = true
  if (zoomed) {
    ;[panX, panY] = clampPan(panX, panY)
    applyPan()
  }
}

function activeImage(): ImageFile | undefined {
  return images.find(i => i.id === activeId)
}

function refreshDitheredView() {
  const img = activeImage()
  if (!img) return
  const data = showIdealPreview ? img.ideal : img.dithered
  if (data) showDithered(data)
  ditheredPanelLabel.textContent = showIdealPreview ? 'Export file' : 'As on device'
  updateRenderBadge()
}

/** DBS route: say whether the right picture is the fast draft or the finished render. */
function updateRenderBadge() {
  const badge = el<HTMLSpanElement>('renderBadge'), img = activeImage()
  badge.hidden = route !== 'dbs'
  badge.textContent = img?.refined ? 'Rendered' : 'Draft'
  badge.classList.toggle('rendered', !!img?.refined)
}

/**
 * The left preview: the resized source in the Quick route; in the DBS route the edited photo or the panel
 * target (the Edited / Panel target toggle), once the image has been processed.
 */
function refreshOriginalView() {
  const img = activeImage()
  if (!img) return
  if (route === 'dbs' && img.edited && img.target) {
    putImageData(canvasOrig, leftView === 'target' ? img.target : img.edited)
  } else {
    putImageData(canvasOrig, resizeForPreview(img.original, displayWidth, displayHeight, resizeMode, img.cropOffsetX, img.cropOffsetY))
  }
  updateGamutInfo()
}

/** "12% of this photo is outside the panel's colours": one line of words for the Panel mapping section and the debug panel. */
function gamutText(g: NonNullable<ImageFile['gamutStats']>): string {
  if (g.outside < 0.0005) return 'All of this photo’s colours are within what the panel can show.'
  const pct = g.outside * 100
  return `${pct < 1 ? pct.toFixed(1) : Math.round(pct)}% of this photo is outside what the panel can show` +
    ` (moved by ΔE ${g.meanShift.toFixed(1)} on average, ${g.maxShift.toFixed(1)} at most).`
}

/** DBS route: say under Panel mapping how much of the active image the panel can't show; it follows the edit live. */
function updateGamutInfo() {
  const info = el<HTMLParagraphElement>('mapGamutInfo'), g = activeImage()?.gamutStats
  info.hidden = route !== 'dbs' || !g
  if (!g) return
  info.firstChild ? (info.firstChild.textContent = gamutText(g)) : info.append(gamutText(g))
  info.classList.toggle('gamut-info-much', g.outside >= 0.25 && g.meanShift >= 3)
}

// ── Processing ─────────────────────────────────────────────────────────────

// Counts scheduleProcess() calls, so a run that yields between its stages can tell it has been superseded
let processGen = 0

function scheduleProcess() {
  cancelRefine()
  processGen++
  if (debounceTimer) clearTimeout(debounceTimer)
  debounceTimer = setTimeout(processActive, 120)
}

// ── DBS route: live preview while a slider is dragged ─────────────────────
//
// A full run (edit + panel mapping + draft dither at panel resolution) takes a second or more and blocks the
// page, so while a slider moves only the left picture is redone, on a copy of the photo shrunk to at most
// LIVE_MAX_PIXELS. The full run follows when the slider is released (its `change` event).

/** The active image cropped and resized to the panel, kept between runs; and its shrunk copy for live previews. */
let dbsSource: {
  key: string
  resized: ImageData
  live: { key: string; lin: Float32Array; width: number; height: number; cssW: number; cssH: number } | null
} | null = null
const dbsSourceKey = (img: ImageFile) =>
  `${img.id}|${displayWidth}x${displayHeight}|${resizeMode}|${img.cropOffsetX},${img.cropOffsetY}`

const LIVE_MAX_PIXELS = 200_000
let livePending = false

/** Redraw the left picture from the shrunk copy with the current edit and mapping. False if that isn't possible now. */
function renderLivePreview(): boolean {
  const img = activeImage(), v = fitViews[0]
  if (route !== 'dbs' || !img || !dbsSource || dbsSource.key !== dbsSourceKey(img)) return false
  if (zoomed) return renderLiveZoomed(img, dbsSource.resized)
  const { width: w, height: h } = dbsSource.resized
  const fit = fitSize(v, w, h)
  if (!fit) return false
  const shrink = Math.min(1, Math.sqrt(LIVE_MAX_PIXELS / (fit.outW * fit.outH)))
  const lw = Math.max(1, Math.round(fit.outW * shrink)), lh = Math.max(1, Math.round(fit.outH * shrink))
  const key = `${lw}x${lh}`
  if (dbsSource.live?.key !== key) {
    const small = lw < w || lh < h ? downscaleLinear(dbsSource.resized, lw, lh) : dbsSource.resized
    dbsSource.live = { key, lin: imageToLinear(small), width: small.width, height: small.height, cssW: fit.cssW, cssH: fit.cssH }
  }
  const live = dbsSource.live
  const lin = new Float32Array(live.lin), edit = img.edit ?? NEUTRAL_EDIT
  if (!isNeutralEdit(edit)) applyEdit(lin, live.width, live.height, edit)
  const palette = getPaletteVariant(paletteGroupId, calibrationVariantId)
  const stats: { gamut: GamutStats | null } = { gamut: null }
  const target = applyPanelMapping(lin, live.width, live.height, palette, panelMap, stats)
  const shown = leftView === 'target' ? target : linearToImage(lin, live.width, live.height)

  // Shown through the fit canvas, stretched to the size the picture has on screen; the next full run's
  // putImageData() redraws it properly (renderedKey no longer matches)
  v.fit.width = live.width
  v.fit.height = live.height
  v.fit.getContext('2d')!.putImageData(shown, 0, 0)
  v.fit.style.width = `${fit.cssW + FIT_BORDER}px`
  v.fit.style.height = `${fit.cssH + FIT_BORDER}px`
  v.fit.style.imageRendering = 'auto'
  v.renderedKey = 'live'
  v.viewport.classList.add('fit-active')

  img.gamutStats = stats.gamut
  updateGamutInfo()
  return true
}

/**
 * Zoomed in, the pane shows the full-size canvas at 1:1, so the live preview redoes only the part of the
 * photo that is in view, at full resolution, and draws it over that part of the canvas. A margin around it
 * gives clarity's blur its neighbours. The out-of-gamut line waits for the full run (this is not the whole photo).
 */
function renderLiveZoomed(img: ImageFile, resized: ImageData): boolean {
  const { width: w, height: h } = resized
  if (canvasOrig.width !== w || canvasOrig.height !== h) return false
  const x0 = Math.max(0, Math.floor(panX)), y0 = Math.max(0, Math.floor(panY))
  const x1 = Math.min(w, Math.ceil(panX + viewportOrig.clientWidth)), y1 = Math.min(h, Math.ceil(panY + viewportOrig.clientHeight))
  if (x1 <= x0 || y1 <= y0) return false
  const edit = img.edit ?? NEUTRAL_EDIT, radius = clarityRadius(w, h)
  const m = edit.clarity !== 0 ? 2 * radius + 1 : 0 // two box-blur passes reach 2·radius
  const cx0 = Math.max(0, x0 - m), cy0 = Math.max(0, y0 - m), cx1 = Math.min(w, x1 + m), cy1 = Math.min(h, y1 + m)
  const cw = cx1 - cx0, ch = cy1 - cy0

  const lin = imageToLinear(cropImage(resized, cx0, cy0, cw, ch))
  if (!isNeutralEdit(edit)) applyEdit(lin, cw, ch, edit, radius)
  const palette = getPaletteVariant(paletteGroupId, calibrationVariantId)
  const shown = leftView === 'target' ? applyPanelMapping(lin, cw, ch, palette, panelMap) : linearToImage(lin, cw, ch)
  canvasOrig.getContext('2d')!.putImageData(shown, cx0, cy0, x0 - cx0, y0 - cy0, x1 - x0, y1 - y0)
  return true
}

function cropImage(src: ImageData, x: number, y: number, w: number, h: number): ImageData {
  const out = new ImageData(w, h)
  for (let row = 0; row < h; row++) {
    const o = ((y + row) * src.width + x) * 4
    out.data.set(src.data.subarray(o, o + w * 4), row * w * 4)
  }
  return out
}

/**
 * A slider of the DBS route moved (not yet released): show it on the left picture at once and leave the
 * full run to commitLive(). The right picture is dimmed, since it no longer matches. Falls back to a full
 * run when there is no live preview to draw (zoomed in, or the image hasn't been processed yet).
 */
function previewLive() {
  const img = activeImage()
  if (!img) return
  cancelRefine()
  if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null }
  processGen++
  procOverlay.hidden = true // a full run that was under way has just been stopped
  if (!dbsSource || dbsSource.key !== dbsSourceKey(img)) { scheduleProcess(); return }
  viewportDith.classList.add('stale')
  if (livePending) return
  livePending = true
  requestAnimationFrame(() => {
    livePending = false
    if (!renderLivePreview()) scheduleProcess()
  })
}

const twoFrames = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))

/** Drop an image's result in the current route. */
function clearResult(img: ImageFile) {
  img.dithered = null; img.refined = false; img.edited = undefined
}

// ── The full run in a worker ──────────────────────────────────────────────
//
// The DBS route's edit, panel mapping and draft dither, or the Quick route's adjustments and dither, take
// about a second at 1200×1600 (several at 2160×3060), so
// they run in a worker (processing/dbsprep.worker.ts) and the page stays usable meanwhile. One run at a
// time; a run that is no longer wanted is stopped by terminating the worker (cancelPrep), and a fresh
// worker is started for the next one.

let prepWorker: Worker | null = null
let prepBroken = false // the worker couldn't be started or crashed: stay on the main thread from then on
let prepSeq = 0
let prepRun: {
  id: number; imageId: string; gen: number
  promise: Promise<'done' | 'cancelled' | 'failed'>
  settle: (outcome: 'done' | 'cancelled' | 'failed') => void
} | null = null

function prepWorkerInstance(): Worker | null {
  if (prepBroken) return null
  if (!prepWorker) {
    try {
      prepWorker = new Worker(new URL('./processing/dbsprep.worker.ts', import.meta.url), { type: 'module' })
    } catch {
      prepBroken = true
      return null
    }
  }
  return prepWorker
}

/** Stop the full run in flight, if any; whoever awaits it gets 'cancelled'. */
function cancelPrep() {
  if (!prepRun) return
  const run = prepRun
  prepRun = null
  prepWorker?.terminate()
  prepWorker = null
  run.settle('cancelled')
}

/**
 * Run one image's pipeline after the resize (`job`: the DBS route's edit → panel mapping → draft, or the
 * Quick route's adjustments → dither) in the worker and store the results on the image.
 * `onTarget` is called when the target is in (DBS: with the edited photo), before the dither. A second call
 * for the same image and settings joins the run in flight; a call for anything else replaces it.
 * 'failed' means there is no worker to run it: the caller does the work itself.
 */
function runPrep(img: ImageFile, resized: ImageData, palette: Palette, job: DbsPrepRequest['job'], onTarget?: () => void): Promise<'done' | 'cancelled' | 'failed'> {
  if (prepRun && prepRun.imageId === img.id && prepRun.gen === processGen) return prepRun.promise
  cancelPrep()
  const worker = prepWorkerInstance()
  if (!worker) return Promise.resolve('failed')

  const id = ++prepSeq, { width, height } = resized
  let settle!: (outcome: 'done' | 'cancelled' | 'failed') => void
  const promise = new Promise<'done' | 'cancelled' | 'failed'>(resolve => { settle = resolve })
  const run = { id, imageId: img.id, gen: processGen, promise, settle }
  prepRun = run

  worker.onmessage = (e: MessageEvent<DbsPrepReply>) => {
    if (prepRun !== run || e.data.id !== id) return
    const reply = e.data
    // ImageData wants its own ArrayBuffer type; the buffers come from the worker as plain ones
    const image = (data: Uint8ClampedArray) => new ImageData(data as Uint8ClampedArray<ArrayBuffer>, width, height)
    if (reply.stage === 'target') {
      img.edited = job.route === 'quick' ? undefined : reply.edited ? image(reply.edited) : resized
      img.target = image(reply.target)
      img.gamutStats = reply.gamut
      onTarget?.()
    } else {
      img.dithered = image(reply.measured); img.ideal = image(reply.ideal)
      prepRun = null
      settle('done')
    }
  }
  worker.onerror = () => {
    if (prepRun !== run) return
    prepRun = null
    prepBroken = true
    prepWorker?.terminate(); prepWorker = null
    settle('failed')
  }
  const request: DbsPrepRequest = { id, width, height, pixels: resized.data, palette, job }
  worker.postMessage(request) // structured clone: the worker gets its own copy of the pixels
  return promise
}

/**
 * Run the current route's pipeline on one image and store the result on it. The DBS route has two stages:
 * the edited photo and panel target (fast), then the draft dither (seconds at 1200×1600). With `staged`,
 * `onTarget` runs in between and the browser gets to paint, so an edit shows on the left before its draft is
 * ready; if `isStale` then says a newer run is coming, the draft is skipped. Returns false in that case.
 */
async function processImage(img: ImageFile, staged?: { onTarget: () => void; isStale: () => boolean }): Promise<boolean> {
  const palette = getPaletteVariant(paletteGroupId, calibrationVariantId)
  const srcBitmap = await createImageBitmap(img.original)
  const input = {
    source: srcBitmap,
    srcWidth: img.original.width,
    srcHeight: img.original.height,
    dstWidth: displayWidth,
    dstHeight: displayHeight,
    resizeMode,
    cropOffsetX: img.cropOffsetX,
    cropOffsetY: img.cropOffsetY,
    palette,
  }
  img.refined = false
  img.width = displayWidth
  img.height = displayHeight
  // The resized photo is kept between runs (both routes), so only the first run after a change of image,
  // size, resize mode or crop pays for the canvas resize
  const key = dbsSourceKey(img)
  if (dbsSource?.key !== key) {
    dbsSource = { key, resized: resizeImage(srcBitmap, img.original.width, img.original.height, displayWidth, displayHeight,
      resizeMode, img.cropOffsetX, img.cropOffsetY), live: null }
  }
  const resized = dbsSource.resized
  if (route === 'dbs') {
    srcBitmap.close()
    const edit = img.edit ?? NEUTRAL_EDIT
    const viaWorker = await runPrep(img, resized, palette, { route: 'dbs', edit, panelMap }, staged?.onTarget)
    if (viaWorker === 'cancelled') return false
    if (viaWorker === 'done') return true
    // No worker (it failed to start or crashed): the same work on this thread
    const { edited, target, gamut } = buildDbsTarget(resized, palette, edit, panelMap)
    img.edited = edited; img.target = target; img.gamutStats = gamut
    if (staged) {
      staged.onTarget()
      await twoFrames()
      if (staged.isStale()) return false
    }
    const r = draftDbs(target, palette)
    img.dithered = r.measured; img.ideal = r.ideal
  } else {
    const viaWorker = await runPrep(img, resized, palette, { route: 'quick', settings })
    if (viaWorker !== 'failed') { srcBitmap.close(); return viaWorker === 'done' }
    const r = runPipeline({ ...input, settings })
    srcBitmap.close()
    img.dithered = r.measured; img.ideal = r.ideal; img.target = r.target; img.edited = undefined
  }
  return true
}

async function processActive() {
  if (!activeId) return
  const img = images.find(i => i.id === activeId)
  if (!img) return

  procOverlay.hidden = false

  // Double-rAF: first rAF exits, browser paints overlay visible, second rAF fires before pipeline runs
  await twoFrames()

  const gen = processGen
  const finished = await processImage(img, {
    onTarget: () => { if (img.id === activeId) refreshOriginalView() },
    isStale: () => gen !== processGen,
  })
  if (!finished) return // settings changed again meanwhile: the run scheduled for that takes over

  // The left preview shows the resized version (so both panels match dimensions)
  viewportDith.classList.remove('stale')
  refreshOriginalView()
  refreshDitheredView()
  updateRefineButton()
  updatePaletteBadge()
  renderSwatches()
  updateExportButtons()
}

function resizeForPreview(
  src: ImageData, dw: number, dh: number, mode: ResizeMode,
  cropOffsetX: number, cropOffsetY: number,
  srcCanvas?: HTMLCanvasElement, // src already drawn on a canvas, to skip redrawing it
): ImageData {
  const bmp = srcCanvas ?? imageDataToBitmap(src)
  // Use a synchronous canvas draw
  const c = document.createElement('canvas')
  c.width = dw; c.height = dh
  const ctx = c.getContext('2d')!
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'

  const sw = src.width, sh = src.height
  const sr = sw / sh, dr = dw / dh

  if (mode === 'stretch') {
    ctx.drawImage(bmp as unknown as CanvasImageSource, 0, 0, dw, dh)
  } else if (mode === 'contain') {
    let tw: number, th: number
    if (sr > dr) { tw = dw; th = tw / sr } else { th = dh; tw = th * sr }
    const ox = Math.round((dw - tw) / 2), oy = Math.round((dh - th) / 2)
    ctx.fillStyle = '#d5d3cc'; ctx.fillRect(0, 0, dw, dh)
    ctx.drawImage(bmp as unknown as CanvasImageSource, ox, oy, tw, th)
  } else {
    // cover / none: crop the chosen window out of the source, positioned by cropOffsetX/Y
    const win = getCropWindow(sw, sh, dw, dh, mode, cropOffsetX, cropOffsetY)!
    if (mode === 'cover') {
      ctx.drawImage(bmp as unknown as CanvasImageSource, win.x, win.y, win.w, win.h, 0, 0, dw, dh)
    } else {
      const dx = Math.round((dw - win.w) / 2), dy = Math.round((dh - win.h) / 2)
      ctx.drawImage(bmp as unknown as CanvasImageSource, win.x, win.y, win.w, win.h, dx, dy, win.w, win.h)
    }
  }
  return ctx.getImageData(0, 0, dw, dh)
}

function imageDataToBitmap(data: ImageData): HTMLCanvasElement {
  const c = document.createElement('canvas')
  c.width = data.width; c.height = data.height
  c.getContext('2d')!.putImageData(data, 0, 0)
  return c
}

// ── Crop position widget ────────────────────────────────────────────────────
// Lets the user drag the crop window within the overflow when the image's
// aspect ratio doesn't match the display's (cover/none resize modes only).

const CROP_WIDGET_MAX_W = 248
const CROP_WIDGET_MAX_H = 160

function updateCropWidget() {
  const img = images.find(i => i.id === activeId)
  if (!img) { cropWidget.hidden = true; return }

  const srcW = img.original.width, srcH = img.original.height
  const win = getCropWindow(srcW, srcH, displayWidth, displayHeight, resizeMode, img.cropOffsetX, img.cropOffsetY)
  if (!win || (win.w >= srcW && win.h >= srcH)) {
    // contain/stretch (no crop), or the crop window already covers the whole
    // source (aspect ratios match, or image is smaller than the frame) — nothing to drag
    cropWidget.hidden = true
    return
  }
  cropWidget.hidden = false

  let fitW = CROP_WIDGET_MAX_W, fitH = fitW * srcH / srcW
  if (fitH > CROP_WIDGET_MAX_H) { fitH = CROP_WIDGET_MAX_H; fitW = fitH * srcW / srcH }
  cropWidgetViewport.style.width  = `${fitW}px`
  cropWidgetViewport.style.height = `${fitH}px`

  cropWidgetCanvas.width = fitW
  cropWidgetCanvas.height = fitH
  const ctx = cropWidgetCanvas.getContext('2d')!
  const bmp = imageDataToBitmap(img.original)
  ctx.drawImage(bmp as unknown as CanvasImageSource, 0, 0, fitW, fitH)

  const scale = fitW / srcW // === fitH / srcH
  cropBox.style.left   = `${win.x * scale}px`
  cropBox.style.top    = `${win.y * scale}px`
  cropBox.style.width  = `${win.w * scale}px`
  cropBox.style.height = `${win.h * scale}px`
}

let cropDragStart: {
  mouseX: number; mouseY: number
  startOffsetX: number; startOffsetY: number
  maxDx: number; maxDy: number // source-pixel range of travel for each axis
  scale: number
  imgId: string
  moved: boolean
  srcCanvas: HTMLCanvasElement // the source drawn once, for the live original preview
} | null = null
let cropPreviewFrame = 0

cropWidgetViewport.addEventListener('mousedown', e => {
  const img = images.find(i => i.id === activeId)
  if (!img) return
  const srcW = img.original.width, srcH = img.original.height
  const win = getCropWindow(srcW, srcH, displayWidth, displayHeight, resizeMode, img.cropOffsetX, img.cropOffsetY)
  if (!win) return
  e.preventDefault()
  cropDragStart = {
    mouseX: e.clientX, mouseY: e.clientY,
    startOffsetX: img.cropOffsetX, startOffsetY: img.cropOffsetY,
    maxDx: srcW - win.w, maxDy: srcH - win.h,
    scale: cropWidgetCanvas.width / srcW,
    imgId: img.id,
    moved: false,
    srcCanvas: imageDataToBitmap(img.original),
  }
})

document.addEventListener('mousemove', e => {
  if (!cropDragStart) return
  const img = images.find(i => i.id === cropDragStart!.imgId)
  if (!img) return
  const dx = (e.clientX - cropDragStart.mouseX) / cropDragStart.scale
  const dy = (e.clientY - cropDragStart.mouseY) / cropDragStart.scale
  img.cropOffsetX = cropDragStart.maxDx > 0
    ? Math.min(1, Math.max(0, cropDragStart.startOffsetX + dx / cropDragStart.maxDx))
    : 0.5
  img.cropOffsetY = cropDragStart.maxDy > 0
    ? Math.min(1, Math.max(0, cropDragStart.startOffsetY + dy / cropDragStart.maxDy))
    : 0.5
  cropDragStart.moved = true
  updateCropWidget()
  // The original preview follows the crop live (once per frame); re-dithering waits for the release
  if (!cropPreviewFrame) cropPreviewFrame = requestAnimationFrame(updateCropPreview)
})

function updateCropPreview() {
  cropPreviewFrame = 0
  const drag = cropDragStart
  if (!drag || drag.imgId !== activeId) return
  const img = images.find(i => i.id === drag.imgId)
  if (!img) return
  putImageData(canvasOrig, resizeForPreview(img.original, displayWidth, displayHeight,
    resizeMode, img.cropOffsetX, img.cropOffsetY, drag.srcCanvas))
}

document.addEventListener('mouseup', () => {
  const drag = cropDragStart
  cropDragStart = null
  if (!drag?.moved) return
  const img = images.find(i => i.id === drag.imgId)
  if (!img) return
  clearResult(img)
  img.saved = undefined // the other route's result shows the old crop
  if (img.id === activeId) scheduleProcess()
})

// ── UI wiring ─────────────────────────────────────────────────────────────

// Display preset
function setDimsEditable(editable: boolean) {
  dimWidth.readOnly = !editable
  dimHeight.readOnly = !editable
  paletteSelect.disabled = !editable
  customDims.classList.toggle('dims-readonly', !editable)
}

presetSelect.addEventListener('change', () => {
  updatePresetLabel()
  const preset = DISPLAY_PRESETS.find(p => p.id === presetSelect.value)!
  if (preset.id === 'custom') {
    setDimsEditable(true)
  } else {
    setDimsEditable(false)
    paletteGroupId = preset.paletteGroupId
    paletteSelect.value = paletteGroupId
    calibrationVariantId = preset.paletteVariantId ?? getPaletteGroup(paletteGroupId).variants[0].id
    populateCalibrationSelect(paletteGroupId)
    applyPresetPpi(preset.id)
    renderSwatches()
    dimWidth.value = String(preset.width)
    dimHeight.value = String(preset.height)
  }
  updateRawFormatOption()
  applyOrientation()
  updateCropWidget()
  invalidateAll()
  scheduleProcess()
})

bleRotation.addEventListener('change', () => checkRotationConflict())

orientationSelect.addEventListener('change', () => {
  orientationMode = orientationSelect.value as OrientationMode
  if (!applyOrientation()) return
  updateCropWidget()
  invalidateAll(); scheduleProcess()
})

dimWidth.addEventListener('input', () => {
  applyOrientation()
  updateCropWidget()
  invalidateAll(); scheduleProcess()
})
dimHeight.addEventListener('input', () => {
  applyOrientation()
  updateCropWidget()
  invalidateAll(); scheduleProcess()
})
paletteSelect.addEventListener('change', () => {
  paletteGroupId = paletteSelect.value
  const group = getPaletteGroup(paletteGroupId)
  calibrationVariantId = group.variants[0].id
  populateCalibrationSelect(paletteGroupId)
  renderSwatches()
  invalidateAll(); scheduleProcess()
})

calibrationSelect.addEventListener('change', () => {
  calibrationVariantId = calibrationSelect.value
  renderSwatches()
  invalidateAll(); scheduleProcess()
})

resizeModeSelect.addEventListener('change', () => {
  resizeMode = resizeModeSelect.value as ResizeMode
  updateCropWidget()
  invalidateAll(); scheduleProcess()
})

// Tone preset buttons
el<HTMLDivElement>('tonePresets').addEventListener('click', e => {
  const btn = (e.target as HTMLElement).closest('.preset-btn') as HTMLButtonElement | null
  if (!btn) return
  const name = btn.dataset.preset as PresetName
  if (name === 'custom') return // selecting custom is handled by slider changes
  setPreset(name)
})

function setPreset(name: Exclude<PresetName, 'custom'>) {
  activePreset = name
  settings = { ...PRESETS[name] }
  syncSlidersFromSettings()
  document.querySelectorAll('.preset-btn').forEach(b =>
    b.classList.toggle('active', (b as HTMLElement).dataset.preset === name)
  )
  invalidateRoute(); scheduleProcess()
}

function settingsMatchPreset(s: ProcessingSettings, preset: ProcessingSettings): boolean {
  return (Object.keys(preset) as (keyof ProcessingSettings)[]).every(key => {
    const a = s[key], b = preset[key]
    return typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) < 1e-9 : a === b
  })
}

function markCustomPreset() {
  const effectiveName = settingsMatchPreset(settings, PRESETS[activePreset]) ? activePreset : 'custom'
  document.querySelectorAll('.preset-btn').forEach(b =>
    b.classList.toggle('active', (b as HTMLElement).dataset.preset === effectiveName)
  )
}

function getResetDefaults(): ProcessingSettings {
  return PRESETS[activePreset]
}

// Sliders
function makeValEditable(
  valEl: HTMLSpanElement,
  min: number,
  max: number,
  decimals: number,
  onCommit: (v: number) => void,
  format?: (v: number) => string,
) {
  let savedText = ''
  let escaping = false

  valEl.addEventListener('click', () => {
    if (valEl.contentEditable === 'true') return
    savedText = valEl.textContent ?? ''
    valEl.contentEditable = 'true'
    valEl.focus()
    const range = document.createRange()
    range.selectNodeContents(valEl)
    window.getSelection()?.removeAllRanges()
    window.getSelection()?.addRange(range)
  })

  valEl.addEventListener('blur', () => {
    if (escaping) { escaping = false; return }
    valEl.contentEditable = 'false'
    const parsed = parseFloat(valEl.textContent ?? '')
    if (isFinite(parsed)) {
      const clamped = Math.max(min, Math.min(max, parsed))
      onCommit(clamped)
      valEl.textContent = format ? format(clamped) : clamped.toFixed(decimals)
    } else {
      valEl.textContent = savedText
    }
  })

  valEl.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); valEl.blur() }
    if (e.key === 'Escape') {
      escaping = true
      valEl.contentEditable = 'false'
      valEl.textContent = savedText
      valEl.blur()
    }
  })
}

function sliderSetup(
  sliderId: string,
  valId: string,
  scale: number,
  key: keyof ProcessingSettings,
  decimals = 2,
) {
  const slider = el<HTMLInputElement>(sliderId)
  const valEl = el<HTMLSpanElement>(valId)

  slider.addEventListener('input', () => {
    const v = parseInt(slider.value) / scale
    ;(settings as unknown as Record<string, number>)[key as string] = v
    valEl.textContent = v.toFixed(decimals)
    markCustomPreset()
    invalidateRoute(); scheduleProcess()
  })

  slider.addEventListener('dblclick', () => {
    const defaultVal = (getResetDefaults() as unknown as Record<string, number>)[key as string]
    slider.value = String(Math.round(defaultVal * scale))
    ;(settings as unknown as Record<string, number>)[key as string] = defaultVal
    valEl.textContent = defaultVal.toFixed(decimals)
    markCustomPreset(); invalidateRoute(); scheduleProcess()
  })

  makeValEditable(
    valEl,
    parseInt(slider.min) / scale,
    parseInt(slider.max) / scale,
    decimals,
    v => {
      ;(settings as unknown as Record<string, number>)[key as string] = v
      slider.value = String(Math.round(v * scale))
      markCustomPreset(); invalidateRoute(); scheduleProcess()
    },
  )
}

sliderSetup('sliderExposure', 'valExposure', 100, 'exposure')
sliderSetup('sliderSaturation', 'valSaturation', 100, 'saturation')
sliderSetup('sliderClarity', 'valClarity', 100, 'clarity', 2)
sliderSetup('sliderClarityRadius', 'valClarityRadius', 1, 'clarityRadius', 0)
sliderSetup('sliderRedGain',   'valRedGain',   100, 'redGain')
sliderSetup('sliderGreenGain', 'valGreenGain', 100, 'greenGain')
sliderSetup('sliderBlueGain',  'valBlueGain',  100, 'blueGain')

const HUE_BAND_NAMES = ['Red', 'Yellow', 'Green', 'Cyan', 'Blue', 'Magenta'] as const
HUE_BAND_NAMES.forEach((name, idx) => {
  const slider = el<HTMLInputElement>(`sliderHueSat${name}`)
  const valEl  = el<HTMLSpanElement>(`valHueSat${name}`)
  slider.addEventListener('input', () => {
    const v = parseInt(slider.value) / 100
    settings.hueSatBands[idx] = v
    valEl.textContent = v.toFixed(2)
    markCustomPreset(); invalidateRoute(); scheduleProcess()
  })
  slider.addEventListener('dblclick', () => {
    settings.hueSatBands[idx] = 1
    slider.value = '100'
    valEl.textContent = '1.00'
    markCustomPreset(); invalidateRoute(); scheduleProcess()
  })
  makeValEditable(valEl, 0.25, 4.0, 2, v => {
    settings.hueSatBands[idx] = v
    slider.value = String(Math.round(v * 100))
    markCustomPreset(); invalidateRoute(); scheduleProcess()
  })
})
sliderSetup('sliderContrast', 'valContrast', 100, 'contrast')
sliderSetup('sliderStrength', 'valStrength', 100, 'strength')
sliderSetup('sliderShadowBoost', 'valShadowBoost', 100, 'shadowBoost')
sliderSetup('sliderHighlightCompress', 'valHighlightCompress', 100, 'highlightCompress')
sliderSetup('sliderMidpoint', 'valMidpoint', 100, 'midpoint')
el<HTMLInputElement>('sliderDitherStrength').addEventListener('input', () => {
  const pct = parseInt(el<HTMLInputElement>('sliderDitherStrength').value)
  settings.ditherStrength = pct / 100
  el<HTMLSpanElement>('valDitherStrength').textContent = String(pct) + '%'
  markCustomPreset(); invalidateRoute(); scheduleProcess()
});
el<HTMLInputElement>('sliderDitherStrength').addEventListener('dblclick', () => {
  const v = getResetDefaults().ditherStrength
  el<HTMLInputElement>('sliderDitherStrength').value = String(Math.round(v * 100))
  settings.ditherStrength = v
  el<HTMLSpanElement>('valDitherStrength').textContent = String(Math.round(v * 100)) + '%'
  markCustomPreset(); invalidateRoute(); scheduleProcess()
})
makeValEditable(el<HTMLSpanElement>('valDitherStrength'), 0, 100, 0, v => {
  el<HTMLInputElement>('sliderDitherStrength').value = String(Math.round(v))
  settings.ditherStrength = v / 100
  markCustomPreset(); invalidateRoute(); scheduleProcess()
}, v => String(Math.round(v)) + '%')

el<HTMLInputElement>('sliderKnoxAlpha').addEventListener('input', () => {
  const pct = parseInt(el<HTMLInputElement>('sliderKnoxAlpha').value)
  settings.knoxAlpha = pct / 100
  el<HTMLSpanElement>('valKnoxAlpha').textContent = (pct / 100).toFixed(2)
  markCustomPreset(); invalidateRoute(); scheduleProcess()
});
el<HTMLInputElement>('sliderKnoxAlpha').addEventListener('dblclick', () => {
  const v = getResetDefaults().knoxAlpha
  el<HTMLInputElement>('sliderKnoxAlpha').value = String(Math.round(v * 100))
  settings.knoxAlpha = v
  el<HTMLSpanElement>('valKnoxAlpha').textContent = v.toFixed(2)
  markCustomPreset(); invalidateRoute(); scheduleProcess()
})
makeValEditable(el<HTMLSpanElement>('valKnoxAlpha'), 0, 1, 2, v => {
  el<HTMLInputElement>('sliderKnoxAlpha').value = String(Math.round(v * 100))
  settings.knoxAlpha = v
  markCustomPreset(); invalidateRoute(); scheduleProcess()
})

el<HTMLInputElement>('sliderKnoxFringe').addEventListener('input', () => {
  const v = parseInt(el<HTMLInputElement>('sliderKnoxFringe').value)
  settings.knoxFringe = v / 100
  el<HTMLSpanElement>('valKnoxFringe').textContent = (v / 100).toFixed(2)
  markCustomPreset(); invalidateRoute(); scheduleProcess()
});
el<HTMLInputElement>('sliderKnoxFringe').addEventListener('dblclick', () => {
  const v = getResetDefaults().knoxFringe
  el<HTMLInputElement>('sliderKnoxFringe').value = String(Math.round(v * 100))
  settings.knoxFringe = v
  el<HTMLSpanElement>('valKnoxFringe').textContent = v.toFixed(2)
  markCustomPreset(); invalidateRoute(); scheduleProcess()
})
makeValEditable(el<HTMLSpanElement>('valKnoxFringe'), 0, 0.15, 2, v => {
  el<HTMLInputElement>('sliderKnoxFringe').value = String(Math.round(v * 100))
  settings.knoxFringe = v
  markCustomPreset(); invalidateRoute(); scheduleProcess()
})

el<HTMLInputElement>('sliderKnoxEdge').addEventListener('input', () => {
  const v = parseInt(el<HTMLInputElement>('sliderKnoxEdge').value)
  settings.knoxEdgeSensitivity = v / 100
  el<HTMLSpanElement>('valKnoxEdge').textContent = (v / 100).toFixed(1)
  markCustomPreset(); invalidateRoute(); scheduleProcess()
});
el<HTMLInputElement>('sliderKnoxEdge').addEventListener('dblclick', () => {
  const v = getResetDefaults().knoxEdgeSensitivity
  el<HTMLInputElement>('sliderKnoxEdge').value = String(Math.round(v * 100))
  settings.knoxEdgeSensitivity = v
  el<HTMLSpanElement>('valKnoxEdge').textContent = v.toFixed(1)
  markCustomPreset(); invalidateRoute(); scheduleProcess()
})
makeValEditable(el<HTMLSpanElement>('valKnoxEdge'), 0.5, 8, 1, v => {
  el<HTMLInputElement>('sliderKnoxEdge').value = String(Math.round(v * 100))
  settings.knoxEdgeSensitivity = v
  markCustomPreset(); invalidateRoute(); scheduleProcess()
})

el<HTMLInputElement>('sliderRiemersmaQueue').addEventListener('input', () => {
  const v = parseInt(el<HTMLInputElement>('sliderRiemersmaQueue').value)
  settings.riemersmaQueueSize = v
  el<HTMLSpanElement>('valRiemersmaQueue').textContent = String(v)
  markCustomPreset(); invalidateRoute(); scheduleProcess()
});
el<HTMLInputElement>('sliderRiemersmaQueue').addEventListener('dblclick', () => {
  const v = getResetDefaults().riemersmaQueueSize
  el<HTMLInputElement>('sliderRiemersmaQueue').value = String(v)
  settings.riemersmaQueueSize = v
  el<HTMLSpanElement>('valRiemersmaQueue').textContent = String(v)
  markCustomPreset(); invalidateRoute(); scheduleProcess()
})
makeValEditable(el<HTMLSpanElement>('valRiemersmaQueue'), 4, 64, 0, v => {
  const snapped = Math.round(v / 4) * 4
  el<HTMLInputElement>('sliderRiemersmaQueue').value = String(snapped)
  settings.riemersmaQueueSize = snapped
  markCustomPreset(); invalidateRoute(); scheduleProcess()
}, v => String(Math.round(v / 4) * 4))

el<HTMLInputElement>('sliderDizzyDiagonal').addEventListener('input', () => {
  const v = parseInt(el<HTMLInputElement>('sliderDizzyDiagonal').value)
  settings.dizzyDiagonalWeight = v / 100
  el<HTMLSpanElement>('valDizzyDiagonal').textContent = (v / 100).toFixed(2)
  markCustomPreset(); invalidateRoute(); scheduleProcess()
});
el<HTMLInputElement>('sliderDizzyDiagonal').addEventListener('dblclick', () => {
  const v = getResetDefaults().dizzyDiagonalWeight
  el<HTMLInputElement>('sliderDizzyDiagonal').value = String(Math.round(v * 100))
  settings.dizzyDiagonalWeight = v
  el<HTMLSpanElement>('valDizzyDiagonal').textContent = v.toFixed(2)
  markCustomPreset(); invalidateRoute(); scheduleProcess()
})
makeValEditable(el<HTMLSpanElement>('valDizzyDiagonal'), 0, 1, 2, v => {
  el<HTMLInputElement>('sliderDizzyDiagonal').value = String(Math.round(v * 100))
  settings.dizzyDiagonalWeight = v
  markCustomPreset(); invalidateRoute(); scheduleProcess()
})

// DBS viewing geometry: only affects the next Refine, so no re-processing
function setDbsDistance(v: number) {
  dbsViewingDistanceCm = v
  el<HTMLInputElement>('sliderDbsDistance').value = String(v)
  el<HTMLSpanElement>('valDbsDistance').textContent = `${v} cm`
}
/** Set Panel PPI from the device preset's diagonal. Returns false when the preset has no known size. */
function applyPresetPpi(presetId: string): boolean {
  const preset = DISPLAY_PRESETS.find(p => p.id === presetId)
  const ppi = preset && presetPpi(preset)
  if (!ppi) return false
  setDbsPpi(Math.round(ppi))
  return true
}
function setDbsPpi(v: number) {
  dbsPpi = v
  el<HTMLInputElement>('sliderDbsPpi').value = String(v)
  el<HTMLSpanElement>('valDbsPpi').textContent = String(v)
}
el<HTMLInputElement>('sliderDbsDistance').addEventListener('input', () =>
  setDbsDistance(parseInt(el<HTMLInputElement>('sliderDbsDistance').value)))
el<HTMLInputElement>('sliderDbsDistance').addEventListener('dblclick', () => setDbsDistance(40))
makeValEditable(el<HTMLSpanElement>('valDbsDistance'), 20, 150, 0, v => setDbsDistance(Math.round(v)), v => `${Math.round(v)} cm`)
el<HTMLInputElement>('sliderDbsPpi').addEventListener('input', () =>
  setDbsPpi(parseInt(el<HTMLInputElement>('sliderDbsPpi').value)))
el<HTMLInputElement>('sliderDbsPpi').addEventListener('dblclick', () => applyPresetPpi(presetSelect.value) || setDbsPpi(127))
makeValEditable(el<HTMLSpanElement>('valDbsPpi'), 50, 300, 0, v => setDbsPpi(Math.round(v)))
el<HTMLInputElement>('checkDbsMixing').addEventListener('change', e => {
  dbsUseMixing = (e.target as HTMLInputElement).checked  // used by the next refine, like the other DBS settings
  syncMixingDistance()
})

/** With the mixing model in use, view from 25 cm (see DBS_DISTANCE_MIXING); back to 40 cm when it isn't. */
function syncMixingDistance() {
  const want = !!getPaletteVariant(paletteGroupId, calibrationVariantId).mixing && dbsUseMixing
  if (want === mixingDistanceApplied) return
  setDbsDistance(want ? DBS_DISTANCE_MIXING : DBS_DISTANCE_DEFAULT)
  mixingDistanceApplied = want
}
function setDbsPasses(v: number) {
  dbsMaxPasses = v
  el<HTMLInputElement>('sliderDbsPasses').value = String(v)
  el<HTMLSpanElement>('valDbsPasses').textContent = String(v)
}
el<HTMLInputElement>('sliderDbsPasses').addEventListener('input', () =>
  setDbsPasses(parseInt(el<HTMLInputElement>('sliderDbsPasses').value)))
el<HTMLInputElement>('sliderDbsPasses').addEventListener('dblclick', () => setDbsPasses(DBS_DEFAULT_PASSES))
makeValEditable(el<HTMLSpanElement>('valDbsPasses'), 1, 30, 0, v => setDbsPasses(Math.round(v)))

// ── DBS route: panel mapping (one set for all images) ─────────────────────

const mapModeSelect        = el<HTMLSelectElement>('mapModeSelect')
const checkMapShadowChroma = el<HTMLInputElement>('checkMapShadowChroma')
const checkMapGamut        = el<HTMLInputElement>('checkMapGamut')

function syncPanelMapControls() {
  const liftPct = Math.round(panelMap.highlightLift * 100)
  el<HTMLInputElement>('sliderDbsLift').value = String(liftPct)
  el<HTMLSpanElement>('valDbsLift').textContent = `${liftPct}%`
  el<HTMLInputElement>('sliderDbsLiftTol').value = String(Math.round(panelMap.liftTolerance * 1000))
  el<HTMLSpanElement>('valDbsLiftTol').textContent = panelMap.liftTolerance.toFixed(3)
  mapModeSelect.value = panelMap.mapping
  checkMapShadowChroma.checked = panelMap.capShadowChroma
  setSlider('sliderMapShadowStrength', 'valMapShadowStrength', panelMap.shadowChromaStrength * 100, panelMap.shadowChromaStrength)
  checkMapGamut.checked = panelMap.gamutMapping
}

/** Change the panel mapping: every image's DBS-route result is stale. */
function setPanelMap(change: Partial<PanelMapSettings>, live = false) {
  panelMap = { ...panelMap, ...change }
  syncPanelMapControls()
  if (live) {
    // Dragging: preview on the active image now, redo everything on release (commitPanelMap)
    const img = activeImage()
    if (img) img.refined = false
    updateRefineButton(); updateRenderBadge()
    debugDbs.hidden = true
    previewLive()
    return
  }
  invalidateRoute(); scheduleProcess()
}
const commitPanelMap = () => { invalidateRoute(); scheduleProcess() }

el<HTMLInputElement>('sliderDbsLift').addEventListener('input', () =>
  setPanelMap({ highlightLift: parseInt(el<HTMLInputElement>('sliderDbsLift').value) / 100 }, true))
el<HTMLInputElement>('sliderDbsLift').addEventListener('change', commitPanelMap)
el<HTMLInputElement>('sliderDbsLift').addEventListener('dblclick', () => setPanelMap({ highlightLift: DEFAULT_PANEL_MAP.highlightLift }))
makeValEditable(el<HTMLSpanElement>('valDbsLift'), 0, 100, 0, v => setPanelMap({ highlightLift: Math.round(v) / 100 }), v => `${Math.round(v)}%`)
el<HTMLInputElement>('sliderDbsLiftTol').addEventListener('input', () =>
  setPanelMap({ liftTolerance: parseInt(el<HTMLInputElement>('sliderDbsLiftTol').value) / 1000 }, true))
el<HTMLInputElement>('sliderDbsLiftTol').addEventListener('change', commitPanelMap)
el<HTMLInputElement>('sliderDbsLiftTol').addEventListener('dblclick', () => setPanelMap({ liftTolerance: DEFAULT_PANEL_MAP.liftTolerance }))
makeValEditable(el<HTMLSpanElement>('valDbsLiftTol'), 0, 0.08, 3, v => setPanelMap({ liftTolerance: Math.round(v * 1000) / 1000 }))
el<HTMLInputElement>('sliderMapShadowStrength').addEventListener('input', () =>
  setPanelMap({ shadowChromaStrength: parseInt(el<HTMLInputElement>('sliderMapShadowStrength').value) / 100 }, true))
el<HTMLInputElement>('sliderMapShadowStrength').addEventListener('change', commitPanelMap)
el<HTMLInputElement>('sliderMapShadowStrength').addEventListener('dblclick', () => setPanelMap({ shadowChromaStrength: DEFAULT_PANEL_MAP.shadowChromaStrength }))
makeValEditable(el<HTMLSpanElement>('valMapShadowStrength'), 0, 1, 2, v => setPanelMap({ shadowChromaStrength: v }))
mapModeSelect.addEventListener('change', () => setPanelMap({ mapping: mapModeSelect.value as PanelMapSettings['mapping'] }))
checkMapShadowChroma.addEventListener('change', () => setPanelMap({ capShadowChroma: checkMapShadowChroma.checked }))
checkMapGamut.addEventListener('change', () => setPanelMap({ gamutMapping: checkMapGamut.checked }))
el<HTMLButtonElement>('btnMapReset').addEventListener('click', () => setPanelMap(DEFAULT_PANEL_MAP))

// ── DBS route: the edit (per image) ───────────────────────────────────────

const editFields = el<HTMLFieldSetElement>('editFields')
// [slider id suffix, setting, slider steps per unit]
const EDIT_SLIDERS: [string, keyof EditSettings, number][] = [
  ['Exposure', 'exposure', 100], ['Brightness', 'brightness', 100], ['Contrast', 'contrast', 100], ['Shadows', 'shadows', 100],
  ['Temperature', 'temperature', 100], ['Tint', 'tint', 100], ['Saturation', 'saturation', 100], ['Clarity', 'clarity', 100],
]

/** Show the active image's edit on the sliders (they are disabled while no image is loaded). */
function syncEditControls() {
  const img = activeImage()
  editFields.disabled = !img
  const edit = img?.edit ?? NEUTRAL_EDIT
  for (const [id, key, scale] of EDIT_SLIDERS) setSlider(`sliderEdit${id}`, `valEdit${id}`, edit[key] * scale, edit[key])
  el<HTMLButtonElement>('btnEditReset').disabled = !img || isNeutralEdit(edit)
  el<HTMLButtonElement>('btnEditCopyAll').hidden = images.length < 2
}

/** Change the active image's edit: only that image's result is stale. */
function setEdit(change: Partial<EditSettings>, live = false) {
  const img = activeImage()
  if (!img) return
  img.edit = { ...(img.edit ?? NEUTRAL_EDIT), ...change }
  syncEditControls()
  debugDbs.hidden = true
  if (live) {
    // Dragging: the left picture follows now, the result is redone on release (commitEdit)
    img.refined = false
    updateRefineButton(); updateRenderBadge()
    previewLive()
    return
  }
  clearResult(img)
  scheduleProcess()
}

/** The slider was released: do the full run for the edit it left. */
function commitEdit() {
  const img = activeImage()
  if (!img) return
  clearResult(img)
  scheduleProcess()
}

for (const [id, key, scale] of EDIT_SLIDERS) {
  const slider = el<HTMLInputElement>(`sliderEdit${id}`)
  slider.addEventListener('input', () => setEdit({ [key]: parseInt(slider.value) / scale }, true))
  slider.addEventListener('change', commitEdit)
  slider.addEventListener('dblclick', () => setEdit({ [key]: NEUTRAL_EDIT[key] }))
  makeValEditable(el<HTMLSpanElement>(`valEdit${id}`), parseInt(slider.min) / scale, parseInt(slider.max) / scale, 2, v => setEdit({ [key]: v }))
}
el<HTMLButtonElement>('btnEditReset').addEventListener('click', () => setEdit(NEUTRAL_EDIT))
el<HTMLButtonElement>('btnEditCopyAll').addEventListener('click', () => {
  const img = activeImage()
  if (!img) return
  cancelRefine()
  for (const other of images) {
    if (other === img) continue
    other.edit = { ...(img.edit ?? NEUTRAL_EDIT) }
    clearResult(other)
  }
  const btn = el<HTMLButtonElement>('btnEditCopyAll')
  btn.textContent = '✓ Applied'
  setTimeout(() => { btn.textContent = 'Apply to all images' }, 1500)
})

leftViewBtns.forEach(btn => {
  btn.addEventListener('click', () => {
    leftView = btn.dataset.view as typeof leftView
    leftViewBtns.forEach(b => b.classList.toggle('active', b === btn))
    refreshOriginalView()
  })
})

// ── Route switch ──────────────────────────────────────────────────────────

const routeTabs = Array.from(document.querySelectorAll<HTMLButtonElement>('#routeSwitch .route-tab'))

/** Show the current route's sections and labels. Everything between Display and Export belongs to one route. */
function applyRouteUi() {
  document.body.dataset.route = route // the accent colour follows the route (style.css)
  el<HTMLDivElement>('routeQuick').hidden = route !== 'quick'
  el<HTMLDivElement>('routeDbs').hidden = route !== 'dbs'
  routeTabs.forEach(t => {
    const on = t.dataset.route === route
    t.classList.toggle('active', on)
    t.setAttribute('aria-selected', String(on))
  })
  el<HTMLHeadingElement>('exportHeading').textContent = route === 'dbs' ? '6. Export' : '7. Export'
  el<HTMLSpanElement>('originalPanelLabel').textContent = route === 'dbs' ? 'Photo' : 'Original'
  el<HTMLDivElement>('leftViewToggle').hidden = route !== 'dbs'
  el<HTMLSpanElement>('renderBadge').hidden = route !== 'dbs'
  debugDbs.hidden = true
  syncEditControls()
  updateRefineButton()
  updateExportButtons()
}

/**
 * Switch route. Each image's result of the route being left is kept aside and the other route's last
 * result is put back, so switching to compare costs nothing (a finished render stays finished) as long as
 * nothing both routes depend on changed in between (invalidateAll drops the kept results).
 */
function setRoute(next: Route) {
  if (next === route) return
  cancelRefine()
  if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null }
  for (const img of images) {
    const saved = img.saved ?? (img.saved = {})
    saved[route] = img.dithered
      ? { dithered: img.dithered, ideal: img.ideal, target: img.target, edited: img.edited, refined: img.refined }
      : undefined
    const back = saved[next]
    img.dithered = back?.dithered ?? null
    img.ideal = back?.ideal; img.target = back?.target; img.edited = back?.edited; img.refined = back?.refined ?? false
  }
  route = next
  localStorage.setItem('route', route)
  applyRouteUi()
  const img = activeImage()
  if (!img) return
  if (img.dithered) { refreshOriginalView(); refreshDitheredView() } else scheduleProcess()
}

routeTabs.forEach(t => t.addEventListener('click', () => setRoute(t.dataset.route as Route)))

drcModeSelect.addEventListener('change', () => {
  settings.drcMode = drcModeSelect.value as ProcessingSettings['drcMode']
  markCustomPreset(); invalidateRoute(); scheduleProcess()
})

sliderSetup('sliderShadowChromaStrength', 'valShadowChromaStrength', 100, 'shadowChromaStrength')

checkShadowChroma.addEventListener('change', () => {
  settings.capShadowChroma = checkShadowChroma.checked
  rowShadowChromaStrength.hidden = !settings.capShadowChroma
  markCustomPreset(); invalidateRoute(); scheduleProcess()
})

checkCDR.addEventListener('change', () => {
  settings.compressDynamicRange = checkCDR.checked
  panelDrcMode.hidden = !settings.compressDynamicRange
  markCustomPreset(); invalidateRoute(); scheduleProcess()
})

toneModeSelect.addEventListener('change', () => {
  settings.toneMode = toneModeSelect.value as 'contrast' | 'scurve'
  panelContrast.hidden = settings.toneMode !== 'contrast'
  panelScurve.hidden = settings.toneMode !== 'scurve'
  markCustomPreset(); invalidateRoute(); scheduleProcess()
})

algorithmSelect.addEventListener('change', () => {
  settings.ditherAlgorithm = algorithmSelect.value
  const isKnox       = settings.ditherAlgorithm === 'knox'
  const isRiemersma  = settings.ditherAlgorithm === 'riemersma'
  const isDizzy      = settings.ditherAlgorithm === 'dizzy'
  panelKnoxAlpha.hidden      = !isKnox
  panelRiemersmaQueue.hidden = !isRiemersma
  panelDizzyDiagonal.hidden  = !isDizzy
  panelSerpentine.hidden     = !SERPENTINE_ALGORITHMS.has(settings.ditherAlgorithm)
  panelColorMatching.hidden  = isKnox
  panelLocalVariance.hidden  = isKnox
  markCustomPreset(); invalidateRoute(); scheduleProcess()
})

function applyColorPreset(value: string) {
  const sep = value.indexOf('_')
  const errSpace  = value.slice(0, sep)       as import('./types').ColorSpace
  const distSpace = value.slice(sep + 1)      as import('./types').ColorSpace
  settings.errorSpace = errSpace
  settings.distSpace  = distSpace
  errorSpaceSel.textContent = colorSpaceLabel[errSpace]
  distSpaceSel.textContent  = colorSpaceLabel[distSpace]
}

colorPresetSel.addEventListener('change', () => {
  applyColorPreset(colorPresetSel.value)
  markCustomPreset(); invalidateRoute(); scheduleProcess()
})

serpentineCheck.addEventListener('change', () => {
  settings.serpentine = serpentineCheck.checked
  markCustomPreset(); invalidateRoute(); scheduleProcess()
})

localVarianceCheck.addEventListener('change', () => {
  settings.localVarianceDetection = localVarianceCheck.checked
  markCustomPreset(); invalidateRoute(); scheduleProcess()
})

gamutMappingCheck.addEventListener('change', () => {
  settings.gamutMapping = gamutMappingCheck.checked
  panelGamutBalance.hidden = !settings.gamutMapping
  markCustomPreset(); invalidateRoute(); scheduleProcess()
})
sliderSetup('sliderGamutBalance', 'valGamutBalance', 100, 'gamutMappingBalance')
gamutMethodSelect.addEventListener('change', () => {
  settings.gamutMappingMethod = gamutMethodSelect.value as ProcessingSettings['gamutMappingMethod']
  rowGamutBalance.hidden = settings.gamutMappingMethod !== 'grey'
  markCustomPreset(); invalidateRoute(); scheduleProcess()
})

expandPaletteCheck.addEventListener('change', () => {
  settings.expandPalette = expandPaletteCheck.checked
  markCustomPreset(); invalidateRoute(); scheduleProcess()
})

previewToggleBtns.forEach(btn => {
  btn.addEventListener('click', () => {
    showIdealPreview = btn.dataset.mode === 'export'
    previewToggleBtns.forEach(b => b.classList.toggle('active', b === btn))
    refreshDitheredView()
  })
})

function syncSlidersFromSettings() {
  setSlider('sliderExposure', 'valExposure', settings.exposure * 100, settings.exposure)
  setSlider('sliderSaturation', 'valSaturation', settings.saturation * 100, settings.saturation)
  setSlider('sliderClarity', 'valClarity', settings.clarity * 100, settings.clarity)
  el<HTMLInputElement>('sliderClarityRadius').value = String(settings.clarityRadius)
  el<HTMLSpanElement>('valClarityRadius').textContent = String(settings.clarityRadius)
  setSlider('sliderRedGain',   'valRedGain',   settings.redGain   * 100, settings.redGain)
  setSlider('sliderGreenGain', 'valGreenGain', settings.greenGain * 100, settings.greenGain)
  setSlider('sliderBlueGain',  'valBlueGain',  settings.blueGain  * 100, settings.blueGain)
  HUE_BAND_NAMES.forEach((name, idx) => {
    setSlider(`sliderHueSat${name}`, `valHueSat${name}`, settings.hueSatBands[idx] * 100, settings.hueSatBands[idx])
  })
  setSlider('sliderContrast', 'valContrast', settings.contrast * 100, settings.contrast)
  setSlider('sliderStrength', 'valStrength', settings.strength * 100, settings.strength)
  setSlider('sliderShadowBoost', 'valShadowBoost', settings.shadowBoost * 100, settings.shadowBoost)
  setSlider('sliderHighlightCompress', 'valHighlightCompress', settings.highlightCompress * 100, settings.highlightCompress)
  setSlider('sliderMidpoint', 'valMidpoint', settings.midpoint * 100, settings.midpoint)
  checkCDR.checked = settings.compressDynamicRange
  drcModeSelect.value = settings.drcMode
  checkShadowChroma.checked = settings.capShadowChroma
  rowShadowChromaStrength.hidden = !settings.capShadowChroma
  el<HTMLInputElement>('sliderShadowChromaStrength').value = String(Math.round(settings.shadowChromaStrength * 100))
  el<HTMLSpanElement>('valShadowChromaStrength').textContent = settings.shadowChromaStrength.toFixed(2)
  panelDrcMode.hidden = !settings.compressDynamicRange
  toneModeSelect.value = settings.toneMode
  panelContrast.hidden = settings.toneMode !== 'contrast'
  panelScurve.hidden   = settings.toneMode !== 'scurve'
  algorithmSelect.value = settings.ditherAlgorithm
  const isKnox      = settings.ditherAlgorithm === 'knox'
  const isRiemersma = settings.ditherAlgorithm === 'riemersma'
  const isDizzy     = settings.ditherAlgorithm === 'dizzy'
  panelKnoxAlpha.hidden      = !isKnox
  panelRiemersmaQueue.hidden = !isRiemersma
  panelDizzyDiagonal.hidden  = !isDizzy
  panelSerpentine.hidden     = !SERPENTINE_ALGORITHMS.has(settings.ditherAlgorithm)
  panelColorMatching.hidden  = isKnox
  panelLocalVariance.hidden  = isKnox
  serpentineCheck.checked    = settings.serpentine ?? true
  const knoxPct = Math.round((settings.knoxAlpha ?? 0.5) * 100)
  el<HTMLInputElement>('sliderKnoxAlpha').value = String(knoxPct)
  el<HTMLSpanElement>('valKnoxAlpha').textContent = (knoxPct / 100).toFixed(2)
  const knoxFringePct = Math.round((settings.knoxFringe ?? 0.04) * 100)
  el<HTMLInputElement>('sliderKnoxFringe').value = String(knoxFringePct)
  el<HTMLSpanElement>('valKnoxFringe').textContent = (knoxFringePct / 100).toFixed(2)
  const knoxEdgePct = Math.round((settings.knoxEdgeSensitivity ?? 4.0) * 100)
  el<HTMLInputElement>('sliderKnoxEdge').value = String(knoxEdgePct)
  el<HTMLSpanElement>('valKnoxEdge').textContent = (knoxEdgePct / 100).toFixed(1)
  const riemQ = Math.round(settings.riemersmaQueueSize ?? 16)
  el<HTMLInputElement>('sliderRiemersmaQueue').value = String(riemQ)
  el<HTMLSpanElement>('valRiemersmaQueue').textContent = String(riemQ)
  const dizzyDiagPct = Math.round((settings.dizzyDiagonalWeight ?? 0.1) * 100)
  el<HTMLInputElement>('sliderDizzyDiagonal').value = String(dizzyDiagPct)
  el<HTMLSpanElement>('valDizzyDiagonal').textContent = (dizzyDiagPct / 100).toFixed(2)
  const pct = Math.round(settings.ditherStrength * 100)
  el<HTMLInputElement>('sliderDitherStrength').value = String(pct)
  el<HTMLSpanElement>('valDitherStrength').textContent = String(pct) + '%'
  errorSpaceSel.textContent = colorSpaceLabel[settings.errorSpace]
  distSpaceSel.textContent  = colorSpaceLabel[settings.distSpace]
  colorPresetSel.value = `${settings.errorSpace}_${settings.distSpace}`
  localVarianceCheck.checked = settings.localVarianceDetection
  expandPaletteCheck.checked = settings.expandPalette
  gamutMappingCheck.checked = settings.gamutMapping
  panelGamutBalance.hidden = !settings.gamutMapping
  setSlider('sliderGamutBalance', 'valGamutBalance', settings.gamutMappingBalance * 100, settings.gamutMappingBalance)
  gamutMethodSelect.value = settings.gamutMappingMethod
  rowGamutBalance.hidden = settings.gamutMappingMethod !== 'grey'
}

function setSlider(sliderId: string, valId: string, sliderVal: number, displayVal: number) {
  el<HTMLInputElement>(sliderId).value = String(Math.round(sliderVal))
  el<HTMLSpanElement>(valId).textContent = displayVal.toFixed(2)
}

// ── Invalidation ──────────────────────────────────────────────────────────

/** A setting of the current route changed: its results are stale. The other route's saved results stay. */
function invalidateRoute() {
  cancelRefine()
  for (const img of images) clearResult(img)
  debugDbs.hidden = true
}

/** Something both routes depend on changed (display, calibration, resize): every result is stale. */
function invalidateAll() {
  invalidateRoute()
  for (const img of images) img.saved = undefined
}

// ── DBS refine ────────────────────────────────────────────────────────────

function cancelRefine() {
  cancelPrep()
  settleRefine?.('cancelled'); settleRefine = null
  refineProgress = null; updateRefineOverlay()
  if (!dbsRun) return
  dbsRun.cancel() // terminates the workers: a strip job is synchronous, so that is the only way to stop one
  dbsRun = null
  refreshDitheredView() // drop the live per-pass preview
  updateRefineButton()
}

function updateRefineButton() {
  if (dbsRun) return // label is driven by progress messages while running
  const img = activeImage()
  btnRefineDbs.disabled = route !== 'dbs' || !img?.dithered || !img.target
  btnRefineDbs.textContent = img?.refined ? '✓ Rendered' : 'Render (DBS)'
  el<HTMLParagraphElement>('renderState').textContent = img?.refined
    ? 'Rendered. Any change to the edit or the mapping goes back to the draft.'
    : 'The preview is a fast draft. Render for the final result; export and upload render first.'
}

btnRefineDbs.addEventListener('click', () => {
  if (dbsRun) { cancelRefine(); return }
  void startRefine(dbsMaxPasses)
})

/** Workers for a refine: every core on small machines, otherwise all but one (kept for the page). */
function dbsWorkerCount(): number {
  const cores = navigator.hardwareConcurrency || 4
  return Math.max(1, Math.min(16, cores > 4 ? cores - 1 : cores))
}

type RefineOutcome = 'done' | 'cancelled' | 'failed' | 'unavailable'
let settleRefine: ((outcome: RefineOutcome) => void) | null = null
let refineOutcome: Promise<RefineOutcome> | null = null // of the render that is running, or ran last
// Progress of the running refine, for the overlay on the dithered preview
let refineProgress: { imageId: string; pass: number; maxPasses: number; fraction: number } | null = null

/** Show the refine overlay only while the image on screen is the one being refined. */
function updateRefineOverlay() {
  const p = refineProgress
  refineOverlay.hidden = !p || p.imageId !== activeId
  if (!p) return
  el<HTMLDivElement>('refineOverlayText').textContent = p.pass === 0
    ? 'Rendering with DBS…'
    : `Rendering with DBS… pass ${p.pass}/${p.maxPasses}`
  el<HTMLDivElement>('refineProgressFill').style.width = `${100 * p.fraction}%`
}

/**
 * DBS route: render an image (the active one unless given) with DBS, from its draft towards its panel
 * target. Resolves when it finishes, is cancelled, or fails.
 */
function startRefine(maxPasses: number, img: ImageFile | undefined = activeImage()): Promise<RefineOutcome> {
  if (route !== 'dbs' || dbsRun || !img?.dithered || !img.target) return Promise.resolve('unavailable')
  const outcome = new Promise<RefineOutcome>(resolve => { settleRefine = resolve })
  refineOutcome = outcome
  const settle = (o: RefineOutcome) => { settleRefine?.(o); settleRefine = null; refineProgress = null; updateRefineOverlay() }
  refineProgress = { imageId: img.id, pass: 0, maxPasses, fraction: 0 }
  updateRefineOverlay()

  const palette = getPaletteVariant(paletteGroupId, calibrationVariantId)
  const before = img.dithered
  const target = img.target // the panel target: highlight lift and gamut mapping are already in it
  const initIdx = indicesFromMeasured(before, palette)

  const run = dbsRefinePool(target, initIdx, palette, {
    viewingDistanceCm: dbsViewingDistanceCm, ppi: dbsPpi, maxPasses, useMixing: dbsUseMixing,
    onPass: (pass, _accepted, _E, idx) => {
      if (run !== dbsRun) return // cancelled
      btnRefineDbs.textContent = `Rendering… pass ${pass}/${maxPasses} (cancel)`
      if (refineProgress) { refineProgress.pass = pass; updateRefineOverlay() }
      // Live preview of the result so far; img.dithered stays the pre-refine result until done
      if (img.id === activeId) {
        const partial = measuredFromIndices(idx, target.width, target.height, palette)
        showDithered(showIdealPreview ? swapToIdeal(partial, palette) : partial)
      }
    },
  }, {
    spawn: () => new Worker(new URL('./dithering/dbs.worker.ts', import.meta.url), { type: 'module' }),
    workers: dbsWorkerCount(),
    onProgress: fraction => {
      if (run === dbsRun && refineProgress) { refineProgress.fraction = fraction; updateRefineOverlay() }
    },
  })
  dbsRun = run
  btnRefineDbs.textContent = 'Rendering… (click to cancel)'

  run.result.then(({ idx, stats }) => {
    if (run !== dbsRun) return // cancelled
    dbsRun = null
    const measured = measuredFromIndices(idx, target.width, target.height, palette)
    img.dithered = measured
    img.ideal = swapToIdeal(measured, palette)
    img.refined = true
    console.info('DBS render', stats)
    if (img.id === activeId) {
      refreshDitheredView()
      showDbsDebug(img, before, measured, palette, stats)
    }
    updateExportButtons()
    updateRefineButton()
    settle('done')
  }, (err: unknown) => {
    if (err instanceof DbsCancelled || run !== dbsRun) return
    console.error('DBS render failed', err)
    settle('failed')
    cancelRefine()
    btnRefineDbs.textContent = '✗ Render failed'
    setTimeout(updateRefineButton, 2500)
  })
  return outcome
}

/**
 * An export or upload must never be the draft. Quick route: the dithered result is final. DBS route: render
 * the image first unless it already is (or wait for its running render). False = no final result (the
 * render was cancelled or failed), so nothing should be sent.
 */
async function ensureFinal(img: ImageFile, onRendering?: () => void): Promise<boolean> {
  if (route !== 'dbs') return !!img.ideal
  if (img.refined && img.ideal) return true
  if (dbsRun) {
    // One render at a time: wait for this image's own, give way to nothing else
    if (refineProgress?.imageId !== img.id || !refineOutcome) return false
    onRendering?.()
    return (await refineOutcome) === 'done' && !!img.refined
  }
  if (!img.dithered && !(await processImage(img))) return false
  onRendering?.()
  return (await startRefine(dbsMaxPasses, img)) === 'done' && !!img.refined
}

/**
 * What a render did, shown under the previews: the render itself (summary line), how close the draft and the
 * render are to the panel target as the eye model sees them, which inks they use and how finely mixed, and
 * how much of the photo the panel can't show at all (which no render changes, only the edit).
 */
function showDbsDebug(img: ImageFile, before: ImageData, after: ImageData, palette: Palette, stats: DbsStats) {
  if (!img.refined || img.dithered !== after) return
  const n = after.width * after.height
  const reduction = (1 - stats.finalE / stats.initialE) * 100
  el<HTMLSpanElement>('dbgDbsSummary').textContent =
    `${stats.passes} pass${stats.passes !== 1 ? 'es' : ''} · ${(stats.ms / 1000).toFixed(1)} s` +
    (stats.workers ? ` on ${stats.workers} worker${stats.workers !== 1 ? 's' : ''}` : '') +
    ` · eye blur ${stats.sigmaLum.toFixed(2)}/${stats.sigmaChroma.toFixed(2)} px · ${stats.mixing ? 'measured ink mixing' : 'linear ink mixing'}`

  // Ink shares, and how finely the inks are mixed: the share of horizontally or vertically adjacent pixel
  // pairs that differ (lower = larger clumps of one ink = coarser grain)
  const tally = (image: ImageData) => {
    const idx = indicesFromMeasured(image, palette), w = image.width, h = image.height
    const counts = new Array<number>(palette.colors.length).fill(0)
    let differing = 0
    for (let y = 0, i = 0; y < h; y++) for (let x = 0; x < w; x++, i++) {
      counts[idx[i]]++
      if (x + 1 < w && idx[i] !== idx[i + 1]) differing++
      if (y + 1 < h && idx[i] !== idx[i + w]) differing++
    }
    return { shares: counts.map(c => 100 * c / n), mixed: 100 * differing / (2 * w * h - w - h) }
  }
  const draft = tally(before), render = tally(after)
  const pct = (v: number) => (v > 0 && v < 0.05 ? '<0.1' : v.toFixed(1)) + '%'
  const inkRows = palette.colors.map((c, i) =>
    `<tr><td><span style="color:rgb(${c.measured.join(',')})">■</span> ${c.name}</td><td>${pct(draft.shares[i])}</td><td>${pct(render.shares[i])}</td></tr>`).join('')

  // DBS's own measure, per pixel: the eye-filtered difference from the panel target (YyCxCz units, close to ΔE)
  const seen = (E: number) => Math.sqrt(Math.max(0, E) / n).toFixed(2)
  const g = img.gamutStats

  el<HTMLDivElement>('dbgDbsBody').innerHTML = `
    <table class="debug-table">
      <thead><tr><th>vs panel target</th><th>Draft</th><th>Render</th></tr></thead>
      <tbody>
        <tr><td data-tooltip="The difference from the panel target as the eye model sees it at the viewing distance, averaged per pixel (root mean square, in units close to ΔE). This is what the render minimises.">Seen error</td><td>${seen(stats.initialE)}</td><td>${seen(stats.finalE)}</td></tr>
        <tr><td class="debug-muted">reduction</td><td></td><td>−${reduction.toFixed(1)}%</td></tr>
        <tr><td data-tooltip="Share of neighbouring pixel pairs with different inks. Lower means larger clumps of one ink, so coarser grain.">Ink changes</td><td>${draft.mixed.toFixed(1)}%</td><td>${render.mixed.toFixed(1)}%</td></tr>
      </tbody>
    </table>
    <table class="debug-table">
      <thead><tr><th>Ink</th><th>Draft</th><th>Render</th></tr></thead>
      <tbody>${inkRows}</tbody>
    </table>
    ${g ? `<div class="debug-note">${gamutText(g)}<br>A render can't change this; the edit can.</div>` : ''}`
  debugDbs.hidden = false
}

// ── Palette badge ─────────────────────────────────────────────────────────

function updatePaletteBadge() {
  try {
    const group   = getPaletteGroup(paletteGroupId)
    const variant = getPaletteVariant(paletteGroupId, calibrationVariantId)
    paletteBadge.textContent = `${group.name} — ${variant.name}`
  } catch {
    paletteBadge.textContent = ''
  }
}

// ── Export ────────────────────────────────────────────────────────────────

type DownloadFormat = 'png' | 'png-compact' | 'bmp' | 'bin'
const DOWNLOAD_LABELS: Record<DownloadFormat, string> = { png: 'PNG', 'png-compact': 'PNG (compact)', bmp: 'BMP', bin: 'BIN' }
let downloadFormat: DownloadFormat = 'png'
const exportError = el<HTMLParagraphElement>('exportError')

function setExportError(message: string | null) {
  exportError.textContent = message ?? ''
  exportError.hidden = !message
}

function setDownloadFormat(format: DownloadFormat) {
  downloadFormat = format
  btnDownloadMain.textContent = `↓ ${DOWNLOAD_LABELS[format]}`
  splitDownloadMenu.querySelectorAll<HTMLElement>('.split-option').forEach(o => {
    if (o.dataset.format === format) o.dataset.active = ''
    else delete o.dataset.active
  })
  setExportError(null)
}

/** The raw .bin export only exists for some panels; fall back to PNG when leaving them. */
function updateRawFormatOption() {
  const available = !!DISPLAY_PRESETS.find(p => p.id === presetSelect.value)?.rawFormat
  el<HTMLButtonElement>('btnFormatBin').hidden = !available
  if (!available && downloadFormat === 'bin') setDownloadFormat('png')
  // This frame speaks neither OpenDisplay nor Gicisky, so its own upload takes their place
  el<HTMLDivElement>('bloomin8Upload').hidden = !available
  el<HTMLDivElement>('bleUpload').hidden = available
  setExportError(null)
}

function updateExportButtons() {
  const hasResult = images.some(i => i.dithered)
  btnDownloadMain.disabled = !hasResult
  btnDownloadArrow.disabled = !hasResult
  btnDownloadZip.disabled = !hasResult || images.length < 2
  btnSendBloomin8.disabled = !hasResult || !navigator.bluetooth || bloomin8Sending
  const supported = bleProtocol === 'opendisplay'
    ? bleIsSupported(paletteGroupId)
    : giciskyIsSupported(paletteGroupId)
  const canUpload = hasResult && supported
  btnUploadDevice.disabled = !canUpload
  btnUploadDeviceArrow.disabled = !canUpload
  const protocolName = bleProtocol === 'opendisplay' ? 'OpenDisplay' : 'Gicisky'
  btnUploadDevice.title = canUpload ? '' : `This palette is not supported by ${protocolName}`
}

btnDownloadMain.addEventListener('click', async () => {
  const img = images.find(i => i.id === activeId)
  if (exportRendering) { cancelRefine(); return } // a second click cancels the render it started
  if (!img?.ideal) return
  setExportError(null)
  if (!await renderForExport(img, btnDownloadMain)) return
  const rotated = applyRotationToImageData(img.ideal)
  if (downloadFormat === 'bmp') {
    downloadBlob(imageDataToBmpBlob(rotated), stripExt(img.name) + '_dithered.bmp')
  } else if (downloadFormat === 'bin') {
    const { encodeEl285tw2 } = await import('./export/el285tw2')
    try {
      downloadBlob(new Blob([encodeEl285tw2(rotated)], { type: 'application/octet-stream' }), stripExt(img.name) + '_dithered.bin')
    } catch (err: unknown) {
      setExportError(errorMessage(err))
    }
  } else {
    downloadBlob(await imageDataToBlob(rotated, downloadFormat === 'png-compact'), stripExt(img.name) + '_dithered.png')
  }
})

const btnSendBloomin8 = el<HTMLButtonElement>('btnSendBloomin8')
let bloomin8Frame: Bloomin8Frame | null = null
let bloomin8Sending = false

const BLOOMIN8_STEPS: Record<Bloomin8Step, string> = {
  checking: 'Checking if the frame is awake…',
  waking: 'Waking the frame over Bluetooth…',
  wifi: 'Waiting for the frame’s Wi-Fi. Allow local network access if the browser asks…',
  sending: 'Sending the image…',
}

function setBloomin8Status(text: string, state: 'idle' | 'ok' | 'error' = 'idle') {
  el<HTMLSpanElement>('bloomin8StatusText').textContent = text
  const status = el<HTMLParagraphElement>('bloomin8Status')
  status.classList.toggle('connected', state === 'ok')
  status.classList.toggle('error', state === 'error')
}

setBloomin8Status(navigator.bluetooth
  ? 'Wakes the frame over Bluetooth, then sends over Wi-Fi.'
  : 'Sending needs Chrome or Edge. In other browsers, download the BIN file.')

btnSendBloomin8.addEventListener('click', async () => {
  const img = images.find(i => i.id === activeId)
  if (!img?.ideal || bloomin8Sending) return
  bloomin8Sending = true
  updateExportButtons()
  try {
    const { requestFrame, sendToFrame } = await import('./ble/bloomin8')
    const { encodeEl285tw2 } = await import('./export/el285tw2')
    // The chooser first: it needs the click, which a render in between would use up
    if (!bloomin8Frame) {
      setBloomin8Status('Choose your frame in the browser’s list…')
      bloomin8Frame = await requestFrame()
    }
    // DBS route: never send the draft
    if (!await ensureFinal(img, () => setBloomin8Status('Rendering with DBS first…'))) {
      setBloomin8Status('Not sent: the render was cancelled.')
      return
    }
    // Taken now: the image on screen can change while the frame wakes up
    const data = encodeEl285tw2(applyRotationToImageData(img.ideal))
    const confirmed = await sendToFrame(bloomin8Frame, data, step => setBloomin8Status(BLOOMIN8_STEPS[step]))
    setBloomin8Status(confirmed
      ? 'Sent. The frame accepted the image and should refresh now.'
      : 'Sent. The frame answered, but the browser can’t see whether it accepted the image: check its screen.', 'ok')
  } catch (err: unknown) {
    if (isChooserCancel(err) && !bloomin8Frame) {
      setBloomin8Status('No frame chosen.')
    } else {
      console.error('Bloomin8 upload failed:', err)
      // Forget the frame, so the next try can choose another one
      bloomin8Frame = null
      setBloomin8Status(errorMessage(err), 'error')
    }
  } finally {
    bloomin8Sending = false
    updateExportButtons()
  }
})

btnDownloadArrow.addEventListener('click', (e) => {
  e.stopPropagation()
  const open = !splitDownloadMenu.hidden
  splitDownloadMenu.hidden = open
  btnDownloadArrow.setAttribute('aria-expanded', String(!open))
})

splitDownloadMenu.addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('.split-option')
  if (!btn) return
  setDownloadFormat(btn.dataset.format as DownloadFormat)
  splitDownloadMenu.hidden = true
  btnDownloadArrow.setAttribute('aria-expanded', 'false')
})

document.addEventListener('click', () => {
  if (!splitDownloadMenu.hidden) {
    splitDownloadMenu.hidden = true
    btnDownloadArrow.setAttribute('aria-expanded', 'false')
  }
  if (!splitUploadMenu.hidden) {
    splitUploadMenu.hidden = true
    btnUploadDeviceArrow.setAttribute('aria-expanded', 'false')
  }
})

btnUploadDeviceArrow.addEventListener('click', (e) => {
  e.stopPropagation()
  const open = !splitUploadMenu.hidden
  splitUploadMenu.hidden = open
  btnUploadDeviceArrow.setAttribute('aria-expanded', String(!open))
})

function isBleConnected(): boolean {
  if (bleState?.protocol === 'opendisplay') return bleState.link.connected
  if (bleState?.protocol === 'gicisky') return bleState.conn.device.gatt?.connected ?? false
  return false
}

function renderBleStatus(busyText?: string) {
  const connected = isBleConnected()
  btnConnectDevice.classList.toggle('split-option--muted', connected)
  // Disconnect also forgets a remembered device that has dropped its link.
  btnDisconnectDevice.classList.toggle('split-option--muted', !connected && !odRemembered)
  bleStatus.classList.toggle('connected', connected && !busyText)
  bleStatus.classList.toggle('error', !busyText && bleError !== null)
  bleStatusText.textContent = busyText
    ?? bleError
    ?? (connected ? `Connected${bleConnectedNote}`
      : odRemembered ? 'Disconnected (reconnects on upload)'
      : 'Not connected')
  bleStatus.title = connected ? bleDetails : ''
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// The chooser rejects with NotFoundError when the user closes it.
function isChooserCancel(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'NotFoundError'
}

function bleDisconnect() {
  if (bleState?.protocol === 'opendisplay') {
    bleState.link.dispose()
    bleState.link.device.gatt?.disconnect()
  } else if (bleState?.protocol === 'gicisky') {
    bleState.conn.device.gatt?.disconnect()
  }
  bleState = null
  odRemembered = null
  bleError = null
  renderBleStatus()
}

/** Drop the current link but keep the device for a silent reconnect. */
function bleDropLink() {
  if (bleState?.protocol === 'opendisplay') {
    bleState.link.dispose()
    bleState.link.device.gatt?.disconnect()
    bleState = null
  } else if (bleState?.protocol === 'gicisky') {
    bleDisconnect()
  }
}

function adoptOdConnection(conn: OdConnection) {
  const { link, info } = conn
  bleState = { protocol: 'opendisplay', link, info }
  odRemembered = { device: link.device, info }
  bleConnectedNote = link.session ? ' (encrypted)' : ''
  const hint = bleFastUploadHint(info)
  bleDetails = [
    bleDescribeDevice(info),
    hint,
  ].filter(Boolean).join('\n')
  link.device.addEventListener('gattserverdisconnected', () => {
    link.dispose()
    if (bleState?.protocol === 'opendisplay' && bleState.link === link) bleState = null
    renderBleStatus()
  }, { once: true })
  renderBleStatus()
}

/** Connect, showing the chooser. Returns false (with the reason shown) if it didn't. */
async function doConnect(): Promise<boolean> {
  if (!navigator.bluetooth) {
    alert('Web Bluetooth is not available in this browser. Try Chrome or Edge.')
    return false
  }
  bleError = null
  renderBleStatus('Connecting…')
  try {
    if (bleProtocol === 'opendisplay') {
      const device = await bleRequestDevice(odKeyDeviceName)
      // A different device than the remembered one: forget the old link.
      if (bleState?.protocol === 'opendisplay') bleDropLink()
      renderBleStatus(`Connecting to ${device.name ?? 'device'}…`)
      const conn = await connectWithKeys(device, (keys, sec2Uid) => bleConnect(device, keys, { sec2Uid }))
      console.info(`OpenDisplay: connected, ${bleDescribeDevice(conn.info)}`)
      const hint = bleFastUploadHint(conn.info)
      if (hint) console.info(`OpenDisplay: ${hint}`)
      adoptOdConnection(conn)
    } else {
      const conn = await giciskyConnect(giciskyDeviceInfo(presetSelect.value))
      bleState = { protocol: 'gicisky', conn }
      bleConnectedNote = ''
      bleDetails = ''
      conn.device.addEventListener('gattserverdisconnected', () => {
        bleState = null
        renderBleStatus()
      })
      renderBleStatus()
    }
    return true
  } catch (err: unknown) {
    if (!isChooserCancel(err)) {
      console.error('BLE connect failed:', err)
      bleError = errorMessage(err)
    }
    renderBleStatus()
    return false
  }
}

// Keys that worked, by device name, so each device gets its own key.
const OD_KEYS_STORAGE = 'odKeys'

function savedOdKeys(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(OD_KEYS_STORAGE) ?? '{}')
  } catch {
    return {}
  }
}

function setSavedOdKey(name: string, key: Uint8Array | null) {
  const keys = savedOdKeys()
  if (key) keys[name] = toHex(key)
  else delete keys[name]
  try {
    localStorage.setItem(OD_KEYS_STORAGE, JSON.stringify(keys))
  } catch { /* storage unavailable: keys just aren't remembered */ }
}

// Firmware 3.x binds a device's key to its 8-byte hardware ID, which the
// spec wants stored with the key (SECURITY_V2 § 4.3). By device name too.
const OD_UIDS_STORAGE = 'odUids'

function savedOdUid(name: string): Uint8Array | null {
  try {
    const hex = JSON.parse(localStorage.getItem(OD_UIDS_STORAGE) ?? '{}')[name]
    return typeof hex === 'string' && /^[0-9a-f]{16}$/.test(hex)
      ? Uint8Array.from({ length: 8 }, (_, i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16))
      : null
  } catch {
    return null
  }
}

function setSavedOdUid(name: string, uid: Uint8Array | null) {
  try {
    const uids = JSON.parse(localStorage.getItem(OD_UIDS_STORAGE) ?? '{}')
    if (uid) uids[name] = toHex(uid)
    else delete uids[name]
    localStorage.setItem(OD_UIDS_STORAGE, JSON.stringify(uids))
  } catch { /* storage unavailable */ }
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Connect with the keys to try for this device: its saved key first, then
 * the key field. A key that worked is saved for the device.
 *
 * A device that says it has no encryption while a key is set for it is only
 * connected to without encryption after asking: that reply comes before any
 * proof, so something impersonating the device could send it too.
 */
async function connectWithKeys(
  device: BluetoothDevice,
  connect: (keys: Uint8Array[], sec2Uid: Uint8Array | null) => Promise<OdConnection>
): Promise<OdConnection> {
  const name = device.name ?? null
  const savedHex = name ? savedOdKeys()[name] : undefined
  const saved = savedHex ? parseKeyInput(savedHex)?.key ?? null : null
  const keys = [saved, odMasterKey].filter((k): k is Uint8Array => k !== null)
    .filter((k, i, all) => all.findIndex(o => toHex(o) === toHex(k)) === i)
  let conn: OdConnection
  try {
    conn = await connect(keys, name ? savedOdUid(name) : null)
  } catch (err) {
    if (!(err instanceof OdAuthError && err.reason === 'not-configured')) throw err
    const ok = confirm(
      `${name ?? 'The device'} says it has no encryption set up, but a key is set for it.\n\n` +
      'That\'s expected if encryption was turned off on it. If not, something may be impersonating it.\n\n' +
      'Forget the key for this device and connect without encryption?')
    if (!ok) throw err
    if (name) {
      setSavedOdKey(name, null)
      setSavedOdUid(name, null)
    }
    if (odMasterKey) {
      odKeyInput.value = ''
      applyOdKey('')
    }
    conn = await connect([], null)
  }
  if (conn.key && name) {
    setSavedOdKey(name, conn.key)
    setSavedOdUid(name, conn.info.sec2Uid)
  }
  return conn
}

/** Make sure there is a live connection for an upload: reuse, reconnect silently, or show the chooser. */
async function ensureBleConnection(): Promise<boolean> {
  if (bleState && isBleConnected()) return true
  if (bleProtocol === 'opendisplay' && odRemembered) {
    const { device, info } = odRemembered
    bleError = null
    renderBleStatus(`Reconnecting to ${device.name ?? 'device'}…`)
    adoptOdConnection(await connectWithKeys(device, keys => bleReconnect(device, keys, info)))
    return true
  }
  return doConnect()
}

splitUploadMenu.addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('.split-option')
  if (!btn || btn.classList.contains('split-option--muted')) return
  splitUploadMenu.hidden = true
  btnUploadDeviceArrow.setAttribute('aria-expanded', 'false')

  const proto = btn.dataset.protocol as 'opendisplay' | 'gicisky' | undefined
  if (proto) {
    if (proto !== bleProtocol) {
      bleDisconnect()
      bleProtocol = proto
      const label = proto === 'opendisplay' ? '↑ OpenDisplay BLE' : '↑ Gicisky BLE'
      btnUploadDevice.textContent = label
      delete btnProtocolOpenDisplay.dataset.active
      delete btnProtocolGicisky.dataset.active
      ;(proto === 'opendisplay' ? btnProtocolOpenDisplay : btnProtocolGicisky).dataset.active = ''
      updateExportButtons()
    }
  } else if (btn.id === 'btnConnectDevice') {
    doConnect()
  } else if (btn.id === 'btnDisconnectDevice') {
    bleDisconnect()
  }
})

btnUploadDevice.addEventListener('click', async () => {
  const img = images.find(i => i.id === activeId)
  if (!img?.ideal) return
  if (!navigator.bluetooth) {
    alert('Web Bluetooth is not available in this browser. Try Chrome or Edge.')
    return
  }

  const preset = DISPLAY_PRESETS.find(p => p.id === presetSelect.value)
  if (preset && preset.id !== 'custom') {
    const deg = parseInt(bleRotation.value)
    const outW = (deg === 90 || deg === 270) ? displayHeight : displayWidth
    const outH = (deg === 90 || deg === 270) ? displayWidth  : displayHeight
    if (outW !== preset.width || outH !== preset.height) {
      const ok = confirm(
        `Rotation mismatch: the current rotation outputs ${outW}×${outH} px but the device expects ${preset.width}×${preset.height} px.\n\nUpload anyway?`
      )
      if (!ok) return
    }
  }

  const originalLabel = btnUploadDevice.textContent ?? '↑ OpenDisplay BLE'
  btnUploadDevice.classList.add('btn-sending')
  btnUploadDeviceArrow.disabled = true
  const restoreButton = () => {
    btnUploadDevice.classList.remove('btn-sending')
    btnUploadDevice.textContent = originalLabel
    updateExportButtons()
  }

  try {
    btnUploadDevice.textContent = '↑ Connecting…'
    if (!await ensureBleConnection() || !bleState) {
      restoreButton()
      return
    }
    bleError = null
    renderBleStatus()

    // DBS route: never send the draft. Rendering comes after connecting (the device chooser needs the
    // click) and can outlast the firmware's idle drop, so the link is checked again afterwards; a
    // remembered device reconnects without the chooser.
    if (route === 'dbs' && !img.refined) {
      if (!await ensureFinal(img, () => { btnUploadDevice.textContent = '↑ Rendering…' })) { restoreButton(); return }
      btnUploadDevice.textContent = '↑ Connecting…'
      if (!await ensureBleConnection() || !bleState) { restoreButton(); return }
    }

    const toEncode = rotatePixels(img.ideal.data, img.width, img.height, parseInt(bleRotation.value))

    if (bleState.protocol === 'opendisplay') {
      const problem = bleCheckCompatibility(bleState.info, toEncode.width, toEncode.height, paletteGroupId)
      if (problem && !confirm(`This image doesn't match the connected device:\n\n${problem}\n\nUpload anyway?`)) {
        restoreButton()
        return
      }
      const imageBytes = bleEncode(toEncode.data, toEncode.width, toEncode.height, paletteGroupId, bleState.info.display?.colorScheme, bleState.info.display?.panelIc)
      const send = () => {
        if (bleState?.protocol !== 'opendisplay') throw new Error('Not connected')
        return bleSend(bleState.link, imageBytes, bleState.info, (sent, total) => {
          btnUploadDevice.textContent = `↑ Sending ${Math.round((sent / total) * 100)}%…`
        })
      }
      try {
        await send()
      } catch (err) {
        // The link dropped (e.g. the firmware's idle drop just as the upload
        // started, or after rejecting frames of an ended session): reconnect
        // and send once more.
        if (!(err instanceof OdDisconnectedError) || !odRemembered) throw err
        console.info('OpenDisplay: the link dropped during the upload; reconnecting and sending again')
        bleDropLink()
        btnUploadDevice.textContent = '↑ Reconnecting…'
        await ensureBleConnection()
        await send()
      }
    } else {
      const imageBytes = giciskyEncode(toEncode.data, toEncode.width, toEncode.height, paletteGroupId, bleState.conn.deviceInfo)
      await gickySend(bleState.conn, imageBytes, (sent, total) => {
        btnUploadDevice.textContent = `↑ Sending ${Math.round((sent / total) * 100)}%…`
      })
      // Gicisky devices only start the display refresh after the BLE connection is dropped.
      // gattserverdisconnected will fire once the physical link drops and update the UI.
      bleState.conn.device.gatt?.disconnect()
    }

    btnUploadDevice.classList.remove('btn-sending')
    btnUploadDevice.textContent = '✓ Sent'
    setTimeout(() => {
      btnUploadDevice.textContent = originalLabel
      updateExportButtons()
    }, 2000)
  } catch (err: unknown) {
    console.error('BLE upload failed:', err)
    // Drop the link (its state is unknown after a failure) but keep the
    // device, so the next upload reconnects without the chooser.
    bleDropLink()
    if (isChooserCancel(err)) {
      restoreButton()
      return
    }
    bleError = errorMessage(err)
    renderBleStatus()
    btnUploadDevice.classList.remove('btn-sending')
    btnUploadDevice.textContent = '✗ Error'
    setTimeout(restoreButton, 2500)
  }
})

// A render started by an export button: the button shows it, and a second click cancels it
let exportRendering = false

/** DBS route: render before a download if needed, showing it on the button. False = don't export. */
async function renderForExport(img: ImageFile, button: HTMLButtonElement): Promise<boolean> {
  if (route !== 'dbs' || img.refined) return true
  const label = button.textContent
  exportRendering = true
  const ok = await ensureFinal(img, () => { button.textContent = 'Rendering… (cancel)' })
  exportRendering = false
  button.textContent = label
  return ok
}

let zipRunning = false
btnDownloadZip.addEventListener('click', async () => {
  if (zipRunning) { cancelRefine(); return } // DBS route: a second click cancels the renders
  zipRunning = true
  const label = btnDownloadZip.textContent
  try {
    const { default: JSZip } = await import('jszip')
    const zip = new JSZip()

    for (const [k, img] of images.entries()) {
      // Process if not yet done
      if (!img.dithered && !(await processImage(img))) return // a settings change stopped it
      // DBS route: every image is rendered, one after the other (about a minute each at 1200×1600)
      if (route === 'dbs' && !img.refined) {
        const ok = await ensureFinal(img, () => { btnDownloadZip.textContent = `Rendering ${k + 1}/${images.length}… (cancel)` })
        if (!ok) return // cancelled (the button, or a settings change) or failed: no half-rendered ZIP
      }
      const ideal = img.ideal
      if (!ideal) continue
      // The ZIP holds PNGs; they are compact when that is the chosen download format.
      const blob = await imageDataToBlob(applyRotationToImageData(ideal), downloadFormat === 'png-compact')
      zip.file(stripExt(img.name) + '_dithered.png', blob)
    }

    const zipBlob = await zip.generateAsync({ type: 'blob' })
    downloadBlob(zipBlob, 'opendithering_export.zip')
  } finally {
    zipRunning = false
    btnDownloadZip.textContent = label
  }
})

function imageDataToBmpBlob(data: ImageData): Blob {
  const { width: W, height: H } = data
  const rowStride = Math.ceil(W * 3 / 4) * 4  // rows padded to 4-byte boundary
  const pixelDataSize = rowStride * H
  const buf = new ArrayBuffer(54 + pixelDataSize)
  const view = new DataView(buf)
  const bytes = new Uint8Array(buf)

  // BMP file header
  bytes[0] = 0x42; bytes[1] = 0x4D               // 'BM'
  view.setUint32(2, 54 + pixelDataSize, true)     // file size
  view.setUint32(6, 0, true)                      // reserved
  view.setUint32(10, 54, true)                    // pixel data offset

  // BITMAPINFOHEADER
  view.setUint32(14, 40, true)                    // header size
  view.setInt32(18, W, true)                      // width
  view.setInt32(22, H, true)                      // height (positive = bottom-to-top)
  view.setUint16(26, 1, true)                     // color planes
  view.setUint16(28, 24, true)                    // bits per pixel
  view.setUint32(30, 0, true)                     // BI_RGB (no compression)
  view.setUint32(34, pixelDataSize, true)
  // remaining DIB fields (resolution, palette) left as 0

  // Pixel data: bottom-to-top rows, BGR channel order
  const src = data.data
  for (let y = 0; y < H; y++) {
    const dstRow = 54 + (H - 1 - y) * rowStride
    const srcRow = y * W * 4
    for (let x = 0; x < W; x++) {
      const s = srcRow + x * 4
      const d = dstRow + x * 3
      bytes[d]     = src[s + 2]  // B
      bytes[d + 1] = src[s + 1]  // G
      bytes[d + 2] = src[s]      // R
    }
  }

  return new Blob([buf], { type: 'image/bmp' })
}

function applyRotationToImageData(data: ImageData): ImageData {
  const deg = parseInt(bleRotation.value)
  if (deg === 0) return data
  const r = rotatePixels(data.data, data.width, data.height, deg)
  const copy = new Uint8ClampedArray(r.data.length)
  copy.set(r.data)
  return new ImageData(copy, r.width, r.height)
}

// Encoded straight from the pixel bytes, never via canvas.toBlob(): browsers with
// anti-fingerprinting protection add noise to canvas readback (see src/export/png.ts).
async function imageDataToBlob(data: ImageData, compact = false): Promise<Blob> {
  const { encodePng } = await import('./export/png')
  // Indexed PNGs list the calibration's ideal colours first, so a palette index is the ink's position.
  const paletteOrder = getPaletteVariant(paletteGroupId, calibrationVariantId).colors.map(c => c.ideal)
  return new Blob([encodePng(data, { compact, paletteOrder })], { type: 'image/png' })
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url; a.download = filename; a.click()
  setTimeout(() => URL.revokeObjectURL(url), 10000)
}

function stripExt(name: string): string {
  return name.replace(/\.[^.]+$/, '')
}

// ── Zoom / pan ─────────────────────────────────────────────────────────────

let zoomed = false
let panX = 0
let panY = 0
let dragStart: { mouseX: number; mouseY: number; panX: number; panY: number } | null = null
let dragMoved = 0

function applyPan() {
  const t = `translate(${-panX}px, ${-panY}px)`
  canvasOrig.style.transform = t
  canvasDith.style.transform = t
}

function clampPan(x: number, y: number): [number, number] {
  const vw = viewportOrig.clientWidth
  const vh = viewportOrig.clientHeight
  const cw = canvasDith.width
  const ch = canvasDith.height
  return [
    Math.round(Math.min(Math.max(x, 0), Math.max(0, cw - vw))),
    Math.round(Math.min(Math.max(y, 0), Math.max(0, ch - vh))),
  ]
}

function enterZoom(imgX: number, imgY: number) {
  const vw = viewportOrig.clientWidth
  // Cap frozen height to the canvas's 1:1 pixel height. Without this, portrait
  // images produce a viewport taller than the canvas, leaving empty click area
  // below that immediately exits zoom mode.
  const zoomH = Math.min(viewportOrig.clientHeight, canvasDith.height)
  viewportOrig.style.height = `${zoomH}px`
  viewportDith.style.height = `${zoomH}px`

  viewportOrig.classList.add('zoomed')
  viewportDith.classList.add('zoomed')
  zoomed = true

  // Portrait images at 1:1 may be narrower/shorter than the viewport — no
  // panning is possible. Use zoom-out cursor so the click-to-return hint is clear.
  const canPan = canvasDith.width > vw || canvasDith.height > zoomH
  viewportOrig.classList.toggle('no-pan', !canPan)
  viewportDith.classList.toggle('no-pan', !canPan)

  ;[panX, panY] = clampPan(imgX - vw / 2, imgY - zoomH / 2)
  applyPan()
}

function exitZoom() {
  zoomed = false
  viewportOrig.classList.remove('zoomed', 'no-pan')
  viewportDith.classList.remove('zoomed', 'no-pan')
  viewportOrig.style.height = ''
  viewportDith.style.height = ''
  panX = 0; panY = 0
  canvasOrig.style.transform = ''
  canvasDith.style.transform = ''
}

function setupViewportListeners(viewport: HTMLDivElement, canvas: HTMLCanvasElement, fit: HTMLCanvasElement) {
  viewport.addEventListener('mousedown', e => {
    if (!zoomed || viewportOrig.classList.contains('no-pan')) return
    e.preventDefault()
    dragStart = { mouseX: e.clientX, mouseY: e.clientY, panX, panY }
    dragMoved = 0
    viewportOrig.classList.add('dragging')
    viewportDith.classList.add('dragging')
  })

  viewport.addEventListener('click', e => {
    if (dragMoved > 5) return
    if (zoomed) {
      exitZoom()
      return
    }
    if (!canvas.width) return
    // Convert click position to canvas pixel coordinates, measured on the
    // canvas actually on screen (the fit view's, when that is shown)
    const rect = (viewport.classList.contains('fit-active') ? fit : canvas).getBoundingClientRect()
    const imgX = (e.clientX - rect.left) * (canvas.width  / rect.width)
    const imgY = (e.clientY - rect.top)  * (canvas.height / rect.height)
    enterZoom(imgX, imgY)
  })
}

setupViewportListeners(viewportOrig, canvasOrig, canvasOrigFit)
setupViewportListeners(viewportDith, canvasDith, canvasDithFit)

document.addEventListener('mousemove', e => {
  if (!dragStart) return
  const dx = e.clientX - dragStart.mouseX
  const dy = e.clientY - dragStart.mouseY
  dragMoved = Math.abs(dx) + Math.abs(dy)
  ;[panX, panY] = clampPan(dragStart.panX - dx, dragStart.panY - dy)
  applyPan()
})

document.addEventListener('mouseup', () => {
  if (!dragStart) return
  dragStart = null
  viewportOrig.classList.remove('dragging')
  viewportDith.classList.remove('dragging')
})

// ── OpenDisplay key input ──────────────────────────────────────────────────

function applyOdKey(value: string) {
  const parsed = parseKeyInput(value)
  odMasterKey = parsed?.key ?? null
  odKeyDeviceName = parsed?.deviceName ?? null
  if (!value.trim()) {
    odKeyStatus.textContent = ''
    odKeyStatus.style.color = ''
    odKeyStatus.title = ''
    localStorage.removeItem('odMasterKey')
  } else if (parsed) {
    odKeyStatus.textContent = '✓'
    odKeyStatus.style.color = '#4caf50'
    odKeyStatus.title = [
      parsed.deviceName ? `Device link for ${parsed.deviceName}: Connect lists only that device.` : null,
      parsed.key ? null : 'The link has no key in it (the device has no encryption, or hides its key).',
    ].filter(Boolean).join(' ')
    localStorage.setItem('odMasterKey', value.trim())
  } else {
    odKeyStatus.textContent = '✗'
    odKeyStatus.style.color = 'var(--danger)'
    odKeyStatus.title = 'Not a device link (opendisplay.org/l/?…) or a 32-character hex key'
    localStorage.removeItem('odMasterKey')
  }
}

odKeyInput.addEventListener('input', () => applyOdKey(odKeyInput.value))

// Restore key from previous session
const savedKey = localStorage.getItem('odMasterKey')
if (savedKey) {
  odKeyInput.value = savedKey
  applyOdKey(savedKey)
}

// ── Init ──────────────────────────────────────────────────────────────────

populateSelects()
syncSlidersFromSettings()
syncPanelMapControls()
applyRouteUi()
updatePaletteBadge()
renderSwatches()

// Set initial display preset
buildCascadeMenu()
presetSelect.value = 'seeed-reterminal-e1002'
updatePresetLabel()
applyPresetPpi(presetSelect.value)

// ── Tooltips ──────────────────────────────────────────────────────────────────
{
  const tt = document.createElement('div')
  tt.id = 'tooltip'
  tt.hidden = true
  document.body.appendChild(tt)
  let cur: HTMLElement | null = null

  document.addEventListener('mouseover', e => {
    const t = (e.target as Element).closest<HTMLElement>('[data-tooltip]')
    if (t === cur) return
    cur = t ?? null
    tt.hidden = true
    if (!t) return
    tt.textContent = t.dataset.tooltip!
    const r = t.getBoundingClientRect()
    const left = Math.max(4, Math.min(r.left, window.innerWidth - 244))
    tt.style.left = `${left}px`
    tt.style.top = `${r.bottom + 5}px`
    tt.hidden = false
  })
}
setDimsEditable(false)
