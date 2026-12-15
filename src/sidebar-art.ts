import type { Artwork, Mark } from './sidebar-layout'
import type { CliRenderer, NativeImage, RGBA, resolveImageRenderProtocol } from '@opentui/core'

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

// Original one-line drawings. Each digit pair is an (x,y) vertex; spaces lift the pen.
// Only the short, fixed UI labels need lettering. Titles and Worker text stay native.
const strokes: Record<string, string> = {
  '0': '103041463717060110',
  '1': '112027 1737',
  '2': '01103041420747',
  '3': '011030414233 13334446371706',
  '4': '3730 300545',
  '5': '400003334446371706',
  '6': '403010010617374644331303',
  '7': '004017',
  '8': '103041423313020110 1304061737464433',
  '9': '0737464130100102133342',
  '.': '2727',
  '—': '0343',
  ' ': '',
  B: '07003041423303 3344463707',
  C: '4130100106173746',
  D: '07002041462707',
  E: '40000747 0333',
  F: '400007 0333',
  M: '0700244047',
  O: '103041463717060110',
  Q: '103041463717060110 2548',
  R: '07003041433304 2447',
  S: '413010010213344546371706',
  T: '0040 2027',
  a: '03324347 443506173746',
  b: '0007 0412324346371706',
  c: '4332120306173746',
  d: '4047 4332120306173746',
  e: '04444332120306173746',
  f: '40302127 0333',
  g: '4248391908 4332120305163645',
  h: '0007 0412324347',
  i: '2020 122227 1737',
  k: '0007 4205 2447',
  l: '10202737',
  n: '0207 0412324347',
  o: '123243463717060312',
  p: '0209 0312324345361605',
  r: '0207 04123243',
  s: '423212031435463707',
  t: '11163747 0232',
  u: '0206173746 4247',
  v: '022742',
  x: '0247 4207',
  y: '022642 2609',
  '↑': '2720 022042',
  '↓': '2027 052745',
}
const drawings: Record<Mark, string> = {
  folder: '0111315383949788180701 0494',
  chat: '1181929586361808050211 2363 2545',
  discovery: '205071745626040120 5599',
  change: '043791',
  database: '02118192831302 020718889792 05168695',
  feature: '4095490540',
  bugfix: '326273766737261332 2132 7162 0414 7494 0716 7697 4247',
  refactor: '0321618294 919464 9678381705 080535',
  busy: '0321618294 919464 9678381705 080535',
  decision: '1282 4048 2868 1205162512 8275869582',
  security_alert: '40088840 4345 4747',
  security_note: '13162547598683134013 4446',
  unknown: '4195480541',
  next: '317539',
  ok: '043793',
  bad: '4145 4747',
}

function dimensions(art: Artwork, cell: Cell) {
  const height = Math.round(cell.height * (art.kind === 'key' ? 0.64 : 0.68))
  const step = Math.min(cell.width * 0.8, height * 0.47)
  const symbol = art.mark ? height * 0.76 : 0
  const padding = art.kind === 'key' ? height * 0.5 : height * 0.78
  const width = symbol + art.label.length * step + padding
  return { height, step, symbol, width }
}

export function artColumns(art: Artwork, cell: Cell): number | undefined {
  if (art.kind === 'rule' || art.kind === 'icon') {
    return 1
  }
  if (art.label.length > 24 || [...art.label].some((char) => !Object.hasOwn(strokes, char))) {
    return
  }
  const { width } = dimensions(art, cell)
  return Math.ceil(width / cell.width)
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
  const foreground = fg.toInts()
  const background = bg.toInts()
  const { height, width, step, symbol } = dimensions(art, cell)
  const mid = h / 2
  const pixel = (x: number, y: number, color: number[], coverage: number) => {
    if (coverage <= 0) {
      return
    }
    const i = (x + y * w) * 4
    const a = Math.min(1, coverage)
    const rest = ((1 - a) * data[i + 3]) / 255
    for (let k = 0; k < 3; k++) {
      data[i + k] = Math.round((a * color[k] + rest * data[i + k]) / (a + rest))
    }
    data[i + 3] = Math.round((a + rest) * 255)
  }
  if (art.kind === 'rule') {
    for (let x = 0; x < w; x++) {
      pixel(x, Math.floor(mid), foreground, 1)
    }
  } else if (art.kind !== 'icon') {
    const r = art.kind === 'key' ? height * 0.21 : height / 2
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const dx = Math.max(0, Math.abs(x + 0.5 - w / 2) - width / 2 + r)
        const dy = Math.max(0, Math.abs(y + 0.5 - mid) - height / 2 + r)
        pixel(x, y, background, r + 0.5 - Math.hypot(dx, dy))
      }
    }
  }
  const draw = (path: string, x0: number, y0: number, sx: number, sy: number, radius: number) => {
    for (const part of path.split(' ')) {
      for (let i = 2; i < part.length; i += 2) {
        const ax = x0 + Number(part[i - 2]) * sx
        const ay = y0 + Number(part[i - 1]) * sy
        const bx = x0 + Number(part[i]) * sx
        const by = y0 + Number(part[i + 1]) * sy
        const dx = bx - ax
        const dy = by - ay
        const maxX = Math.min(w, Math.max(ax, bx) + radius + 1)
        const maxY = Math.min(h, Math.max(ay, by) + radius + 1)
        for (let y = Math.max(0, Math.floor(Math.min(ay, by) - radius)); y < maxY; y++) {
          for (let x = Math.max(0, Math.floor(Math.min(ax, bx) - radius)); x < maxX; x++) {
            const u = x + 0.5 - ax
            const v = y + 0.5 - ay
            const t = Math.max(0, Math.min(1, (u * dx + v * dy) / (dx * dx + dy * dy || 1)))
            pixel(x, y, foreground, radius + 0.5 - Math.hypot(u - t * dx, v - t * dy))
          }
        }
      }
    }
  }
  let cursor = (w - art.label.length * step - symbol) / 2
  if (art.mark) {
    const solo = art.kind === 'icon'
    const size = solo ? w * 0.82 : symbol * 0.7
    draw(
      drawings[art.mark],
      (solo ? w / 2 : cursor + symbol * 0.4) - size / 2,
      mid - size / 2,
      size / 9,
      size / 9,
      size * 0.065
    )
    cursor += symbol
  }
  for (const char of art.label) {
    const sy = height * 0.071
    draw(strokes[char], cursor + step * 0.19, mid - sy * 3.5, step * 0.155, sy, step * 0.112)
    cursor += step
  }
  return image.fromPixels(data, w, h, { owner: renderer.nativeScene.resourceContext })
}
