// Pack per-pixel codes of `bits` bits each (1, 2 or 4), MSB = leftmost pixel,
// zero-padding the end of every row to a whole byte. Packs columns x0..x1-1.
export function packRows(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  bits: 1 | 2 | 4,
  code: (r: number, g: number, b: number) => number,
  x0 = 0,
  x1 = width
): Uint8Array<ArrayBuffer> {
  const perByte = 8 / bits
  const rowBytes = Math.ceil((x1 - x0) / perByte)
  const out = new Uint8Array(rowBytes * height)
  for (let y = 0; y < height; y++) {
    for (let x = x0; x < x1; x++) {
      const p = (y * width + x) * 4
      const col = x - x0
      const shift = 8 - bits * (col % perByte + 1)
      out[y * rowBytes + Math.floor(col / perByte)] |= code(pixels[p], pixels[p + 1], pixels[p + 2]) << shift
    }
  }
  return out
}
