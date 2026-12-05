import type { Context, SlotClaim, Storage } from '@opencode/plugin/tui/context'
import { RGBA, TextAttributes } from '@opentui/core'
import { createComponent, createElement, insert, testRender } from '@opentui/solid'
import { createStore, produce } from 'solid-js/store'
import assert from 'node:assert/strict'
import { createSignal } from 'solid-js'
import { join } from 'node:path'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

const scenario = process.argv[2] ?? 'render'
const PROJECT = scenario === 'mapped-project' ? 'mapped-cli-fixture' : 'cli-fixture'
const held = Promise.withResolvers<void>()
const requested = Promise.withResolvers<void>()
let statsCount = 0
let observations = 12
let healthy = scenario !== 'offline'
const recentProjects: string[] = []
const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  async fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === '/api/stats') {
      statsCount++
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
      return Response.json({ queueDepth: 0, isProcessing: false })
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
    const at = Date.now() - 12 * 60_000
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
const CHECKOUT = 'D:/work/cli-fixture'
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
const collapsedLabel = scenario === 'capture-off' ? '(capture off)' : '(online,'
const { default: plugin } = await import('../package-tui')
const { WorkerClient } = await import('../worker-client')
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
  { width: 60, height: 18 }
)
async function waitForFrame(predicate: (frame: string) => boolean): Promise<void> {
  const timeout = setTimeout(() => changed.reject(new Error('No matching sidebar update')), 3000)
  try {
    for (;;) {
      const next = changed.promise
      // Each captured frame must follow its corresponding store update.
      // eslint-disable-next-line no-await-in-loop
      await ui.renderOnce()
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
    text: hostStub<Context['theme']['text']>({
      base: RGBA.fromHex('#eeeeee'),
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
      show() {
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
try {
  cleanup = await plugin.setup(context)
  assert.equal(typeof cleanup, 'function')
  assert.equal(handlers.size, 2)
  if (scenario === 'dispose') {
    await requested.promise
    assert.ok(cleanup)
    await cleanup()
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
      await ui.renderOnce()
      await ui.mockMouse.click(3, 1)
      held.resolve()
    } else {
      const initial = scenario === 'capture-off' ? collapsedLabel : '12 obs'
      await waitForFrame((frame) => frame.includes(healthy ? initial : '(offline)'))
      console.log(ui.captureCharFrame().trimEnd())
      await ui.mockMouse.click(3, 1)
    }
    await waitForFrame((frame) =>
      frame.includes(healthy ? 'Latest observation fixture' : 'worker offline')
    )
    console.log(ui.captureCharFrame().trimEnd())
    if (healthy) {
      // The project prefix is dropped, each item shows its age, and a click opens details.
      const shown = ui.captureCharFrame()
      assert.ok(shown.includes(`Memory ${PROJECT}`), shown)
      if (scenario === 'capture-off') {
        // The notice names the fix and sits above the counts.
        assert.ok(shown.includes('! capture off · claude-mem is not installed'), shown)
        assert.ok(shown.indexOf('capture off ·') < shown.indexOf('obs 12'), shown)
      }
      assert.ok(shown.includes('• Recent session fixture'), shown)
      // Ages are measured from the start of the current minute: 12 minutes reads as 11 or 12.
      assert.match(shown, /1[12]m ago · #2/)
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
      await waitForFrame((frame) => frame.includes('obs 24'))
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
  ui.renderer.destroy()
  await server.stop(true)
  rmSync(process.env.XDG_CACHE_HOME ?? '', { recursive: true, force: true })
}
