import type { ColorInput, MouseEvent } from '@opentui/core'
import {
  type MemSidebarView,
  type Selection,
  formatAge,
  formatCount,
  stripProjectName,
} from './sidebar-model'

export interface Theme {
  text: ColorInput
  textMuted: ColorInput
  info: ColorInput
  database?: ColorInput
  lavender?: ColorInput
  dashboard?: ColorInput
  success: ColorInput
  warning: ColorInput
  error: ColorInput
  borderSubtle: ColorInput
  fill?: (ink: ColorInput) => ColorInput
}

const marks = {
  folder: '@',
  chat: '▢',
  database: '≡',
  next: '›',
  feature: '◆',
  bugfix: '●',
  refactor: '↻',
  change: '✓',
  discovery: '○',
  decision: '⚖',
  security_alert: '⚠',
  security_note: '⚷',
  unknown: '◇',
  busy: '↻',
  ok: '●',
  bad: '!',
}
export type Mark = keyof typeof marks
export interface Artwork {
  kind: 'icon' | 'pill' | 'key' | 'rule' | 'clear'
  align?: 'left' | 'center' | 'right'
  mark?: Mark
  label: string
}

export interface ViewNode {
  kind: 'box' | 'text'
  props: Record<string, unknown>
  children?: readonly ViewNode[]
  text?: string
  artwork?: Artwork
  clickable?: 'row' | 'dashboard'
  onPointer?: (state: 'idle' | 'hover' | 'pressed') => void
}

interface Controls {
  width: number
  showDashboard: () => void
  select: (choice: Selection) => void
  measure?: (art: Artwork) => number | undefined
}

function box(children: ViewNode[], props: ViewNode['props'] = {}): ViewNode {
  return { kind: 'box', props, children }
}

function line(children: ViewNode[], props: ViewNode['props'] = {}): ViewNode {
  return box(children, { flexDirection: 'row', height: 1, flexShrink: 0, ...props })
}

function text(fg: ColorInput, value: string, props: ViewNode['props'] = {}): ViewNode {
  return {
    kind: 'text',
    text: value,
    props: { fg, wrapMode: 'none', selectable: false, flexShrink: 0, ...props },
  }
}

/** Finish a left click before changing the layout or putting a modal under the pointer. */
function button(node: ViewNode, run?: () => void, style: ViewNode['clickable'] = 'row'): ViewNode {
  if (!run) {
    return node
  }
  let pressed = false
  const cancel = () => {
    pressed = false
    node.onPointer?.('idle')
  }
  node.clickable = style
  Object.assign(node.props, {
    onMouseOver(event: MouseEvent) {
      // A drag can pass over a sibling without a matching mouse-out on release.
      if (!event.source) {
        node.onPointer?.('hover')
      }
    },
    onMouseDown(event: MouseEvent) {
      pressed = event.button === 0
      node.onPointer?.(pressed ? 'pressed' : 'hover')
    },
    onMouseDrag: cancel,
    onMouseDragEnd: cancel,
    onMouseOut: cancel,
    onMouseUp(event: MouseEvent) {
      if (!pressed || event.isDragging || event.button !== 0) {
        cancel()
        return
      }
      pressed = false
      node.onPointer?.('hover')
      event.stopPropagation()
      run()
    },
  })
  return node
}

const kinds = {
  feature: 'lavender',
  bugfix: 'error',
  refactor: 'lavender',
  change: 'success',
  discovery: 'info',
  decision: 'warning',
  security_alert: 'error',
  security_note: 'warning',
} as const

function typeLabel(type: string) {
  const label = type.trim().replaceAll(/[_\s]+/g, ' ') || 'Unknown'
  return label[0].toUpperCase() + label.slice(1)
}

function status(view: MemSidebarView, theme: Theme): [string, ColorInput, Mark] {
  if (!view.healthy) {
    return ['Offline', theme.error, 'bad']
  }
  if (view.capture?.state === 'problem') {
    return ['Capture off', theme.error, 'bad']
  }
  if (view.isProcessing || (view.queueDepth ?? 0) > 0) {
    return [`Queue ${formatCount(view.queueDepth)}`, theme.warning, 'busy']
  }
  return ['Online', theme.success, 'ok']
}

/** V1 uses the same lines without graphics or inert detail controls. */
export function buildMemNodes(
  view: MemSidebarView,
  theme: Theme,
  collapsed: boolean,
  toggle: () => void,
  controls?: Controls
): ViewNode[] {
  const width = controls?.width ?? 34
  const { text: ink, textMuted: muted, borderSubtle: border } = theme
  const lavender = theme.lavender ?? theme.info
  const space = () => box([], { flexGrow: 1 })
  const title = (s: string, fg = ink) =>
    text(fg, s.replaceAll(/\s+/g, ' '), {
      flexShrink: 1,
      flexGrow: 1,
      minWidth: 0,
      truncate: true,
    })
  const decorate = (node: ViewNode, artwork: Artwork) => {
    const columns = controls?.measure?.(artwork)
    if (columns) {
      node.artwork = artwork
      node.props.width = columns
    }
    return node
  }
  const icon = (mark: Mark, fg: ColorInput) =>
    decorate(text(fg, marks[mark], { width: 1 }), { kind: 'icon', mark, label: '' })
  const badge = (label: string, fg = ink, mark?: Mark, pad = true) => {
    const content = mark ? `${marks[mark]} ${label}` : label
    const value = pad ? ` ${content} ` : content
    return decorate(text(fg, value, { bg: theme.fill?.(fg), attributes: 1 }), {
      kind: 'pill',
      mark,
      label,
    })
  }
  const size = (node: ViewNode) => Number(node.props.width ?? Bun.stringWidth(node.text ?? ''))
  const pillWidth = (label: string) => controls?.measure?.({ kind: 'pill', label }) ?? 0
  // Repaint the entire previous slot, including its empty pixels. A text spacer
  // alone cannot cover a partial bitmap left behind by a terminal.
  const slot = (node: ViewNode, columns: number, align: Artwork['align']) => {
    if (node.artwork && columns > 0) {
      node.artwork.align = align
      node.props.width = columns
    }
    return node
  }
  const rule = (heading = '') => {
    const columns = Math.max(1, width - (heading ? heading.length + 1 : 0))
    const bar = decorate(text(border, '─'.repeat(columns), { flexShrink: 1 }), {
      kind: 'rule',
      label: '',
    })
    bar.props.width = columns
    return line(heading ? [text(muted, heading, { attributes: 1 }), bar] : [bar], { gap: 1 })
  }
  const choice = (item: Selection, node: ViewNode) =>
    button(node, controls && (() => controls.select(item)))

  function header() {
    const [state, tone, mark] = status(view, theme)
    const left = [text(muted, collapsed ? '▶' : '▼'), text(ink, 'Memory', { attributes: 1 })]
    const count =
      collapsed && view.healthy
        ? `${view.scope === 'all' ? 'all ' : ''}${formatCount(view.observations)}`
        : ''
    let chip = badge(state, tone, mark)
    if (!controls) {
      const summary = count.length + 14 + size(chip) <= width ? `${count} obs` : count
      left.push(count ? title(summary, muted) : space(), chip)
      return button(line(left, { gap: 1, marginTop: 1 }), toggle)
    }

    const launch = (mini: boolean) =>
      decorate(
        text(theme.dashboard ?? lavender, mini ? ' ▦ ' : ' ▦ Dashboard ↗ ', { attributes: 1 }),
        { kind: 'key', label: mini ? 'grid' : 'Dashboard' }
      )
    // Budget one cell between each left item and at least one inert cell before
    // the action. Never truncate the action, global scope, count or status at 34.
    const room = width - size(left[0]) - size(left[1]) - 3
    let action = launch(collapsed)
    const available = (summary: string) =>
      room - size(action) - (summary ? Bun.stringWidth(summary) + 1 : 0)
    const fits = (summary: string) => size(chip) <= available(summary)
    if (!chip.artwork && !fits(count ? `${count} obs` : '')) {
      chip = badge(state, tone, mark, false)
    }
    if (!collapsed && !fits('')) {
      action = launch(true)
      chip = badge(state, tone, mark)
    }
    if (!chip.artwork && !fits(count)) {
      chip = badge(state, tone, undefined, false)
    }
    const summary = count && fits(`${count} obs`) ? `${count} obs` : count
    if (summary) {
      left.push(title(summary, muted))
    }
    // As for the last metric, trim the pill's side bearings before its ink.
    left.push(slot(chip, Math.min(size(chip), available(summary)), 'left'))
    const gap = available(summary) - size(chip) + 1
    const spacer = space()
    if (gap > 0 && chip.artwork && action.artwork) {
      // Erase the old right cap of a shrinking status or a retired full button
      // without making the blank cells part of either mouse target.
      spacer.artwork = { kind: 'clear', label: '' }
      spacer.props = { width: gap }
    }
    return line(
      [
        button(line(left, { gap: 1, flexShrink: 1, minWidth: 0, overflow: 'hidden' }), toggle),
        spacer,
        button(line([action]), controls.showDashboard, 'dashboard'),
      ],
      { marginTop: 1 }
    )
  }
  const rows = [header()]
  if (collapsed) {
    return rows
  }
  if (view.capture?.message) {
    // The remedy may be a command: never truncate it.
    rows.push(
      text(
        view.capture.state === 'problem' ? theme.error : theme.warning,
        `! ${view.capture.message}`,
        { wrapMode: 'word', selectable: true }
      )
    )
  }
  if (!view.healthy) {
    rows.push(text(theme.error, 'Worker offline'))
    if (!view.capture?.message) {
      rows.push(text(muted, 'Run npx claude-mem start'))
    }
    return rows
  }

  rows.push(line([icon('folder', lavender), title(view.project, muted)], { gap: 1 }))
  if (view.scope === 'all') {
    rows.push(rule('ALL PROJECTS'))
  }
  const values = [view.observations, view.summaries, view.sessions].map(formatCount)
  // formatCount gives at most four digits or a compact value such as 88.8M.
  const compact = '88.8M'
  const countWidth = pillWidth(compact)
  // Keep the full labels at 37 columns. The last slot needs no trailing gutter;
  // paintArt can trim the pill's side padding for a compact count like 88.8M.
  const lastWidth = Math.max(pillWidth('8888'), Math.min(countWidth, width - 20 - 2 * countWidth))
  let counts = values.map((value, i) =>
    slot(badge(value), i === 2 ? lastWidth : countWidth, 'center')
  )
  // Pixel slots include their own side bearings. Text needs explicit gaps.
  const gap = counts.every((node) => node.artwork) ? 0 : 1
  const available = () => width - counts.reduce((sum, node) => sum + size(node), 0) - gap * 5
  if (available() < 10) {
    counts = values.map((value) => badge(value, ink, undefined, false))
  }
  const labels = [
    'Obs',
    available() >= 20 ? 'Summaries' : 'Sums',
    available() >= 15 ? 'Sessions' : 'Ses',
  ]
  rows.push(
    line(
      counts.map((node, i) => line([text(muted, labels[i]), node], { gap })),
      { justifyContent: 'space-between' }
    )
  )

  const recent = (symbol: ViewNode, name: string, at: number | null) =>
    line(
      [symbol, title(stripProjectName(name, view.project)), text(muted, formatAge(at, view.asOf))],
      { gap: 1 }
    )
  if (view.recentSummaries.length) {
    rows.push(rule('RECENT SESSIONS'))
    for (const { id, request, at } of view.recentSummaries) {
      rows.push(choice({ kind: 'summary', id }, recent(icon('chat', lavender), request, at)))
    }
  }
  if (view.recentObservations.length) {
    rows.push(rule('LATEST'))
    // Leave an opaque guard cell even after the widest supported tag. Moving
    // the sidebar left one column must repaint the old tag's rightmost cell.
    const tagWidth = Math.max(...Object.keys(kinds).map((kind) => pillWidth(typeLabel(kind)))) + 1
    for (const { id, title: name, type, at } of view.recentObservations) {
      const kind = Object.hasOwn(kinds, type) ? (type as keyof typeof kinds) : 'unknown'
      const color = kind === 'unknown' ? muted : (theme[kinds[kind]] ?? lavender)
      const tag = badge(typeLabel(type), color)
      const identifier = `#${id}`
      const room = width - identifier.length - 4
      if (kind === 'unknown' || size(tag) + (tag.artwork ? 1 : 0) > room) {
        // Worker-defined types and tight columns use native truncation; never clip the ID.
        delete tag.artwork
        delete tag.props.width
        Object.assign(tag.props, { flexShrink: 1, truncate: true })
      } else {
        slot(tag, Math.min(tagWidth, room), 'left')
      }
      rows.push(
        choice(
          { kind: 'observation', id },
          box([
            recent(icon(kind, color), name, at),
            line([tag, space(), text(muted, identifier)], { paddingLeft: 2, gap: 1 }),
          ])
        )
      )
    }
  }
  const hasRecent = view.recentSummaries.length + view.recentObservations.length > 0
  if (!hasRecent) {
    rows.push(
      rule('RECENT'),
      text(muted, view.recentLoaded ? 'No recent rows for this project' : 'Loading…')
    )
  }

  const all = [
    icon('database', theme.database ?? theme.success),
    text(ink, 'All projects', { attributes: 1 }),
    slot(
      badge(`${formatCount(view.totalObservations)} obs`),
      pillWidth(`${compact} obs`) + 1,
      'left'
    ),
    space(),
  ]
  if (controls) {
    all.push(icon('next', muted))
  }
  rows.push(rule(), choice({ kind: 'stats' }, line(all, { gap: 1 })))
  return rows
}
