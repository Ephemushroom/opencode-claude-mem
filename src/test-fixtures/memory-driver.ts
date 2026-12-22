import type { DetailResult, PageResult } from '../../gui/contract'
import { join, resolve } from 'node:path'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'

const root = mkdtempSync(join(tmpdir(), 'memory-driver-'))
const directory = join(root, 'alpha')
mkdirSync(directory)
const data = [
  {
    id: 9,
    title: 'one',
    project: 'AlPhA',
    type: 'feature',
    files_read: '["one.ts"]',
    files_modified: ['a.ts'],
    facts: '["fact"]',
    narrative: 'body',
    tool_input: 'forbidden',
  },
  {
    id: 8,
    title: 'two',
    project: 'beta',
    merged_into_project: 'alpha',
    narrative: 'b'.repeat(70000),
  },
  { id: 7, title: 'forbidden', project: 'beta' },
  { id: 6, title: 'forbidden' },
  { id: 5, title: 'forbidden', project: 'alpha ' },
  { id: 4, title: 'forbidden', project: 'alpha/child' },
]
const summary = {
  id: 2,
  request: 'session',
  learned: '<item>reading</item><item>notes</item>',
  files_edited: ['doc.md'],
  project: 'legacy',
  merged_into_project: 'ALPHA',
  branch: 'test',
}
let online = true
let broken = false
let slow = false
const started = Promise.withResolvers<void>()
const release = Promise.withResolvers<void>()
const requests: string[] = []
const worker = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const { pathname, searchParams } = new URL(request.url)
    requests.push(pathname)
    assert.equal(request.method, 'GET')
    if (!online) {
      return new Response(null, { status: 503 })
    }
    if (pathname === '/api/health') {
      return Response.json({ status: 'ok' })
    }
    assert.equal(request.headers.get('x-claude-mem-token'), 'fixture')
    if (pathname === '/api/stats') {
      return Response.json({ database: { observations: 100, summaries: -1, sessions: 'x' } })
    }
    if (pathname === '/api/processing-status') {
      return Response.json({ queueDepth: 0, isProcessing: true })
    }
    if (pathname === '/api/observations' || pathname === '/api/summaries') {
      assert.equal(searchParams.get('project'), 'alpha')
      assert.equal(searchParams.get('limit'), '20')
      if (broken) {
        return Response.json({ items: null })
      }
      if (pathname === '/api/summaries') {
        return Response.json({ items: [summary] })
      }
      const offset = Number(searchParams.get('offset'))
      return Response.json({ items: offset ? [] : data, offset, hasMore: offset === 0 })
    }
    if (pathname === '/api/session/2') {
      return Response.json(summary)
    }
    if (slow) {
      started.resolve()
      await release.promise
    }
    const id = Number(pathname.split('/').pop())
    return Response.json(data.find((row) => row.id === id) ?? data[0])
  },
})
Object.assign(process.env, {
  HOME: root,
  XDG_CACHE_HOME: root,
  CLAUDE_MEM_DATA_DIR: root,
  GIT_CEILING_DIRECTORIES: root,
  CLAUDE_MEM_WORKER_AUTOSTART: 'false',
  CLAUDE_MEM_WORK_STATE_ENABLED: 'true',
  CLAUDE_MEM_WORKER_URL: '',
  CLAUDE_MEM_WORKER_HOST: '127.0.0.1',
  CLAUDE_MEM_WORKER_PORT: String(worker.port),
  CLAUDE_MEM_PROJECT_ENVIRONMENTS: '[]',
})
writeFileSync(
  join(root, 'settings.json'),
  JSON.stringify({ CLAUDE_MEM_LOCAL_API_TOKEN: 'fixture' })
)
const db = new Database(join(root, 'claude-mem.db'))
db.run('CREATE TABLE observations (project TEXT, merged_into_project TEXT)')
db.run('CREATE TABLE session_summaries (project TEXT, merged_into_project TEXT)')
db.run('CREATE TABLE sdk_sessions (project TEXT)')
db.run("INSERT INTO observations VALUES ('alpha', NULL), ('other', 'alpha'), ('beta', NULL)")
db.run("INSERT INTO session_summaries VALUES ('old', 'alpha')")
db.close()
const { default: plugin } = await import(pathToFileURL(resolve('dist/server.js')).href)
const context = { signal: new AbortController().signal }
type Handler<T> = (input: object, ctx: typeof context) => Promise<T>
interface Methods {
  page: Handler<PageResult>
  detail: Handler<DetailResult>
}
let registered: Methods | undefined = undefined
let released = 0
let location = directory
const ctx = {
  location: { directory },
  options: { mcp: true },
  plugin: { list: () => [{ id: 'claude-mem', state: { status: 'active' } }] },
  session: { get: () => ({ id: 'session', location: { directory: location } }) },
  rpc: {
    register(def: { id: string }, handlers: Methods) {
      assert.equal(def.id, 'opencode-claude-mem')
      registered = handlers
      return { dispose: () => released++ }
    },
  },
}
const setup = async () => {
  const dispose = await plugin.setup(ctx)
  assert.ok(registered)
  return { dispose, page: registered.page, detail: registered.detail }
}
try {
  const { dispose, page, detail } = await setup()
  const obs = { sessionId: 'session', kind: 'observation' }
  const list = await page({ ...obs, offset: 0 }, context)
  assert.equal(list.state, 'ready')
  assert.equal(list.omitted, true)
  assert.deepEqual(
    list.rows.map((row) => row.id),
    [9, 8]
  )
  assert.equal(list.next, 6)
  assert.equal(JSON.stringify(list).includes('forbidden'), false)
  assert.deepEqual(list.rows[0].files, ['one.ts', 'a.ts'])
  assert.deepEqual(list.overview, {
    project: 'alpha',
    scope: 'project',
    observations: 2,
    summaries: 1,
    sessions: 0,
    online: true,
    processing: true,
    queue: 0,
    activity: null,
    capture: 'on',
  })
  const next = await page({ ...obs, offset: list.next }, context)
  assert.equal(next.state, 'ready')
  assert.deepEqual(next.rows, [])
  assert.equal(next.next, null)
  const first = await detail({ ...obs, id: 9 }, context)
  assert.equal(first.state, 'ready')
  assert.equal(JSON.stringify(first).includes('forbidden'), false)
  assert.deepEqual(
    first.detail.sections.map((part) => part.text),
    ['body', 'fact', 'one.ts', 'a.ts']
  )
  const merged = await detail({ ...obs, id: 8 }, context)
  assert.equal(merged.state, 'ready')
  assert.equal(merged.detail.truncated, true)
  assert.equal(merged.detail.sections[0].text.length, 64000)
  const session = { ...obs, kind: 'summary' }
  const summaries = await page({ ...session, offset: 0 }, context)
  assert.equal(summaries.state, 'ready')
  assert.equal(summaries.rows[0].title, 'session')
  const second = await detail({ ...session, id: 2 }, context)
  assert.equal(second.state, 'ready')
  assert.equal(second.detail.sections[0].text, 'reading\nnotes')
  assert.equal(second.detail.branch, 'test')
  await Promise.all(
    [7, 6, 5, 4, 999].map(async (id) => {
      assert.deepEqual(await detail({ ...obs, id }, context), { state: 'unavailable' })
    })
  )
  const count = requests.length
  const invalid = [
    { ...obs, id: 1.5 },
    { ...obs, id: '9' },
    { ...obs, id: 9, project: 'beta' },
    { ...obs, id: 9, sessionId: 'wrong' },
    { ...obs, id: 9, kind: 'tool' },
  ]
  await Promise.all(
    invalid.map(async (input) => {
      assert.deepEqual(await detail(input, context), { state: 'unavailable' })
    })
  )
  assert.deepEqual(await page({ ...obs, offset: 10001 }, context), { state: 'unavailable' })
  assert.equal(requests.length, count)
  broken = true
  const failed = await page({ ...obs, offset: 0 }, context)
  assert.equal(failed.state, 'failed')
  online = false
  const offline = await page({ ...obs, offset: 0 }, context)
  assert.equal(offline.state, 'offline')
  assert.deepEqual(await detail({ ...obs, id: 9 }, context), { state: 'offline' })
  online = true
  slow = true
  const pending = detail({ ...obs, id: 9 }, context)
  await started.promise
  location = join(root, 'beta')
  release.resolve()
  assert.deepEqual(await pending, { state: 'unavailable' })
  await dispose()
  await dispose()
  assert.equal(released, 1)
  // A host with no RPC domain still gets the complete server tool registration.
  const tools: string[] = []
  const cleanup = await plugin.setup({
    ...ctx,
    options: {},
    rpc: undefined,
    tool: {
      transform(add: (editor: object) => void) {
        add({ namespace: () => {}, add: (tool: { name: string }) => tools.push(tool.name) })
        return { dispose: () => {} }
      },
    },
  })
  assert.equal(tools.length, 15)
  assert.equal(new Set(tools).size, tools.length)
  assert.ok(tools.includes('transcript_evidence'))
  assert.ok(tools.includes('advanced_search'))
  assert.ok(tools.includes('scoped_recall'))
  assert.ok(tools.includes('handoff_save'))
  await cleanup()
  process.stdout.write('PASS memory RPC')
} finally {
  await worker.stop(true)
  rmSync(root, { recursive: true, force: true })
}
