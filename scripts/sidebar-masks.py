# /// script
# requires-python = ">=3.11"
# dependencies = ["Pillow==12.2.0", "resvg-py==0.2.6"]
# ///
"""Regenerate src/sidebar-masks.ts, independently of the Bun build.

Fetch these two OFL 1.1 originals once into a scratch directory (see LICENSE.fonts):
https://raw.githubusercontent.com/googlefonts/nunito/8c6a9bb9732545b9ed53f29ec5e1ab0ff53c4e6f/fonts/variable/Nunito%5Bwght%5D.ttf
https://raw.githubusercontent.com/googlefonts/JetBrainsMono/19371302b95d218af43299bce79ddbddd0bc364d/fonts/variable/JetBrainsMono%5Bwght%5D.ttf

    uv run --python 3.13 scripts/sidebar-masks.py /path/to/Nunito.ttf /path/to/JetBrainsMono.ttf

Once dependencies are cached, add --offline to uv run. The script itself never
uses the network, installed fonts or the system's text layout engine.
"""

import base64
from hashlib import sha256
from io import BytesIO
from itertools import product
from pathlib import Path
import sys
import zlib

from PIL import Image, ImageFont
from resvg_py import svg_to_bytes


def load(path, digest, weight):
    data = Path(path).read_bytes()
    if sha256(data).hexdigest() != digest:
        raise ValueError(f"Unexpected font: {path}. See the pinned sources above.")
    face = ImageFont.truetype(BytesIO(data), 104, layout_engine=ImageFont.Layout.RAQM)
    if face.layout_engine != ImageFont.Layout.RAQM:
        raise RuntimeError("Use Pillow with RAQM for fractional advances and kerning")
    face.set_variation_by_axes([weight])
    return face


# Original 24-unit pictograms. Stroke widths account for the density of each
# drawing when reduced to a single terminal column. Cutouts use even-odd fill.
icons = {
    "folder": '<path d="M2.5 17.5v-12q0-2 2-2h5l3 3h7q2 0 2 2v9q0 2-2 2h-15q-2 0-2-2ZM3 10h18"/>',
    "chat": '<path d="M8 18.5 3 22v-15q0-4 4-4h10q4 0 4 4v7.5q0 4-4 4ZM8 8.5h8M8 13h5"/>',
    "database": '<g stroke-width="2.25"><ellipse cx="12" cy="5.5" rx="9" ry="3.5"/>'
                '<path d="M3 5.5v13c0 4.7 18 4.7 18 0v-13M3 12c0 4.7 18 4.7 18 0"/></g>',
    "next": '<path stroke-width="2.8" d="m8 4 8 8-8 8"/>',
    "feature": '<path fill="black" stroke="none" d="M12 0C15 8 16 9 24 12C16 15 15 16 12 24'
               'C9 16 8 15 0 12C8 9 9 8 12 0Z"/>',
    "bugfix": '<path d="M5 4l3 3m11-3-3 3M2 10l4 2m12 0 4-2M2 19l4-3m12 0 4 3"/>'
              '<path fill="black" stroke="none" d="M5 13a7 7 0 1 1 14 0v2a7 7 0 1 1-14 0ZM11 12v7h2v-7Z"/>',
    "refactor": '<path d="M3 10C5 1 17 1 21 9m0-6v6h-6M21 14c-2 9-14 9-18 1m0 6v-6h6"/>',
    "change": '<path stroke-width="3.4" d="m3 12 6 6L21 5"/>',
    "discovery": '<circle cx="10" cy="10" r="7.5"/><path stroke-width="3.5" d="M16 16l5 5"/>',
    "decision": '<path stroke-width="2.2" d="M12 2v19m-4 0h8M3 5h18M5 6l-3.5 8h7ZM19 6l-3.5 8h7Z"/>'
                '<path fill="black" stroke="none" d="M1 14a4 4 0 0 0 8 0M15 14a4 4 0 0 0 8 0"/>',
    "security_alert": '<path fill="black" stroke="none" d="M10.1 3q1.9-3.4 3.8 0L23 19q1.5 3-2 3H3'
                      'q-3.5 0-2-3ZM10.5 8l.3 7h2.4l.3-7ZM10.4 18a1.6 1.6 0 1 0 3.2 0a1.6 1.6 0 1 0-3.2 0"/>',
    "security_note": '<path fill="black" stroke="none" d="M12 1Q16 4 22 4C22 14 21 18 12 23'
                     'C3 18 2 14 2 4Q8 4 12 1ZM10.5 12a3 3 0 1 1 3 0l.7 5H9.8Z"/>',
    "unknown": '<path d="M12 2 22 12 12 22 2 12Z"/>',
    "busy": '<circle cx="12" cy="12" r="9.5"/><path d="M12 6.5V12l4 2.5"/>',
    "ok": '<path stroke-width="3.8" d="m3 12 6 6L21 5.5"/>',
    "bad": '<path fill="black" stroke="none" d="M1 12a11 11 0 1 0 22 0 11 11 0 1 0-22 0'
           'M10.4 5.5l.3 8h2.6l.3-8ZM10.3 17a1.7 1.7 0 1 0 3.4 0a1.7 1.7 0 1 0-3.4 0"/>',
}


def icon_mask(drawing):
    svg = ('<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 24 24" '
           'fill="none" fill-rule="evenodd" stroke="black" stroke-width="2.5" '
           f'stroke-linejoin="round" stroke-linecap="round">{drawing}</svg>')
    png = svg_to_bytes(svg_string=svg, skip_system_fonts=True)
    return Image.open(BytesIO(png)).getchannel("A")


def lettering(face, text):
    mask, offset = face.getmask2(text, mode="L", anchor="ls", features=["-liga"])
    if bytes(mask) == bytes(face.getmask("\uffff")):
        raise ValueError(f"Missing glyph for {text!r}")
    return Image.frombytes("L", mask.size, bytes(mask)), offset


def dashboard(face):
    # One continuous hit target. Compose at 4x the 17x44 cell sample, using
    # the same staggered four panels in the compact and labelled buttons.
    grid = icon_mask('<g stroke-width="2"><rect x="1" y="1" width="9" height="12" rx="1.6"/>'
                     '<rect x="14" y="1" width="9" height="8" rx="1.6"/>'
                     '<rect x="1" y="17" width="9" height="6" rx="1.6"/>'
                     '<rect x="14" y="13" width="9" height="10" rx="1.6"/></g>')
    word = lettering(face, "Dashboard")[0]
    word = word.crop(word.getbbox())
    arrow = icon_mask('<path stroke-width="2.6" d="M6 18 18 6M7 6h11v11"/>')
    arrow = arrow.crop(arrow.getbbox())
    full = Image.new("L", (grid.width + 40 + word.width + 40 + arrow.width, grid.height))
    full.paste(grid)
    full.paste(word, (grid.width + 40, (grid.height - word.height) // 2 - 1))
    full.paste(arrow, (full.width - arrow.width, (grid.height - arrow.height) // 2))
    return {"grid": grid, "Dashboard": full}


def prop(name):
    return name if name.isalpha() else repr(name)


def generate(badge, key):
    labels = ["Online", "Offline", "Capture off", "Queue ", " obs", "Feature", "Bugfix",
              "Refactor", "Change", "Discovery", "Decision", "Security alert", "Security note"]
    counts = "0123456789.kMBTQ— "
    # Keep the original subpixel advances. No ligatures: dynamic runs are composed
    # from individual glyphs; save only pair adjustments used by these labels.
    pairs = set(product(counts, repeat=2))
    for text in labels:
        pairs.update(zip(text, text[1:]))
    atlas = bytearray()

    def store(image, offset=None, advance=None):
        box = image.getbbox() or (0, 0, 0, 0)
        ink = image.crop(box)
        fields = f"offset: {len(atlas)}, width: {ink.width}, height: {ink.height}"
        if offset is not None:
            fields += f", left: {offset[0] + box[0]}, top: {offset[1] + box[1]}, advance: {advance:.10g}"
        atlas.extend(ink.tobytes())
        return "{ " + fields + " }"

    lines = ["// Generated by scripts/sidebar-masks.py. Icons drawn for this project.",
             "// Nunito (780) and JetBrains Mono (760) masks: SIL OFL 1.1 (LICENSE.fonts).",
             "import type { Mark } from './sidebar-layout'", "",
             "export interface Mask {", "  offset: number", "  width: number", "  height: number", "}", "",
             "export interface Glyph extends Mask {", "  left: number", "  top: number", "  advance: number", "}", "",
             "export const glyphs: Record<string, Glyph> = {"]
    for char in sorted(set(counts + ''.join(labels))):
        glyph = store(*lettering(badge, char), badge.getlength(char))
        lines.append(f"  {prop(char)}: {glyph},")
    lines += ["}", "", "export const kerning: Record<string, number> = {"]
    for a, b in sorted(pairs):
        delta = badge.getlength(a + b, features=["-liga"]) - badge.getlength(a) - badge.getlength(b)
        if delta:
            lines.append(f"  {prop(a + b)}: {delta:.10g},")
    lines += ["}", "", "export const keycaps: Record<string, Mask> = {"]
    for name, mask in dashboard(key).items():
        lines.append(f"  {name}: {store(mask)},")
    lines += ["}", "", "export const icons: Record<Mark, Mask> = {"]
    for name, svg in icons.items():
        lines.append(f"  {name}: {store(icon_mask(svg))},")
    compressed = base64.b64encode(zlib.compress(atlas, 9)).decode("ascii")
    lines += ["}", "", "export const alpha = () =>", f"  '{compressed}'", ""]
    output = Path(__file__).resolve().parents[1] / "src/sidebar-masks.ts"
    output.write_text("\n".join(lines), encoding="utf-8", newline="\n")


if __name__ == "__main__":
    generate(load(sys.argv[1], "bb55a5ca5c2042335b3991af27c4d0705d0ef41cac6164ac737fd8f2a1e85207", 780),
             load(sys.argv[2], "3cfafa86e28b87184d592fef82846e8c10cb48653c62efcda34f082da225ec34", 760))
