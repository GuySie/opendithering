// PNG encoder that works straight from pixel bytes.
//
// Export must not go through a canvas (`canvas.toBlob` / `toDataURL` /
// `getImageData`): browsers with anti-fingerprinting protection add noise of
// ±1–2 per channel to anything read back from a canvas, and the exported file
// must hold the palette's exact ideal colours for firmware and tools that
// match colours exactly.
//
// Output: 8-bit truecolour (RGB), or RGBA when any pixel isn't opaque.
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

export function encodePng(img: PixelData): Uint8Array<ArrayBuffer> {
  const { data, width, height } = img
  if (data.length !== width * height * 4) throw new Error('encodePng: data size does not match dimensions')

  let opaque = true
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 255) { opaque = false; break }
  }
  const channels = opaque ? 3 : 4

  // Scanlines: one filter byte (0 = none) followed by the row's samples.
  const stride = 1 + width * channels
  const raw = new Uint8Array(stride * height)
  for (let y = 0; y < height; y++) {
    let d = y * stride + 1
    let s = y * width * 4
    for (let x = 0; x < width; x++, s += 4) {
      raw[d++] = data[s]
      raw[d++] = data[s + 1]
      raw[d++] = data[s + 2]
      if (!opaque) raw[d++] = data[s + 3]
    }
  }
  const idat = deflate(raw, { level: 6 })

  const ihdr = new Uint8Array(13)
  const ihdrView = new DataView(ihdr.buffer)
  ihdrView.setUint32(0, width)
  ihdrView.setUint32(4, height)
  ihdr[8] = 8                    // bit depth
  ihdr[9] = opaque ? 2 : 6       // colour type: truecolour / truecolour + alpha
  // compression, filter and interlace methods stay 0

  const out = new Uint8Array(SIGNATURE.length + (12 + ihdr.length) + (12 + idat.length) + 12)
  out.set(SIGNATURE, 0)
  let o = SIGNATURE.length
  o = writeChunk(out, o, 'IHDR', ihdr)
  o = writeChunk(out, o, 'IDAT', idat)
  writeChunk(out, o, 'IEND', new Uint8Array(0))
  return out
}
