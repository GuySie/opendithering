import type { PaletteGroup } from '../types'

// Spectra 6 panel driven with 14 colour codes (4-bit raw upload): the same pigments, in more waveform
// states. For the eight extra colours `ideal` only identifies the ink in the export, it isn't how the
// colour looks; src/export/el285tw2.ts maps it to the panel's code. Code 0xD is "Purple" in the vendor
// docs but measures as a deep red.
export const spectra14Group: PaletteGroup = {
  id: 'spectra14',
  name: 'Spectra 6 extended (14-color)',
  variants: [
    {
      // CHNSpec CR30, Bloomin8 28.5" (EL285TW2, 2160x3060), panel temperature entered as 21 °C, 2026-12-22.
      // sRGB under D65/2° from raw reflectance spectra (epaper-colorcal). Average of 10 reads per
      // color across two seatings (5 each, the second after explicit black/white calibration), which
      // agreed to within ΔE00 1.0 per color. Blue and dark-blue are outside sRGB (red clamped to 0).
      // Raw spectra: bloomin8_14.spectra.json, bloomin8_14_cal.spectra2.json (not in this repo).
      id: 'spectra14-guysie-28in5',
      name: 'guysie (28.5")',
      colors: [
        { name: 'black', measured: [40, 37, 64], ideal: [0, 0, 0] },
        { name: 'white', measured: [137, 150, 154], ideal: [255, 255, 255] },
        { name: 'yellow', measured: [146, 142, 9], ideal: [255, 255, 0] },
        { name: 'red', measured: [110, 22, 15], ideal: [255, 0, 0] },
        { name: 'blue', measured: [0, 65, 134], ideal: [0, 0, 255] },
        { name: 'green', measured: [38, 86, 71], ideal: [0, 255, 0] },
        { name: 'orange', measured: [132, 48, 25], ideal: [255, 128, 0] },
        { name: 'cyan', measured: [10, 78, 101], ideal: [0, 155, 171] },
        { name: 'yellow-green', measured: [51, 91, 55], ideal: [162, 232, 45] },
        { name: 'teal', measured: [16, 74, 78], ideal: [0, 133, 109] },
        { name: 'dark-blue', measured: [0, 51, 111], ideal: [0, 61, 176] },
        { name: 'light-blue', measured: [61, 102, 143], ideal: [18, 139, 255] },
        { name: 'deep-red', measured: [88, 36, 39], ideal: [106, 3, 0] },
        { name: 'pink', measured: [120, 65, 65], ideal: [255, 84, 74] },
      ],
    },
  ],
}
