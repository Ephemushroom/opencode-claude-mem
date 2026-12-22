import type { DetailResult, PageResult } from '../../gui/contract'
import { dirname, join, resolve } from 'node:path'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { serveRuntimePackage } from './runtime-package'
import { tmpdir } from 'node:os'

// No prompts, providers, launcher, shared service or official downloads. A missing
// version on the fixture Worker deliberately leaves capture off while reads work.
const root = await realpath(await mkdtemp(join(tmpdir(), 'memory-rpc-')))
const packed = process.argv[2] === 'packed'
const pkg = await serveRuntimePackage(root)
const work = join(root, 'alpha')
const other = join(root, 'beta')
const config = join(root, 'config', 'opencode')
await Promise.all([mkdir(work), mkdir(other), mkdir(config, { recursive: true })])
const plugins = [packed ? pkg.name : pathToFileURL(resolve(import.meta.dir, '../..')).href]
await writeFile(join(config, 'opencode.json'), JSON.stringify({ plugins }))

const data = [
  { id: 1, project: 'ALPHA', title: 'alpha title', narrative: 'alpha body' },
  { id: 2, project: 'old', merged_into_project: 'Alpha', title: 'merged' },
  { id: 3, project: 'beta', title: 'not for alpha', narrative: 'private body' },
  { id: 4, title: 'no proof' },
]
let writes = 0
const searches: string[] = []
const store = join(root, 'isolated-worker')
await mkdir(store)
const db = new Database(join(store, 'claude-mem.db'))
db.run(`CREATE TABLE sdk_sessions(memory_session_id TEXT, project TEXT, platform_source TEXT, cwd TEXT);
  CREATE TABLE observations(id INTEGER, memory_session_id TEXT, project TEXT);
  INSERT INTO observations VALUES (1,'m','alpha')`)
db.run("INSERT INTO sdk_sessions VALUES ('m','alpha','opencode',?)", [work])
db.close()
const worker = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(request) {
    const { pathname, searchParams } = new URL(request.url)
    if (request.method !== 'GET') {
      writes++
      return new Response(null, { status: 403 })
    }
    if (pathname === '/api/stats') {
      return Response.json({ database: { observations: 4 } })
    }
    if (pathname === '/api/search') {
      searches.push(searchParams.get('project') ?? '')
      return Response.json({
        observations: data.map((row) => ({
          ...row,
          memory_session_id: 'm',
          created_at_epoch: 1704067200000,
          platform_source: 'opencode',
        })),
      })
    }
    if (pathname === '/api/processing-status') {
      return Response.json({ queueDepth: 2 })
    }
    if (pathname === '/api/observations') {
      assert.ok(['alpha', 'beta'].includes(searchParams.get('project') ?? ''))
      return Response.json({ items: data })
    }
    if (pathname.startsWith('/api/observation/')) {
      return Response.json(data[Number(pathname.split('/').pop()) - 1])
    }
    return Response.json({ status: 'ok' })
  },
})
const reserved = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() })
const { origin } = reserved.url
await reserved.stop(true)
const env = {
  ...pkg.env,
  PATH: process.env.PATH,
  HOME: root,
  USERPROFILE: root,
  PWD: work,
  GIT_CEILING_DIRECTORIES: root,
  OPENCODE_PASSWORD: crypto.randomUUID(),
  XDG_CONFIG_HOME: join(root, 'config'),
  XDG_DATA_HOME: join(root, 'data'),
  XDG_CACHE_HOME: join(root, 'cache'),
  XDG_STATE_HOME: join(root, 'state'),
  OPENCODE_CONFIG_DIR: config,
  OPENCODE_CONFIG: join(config, 'opencode.json'),
  OPENCODE_DISABLE_PROJECT_CONFIG: '1',
  OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
  OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
  CLAUDE_MEM_DATA_DIR: join(root, 'isolated-worker'),
  CLAUDE_MEM_WORKER_HOST: '127.0.0.1',
  CLAUDE_MEM_WORKER_PORT: String(worker.port),
  CLAUDE_MEM_WORKER_AUTOSTART: 'false',
}
const child = Bun.spawn(
  ['opencode', 'serve', '--hostname', '127.0.0.1', '--port', reserved.url.port],
  {
    cwd: work,
    stdout: 'pipe',
    stderr: 'pipe',
    env,
  }
)
const logs = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
const headers = {
  'Content-Type': 'application/json',
  Authorization: `Basic ${btoa(`opencode:${env.OPENCODE_PASSWORD}`)}`,
}
async function call<T = unknown>(path: string, body?: object) {
  const answer = await fetch(`${origin}/api/${path}`, {
    headers,
    method: body ? 'POST' : 'GET',
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60000),
  })
  const value = await answer.json()
  assert.equal(answer.status, 200, JSON.stringify(value).slice(0, 500))
  return value as T
}
const id = 'opencode-claude-mem'
const location = new URLSearchParams({ 'location[directory]': work })
const rpc = async <T>(name: string, input: object) => {
  const result = await call<{ output: T }>(`rpc/${id}/${name}?${location}`, { input })
  return result.output
}
async function verifyBundle() {
  const { data: bundle } = await call<{ data: { directory: string; manifest: string } }>(
    `plugin/gui?id=${id}&${location}`
  )
  const folder = dirname(resolve(bundle.directory, bundle.manifest))
  const source = resolve(import.meta.dir, '../../gui')
  if (packed) {
    assert.ok(folder.startsWith(root), 'the packed copy must be in the fixture home')
  } else {
    assert.equal(folder, source)
  }
  const files = [
    'plugin.toml',
    'init.ts',
    'model.ts',
    'panel.ts',
    'locales/zh.json',
    'locales/en.json',
  ]
  await Promise.all(
    files.map(async (file) => {
      const expected = await Bun.file(join(source, file)).text()
      assert.equal(await Bun.file(join(folder, file)).text(), expected)
    })
  )
}
async function verifyPlugin() {
  const ready = Date.now() + 60000
  while (Date.now() < ready) {
    // oxlint-disable-next-line no-await-in-loop
    const list = await call<{ data: { id: string }[] }>(`plugin?${location}`)
    const matches = list.data.filter((p) => p.id === id)
    if (matches.length) {
      assert.equal(matches.length, 1)
      return verifyBundle()
    }
    // oxlint-disable-next-line no-await-in-loop
    await Bun.sleep(200)
  }
  assert.fail('Server did not register the Memory plugin')
}
try {
  const deadline = Date.now() + 30000
  while (Date.now() < deadline && child.exitCode === null) {
    // oxlint-disable-next-line no-await-in-loop
    const info = await fetch(`${origin}/api/info`, { headers }).catch(() => null)
    if (info?.ok) {
      break
    }
    // oxlint-disable-next-line no-await-in-loop
    await Bun.sleep(100)
  }
  const session = await call<{ data: { id: string } }>('session', { location: { directory: work } })
  const second = await call<{ data: { id: string } }>('session', { location: { directory: other } })
  await verifyPlugin()
  const base = { sessionId: session.data.id, kind: 'observation' }
  const view = await rpc<{ token: string; project: string }>('scopePreview', {
    sessionId: base.sessionId,
  })
  assert.equal(view.project, 'alpha')
  assert.deepEqual(await rpc('scopePreview', { sessionId: second.data.id }), {
    state: 'unavailable',
  })
  const read = { sessionId: base.sessionId, token: view.token, query: 'why', mode: 'project' }
  const index = await rpc<{ rows: { id: number }[] }>('scopeSearch', read)
  assert.deepEqual(
    index.rows.map((row) => row.id),
    [1]
  )
  assert.deepEqual(await rpc('scopeSearch', read), { state: 'unavailable' })
  assert.deepEqual(searches, ['alpha'])
  const result = await rpc<PageResult>('page', { ...base, offset: 0 })
  assert.equal(result.state, 'ready', JSON.stringify(result))
  assert.deepEqual(
    result.rows.map((row) => row.id),
    [1, 2]
  )
  assert.equal(result.overview.capture, 'off')
  assert.equal(result.overview.queue, 2)
  assert.equal(result.overview.scope, 'all')
  assert.equal(result.overview.sessions, null)
  assert.equal(result.overview.activity, null)
  const detail = await rpc<DetailResult>('detail', { ...base, id: 1 })
  assert.equal(detail.state, 'ready')
  assert.equal(detail.detail.sections[0]?.text, 'alpha body')
  assert.deepEqual(await rpc('detail', { ...base, id: 3 }), { state: 'unavailable' })
  assert.deepEqual(await rpc('detail', { ...base, id: 4 }), { state: 'unavailable' })
  assert.deepEqual(await rpc('detail', { ...base, sessionId: second.data.id, id: 1 }), {
    state: 'unavailable',
  })
  // 2.6.4 strips extra properties before the handler. They cannot widen its scope.
  assert.deepEqual(await rpc('detail', { ...base, id: 3, project: 'beta' }), {
    state: 'unavailable',
  })
  location.set('location[directory]', other)
  await verifyPlugin()
  const beta = { ...base, sessionId: second.data.id }
  const otherPage = await rpc<PageResult>('page', { ...beta, offset: 0 })
  assert.equal(otherPage.state, 'ready')
  assert.deepEqual(
    otherPage.rows.map((row) => row.id),
    [3]
  )
  assert.deepEqual(await rpc('detail', { ...beta, id: 2 }), { state: 'unavailable' })
  const reload = await fetch(`${origin}/api/location/reload`, { method: 'POST', headers })
  assert.equal(reload.status, 204)
  location.set('location[directory]', work)
  await verifyPlugin()
  assert.deepEqual(await rpc('detail', { ...base, id: 1 }), detail)
  assert.equal(writes, 0)
  process.stdout.write(
    `${JSON.stringify({ passed: true, packed, id, alpha: [1, 2], beta: [3], searches, reload: true, writes })}\n`
  )
} finally {
  child.kill()
  await child.exited
  const [, stderr] = await logs
  if (stderr) {
    process.stderr.write(stderr.slice(-800))
  }
  await worker.stop(true)
  await pkg.close()
  if (process.env.MEM_FIXTURE_KEEP === '1') {
    process.stdout.write(`Kept ${root}\n`)
  } else {
    await rm(root, { recursive: true, force: true })
  }
}
