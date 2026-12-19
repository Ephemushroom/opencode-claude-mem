/* oxlint-disable new-cap -- Desktop host methods are PascalCase. */
import { type BrowserState, appendPage, initial, reference, sameTarget } from './model'
import type { Detail, DetailResult, Entry, Kind, PageResult } from './contract'
import plugin from '@opencode/plugin'
import { renderPanel } from './panel'
import ui from '@opencode/ui'

const PANEL = 'memory'

export default plugin.defineWindow((ctx) => {
  const { Layout, Server, Servers, Sessions, Composer, System, Toast, I18n } = ctx.services
  const changed = ctx.CreateSignal()
  const editor = ctx.CreateEditor()
  const t = (key: string) => I18n.T(key)
  let state: BrowserState | null = null
  let timer: TaskHandle | null = null
  let request: TaskHandle | null = null
  let activation: TaskHandle | null = null
  let generation = 0
  let connected = true
  let disposed = false

  function stop() {
    generation++
    if (activation) {
      task.cancel(activation)
      activation = null
    }
    if (timer) {
      task.cancel(timer)
      timer = null
    }
    if (request) {
      task.cancel(request)
      request = null
    }
    if (state) {
      state.pending = false
    }
  }

  function clear() {
    stop()
    state = null
    editor.SetText('')
  }

  function current(s: BrowserState) {
    return (
      !disposed &&
      state === s &&
      sameTarget(Sessions.Routed(), s.target) &&
      Servers.Current() === s.target.serverId
    )
  }

  function live(s: BrowserState) {
    return current(s) && connected && Server.IsLive()
  }

  function visible(s: BrowserState) {
    return current(s) && Layout.PanelState(PANEL, s.target.id) === 'visible'
  }

  async function rpc<T>(
    s: BrowserState,
    method: string,
    input: { id: number } | { offset: number }
  ) {
    const { serverId, directory, id } = s.target
    try {
      const response = await Server.RpcAsync<T | { output: T }>(
        ctx.id,
        method,
        { ...input, sessionId: id, kind: s.kind },
        { server: serverId, directory, timeout: 10 }
      )
      const body = response.json
      if (response.ok && body && typeof body === 'object') {
        return 'output' in body ? body.output : body
      }
    } catch {
      // Do not render raw network or host errors: they can contain configuration data.
    }
    return null
  }

  function schedule(s: BrowserState) {
    if (timer || !current(s)) {
      return
    }
    timer = task.delay(15, () => {
      timer = null
      if (visible(s) && !s.pending) {
        // Keep a reader's position and loaded pages stable while browsing history.
        if (s.selected || s.paged || s.filter || editor.Text()) {
          schedule(s)
        } else {
          load(s, 0, true)
        }
      }
    })
  }

  function load(s: BrowserState, offset = 0, quiet = false) {
    if (!current(s)) {
      return
    }
    stop()
    if (!live(s)) {
      s.error = 'disconnected'
      changed.Fire()
      return
    }
    const ticket = generation
    s.pending = true
    if (!quiet) {
      changed.Fire()
    }
    request = task.spawn(async () => {
      const result = await rpc<PageResult>(s, 'page', { offset })
      if (ticket !== generation || !current(s)) {
        return
      }
      request = null
      s.pending = false
      if (!live(s)) {
        s.error = 'disconnected'
      } else if (
        !result ||
        result.state === 'unavailable' ||
        !result.overview ||
        !Array.isArray(result.rows)
      ) {
        s.error = 'unavailable'
        s.page = null
      } else if (result.state !== 'ready') {
        s.error = result.state
        s.page =
          s.page?.overview.project === result.overview.project
            ? { ...s.page, overview: result.overview }
            : result
      } else if (offset > 0 && s.page && s.page.overview.project !== result.overview.project) {
        s.page = null
        s.error = 'unavailable'
      } else {
        s.error = ''
        s.paged = offset > 0
        s.page = s.page && offset > 0 ? appendPage(s.page, result) : result
      }
      changed.Fire()
      schedule(s)
    })
  }

  function open(s: BrowserState, row: Entry) {
    if (!live(s) || s.error || row.kind !== s.kind) {
      return
    }
    stop()
    const ticket = generation
    s.selected = row
    s.detail = null
    s.detailError = ''
    s.pending = true
    changed.Fire()
    request = task.spawn(async () => {
      const result = await rpc<DetailResult>(s, 'detail', { id: row.id })
      if (ticket !== generation || !current(s)) {
        return
      }
      request = null
      s.pending = false
      if (!live(s)) {
        s.error = 'disconnected'
      } else if (
        result?.state === 'ready' &&
        result.project === s.page?.overview.project &&
        result.detail?.id === row.id &&
        result.detail.kind === row.kind &&
        Array.isArray(result.detail.sections)
      ) {
        s.detail = result.detail
      } else if (result?.state === 'offline') {
        s.error = 'offline'
      } else {
        s.detailError = result?.state === 'unavailable' ? 'unavailable' : 'failed'
      }
      changed.Fire()
    })
  }

  function canInsert(s: BrowserState) {
    try {
      if (
        !live(s) ||
        s.error ||
        !Composer.Active() ||
        Composer.Directory() !== s.target.directory ||
        Composer.Composing() ||
        typeof Composer.InsertText !== 'function'
      ) {
        return false
      }
      const { start, stop: end } = Composer.Selection()
      return Number.isSafeInteger(start) && start >= 0 && start === end
    } catch {
      return false
    }
  }

  function cite(s: BrowserState, detail: Detail, copy: boolean) {
    if (!live(s) || s.error || s.detail !== detail || !s.selected) {
      return
    }
    const value = reference(detail, t)
    try {
      if (copy) {
        System.CopyText(value)
        Toast.Success(t('copied'))
      } else if (canInsert(s)) {
        // All checks and insertion run in the same synchronous press handler. Never
        // rebuild a draft from plain text: that loses mentions and attachments.
        Composer.InsertText(value)
        Toast.Success(t('quoted'))
      } else {
        Toast.Info(t('changed'))
      }
    } catch {
      Toast.Info(t('copyOnly'))
    }
  }

  function back(s: BrowserState) {
    if (current(s)) {
      stop()
      s.selected = null
      s.detail = null
      s.detailError = ''
      changed.Fire()
      schedule(s)
    }
  }

  function tab(s: BrowserState, kind: Kind) {
    if (current(s)) {
      s.kind = kind
      s.page = null
      s.paged = false
      s.filter = ''
      editor.SetText('')
      load(s)
    }
  }

  function activate(props: PanelProps) {
    const target = Sessions.Routed()
    if (
      disposed ||
      !target ||
      !target.id ||
      !target.directory ||
      props.sessionId !== target.id ||
      props.directory !== target.directory ||
      Servers.Current() !== target.serverId
    ) {
      return
    }
    if (!state || !sameTarget(target, state.target)) {
      clear()
      state = initial(target)
      load(state)
    } else if (!state.pending && !state.selected && !timer) {
      load(state)
    }
  }

  editor.Changed.Connect(() => changed.Fire())
  Sessions.RoutedChanged.Connect(() => {
    if (state && !current(state)) {
      clear()
      connected = true
      changed.Fire()
    }
  })
  Server.Connected.Connect((value) => {
    if (connected === value) {
      return
    }
    connected = value
    if (state && current(state)) {
      stop()
      if (connected) {
        clear()
      } else {
        state.error = 'disconnected'
      }
      changed.Fire()
    }
  })
  ctx.Disposing.Connect(() => {
    disposed = true
    stop()
    state = null
  })
  function registerCommand() {
    return ctx.AddCommand({
      id: 'toggle',
      title: t('command'),
      run: () => Layout.TogglePanel(PANEL),
    })
  }
  let command = registerCommand()
  I18n.Changed.Connect(() => {
    command.Withdraw()
    command = registerCommand()
    changed.Fire()
  })
  ctx.AddPanel({
    id: PANEL,
    title: 'Memory',
    description: 'Claude-Mem',
    icon: 'brain',
    pane: 'side',
    mobile: { kind: 'menu', title: 'Memory', icon: 'brain', order: 50 },
    onFocus: activate,
    onClose: (props) => {
      if (
        !state ||
        (state.target.id === props.sessionId && state.target.directory === props.directory)
      ) {
        clear()
      }
    },
    render(view, props) {
      if (!props.active) {
        return null
      }
      const s = state
      const version = changed.Version()
      if (
        !s ||
        !current(s) ||
        props.sessionId !== s.target.id ||
        props.directory !== s.target.directory
      ) {
        // Some restored and mobile panels have no onFocus callback.
        if (!activation) {
          activation = task.defer(() => {
            activation = null
            activate(props)
          })
        }
        return ui.text(t('loading'), { pad: 12, color: 'text-weak' })
      }
      const insert = Boolean(s.detail && canInsert(s))
      const stamp = [
        version,
        editor.Version(),
        view.dark,
        I18n.Locale().id,
        props.width,
        props.height,
        props.compact,
        s.target.serverId,
        s.target.id,
        s.target.directory,
        insert,
      ].join(':')
      return view.Memo('memory', stamp, () =>
        renderPanel(view, props, s, stamp, I18n, System, editor, insert, {
          refresh: () => load(s),
          more: () => {
            if (!s.pending && s.page?.next) {
              load(s, s.page.next)
            }
          },
          tab: (kind: Kind) => tab(s, kind),
          filter: (value: string) => {
            s.filter = value
            changed.Fire()
          },
          compact: (value: boolean) => {
            s.compact = value
            if (value) {
              tab(s, 'observation')
            } else {
              changed.Fire()
            }
          },
          open: (row: Entry) => open(s, row),
          back: () => back(s),
          cite: (detail: Detail, copy: boolean) => cite(s, detail, copy),
        })
      )
    },
  })
})
