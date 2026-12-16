import type { CliRenderer, NativeImage, RGBA, resolveImageRenderProtocol } from '@opentui/core'
import { type Mask, alpha, glyphs, icons, kerning, keycaps } from './sidebar-masks'
import type { Artwork } from './sidebar-layout'
import { inflateSync } from 'node:zlib'

export interface Cell {
  width: number
  height: number
  protocol: 'kitty' | 'sixel'
}

export function pixelCell(
  renderer: CliRenderer,
  resolve?: typeof resolveImageRenderProtocol
): Cell | undefined {
  const { capabilities, resolution, terminalWidth, terminalHeight } = renderer
  if (!resolve || !capabilities || capabilities.multiplexer === 'tmux' || process.env.TMUX) {
    return
  }
  const w = (resolution?.width ?? 0) / terminalWidth
  const h = (resolution?.height ?? 0) / terminalHeight
  const known = Number.isFinite(w + h) && w > 0 && h > 0
  const protocol = resolve('auto', capabilities, known)
  if (protocol !== 'kitty' && !(protocol === 'sixel' && known)) {
    return
  }
  // Kitty can scale to cells before the pixel-size reply. Bound work even on bogus replies.
  const height = known ? Math.min(80, Math.max(32, Math.round(h))) : 32
  const width = known ? Math.round(height * Math.min(0.7, Math.max(0.33, w / h))) : 16
  return { width, height, protocol }
}

// Only the fixed sidebar alphabet goes through this path. The font's pen position
// includes side bearings and pair kerning; centering uses the actual ink instead.
function lettering({ kind, label }: Artwork) {
  if (kind === 'key') {
    if (!Object.hasOwn(keycaps, label)) {
      return
    }
    const mask = keycaps[label]
    return {
      run: [{ mask, x: 0, y: 0 }],
      width: mask.width,
      center: mask.height / 2,
      cap: mask.height,
    }
  }
  if (label.length > 24) {
    return
  }
  const run: { mask: Mask; x: number; y: number }[] = []
  let pen = 0
  let previous = ''
  let left = Infinity
  let right = -Infinity
  let top = Infinity
  let bottom = -Infinity
  for (const char of label) {
    const mask = glyphs[char]
    if (!mask) {
      return
    }
    pen += kerning[previous + char] ?? 0
    if (mask.width) {
      const x = pen + mask.left
      run.push({ mask, x, y: mask.top })
      left = Math.min(left, x)
      right = Math.max(right, x + mask.width)
      top = Math.min(top, mask.top)
      bottom = Math.max(bottom, mask.top + mask.height)
    }
    pen += mask.advance
    previous = char
  }
  if (run.length === 0) {
    return
  }
  for (const item of run) {
    item.x -= left
  }
  // Count only part of the g/y/Q descent. Mixed case also carries more ink
  // below the cap midline than digits do; lift it slightly within the pill.
  const cap = glyphs.O.height
  const lift = /[a-z]/.test(label) ? cap * 0.04 : 0
  const center = (top + Math.min(bottom, bottom * 0.4)) / 2 + lift
  return { run, width: right - left, center, cap }
}

function dimensions(art: Artwork, cell: Cell) {
  const text = lettering(art)
  if (!text) {
    return
  }
  const key = art.kind === 'key'
  const height = Math.round(cell.height * (key ? 0.82 : 0.68))
  // Limit the advance on narrow cells so three compact counts still fit at 34 columns.
  const cap = key
    ? Math.min((height * 2) / 3, cell.width * 1.43)
    : Math.min(height * 0.56, cell.width * 1.04)
  const scale = cap / text.cap
  const symbol = art.mark ? cap * (art.mark === 'bad' ? 1 : 1.1) : 0
  const prefix = symbol ? symbol + cap * 0.37 : 0
  const ink = prefix + text.width * scale
  const inset = Math.max(1, Math.round(height * 0.04))
  // The button fills its entire cell target (apart from the antialiasing inset).
  const width = key
    ? (art.label === 'grid' ? 3 : Math.ceil(ink / cell.width + 1.7)) * cell.width - 2 * inset
    : Math.max(height, Math.round(ink + height * 0.76))
  return { height, width, text, scale, symbol, prefix, ink, inset }
}

export function artColumns(art: Artwork, cell: Cell): number | undefined {
  if (art.kind === 'rule' || art.kind === 'icon' || art.kind === 'clear') {
    return 1
  }
  const box = dimensions(art, cell)
  return box && Math.ceil((box.width + box.inset * 2) / cell.width)
}

// A summed-area table per *used* mask, never per label, size or theme. Bilinear
// interpolation of its corners gives an exact box filter even at fractional offsets.
let atlas: Uint8Array | undefined = undefined
const tables = new Map<Mask, Uint32Array>()

function integral(mask: Mask) {
  const cached = tables.get(mask)
  if (cached) {
    return cached
  }
  atlas ??= inflateSync(Buffer.from(alpha(), 'base64'))
  const stride = mask.width + 1
  const table = new Uint32Array(stride * (mask.height + 1))
  let source = mask.offset
  for (let y = 1; y <= mask.height; y++) {
    let row = 0
    for (let x = 1; x <= mask.width; x++) {
      row += atlas[source++]
      table[y * stride + x] = table[(y - 1) * stride + x] + row
    }
  }
  tables.set(mask, table)
  return table
}

function stamp(
  mask: Mask,
  left: number,
  top: number,
  scale: number,
  blend: (x: number, y: number, coverage: number) => void
) {
  const table = integral(mask)
  const stride = mask.width + 1
  const sum = (x: number, y: number) => {
    const u = Math.max(0, Math.min(mask.width, (x - left) / scale))
    const v = Math.max(0, Math.min(mask.height, (y - top) / scale))
    const i = Math.min(mask.width - 1, Math.floor(u))
    const j = Math.min(mask.height - 1, Math.floor(v))
    const a = j * stride + i
    const b = a + stride
    const upper = table[a] + (u - i) * (table[a + 1] - table[a])
    const lower = table[b] + (u - i) * (table[b + 1] - table[b])
    return upper + (v - j) * (lower - upper)
  }
  for (let y = Math.floor(top); y < top + mask.height * scale; y++) {
    let previous = 0
    for (let x = Math.floor(left); x < left + mask.width * scale; x++) {
      const total = sum(x + 1, y + 1) - sum(x + 1, y)
      blend(x, y, ((total - previous) * scale * scale) / 255)
      previous = total
    }
  }
}

/** Graphics cells replace the terminal background. Composite against the actual row. */
export function paintArt(
  art: Artwork,
  cell: Cell,
  columns: number,
  fg: RGBA,
  bg: RGBA,
  surface: RGBA,
  image: typeof NativeImage,
  renderer: CliRenderer
): NativeImage {
  const w = columns * cell.width
  const h = cell.height
  const data = new Uint8Array(w * h * 4)
  data.set(surface.toInts())
  data[3] = 255
  const pixels = new Uint32Array(data.buffer)
  pixels.fill(pixels[0])
  if (art.kind === 'clear') {
    return image.fromPixels(data, w, h, { owner: renderer.nativeScene.resourceContext })
  }
  const foreground = fg.toInts()
  const background = bg.toInts()
  const pixel = (x: number, y: number, color: number[], coverage: number) => {
    if (coverage <= 0 || x < 0 || x >= w || y < 0 || y >= h) {
      return
    }
    const i = (x + y * w) * 4
    const a = Math.min(1, coverage)
    for (let k = 0; k < 3; k++) {
      data[i + k] = Math.round(a * color[k] + (1 - a) * data[i + k])
    }
  }
  const blend = (x: number, y: number, a: number) => pixel(x, y, foreground, a)
  if (art.kind === 'rule') {
    for (let x = 0; x < w; x++) {
      blend(x, Math.floor(h / 2), 1)
    }
  } else if (art.kind === 'icon' && art.mark) {
    const mark = icons[art.mark]
    const size = Math.min(cell.width - 2, h * 0.53)
    const scale = Math.min(size / mark.width, (size * 1.14) / mark.height)
    const x = (w - mark.width * scale) / 2
    stamp(mark, x, (h - mark.height * scale) / 2, scale, blend)
  } else {
    const box = dimensions(art, cell)
    if (!box) {
      return image.fromPixels(data, w, h, { owner: renderer.nativeScene.resourceContext })
    }
    const { height, inset, text } = box
    const width = Math.min(w - 2 * inset, box.width)
    const edge = width / 2 + inset
    const cx = { left: edge, center: w / 2, right: w - edge }[art.align ?? 'center']
    const mid = Math.floor((h - height) / 2) + height / 2
    const r = art.kind === 'key' ? height * 0.25 : height / 2
    for (let y = mid - height / 2; y < mid + height / 2; y++) {
      for (let x = Math.floor(cx - width / 2); x < cx + width / 2; x++) {
        const dx = Math.max(0, Math.abs(x + 0.5 - cx) - width / 2 + r)
        const dy = Math.max(0, Math.abs(y + 0.5 - mid) - height / 2 + r)
        pixel(x, y, background, r + 0.5 - Math.hypot(dx, dy))
      }
    }
    const fit = Math.min(1, (width * 0.9) / box.ink)
    const left = cx - (box.ink * fit) / 2
    if (art.mark) {
      const mark = icons[art.mark]
      const scale = (box.symbol * fit) / mark.width
      stamp(mark, left, mid - (mark.height * scale) / 2, scale, blend)
    }
    const origin = left + box.prefix * fit
    const scale = box.scale * fit
    for (const { mask, x, y } of text.run) {
      stamp(mask, origin + x * scale, mid + (y - text.center) * scale, scale, blend)
    }
  }
  return image.fromPixels(data, w, h, { owner: renderer.nativeScene.resourceContext })
}
