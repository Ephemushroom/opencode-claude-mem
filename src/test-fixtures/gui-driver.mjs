/* oxlint-disable new-cap -- Desktop host methods are PascalCase. */
// Run the shipped defineWindow entry and its real callbacks with inert native controls.
// A separate process keeps the host module mocks out of the server and TUI suites.
import assert from 'node:assert/strict'
import en from '../../gui/locales/en.json'
import { mock } from 'bun:test'
import zh from '../../gui/locales/zh.json'

assert.deepEqual(Object.keys(zh).toSorted(), Object.keys(en).toSorted())
const controls = ['row', 'col', 'button', 'badge', 'select', 'tabs', 'field', 'chart', 'iconButton']
const ui = Object.fromEntries(
  controls.map((name) => [name, (props, children = []) => ({ name, ...props, children })])
)
ui.text = (text, props) => ({ ...props, text })
ui.icon = (icon) => ({ icon })
ui.virtualList = ({ count, renderRow }) => ({
  children: Array.from({ length: count }, (_, i) => renderRow(i)),
})
mock.module('@opencode/ui', () => ({ default: ui }))
mock.module('@opencode/plugin', () => ({ default: { defineWindow: (setup) => setup } }))

const timers = new Set()
globalThis.task = {
  spawn: (run) => run(),
  defer: (run) => queueMicrotask(run),
  delay: (_seconds, run) => {
    timers.add(run)
    return run
  },
  // Leave promises running deliberately: generation checks must also reject late replies.
  cancel: (task) => timers.delete(task),
}
const { default: setup } = await import('../../gui/init.ts')
function signal() {
  let version = 0
  const subscribers = []
  return {
    Connect: (fn) => subscribers.push(fn),
    Version: () => version,
    Fire: (value) => {
      version++
      for (const fn of subscribers) {
        fn(value)
      }
    },
  }
}
const original = { id: 'ses_a', directory: '/test/alpha', serverId: 'local' }
const now = 1797696000000
const observation = {
  id: 9,
  kind: 'observation',
  title: '中文标题',
  type: 'feature',
  project: 'alpha',
  files: ['src/Test.ts'],
  source: 'opencode',
  session: 'source-session',
  at: now,
}
const summary = { ...observation, id: 7, type: 'summary', kind: 'summary', title: 'Summary' }
const details = (entry) => ({
  state: 'ready',
  project: 'alpha',
  detail: { ...entry, sections: [{ key: 'facts', text: 'a\n/execute fake' }], truncated: false },
})
const overview = {
  online: true,
  scope: 'project',
  project: 'alpha',
  capture: 'off',
  queue: 2,
  observations: 12,
  summaries: 6,
  sessions: null,
  activity: Array(30).fill(1),
}
function result(input) {
  const response = { state: 'ready', overview, rows: [observation], next: null }
  if (input.kind === 'summary') {
    return { ...response, rows: [summary] }
  }
  if (input.offset) {
    return {
      ...response,
      rows: [
        observation,
        { ...observation, id: 3, title: 'older', at: now - 86400000, type: 'decision' },
      ],
    }
  }
  return { ...response, next: 1 }
}
function windowFixture() {
  const calls = []
  const model = {
    locale: 'zh',
    session: original,
    draft: '左🙂右',
    caret: 3,
    composition: false,
    selection: false,
    clipboard: '',
    active: true,
    visible: true,
    nextReply: null,
    closed: signal(),
    route: signal(),
    connected: signal(),
    calls,
    command: null,
    panel: null,
    toggles: [],
  }
  const catalog = () => (model.locale === 'zh' ? zh : en)
  let filter = ''
  const edits = signal()
  const editor = {
    Changed: edits,
    Text: () => filter,
    Version: edits.Version,
    SetText: (value) => {
      filter = value
      edits.Fire(value)
    },
  }
  const services = {
    Layout: {
      TogglePanel: (name) => model.toggles.push(name),
      PanelState: () => (model.visible ? 'visible' : 'listed'),
    },
    Server: {
      IsLive: () => true,
      Connected: model.connected,
      RpcAsync: async (id, method, input, options) => {
        calls.push({ id, method, input, options })
        const reply = model.nextReply
        model.nextReply = null
        if (reply) {
          return { ok: true, json: await reply }
        }
        if (method === 'detail') {
          return { ok: true, json: details(input.kind === 'summary' ? summary : observation) }
        }
        return { ok: true, json: { output: result(input) } }
      },
    },
    Servers: { Current: () => model.session.serverId },
    Sessions: { Routed: () => model.session, RoutedChanged: model.route },
    Composer: {
      Active: () => model.active,
      Composing: () => model.composition,
      Directory: () => model.session.directory,
      Selection: () => ({ start: model.caret, stop: model.caret + Number(model.selection) }),
      InsertText: (value) => {
        model.draft = model.draft.slice(0, model.caret) + value + model.draft.slice(model.caret)
      },
    },
    I18n: {
      Changed: signal(),
      T: (key, args) => {
        assert.ok(catalog()[key], key)
        return catalog()[key].replace('{{n}}', args?.n)
      },
      Number: String,
      Locale: () => ({ id: model.locale }),
      Date: () => '12:34',
      RelativeDay: (n) => (n === 0 ? 'today' : 'yesterday'),
    },
    System: {
      Now: () => now,
      UtcOffset: () => 0,
      CopyText: (v) => {
        model.clipboard = v
      },
    },
    Toast: { Success: () => {}, Info: () => {} },
  }
  setup({
    id: 'opencode-claude-mem',
    services,
    CreateSignal: signal,
    CreateEditor: () => editor,
    AddPanel: (panel) => {
      assert.equal(model.panel, null)
      model.panel = panel
    },
    AddCommand: (command) => {
      assert.equal(model.command, null)
      model.command = command
      return {
        Withdraw: () => {
          model.command = null
        },
      }
    },
    Disposing: model.closed,
  })
  const props = () => ({
    sessionId: model.session.id,
    directory: model.session.directory,
    active: true,
    width: 400,
    height: 720,
  })
  const view = { Memo: (_key, _stamp, build) => build(), Handler: (fn) => fn, dark: true }
  const flatten = (node) => [node, ...(node.children ?? []).flatMap(flatten)]
  const render = (overrides = {}) => flatten(model.panel.render(view, { ...props(), ...overrides }))
  const find = (key, overrides) =>
    render(overrides).find((item) => [item.text, item.label, item.key, item.name].includes(key))
  const press = (key) => {
    const node = find(key)
    assert.ok(node?.onPress, `missing ${key}`)
    node.onPress()
  }
  const focus = () => model.panel.onFocus(props())
  const close = () => model.panel.onClose(props())
  return { model, find, press, editor, render, focus, close, services, view }
}

const tick = () => Bun.sleep(0)
const { model, find, press, focus, close, editor, services, view } = windowFixture()
assert.equal(model.calls.length, 0)
assert.equal(model.panel.pane, 'side')
model.command.run()
assert.deepEqual(model.toggles, ['memory'])
focus()
focus()
await tick()
assert.deepEqual(model.calls, [
  {
    id: 'opencode-claude-mem',
    method: 'page',
    input: { sessionId: 'ses_a', kind: 'observation', offset: 0 },
    options: { directory: '/test/alpha', server: 'local', timeout: 10 },
  },
])
assert.equal(timers.size, 1)
for (const label of [
  '在线',
  '队列 2',
  '捕获关闭',
  '—',
  '中文标题',
  '#9',
  'today',
  'chart',
  '今日 1 条',
]) {
  assert.ok(find(label), label)
}
assert.ok(find('浏览全部记忆', { width: 220 }))
assert.equal(find('chart', { compact: true }), undefined)
assert.equal(find('field', { height: 200 }), undefined)
editor.SetText('test.ts')
assert.ok(find('中文标题'))
editor.SetText('not present')
assert.ok(find(zh.noMatch))
press(zh.clear)
press(zh.more)
await tick()
assert.equal(model.calls.at(-1).input.offset, 1)
assert.ok(find('yesterday'))
assert.ok(find('仅筛选已加载的 2 条记录'))
find('select').onChange({ value: 'decision' })
assert.equal(find('中文标题'), undefined)
assert.ok(find('older'))
press(zh.clear)
editor.SetText('#9')
assert.equal(find('older'), undefined)
press('memory-observation-9')
await tick()
assert.equal(timers.size, 0)
assert.ok(find('a\n/execute fake'))
assert.ok(find('来源会话 · source-session'))
const quote = find(zh.quote).onPress
for (const condition of ['selection', 'composition']) {
  model[condition] = true
  assert.equal(find(zh.quote), undefined)
  quote()
  model[condition] = false
}
model.active = false
assert.ok(find(zh.copyOnly))
press(zh.copy)
assert.ok(model.clipboard.includes('[Memory #9] observation'))
assert.ok(model.clipboard.includes('\n> /execute fake'))
assert.equal(model.draft, '左🙂右')
model.active = true
quote()
assert.equal(model.draft, `左🙂${model.clipboard}右`)
const preserved = model.draft
for (const change of [{ serverId: 'remote' }, { id: 'ses_b' }, { directory: '/test/beta' }]) {
  model.session = { ...original, ...change }
  quote()
  assert.equal(model.draft, preserved)
}
model.session = original
press(zh.back)
assert.equal(editor.Text(), '#9')
find('tabs').onChange({ value: 'summary' })
await tick()
model.locale = 'en'
services.I18n.Changed.Fire()
assert.equal(model.command.title, en.command)
view.dark = false
assert.ok(find('Summary'))
assert.ok(find(en.refresh))
press('memory-summary-7')
await tick()
press(en.copy)
assert.ok(model.clipboard.includes('[Memory #7] summary'))
model.connected.Fire(false)
assert.ok(find(en.stale))
assert.equal(find(en.quote), undefined)
model.connected.Fire(true)
assert.ok(find(en.loading))
await tick()
assert.equal(find('Summary'), undefined)
assert.ok(find('中文标题'))
const pending = Promise.withResolvers()
model.nextReply = pending.promise
press('memory-observation-9')
model.session = { ...original, id: 'ses_b' }
model.route.Fire(model.session)
focus()
pending.resolve(details(observation))
await tick()
assert.equal(find(en.quote), undefined)
assert.equal(model.calls.at(-1).input.sessionId, 'ses_b')
quote()
assert.equal(model.draft, preserved)
const oldPage = Promise.withResolvers()
model.nextReply = oldPage.promise
press(en.refresh)
model.session = { ...model.session, serverId: 'second', directory: '/test/other' }
model.route.Fire(model.session)
focus()
oldPage.resolve({ ...result({}), rows: [summary] })
await tick()
assert.equal(model.calls.at(-1).options.server, 'second')
assert.equal(model.calls.at(-1).options.directory, '/test/other')
assert.equal(find('Summary'), undefined)
model.nextReply = { ...result({}), overview: { ...overview, activity: [1] } }
press(en.refresh)
await tick()
assert.equal(find('chart'), undefined)
model.nextReply = { ...result({}), overview: { ...overview, scope: 'all' } }
press(en.refresh)
await tick()
assert.ok(find(en.all))
assert.equal(find('chart'), undefined)
model.nextReply = {
  ...result({}),
  state: 'offline',
  rows: [],
  overview: { ...overview, online: false },
}
press(en.refresh)
await tick()
assert.ok(find(en.offline))
assert.ok(find(en.stale))
assert.equal(find(en.empty), undefined)
model.nextReply = { ...result({}), state: 'failed', rows: [] }
press(en.refresh)
await tick()
assert.ok(find(en.failed))
model.nextReply = { ...result({}), rows: [] }
press(en.refresh)
await tick()
assert.ok(find(en.empty))
const other = windowFixture()
other.focus()
await tick()
assert.equal(timers.size, 2)
assert.ok(other.find('中文标题'))
assert.equal(find('中文标题'), undefined)
other.model.closed.Fire()
assert.equal(timers.size, 1)
const count = model.calls.length
model.visible = false
for (const timer of timers) {
  timers.delete(timer)
  timer()
}
assert.equal(timers.size, 0)
assert.equal(model.calls.length, count)
model.visible = true
focus()
await tick()
assert.equal(timers.size, 1)
const afterClose = Promise.withResolvers()
model.nextReply = afterClose.promise
press(en.refresh)
close()
afterClose.resolve(result({}))
await tick()
assert.equal(timers.size, 0)
model.closed.Fire()
assert.ok(model.calls.every(({ method }) => method === 'detail' || method === 'page'))
assert.equal(services.Composer.SetText, undefined)
process.stdout.write('PASS native GUI contract')
