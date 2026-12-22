import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runtimeConfig } from './runtime-config'
import { serveRuntimePackage } from './runtime-package'
import { statusKey } from '../capture-status'
import { tmpdir } from 'node:os'

// Manual end-to-end check of the server part: the installed `opencode`, the packed package
// under its bare npm name, a fake Worker and model, and the real `claude-mem` release
// downloaded through the fixture registry. Nothing here touches the user's config, cache
// or memory database. Scenarios:
//   (default)  cold start downloads the official files; the warm start captures with them
//   policy     synthetic same-process resolver, real official capture and context hooks
//   recall     synthetic selection and form answer, real Code Mode and model boundary
//   handoff    synthetic candidate, real two-field consent; withhold remote consent
//   advanced   local project pages without Iolaus, including final model context
//   mcp        `options.mcp` registers claude-mem's MCP server instead of the tools
//   start      no Worker on the port: the launcher is run and the Worker is awaited
//   standalone the official plugin also sits in plugins/claude-mem.js: it is not loaded twice
// The `start` scenario writes a POSIX shell launcher, so it runs on macOS and Linux only.
const scenario = process.argv[2] ?? 'capture'
const CLAUDE_MEM_VERSION = process.env.MEM_FIXTURE_CLAUDE_MEM_VERSION ?? '15.18.3'
// OpenCode 2.3 offers plugin tools through Code Mode: one catalog entry per namespace,
// called as `tools.<namespace>.<name>` inside the `execute` tool. Pinned tools are always
// listed; the rest of a namespace is found through the catalog's search.
// 2.6.4 shows a namespace description instead of a count, and a short description
// instead of a full signature for unpinned official tools. Count each listing once.
const OWN_NAMESPACE = /- claude_mem (?:\(1[1234] tools|\/\/ claude-mem memory)/g
const PINNED_TOOLS = ['save_memory', 'work_state_write', 'work_state_read'].map(
  (name) => new RegExp(`tools\\.claude_mem\\.${name}\\(`, 'g')
)
const OFFICIAL_TOOLS = ['search', 'timeline', 'get_observations'].map(
  (name) => new RegExp(`tools\\.claude_mem_${name}(?:\\(| //)`, 'g')
)

// Resolved: OpenCode reports the checkout by its real path (macOS /var is a symlink).
const root = await realpath(await mkdtemp(join(tmpdir(), 'mem-server-runtime-')))
const pkg = await serveRuntimePackage(root)
const config = join(root, 'config', 'opencode')
const work = join(root, 'runtime-project')
const cache = join(root, 'cache', 'opencode-claude-mem')
const officialPlugin = join(cache, 'official', CLAUDE_MEM_VERSION, 'opencode-plugin.mjs')
await mkdir(config, { recursive: true })
await mkdir(work)
await mkdir(join(root, '.claude-mem'))
await writeFile(join(work, 'history.txt'), 'runtime-file-bytes')

interface Run {
  /** Each main request as sent to the model: its direct tools and its Code Mode catalog. */
  readonly requests: string[]
  readonly posts: { path: string; body: Record<string, unknown> }[]
  readonly gets: string[]
  injected: boolean
}
let run: Run = { requests: [], posts: [], gets: [], injected: false }
// Holds the first model reply until this resolves: a one-shot `opencode run` would
// otherwise finish before a cold start's download does.
let beforeFirstReply: () => Promise<void> = () => Promise.resolve()

// The status file of the running server part for this checkout; `{}` when there is none.
async function status(): Promise<{ state?: string; message?: string }> {
  try {
    const folder = join(cache, 'status')
    const files = await readdir(folder)
    const name = files.find((file) => file.startsWith(statusKey(work)) && file.endsWith('.json'))
    return name ? JSON.parse(await readFile(join(folder, name), 'utf8')) : {}
  } catch {
    return {}
  }
}

async function waitFor(what: string, done: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop
    if (await done()) {
      return
    }
    // eslint-disable-next-line no-await-in-loop
    await Bun.sleep(100)
  }
  throw new Error(`Timed out waiting for ${what}`)
}

// The scripted model: two of this package's tools through Code Mode, then a built-in.
const searches: string[] = []
const sources = ['runtime-project', 'alpha', 'beta', 'charlie']
let modelStart = 0
let elapsed = 0
const advancedScript = [
  {
    name: 'execute',
    input: {
      code: `
    const args = {query:'decision',platform:'opencode',kind:'observation',start:'2024-01-01',end:'2024-01-01',limit:1}
    const page = async input => {
      const result = await tools.claude_mem.advanced_search(input)
      return typeof result === 'string' ? JSON.parse(result) : result
    }
    const first = await page(args)
    const second = await page({...args,cursor:first.cursor})
    const evidence = await tools.claude_mem.transcript_evidence({hit:first.rows[0].hit})
    return [first,second,evidence]`,
    },
  },
]
const SCRIPT: readonly { name: string; input: object }[] =
  scenario === 'recall' || scenario === 'handoff'
    ? [
        {
          name: 'execute',
          input: {
            code:
              scenario === 'handoff'
                ? `return await tools.claude_mem.handoff_save({runID:"run_fixture",generation:1,decisionID:"final",revision:"${'a'.repeat(64)}",target:"A"})`
                : 'return await tools.claude_mem.scoped_recall({mode:"project",query:"decision"})',
          },
        },
      ]
    : [
        {
          name: 'execute',
          input: {
            code: 'return await tools.claude_mem.work_state_write({ list: "fixture", fields: { task: "ship", status: "todo" } })',
          },
        },
        {
          name: 'execute',
          input: {
            code: 'return await tools.claude_mem.save_memory({ text: "fixture-manual-memory", title: "Fixture note" })',
          },
        },
        { name: 'read', input: { path: join(work, 'history.txt') } },
      ]

async function handle(request: Request): Promise<Response> {
  const url = new URL(request.url)
  if (url.pathname.endsWith('/chat/completions')) {
    const body = (await request.json()) as {
      stream?: boolean
      tools?: { function: { name: string } }[]
      messages: unknown
    }
    const names = (body.tools ?? []).map((tool) => tool.function.name)
    // The title request carries no tools; only the session's own requests follow the script.
    const main = names.length > 0
    if (main) {
      if (run.requests.length === 0) {
        await beforeFirstReply()
      }
      const text = JSON.stringify(body)
      run.requests.push(text)
      if (run.requests.length === 1) {
        modelStart = performance.now()
      } else {
        elapsed = Math.round(performance.now() - modelStart)
      }
      run.injected ||= text.includes('fixture-runtime-memory')
    }
    const script = scenario === 'advanced' ? advancedScript : SCRIPT
    const step = main ? script[run.requests.length - 1] : undefined
    const call =
      step && names.includes(step.name)
        ? { name: step.name, arguments: JSON.stringify(step.input) }
        : undefined
    const id = `fixture-call-${run.requests.length}`
    const finish = call ? 'tool_calls' : 'stop'
    const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
    if (!body.stream) {
      const message = call
        ? {
            role: 'assistant',
            content: null,
            tool_calls: [{ id, type: 'function', function: call }],
          }
        : { role: 'assistant', content: 'fixture-runtime-complete' }
      return Response.json({
        id: 'fixture',
        object: 'chat.completion',
        created: 1,
        model: 'model',
        choices: [{ index: 0, message, finish_reason: finish }],
        usage,
      })
    }
    const delta = call
      ? { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: call }] }
      : { role: 'assistant', content: 'fixture-runtime-complete' }
    const chunk = (payload: object) =>
      `data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'model', ...payload })}\n\n`
    return new Response(
      [
        chunk({ choices: [{ index: 0, delta, finish_reason: null }] }),
        chunk({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage }),
        'data: [DONE]\n\n',
      ].join(''),
      { headers: { 'Content-Type': 'text/event-stream' } }
    )
  }
  if (request.method === 'POST') {
    const value: unknown = await request.json().catch(() => ({}))
    assert.ok(value && typeof value === 'object')
    run.posts.push({ path: url.pathname, body: Object.fromEntries(Object.entries(value)) })
    if (url.pathname === '/api/context/semantic') {
      return Response.json({ context: 'fixture-semantic-memory' })
    }
    if (url.pathname === '/api/work-state/entries') {
      return new Response('Saved to "fixture". Still open: ship')
    }
    if (url.pathname === '/api/memory/save') {
      return Response.json({
        success: true,
        id: 2,
        title: 'Fixture note',
        project: 'runtime-project',
      })
    }
    return Response.json({ status: 'ok', sessionDbId: 1, promptNumber: 1 })
  }
  run.gets.push(url.pathname)
  if (url.pathname === '/api/search' && scenario === 'recall') {
    const key = url.searchParams.get('project') ?? ''
    searches.push(key)
    const rows = sources.map((project, i) => ({
      project,
      memory_session_id: project,
      id: i + 1,
      title: i === 3 ? 'C-bait' : `lead-${project}`,
      score: i * 100,
      narrative: 'forbidden-body',
      platform_source: 'opencode',
      created_at_epoch: 1704067200000,
    }))
    const row = rows.find((r) => r.project === key)
    return Response.json({ observations: [rows[3], row, row] })
  }
  if (url.pathname === '/api/health') {
    return Response.json({
      status: 'ok',
      version: CLAUDE_MEM_VERSION,
      initialized: true,
      mcpReady: true,
    })
  }
  if (url.pathname === '/api/context/inject') {
    return new Response('fixture-runtime-memory')
  }
  return Response.json({ status: 'ok' })
}

// `start` begins with the port closed; the launcher's log is the signal to open it.
let server: ReturnType<typeof Bun.serve> | undefined = undefined
function listen(port: number): ReturnType<typeof Bun.serve> {
  server = Bun.serve({ hostname: '127.0.0.1', port, fetch: handle })
  return server
}
const reserved = listen(0)
const {
  port,
  url: { origin },
} = reserved
assert.ok(port, 'the fixture Worker must have a port')
if (scenario === 'start') {
  await reserved.stop(true)
  server = undefined
}
await writeFile(
  join(root, '.claude-mem', 'settings.json'),
  JSON.stringify({
    CLAUDE_MEM_WORKER_HOST: '127.0.0.1',
    CLAUDE_MEM_WORKER_PORT: String(port),
    CLAUDE_MEM_SEMANTIC_INJECT: String(scenario === 'policy'),
  })
)

async function recallSession(binary: string, env: Record<string, string | undefined>) {
  const socket = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() })
  const { url } = socket
  await socket.stop(true)
  const password = crypto.randomUUID()
  const child = Bun.spawn([binary, 'serve', '--hostname', '127.0.0.1', '--port', url.port], {
    cwd: work,
    env: { ...env, OPENCODE_PASSWORD: password },
    stdout: 'ignore',
    stderr: 'inherit',
  })
  async function api(path: string, body?: object) {
    const response = await fetch(`${url}api/${path}`, {
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Basic ${btoa(`opencode:${password}`)}`,
      },
      method: body ? 'POST' : 'GET',
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(60000),
    })
    const text = await response.text()
    assert.ok(response.ok, text.slice(-500))
    return text ? JSON.parse(text).data : null
  }
  try {
    await waitFor('serve', () =>
      api('info').then(
        () => true,
        () => false
      )
    )
    const { id } = await api('session', { agent: 'build', location: { directory: work } })
    await api(`session/${id}/prompt`, { text: 'fixture-runtime-prompt', delivery: 'queue' })
    const forms = `session/${id}/form`
    await waitFor('consent', async () => {
      assert.ok(
        run.requests.length < 2,
        JSON.stringify(JSON.parse(run.requests.at(-1) ?? '{}').messages)?.slice(-500)
      )
      const [form] = await api(forms)
      if (!form) {
        return false
      }
      assert.ok(JSON.stringify(form).includes('费用'))
      assert.equal(searches.length, 0)
      if (scenario === 'handoff') {
        assert.match(JSON.stringify(form), /local-only-decision/)
        assert.match(JSON.stringify(form), /alpha/)
        assert.equal(posted('/api/memory/save').length, 0)
      }
      await api(`${forms}/${form.id}/reply`, {
        answer: scenario === 'handoff' ? { allow: true, remote: false } : { allow: true },
      })
      return true
    })
    await api(`experimental/session/${id}/wait`, {})
    return ''
  } finally {
    child.kill()
    await child.exited
  }
}

async function opencode(
  plugins: Parameters<typeof runtimeConfig>[1],
  denyAdvanced = false
): Promise<string> {
  run = { requests: [], posts: [], gets: [], injected: false }
  const runtime = runtimeConfig('v2', plugins, origin)
  if (denyAdvanced && 'permissions' in runtime.config) {
    runtime.config.permissions.push({
      action: 'claude_mem_advanced_search',
      resource: '*',
      effect: 'deny',
    })
  }
  await writeFile(join(config, 'opencode.json'), JSON.stringify(runtime.config))
  const binary = Bun.which(runtime.binary)
  assert.ok(binary, `${runtime.binary} must be installed for manual runtime QA`)
  const env: Record<string, string | undefined> = {
    ...process.env,
    ...pkg.env,
    HOME: root,
    USERPROFILE: root,
    // OpenCode takes the session's checkout from PWD; a spawn `cwd` alone leaves the
    // parent's value in place.
    PWD: work,
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_DATA_HOME: join(root, 'data'),
    XDG_CACHE_HOME: join(root, 'cache'),
    XDG_STATE_HOME: join(root, 'state'),
    OPENCODE_CONFIG_DIR: config,
    OPENCODE_CONFIG: join(config, 'opencode.json'),
    OPENCODE_CONFIG_CONTENT: '{}',
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
    OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
    OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: '1',
    CLAUDE_MEM_DATA_DIR: join(root, '.claude-mem'),
    CLAUDE_MEM_WORKER_HOST: '127.0.0.1',
    CLAUDE_MEM_WORKER_PORT: String(port),
  }
  // Inherited when this fixture runs inside an OpenCode session: direct tool calls keep
  // the scripted model simple, and the session id must not leak into the child.
  delete env.OPENCODE_EXPERIMENTAL_CODE_MODE
  delete env.OPENCODE_SESSION_ID
  if (scenario === 'recall' || scenario === 'handoff') {
    return recallSession(binary, env)
  }
  const child = Bun.spawn([binary, ...runtime.args, 'fixture-runtime-prompt'], {
    cwd: work,
    stdout: 'pipe',
    stderr: 'pipe',
    env,
  })
  const timeout = setTimeout(() => child.kill(), 150_000)
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    assert.equal(code, 0, stderr.slice(-3000))
    assert.ok(stdout.includes('fixture-runtime-complete'), stdout.slice(-2000))
    assert.ok(!stderr.includes('failed to load plugin'), stderr.slice(-3000))
    return stderr
  } finally {
    clearTimeout(timeout)
  }
}

const posted = (path: string) => run.posts.filter((post) => post.path === path)
const firstRequest = () => run.requests[0] ?? ''

try {
  if (scenario === 'capture') {
    // Cold: nothing on disk. The session's tools work at once; capture begins when the
    // official plugin for the Worker's version has been downloaded and verified.
    beforeFirstReply = () =>
      waitFor('the official files', async () => {
        const { state } = await status()
        return existsSync(officialPlugin) && state === 'ok'
      })
    await opencode([pkg.name])
    for (const tool of [OWN_NAMESPACE, ...PINNED_TOOLS]) {
      assert.equal(firstRequest().match(tool)?.length, 1, `cold start must offer ${tool} once`)
    }
    assert.deepEqual(posted('/api/work-state/entries')[0]?.body, {
      cwd: work,
      list: 'fixture',
      fields: { task: 'ship', status: 'todo' },
    })
    assert.deepEqual(posted('/api/memory/save')[0]?.body, {
      text: 'fixture-manual-memory',
      title: 'Fixture note',
      cwd: work,
    })
    assert.ok(
      pkg.paths.includes(`/claude-mem/${CLAUDE_MEM_VERSION}`),
      'cold start asks the registry'
    )
    assert.ok(
      posted('/api/sessions/observations').length > 0,
      'tools after the download are captured'
    )
    const cold = { observations: posted('/api/sessions/observations').length }

    // Warm: the files are on disk, so the whole session is captured and nothing is fetched.
    beforeFirstReply = () => Promise.resolve()
    const registryRequests = pkg.paths.length
    await opencode([pkg.name])
    for (const tool of [OWN_NAMESPACE, ...PINNED_TOOLS, ...OFFICIAL_TOOLS]) {
      assert.equal(firstRequest().match(tool)?.length, 1, `${tool} is offered once`)
    }
    assert.equal(posted('/api/sessions/init').length, 1, 'the prompt is recorded once')
    assert.equal(posted('/api/sessions/init')[0]?.body['cwd'], work)
    assert.ok(run.injected, 'memory context reaches the model')
    // Code Mode reports a call twice: the outer `execute` and the tool it ran. A second
    // copy of the official plugin would show up as a repeated `Read`.
    assert.deepEqual(
      posted('/api/sessions/observations')
        .map((post) => String(post.body['tool_name']))
        .toSorted(),
      ['Read', 'claude_mem_save_memory', 'claude_mem_work_state_write', 'execute', 'execute'],
      'each tool call is recorded once'
    )
    assert.equal(posted('/api/sessions/summarize').length, 1)
    assert.ok(
      !pkg.paths.slice(registryRequests).some((path) => path.startsWith('/claude-mem')),
      'a warm start downloads nothing'
    )
    // The status belongs to a running server part: it is removed when OpenCode exits.
    assert.deepEqual(await status(), {}, 'no status is left behind')
    process.stdout.write(
      `${JSON.stringify({ passed: true, scenario, claudeMem: CLAUDE_MEM_VERSION, cold, warm: { observations: posted('/api/sessions/observations').length, injected: run.injected } })}\n`
    )
  } else if (scenario === 'advanced') {
    const db = new Database(join(root, '.claude-mem', 'claude-mem.db'))
    db.run(`CREATE TABLE sdk_sessions(id INTEGER, memory_session_id TEXT, project TEXT, platform_source TEXT, cwd TEXT);
      CREATE TABLE observations(id INTEGER, memory_session_id TEXT, project TEXT, created_at_epoch INTEGER, title TEXT, narrative TEXT);
      INSERT INTO observations VALUES (1,'m','runtime-project',1704067200000,'decision first-hit','forbidden-body'),
        (2,'m','runtime-project',1704067200000,'decision second-hit','forbidden-body'),
        (3,'m','charlie',1704067200000,'decision C-bait','forbidden-body');
      ALTER TABLE observations ADD COLUMN prompt_number INTEGER DEFAULT 7`)
    db.run("INSERT INTO sdk_sessions VALUES (1,'m','runtime-project','opencode',?)", [work])
    db.run("ALTER TABLE sdk_sessions ADD COLUMN content_session_id TEXT DEFAULT 'runtime'")
    db.close()
    // The local index can answer before the cold download finishes. Keep this host
    // alive until the next (permission-denied) run can load all three official tools.
    beforeFirstReply = () =>
      waitFor('the official files', async () => {
        const { state } = await status()
        return existsSync(officialPlugin) && state === 'ok'
      })
    await opencode([pkg.name])
    beforeFirstReply = () => Promise.resolve()
    const final = run.requests.at(-1) ?? ''
    assert.equal(
      final.match(/second-hit/g)?.length,
      1,
      JSON.stringify(JSON.parse(final).messages).slice(-700)
    )
    assert.equal(final.match(/first-hit/g)?.length, 1)
    assert.ok(final.indexOf('second-hit') < final.indexOf('first-hit'))
    assert.doesNotMatch(final, /C-bait|forbidden-body/)
    assert.match(JSON.stringify(JSON.parse(final).messages), /Unavailable: select a fresh/)
    assert.equal(posted('/api/transcript/turn').length, 0)
    assert.doesNotMatch(JSON.stringify(run.posts), /forbidden-body|不要提交/)
    assert.equal(run.gets.includes('/api/search'), false)
    assert.equal(posted('/api/memory/save').length, 0)
    process.stdout.write(
      `${JSON.stringify({ scenario, version: CLAUDE_MEM_VERSION, pages: 2, duplicates: 0, addedChars: final.length - firstRequest().length, elapsed })}\n`
    )
    await opencode([pkg.name], true)
    const blocked = run.requests.at(-1) ?? ''
    assert.doesNotMatch(
      JSON.stringify(JSON.parse(blocked).messages).slice(-700),
      /first-hit|second-hit/
    )
    assert.match(
      JSON.stringify(JSON.parse(blocked).messages).slice(-700),
      /Unknown tool|denied|permission/i
    )
    for (const tool of OFFICIAL_TOOLS) {
      assert.equal(firstRequest().match(tool)?.length, 1)
    }
    process.stdout.write('advanced: deny enforced, three official tools offered once\n')
  } else if (scenario === 'recall' || scenario === 'handoff') {
    const db = new Database(join(root, '.claude-mem', 'claude-mem.db'))
    db.run(`CREATE TABLE sdk_sessions(memory_session_id TEXT, project TEXT, platform_source TEXT, cwd TEXT);
      CREATE TABLE observations(id INTEGER, memory_session_id TEXT, project TEXT)`)
    const projects = sources.map((project, i) => {
      const directory = join(root, project)
      db.run("INSERT INTO sdk_sessions VALUES (?,?,'opencode',?)", [project, project, directory])
      db.run('INSERT INTO observations VALUES (?,?,?)', [i + 1, project, project])
      return { directory, alias: ['', 'A', 'B', 'C'][i] || undefined }
    })
    if (scenario === 'handoff') {
      db.run(`ALTER TABLE sdk_sessions ADD COLUMN id INTEGER DEFAULT 1;
        ALTER TABLE observations ADD COLUMN created_at_epoch INTEGER DEFAULT 1704067200000;
        ALTER TABLE observations ADD COLUMN title TEXT DEFAULT 'local';
        ALTER TABLE observations ADD COLUMN metadata TEXT;
        ALTER TABLE observations ADD COLUMN narrative TEXT`)
    }
    db.close()
    await Promise.all(projects.slice(1).map((p) => mkdir(p.directory)))
    const folder = join(root, 'selection')
    await mkdir(folder)
    await writeFile(
      join(folder, 'server.js'),
      `export default { id: 'fixture-selection', setup(ctx) {
      const projects = ${JSON.stringify(projects.slice(0, 3))}
      const expiresAt = Date.now() + 120000
      const selections = globalThis[Symbol.for('opencode.home-memory-scope.v1')] ??= new Set()
      const policies = globalThis[Symbol.for('opencode.session-memory-policy.v1')] ??= new Set()
      const select = r => r.directory === projects[0].directory && r.sessionID && r.agent && r.messageID ? { ok:true, projects, expiresAt } : undefined
      const policy = () => 'inherit'
      selections.add(select)
      policies.add(policy)
      const drafts=globalThis[Symbol.for('opencode.flow-handoff.v1')] ??= new Set()
      const draft=()=>({ok:true,candidate:{version:1,runID:'run_fixture',generation:1,decisionID:'final',revision:'a'.repeat(64),findings:{decision:'local-only-decision'},sources:[{nodeID:'build',generation:1,attempt:1,project:'A',branch:'unverified',verification:'verified',checksPassed:['test']}],reviews:[],review:'unverified',deployment:'unverified',merge:'unverified',implementation:'unverified'}})
      if(${scenario === 'handoff'}) drafts.add(draft)
      return () => { selections.delete(select); policies.delete(policy); drafts.delete(draft) }
    } }`
    )
    const producer = pathToFileURL(folder).href
    for (const plugins of [
      [producer, pkg.name],
      [pkg.name, producer],
    ]) {
      searches.length = 0
      // eslint-disable-next-line no-await-in-loop
      await opencode(plugins)
      const final = run.requests.at(-1) ?? ''
      if (scenario === 'handoff') {
        assert.match(final, /cancelled/)
        assert.doesNotMatch(final, /local-only-decision/)
        assert.equal(posted('/api/memory/save').length, 0)
        process.stdout.write(
          'handoff: real host withheld remote consent, no save or draft in model context\n'
        )
      } else {
        assert.deepEqual(
          searches.toSorted(),
          ['alpha', 'beta', 'runtime-project'],
          JSON.stringify(JSON.parse(final).messages).slice(-1200)
        )
        assert.ok(!final.includes('C-bait') && !final.includes('forbidden-body'))
        assert.equal(final.match(/lead-/g)?.length, 3)
        assert.equal(firstRequest().includes('lead-'), false)
        assert.equal(posted('/api/memory/save').length, 0)
        process.stdout.write(
          `${JSON.stringify({ scenario, producerFirst: plugins[0] === producer, searches, C: 0, addedChars: final.length - firstRequest().length, elapsed })}\n`
        )
      }
    }
  } else if (scenario === 'policy') {
    // Warm the verified release before testing the first prompt in each policy mode.
    beforeFirstReply = () =>
      waitFor('capture', async () => {
        const { state } = await status()
        return state === 'ok'
      })
    await opencode([pkg.name])
    const policy = join(root, 'policy')
    const narrowed = join(root, 'narrowed')
    await mkdir(policy)
    await writeFile(
      join(policy, 'server.js'),
      `export default { id: 'fixture-policy', setup(ctx) {
        let calls = 0
        const key = Symbol.for('opencode.session-memory-policy.v1')
        const registry = globalThis[key] ??= new Set()
        async function resolve(info) {
          if (arguments.length !== 1 || !info?.id || info.location?.directory !== ctx.location.directory) return
          calls++
          if (ctx.options.mode === 'narrow') {
            return await Bun.file(${JSON.stringify(narrowed)}).exists() ? 'read-only' : 'inherit'
          }
          return ctx.options.mode
        }
        registry.add(resolve)
        return async () => {
          registry.delete(resolve)
          await Bun.write(${JSON.stringify(join(root, 'seen-'))} + ctx.options.mode, String(calls))
        }
      } }`
    )
    const results = []
    for (const mode of ['inherit', 'read-only', 'isolated', 'narrow']) {
      const producer = { package: pathToFileURL(policy).href, options: { mode } }
      if (mode === 'narrow') {
        // The prompt already primed upstream state. Narrow the same session before tools
        // and completion: the summary would now fire even without another captured hook.
        beforeFirstReply = () => writeFile(narrowed, '1')
      }
      // Exercise both setup orders; this must not depend on the producer installing first.
      // eslint-disable-next-line no-await-in-loop
      await opencode(mode === 'isolated' ? [producer, pkg.name] : [pkg.name, producer])
      // eslint-disable-next-line no-await-in-loop
      const calls = Number(await readFile(join(root, `seen-${mode}`), 'utf8'))
      assert.ok(calls > 1, `${mode}: consulted producer on real sessions`)
      for (const tool of [OWN_NAMESPACE, ...PINNED_TOOLS, ...OFFICIAL_TOOLS]) {
        assert.equal(firstRequest().match(tool)?.length, 1, `${mode}: ${tool} offered once`)
      }
      assert.equal(posted('/api/memory/save').length, 1, `${mode}: explicit save`)
      assert.equal(posted('/api/work-state/entries').length, 1, `${mode}: explicit work state`)
      const inject = run.gets.filter((path) => path === '/api/context/inject').length
      assert.equal(inject, Number(mode !== 'isolated'), `${mode}: startup lookup`)
      assert.equal(run.injected, mode !== 'isolated', `${mode}: startup context`)
      const automatic = run.posts
        .map((post) => post.path)
        .filter((path) => path !== '/api/memory/save' && path !== '/api/work-state/entries')
      if (mode === 'inherit' || mode === 'narrow') {
        assert.equal(posted('/api/sessions/init').length, 1)
        assert.equal(posted('/api/sessions/observations').length, mode === 'inherit' ? 5 : 0)
        assert.equal(posted('/api/sessions/summarize').length, mode === 'inherit' ? 1 : 0)
        if (CLAUDE_MEM_VERSION === '17.16.1') {
          assert.equal(posted('/api/context/semantic').length, 1)
          assert.ok(firstRequest().includes('fixture-semantic-memory'))
        }
        if (mode === 'narrow') {
          for (const request of run.requests.slice(1)) {
            assert.ok(request.includes('fixture-runtime-memory'))
            assert.ok(!request.includes('fixture-semantic-memory'))
          }
        }
      } else {
        assert.deepEqual(automatic, [], `${mode}: no priming, capture or summaries`)
        assert.ok(!run.requests.some((text) => text.includes('fixture-semantic-memory')))
      }
      // eslint-disable-next-line no-await-in-loop
      assert.deepEqual(await status(), {}, `${mode}: clean shutdown`)
      results.push({ mode, calls, inject, automatic: automatic.length })
    }
    process.stdout.write(
      `${JSON.stringify({ passed: true, scenario, claudeMem: CLAUDE_MEM_VERSION, results })}\n`
    )
  } else if (scenario === 'mcp') {
    beforeFirstReply = () => waitFor('the official files', () => existsSync(officialPlugin))
    const stderr = await opencode([{ package: pkg.name, options: { mcp: true } }])
    const connected = /message="mcp connected" server=claude-mem tools=(\d+)/.exec(stderr)
    assert.ok(connected, stderr.slice(-3000))
    assert.ok(
      !firstRequest().match(OWN_NAMESPACE),
      'with MCP on, the memory tools come from the MCP server only'
    )
    process.stdout.write(
      `${JSON.stringify({ passed: true, scenario, claudeMem: CLAUDE_MEM_VERSION, mcpTools: Number(connected[1]) })}\n`
    )
  } else if (scenario === 'standalone') {
    // First run: fetch the real official plugin, as a cold start does.
    beforeFirstReply = () => waitFor('the official files', () => existsSync(officialPlugin))
    await opencode([pkg.name])
    // Then install it the way `npx claude-mem install --ide opencode` does.
    await mkdir(join(config, 'plugins'))
    await copyFile(officialPlugin, join(config, 'plugins', 'claude-mem.js'))
    // The host lists its plugins only after setup, so give this package time to see it.
    beforeFirstReply = () =>
      waitFor('the standalone plugin to be confirmed', async () => {
        const { state, message } = await status()
        return state === 'ok' && Boolean(message?.includes('standalone capture'))
      })
    await opencode([pkg.name])
    assert.deepEqual(
      posted('/api/sessions/observations')
        .map((post) => String(post.body['tool_name']))
        .toSorted(),
      ['Read', 'claude_mem_save_memory', 'claude_mem_work_state_write', 'execute', 'execute'],
      'the standalone plugin captures alone: nothing is recorded twice'
    )
    assert.equal(posted('/api/sessions/init').length, 1, 'the prompt is recorded once')
    assert.equal(posted('/api/sessions/summarize').length, 1)
    assert.ok(firstRequest().match(OWN_NAMESPACE), 'this package still provides its tools')
    process.stdout.write(`${JSON.stringify({ passed: true, scenario, captures: 1 })}\n`)
  } else if (scenario === 'start') {
    // The launcher `npx claude-mem install` places; here it only records that it ran.
    const launcher = join(root, '.local', 'bin', 'claude-mem')
    const log = join(root, 'launcher.log')
    await mkdir(join(root, '.local', 'bin'), { recursive: true })
    await writeFile(launcher, `#!/bin/sh\necho "$@" >> "${log}"\n`)
    await chmod(launcher, 0o755)
    const started = waitFor('the launcher', () => existsSync(log)).then(() => listen(port))
    beforeFirstReply = () =>
      waitFor('capture', async () => {
        const { state } = await status()
        return state === 'ok'
      })
    // The model lives on the Worker port in this fixture, so OpenCode's first request
    // is retried until the Worker is up; the plugin must be what brings it up.
    await Promise.all([opencode([pkg.name]), started])
    const launched = await readFile(log, 'utf8')
    assert.equal(launched.trim(), 'start', 'the launcher runs once, with `start`')
    assert.ok(run.gets.includes('/api/health'))
    assert.ok(posted('/api/sessions/observations').length > 0, 'capture follows the Worker start')
    process.stdout.write(`${JSON.stringify({ passed: true, scenario, launcher: 'start' })}\n`)
  } else {
    throw new Error(`Unknown scenario: ${scenario}`)
  }
} finally {
  await pkg.close()
  await (server as ReturnType<typeof Bun.serve> | undefined)?.stop(true)
  if (process.env.MEM_FIXTURE_KEEP === '1') {
    process.stdout.write(`Kept ${root}\n`)
  } else {
    await rm(root, { recursive: true, force: true })
  }
}
