import { type Cell, artColumns, paintArt } from './sidebar-art'
import type { CliRenderer, NativeImage, RGBA } from '@opentui/core'
import { expect, test } from 'bun:test'
import type { Artwork } from './sidebar-layout'
import { icons } from './sidebar-masks'

const wez: Cell = { width: 17, height: 44, protocol: 'kitty' }
const cells: Cell[] = [
  wez,
  { width: 12, height: 32, protocol: 'sixel' },
  { width: 8, height: 20, protocol: 'kitty' },
  { width: 26, height: 80, protocol: 'kitty' },
]

// Capture the actual RGBA upload without a native scene. Red is ink coverage,
// green is the capsule silhouette, black the (deliberately transparent) theme row.
function capture(data: Uint8Array, width: number, height: number) {
  return { data, width, height }
}

function render(art: Artwork, cell = wez, extra = 0) {
  const columns = artColumns(art, cell)
  expect(columns, art.label).toBeDefined()
  const ink = { toInts: () => [255, 255, 0, 255] } as RGBA
  const fill = { toInts: () => [0, 255, 0, 255] } as RGBA
  const row = { toInts: () => [0, 0, 0, 0] } as RGBA
  const image = { fromPixels: capture } as unknown as typeof NativeImage
  const renderer = { nativeScene: {} } as CliRenderer
  return paintArt(
    art,
    cell,
    Number(columns) + extra,
    ink,
    fill,
    row,
    image,
    renderer
  ) as unknown as ReturnType<typeof capture>
}

function bounds(frame: ReturnType<typeof capture>, channel: number) {
  const { data, width, height } = frame
  let left = width
  let top = height
  let right = -1
  let bottom = -1
  let area = 0
  const shades = new Set<number>()
  for (let i = 0; i < width * height; i++) {
    const coverage = data[4 * i + channel]
    if (coverage) {
      const x = i % width
      const y = Math.floor(i / width)
      left = Math.min(left, x)
      right = Math.max(right, x)
      top = Math.min(top, y)
      bottom = Math.max(bottom, y)
      area += coverage / 255
      shades.add(coverage)
    }
  }
  return { left, right, top, bottom, area, levels: shades.size }
}

const badges: Artwork[] = [
  { kind: 'pill', label: 'Online', mark: 'ok' },
  { kind: 'pill', label: 'Offline', mark: 'bad' },
  { kind: 'pill', label: 'Capture off', mark: 'bad' },
  { kind: 'pill', label: 'Queue —', mark: 'busy' },
  { kind: 'pill', label: 'Queue 10.2M', mark: 'busy' },
  ...[
    'Change',
    'Decision',
    'Discovery',
    'Feature',
    'Bugfix',
    'Refactor',
    'Security alert',
    'Security note',
    '146',
    '21',
    '6',
    '—',
    '0',
    '81.3k obs',
    '99.9M',
    '7.5B',
    '8.0T',
    '9.0Q',
  ].map((label): Artwork => ({ kind: 'pill', label })),
  ...['Dashboard', 'grid'].map((label): Artwork => ({ kind: 'key', label })),
]

test('all badge and keycap runs have inset ink, centered fills and opaque corners', () => {
  for (const cell of cells) {
    for (const art of badges) {
      const frame = render(art, cell)
      const shape = bounds(frame, 1)
      const ink = bounds(frame, 0)
      const height = Math.round(cell.height * (art.kind === 'key' ? 0.82 : 0.68))
      expect(shape.bottom - shape.top + 1).toBe(height)
      expect(Math.abs(shape.top + shape.bottom + 1 - cell.height)).toBeLessThanOrEqual(1)
      expect(ink.area, art.label).toBeGreaterThan(0)
      expect(ink.top, art.label).toBeGreaterThan(shape.top)
      expect(ink.bottom, art.label).toBeLessThan(shape.bottom)
      expect(ink.left).toBeGreaterThan(shape.left)
      expect(ink.right).toBeLessThan(shape.right)
      expect(Math.abs(ink.left + ink.right + 1 - frame.width)).toBeLessThanOrEqual(1)
      expect(frame.data.every((v, i) => i % 4 !== 3 || v === 255)).toBe(true)
    }
  }
})

test('curved letter and digit have distinct proportions and conserve ink when reduced', () => {
  const letter = { kind: 'pill', label: 'O' } as const
  const digit = { kind: 'pill', label: '0' } as const
  const large = render(letter)
  const ring = bounds(large, 0)
  const zero = bounds(render(digit), 0)
  expect(ring.right - ring.left).toBeGreaterThan(zero.right - zero.left + 2)
  expect(ring.levels).toBeGreaterThan(50)
  expect(ring.bottom - ring.top + 1).toBeGreaterThanOrEqual(16)
  const mid = Math.floor(large.width / 2) + 22 * large.width
  expect(large.data[mid * 4]).toBe(0)
  expect(large.data[(mid - 7) * 4]).toBe(255)
  const small = bounds(render(letter, cells[1]), 0)
  expect(small.area / ring.area).toBeCloseTo((22 / 30) ** 2, 2)
})

test('the icon and Online are separated by clear pixels', () => {
  const frame = render(badges[0])
  const occupied = new Set<number>()
  for (let i = 0; i < frame.data.length; i += 4) {
    if (frame.data[i] > 0) {
      occupied.add((i / 4) % frame.width)
    }
  }
  const xs = [...occupied].toSorted((a, b) => a - b)
  const gaps = xs.slice(1).map((x, i) => x - xs[i] - 1)
  expect(Math.max(...gaps)).toBeGreaterThanOrEqual(5)
})

test('Dashboard fits one rounded rectangle with the same four outlined panels in both sizes', () => {
  for (const label of ['grid', 'Dashboard']) {
    const frame = render({ kind: 'key', label })
    const shape = bounds(frame, 1)
    const ink = bounds(frame, 0)
    expect(frame.width).toBe((label === 'grid' ? 3 : 14) * wez.width)
    expect(shape.left).toBe(1)
    expect(shape.right).toBe(frame.width - 2)
    const at = (x: number, y: number, channel = 0) =>
      frame.data[(y * frame.width + x) * 4 + channel]
    // Nine-pixel corners, not a status pill or square. The grid's counters stay open.
    expect(at(1, 4, 1)).toBe(0)
    expect(at(10, 4, 1)).toBe(255)
    for (const [x, y] of [
      [5, 7],
      [5, 20],
      [19, 5],
      [19, 17],
    ]) {
      expect(at(ink.left + x, ink.top + y)).toBe(0)
    }
    for (const [x, y] of [
      [5, 12],
      [5, 17],
      [19, 8],
      [19, 13],
    ]) {
      expect(at(ink.left + x, ink.top + y)).toBeGreaterThan(100)
    }
    if (label === 'Dashboard') {
      expect(ink.area).toBeGreaterThan(1000)
      expect(at(ink.right - 1, ink.top + 6)).toBeGreaterThan(100)
      expect(at(ink.right - 7, ink.bottom - 7)).toBe(0)
    }
  }
})

test('one-column marks are distinct, antialiased and clear of both canvas edges', () => {
  for (const cell of cells) {
    const seen = new Set<string>()
    for (const mark of Object.keys(icons) as (keyof typeof icons)[]) {
      const frame = render({ kind: 'icon', label: '', mark }, cell)
      const ink = bounds(frame, 0)
      expect(frame.width).toBe(cell.width)
      expect(ink.left, mark).toBeGreaterThan(0)
      expect(ink.right, mark).toBeLessThan(frame.width - 1)
      // A symmetric diamond at 8px has only a 6x6 drawable area.
      expect(ink.levels, mark).toBeGreaterThanOrEqual(cell.width < 12 ? 3 : 5)
      expect(ink.area, mark).toBeGreaterThan(0.16 * (cell.width - 2) ** 2)
      seen.add(Buffer.from(frame.data).toString('base64'))
    }
    expect(seen.size).toBe(Object.keys(icons).length)
  }
})

test('wider aligned slots clear surplus cells without stretching Change or adding another cap', () => {
  const art = { kind: 'pill', label: 'Change' } as const
  expect(artColumns(art, wez)).toBe(7)
  const natural = render({ ...art, align: 'left' })
  for (const align of ['left', 'right'] as const) {
    const wide = render({ ...art, align }, wez, 5)
    const box = bounds(wide, 1)
    expect(box.right - box.left).toBe(bounds(natural, 1).right - bounds(natural, 1).left)
    expect(align === 'left' ? box.left : wide.width - 1 - box.right).toBe(1)
    const start = align === 'left' ? natural.width : 0
    for (let y = 0; y < wide.height; y++) {
      const offset = (y * wide.width + start) * 4
      const surplus = wide.data.subarray(offset, offset + 5 * wez.width * 4)
      expect(surplus.every((v, i) => v === (i % 4 === 3 ? 255 : 0))).toBe(true)
    }
  }
  expect(artColumns({ kind: 'pill', label: '未定义' }, wez)).toBeUndefined()
  expect(artColumns({ kind: 'pill', label: '0'.repeat(25) }, wez)).toBeUndefined()
})
