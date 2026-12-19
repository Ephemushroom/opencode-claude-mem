/* oxlint-disable new-cap -- Desktop host methods are PascalCase. */
import { type BrowserState, filterRows } from './model'
import type { Detail, Entry, Kind, Overview } from './contract'
import ui from '@opencode/ui'

interface Actions {
  refresh: () => void
  more: () => void
  tab: (kind: Kind) => void
  filter: (value: string) => void
  compact: (value: boolean) => void
  open: (row: Entry) => void
  back: () => void
  cite: (detail: Detail, copy: boolean) => void
}

function hint(value: string, color: Color = 'text-weak') {
  return ui.text(value, { size: 12, color, wrap: true })
}

function typeName(i18n: I18nService, type: string) {
  if (!type) {
    return i18n.T('other')
  }
  const known = [
    'summary',
    'feature',
    'decision',
    'bugfix',
    'discovery',
    'change',
    'refactor',
    'security',
  ]
  return known.includes(type) ? i18n.T(type) : type
}

function metrics(i18n: I18nService, info: Overview, narrow: boolean) {
  const content = [
    hint(i18n.T(info.scope), info.scope === 'project' ? 'text-weak' : 'status-warning'),
  ]
  const keys = ['observations', 'summaries', 'sessions'] as const
  const cells = keys.map((key) => {
    const count = info[key]
    return ui.col({ grow: 1, shrink: true, gap: 2 }, [
      ui.text(typeof count === 'number' ? i18n.Number(count) : '—', {
        weight: 'semibold',
        size: narrow ? 15 : 18,
        tabular: true,
        color: 'text-strong',
      }),
      hint(i18n.T(key)),
    ])
  })
  content.push(ui.row({ w: 'full', gap: 8, wrap: true }, cells))
  const values = info.activity
  if (
    info.scope === 'project' &&
    Array.isArray(values) &&
    values.length === 30 &&
    values.every((value) => Number.isSafeInteger(value) && value >= 0)
  ) {
    const label = i18n.T('trend')
    const today = i18n.T('todayCount', { n: i18n.Number(values[29]) })
    content.push(
      ui.chart({
        kind: 'bar',
        w: 'full',
        height: 52,
        label: `${label} · ${today}`,
        range: [0, Math.max(1, ...values)],
        series: [{ values, color: 'status-success' }],
      }),
      ui.row({ w: 'full', wrap: true, justify: 'between', gap: 6 }, [hint(label), hint(today)])
    )
  }
  return ui.col(
    { w: 'full', gap: 10, pad: 12, radius: 10, fill: 'surface-1', border: 'border-weak' },
    content
  )
}

function status(i18n: I18nService, info: Overview) {
  const nodes = [
    ui.badge({
      text: i18n.T(info.online ? 'online' : 'offline'),
      variant: info.online ? 'success' : 'danger',
    }),
  ]
  if (info.online) {
    const n = typeof info.queue === 'number' ? i18n.Number(info.queue) : '—'
    nodes.push(
      ui.badge({
        text: i18n.T('queue', { n }),
        variant: info.queue || info.processing ? 'accent' : 'subtle',
      })
    )
    if (info.processing) {
      nodes.push(hint(i18n.T('processing')))
    }
  }
  nodes.push(
    ui.badge({ text: i18n.T(info.capture), variant: info.capture === 'on' ? 'subtle' : 'warning' })
  )
  return ui.row({ w: 'full', wrap: true, gap: 6, align: 'center' }, nodes)
}

function meta(i18n: I18nService, row: Entry, full = false) {
  const time =
    typeof row.at === 'number'
      ? i18n.Date(row.at, full ? 'monthDayYearTime' : 'time')
      : i18n.T('timeUnknown')
  return ui.row({ gap: 7, wrap: true, align: 'center', w: 'full' }, [
    ui.badge({
      text: typeName(i18n, row.type),
      variant: row.kind === 'summary' ? 'accent' : 'subtle',
    }),
    hint(time),
    ui.text(`#${row.id}`, { mono: true, size: 11, color: 'text-weak' }),
  ])
}

function detailPane(
  view: View,
  i18n: I18nService,
  state: BrowserState,
  actions: Actions,
  insert: boolean
) {
  const row = state.selected
  if (!row) {
    return []
  }
  const { detail } = state
  const content: UiNode[] = [
    ui.button({
      text: i18n.T('back'),
      size: 'small',
      icon: 'arrow-left',
      variant: 'ghost',
      focusReturn: `memory-${row.kind}-${row.id}`,
      onPress: view.Handler(actions.back),
    }),
  ]
  if (state.detailError) {
    content.push(
      hint(i18n.T(state.detailError), 'status-warning'),
      ui.button({ text: i18n.T('retry'), onPress: view.Handler(() => actions.open(row)) })
    )
  } else if (detail) {
    content.push(
      meta(i18n, detail, true),
      ui.text(detail.title || i18n.T('untitled'), {
        weight: 'semibold',
        size: 16,
        wrap: true,
        selectable: true,
      })
    )
    const buttons: UiNode[] = []
    if (insert) {
      buttons.push(
        ui.button({
          text: i18n.T('quote'),
          variant: 'primary',
          size: 'small',
          onPress: view.Handler(() => actions.cite(detail, false)),
        })
      )
    }
    if (!state.error) {
      buttons.push(
        ui.button({
          text: i18n.T('copy'),
          variant: 'outline',
          icon: 'copy',
          size: 'small',
          onPress: view.Handler(() => actions.cite(detail, true)),
        })
      )
      content.push(ui.row({ w: 'full', wrap: true, gap: 8 }, buttons))
      if (!insert) {
        content.push(hint(i18n.T('copyOnly')))
      }
    }
    if (detail.truncated) {
      content.push(hint(i18n.T('truncated'), 'status-warning'))
    }
    if (!detail.sections.length) {
      content.push(hint(i18n.T('noBody')))
    }
    for (const section of detail.sections) {
      content.push(
        ui.col({ w: 'full', gap: 5 }, [
          ui.text(i18n.T(section.key), { size: 12, weight: 'semibold', color: 'text-weak' }),
          ui.text(section.text, {
            wrap: true,
            selectable: true,
            lineHeight: 20,
            mono: section.key.startsWith('files_'),
          }),
        ])
      )
    }
    const origin = [detail.project, detail.source || row.source].filter(Boolean).join(' · ')
    const attributes = [
      ['source', origin],
      ['session', row.session || detail.session],
      ['branch', detail.branch || row.branch],
    ]
    for (const [key, value] of attributes) {
      if (value) {
        content.push(
          ui.text(`${i18n.T(key)} · ${value}`, {
            size: 12,
            color: 'text-weak',
            wrap: true,
            selectable: true,
          })
        )
      }
    }
  } else if (state.pending) {
    content.push(hint(i18n.T('loading')))
  }
  return content
}

export function renderPanel(
  view: View,
  props: PanelProps,
  state: BrowserState,
  stamp: string,
  i18n: I18nService,
  system: SystemService,
  editor: Editor,
  insert: boolean,
  actions: Actions
) {
  const { page, error, pending } = state
  const narrow = props.width < 360
  const compact = state.compact ?? Boolean(props.compact || props.width < 280 || props.height < 300)
  const t = (key: string) => i18n.T(key)
  const content: UiNode[] = []
  const header: UiNode[] = [
    ui.icon('folder', { size: 16, color: 'icon-weak' }),
    ui.text(page?.overview.project || 'Memory', {
      weight: 'semibold',
      size: 15,
      grow: 1,
      shrink: true,
      wrap: true,
    }),
  ]
  if (!state.selected) {
    if (!compact) {
      header.push(
        ui.iconButton({
          icon: 'collapse',
          label: t('compact'),
          help: t('compact'),
          onPress: view.Handler(() => actions.compact(true)),
        })
      )
    }
    header.push(
      ui.iconButton({
        icon: 'refresh',
        label: t('refresh'),
        help: t('refresh'),
        disabled: pending,
        onPress: view.Handler(actions.refresh),
      })
    )
  }
  content.push(ui.row({ w: 'full', align: 'center', gap: 6 }, header))
  if (page && error !== 'disconnected' && !(error === 'offline' && page.overview.online)) {
    content.push(status(i18n, page.overview))
  }
  if (error) {
    if (error !== 'offline' || page?.overview.online) {
      content.push(hint(t(error), 'status-warning'))
    }
    if (page?.rows.length || state.detail) {
      content.push(hint(t('stale')))
    }
  }
  if (state.selected) {
    content.push(...detailPane(view, i18n, state, actions, insert))
  } else if (!page || (error && !page.rows.length)) {
    if (pending) {
      content.push(hint(t('loading')))
    }
  } else {
    const query = editor.Text()
    const filtered = Boolean(query.trim() || state.filter)
    if (!compact) {
      if (page.overview.online) {
        content.push(metrics(i18n, page.overview, narrow))
      }
      const search = ui.field({
        key: 'memory-search',
        editor,
        icon: 'magnifying-glass',
        clearable: true,
        placeholder: t('filter'),
        label: t('filter'),
        grow: narrow ? 0 : 1,
        w: narrow ? 'full' : undefined,
        shrink: true,
        minW: 100,
      })
      const controls = [search]
      if (state.kind === 'observation') {
        const types = [...new Set(page.rows.map((row) => row.type).filter(Boolean))]
        controls.push(
          ui.select({
            value: state.filter,
            label: t('type'),
            w: narrow ? 'full' : 115,
            options: [
              { value: '', label: t('type') },
              ...types.map((type) => ({ value: type, label: typeName(i18n, type) })),
            ],
            onChange: view.Handler((e) => actions.filter(e.value ?? '')),
          })
        )
      }
      content.push(
        narrow ? ui.col({ w: 'full', gap: 6 }, controls) : ui.row({ w: 'full', gap: 8 }, controls)
      )
      const scope = [hint(i18n.T('scope', { n: i18n.Number(page.rows.length) }))]
      if (filtered) {
        scope.push(
          ui.button({
            text: t('clear'),
            size: 'small',
            variant: 'ghost',
            onPress: view.Handler(() => {
              editor.SetText('')
              actions.filter('')
            }),
          })
        )
      }
      content.push(
        ui.row({ w: 'full', gap: 4, align: 'center', justify: 'between', wrap: true }, scope),
        ui.tabs({
          value: state.kind,
          variant: 'underline',
          size: 'small',
          w: 'full',
          items: [
            { id: 'observation', label: t('observation') },
            { id: 'summary', label: t('summary') },
          ],
          onChange: view.Handler((e) =>
            actions.tab(e.value === 'summary' ? 'summary' : 'observation')
          ),
        })
      )
    } else {
      content.push(hint(t(state.kind)))
    }
    const rows = compact ? page.rows.slice(0, 3) : filterRows(page.rows, query, state.filter)
    if (page.omitted) {
      content.push(hint(t('omitted'), 'status-warning'))
    }
    if (!rows.length && !error && (!page.omitted || filtered)) {
      content.push(hint(t(filtered ? 'noMatch' : 'empty')))
    }
    if (rows.length) {
      const day = (ms: number) => Math.floor((ms + system.UtcOffset(ms) * 1000) / 86400000)
      const today = day(system.Now())
      const group = (at: number | null) =>
        typeof at !== 'number'
          ? t('timeUnknown')
          : i18n.RelativeDay(day(at) - today) || i18n.Date(at, 'monthDayYear')
      const rowKey = (index: number) => `memory-${rows[index].kind}-${rows[index].id}`
      const renderRow = (index: number) => {
        const row = rows[index]
        const date = group(row.at)
        const title = row.title || t('untitled')
        const children: UiNode[] = []
        if (!index || group(rows[index - 1].at) !== date) {
          children.push(
            ui.text(date, { size: 12, color: 'text-weak', weight: 'semibold', px: 8, py: 5 })
          )
        }
        children.push(
          ui.col(
            {
              key: rowKey(index),
              role: 'button',
              label: `${title} #${row.id}`,
              focusable: true,
              w: 'full',
              gap: 5,
              pad: 8,
              radius: 7,
              hover: 'surface-hover',
              press: 'surface-press',
              disabled: Boolean(error),
              onPress: view.Handler(() => actions.open(row)),
            },
            [
              ui.text(title, {
                wrap: true,
                maxLines: compact ? 2 : 3,
                color: 'text-strong',
                help: title,
              }),
              meta(i18n, row),
            ]
          )
        )
        return ui.col({ w: 'full' }, children)
      }
      content.push(
        ui.virtualList({
          key: `rows-${state.kind}`,
          w: 'full',
          scrollY: false,
          count: rows.length,
          version: stamp,
          estimatedRowHeight: 72,
          rowKey,
          renderRow,
        })
      )
    }
    if (compact) {
      content.push(
        ui.button({
          text: t('browse'),
          icon: 'arrow-right',
          variant: 'ghost',
          size: 'small',
          onPress: view.Handler(() => actions.compact(false)),
        })
      )
    } else if (typeof page.next === 'number' && !error) {
      content.push(
        ui.button({
          text: t('more'),
          size: 'small',
          loading: pending,
          onPress: view.Handler(actions.more),
        })
      )
    } else if (page.limited) {
      content.push(hint(t('limited')))
    }
  }
  return ui.col(
    {
      key: state.selected ? 'detail' : 'list',
      scrollY: true,
      w: 'full',
      h: 'full',
      gap: compact ? 7 : 12,
      pad: narrow ? 10 : 16,
      fill: 'bg-base',
    },
    content
  )
}
