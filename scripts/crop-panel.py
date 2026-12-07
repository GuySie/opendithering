#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.10"
# dependencies = ["pillow"]
# ///
"""Cover-crop an image to panel size and save it as PNG, for scripts that need panel-sized input
(genab.mts, the benchmark): Node has no JPEG/WebP decoder here and the app's resize needs a canvas.

    uv run scripts/crop-panel.py IMAGE OUT.png [--size 1200x1600]

Keep the output out of this repo when the image is someone else's work.
"""
import argparse
from PIL import Image, ImageOps

ap = argparse.ArgumentParser()
ap.add_argument("image")
ap.add_argument("out")
ap.add_argument("--size", default="1200x1600")
args = ap.parse_args()
w, h = (int(v) for v in args.size.lower().split("x"))
Image.MAX_IMAGE_PIXELS = None  # the test images go up to ~100 MP
img = ImageOps.exif_transpose(Image.open(args.image)).convert("RGB")
ImageOps.fit(img, (w, h), Image.LANCZOS, centering=(0.5, 0.5)).save(args.out)
print(f"{args.out}: {w}x{h}")
