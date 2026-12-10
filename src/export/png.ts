// PNG encoder that works straight from pixel bytes.
//
// Export must not go through a canvas (`canvas.toBlob` / `toDataURL` /
// `getImageData`): browsers with anti-fingerprinting protection add noise of
// ±1–2 per channel to anything read back from a canvas, and the exported file
// must hold the palette's exact ideal colours for firmware and tools that
// match colours exactly.
//
// Default output: 8-bit truecolour (RGB), or RGBA when any pixel isn't opaque.
// With `compact`, an opaque image with few colours is written in the smallest
// PNG type that still decodes to exactly the same colours:
//   - greys on an even 1-, 2- or 4-bit scale (0/255, steps of 85, steps of 17)
//     → greyscale at that bit depth (colour type 0);
//   - up to 16 colours → indexed colour (type 3) at 1, 2 or 4 bits;
//   - other greys → 8-bit greyscale; up to 256 colours → 8-bit indexed.
// Filter type 0 on every scanline: dithered images are a handful of flat
// colours, which deflate handles best unfiltered.

import { deflate } from 'pako'

export interface PixelData {
  data: Uint8ClampedArray | Uint8Array   // RGBA, 4 bytes per pixel
  width: number
  height: number
}

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

let crcTable: Uint32Array | null = null

function crc32(bytes: Uint8Array, start: number, end: number): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcTable[n] = c >>> 0
    }
  }
  let c = 0xffffffff
  for (let i = start; i < end; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/** Writes one chunk (length, type, data, CRC) at `offset`; returns the offset after it. */
function writeChunk(out: Uint8Array, offset: number, type: string, body: Uint8Array): number {
  const view = new DataView(out.buffer)
  view.setUint32(offset, body.length)
  for (let i = 0; i < 4; i++) out[offset + 4 + i] = type.charCodeAt(i)
  out.set(body, offset + 8)
  const end = offset + 8 + body.length
  view.setUint32(end, crc32(out, offset + 4, end))   // CRC covers type + data
  return end + 4
}

export interface PngOptions {
  /** Write the smallest PNG type that decodes to the same colours (see the file header). */
  compact?: boolean
  /**
   * Colours that get the first palette indexes of an indexed PNG, in this order
   * (e.g. the palette variant's ideal colours, so index = ink). Colours of the
   * image that aren't listed follow in order of first appearance; listed colours
   * the image doesn't use still get their entry.
   */
  paletteOrder?: readonly (readonly [number, number, number])[]
}

interface Layout {
  colorType: 0 | 2 | 3 | 6
  bitDepth: 1 | 2 | 4 | 8
  /** PLTE contents (indexed only). */
  plte?: Uint8Array
  /** Sample value per packed 0xRRGGBB colour (greyscale and indexed). */
  sampleOf?: Map<number, number>
}

function isOpaque(data: PixelData['data']): boolean {
  for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) return false
  return true
}

/** Picks the compact layout, or null when the image needs truecolour. */
function compactLayout(data: PixelData['data'], order: PngOptions['paletteOrder']): Layout | null {
  // Distinct colours in order of first appearance; give up beyond 256.
  const seen = new Set<number>()
  let last = -1
  for (let i = 0; i < data.length; i += 4) {
    const key = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2]
    if (key === last) continue
    last = key
    if (!seen.has(key)) {
      if (seen.size === 256) return null
      seen.add(key)
    }
  }
  const used = [...seen]

  const grey = used.every(k => (k >> 16) === ((k >> 8) & 0xff) && (k >> 16) === (k & 0xff))
  if (grey) {
    // Smallest depth whose levels (multiples of 255 / (2^depth − 1)) hold every grey used.
    for (const bitDepth of [1, 2, 4] as const) {
      const step = 255 / ((1 << bitDepth) - 1)
      if (used.every(k => (k & 0xff) % step === 0)) {
        return { colorType: 0, bitDepth, sampleOf: new Map(used.map(k => [k, (k & 0xff) / step])) }
      }
    }
  }

  // Palette entries: the caller's colours first, then the rest as they appear.
  const entries: number[] = []
  const inEntries = new Set<number>()
  for (const [r, g, b] of order ?? []) {
    const key = (r << 16) | (g << 8) | b
    if (!inEntries.has(key)) { inEntries.add(key); entries.push(key) }
  }
  for (const key of used) {
    if (!inEntries.has(key)) { inEntries.add(key); entries.push(key) }
  }

  if (entries.length > 16 && grey) {
    return { colorType: 0, bitDepth: 8, sampleOf: new Map(used.map(k => [k, k & 0xff])) }
  }
  if (entries.length > 256) return null   // only when paletteOrder adds unused colours
  const bitDepth = entries.length <= 2 ? 1 : entries.length <= 4 ? 2 : entries.length <= 16 ? 4 : 8
  const plte = new Uint8Array(entries.length * 3)
  entries.forEach((k, i) => { plte[i * 3] = k >> 16; plte[i * 3 + 1] = (k >> 8) & 0xff; plte[i * 3 + 2] = k & 0xff })
  return { colorType: 3, bitDepth, plte, sampleOf: new Map(entries.map((k, i) => [k, i])) }
}

/** Scanlines of one sample per pixel at `bitDepth` bits, each row starting on a byte, leftmost pixel in the high bits. */
function packSamples(img: PixelData, layout: Layout): Uint8Array {
  const { data, width, height } = img
  const { bitDepth } = layout
  const sampleOf = layout.sampleOf!
  const stride = 1 + Math.ceil(width * bitDepth / 8)
  const raw = new Uint8Array(stride * height)   // filter bytes stay 0
  let lastKey = -1, lastSample = 0
  for (let y = 0; y < height; y++) {
    const row = y * stride + 1
    let s = y * width * 4
    for (let x = 0; x < width; x++, s += 4) {
      const key = (data[s] << 16) | (data[s + 1] << 8) | data[s + 2]
      if (key !== lastKey) { lastKey = key; lastSample = sampleOf.get(key)! }
      const bit = x * bitDepth
      raw[row + (bit >> 3)] |= lastSample << (8 - bitDepth - (bit & 7))
    }
  }
  return raw
}

/** Truecolour scanlines: one filter byte (0 = none), then RGB or RGBA per pixel. */
function packTruecolour(img: PixelData, alpha: boolean): Uint8Array {
  const { data, width, height } = img
  const stride = 1 + width * (alpha ? 4 : 3)
  const raw = new Uint8Array(stride * height)
  for (let y = 0; y < height; y++) {
    let d = y * stride + 1
    let s = y * width * 4
    for (let x = 0; x < width; x++, s += 4) {
      raw[d++] = data[s]
      raw[d++] = data[s + 1]
      raw[d++] = data[s + 2]
      if (alpha) raw[d++] = data[s + 3]
    }
  }
  return raw
}

export function encodePng(img: PixelData, options: PngOptions = {}): Uint8Array<ArrayBuffer> {
  const { data, width, height } = img
  if (data.length !== width * height * 4) throw new Error('encodePng: data size does not match dimensions')

  const opaque = isOpaque(data)
  const layout: Layout =
    (options.compact && opaque && compactLayout(data, options.paletteOrder)) ||
    { colorType: opaque ? 2 : 6, bitDepth: 8 }
  const raw = layout.sampleOf ? packSamples(img, layout) : packTruecolour(img, !opaque)
  // Level 9 costs little on the small compact scanlines; truecolour stays at 6 for speed.
  const idat = deflate(raw, { level: layout.sampleOf ? 9 : 6 })

  const ihdr = new Uint8Array(13)
  const ihdrView = new DataView(ihdr.buffer)
  ihdrView.setUint32(0, width)
  ihdrView.setUint32(4, height)
  ihdr[8] = layout.bitDepth
  ihdr[9] = layout.colorType
  // compression, filter and interlace methods stay 0

  const plteSize = layout.plte ? 12 + layout.plte.length : 0
  const out = new Uint8Array(SIGNATURE.length + (12 + ihdr.length) + plteSize + (12 + idat.length) + 12)
  out.set(SIGNATURE, 0)
  let o = SIGNATURE.length
  o = writeChunk(out, o, 'IHDR', ihdr)
  if (layout.plte) o = writeChunk(out, o, 'PLTE', layout.plte)
  o = writeChunk(out, o, 'IDAT', idat)
  writeChunk(out, o, 'IEND', new Uint8Array(0))
  return out
}
