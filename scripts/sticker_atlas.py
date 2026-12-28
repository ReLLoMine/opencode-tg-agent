#!/usr/bin/env python3
"""Compose a sticker contact sheet (atlas) from local image files using Pillow.

Usage:
  python sticker_atlas.py --out atlas.png --items '[{"path":"/a/01.webp","idx":1,"emoji":"😂"}]'
Options: --columns (default 8), --cell (px, default 128), --label-height (default 22).
Skips unreadable files; prints `OK: atlas=<path> cells=N cols=C rows=R skipped=K`
or exits non-zero with an error message (e.g. Pillow missing / no images).
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path


def load_font(size: int):
    from PIL import ImageFont

    candidates = [
        os.environ.get("STICKER_ATLAS_FONT", ""),
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
        "C:/Windows/Fonts/arial.ttf",
        "C:/Windows/Fonts/segoeui.ttf",
        "/System/Library/Fonts/Helvetica.ttc",
    ]
    for c in candidates:
        if c and Path(c).exists():
            try:
                return ImageFont.truetype(c, size)
            except Exception:
                pass
    try:
        return ImageFont.load_default()
    except Exception:
        return None


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--items", required=True, help="JSON list of {path, idx, emoji}")
    ap.add_argument("--columns", type=int, default=8)
    ap.add_argument("--cell", type=int, default=128)
    ap.add_argument("--label-height", type=int, default=22)
    args = ap.parse_args()

    try:
        from PIL import Image, ImageDraw
    except Exception as e:
        print(f"Pillow (PIL) недоступен: {e}", file=sys.stderr)
        return 2

    try:
        items = json.loads(args.items)
        if not isinstance(items, list):
            raise ValueError("items must be a JSON list")
    except Exception as e:
        print(f"bad --items: {e}", file=sys.stderr)
        return 2

    cell = max(32, min(512, args.cell))
    label_h = max(0, min(64, args.label_height))
    columns = max(1, min(16, args.columns))

    cells: list[tuple[object, int, str]] = []
    skipped = 0
    for it in items:
        if not isinstance(it, dict):
            skipped += 1
            continue
        p = it.get("path")
        idx = it.get("idx")
        if not p or idx is None or not Path(p).exists():
            skipped += 1
            continue
        try:
            im = Image.open(p)
            im.load()
            if im.mode in ("RGBA", "LA", "P"):
                im = im.convert("RGBA")
            else:
                im = im.convert("RGB")
            cells.append((im, int(idx), str(it.get("emoji") or "")))
        except Exception:
            skipped += 1

    if not cells:
        print("нет пригодных изображений для атласа", file=sys.stderr)
        return 3

    cols = min(columns, len(cells))
    rows = (len(cells) + cols - 1) // cols
    cell_total_h = cell + label_h
    bg = (26, 27, 32)
    atlas = Image.new("RGB", (cols * cell, rows * cell_total_h), bg)
    draw = ImageDraw.Draw(atlas)
    font = load_font(max(12, min(20, label_h - 4)) if label_h else 12)

    for i, (im, idx, _emoji) in enumerate(cells):
        col = i % cols
        row = i // cols
        x0 = col * cell
        y0 = row * cell_total_h
        thumb = im.copy()
        thumb.thumbnail((cell - 8, cell - 8))
        px = x0 + (cell - thumb.width) // 2
        py = y0 + (cell - thumb.height) // 2
        if thumb.mode == "RGBA":
            atlas.paste(thumb, (px, py), thumb)
        else:
            atlas.paste(thumb, (px, py))
        if label_h > 0:
            label = f"#{idx}"
            ty = y0 + cell + max(0, (label_h - (font.size if hasattr(font, 'size') else 12)) // 2 - 2)
            if font is not None:
                try:
                    bbox = draw.textbbox((0, 0), label, font=font)
                    tw = bbox[2] - bbox[0]
                except Exception:
                    tw = 0
                draw.text((x0 + max(4, (cell - tw) // 2), ty), label, fill=(235, 235, 240), font=font)

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    atlas.save(out, "PNG")
    print(f"OK: atlas={out} cells={len(cells)} cols={cols} rows={rows} skipped={skipped}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
