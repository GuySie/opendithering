// Raw image format of the EL285TW2 panel (Bloomin8 28.5" frame, POST /image/dataUpload):
// 2160×3060 portrait, 4 bits per pixel, left pixel in the high nibble, rows top to bottom,
// no header. The frame discards files of any other length without refreshing.
// Vendor reference: https://bloomin8.readme.io/reference/post_image-dataupload

import { packRows } from './pack'
import type { PixelData } from './png'

export const EL285TW2_WIDTH = 2160
export const EL285TW2_HEIGHT = 3060

// Panel code per `ideal` colour (src/palettes/spectra6.ts and spectra14.ts). Not OpenDisplay's
// codes. 0x0 isn't a colour: it leaves the pixel as it was in the previous image.
const CODES: [r: number, g: number, b: number, code: number][] = [
  [0, 0, 0, 0x1],        // black
  [255, 255, 255, 0x2],  // white
  [255, 255, 0, 0x3],    // yellow
  [255, 0, 0, 0x4],      // red
  [255, 128, 0, 0x5],    // orange
  [0, 0, 255, 0x6],      // blue
  [0, 255, 0, 0x7],      // green
  [0, 155, 171, 0x8],    // cyan
  [162, 232, 45, 0x9],   // yellow-green
  [0, 133, 109, 0xa],    // teal
  [0, 61, 176, 0xb],     // dark-blue
  [18, 139, 255, 0xc],   // light-blue
  [106, 3, 0, 0xd],      // deep-red ("Purple" in the vendor docs)
  [255, 84, 74, 0xe],    // pink
]

const CODE_BY_RGB = new Map(CODES.map(([r, g, b, code]) => [(r << 16) | (g << 8) | b, code]))

/** Encode an already rotated `ideal` image. Throws on a wrong size or a colour the panel has no code for. */
export function encodeEl285tw2(img: PixelData): Uint8Array<ArrayBuffer> {
  if (img.width !== EL285TW2_WIDTH || img.height !== EL285TW2_HEIGHT) {
    throw new Error(`The image is ${img.width}×${img.height} px after rotation, but this panel needs ${EL285TW2_WIDTH}×${EL285TW2_HEIGHT}. Check the Rotation setting.`)
  }
  return packRows(new Uint8ClampedArray(img.data.buffer, img.data.byteOffset, img.data.length), img.width, img.height, 4, (r, g, b) => {
    const code = CODE_BY_RGB.get((r << 16) | (g << 8) | b)
    // No nearest-colour fallback: it would hide a wrong palette
    if (code === undefined) throw new Error(`The image contains a colour this panel has no code for: RGB ${r}, ${g}, ${b}.`)
    return code
  })
}
