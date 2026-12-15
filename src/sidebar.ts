import type * as Core from '@opentui/core'
import type * as Signals from 'solid-js'
import type * as Solid from '@opentui/solid'
import type { BoxRenderable, ImageRenderable, RGBA, Renderable } from '@opentui/core'
import { type Cell, artColumns, paintArt, pixelCell } from './sidebar-art'
import type { MemSidebarView, Selection } from './sidebar-model'
import { type Theme, type ViewNode, buildMemNodes } from './sidebar-layout'
import type { Context } from '@opencode/plugin/tui/context'

function palette(ctx: Context, color?: typeof RGBA) {
  const { text, background, border, syntax } = ctx.theme
  const paper = background.raised.base
  function mix(a: RGBA, b: RGBA, t: number) {
    return (
      color?.fromValues(a.r + t * (b.r - a.r), a.g + t * (b.g - a.g), a.b + t * (b.b - a.b)) ?? b
    )
  }
  // The default host's primary action is pure white. Reserve that neutral ink for
  // titles, even on themes with no chromatic accent. Contrast is checked below.
  const accent = (ink: RGBA, tint: string) => (color ? mix(ink, color.fromHex(tint), 0.7) : ink)
  const lavender = accent(syntax?.keyword ?? text.action.primary.base, '#bd9cff')
  const hover = color ? mix(paper, text.base, 0.08) : background.raised.high
  const selected = color ? mix(paper, lavender, 0.19) : background.raised.max
  const fill = (ink: RGBA) => mix(paper, ink, 0.17)
  // Muted tokens chosen for the base surface may wash out on a raised or tinted row.
  const luminance = (c: RGBA) => {
    const linear = (n: number) => (n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4)
    return 0.05 + 0.2126 * linear(c.r) + 0.7152 * linear(c.g) + 0.0722 * linear(c.b)
  }
  const readable = (ink: RGBA) => {
    if (!color) {
      return ink
    }
    for (let i = 0; i < 10; i++) {
      const candidate = mix(ink, text.base, i / 10)
      const a = luminance(candidate)
      const passes = [paper, hover, selected, fill(candidate)].every((surface) => {
        const b = luminance(surface)
        return Math.max(a, b) >= 4.5 * Math.min(a, b)
      })
      if (passes) {
        return candidate
      }
    }
    return text.base
  }
  const theme: Theme = {
    text: text.base,
    textMuted: readable(text.muted),
    info: readable(accent(text.action.primary.base, '#70baff')),
    database: readable(accent(text.feedback.success.base, '#6dd1cb')),
    lavender: readable(lavender),
    success: readable(text.feedback.success.base),
    warning: readable(text.feedback.warning.base),
    error: readable(text.feedback.error.base),
    borderSubtle: border.base,
    fill: color ? (ink) => fill(ink as RGBA) : undefined,
  }
  return { theme, paper, hover, selected }
}

function key(item: Selection) {
  return item.kind === 'stats' ? item.kind : `${item.kind}:${item.id}`
}

/** The slot root survives view refreshes. Never bind keys to the application or persisted state. */
export function renderSidebar(
  ctx: Context,
  solid: typeof Solid,
  signals: typeof Signals,
  core: typeof Core | null,
  state: { collapsed: boolean; view: MemSidebarView },
  toggle: () => void,
  open: (item: Selection, current: () => boolean) => void
) {
  const root = solid.createElement('box') as BoxRenderable
  root.flexDirection = 'column'
  root.flexShrink = 0
  root.focusable = true
  // OpenTUI otherwise auto-focuses a focusable ancestor on *press*, even on a drag.
  root.onMouseDown = (event) => event.preventDefault()
  const { renderer } = ctx
  const [focused, setFocused] = signals.createSignal(false)
  const [cursor, setCursor] = signals.createSignal('')
  let choices: Selection[] = []
  const index = () =>
    Math.max(
      0,
      choices.findIndex((item) => key(item) === cursor())
    )
  let previous: Renderable | null = null
  let disposed = false
  let generation = 0
  root.on('focused', () => setFocused(true))
  root.on('blurred', () => {
    generation++
    setFocused(false)
  })
  const exit = () => {
    if (root.focused) {
      root.blur()
      if (
        previous &&
        !previous.isDestroyed &&
        previous.visible &&
        !renderer.currentFocusedRenderable
      ) {
        previous.focus()
      }
    }
    previous = null
  }
  const focus = () => {
    if (
      disposed ||
      root.isDestroyed ||
      root.focused ||
      !state.view.healthy ||
      ctx.keymap.mode.current() !== 'base'
    ) {
      return
    }
    if (state.collapsed) {
      toggle()
    }
    previous = renderer.currentFocusedRenderable
    setCursor('')
    root.focus()
  }
  const select = (item: Selection) => {
    if (!item || ctx.keymap.mode.current() !== 'base') {
      return
    }
    const owner = renderer.currentFocusedRenderable
    const ticket = generation
    setCursor(key(item))
    open(
      item,
      () =>
        !disposed &&
        ticket === generation &&
        !state.collapsed &&
        state.view.healthy &&
        ctx.keymap.mode.current() === 'base' &&
        renderer.currentFocusedRenderable === owner
    )
  }
  const move = (delta: number) => {
    const next = choices[index() + delta]
    if (next) {
      setCursor(key(next))
    }
  }
  ctx.keymap.layer(() => ({
    // The palette itself runs outside base mode. Only discovery is global.
    mode: 'global',
    commands: [
      {
        id: 'claude-mem.focus',
        title: 'Focus Memory',
        group: 'Memory',
        palette: true,
        enabled: () => state.view.healthy,
        // Allow the command palette to restore its original focus before borrowing it.
        run: () => {
          setTimeout(focus, 0)
        },
      },
    ],
  }))
  ctx.keymap.layer(() => ({
    target: () => root,
    enabled: () => focused() && !state.collapsed && state.view.healthy,
    priority: 10,
    commands: [
      { bind: 'up', run: () => move(-1) },
      { bind: 'down', run: () => move(1) },
      { bind: 'return', run: () => select(choices[index()]) },
      { bind: 'escape', run: exit },
    ],
  }))

  const [width, setWidth] = signals.createSignal(34)
  const [cell, setCell] = signals.createSignal<Cell>()
  let failed = false
  const fallback = () => {
    failed = true
    queueMicrotask(() => !disposed && setCell(undefined))
  }
  // Pixel geometry can arrive *after* the capabilities event, without a resize.
  const measure = () => {
    if (disposed || root.isDestroyed) {
      return
    }
    if (root.width > 0) {
      setWidth(root.width)
    }
    if (!failed && core?.NativeImage && core.ImageRenderable) {
      try {
        const next = pixelCell(renderer, core.resolveImageRenderProtocol)
        const old = cell()
        if (
          next?.width !== old?.width ||
          next?.height !== old?.height ||
          next?.protocol !== old?.protocol
        ) {
          setCell(next)
        }
      } catch {
        fallback()
      }
    }
  }
  const reflow = () => queueMicrotask(measure)
  renderer.on('frame', reflow)
  renderer.on('capabilities', reflow)
  signals.onCleanup(() => {
    disposed = true
    exit()
    renderer.off('frame', reflow)
    renderer.off('capabilities', reflow)
  })
  solid.effect(() => {
    if (state.collapsed || !state.view.healthy) {
      generation++
      if (focused()) {
        exit()
      }
    }
  })

  solid.insert(root, () => {
    const { theme, paper, hover, selected } = palette(ctx, core?.RGBA)
    const geometry = cell()
    const nodes = buildMemNodes(state.view, theme, state.collapsed, toggle, {
      width: width(),
      focused: focused(),
      focus,
      select,
      measure: geometry && ((art) => artColumns(art, geometry)),
    })
    choices = nodes.flatMap((node) => node.choice ?? [])
    function render(node: ViewNode, surface: () => RGBA = () => paper): Core.BaseRenderable {
      if (node.artwork && geometry && core && !failed) {
        let element: ImageRenderable | undefined = undefined
        try {
          const { width: columns, fg, bg } = node.props
          element = solid.createElement('image') as ImageRenderable
          element.width = Number(columns)
          element.height = 1
          element.flexShrink = 0
          element.fit = 'fill'
          element.onError = fallback
          const target = element
          const art = node.artwork
          solid.effect(() => {
            if (failed || target.isDestroyed) {
              return
            }
            try {
              const source = paintArt(
                art,
                geometry,
                Number(columns),
                fg as RGBA,
                (bg ?? fg) as RGBA,
                surface(),
                core.NativeImage,
                renderer
              )
              try {
                target.source = source
              } finally {
                // ImageRenderable retains its own handle synchronously; Solid owns that copy.
                source.dispose()
              }
            } catch {
              fallback()
            }
          })
          return element
        } catch {
          element?.destroy()
          fallback()
        }
      }
      const element = solid.createElement(node.kind)
      for (const [name, value] of Object.entries(node.props)) {
        solid.setProp(element, name, value)
      }
      if (node.kind === 'text') {
        solid.insert(element, node.text ?? '')
      }
      if (node.clickable) {
        const row = element as BoxRenderable
        const [over, setOver] = signals.createSignal(false)
        const rowSurface = signals.createMemo(() => {
          if (focused() && node.choice && node.choice === choices[index()]) {
            return selected
          }
          return over() ? hover : paper
        })
        surface = rowSurface
        solid.effect(() => {
          row.backgroundColor = rowSurface()
        })
        row.onMouseOver = () => setOver(true)
        const cancel = node.props.onMouseOut as () => void
        row.onMouseOut = () => {
          setOver(false)
          cancel()
        }
      }
      for (const child of node.children ?? []) {
        solid.insert(element, render(child, surface))
      }
      return element
    }
    return nodes.map((node) => render(node))
  })
  return root
}
