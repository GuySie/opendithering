# OpenDithering

A static web app that dithers images for e-paper displays. Runs entirely in the browser (Canvas API, no server). Deployable to GitHub Pages.

## Commands

```bash
npm install       # install dependencies
npm run dev       # dev server at http://localhost:5173
npm run build     # type-check + production build into dist/
npm run preview   # serve the dist/ build locally
npm run bench     # S-CIELAB benchmark of all algorithms + DBS (see "Benchmark" below)
```

## Architecture

### Key concept: dual-palette system

Every palette color carries two RGB triplets:
- `measured` — the color as it actually appears on the physical device (calibrated from real hardware)
- `ideal` — the RGB value the device firmware expects to produce that color

Dithering runs against `measured` colors so that the error diffusion matches what the eye will see on the device. After dithering, a palette swap replaces every `measured` pixel with its `ideal` counterpart. The **preview always shows measured colors** (realistic appearance); the **exported PNG uses ideal colors** (for firmware).

### Palette groups and calibration variants

Palettes are organised as `PaletteGroup`s. Each group (e.g. `spectra6`) holds one or more `Palette` variants — each variant is a complete set of `measured`+`ideal` colors for that ink type. The registry auto-generates an **"Ideal"** variant for every group by mapping each color's `ideal` as its `measured`; this lets users dither against the firmware's reference values directly (no remapping step needed, since measured === ideal).

The UI shows a **Calibration** dropdown (always visible) and a row of **color swatches** below it. Each swatch is split: the top half shows the measured color, the bottom half shows the ideal color.

**Variant naming convention:** use the source name as the variant name (e.g. `EPDOptimize`, `aitjcize`). If the origin is unknown, use `Estimated`. The auto-generated variant is always named `Ideal`. Do not use "Default".

**Current variant sources:**
- `spectra6` — **OpenDisplay**: `OpenDisplay/epaper-dithering` `measured_palettes.rs` (`SPECTRA_7_3_6COLOR_V2`), iPhone 15 Pro Max ProRAW + Affinity v3, A4 paper white reference, 2026-03-15, 7.3" panel; **EPDOptimize**: `paperlesspaper/epdoptimize` `default-palettes.json` (`spectra6` entry); **aitjcize**: `aitjcize/esp32-photoframe` `main/color_palette.c` (`color_palette_get_defaults`); **Wenting**: `mattcarter11/eink-dithering-tester` `src/config.js` (`wenting` const); **EPDOptimize (Legacy)**: independently confirmed by Rayman, Parallax forums post 177818 (2026-01-11), `SPECTRA6_REAL_WORD_RGB`; **guysie**: CHNSpec CR30, D65/2°, measured directly as sRGB from raw reflectance spectra (`colour.XYZ_to_sRGB` on D65-integrated XYZ, via `epaper-colorcal`; not Lab-sourced), average of 10 reads per color across two independent sessions (5 each, agreeing to within ΔE 0.1–0.5 per color; raw data: `epaper-colorcal`'s `reference/spectra_7_3_6color_cr30_*.json`, field `srgb_d65`), 26 °C ambient, 2026-07-30, 7.3" panel; **guysie (22 °C)**: same CR30, method and 7.3" panel as **guysie**, re-measured at 22 °C on 2026-10-18, average of 40 reads per color across 8 independent sessions (5 each; sessions 8 and 10 of 10 excluded for reading red more saturated than the rest; each kept session within ΔE 0.72 of the pool; raw data: `epaper-colorcal`'s `reference/spectra_7_3_6color_cr30_22c_*.json`). Kept alongside the 26 °C entry so the panel's temperature dependence stays visible (ΔE up to 3.9, black and green ~3 L\* lighter at 22 °C; temperature and panel aging not separable); **guysie (7.09")**: same CR30 and method, average of 40 reads per color across 8 independent sessions (5 each; sessions 5 and 10 of 10 excluded as slightly bright — calibration offset / stray light on black; each kept session within ΔE 0.37 of the pool; raw data: `epaper-colorcal`'s `reference/spectra_7_09_6color_cr30_*.json`), 22 °C ambient, 2026-10-18, 7.09" 1200×1600 panel; **GoodDisplay**: GDEP133C02 13.3" datasheet rev 1.0 (2024-05-30) §8.1 typical L\*a\*b\* values (Eye-One Pro3 Plus spectrophotometer, 25 °C), absolute D65/2° Lab→sRGB conversion
- `acep` — **EPDOptimize**: `paperlesspaper/epdoptimize` `default-palettes.json` (`acep` entry)
- `bw`, `bwr`, `grayscale4`, `grayscale8` — **Estimated**: origin unknown; do not label as calibrated
- `bwry` — **OpenDisplay**: `OpenDisplay/epaper-dithering` `measured_palettes.rs` (`BWRY_3_97`), iPhone RAW, paper reference, 2026-03-06, EP397YR 3.97" 800×480 panel; **Estimated**: origin unknown; do not label as calibrated
- `grayscale16` — **Estimated**: origin unknown; **Measured**: photographed from a physical Seeed reTerminal E1003 panel (guysie)

To add a calibration variant to an existing palette, add another `Palette` entry to its `variants` array in the palette file. The registry picks it up automatically.

**Lab-sourced variants:** when a measurement originates as CIELAB (colorimeter or datasheet), record it in the optional `measuredLab` field (`[L*, a*, b*]`, D65/2°, absolute — no white normalisation). The registry derives `measured` sRGB from it at registration via `labToRgb()` in `src/processing/colorspace.ts`, so all Lab-sourced variants share one canonical conversion; the `measured` value written in the file is just a readable cache of that derivation. Variants measured directly in RGB omit `measuredLab`.

### Processing pipeline (order matters)

Implemented in `src/processing/pipeline.ts`:

1. **Resize** — cover / contain / stretch / none (`src/processing/resize.ts`)
2. **Clarity** — midtone-weighted unsharp mask (`applyClarity` in `src/processing/tone.ts`); weight peaks at 50% grey and fades at black/white so quantised extremes are unaffected; positive = sharpen, negative = blur; applied before DRC so tone compression doesn't amplify sharpening artefacts
3. **Dynamic range compression** — maps luminance into the display's actual `[black_Y, white_Y]` range using Rec. 709 coefficients and sRGB↔linear conversion. With `drcMode: 'whitepoint'` ("Panel white point", experimental) steps 3 and 4 swap: the tone curve runs first, then `mapToPanelWhitePoint()` adapts the colour balance to the panel's measured white before compressing — see "Panel white point mapping" below
4. **Tone mapping** — contrast mode (scale around midpoint) or S-curve (strength / shadowBoost / highlightCompress / midpoint)
5. **Saturation** — HSL-space channel scaling, followed immediately by `applyHueSatBands` (per-hue saturation multipliers for Red / Yellow / Green / Cyan / Blue / Magenta)
6. **Exposure** — linear multiply + clamp
7. **Channel gains** — per-channel R/G/B multipliers for color grading (`redGain`, `greenGain`, `blueGain`)
7.5. **Gamut mapping** (optional, `gamutMapping`) — pulls target colours the panel can't reproduce onto the boundary of its gamut (`src/processing/gamut.ts`, see "Gamut mapping" below)
8. **Dithering** — selected algorithm against `measured` palette colors (or expanded palette if `expandPalette` is on)
8. **Remap primaries** — if `expandPalette` was used, pixels that landed on a pure primary are remapped back to the nearest original measured color before export or preview
9. **Palette swap** — measured → ideal (export only)

Steps 1.5–7.5 are `applyAdjustments(img, palette, settings)` and step 8 (incl. Expand palette) is `ditherStep(img, palette, settings)`, both exported so the benchmark runs the exact same code without the canvas-dependent resize. `runPipeline` also returns `target` — the adjusted image just before dithering — which is what DBS refine optimises towards.

The **Balanced**, **Vivid**, and **Soft** presets match the corresponding presets in `aitjcize/esp32-photoframe` `@aitjcize/epaper-image-convert` exactly (tone mapping, algorithm, and color method). The **Grayscale** preset diverges intentionally: aitjcize uses `scurve` + LAB + floyd-steinberg; OpenDithering uses `contrast` + OKLab + Dizzy. The **Pre-DBS** preset (`PRE_DBS_PRESET`, id `predbs`) is OpenDithering's own: Balanced with `drcMode: 'whitepoint'`, `toneMode: 'contrast'` at 1.0 (no curve), saturation 1.0, `ditherAlgorithm: 'dizzy'` (the error-diffusion result DBS refines from) and `gamutMapping: true` with `gamutMappingMethod: 'nearest'` (closest colour: removes out-of-gamut edge halos while keeping DBS's saturation) and `capShadowChroma: true` at the default strength 0.25 (the lift to the panel's black would otherwise turn invisible tints in near-blacks into colour: a near-black sky became 65% blue ink, see "Shadow chroma cap") — a neutral starting point for DBS refine. DBS reproduces its target faithfully (it compares against the adjusted target, not the source), so settings that mainly compensated for error diffusion's losses — Balanced's 1.3 saturation, Color-tune/Hue-tune — over-saturate under DBS, and boosting colours the panel can't show only adds out-of-gamut error (edge halos). Saturation and contrast are left to add to taste.

### File structure

```
src/
├── types.ts                    # All interfaces + preset definitions
├── palettes/
│   ├── index.ts               # Registry: getPaletteGroup(id), getAllPaletteGroups(), getPaletteVariant(groupId, variantId)
│   ├── bw.ts                  # 2-color
│   ├── bwr.ts                 # 3-color (BWR)
│   ├── bwry.ts                # 4-color (BWRY)
│   ├── spectra6.ts            # 6-color (Spectra 6 panels)
│   ├── acep.ts                # 7-color (Gallery / ACeP panels)
│   └── grayscale.ts           # 4-level, 8-level, and 16-level
├── displays/
│   └── presets.ts             # Device preset registry (name, W×H, paletteGroupId)
├── dithering/
│   ├── index.ts               # Registry: getAlgorithm(id), getAllAlgorithms()
│   ├── error-diffusion.ts     # Shared serpentine-scan engine + findNearestColor
│   ├── floyd-steinberg.ts
│   ├── atkinson.ts
│   ├── jarvis.ts              # Jarvis-Judice-Ninke
│   ├── stucki.ts
│   ├── burkes.ts              # 2-row kernel (simplified Stucki), divisor 32
│   ├── sierra.ts
│   ├── bayer.ts               # Ordered dithering: bayer4 (4×4) and bayer8 (8×8) — registered but hidden from UI dropdown
│   ├── blue-noise.ts          # Blue Noise: Interleaved Gradient Noise (Jimenez 2014) threshold dithering (standalone)
│   ├── yliluoma2.ts           # Yliluoma 2 + Yliluoma 2 + Blue Noise: greedy 64-candidate list indexed by Bayer 8×8 or IGN (standalone)
│   ├── riemersma.ts           # Hilbert-curve traversal + exponential error queue (standalone)
│   ├── dizzy.ts               # Dizzy (2024, Liam Appelbe): Fisher-Yates random-order traversal, proportional error to orthogonal (w=1) + diagonal (configurable, default 0.1) unprocessed neighbours (standalone)
│   ├── knox.ts                # Eschbach & Knox: tone-dependent error diffusion in OKLab with fringe-field and cross-edge suppression (standalone)
│   ├── dbs.ts                 # Colour DBS refine core: dbsRefine() (raster reference), the strip search (dbsPlan/dbsRunStrip/dbsRefineStrips), indicesFromMeasured(), measuredFromIndices() — NOT a registered algorithm, see "Colour DBS refine"
│   ├── dbs-pool.ts            # dbsRefinePool(): runs the strip search on a pool of workers (the caller supplies spawn(), so it also runs on Node worker_threads)
│   └── dbs.worker.ts          # Web Worker that runs one strip job per message for the pool
├── processing/
│   ├── colorspace.ts          # sRGB↔linear, RGB→L*a*b*, RGB→OKLab, deltaE_rgb/lab/oklab, rec709Luminance
│   ├── tone.ts                # compressDynamicRange, applyToneMapping, applySaturation, applyHueSatBands, applyExposure, applyChannelGains, applyClarity, boxBlur
│   ├── resize.ts              # resizeImage (cover/contain/stretch/none)
│   ├── pipeline.ts            # runPipeline() — orchestrates all steps, returns {measured, ideal, target}
│   ├── gamut.ts               # buildGamut() / applyGamutMapping() — convex hull of the measured palette in linear RGB; maps out-of-gamut colours onto it (closest colour in YyCxCz, or towards grey)
│   ├── colortune.ts           # colorTune() (not in UI) — optimizer for RGB channel gains; also the shared tuner/DBS-debug reference (buildTuneReference, imageStats, loss)
│   ├── huetune.ts             # hueTune() (not in UI) — optimizer for per-hue saturation bands; evaluateHueBands() used by the DBS debug panel
│   └── preview.ts             # downscaleLinear() — linear-light area average for the fit-to-window preview
├── ble/
│   ├── opendisplay.ts         # OpenDisplay BLE: encodeImage(), connectDevice(), sendImage() dispatcher, device config/firmware reads
│   ├── opendisplay-link.ts    # OdLink: notification queue + (encrypted) command send/read
│   ├── opendisplay-pipe.ts    # PIPE_WRITE sliding-window sender
│   ├── opendisplay-crypto.ts  # OpenDisplay auth handshake + AES-CCM envelope
│   └── gicisky.ts             # Gicisky BLE upload: isSupported(), encodeImage(), connectDevice(), sendImage()
├── main.ts                    # All UI logic, state, event wiring
└── style.css
scripts/
├── benchmark.ts               # S-CIELAB benchmark (npm run bench), runs in Node via tsx
├── genab.mts                  # Render a panel-sized PNG as Auto Tune would (Pre-DBS → lift → DBS), strips or raster search, mixing or linear; `split` joins two renders for a side-by-side panel A/B
├── crop-panel.py              # Cover-crop any image to panel size as PNG (uv script; input for genab.mts and the benchmark)
├── measure-mixing.py          # Measure ink mixing on a real panel: OpenDisplay board + CR30 (uv script, see "Panel mixing measurements")
└── mixing/                    # Fit and test the mixing model: fit_bw.py, fit_pairs.py, predict_images.py, colorlib.py, gen-flat.mts
```

### Extending the app

**Add a palette:** create `src/palettes/<name>.ts` exporting a `PaletteGroup` with at least one variant in its `variants` array, then call `registerPaletteGroup()` in `src/palettes/index.ts`. The registry automatically appends an "Ideal" variant. Variant ids should follow the pattern `${groupId}-<slug>` (e.g. `spectra6-mydevice`).

**Add a dithering algorithm:** create `src/dithering/<name>.ts` exporting a `DitheringAlgorithm`, register it in `src/dithering/index.ts`. Kernel-based error-diffusion algorithms only need to call `errorDiffuse(src, palette, errorSpace, distSpace, strength, kernel, divisor)`. Algorithms with custom traversal order (e.g. Riemersma, Bayer, Eschbach & Knox) implement `dither()` standalone — import color-space helpers directly from `../processing/colorspace` and reuse the `findNearestColor` export from `error-diffusion.ts` if needed.

**Algorithm-specific parameters:** the `dither()` signature is `dither(src, palette, errorSpace, distSpace, strength, localVariance?, extraParams?)`. `localVariance` is a boolean passed from `ProcessingSettings.localVarianceDetection`; `extraParams` is an optional `Record<string, number>`. The pipeline always passes all algorithm param keys; algorithms ignore the ones they don't use. Current keys:

| Key | Algorithm | Default | Notes |
|-----|-----------|---------|-------|
| `serpentine` | FS, Atkinson, Burkes, Jarvis, Sierra, Stucki, Knox | 1 | 1 = alternate scan direction each row, 0 = always left-to-right |
| `knoxAlpha` | Eschbach & Knox | 0.5 | tone-dependency strength |
| `knoxFringe` | Eschbach & Knox | 0.04 | fringe field L-threshold raise per fired neighbour |
| `knoxEdgeSensitivity` | Eschbach & Knox | 4.0 | gradient scale for cross-edge suppression |
| `riemersmaQueueSize` | Riemersma | 16 | error history queue length (4–64) |
| `dizzyDiagonalWeight` | Dizzy | 0.1 | diagonal neighbour weight relative to orthogonal (0–1) |

To add a new algorithm-specific UI control: add a slider to `index.html` (inside a hidden `<div id="panelXxx">`), add the field to `ProcessingSettings` in `src/types.ts` (with a default in `BALANCED_PRESET`), wire the slider listener and show/hide logic in `src/main.ts` (`algorithmSelect` change handler + `syncSlidersFromSettings`), and pass the value in the `extraParams` object in `src/processing/pipeline.ts`.

**Add a display preset:** add an entry to the `DISPLAY_PRESETS` array in `src/displays/presets.ts`. Set `paletteGroupId` to the id of the relevant `PaletteGroup` (e.g. `'spectra6'`, `'acep'`, `'bw'`). Set `diagonalInches` when the physical screen size is known (from a datasheet or the product page, not guessed): `presetPpi()` derives PPI from it for DBS refine. Leave it out if unknown; the PPI slider then stays manual.

### Color space system

`ProcessingSettings` carries two independent color space fields for dithering:

- `errorSpace: ColorSpace` — the space in which quantization error is accumulated and diffused to neighbours. The `errorDiffuse()` float buffer is stored in this space.
- `distSpace: ColorSpace` — the space used to find the nearest palette color. Can differ from `errorSpace`.

`ColorSpace` is `'rgb' | 'cielab' | 'oklab' | 'oklab-chroma'`. For Bayer (ordered) dithering only `distSpace` applies — there is no error buffer.

The UI exposes six named presets via a "Color matching" dropdown: RGB (full), CIELAB distance, CIELAB (full), OKLab distance, OKLab (full), OKLab chroma-aware. Below the dropdown, two read-only text fields show the active spaces — "Find color using" (`distSpace`) and "Diffuse error in" (`errorSpace`) — and update automatically when the preset changes. There is no manual/advanced mode; all valid combinations are covered by the presets. `deltaE_lab` uses `2·dL² + da² + db²` (L weighted double) for CIELAB distance; `deltaE_oklab` uses plain Euclidean; `oklab-chroma` uses `dL² + (da² + db²) × (1 + C×10)` where C is the source pixel's OKLab chroma — saturated source pixels strongly prefer chromatic palette entries over neutral ones of similar lightness.

**Clarity** (`clarity: number`, −1–1; `clarityRadius: number`, 1–4): midtone-weighted unsharp mask applied before DRC. `clarity` controls strength (0 = off, positive = sharpen, negative = blur); `clarityRadius` controls the box-blur radius (larger = coarser features affected). The midtone weight `4L(1−L)` peaks at L=0.5 and falls to zero at black/white.

**Per-hue saturation bands** (`hueSatBands: [number, number, number, number, number, number]`): saturation multipliers for Red, Yellow, Green, Cyan, Blue, and Magenta hue segments. Applied after the global saturation step. Default `[1, 1, 1, 1, 1, 1]`. Slider range 0.25–4.0.

**Expand palette** (`expandPalette: boolean`): before dithering, six pure primaries (`[0,0,0]`, `[255,255,255]`, `[255,0,0]`, `[0,255,0]`, `[0,0,255]`, `[255,255,0]`) are appended to the working palette as extra snap-points. After dithering, `remapToOriginalPalette()` replaces any pixel that landed on a primary with the nearest original measured color, so the preview and export are unaffected.

**Panel white point mapping** (`drcMode: 'luminance' | 'whitepoint'`, default `'luminance'`; UI: *Mapping* dropdown under *Compress dynamic range*; `mapToPanelWhitePoint()` in `src/processing/tone.ts`). Brightness-only compression keeps the source's colour balance, so pure white becomes a *neutral* grey at the panel white's luminance. Measured Spectra 6 whites are slightly green, so that grey is outside the gamut and DBS fakes it with red dots (a pink cast on white backgrounds). White point mode first applies a Bradford chromatic adaptation from D65 to the panel white's chromaticity (at Y = 1), then the same brightness compression as `compressDynamicRange` — done in float, because the adapted white exceeds 1.0 in some channels and an 8-bit round-trip in between clips its hue. Source white lands exactly on the panel's measured white; greys take its tint. The tone curve runs *before* the mapping so it can't dim white.

Findings (illustration with a pure white background, guysie palette, DBS without highlight lift):
- White background 79.3% → **99.2%** pure panel white; Floyd-Steinberg 88.4% → 99.9%.
- **The panel's black point is deliberately not mapped.** Full relative colorimetric with black point compensation (black → panel black too) was tried first: it adds the panel black's purplish tint to every colour and cut hair chroma 0.095 → 0.074.
- **In brightness-only mode the S-curve is nearly dormant.** It runs on values already compressed below its midpoint, so Balanced's S-curve mostly just dims white (79.3% white with it, 92.3% without) and barely touches other colours. In white point mode it runs on the full-range source and acts as a real contrast curve: at Balanced's 0.9 it darkens skin (L 0.567 → 0.525) and mutes hair (0.095 → 0.071). At **S-curve strength 0** the look stays close to brightness-only + Balanced (skin 0.564/0.042/79° vs 0.567/0.035/76°, backpack chroma 0.118 vs 0.117, hair 0.088 vs 0.095) with 99% white backgrounds.
- Cost: dark anti-aliased outline pixels take the panel white's (greenish) tint instead of sitting near the panel's (purplish) black, so DBS black outlines are a little less clean (65.8% → 55.8% pure black).
- The tuners' reference uses the same mapping (`applyTuneReferenceMapping` in `colortune.ts`); otherwise Color-tune would see the deliberate shift towards the panel white as a colour error and adjust the gains to undo it. 
- Benchmark: `--drc whitepoint`. Its "vs source" scores aren't comparable across modes, since the reference is mapped the same way.

**Shadow chroma cap** (`capShadowChroma: boolean`, on in Pre-DBS, off in the other presets; UI: *Limit shadow tint* checkbox under *Mapping*; `liftLinear()` in `src/processing/tone.ts`, used by both `compressDynamicRange` and `mapToPanelWhitePoint`). Both DRC modes lift brightness by multiplying linear RGB by `newY/Y`, keeping the colour balance. That scales OKLab L, a and b alike (by `scale^(1/3)`), so where the lift *brightens* (`scale > 1`: colours darker than about the panel's black) chroma rises with lightness, and a near-black with an invisible tint becomes a visible colour. Found on an illustration with blue-black hair (`(13,13,24)`, chroma 0.023) on the guysie 7.09" palette: it became navy `(29,29,47)` at 0.034 before gamut mapping, and DBS drew it with 7% blue dots. With the cap, the lifted colour keeps the pre-lift OKLab a/b at the lifted L, i.e. its chroma is capped at the source's. In white point mode the cap compares against the white-point-adapted colour, so greys keep the panel white's tint (no pink cast). Pre-DBS on flat patches, guysie 7.09": hair target chroma 0.035 → 0.024, DBS blue dots 7% → 3% (white point; brightness only 5% → 1%); navy `(35,45,69)`, dark red `(80,10,10)`, mid grey and white unchanged, since saturated darks never gain chroma from the lift. Adding a neutral floor at the panel's black instead was rejected: it neutralises the hair but also strips saturated darks (dark red chroma 0.101 → 0.033, navy 0.046 → 0.017). Exact `(0,0,0)` is skipped by the lift (`Y < 1e-6`) in both modes either way. The tuners' white point reference (`applyTuneReferenceMapping`) applies the same cap; the brightness-only reference (`applyTuneReferenceDrc`) remaps OKLab L and keeps a/b anyway. Benchmark: `--shadow-chroma-cap`, `--shadow-chroma-strength <0–1>`.

**Strength** (`shadowChromaStrength`, 0–1, default 0.25 in every preset; *Shadow tint strength* slider, shown while the cap is on): additionally fades the capped a/b towards the mode's neutral by `scale^(−strength)`, so the more a colour was lifted the more of its tint goes (`ShadowCap` in `tone.ts`). The neutral is the a/b of a source grey after the mode's mapping, at the lifted luminance: plain grey in brightness-only mode, the panel white's tint (`panelWhiteAdaptation · [1,1,1]`) in white point mode. 0 is the plain cap. Pre-DBS, guysie 7.09", DBS at 282 PPI: hair `(13,13,24)` blue dots 3% (strength 0) → 0% (0.5), target chroma 0.024 → 0.017; near-black `(7,7,15)` 0.019 → 0.013. Above 0.5 there is almost no further change (gamut mapping and 8-bit rounding floor it). The remaining non-black dots are green (hair 5% → 7%): DBS neutralising the purple black ink, which no strength removes (see "Ink anchoring" findings on the `black-anchor` branch). Dark grey 40, navy, dark red and mid grey are unchanged at every strength, since the lift doesn't brighten them. Cost: a genuinely dark-coloured shadow below the panel's black loses its colour too (dark plum `(25,10,30)` chroma 0.041 → 0.029, 85% → 96% black ink).

Why 0.25 and the cap on in Pre-DBS: two illustrations at 1200×1600, guysie 7.09", Pre-DBS + DBS 10 passes at 282 PPI / 40 cm, judged on linear-light previews and 1:1 crops. An astronaut on a near-black sky (source ~`(0,1,17)`): cap off made the sky 61–71% blue ink, a bright blotchy mid-blue (OKLab L 0.36, chroma 0.08) with cloud-like source noise the lift made visible; strength 0 → dark navy, 13% blue (chroma 0.039); 0.25 → very dark navy, 4% blue (0.022); 0.5 → neutral charcoal, 1% blue (0.014). The mermaid's blue-black hair (~`(5,4,17)`): 30% / 7% / 3% / 1% blue ink, perceived chroma 0.052 / 0.028 / 0.019 / 0.016; her navy tail kept ~17% blue ink (chroma 0.04) at every strength. 0.25 keeps a hint of night-sky navy while the hair reads black; 0.5 looks nearly the same on the hair but turns the sky charcoal. Retested on seven more illustrations from a local `test images/` folder (gitignored: other artists' work), strength 0 / 0.25 / 0.5: the cap itself does most of the work, 0.25 adds a little, 0.5 almost nothing more (≤ 0.004 chroma) while taking more from real dark colours. Brighter areas were unchanged at every strength (same ink mix and perceived colour to three decimals; exact dot positions differ only because DBS's raster search is path-dependent).

**Lift weighting** (`CAP_LIFT_START` = 2, `CAP_LIFT_FULL` = 4 in `tone.ts`): the cap and strength are phased in with the lift factor `scale`, smoothstep from 2× to 4×; below 2× the lifted colour keeps the lift's own colour balance. Why: keeping the source's absolute chroma is right for an invisible tint on a true near-black, but a real dark colour lifted to a lighter shade with the same chroma looks less saturated than in the source. The two differ in how far below the panel's black they sit, not in chroma (guysie 7.09"): the astronaut's sky (OKLab L 0.093, chroma 0.047) is lifted ~16× and the mermaid's hair (0.116, 0.035) ~8×, while a forest's dark reds (0.207, 0.061) and a navy winter sky (0.195, 0.028) are lifted ~1.7–2×. Results at 0.25 (unweighted → weighted; cap off in brackets): hair and astronaut sky unchanged (seen chroma 0.021 → 0.022, 0.022 → 0.022); winter sky 0.025 → 0.038 (0.039), its navy-purple back as in the source; forest dark reds 0.030 → 0.035 (0.042); mermaid's dark tail 0.046 → 0.051 (0.055). Limit: *very* dark real colours (the forest's reds below L 0.15) are lifted as much as the hair and still lose their colour (0.034 → 0.017); lift amount can't tell them from a tint.

**Gamut mapping** (`gamutMapping: boolean`, default off; `gamutMappingMethod: 'nearest' | 'grey'`, default `'nearest'`; `gamutMappingBalance: number`, 0–1, default 0.5, `'grey'` only): the colours a panel can show on average are all mixes of its measured colours, i.e. the convex hull of the measured palette in **linear** RGB (the eye averages light). `buildGamut()` finds the hull faces by brute force over palette triples; a flat hull (BW, BWR, grayscale) returns null and mapping is a no-op. Two methods. **Closest colour** (`'nearest'`, `mapColorNearest()`): projects the colour onto the nearest point of the hull in **YyCxCz** — the space DBS measures error in, shared via `linearToYyCxCz()` in `colorspace.ts`. Hull faces are the same palette triples in YyCxCz (a linear transform), so the projection is the minimum over `closestOnTriangle()` per face (Ericson §5.1.5); the result is then nudged towards the palette centroid until its 8-bit rounding is inside. It reproduces the choice DBS makes on its own without mapping — trading lightness for saturation where the panel's saturation is (a light coral becomes deep red) — so DBS keeps its saturation (night-scene illustration, Pre-DBS: coral chroma 0.086 vs 0.083 for DBS unmapped and 0.060 for towards-grey at balance 1; moon 0.066 vs 0.066 vs 0.045), but the target is reproducible up front, so the halo mechanism is removed (synthetic edge at 282 PPI: DBS halo 0.92/1.50 vs 4.00/8.75 unmapped). **Towards grey** (`'grey'`, `mapColor()`): picks an anchor on the panel's own black→white axis and bisects along the straight OKLab line anchor → pixel (constant hue) for the last point inside the hull, then steps back until the 8-bit-rounded result is still inside. The anchor's lightness is the trade-off: balance 0 = the pixel's own lightness (keep lightness, lose saturation), 1 = the panel's mid lightness (keep more saturation). Results are cached per RGB value.

Why it exists: out-of-gamut targets leave error that no dot arrangement can remove; error diffusion smears it forward and DBS refine pushes it across edges as **halos** (a dark band outside, an off-colour rim inside, as wide as the eye-model blur — so worst on dense panels). On a synthetic cyan/dark-figure edge at 282 PPI, mapping cut DBS halo deviation from 4.0/8.8 to 0.9/1.3 (OKLab ΔE×100) and DBS's error reduction went from 14% to 99.8%. The cost: S-CIELAB vs the DRC-only source gets somewhat worse on average (DBS 19.9 → 23.1 on the three synthetic images, dominated by the fully saturated hue sweep; grey ramp unchanged, sky/skin 13.2 → 14.1). Note S-CIELAB itself blurs over ~1°, so it barely sees halos — the benchmark can't settle this trade-off; the panel can.

Closest colour is the default because towards-grey gives up saturation the panel can show: its line towards the panel's mid lightness can't reach a hue's most saturated reproducible colour when that sits darker (coral's maximum chroma 0.116 is at L 0.35 — essentially the red ink).

**Diffusion strength** (`ditherStrength: number`, 0–1): multiplies the error before it is forwarded to neighbours. Default 1.0 (full diffusion).

**Eschbach & Knox parameters** (Eschbach & Knox only — `errorSpace`/`distSpace` ignored, always OKLab):
- `knoxAlpha` (0–1, default 0.5): tone-dependency strength. At α=0 diffusion is uniform; at α=1 the full Knox `4t(1−t)` curve applies — midtones get full diffusion, highlights and shadows get none.
- `knoxFringe` (0–0.15, default 0.04): OKLab L-threshold raise applied to unprocessed 4-connected neighbours after each pixel fires. Models physical ink bleed (fringe field effect); tune per device.
- `knoxEdgeSensitivity` (0.5–8, default 4.0): scales the gradient magnitude used for cross-edge suppression. The gradient is computed with centred differences in the interior and one-sided differences at image boundaries. At 4.0 a centred gradient of 0.25 (i.e. L changes by 0.5 across 2 pixels) gives full suppression; lower values require steeper edges to suppress, higher values suppress at gentler gradients.

**Riemersma queue size** (`riemersmaQueueSize: number`, 4–64, default 16): length of the exponential error-history queue traversed along the Hilbert curve. Longer queues spread error over more pixels (smoother gradients, less grain); shorter queues are more local.

**Dizzy diagonal weight** (`dizzyDiagonalWeight: number`, 0–1, default 0.1): weight of diagonal neighbours relative to orthogonal (always 1) in Dizzy's proportional error distribution. 0 = pure 4-connected diffusion; 1 = equal 8-connected spreading.

### Palette color values

The `ideal` values are the nominal RGB codes the firmware expects (e.g. pure `[255,0,0]` for red). The `measured` values vary by variant — see variant sources listed under "Palette groups and calibration variants" above. When adding real device measurements, add a new named variant rather than overwriting an existing one.

### Auto Expose (removed)

The **Auto Expose** button and `src/processing/autoexpose.ts` were removed (see git history). It aimed for an OKLab lightness mean of 0.55 and spread (std) of 0.27, measured after its own simple compression — but a panel's whole lightness range is narrow (guysie Spectra 6: 0.22–0.68, so the largest possible spread is ~0.23). The contrast target was unreachable, so it always demanded maximum contrast (clamped at 2.0), clipping detail before dithering (night-scene illustration: 59% of target pixels clipped vs 0% without; girl illustration 12.6% vs 2.8%), and its exposure undid Panel white point (pure white dimmed from the panel's white 143,154,152 to 128,138,137). Error diffusion's soft output partly hid this; DBS reproduces the clipped target faithfully.

### Color-tune (no longer in the UI)

Implemented in `src/processing/colortune.ts`. `colorTune()` iteratively adjusts **RGB channel gains** to match the dithered output's chroma to the source image, measured by `|ΔmeanC| + |ΔmeanA| + |ΔmeanBv|` in OKLab. Tone parameters (exposure, contrast, s-curve) are not touched — use Auto Expose for those.

**Algorithm:**
1. Resize the source and apply DRC to build reference stats (meanC, meanA, meanBv, and per-channel sRGB means).
2. Reset redGain, greenGain, blueGain to 1.0 and establish a baseline loss from there.
3. Each iteration: compute ratio-based gain adjustments (30% damping, ±15% per-run cap relative to the reset values, absolute bounds 0.5–2.0). Run the pipeline, compute new loss. If `newLoss >= prevLoss − 1e-4`, revert and stop. Otherwise commit and continue.
4. Maximum 12 iterations.

**Return value:** `ColorTuneResult` — `{ saturation, redGain, greenGain, blueGain, debug: ColorTuneDebug }`. `saturation` is always returned unchanged (not optimised). The debug struct carries `iterationsRun`, `converged`, `refStats`/`initialStats`/`finalStats` (each with meanC/meanA/meanBv), `initialLoss`, `finalLoss`, `lossHistory`, and before/after values for the three gain parameters. The debug panel (`#debugColorTune`) renders this after each run.

### Hue-tune (no longer in the UI)

Implemented in `src/processing/huetune.ts`. `hueTune()` iteratively adjusts the six **per-hue saturation band multipliers** (`hueSatBands`: Red/Yellow/Green/Cyan/Blue/Magenta) so that the mean OKLab chroma of each hue segment in the dithered output matches the source. Loss is the sum of `|refMeanC − dithMeanC|` across all active hue bands (bands with fewer than `minPixels` pixels are skipped).

**Algorithm:**
1. Resize the source, optionally apply DRC, then segment pixels into 6 hue bands using RGB hue angle. Ignore achromatic pixels (RGB span < 0.05).
2. Establish a baseline loss.
3. Each iteration: check early-exit — if every active band already has its multiplier pressed against its absolute bound in the direction of the gradient (palette-limited), break and mark `converged = true`. Otherwise compute ratio-based candidate multipliers (30% damping, ±25% per-step relative cap, absolute bounds 0.25–4.0). Run the pipeline with a box-blurred dithered output for stable statistics. If `newLoss >= prevLoss − 1e-4`, revert and stop. Otherwise commit.
4. Maximum 20 iterations.

**Return value:** `HueTuneResult` — `{ hueSatBands, debug: HueTuneDebug }`. The debug struct carries `iterationsRun`, `converged`, `bands` (array of `HueTuneBandDebug` with per-band pixel count, refMeanC, initialMeanC, finalMeanC, initialBandValue, finalBandValue), `initialLoss`, `finalLoss`, `lossHistory`. The debug panel (`#debugHueTune`) renders this after each run.

### Colour DBS refine

Direct Binary Search (Analoui & Allebach 1992; colour version per Agar & Allebach 2005) — an iterative optimiser, run on demand from the **Refine (DBS)** button in the Dithering section rather than from the algorithm dropdown (seconds per image, too slow for live preview). It starts from the currently shown error-diffusion result (`img.dithered`, mapped back to palette indices) and minimises perceived error against `img.target`.

- **Colour space: YyCxCz** (Flohr, Kolpatzik & Allebach): `Yy = 116·Y`, `Cx = 500·(X/Xn − Y)`, `Cz = 200·(Y − Z/Zn)` from linear XYZ of the **measured** palette and the target. It must be linear: the eye averages *light*, so the blur only models what's seen when applied to linear values — OKLab/CIELAB are wrong here.
- **Eye model:** one separable Gaussian per channel, narrow for luminance and wider for chrominance. σ comes from the Kolpatzik & Bouman exponential CSFs `exp(−α·f)` (luminance α = 1/(0.525·ln 11 + 3.91) ≈ 0.193 from the Näsänen model at 11 cd/m², chrominance α = 0.419 from Mullen; per Bouman's ECE 637 "Color Fidelity Metrics" notes; the luminance filter's angular dependence s(Θ) is ignored): `σ_px = (α/2π) / pixelAngleDeg`, with `pixelAngleDeg = (180/π)·(2.54/ppi)/distanceCm`. ≈1.07 / 2.33 px at 127 PPI, 40 cm.
- **Search:** raster order within a strip (the app splits the image into strips for its workers, see "Strips and workers" below; `dbsRefine()` is the plain whole-image raster search, kept as the reference); per pixel, try toggling to every other palette colour and swapping with each differing 8-neighbour; accept the most negative ΔE. ΔE is O(1) from the cached `c_pe = c_pp ∗ e` (`c_pp` = filter autocorrelation, separable since the filter is): toggle `ΔE = Σ_ch a²·c_pp(0) + 2a·c_pe(m)`, swap `ΔE = Σ_ch 2a²·(c_pp(0) − c_pp(n−m)) + 2a·(c_pe(m) − c_pe(n))`. On accept, `a·c_pp` is added into `c_pe` around the changed pixel(s). `c_pe` is one interleaved `Float64Array` (`[Yy, Cx, Cz]` per pixel) and Cx/Cz are updated in a single sweep since they share the chroma kernel; the update loops walk each kernel row with running indices (ported from `OpenDisplay/epaper-dithering`'s Rust DBS, 2026-10; output bit-identical, ~1.5–1.8× faster). Error outside the image is zero, so edges are exact. Stops after a pass with no changes or after the **Passes** slider's limit (`dbsMaxPasses` in `main.ts`, 1–30, default 10; module state like the other DBS settings). `finalE` is recomputed from scratch (a check that the incremental update hasn't drifted).
- **Progress overlay:** `#refineOverlay` (same base style as the processing overlay, but `pointer-events: none` so zoom/pan still work, and no dimming) shows "Refining with DBS… pass n/N" with a progress bar over the dithered preview. The bar advances per finished strip (`onProgress`), not per pass.
- **Live preview:** after each pass the pool calls `onPass` with the indices so far (the live buffer), and the dithered preview shows that result. `img.dithered` stays the pre-refine result until done, so a cancel puts the stored preview back (`refreshDitheredView()` in `cancelRefine()`). State lives in `refineProgress` (image id, pass, max); `updateRefineOverlay()` shows it only while the image on screen is the one being refined (also called on image switch), and it's cleared on done, cancel and failure.
- **Strips and workers** (`dbsRefinePool()` in `dbs-pool.ts`, "Strips" in `dbs.ts`): the app runs the search on several Web Workers at once. The image is cut into horizontal strips (`dbsPlan()`), and a pass visits the even strips first, then the odd ones. An accepted change only alters `c_pe` within the chroma kernel's radius R (plus a few rows for swaps and the mixing model's neighbours), and every strip is at least `max(64, 3·(R+4))` rows tall, so strips of the same phase can't affect each other's trials: they run in parallel and every trial's ΔE is still exact. Each strip is a self-contained job on a *slab* (its rows plus a halo of R+4 rows, enough to compute `c_pe` exactly on the rows its trials read): `dbsCutStrip()` → `dbsRunStrip()` in a worker → `dbsMergeStrip()` copies back the strip's rows and one row either side (a swap partner can be just outside). The pool hands a phase's jobs to whichever worker is free and waits for the phase to finish. Jobs with `search: false` only measure the strip's share of E (initial and final E; the running E is the sum of the jobs' ΔE).
  - **Deterministic:** the layout depends only on the image height and viewing geometry, never on the number of workers, so every machine gives the same result, and `dbsRefineStrips()` (the same jobs one by one on the calling thread; used by the benchmark and scripts) gives it too. Checked: 1, 2 and 4 workers → 0 pixels different from `dbsRefineStrips()`.
  - **Not the raster result:** the visiting order differs (even strips, then odd, instead of top to bottom) and DBS is order-dependent, so about half the pixels differ from `dbsRefine()`'s, at the same quality: final E 275,312 vs 276,383 (600×800 test image, mixing model, 25 cm, 282 PPI), 1,115,952 vs 1,115,883 at 1200×1600; running E equals the from-scratch E to ~1e-13 (relative). No seams: the share of neighbouring pixels with different inks on rows at strip boundaries is within 1% of the raster search's on the same rows, and 4× crops across a boundary look alike. On the four A/B illustrations (1200×1600, Auto Tune settings, `scripts/genab.mts --search raster|strips`): final E −0.07% (girl on deck), +0.43% (mermaid), −0.73% (woman with dog), −0.06% (astronaut) against the raster search; ink shares equal to within 0.06 points; differing-neighbour share (the grain measure) 39.6/39.7%, 56.9/57.0%, 23.9/23.9%, 25.3/25.3% overall and within 0.5 points on boundary rows; 51–78% of pixels identical; no line visible in 3× crops across the boundary row that deviates most from its neighbours. Not yet compared on the panel.
  - **Engines:** `makeLinearEngine()` / `makeMixingEngine()` set a search up once per palette, geometry and image width; the returned function runs it on any image of that width (a worker caches one engine across its jobs). The functions a pixel visit calls are created once and reach the current image through variables the run assigns. `dbsRefine()` output is bit-identical to before this restructuring.
  - **Workers:** `dbsWorkerCount()` in `main.ts`: `navigator.hardwareConcurrency`, minus one above 4 cores, at most 16; never more than a phase has strips (11 for 1600 rows at 282 PPI / 25 cm). A job is synchronous, so cancelling = terminating the workers (`run.cancel()`: click the button while running, or any `scheduleProcess`/`invalidateAll`); the run's promise then rejects with `DbsCancelled`.
  - **Measured** (headless Chromium on a 4-core cloud VM, Auto Tune on a synthetic 1200×1600 illustration, guysie 7.09", mixing model, 25 cm, 10 passes): the old single-worker raster search 210 s; strips on 3 workers 82.5 s (2.5×), on 4 workers (the default there) 72.2 s (2.9×). In Node, 600×800: raster 39.8 s, strips on one thread 43.3 s, pool of 4 17.7 s. One thread pays for the strips: each job recomputes its slab's `c_pe`, and there are two extra measuring sweeps, ~9% here and ~25% on the four illustrations at 1200×1600 (115–182 s raster, 146–223 s strips, four renders running at once).
  - **Where the time goes** (mixing model, first passes): ~75% is adding the kernels into `c_pe` after an accepted change (a toggle changes 5 pixels' effective colour, a swap up to 8, each a 21×21 luminance and two 41×41 chroma updates at 282 PPI / 25 cm), ~17% evaluating trials. Ideas not done yet: one combined update per row of changed pixels instead of one per pixel (the kernel is separable; est. ~2× on the updates, no longer bit-identical in the last float digits), WASM/SIMD for the update loops, scheduling strips by dependency instead of whole phases (idle workers at the end of a phase), skipping pixels with no change within reach since their last visit.
- **Lifecycle:** the result replaces `img.dithered`/`img.ideal` and sets `img.refined`, so PNG/BMP export and BLE upload use it automatically. Any pipeline re-run discards it. ZIP export only contains a refinement for images that were refined individually.
- **Viewing distance / Panel PPI** sliders live in module state in `main.ts` (`dbsViewingDistanceCm`, `dbsPpi`), not in `ProcessingSettings`, because they describe the panel, not the look — presets must not reset them. Panel PPI is set automatically (`applyPresetPpi`) on startup and on device-preset change when the preset has `diagonalInches` (√(w²+h²)/diagonal, square pixels assumed); Custom or unknown-size presets keep the current value. Double-clicking the PPI slider restores the preset's value.
- **Highlight lift** (`dbsHighlightLift` in `main.ts`, 0–1, default 0; `applyHighlightLift()` in `src/processing/tone.ts`): applied to a *copy* of `img.target` just before Refine, so error diffusion and the preview are unaffected. Why: near-whites usually land below the panel's white after DRC + tone mapping. DBS mixes in linear light (as the eye does) and reproduces that faithfully with ~⅓ dark dots, so light areas look dim and speckled; error diffusion in OKLab *overshoots* towards white because a few dark dots among white look brighter than their OKLab average suggests (synthetic pale sky at 282 PPI: target L 0.614, DBS 0.615, Floyd-Steinberg 0.636, panel white 0.677). The lift blends colours towards the panel's measured white in OKLab, weighted by a smoothstep from `HIGHLIGHT_KNEE` (65%) to 100% of the panel's black→white L range, times a chroma gate that fades the effect out between 60% and 100% of the **Lift tint tolerance** (`dbsLiftTolerance`, OKLab chroma, slider 0–0.08, default `HIGHLIGHT_TINT_TOLERANCE` = 0.025) so light colours with a real tint keep their colour. The tint is measured against what a *neutral* source colour becomes in the DRC mode (last argument of `applyHighlightLift`, `whiteTintedGreys`): plain grey in brightness-only mode, and in Panel white point mode a scaled-down panel white, whose OKLab a/b scale with L (`(aw, bw)·L/Lw`). It used to be absolute chroma, which broke on panels with a tinted white: the guysie 7.09" white has chroma 0.022, inside the gate's 0.015–0.025 fade, so neutral near-whites (0.020) were barely lifted and a faintly cool off-white (0.026 absolute, 0.005 from the panel white) not at all, while cream (0.012) was. Fixed, Pre-DBS, lift 0.5, flat patches: grey 235 84% → 87% white ink (80% at lift 0), cool off-white 87% → 92%, cream unchanged at 89%. On the mermaid illustration (1200×1600, DBS at 282 PPI): near-white areas 77% (lift 0) → 81% (old check) → 83% white ink (fixed), pale cyan 48% → 53%, skin and the orange background unchanged to the pixel percentage. The default was chosen on an illustration where white is 0.000, a pale blue 0.032 and skin 0.040: the original fixed gate (0.03–0.08) partly lifted the skin and turned DBS's warm skin (chroma 0.035, hue 76°) as sallow as Floyd-Steinberg's (0.020, 93°); at 0.025 skin and blue are untouched while the background still reaches 96% pure white. Faint off-whites (the mountain sky, ~0.011) are still fully lifted. Lift 0.5 ≈ Floyd-Steinberg's sky brightness; 1.0 → L 0.655, 87% pure white. (A tone-dependent luminance weight inside DBS was tried first and did nothing: there was no lightness-vs-colour conflict, DBS already matched the target.) Benchmark: `--highlight-lift <0–1>`, `--lift-tolerance <chroma>`.
- **Halos and gamut mapping:** out-of-gamut targets make DBS trade error across edges (halos). Enabling **Map colours into panel gamut** (Experimental section) removes the cause — see "Gamut mapping" above.
- **Interaction with the tuners** (historical — Auto-tune/Color-tune/Hue-tune are no longer in the UI; the DBS debug panel still reports their metrics): the tuners never run DBS (30+ runs per Auto-tune would take minutes); they tune against error diffusion, then you Refine. Risk: tuners partly compensate for error diffusion's chroma loss, and DBS reproduces the boosted target more faithfully → possible overshoot. The `#debugDbs` panel shows the tuners' own metrics (Color-tune loss, Hue-tune loss, per-band mean chroma) for the error-diffusion result vs the DBS result, against the same DRC-only reference (`buildTuneReference` in `colortune.ts`, shared with both tuners).

### Panel mixing measurements

DBS (and the preview, gamut mapping and error diffusion) assume dots **mix linearly in light**: a patch of mixed inks looks like the area-weighted XYZ average of the solid inks. Measured on a real panel (guysie 7.09" Spectra 6 on a Seeed XIAO EE02, `ODA08AB0`, 2026-11-22, room 20.7 °C) that assumption is badly off, and a small per-ink-pair neighbour model fixes it.

**Tooling.** `scripts/measure-mixing.py` (a `uv` script; deps: `epaper-colorcal[ble,serial,opendisplay]`) shows full-screen test images on an OpenDisplay board and reads each with a CHNSpec CR30 through epaper-colorcal's instrument code, saving after every pattern (`--resume`). Patterns: the 6 solid inks, all 15 ink pairs as 1×1 and 2×2 checkerboards, black/white lines, 25/75% coverage and a 4/8/16-px checkerboard series; or any PNGs drawn in nominal ink colours (`--images`). Options that matter: `--reset white` shows solid white before every pattern (**the panel remembers its previous image**: a 2×2 checkerboard read ΔE00 5.6 apart after solid white vs after a 1×1 checkerboard; with resets, black and white stayed within 0.4/0.7 L\* over 75 min); `--check-every N` re-measures black and white for drift; `--calibrate` (+ `--go-file` for runs without a terminal) does the CR30's black/white cap calibration; `--room-temp` records the room temperature (the board only reports its ESP32 **chip** temperature, ~10–20 °C above room, and the panel controller uses its own sensor for its waveforms). Connecting to this ESP32 board takes ~26 s and sometimes times out, hence the retries; the board must not be connected to anything else. py-opendisplay 8 needs the key passed to the `OpenDisplayDevice` constructor (epaper-colorcal 0.6's adapter authenticates too late for encrypted boards). The EE02's config uses the 13.3" Spectra driver (panel IC `0x0042`, split layout) and reports itself as 13.3", but its active area is 108×144 mm (7.09"); patterns render correctly. Raw results are kept locally in `reference/` (gitignored).

**Findings** (`--reset white`, ~1 min per pattern):
- Black/white 50% mixes reflect far less light than the linear mix predicts: checkerboards 1 px **0.26×**, 2 px 0.47×, 4 px 0.66×, 8 px 0.77×, 16 px 0.84×; 1-px lines 0.43–0.47× (direction barely matters); 25% / 75% black 0.63× / 0.30× (asymmetric, so the loss saturates).
- Ink pairs differ in sign and hue: black/white, black/yellow (yellow largely lost), yellow/blue, white/red and white/blue darken; every pair with green **lightens** (blue/green 1.43×); white/red turns orange instead of pink and red/blue reddish-brown instead of purple; black/red matches the linear mix. Mean ΔE00 vs linear: 9.3 (1×1), 6.0 (2×2).
- Not an encoding artefact: a macro photo shows a correct checkerboard, and horizontal and vertical lines behave alike.

**Model** (`scripts/mixing/`): each pixel's light, per XYZ channel, is attenuated by its differently-inked neighbours: `X_eff = X_ink · exp(−Σ_q w(|p−q|) · β_{ink(p),ink(q),ch})`, with a pair- and channel-specific strength β (negative = lightening) and a distance kernel `w`. Fitted on checkerboards only (`fit_bw.py` for the kernel, `fit_pairs.py` per pair on 1×1), it predicts held-out patterns: black/white lines and coverage within ±7%, the fifteen 2×2 checkerboards at mean ΔE00 1.44 (linear 5.95). **Restricted to the 4 direct neighbours (`R=1`) it loses little**: 2×2 at 1.62, and only very large features (16-px squares, 9% too light) are off — the version to use in DBS, where a trial changes 5 pixels' appearance (8–10 for a swap) instead of 1.

**Closed loop on real DBS output** (`gen-flat.mts` → `measure-mixing.py --images` → `predict_images.py`): ten flat colours (greys, cream, skin, pale blue, purple, navy, orange, leaf green) dithered by today's Pre-DBS + DBS at 1200×1600, 282 PPI. Measured vs prediction, mean ΔE00: **model 1.63 (4-neighbour) / 1.51 (full)**, linear 3.87, target 4.77. Today's output is mostly **too dark** (cream L\* 50.7 for target 55.9, skin 40.3 for 44.8, pale blue 45.6 for 50.5); part of that is the panel's inks reading darker than in the October calibration (white L\* ~57 vs ~60, possibly the session's panel state or the CR30 seated against the mat's edge), the rest is mixing. Earlier conclusions drawn from simulated perception (seen chroma, linear-light previews) rest on the linear assumption and are untested on the panel; conclusions about ink counts (e.g. blue dots in the hair) are not affected.

**Model-based DBS** (`makeMixingEngine()` in `src/dithering/dbs.ts`, used when `DbsParams.useMixing` is set and the palette has `mixing`; UI: *Use measured panel mixing* checkbox in the DBS settings, shown only for calibrations with a model, **on by default**; `dbsUseMixing` in `main.ts`; with the model in use `syncMixingDistance()` sets the Viewing distance slider to `DBS_DISTANCE_MIXING` = 25 cm, and back to 40 cm when it isn't). `Palette.mixing.neighbourAttenuation` holds, per unordered ink pair and XYZ channel, `k` with a pixel's light × `exp(−k)` per directly adjacent pixel of the other ink (the 4-neighbour fit: kernel weight 2.981 × fitted β); only the **guysie (7.09")** variant has one. `buildMixingLut()` precomputes the effective YyCxCz of every (ink, up, down, left, right) combination (6⁵ × 3); a missing neighbour at the image edge counts as the pixel's own ink. The error is effective colour − target. A toggle changes the effective colour of 5 pixels, a swap of up to 8 (`swapGeoms`, one per direction); a trial's ΔE is `Σ_ch [Σ_i 2·a_i·c_pe(i) + Σ_i Σ_j a_i·a_j·c_pp(i−j)]` over that set, with the pairwise `c_pp` precomputed per geometry, and an accepted change adds `a_i·c_pp` around each changed pixel. Checks: with all `k = 0` it reproduces the linear path exactly (0 differing pixels, identical accepted counts and final E); the running E matches the from-scratch E to ~5e-9; ~3.2× slower.

Results (flat colours, Pre-DBS, 282 PPI): judged by the model, mean ΔE00 to target 3.21 (linear DBS) → **0.32**, by changing ink recipes (skin white 26% → 35% and yellow 12% → 5%; pale blue white 56% → 65%; mid grey drops black and yellow). **On the panel** (same ten colours, 1200×1600, `gen-flat.mts` with `MIXING=1`): measured ΔE00 to target **4.77 → 3.12**, 9 of 10 better and none worse (light colours ~2 L\* lighter; skin b\* 15.9 → 8.4 against a target of ~8.6); the model predicted the new output at 1.60, as well as the old (1.63). Judged by the model, the remaining misses (purple 1.45, dark grey 0.92, navy 0.59) are small, so gamut mapping from the model (it still assumes linear mixing) could gain at most ~1 ΔE on a few colours; the panel's larger errors come from the ink drift below and the model's own residual (~1.6).

**Grain, and why 25 cm.** On real illustrations (four images, Auto Tune settings: Pre-DBS, highlight lift 0.5, 10 passes, 282 PPI) the model-based output was visibly **coarser** on the panel: the model penalises every boundary between two inks (each loses light), so DBS clumps same-ink dots, and the 40 cm eye model rates the clumps invisible. A/B on the panel (girl-on-deck illustration, same strip side by side, judged by eye): model at 40 cm — right colour (salmon-pink sky instead of today's orange-brown) but much coarser grain; **model at 25 cm** — colour kept, grain close to linear DBS, preferred (and ~2× faster: 102 s vs 239 s for 1200×1600, the eye kernels are smaller); model at half strength (k × 0.5, 40 cm) — in between. Against linear DBS at the same 25 cm, the model was still clearly better in colour and slightly, acceptably coarser. Against the previous default (linear DBS at 40 cm) the new default (model at 25 cm) looked **less** grainy on the mermaid illustration, by eye on the panel: the 40 → 25 cm change removes more grain than the model's clumping adds. Across four illustrations, old default vs new default side by side on the panel, judged by eye: new better on three (girl on deck, mermaid, woman with dog: 24–55% of pixels differ, the ink mix shifting towards white and blue and away from black, yellow and green) and identical on the fourth (astronaut: ~85% near-black sky in black ink, few ink boundaries for the model to act on; 25% of pixels differ but the ink mix is unchanged). `scripts/measure-mixing.py show IMAGE --address … --key …` puts an image on the panel without measuring, for such comparisons.

**Why model DBS clumps.** On this panel, red/white boundaries lose blue light and shift towards orange (white/red k_Z = 0.19), so a pink has to be red + white with few boundaries, i.e. clumps. Linear DBS made the girl-on-deck salmon sky from finely mixed red + green + white, which looks orange-brown on the panel. Linearised, the model's cost is a penalty on boundary length (Ising-like): clumping is its true optimum, not a search bug. Share of neighbouring pixels that differ in that sky (top 400 rows): linear DBS 40 cm **54.3%** (inks R49 W28 G12); model 40 cm **27.9%** (R49 W36 B9); model 25 cm (current default) **36.1%**; model 20 cm **41.4%** (ink mix nearly unchanged). Model at 20 cm hasn't been A/B'd on the panel.

**A CSF-shaped eye model doesn't help (negative result, branch `eye-model-csf`).** A pixel-integrated Cauchy CSF kernel (`DbsParams.eyeModel: 'csf'`) instead of the Gaussian, model DBS on girl-on-deck: at 40 cm it clumped as much as the Gaussian (26.1% vs 27.9% of neighbouring sky pixels differ); at 20 cm it was as fine as the Gaussian at 25 cm (35.8% vs 36.1%) but took ~2.3× as long (186 s vs 82 s for the Gaussian at 20 cm). Texture scale follows the filter's width, not its shape (as Lieberman & Allebach 2000 found). The branch isn't merged; Gaussian stays.

**Where this points** (literature review, 2026-12): separate *which inks* (the recipe) from *where they go*, as HP's HANS/NPac and colorant-based/hierarchical DBS do, instead of letting one DBS optimiser buy colour with clumps. Most of the model's colour gain on the panel came from recipe changes (skin white 26% → 35%, yellow 12% → 5%), not from clumping. Spectra 6 has four pigments (red, yellow, blue, white; Aborn et al., SID 2025); green and black are composite states, which fits them drifting most. No single Yule-Nielsen exponent fits the measurements (1-px black/white checkerboard needs n ≈ −2.6), and the deviation from linear falls off as about size^−0.5, so there is a longer-range effect the 4-neighbour model misses.

**The panel's inks drift with its state.** Black, red and blue matched the October calibration within ~0.5 L\* all evening, but white read 56–57 L\* (October 60.15) and green 33.0 → 31.0 during the session (October 35.80), with the board charging behind the panel and its chip at 38–42 °C; white had read ~59.6–59.9 at the start of the first short runs. Not the instrument: re-measured with the CR30 seated flat, white stayed 57.2 while black and red still matched. Most likely panel temperature (the 7.3" calibrations already showed green and black shifting ~3 L\* between 22 and 26 °C); ageing isn't ruled out without a cold-start measurement (board unplugged for an hour, solids first). Most of the remaining gap to target on the panel is this ink drift, not mixing.

### Benchmark

`npm run bench -- [--palette spectra6-guysie] [--preset balanced] [--ppi 127] [--distance 40] [--passes 10] [--gamut-mapping nearest|<grey balance>] [--highlight-lift <0–1>] [--lift-tolerance <chroma>] [--drc luminance|whitepoint] [--shadow-chroma-cap] [--no-synthetic] [images/*.png]` (`scripts/benchmark.ts`, Node via `tsx`, `pngjs` for input). Runs every registered algorithm plus DBS-from-Floyd-Steinberg (`dbsRefineStrips()`, the same result as the app's worker pool) on three synthetic images (grey ramp, hue sweep, sky/skin) and any PNGs given — which must already be at panel resolution, since the app's resize needs a browser canvas. Scores with **S-CIELAB** (Zhang & Wandell 1996: opponent transform → per-channel sum-of-Gaussians blur at the given px/° → CIELAB → per-pixel ΔE76, mean and p95) against two references: the adjusted **target** (how faithfully each algorithm reproduces its input) and the DRC-only **source** (what the tuners aim for). Filter details follow the reference implementation ([wandell/SCIELAB-1996](https://github.com/wandell/SCIELAB-1996) `separableFilters.m`/`gauss.m`): spreads are full widths at half maximum, every kernel is limited to a 1° window and normalised within it, and below 224 samples/° each tap is integrated over sub-samples (the reference upsamples instead).

Caveat: DBS minimises an eye-filtered error too, so S-CIELAB is structurally inclined to favour it (the two eye models differ, which reduces but doesn't remove the bias). The physical panel is the final judge.

### Auto Tune

The **Auto Tune** button (`btnAutoTune`, Tone section) applies the **Pre-DBS** preset, re-dithers immediately (clears the debounce timer and awaits `processActive()` so the refine starts from the Pre-DBS result), then sets the Highlight lift slider to `AUTO_TUNE_HIGHLIGHT_LIFT` = 50% (on the slider, so it stays visible and adjustable; presets still don't touch it) and runs DBS refine with a fixed `AUTO_TUNE_PASSES` = 10, independent of the Passes slider; viewing distance and PPI come from the DBS settings. Why 50%: with the tint check measured against the mode's neutral (see Highlight lift), seven illustrations at 1200×1600 gained 3–7 points of white ink in near-white and light-grey areas (snow 82% → 89%, cream deck 83% → 90%) with pale tints, skin, saturated colours and line art unchanged; pure white backgrounds were already 97–99% white ink from Panel white point. Refine is started through `startRefine(maxPasses)`, shared with the Refine (DBS) button, which returns a promise settling as `'done' | 'cancelled' | 'failed' | 'unavailable'` (cancellation via `cancelRefine()` settles it too), so Auto Tune restores its button whatever happens. Progress and cancel stay on the Refine (DBS) button; any settings change cancels the refine as usual. Not to be confused with the old Auto-tune below.

### Color-tune, Hue-tune and Auto-tune (UI removed)

The **Auto-tune**, **Color-tune** and **Hue-tune** buttons (and their `#debugColorTune` / `#debugHueTune` panels) were removed from the UI. They measured the *error-diffusion* output against the source and adjusted gains and hue bands to compensate for error diffusion's chroma losses; under DBS refine, which reproduces its target faithfully, that compensation over-saturates (see "Pre-DBS" and "Interaction with the tuners" under Colour DBS refine). The old Auto-tune chained Auto Expose → Color-tune → Hue-tune; the current **Auto Tune** button (above) is a different feature.

`colortune.ts` and `huetune.ts` stay: `colorTune()` / `hueTune()` are no longer called from the UI, but their helpers are used elsewhere — `buildTuneReference()` / `applyTuneReferenceMapping()`, `imageStats()` and `loss()` by the DBS debug panel and the benchmark's source reference, `evaluateHueBands()` / `BAND_NAMES` by the DBS debug panel.

### OpenDisplay BLE upload

Sends the already-dithered `ideal` ImageData to an OpenDisplay e-paper device over Web Bluetooth (service/characteristic UUID `0x2446`, device name prefix `OD`). Requires Chrome or Edge (Web Bluetooth is not supported in Firefox or Safari). Wire format reference: `OpenDisplay/opendisplay-protocol` `src/opendisplay_protocol.h`; reference clients: `OpenDisplay/py-opendisplay` and the opendisplay.org web client (`httpdocs/js/ble-common.js`). See `docs/opendisplay-ble-speedup-plan.md` for how the fast paths were ported.

- `src/ble/opendisplay-link.ts` — `OdLink`: the characteristic plus **one persistent notification listener feeding a queue** (`readFor(echoes, timeout)`). A per-read listener attached after the write can miss a fast reply, and the pipe sender reads ACKs while still writing. **Every read names the command echoes (frame byte 1) it expects and skips other frames**: the queue has no request/response correlation, and a slow device's late reply was once taken as the next command's answer (a firmware-version reply `00 43 02 …` read as the auth challenge, whose byte 2 = 2 means "session already exists"). `send(cmd, payload)` encrypts when `link.session` is set (fresh nonce per call). Reads decrypt frames ≥ 31 bytes and return shorter ones as-is: the firmware sends NACKs and some ACKs unencrypted even during a session (same rule as py-opendisplay); firmware-version (`0x43`) and auth (`0x50`) replies are always plaintext and never decrypted.
- `src/ble/opendisplay-crypto.ts` — AES-CMAC auth handshake + AES-128-CCM envelope.
- `src/ble/opendisplay-pipe.ts` — PIPE_WRITE negotiation and sliding-window sender.
- `src/ble/opendisplay.ts` — `encodeImage()`, `connectDevice()`, `sendImage()` (the dispatcher), `checkCompatibility()`, `fastUploadHint()`.

**Connect** (`requestDevice(name?)` → `connectDevice(device, keys)` → `identifyDevice(link, keys)`): pick device → GATT → `startNotifications()` → **request** the firmware version (`0x0043`, always plaintext, needs no session) without waiting → authenticate if a key is set → read the device config (`0x0040`, chunked; the TLV packets have no length field, so `parseDisplayConfig()` walks py-opendisplay's fixed packet-size table to the first display packet `0x20`) for panel size, `color_scheme` and `transmission_modes` (first display packet `0x20`) and `session_timeout_seconds` (security packet `0x27`, bytes 17–18) → collect the version reply, which `readFor()` set aside if it arrived during auth or the config read. Why pipelined: some devices take seconds per reply. Seen on a 13.3" ESP32 panel on current firmware 2.26.7: ~24 s GATT connect, 4–16 s per idle command, while transfers ran fine. Likely WiFi sharing the ESP32's radio with BLE (the firmware leaves WiFi modem sleep on for coexistence and defers WiFi scans during transfers). Older or low-power firmware that idles between commands behaves similarly. So every connect-time round trip counts, and their timeouts are 30 s. Either read failing leaves that info null and uploads use plain direct write. Before an upload, `checkCompatibility()` asks for confirmation if the image size or palette doesn't match the panel. If the firmware is ≥ 2.20 but the config's `pipe_write` bit is off, `fastUploadHint()` says so (console + status tooltip): the bit is **stored config**, set in the OpenDisplay toolbox, not detected — new firmware alone doesn't enable fast uploads.

**Connection lifetime and errors.** Firmware 2.26.1+ (Firmware PR #135, `docs/CONNECTION_POLICY.md`) serves **one client at a time** and drops a client after **120 s without a command** (`OD_BLE_IDLE_TIMEOUT_MS`; a refresh doesn't count as idle). A second client is refused: on ESP32 it's disconnected right after connecting, on nRF the device stops advertising while its only link is taken. So:
- The link is kept between uploads, but usually gone by the next one. `main.ts` remembers the device (`odRemembered`: the `BluetoothDevice` and its `OdDeviceInfo`) across link drops, and an upload reconnects with `reconnectDevice()`: `device.gatt.connect()` needs no user gesture, so no chooser. It only re-authenticates (the firmware drops its session with the link) and reuses the first connect's device info, since reads can take seconds on slow devices. Only **Disconnect** or a protocol switch forgets the device; a failed upload drops the link but keeps it.
- `OdLink` listens for `gattserverdisconnected`: pending and later reads reject at once with `OdDisconnectedError` instead of running into their 30–90 s timeouts, and `connected` turns false. `connectDevice()`/`reconnectDevice()` turn a drop during setup into a "closed the connection right away … may be connected to another client (Home Assistant, the toolbox, another tab)" message, and a failed GATT connect into "couldn't connect … awake and in range … another client".
- **Auth** (`authenticate()` in `opendisplay-crypto.ts`): status bytes map to `OdAuthError` with a `reason` (`wrong-key`, `not-configured`, `rate-limit` after 10 tries in 60 s, `proof`, `other`). "Already authenticated" (0x02) asks for a fresh challenge once, as py-opendisplay does (current firmware never sends it: a new challenge request just clears the session). The step-2 reply's **server proof** (`CMAC(sessionKey, serverNonce‖clientNonce‖deviceId)`, bytes 3–18; every firmware sends it) is verified, so a peer that answers "OK" without knowing the key is rejected. Any auth failure fails the connect, since an encrypted device accepts no command without a session.
- **No downgrade:** "not configured" (0x03) comes *before* any proof, so anything impersonating the device could send it to switch encryption off. With a key set it is therefore refused (`startSession()` throws `not-configured`); `main.ts` (`connectWithKeys()`) then asks whether encryption was turned off on purpose, and only on yes forgets the device's saved key, clears the key field and connects without a key. Without any key, an unencrypted device connects normally.
- **Keys per device** (`main.ts`): keys that authenticated are saved by device name in `localStorage.odKeys` (`{name: hex}`). A connect tries the device's saved key first, then the key field (`startSession()` moves on after a wrong key; each try counts towards the device's 10-per-minute limit). The key field takes a 32-character hex key or the **device link** from the QR code the device shows (`opendisplay.org/l/?<base64url>`, 23 bytes: `[tag_type:2 BE][device id:3][key:16][manufacturer:2 BE]`, `parseKeyInput()`): the device ID gives its advertised name (`"OD"` + 6 upper-case hex digits), and the chooser then lists only that device (`requestDevice(name)`). An all-zero key in the link means none or hidden; the link still picks the device.
- A device with encryption on and no key set answers the config read with `RESP_AUTH_REQUIRED` (`OdEncryptionRequiredError`); the connect fails with a message asking for the key. With a session, the same reply (`OdSessionEndedError`) means the device ended it: its optional `session_timeout_seconds` (default 0 = never) runs from authentication, not from the last command. `sendImage()` re-authenticates up front once a session is 90 % of the way to the timeout (as py-opendisplay does), and if the device ends it mid-upload anyway, re-authenticates on the same link and sends once more. The firmware drops a link after 10 rejected frames (a PIPE_WRITE window can reach that), so the upload handler in `main.ts` also retries once after an `OdDisconnectedError`: reconnect (silently), send again.
- Errors show in the status line under the upload button (`bleError`, red, until the next attempt), not just in the console. `renderBleStatus()` derives the whole status (buttons, text, tooltip) from `bleState`, `odRemembered` and `bleError`.

**Upload paths**, tried in order by `sendImage()`. It logs the method, size, transfer time (until the device confirms it has the whole image) and refresh time to the console. `connectDevice()` logs per-phase connect timings. To compare paths on hardware, set `localStorage.odUpload = 'direct'` (skip PIPE_WRITE) or `'plain'` (also skip compression: the original upload) in the console; `localStorage.removeItem('odUpload')` restores the default.

| Path | When | How |
|---|---|---|
| PIPE_WRITE (`0x80`/`0x81`/`0x82`) | config bit `0x10`; encrypted only on firmware ≥ 2.26.1 (±32 nonce replay window, Firmware PR #136); not after a failed START on this connection | START negotiates window W (requested 16), ACK cadence N (4), frame ≤ 244 B (241 data B, 212 encrypted). Up to W frames in flight; SACK `[00 81][highest_seen][mask:4 LE]` every N frames; mod-256 seqs resolved against the window base; selective repeat (rewind if the device doesn't buffer out-of-order). Uncompressed transfers **auto-complete** on the device (no END may be sent); compressed ones end with an explicit `0x82`. No START reply within 15 s → direct write. |
| Compressed direct write | config bit `0x01` (streaming inflate), or `0x02` with zlib < 50 KB | START `[size:4 LE][first zlib bytes]` (≤ 200 B, 154 encrypted), rest in lock-step `0x71` chunks, END. Rejected START → uncompressed. |
| Direct write (`0x70`/`0x71`/`0x72`) | always works | One 230-B chunk (154 encrypted) per ACK. A `0x72` instead of a `0x71` ACK means the device auto-completed. |

All paths finish on `[00 73]` (refresh done) or `[00 74]` (refresh timed out). Data/END/refresh waits are 90 s (slow Spectra/ACeP SPI writes and refreshes take up to ~60 s).

Things that are easy to get wrong:
- **zlib window must be 9 bits** (512 B): the firmware's inflater rejects larger headers. The browser's `CompressionStream` can't do that, hence `pako` (`deflate(…, { level: 9, windowBits: 9 })`, lazily imported).
- **Rows are byte-aligned**: each row starts a new byte (`ceil(w·bits/8)` bytes per row, per bitplane for BWR), matching the firmware and py-opendisplay. Only matters for widths not a multiple of 8/4/2.
- **One deliberate deviation from the reference clients' pipe sender**: when an ACK is overdue while a retransmit is outstanding, it re-probes after 600 ms instead of waiting out the 15 s ACK timeout (a lost retransmit otherwise stalls the full window), and it aborts on 45 s of total silence rather than after 3 probes, so a device blocked on a slow SPI write isn't abandoned.
- Dithered images compress modestly: uniform random 6-colour noise still deflates to ~66% (6 inks in a 4-bit nibble leave slack); flat art compresses far more. The pipe is the main speed-up.

Measured on hardware (2026-10-08, 7.3" Spectra 6, 800×480, firmware 2.26.2, `transmission_modes` 0x19): compressed PIPE_WRITE sent the 192,000 B image as ~97–100 KB of zlib in 5.7 s (W 16, N 4, 0–1 retransmits); the panel refresh took a further ~33 s. Connecting takes ~2–3 s, almost all of it the GATT connection; the version and config reads add ~125 ms. The old lock-step path wasn't measured for comparison.

No automated BLE tests exist; the protocol code was developed against a scripted fake device (modelled on `Firmware/src/display_service.cpp` `handlePipeWriteData`, with frame loss, stalls and encryption) that isn't checked in. The physical device is the final check.

**Palette → OpenDisplay color scheme mapping** (`PALETTE_SCHEMES`):

| Palette group | Scheme | Encoding |
|---|---|---|
| `bw` | 0 | 1 bit/pixel, 8 px/byte, MSB first |
| `bwr` | 1 | 2 bitplanes (plane1 then plane2), 1 bit/pixel each |
| `bwry` | 3 | 2 bits/pixel, 4 px/byte, MSB first (black=0, white=1, yellow=2, red=3; panel IC 0x001D, EP29YR 128×296, has yellow/red swapped — `BWRY_CODES_BY_PANEL`) |
| `spectra6` | 4 | 4 bits/pixel nibble-packed (black=0, white=1, yellow=2, red=3, blue=5, green=6) |
| `grayscale4` | 5 | Two row-padded 1-bit planes (plane 0 then plane 1, streamed into the controller's two RAM planes). Each level (0=black..3=white) goes through the panel's grey-code table — `[3,1,2,0]`, or `[3,2,1,0]` for panel ICs 0x0028/0x0048 (`GRAY4_CODES_BY_PANEL`, from bb_epaper via py-opendisplay) — plane 0 = code bit 0, plane 1 = bit 1. Packed 2 bpp has the same byte count, so the firmware accepts it but shows a wrong image |
| `grayscale8` | 6 | 4 bits/pixel nibble-packed, Rec.709 luminance → 0–15 |
| `grayscale16` | 6 | 4 bits/pixel nibble-packed, Rec.709 luminance → 0–15 |
| `acep` | 7 | 4 bits/pixel nibble-packed (black=0, white=1, yellow=2, red=3, blue=4, green=5, orange=6 — blue/green differ from Spectra 6) |

Scheme 8 (Spectra 6 split): panels driven by two controllers (e.g. the 13.3" reTerminal E1004) take the left half of every row first, then the right half (`mid = floor(width/2)`, each half row-padded, same nibble codes as scheme 4). `encodeImage()` gets the connected device's `color_scheme` and uses this layout for `spectra6` when the device reports 8. Sent as plain rows instead, the top of the image shows on the left half and the bottom on the right, both squashed. Matches py-opendisplay `encode_4bpp(half_planes=True)` and ble-common.js byte for byte.

The Export section UI provides: an **↑ OpenDisplay BLE** / **↑ Gicisky BLE** split button (label reflects the active protocol), a **▾** dropdown with **OpenDisplay** / **Gicisky** protocol switchers plus **Connect** and **Disconnect** items, a shared connection status indicator, and a browser-compatibility hint. Switching protocol auto-disconnects the current connection. The active protocol is tracked in `bleProtocol` (`'opendisplay' | 'gicisky'`) and the connection in `bleState` (a discriminated union typed by protocol) in `main.ts`.

**Types dependency:** `@types/web-bluetooth` (dev dependency); `tsconfig.json` includes `"types": ["web-bluetooth"]`.

### Gicisky BLE upload

Implemented in `src/ble/gicisky.ts`. Sends the already-dithered `ideal` ImageData to Gicisky / Picksmart ESL badge devices over Web Bluetooth. Requires Chrome or Edge.

**BLE identifiers** (confirmed via `eigger/hass-gicisky` and `atc1441/ATC_GICISKY_ESL`):
- Manufacturer ID: `0x5053` (used as device filter)
- Service UUID: `0xFEF0`
- CMD characteristic: `0xFEF1` — commands out, notifications in
- IMG characteristic: `0xFEF2` — image data out

These UUIDs are consistent across all known Gicisky/Picksmart ESL models.

**Protocol** (4-step state machine, references: `eigger/hass-gicisky`, `fpoli/gicisky-tag`):
1. Write `[0x01]` to CMD → ack `[0x01, lo, hi]` where bytes 1–2 are the device's preferred block size (LE; typically `0xF4 0x00` = 244, giving a 240-byte payload after the 4-byte part-index header)
2. Write `[0x02, size LE4B, 0x00 0x00 0x00]` to CMD (8 bytes; or `[0x02, size LE4B, 0x01]` 6 bytes for mode2 devices) → ack `[0x02, ...]`
3. Write `[0x03]` to CMD → ack `[0x05, 0x00, ...]`
4. Loop: write `[partIdx LE4B, ...≤240B chunk]` to IMG → ack `[0x05, 0x00, nextPartIdx LE4B]` on CMD; `status != 0x00` signals completion. Stall guard: 3× identical part index → error.

Each step has a 5-second timeout. Notifications are always received on CMD; image data is always written to IMG.

**Device detection and compression:** After connecting, `connectDevice()` uses `watchAdvertisements()` (Chrome 87+) to read manufacturer data bytes 0 and 4, computing `deviceId = ((data[4] << 8) | data[0]) & 0x3FFF`. This is looked up in `DEVICE_TABLE` to determine compression mode and `invertLuminance`. Falls back to `compression: 'none'` if advertisement data is unavailable.

**Palette → Gicisky encoding:**

| Palette | Format | Notes |
|---|---|---|
| `bw` | 1 bit/pixel, 8 px/byte MSB-first | bit=1 for white; inverted if `invertLuminance` |
| `bwr` | 2 separate 1-bit planes (BW then Red) | BW plane: 1=white (or 1=non-white if `invertLuminance`); Red plane: 1=red |
| `bwry` | 2 bits/pixel, 4 px/byte MSB-first | black=00, white=01, yellow=10, red=11 |
| `spectra6`, `acep`, `grayscale*` | **Unsupported** | upload button disabled |

**Compression modes** (device-dependent, from `DEVICE_TABLE`):

| Mode | Devices | Format |
|---|---|---|
| `none` | Most small devices (2.1", 2.9", 4.2") | Raw plane bytes concatenated |
| `mode1` | 3.7" EPD (device ID `0x022B`) | `[4B LE total_len]` + per-column chunks: `[0x75][bytePerLine+7][bytePerLine][0x00×4][...column bytes]` |
| `mode2` | 7.5" (`0x012B`), 10.2" (`0x008B`) | BW+Red planes concatenated, split in half, each half wrapped in 64-byte QuickLZ L1 chunks (0x75), with raw fallback (0x74): `[4B LE half_raw_len][0x75/0x74][total_len][n][...data] ...` |

### Rotation

A **Rotation** dropdown (0°/90°/180°/270°) lives in the Display section's dim-row alongside Width and Height. The selected rotation is applied to the `ideal` ImageData before BLE upload **and** before PNG, BMP, and zip export — `applyRotationToImageData()` wraps `rotatePixels()` for the download paths; the BLE upload path calls `rotatePixels()` directly.

When a non-custom device preset is active, the UI shows a warning if the chosen rotation would produce output dimensions that don't match the preset's native dimensions (e.g. rotating 90° when the display is already portrait-native). The check in `checkRotationConflict()` compares the rotated output size against `preset.width × preset.height` and shows `#rotationWarn` if they differ.

The rotation select is excluded from the `dims-readonly` CSS rule so it remains interactive even when a preset locks the width/height fields.

### Auto-orientation

The **Orientation** dropdown (`#orientationSelect`, module state `orientationMode`: `'auto' | 'landscape' | 'portrait'`, default Auto; not in presets) picks the crop's orientation. `applyOrientation()` runs on image activation, device-preset change, Custom width/height input and Orientation change. It always starts from the display's **native** size (`nativeDims()`: the preset's, or the typed Custom dims) — never the current working dims — and decides the wanted orientation: Auto follows the active image (portrait if taller than wide), Landscape/Portrait force it for every image. If that differs from the native orientation (and the panel isn't square), `displayWidth`/`displayHeight` are swapped and Rotation gets a quarter turn (270°, or 90° if the user already chose it) so the output fits the panel again; otherwise Rotation is 0° (or 180° if the user chose it). The width/height input fields are intentionally **not** updated — showing both swapped dims and a non-zero rotation would be confusing.

The old `autoOrientDisplay()` swapped relative to the *current* dims and always set 270°, so going from a portrait image back to a landscape one left Rotation at 270° and exported sideways; deriving from the native size fixes that.

### Device preset cascade menu

The Device preset dropdown is a custom two-level cascade (`#presetCascade` trigger + a `position: fixed` menu/submenus appended to `document.body`, built in `buildCascadeMenu()` in `src/main.ts`). Manufacturers are top-level items; their models open in a flyout submenu. Selection goes through the hidden `#presetSelect` element so existing change handlers keep working.

**Do not use `mouseenter`/`mouseleave` for the submenus:** some Chromium-based browsers (Arc) fail to synthesize hover boundary events over fixed-position overlays, only delivering the deferred enter event on click. Hover detection is therefore a delegated `pointermove` listener on the menu, clicking a manufacturer always opens (never toggles) its submenu, and the hide timer resets rather than stacks. Submenus flip to the left / clamp vertically when they would overflow the viewport (Arc's sidebar narrows it).

### Crop position widget

Dragging the crop box (`#cropWidget`, cover/none resize modes when the aspect ratios differ) moves the box and updates the original preview live (once per animation frame, from a canvas of the source drawn once at drag start); the image is re-dithered on mouse release, and only if it moved. Re-dithering on every mousemove made dragging stutter.

### Zoom / pan

Clicking either preview canvas zooms to 1:1 pixels, centered on the click point. Dragging pans both canvases in sync. Clicking again returns to fit view. Changing any setting exits zoom mode. Implemented via `position: absolute` canvas inside an `overflow: hidden` `.canvas-viewport` div; both canvases receive the same `transform: translate()`.

**Fit view is averaged, not nearest neighbour.** Unzoomed, an image larger than the viewport is not the full canvas shrunk by CSS: with `image-rendering: pixelated` that is nearest neighbour, which shows one pixel in several and aliases dither patterns into speckle and moiré the panel doesn't have. DBS suffers most, because it mixes high-contrast inks (it mixes in linear light, so it needs more dark dots than error diffusion, and only judges the eye-blurred result). Measured on a painting, guysie Spectra 6, Pre-DBS, 40 % preview: nearest neighbour gave DBS 15.1 OKLab ΔE×100 of noise vs 12.4 for Dizzy, while an area average gave 3.8 vs 4.0. Each pane therefore has a second canvas (`canvasOriginalFit`/`canvasDitheredFit`, class `preview-fit`) holding `downscaleLinear()` of the full image at the device-pixel size the fit view occupies: an exact area average (fractional footprints weighted by overlap) in **linear light**, since the eye averages light. The browser's smooth scaling isn't used: it averages too few pixels at large reductions, and averages sRGB codes, which weighs dark dots too heavily (a black/white checkerboard should look like sRGB 188, not 128). `putImageData()` records each pane's image and `renderFitView()` redraws on new data, viewport resize (`ResizeObserver`) and `devicePixelRatio` changes; the viewport gets `fit-active` when the averaged canvas is shown (CSS swaps the two). When there are enough device pixels for every image pixel, the full canvas is shown as before. Zoom/pan always use the full canvases; click-to-zoom measures the click on whichever canvas is visible. About 40 ms per pane for a 1200×1600 image.

## Deployment

GitHub Actions (`.github/workflows/deploy.yml`) deploys with GitHub's artifact-based Pages deploy (`upload-pages-artifact` + `deploy-pages`; no `gh-pages` branch). One site holds two builds:

- **`main`** at the root: the released app that everyone uses.
- **`preview`** under `/preview/`: work in progress, to test before it is merged into `main`. The build is marked: `(preview)` in the title, a `noindex` meta tag, and an orange banner with the commit and a link back to the released version. The workflow adds these by editing `index.html` before the build; nothing in the repo changes.

A push to either branch rebuilds **both** (each from its branch's latest commit), so deploying one never removes the other; without a `preview` branch only `main` is built. Workflow: develop on a feature branch, push it to `preview` (force-push is fine, it's a scratch slot), test at `<site>/preview/` (in the browser and on the panel via BLE upload), and merge into `main` only once it's approved. Both builds share one origin and so one `localStorage` (saved BLE keys per device, the `odUpload` override). The `github-pages` environment must allow deployments from `preview` (repo Settings → Environments → `github-pages` → Deployment branches), or preview pushes are refused.

`vite.config.ts` uses `base: './'` so all asset paths are relative, which is required for GitHub Pages subdirectory hosting.
