import {
  type BaseRenderable,
  BoxRenderable,
  ImageRenderable,
  NativeImage,
  RGBA,
  TextAttributes,
} from '@opentui/core'
import type { Context, SlotClaim, Storage } from '@opencode/plugin/tui/context'
import { createComponent, createElement, insert, testRender } from '@opentui/solid'
import { createStore, produce } from 'solid-js/store'
import assert from 'node:assert/strict'
import { createSignal } from 'solid-js'
import { join } from 'node:path'
import { rmSync } from 'node:fs'
import { setRendererCapabilities } from '@opentui/core/testing'
import { tmpdir } from 'node:os'

const scenario = process.argv[2] ?? 'render'
const placements = scenario === 'placements'
const geometry = scenario === 'geometry' || placements
const states = scenario === 'states'
const header = scenario === 'header'
const PROJECT = scenario === 'mapped-project' ? 'mapped-cli-fixture' : 'cli-fixture'
const held = Promise.withResolvers<void>()
const requested = Promise.withResolvers<void>()
let statsCount = 0
let observations = geometry || header ? 81349 : 12
let queueDepth = geometry ? 10 : 0
if (header) {
  queueDepth = 88800000
}
let counts = { observations: 131, summaries: 11, sessions: 8 }
let types = ['discovery', 'change', placements ? 'security_alert' : '未知类型'.repeat(10), 'extra']
let firstID = 82942
let healthy = scenario !== 'offline'
const recentProjects: string[] = []
const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  async fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === '/api/stats') {
      statsCount++
      if (states) {
        return Response.json({ database: { sessions: 0, summaries: -1 } })
      }
      if (statsCount === 1 && ['inflight-toggle', 'dispose'].includes(scenario)) {
        requested.resolve()
        await held.promise
      }
      return Response.json(
        { database: { observations, sessions: 3, summaries: 2 } },
        { status: healthy ? 200 : 503 }
      )
    }
    if (url.pathname === '/api/processing-status') {
      if (states) {
        return Response.json({ isProcessing: true })
      }
      return Response.json({ queueDepth, isProcessing: geometry })
    }
    if (url.pathname === '/api/observation/2') {
      return Response.json({
        id: 2,
        type: 'feature',
        title: 'Latest observation fixture',
        subtitle: 'Rendered via Markdown',
        narrative: 'Supports **bold** and `inline code`.',
        facts: '["First fact","Second fact"]',
      })
    }
    recentProjects.push(url.searchParams.get('project') ?? '')
    if (states) {
      return Response.json({ items: [] })
    }
    const at = Date.now() - 12 * 60_000
    if (geometry) {
      assert.equal(url.searchParams.get('limit'), '3')
      const title = '检查一个很长的中文标题和 English 混排\n不要让它折行到下一条'
      return Response.json({
        items: types.map((type, i) => ({
          id: firstID - i,
          request: `${i} ${title}`,
          title: `${i} ${title}`,
          type,
          created_at_epoch: at,
        })),
      })
    }
    return Response.json({
      items:
        url.pathname === '/api/summaries'
          ? [{ id: 1, request: `${PROJECT}: Recent session fixture`, created_at_epoch: at }]
          : [{ id: 2, type: 'feature', title: 'Latest observation fixture', created_at_epoch: at }],
    })
  },
})
process.env.CLAUDE_MEM_WORKER_HOST = '127.0.0.1'
process.env.CLAUDE_MEM_WORKER_PORT = String(server.port)
// No fixture database: project counts fall back to the Worker's global stats.
process.env.CLAUDE_MEM_DATA_DIR = join(tmpdir(), 'mem-cli-driver-no-db')
// The server part's status file lives in the cache directory; keep this machine's out.
process.env.XDG_CACHE_HOME = join(tmpdir(), `mem-cli-driver-cache-${process.pid}`)
const CAPTURE_OFF = 'capture off · claude-mem is not installed: npx claude-mem install'
const CHECKOUT = states ? `D:/work/${'超长项目名'.repeat(10)}-end` : 'D:/work/cli-fixture'
if (scenario === 'mapped-project') {
  process.env.CLAUDE_MEM_PROJECT_ENVIRONMENTS = JSON.stringify([
    { name: PROJECT, patterns: [CHECKOUT] },
  ])
}
if (scenario === 'capture-off') {
  // What the server part writes when nothing captures this checkout's sessions.
  const { captureStatusWriter } = await import('../capture-status')
  captureStatusWriter(CHECKOUT).write({ state: 'problem', message: CAPTURE_OFF })
}
const collapsedLabel = scenario === 'capture-off' ? 'Capture off' : 'Online'
const { default: plugin } = await import('../package-tui')
const { WorkerClient } = await import('../worker-client')
if (geometry) {
  WorkerClient.getProjectCounts = async () => counts
}
let detailRequests = 0
const getDetail = WorkerClient.getDetail.bind(WorkerClient)
WorkerClient.getDetail = (...args) => {
  detailRequests++
  return getDetail(...args)
}
const statsFinished = Promise.withResolvers<void>()
const getStats = WorkerClient.getStats.bind(WorkerClient)
WorkerClient.getStats = async () => {
  try {
    return await getStats()
  } finally {
    statsFinished.resolve()
  }
}
const handlers = new Map<string, () => void>()
const savedHandlers: (() => void)[] = []
const [claim, setClaim] = createSignal<SlotClaim<'sidebar.content'>>()
let mutations = 0
let slotDisposals = 0
let eventDisposals = 0
let toasts = 0
let dashboard: (() => void) | undefined = undefined
const launches: string[][] = []
const { spawn } = Bun
// Install before *any* hit test, including the ones that should never launch.
assert.ok(
  Reflect.set(Bun, 'spawn', (args: string[]) => {
    launches.push(args)
    throw new Error('missing opener')
  })
)
const warning = Promise.withResolvers<string>()
const [dialog, setDialog] = createSignal<Parameters<Context['ui']['dialog']['show']>[0]>()
let onDialogClosed: (() => void) | undefined = undefined
const alerted = Promise.withResolvers<void>()
let changed = Promise.withResolvers<void>()
const memory: Storage['memory'] = (_key, options) => {
  const [state, setState] = createStore(options.initial)
  return [
    state,
    (mutation) => {
      mutations++
      setState(produce(mutation))
      changed.resolve()
      changed = Promise.withResolvers<void>()
    },
  ]
}
const ui = await testRender(
  () => {
    const root = createElement('box')
    insert(root, () => {
      const modal = dialog()
      if (modal) {
        return createComponent(modal, {})
      }
      const current = claim()
      return current
        ? createComponent(() => current.render({ sessionID: 'fixture-session' }), {})
        : undefined
    })
    return root
  },
  { width: 60, height: geometry ? 23 : 18 }
)
async function waitForFrame(predicate: (frame: string) => boolean): Promise<void> {
  const timeout = setTimeout(
    () => changed.reject(new Error(`No matching sidebar update:\n${ui.captureCharFrame()}`)),
    3000
  )
  try {
    for (;;) {
      const next = changed.promise
      // Each captured frame must follow its corresponding store update.
      // eslint-disable-next-line no-await-in-loop
      await ui.flush()
      if (predicate(ui.captureCharFrame())) {
        const spans = ui.captureSpans().lines.flatMap((line) => line.spans)
        const title = spans.find((span) => span.text.includes('Memory'))
        assert.ok(title, 'sidebar title must be rendered')
        assert.equal(
          title.attributes & TextAttributes.BOLD,
          TextAttributes.BOLD,
          'sidebar title must stay bold across collapse states'
        )
        return
      }
      // eslint-disable-next-line no-await-in-loop
      await next
    }
  } finally {
    clearTimeout(timeout)
  }
}
// The harness supplies only used SDK facilities; accessing an omitted facility fails loudly.
function hostStub<T extends object>(properties: Partial<T>): T {
  return new Proxy(properties, {
    get(target, key, receiver) {
      assert.ok(key in target, `Unimplemented host facility: ${String(key)}`)
      return Reflect.get(target, key, receiver)
    },
  }) as T
}
const context = hostStub<Context>({
  renderer: ui.renderer,
  location: { directory: CHECKOUT },
  // Host-provided resolved tokens; importing the legacy theme runtime would load a second core.
  theme: hostStub<Context['theme']>({
    background: hostStub<Context['theme']['background']>({
      raised: hostStub<Context['theme']['background']['raised']>({
        base: RGBA.fromHex(states || header ? '#f4f4f4' : '#1e1e20'),
      }),
    }),
    text: hostStub<Context['theme']['text']>({
      base: RGBA.fromHex(states || header ? '#202020' : '#eeeeee'),
      muted: RGBA.fromHex('#888888'),
      action: hostStub<Context['theme']['text']['action']>({
        primary: hostStub<Context['theme']['text']['action']['primary']>({
          base: RGBA.fromHex('#66aaff'),
        }),
      }),
      feedback: hostStub<Context['theme']['text']['feedback']>({
        success: { base: RGBA.fromHex('#66cc88'), muted: RGBA.fromHex('#66cc88') },
        warning: { base: RGBA.fromHex('#ddbb66'), muted: RGBA.fromHex('#ddbb66') },
        error: { base: RGBA.fromHex('#ee6666'), muted: RGBA.fromHex('#ee6666') },
      }),
    }),
    border: { base: RGBA.fromHex('#444444') },
    markdown: {
      text: RGBA.fromHex('#eeeeee'),
      heading: RGBA.fromHex('#bb99ff'),
      link: RGBA.fromHex('#66aaff'),
      linkText: RGBA.fromHex('#88ccff'),
      code: RGBA.fromHex('#66cc88'),
      blockQuote: RGBA.fromHex('#888888'),
      emphasis: RGBA.fromHex('#ddbb66'),
      strong: RGBA.fromHex('#ee9955'),
      horizontalRule: RGBA.fromHex('#444444'),
      listItem: RGBA.fromHex('#66aaff'),
      listEnumeration: RGBA.fromHex('#66aaff'),
      image: RGBA.fromHex('#66aaff'),
      imageText: RGBA.fromHex('#88ccff'),
      codeBlock: RGBA.fromHex('#eeeeee'),
    },
    syntax: {
      comment: RGBA.fromHex('#888888'),
      keyword: RGBA.fromHex('#bb99ff'),
      function: RGBA.fromHex('#66aaff'),
      variable: RGBA.fromHex('#eeeeee'),
      string: RGBA.fromHex('#66cc88'),
      number: RGBA.fromHex('#ddbb66'),
      type: RGBA.fromHex('#88ccff'),
      operator: RGBA.fromHex('#eeeeee'),
      punctuation: RGBA.fromHex('#aaaaaa'),
    },
  }),
  storage: hostStub<Context['storage']>({ memory }),
  keymap: hostStub<Context['keymap']>({
    mode: { current: () => 'base', push: () => () => {} },
    layer(factory) {
      const layer = factory()
      assert.equal(claim(), undefined, 'registered before slot mount')
      assert.equal(dashboard, undefined)
      assert.equal(layer.mode, 'global')
      assert.equal(layer.commands?.length, 1)
      const command = layer.commands?.[0]
      assert.ok(command?.run)
      assert.equal(command.group, 'Memory')
      assert.equal(command.title, 'Show dashboard')
      assert.equal(command.palette, true)
      assert.equal(command.bind, undefined)
      const { run } = command
      dashboard = () => Reflect.apply(run, undefined, [])
    },
  }),
  data: hostStub<Context['data']>({
    on(type, handler) {
      // Events carry no fields consumed by this sidebar; the callback only invalidates stats.
      const notify = () => Reflect.apply(handler, undefined, [])
      handlers.set(type, notify)
      savedHandlers.push(notify)
      return () => {
        eventDisposals++
        handlers.delete(type)
      }
    },
  }),
  ui: hostStub<Context['ui']>({
    slot(next: SlotClaim) {
      assert.ok(next.append === 'sidebar.content')
      setClaim(() => next)
      return () => {
        slotDisposals++
        setClaim(undefined)
      }
    },
    toast: {
      show(options) {
        if (options.variant === 'warning') {
          warning.resolve(String(options.message))
        }
        toasts++
      },
    },
    dialog: hostStub<Context['ui']['dialog']>({
      show(render, onClose) {
        onDialogClosed = onClose
        setDialog(() => render)
        alerted.resolve()
      },
      set(options) {
        assert.deepEqual(options, { size: 'xlarge', centered: true })
      },
      clear() {
        setDialog(undefined)
        onDialogClosed?.()
      },
    }),
  }),
})
let cleanup: Awaited<ReturnType<typeof plugin.setup>> = undefined

function images(parent: BaseRenderable): ImageRenderable[] {
  return parent
    .getChildren()
    .flatMap((child) => (child instanceof ImageRenderable ? [child] : images(child)))
}

function pixelHeader(width: number, columns: number) {
  const parts = images(ui.renderer.root).filter((item) => item.y === 1)
  assert.equal(parts.length, 3)
  const [status, gap, action] = parts
  assert.equal(status.x + status.width, gap.x)
  assert.equal(gap.x + gap.width, action.x)
  assert.ok(gap.image && gap.width > 0)
  const { data } = gap.image.raw()
  assert.ok(
    data.every((v, i) => v === data[i % 4]),
    'clear all retired header pixels'
  )
  assert.equal(data[3], 255)
  assert.equal(action.width, columns)
  assert.equal(action.x + action.width, width)
  assert.equal(action.height, 1)
  if (ui.captureCharFrame().includes('▼ Memory')) {
    assert.equal(status.x, 9, 'status immediately follows Memory')
  }
  return action
}

async function exerciseAction(width: number, columns: number, name: string) {
  const { mockMouse: mouse, renderer } = ui
  const initial = launches.length
  const left = width - columns
  const right = width - 1
  const [, before] = ui.captureCharFrame().split('\n')
  const sample = async (state: string) => {
    await ui.flush()
    assert.equal(ui.captureCharFrame().split('\n')[1], before)
    if (before.includes('▦')) {
      const [, { spans }] = ui.captureSpans().lines
      const span = spans.find((s) => s.text.includes('▦'))
      assert.ok(span && span.attributes & TextAttributes.BOLD)
      assert.equal(Bun.stringWidth(span.text), columns)
      return span.bg.toInts()
    }
    const { image } = pixelHeader(width, columns)
    assert.ok(image)
    const { data, width: w } = image.raw()
    const evidence = process.env.MEM_TUI_EVIDENCE_DIR
    if (evidence) {
      await Bun.write(join(evidence, `${name}-${state}-${w}x44.rgba`), data)
    }
    return [...data.subarray((22 * w + 5) * 4, (22 * w + 5) * 4 + 4)]
  }
  await mouse.moveTo(left - 1, 1)
  const idle = await sample('idle')
  await mouse.click(left - 1, 1)
  await mouse.click(right, 1, 2)
  await mouse.drag(left, 1, right, 1)
  await mouse.drag(right, 1, 3, 1)
  await mouse.drag(3, 1, left, 1)
  await mouse.moveTo(left - 1, 1)
  assert.deepEqual(await sample('cancel'), idle)
  assert.equal(launches.length, initial)
  await mouse.moveTo(left, 1)
  const hover = await sample('hover')
  assert.notDeepEqual(hover, idle)
  await mouse.pressDown(left, 1)
  const pressed = await sample('pressed')
  assert.notDeepEqual(pressed, hover)
  assert.notDeepEqual(pressed, idle)
  assert.equal(launches.length, initial)
  await mouse.release(left, 1)
  assert.deepEqual(await sample('release'), hover)
  await mouse.click(Math.floor((left + right) / 2), 1)
  await mouse.click(right, 1)
  await mouse.moveTo(right, 0)
  assert.deepEqual(await sample('leave'), idle)
  assert.equal(launches.length, initial + 3, 'both edges and center launch once each')
  assert.ok(launches.every((args) => args.at(-1) === 'http://localhost:37777/'))
  assert.equal(renderer.currentFocusedRenderable, null)
  assert.equal(detailRequests, 0)
  process.stdout.write(
    `${name}: ${JSON.stringify({ before, left, right, idle, hover, pressed })}\n`
  )
}

async function checkHeader() {
  delete process.env.TMUX
  ui.resize(34, 18)
  await waitForFrame((s) => s.includes('Queue 88.8M'))
  assert.match(ui.captureCharFrame(), /▶ Memory all 81.3k Queue 88.8M  ▦ /)
  await exerciseAction(34, 3, 'folded')
  assert.equal(recentProjects.length, 0)
  await ui.mockMouse.click(21, 1) // Status is part of the toggle, not the launch target.
  await waitForFrame((s) => s.includes('Latest observation fixture'))
  assert.equal(launches.length, 3)
  assert.match(ui.captureCharFrame(), /▼ Memory +↻ Queue 88.8M +▦ *\n/)
  await exerciseAction(34, 3, 'compact')
  ui.resize(38, 18)
  await ui.flush()
  assert.match(ui.captureCharFrame(), /▼ Memory ↻ Queue 88.8M +▦ Dashboard ↗/)
  await exerciseAction(38, 15, 'labelled')
  const { renderer } = ui
  Object.defineProperty(renderer, 'resolution', {
    get: () => ({ width: renderer.terminalWidth * 17, height: renderer.terminalHeight * 44 }),
  })
  setRendererCapabilities(renderer, { kitty_graphics: true })
  await ui.renderOnce()
  await ui.flush()
  await exerciseAction(38, 14, 'light')
  ui.resize(34, 18)
  await ui.flush()
  await exerciseAction(34, 3, 'light-grid')
  await ui.mockMouse.click(4, 1)
  await waitForFrame((s) => s.includes('▶ Memory all 81.3k'))
  pixelHeader(34, 3)
  assert.equal(launches.length, 15)
  const { captureStatusWriter } = await import('../capture-status')
  captureStatusWriter(CHECKOUT).write({ state: 'problem', message: CAPTURE_OFF })
  await ui.mockMouse.click(4, 1)
  await waitForFrame((s) => s.includes('! capture off'))
  for (const width of [34, 37, 38, 44]) {
    ui.resize(width, 18)
    // eslint-disable-next-line no-await-in-loop
    await ui.flush()
    pixelHeader(width, width === 34 ? 3 : 14)
  }
  setRendererCapabilities(renderer, { kitty_graphics: true, multiplexer: 'tmux' })
  await ui.renderOnce()
  await ui.flush()
  assert.match(ui.captureCharFrame(), /▼ Memory +! Capture off +▦ Dashboard ↗/)
  ui.resize(34, 18)
  await ui.flush()
  assert.match(ui.captureCharFrame(), /▼ Memory +! Capture off +▦ *\n/)
  await ui.mockMouse.click(3, 1)
  await waitForFrame((s) => s.includes('▶ Memory all 81.3k Capture off  ▦'))
  assert.equal(launches.length, 15)
}

async function checkWidth(width: number) {
  ui.resize(width, 23)
  await ui.flush()
  const frame = ui.captureCharFrame()
  const rows = frame.split('\n').map((line) => line.trimEnd())
  assert.equal(rows.filter((line) => /1[12]m$/.test(line)).length, 6, frame)
  assert.equal(rows.filter((line) => /#8294\d$/.test(line)).length, 3, frame)
  for (const line of rows.filter((s) => /1[12]m$|#8294\d$/.test(s))) {
    assert.equal(Bun.stringWidth(line), width, line)
  }
  assert.match(rows[5], /▢ 0 检查.*\.\.\..*1[12]m/)
  assert.match(rows[14], /未知类型.*#82940/)
  assert.match(rows[3], /Obs +131 +Sum\w* +11 +Ses\w* +8/)
  assert.equal(rows[15], '─'.repeat(width))
  assert.equal(rows[16].at(-1), '›')
  assert.equal(rows[17], '')
  assert.match(rows[1], /^▼ Memory +↻ Queue 10 +▦( Dashboard ↗)?$/)
  assert.equal(Bun.stringWidth(rows[1]), width - 1)
  assert.equal(rows[1].includes('Dashboard'), width >= 35)
  process.stdout.write(`\n${width} cols\n${rows.join('\n').trim()}\n`)
}

// Absolute pixel bounds from the native image, not from the layout's estimate.
function pillBounds(item: ImageRenderable) {
  assert.ok(item.image)
  const { data, width, height } = item.image.raw()
  assert.equal(width, item.width * 17)
  assert.equal(height, 44)
  const x = item.x * 17
  const painted = (i: number) =>
    data[i] !== data[0] || data[i + 1] !== data[1] || data[i + 2] !== data[2]
  let left = width
  let right = -1
  for (let i = 0; i < data.length; i += 4) {
    assert.equal(data[i + 3], 255, 'replacement must also be opaque outside the pill')
    if (painted(i)) {
      left = Math.min(left, (i / 4) % width)
      right = Math.max(right, (i / 4) % width)
    }
  }
  assert.ok(left < right)
  // The sample's extra cap was separated from the pill by a strip of bare row.
  const mid = Math.floor(height / 2) * width
  for (let col = left; col <= right; col++) {
    assert.ok(painted((mid + col) * 4), 'a pill must not have a detached cap')
  }
  return { row: item.y, x, end: x + width, left: x + left, right: x + right }
}

async function checkPlacements() {
  delete process.env.TMUX
  const { renderer } = ui
  ui.resize(38, 23)
  await waitForFrame((s) => s.includes('Queue 10'))
  await ui.mockMouse.click(3, 1)
  await waitForFrame((s) => s.includes('#82942'))
  Object.defineProperty(renderer, 'resolution', {
    get: () => ({ width: renderer.terminalWidth * 17, height: renderer.terminalHeight * 44 }),
  })
  setRendererCapabilities(renderer, { kitty_graphics: true })
  await ui.renderOnce()
  await ui.flush()

  const tags = [10, 12, 14]
  const snapshot = () => {
    const all = images(renderer.root)
    const status = all.find((item) => item.y === 1)
    return all
      .filter((item) => item === status || ([3, 16, ...tags].includes(item.y) && item.width > 1))
      .map(pillBounds)
  }
  // Move the same Change one cell left. On a terminal retaining the previous
  // bitmap, the old last cell must be overwritten, not left to the text layer.
  const [host] = renderer.root.getChildren()
  assert.ok(host instanceof BoxRenderable)
  host.paddingLeft = 1
  await ui.flush()
  // At 37 columns the last count has the least space. Crossing the compact
  // number boundary must not shift any of the three image rectangles.
  const countSlots = () =>
    snapshot()
      .filter((part) => part.row === 3)
      .map(({ x, end }) => [x, end])
  const small = countSlots()
  counts = { observations: 81349, summaries: 10600000, sessions: 88800000 }
  firstID = 82941
  handlers.get('session.created')?.()
  await waitForFrame((s) => !s.includes('#82942') && s.includes('#82941'))
  assert.deepEqual(countSlots(), small)
  const shifted = snapshot()
  host.paddingLeft = 0
  await ui.flush()
  const wide = snapshot()
  assert.equal(wide.length, 8)
  for (const [index, old] of shifted.entries()) {
    if (tags.includes(old.row)) {
      const next = wide[index]
      assert.equal(old.x - next.x, 17)
      assert.equal(old.right - next.right, 17)
      assert.ok(next.end > old.right, `stale last cell: ${JSON.stringify({ old, next })}`)
    }
  }

  types = ['change', 'discovery', 'security_alert']
  firstID = 82943
  counts = { observations: 9, summaries: 9, sessions: 1 }
  queueDepth = 9
  observations = 19
  handlers.get('session.created')?.()
  await waitForFrame((s) => s.includes('#82943'))
  const narrow = snapshot()
  assert.equal(narrow.length, wide.length)
  // Queue 10 → 9, project and global counts, Discovery ↔ Change in the same slots.
  for (const [index, old] of wide.entries()) {
    const next = narrow[index]
    assert.equal(next.row, old.row)
    assert.ok(next.x <= old.left && next.end > old.right, JSON.stringify({ old, next }))
    if (tags.includes(old.row)) {
      assert.equal(next.left, old.left, 'surplus columns must not shift the label')
      assert.ok(next.end - next.right > 17, 'one full clean cell beyond the right cap')
    }
  }
  assert.equal(wide[0].left, narrow[0].left, 'Queue stays adjacent to Memory')
  assert.ok(wide[0].right > narrow[0].right)
  assert.ok(wide[1].right > narrow[1].right)
  assert.ok(wide[4].right > narrow[4].right && wide[5].right < narrow[5].right)
  process.stdout.write(`${JSON.stringify({ shifted, wide, narrow })}\n`)

  await ui.mockMouse.moveTo(11, 10)
  await ui.flush()
  assert.deepEqual(snapshot(), narrow, 'hover repaints in place')
  const focus = renderer.currentFocusedRenderable
  for (const width of [34, 37, 44, 38]) {
    ui.resize(width, 23)
    // eslint-disable-next-line no-await-in-loop
    await ui.flush()
    assert.equal(renderer.currentFocusedRenderable, focus)
    const rows = ui.captureCharFrame().split('\n')
    // captureCharFrame represents the images themselves as block characters.
    assert.match(rows[3], /Obs.*Sum.*Ses/)
    assert.equal(rows[17].trim(), '')
    for (const row of tags) {
      assert.match(rows[row], /#8294\d$/)
      assert.equal(Bun.stringWidth(rows[row]), width)
    }
    assert.equal(snapshot().length, 8)
    pixelHeader(width, 14)
    assert.ok(images(renderer.root).every((item) => item.x >= 0 && item.x + item.width <= width))
  }
  const expanded = images(renderer.root)
  await exerciseAction(38, 14, 'dark')
  await ui.mockMouse.click(3, 1)
  await waitForFrame((s) => s.includes('▶ Memory') && !s.includes('All projects'))
  assert.equal(renderer.currentFocusedRenderable, null)
  await exerciseAction(38, 3, 'dark-grid')
  assert.ok(
    images(renderer.root).every((item) => item.y === 1),
    'only the header survives folding'
  )
  assert.ok(
    expanded.every((item) => !item.image),
    'release the retired native images'
  )
}

async function checkGeometry() {
  delete process.env.TMUX
  await waitForFrame((frame) => frame.includes('131 obs') && frame.includes('Queue 10'))
  assert.equal(recentProjects.length, 0, 'collapsed poll must not read items')
  await ui.mockMouse.drag(2, 1, 12, 1)
  await ui.flush()
  assert.ok(ui.captureCharFrame().includes('▶ Memory'))
  await ui.mockMouse.moveTo(3, 1)
  await ui.flush()
  await ui.mockMouse.click(3, 1)
  await waitForFrame((frame) => frame.includes('#82942'))
  await checkWidth(34)
  await checkWidth(37)
  await checkWidth(44)
  await checkWidth(38)
  const spans = () => ui.captureSpans().lines
  const bg = (row: number) => spans()[row].spans[0].bg.toInts()
  const before = bg(9)
  await ui.mockMouse.moveTo(36, 10)
  await ui.flush()
  assert.notDeepEqual(bg(9), before)
  assert.deepEqual(bg(9), bg(10), 'hover includes both halves of an observation')
  assert.deepEqual(bg(9), spans()[9].spans.at(-1)?.bg.toInts(), 'hover reaches age column')
  await ui.mockMouse.moveTo(10, 17)
  await ui.flush()
  assert.deepEqual(bg(9), before)
  await ui.mockMouse.drag(35, 1, 5, 1)
  assert.equal(launches.length, 0)
  await ui.mockMouse.moveTo(35, 1)
  await ui.mockMouse.click(35, 1)
  await ui.flush()
  assert.equal(launches.length, 1)
  assert.equal(launches[0].at(-1), 'http://localhost:37777/')
  assert.equal(await warning.promise, 'http://localhost:37777/')
  assert.ok(dashboard)
  dashboard()
  assert.equal(launches.length, 2)
  assert.deepEqual(launches[1], launches[0])
  assert.equal(ui.renderer.currentFocusedRenderable, null)
  const { renderer } = ui
  setRendererCapabilities(renderer, { sixel: true })
  await ui.renderOnce()
  await ui.flush()
  assert.equal(images(renderer.root).length, 0, 'unresolved Sixel is text')
  Object.defineProperty(renderer, 'resolution', { value: { width: 38 * 17, height: 23 * 44 } })
  await ui.renderOnce()
  await ui.flush()
  const sixel = images(renderer.root)
  assert.ok(sixel.length >= 16, `expected native Sixel, saw ${sixel.length} images`)
  assert.ok(sixel.every((item) => item.effectiveProtocol === 'sixel'))
  setRendererCapabilities(renderer, { kitty_graphics: true })
  await ui.renderOnce()
  await ui.flush()
  const kitty = images(renderer.root)
  assert.equal(kitty.length, sixel.length)
  assert.ok(kitty.every((item) => item.effectiveProtocol === 'kitty'))
  const corner = (row: number) => {
    const icon = kitty.find((item) => item.y === row)
    assert.ok(icon?.image)
    return [...icon.image.raw().data.subarray(0, 4)]
  }
  const ageBackground = spans()[5].spans.at(-1)?.bg.toInts()
  assert.deepEqual(corner(5), ageBackground, 'icon must not cut a hole in the row')
  const normal = corner(10)
  await ui.mockMouse.moveTo(32, 10)
  await ui.flush()
  assert.notDeepEqual(corner(10), normal)
  assert.deepEqual(corner(10), bg(10), 'pill corners follow the hovered row')
  await ui.mockMouse.moveTo(10, 17)
  await ui.flush()
  assert.deepEqual(corner(10), normal)
  const canvas = new Uint8Array(38 * 17 * 44 * 18 * 4)
  for (const item of kitty) {
    assert.ok(item.image)
    const { data, width, height } = item.image.raw()
    assert.equal(height, 44)
    assert.equal(width, item.width * 17)
    assert.ok(item.x + item.width <= 38 && item.height === 1)
    const ys = []
    for (let y = 0; y < height; y++) {
      const scan = data.subarray(y * width * 4, (y + 1) * width * 4)
      if (scan.some((v, i) => v !== data[i % 4])) {
        ys.push(y)
      }
      canvas.set(scan, ((item.y * 44 + y) * 38 + item.x) * 17 * 4)
    }
    if ([1, 3, 10, 12].includes(item.y) && ys.length) {
      assert.equal(ys.length, item.y === 1 && item.x + item.width === 38 ? 36 : 30)
      assert.equal(ys[0] + ys[ys.length - 1], 43, 'centered on the row')
      const edge = ys[0] * width * 4
      assert.deepEqual(data.slice(edge, edge + 4), data.slice(0, 4), 'rounded corner')
    }
  }
  const evidence = process.env.MEM_TUI_EVIDENCE_DIR
  if (evidence) {
    await Bun.write(join(evidence, 'art-646x792.rgba'), canvas)
  }
  assert.ok(ui.captureCharFrame().includes('未知类型'), 'unknown types keep native text')
  setRendererCapabilities(renderer, { kitty_graphics: true, multiplexer: 'tmux' })
  await ui.renderOnce()
  await ui.flush()
  assert.equal(images(renderer.root).length, 0)
  assert.ok(
    kitty.every((node) => !node.image),
    'retired images must be released'
  )
  assert.match(ui.captureCharFrame(), /Queue 10[\s\S]*Discovery +#82942/)
  const { fromPixels } = NativeImage
  try {
    NativeImage.fromPixels = () => {
      throw new Error('simulated native allocation failure')
    }
    setRendererCapabilities(renderer, { kitty_graphics: true })
    await ui.renderOnce()
    await ui.flush()
    assert.equal(images(renderer.root).length, 0)
    assert.match(ui.captureCharFrame(), /Queue 10 +▦ Dashboard ↗[\s\S]*Discovery +#82942/)
  } finally {
    NativeImage.fromPixels = fromPixels
  }
  WorkerClient.getProjectCounts = async () => ({
    observations: 81349,
    summaries: 10600000,
    sessions: 71234,
  })
  ui.resize(34, 23)
  handlers.get('session.created')?.()
  await waitForFrame((s) => /Obs +81.3k +Sums +10.6M +Ses +71.2k/.test(s))
  assert.match(ui.captureCharFrame(), /Queue 10 +▦ *\n/)
  await exerciseAction(34, 3, 'allocation-fallback')
  healthy = false
  handlers.get('session.created')?.()
  await waitForFrame((s) => s.includes('Worker offline'))
  await exerciseAction(34, 15, 'offline')
  assert.equal(renderer.currentFocusedRenderable, null)
  assert.doesNotMatch(ui.captureCharFrame(), /Esc exit|All projects|Queue 10/)
}

async function checkLegacy() {
  const { text } = context.theme
  await plugin.tui({
    state: { path: { directory: CHECKOUT } },
    renderer: ui.renderer,
    theme: {
      current: {
        text: text.base,
        textMuted: text.muted,
        info: text.action.primary.base,
        error: text.feedback.error.base,
        warning: text.feedback.warning.base,
        success: text.feedback.success.base,
        borderSubtle: context.theme.border.base,
      },
    },
    slots: {
      register({ slots }: { slots: { sidebar_content: () => BaseRenderable } }) {
        setClaim({ append: 'sidebar.content', render: () => slots.sidebar_content })
      },
    },
    lifecycle: {
      onDispose(fn: () => void) {
        cleanup = fn
      },
    },
  })
  ui.resize(34, 18)
  await ui.flush()
  assert.match(ui.captureCharFrame(), /▶ Memory all 12 obs/)
  await ui.mockMouse.click(3, 1)
  const frame = await ui.waitForFrame((s) => s.includes('Latest observation fixture'))
  assert.match(frame, /RECENT SESSIONS[\s\S]*Recent session fixture[\s\S]*Feature +#2/)
  assert.doesNotMatch(frame, /Dashboard|▦|Enter details|›/)
  await ui.mockMouse.click(3, 1)
  await ui.flush()
  assert.match(ui.captureCharFrame(), /▶ Memory all 12 obs/)
}

const frameListeners = ui.renderer.listenerCount('frame')
const capabilityListeners = ui.renderer.listenerCount('capabilities')
try {
  if (scenario !== 'legacy') {
    cleanup = await plugin.setup(context)
    assert.equal(typeof cleanup, 'function')
    assert.equal(handlers.size, 2)
  }
  if (scenario === 'legacy') {
    await checkLegacy()
  } else if (header) {
    await checkHeader()
  } else if (states) {
    ui.resize(34, 18)
    await waitForFrame((s) => s.includes('all — obs') && s.includes('Queue —'))
    assert.equal(recentProjects.length, 0)
    await ui.mockMouse.click(3, 1)
    await waitForFrame((s) => s.includes('No recent rows') && recentProjects.length === 2)
    const frame = ui.captureCharFrame()
    assert.match(frame, /@ 超长项目名.*\.\.\..*-end/)
    assert.match(frame, /ALL PROJECTS ─/)
    assert.match(frame, /Obs +— +Sum\w* +— +Ses\w* +0/)
    assert.match(frame, /All projects +— obs +›/)
    assert.doesNotMatch(frame, /RECENT SESSIONS|LATEST|Queue 0/)
    const badge = ui.captureSpans().lines[1].spans.find((span) => span.text.includes('Queue'))
    assert.ok(badge && badge.fg.r < badge.bg.r && badge.bg.r < 0.96, 'light theme tinted status')
    const row = frame.split('\n').findIndex((s) => s.includes('All projects'))
    await ui.mockMouse.click(32, row)
    await alerted.promise
    assert.equal(detailRequests, 0, 'global snapshot is already available')
  } else if (placements) {
    await checkPlacements()
  } else if (geometry) {
    await checkGeometry()
  } else if (scenario === 'dispose') {
    await requested.promise
    assert.ok(cleanup)
    await cleanup()
    assert.equal(ui.renderer.listenerCount('frame'), frameListeners)
    assert.equal(ui.renderer.listenerCount('capabilities'), capabilityListeners)
    const before = mutations
    held.resolve()
    await statsFinished.promise
    // Let the settled stats promise's downstream continuations finish, without a timed sleep.
    await new Promise<void>((resolve) => setImmediate(resolve))
    savedHandlers.forEach((handler) => handler())
    assert.equal(mutations, before, 'disposed generation must not mutate the shared memory store')
    assert.equal(toasts, 0)
    assert.equal(slotDisposals, 1)
    assert.equal(eventDisposals, 2)
    assert.equal(statsCount, 1)
    await cleanup()
    assert.equal(slotDisposals, 1, 'cleanup is idempotent')
  } else {
    if (scenario === 'inflight-toggle') {
      await requested.promise
      await ui.flush()
      await ui.mockMouse.click(3, 1)
      held.resolve()
    } else {
      const initial = scenario === 'capture-off' ? collapsedLabel : '12 obs'
      await waitForFrame((frame) => frame.includes(healthy ? initial : 'Offline'))
      console.log(ui.captureCharFrame().trimEnd())
      await ui.mockMouse.click(3, 1)
    }
    await waitForFrame((frame) =>
      frame.includes(healthy ? 'Latest observation fixture' : 'Worker offline')
    )
    console.log(ui.captureCharFrame().trimEnd())
    if (healthy) {
      // The project prefix is dropped, each item shows its age, and a click opens details.
      const shown = ui.captureCharFrame()
      assert.ok(shown.includes(`@ ${PROJECT}`), shown)
      assert.ok(shown.includes('ALL PROJECTS'), shown)
      if (scenario === 'capture-off') {
        // The notice names the fix and sits above the counts.
        assert.ok(shown.includes('! capture off · claude-mem is not installed'), shown)
        assert.ok(shown.indexOf('capture off ·') < shown.indexOf('Obs  12'), shown)
      }
      assert.ok(shown.includes('▢ Recent session fixture'), shown)
      // Ages are measured from the start of the current minute: 12 minutes reads as 11 or 12.
      assert.match(shown, /Latest observation fixture +1[12]m\s+Feature +#2/)
      const row = shown.split('\n').findIndex((line) => line.includes('Latest observation fixture'))
      await ui.mockMouse.click(6, row, 2)
      assert.equal(detailRequests, 0, 'right-click is not selection')
      await ui.mockMouse.pressDown(6, row)
      assert.equal(detailRequests, 0, 'a held press must not open the detail under the pointer')
      await ui.mockMouse.release(6, row)
      await alerted.promise
      // Markdown blocks highlight asynchronously via tree-sitter; wait for the rendered body.
      let dialogFrame = ''
      const dialogDeadline = Date.now() + 3000
      while (Date.now() < dialogDeadline) {
        // eslint-disable-next-line no-await-in-loop
        await ui.renderOnce()
        dialogFrame = ui.captureCharFrame()
        if (dialogFrame.includes('Supports bold and inline code.')) {
          break
        }
        // eslint-disable-next-line no-await-in-loop
        await Bun.sleep(25)
      }
      assert.ok(dialogFrame.includes('#2 Latest observation fixture'), dialogFrame)
      assert.ok(dialogFrame.includes('Supports bold and inline code.'), dialogFrame)
      assert.ok(dialogFrame.includes('- First fact'), dialogFrame)
      context.ui.dialog.clear()
      assert.ok(recentProjects.length >= 2)
      assert.ok(recentProjects.every((project) => project === PROJECT))
      observations = 24
      handlers.get('session.execution.succeeded')?.()
      await waitForFrame((frame) => frame.includes('Obs  24'))
    } else {
      assert.equal(toasts, 1)
      healthy = true
      handlers.get('session.created')?.()
      await waitForFrame((frame) => frame.includes('Latest observation fixture'))
      assert.equal(toasts, 1)
    }
    await ui.mockMouse.click(3, 1)
    await waitForFrame(
      (frame) => frame.includes(collapsedLabel) && !frame.includes('Latest observation fixture')
    )
    ui.resize(40, 18)
    await ui.renderOnce()
    assert.ok(ui.captureCharFrame().includes('Memory'))
  }
  console.log(`PASS ${scenario}`)
} finally {
  held.resolve()
  await cleanup?.()
  Bun.spawn = spawn
  ui.renderer.destroy()
  await server.stop(true)
  rmSync(process.env.XDG_CACHE_HOME ?? '', { recursive: true, force: true })
}
