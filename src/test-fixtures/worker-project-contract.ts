import { createAdvancedSearch, createHandoffSave, createTranscriptEvidence } from '../worker-tools'
import { join, resolve } from 'node:path'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { Database } from 'bun:sqlite'
import type { Plugin } from '@opencode/plugin'
import assert from 'node:assert/strict'
import { createCheckoutScope } from '../checkout-scope'
import { tmpdir } from 'node:os'

type Body = Record<string, unknown>
interface Fixture {
  origin: string
  db: Database
  disableArchive: (keepSegments: boolean) => Promise<void>
  cwd: string
  search: (project: string, options?: Record<string, string>) => Promise<Record<string, Body[]>>
  post: (route: string, body: Body, status?: number) => Promise<Body>
}

async function isolated(version: string, path: string, check: (fixture: Fixture) => Promise<void>) {
  const pkg = resolve(path)
  const manifest = await Bun.file(join(pkg, 'package.json')).json()
  assert.equal(manifest.name, 'claude-mem')
  assert.equal(manifest.version, version)
  const root = await realpath(await mkdtemp(join(tmpdir(), 'worker-project-')))
  const data = join(root, '.claude-mem')
  const hostname = '127.0.0.1'
  let inference = 0
  const model = Bun.serve({
    hostname,
    port: 0,
    fetch() {
      inference++
      return Response.json({
        choices: [
          {
            message: {
              role: 'assistant',
              content:
                '<summary><request>deployment</request><completed>review</completed></summary>',
            },
            finish_reason: 'stop',
          },
        ],
      })
    },
  })
  let child: Bun.Subprocess | undefined = undefined
  let db: Database | undefined = undefined
  const counts: Record<string, number> = {}
  function count(route: string, project: unknown, status: number) {
    const target = String(project).toLowerCase()
    assert.ok(['alpha', 'beta', 'home'].includes(target))
    const key = `${route}:${target}:${status}`
    counts[key] = (counts[key] ?? 0) + 1
  }
  try {
    await mkdir(data)
    const reserved = Bun.serve({ hostname, port: 0, fetch: () => new Response() })
    const { origin, port } = reserved.url
    await reserved.stop(true)
    assert.ok(Number(port) > 37800)
    const settings = {
      CLAUDE_MEM_DATA_DIR: data,
      CLAUDE_MEM_WORKER_HOST: hostname,
      CLAUDE_MEM_WORKER_PORT: port,
      CLAUDE_MEM_PROVIDER: 'openai-compatible',
      CLAUDE_MEM_OPENAI_COMPAT_BASE_URL: `${model.url.origin}/v1`,
      CLAUDE_MEM_OPENAI_COMPAT_MODEL: 'fixture',
      CLAUDE_MEM_AUTO_UPDATE: 'false',
      CLAUDE_MEM_TRANSCRIPTS_ENABLED: 'false',
      CLAUDE_MEM_DISABLE_VECTOR_SEARCH: 'true',
      CLAUDE_MEM_CHROMA_ENABLED: 'false',
      CLAUDE_MEM_TELEMETRY: '0',
    }
    await writeFile(join(data, 'settings.json'), JSON.stringify(settings))
    const policy = `(version 1)(allow default)(deny network-outbound)
      (allow network-outbound (remote ip "localhost:${port}") (remote ip "localhost:${model.port}"))`
    child = Bun.spawn(
      [
        '/usr/bin/sandbox-exec',
        '-p',
        policy,
        process.execPath,
        join(pkg, 'plugin/scripts/worker-service.cjs'),
        '--daemon',
      ],
      {
        cwd: root,
        env: { HOME: root, PWD: root, TMPDIR: root, PATH: '/usr/bin:/bin', ...settings },
        stdout: 'ignore',
        stderr: 'inherit',
      }
    )
    const options = { redirect: 'error', proxy: '' } as const
    // Readiness probes must be sequential.
    /* oxlint-disable no-await-in-loop */
    for (let i = 0; ; i++) {
      assert.ok(i < 150 && child.exitCode === null, `Worker startup: ${child.exitCode}`)
      const ready = await fetch(`${origin}/api/readiness`, {
        ...options,
        signal: AbortSignal.timeout(500),
      }).catch(() => null)
      if (ready?.ok) {
        break
      }
      await Bun.sleep(100)
    }
    /* oxlint-enable no-await-in-loop */
    db = new Database(join(data, 'claude-mem.db'), { create: false })
    const post: Fixture['post'] = async (route, body, status = 200) => {
      const response = await fetch(`${origin}/api/${route}`, {
        ...options,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      })
      count(
        route,
        body.project ?? (route === 'sessions/summarize' ? 'alpha' : undefined),
        response.status
      )
      assert.equal(response.status, status, route)
      if (response.status === 404) {
        await response.body?.cancel()
        return { available: false }
      }
      return (await response.json()) as Body
    }
    const search: Fixture['search'] = async (project, filters = {}) => {
      const params = new URLSearchParams({
        query: 'scopeprobe',
        format: 'json',
        viewer: 'true',
        ...filters,
        project,
        includeTranscripts: 'false',
        deep: 'false',
      })
      const response = await fetch(`${origin}/api/search?${params}`, {
        ...options,
        signal: AbortSignal.timeout(5000),
      })
      count('search', params.get('project'), response.status)
      assert.equal(response.status, 200)
      const result = (await response.json()) as Record<string, Body[]>
      return result
    }
    const disableArchive = (keepSegments: boolean) =>
      writeFile(
        join(data, 'settings.json'),
        JSON.stringify({
          ...settings,
          CLAUDE_MEM_TRANSCRIPT_ARCHIVE_ENABLED: 'false',
          CLAUDE_MEM_TRANSCRIPT_SEGMENTS_ENABLED: String(keepSegments),
        })
      )
    await check({ db, post, search, disableArchive, cwd: root, origin })
    assert.equal(inference > 0, version === '17.17.0')
    process.stdout.write(`${JSON.stringify({ version: manifest.version, counts, inference })}\n`)
  } finally {
    db?.close()
    child?.kill('SIGTERM')
    await child?.exited
    await model.stop(true)
    await rm(root, { recursive: true, force: true })
  }
}

if (process.argv[2] === '--handoff-replay') {
  const [root, directory, port] = process.argv.slice(3)
  await checkHandoff({ directory }, root, Number(port), undefined, [], { mode: 'normal' })
  process.exit(0)
}
assert.ok(process.argv[2] && process.argv[3], 'Pass the 17.17.0 and 15.18.3 package directories')
await isolated('17.17.0', process.argv[2], async (fixture) => {
  const { post, db, search, disableArchive, cwd, origin } = fixture
  const body = {
    cwd,
    text: 'scopeprobe',
    title: 'first',
    project: 'alpha',
    metadata: { platformSource: 'opencode', sourceFingerprint: 'ticket-one' },
  }
  const saved = await post('memory/save', body)
  assert.equal(saved.success, true)
  assert.ok(Number.isSafeInteger(saved.id))
  const repeat = await post('memory/save', { ...body, text: 'changed' })
  assert.equal(repeat.success, true)
  assert.equal(repeat.id, saved.id)
  assert.equal(repeat.duplicate, true)
  await post('memory/save', { ...body, platformSource: 'opencode' }, 400)
  const save = (project: string, platformSource = 'opencode') =>
    post('memory/save', { ...body, project, metadata: { ...body.metadata, platformSource } })
  const beta = await save('beta')
  const other = await save('alpha', 'claude')
  assert.equal(new Set([saved.id, beta.id, other.id]).size, 3)
  const concurrent = await Promise.all([save('home'), save('home')])
  assert.ok(Number.isSafeInteger(concurrent[0].id))
  assert.equal(concurrent[0].id, concurrent[1].id)
  assert.equal(concurrent.filter((row) => row.duplicate === true).length, 1)
  assert.deepEqual(
    db
      .query(`SELECT o.project,s.platform_source,o.narrative,o.title,o.metadata
    FROM observations o JOIN sdk_sessions s USING(memory_session_id) ORDER BY o.id`)
      .values(),
    [
      ['alpha', 'opencode'],
      ['beta', 'opencode'],
      ['alpha', 'claude'],
      ['home', 'opencode'],
    ].map(([project, platformSource]) => [
      project,
      platformSource,
      'scopeprobe',
      'first',
      JSON.stringify({ ...body.metadata, platformSource }),
    ])
  )
  const result = await search('alpha', { type: 'observations', platformSource: 'opencode' })
  assert.equal(result.observations[0].platform_source, 'opencode')
  assert.equal(result.observations[0].memory_session_id, 'manual-alpha-opencode')
  assert.deepEqual(db.query('SELECT DISTINCT cwd FROM sdk_sessions').values(), [[null]])
  assert.deepEqual(
    result.observations.map((row: Body) => row.id),
    [saved.id]
  )
  const filter = { type: 'observations', platformSource: 'opencode', orderBy: 'date_desc' }
  const ids = async (options: Record<string, string> = {}) => {
    const page = await search('ALPHA', { ...filter, ...options })
    return page.observations.map((row) => row.id)
  }
  // Model a checkout collision as two sessions sharing a Worker key. No checkout proof.
  db.run(`
    INSERT INTO sdk_sessions(content_session_id,memory_session_id,project,platform_source,started_at,started_at_epoch)
    VALUES ('shadow','shadow','alpha','opencode','2024-01-01',1704067200000),
           ('c','c','charlie','opencode','2024-01-01',1704067200000),
           ('old','old','legacy','opencode','2024-01-01',1704067200000);
    INSERT INTO observations(memory_session_id,project,merged_into_project,type,title,narrative,created_at,created_at_epoch)
    VALUES ('shadow','alpha',NULL,'discovery','shadow','scopeprobe','2024-01-03',1704240000000),
           ('c','charlie','alpha','discovery','unselected','scopeprobe','2024-01-02',1704153600000),
           ('old','legacy','charlie','discovery','previous','scopeprobe','2024-01-01',1704067200000);
  `)
  assert.deepEqual(await ids(), [1, 5, 6])
  assert.deepEqual(await ids({ limit: '2' }), [1, 5])
  assert.deepEqual(await ids({ limit: '2', offset: '2' }), [6])
  assert.deepEqual(await ids({ dateStart: '2024-01-03', dateEnd: '2024-01-03' }), [5])
  assert.deepEqual(await ids({ platformSource: 'claude' }), [3])
  await Promise.all(
    ['beta', 'home'].map(async (project) => {
      const page = await search(project, filter)
      assert.deepEqual(
        page.observations.map((row) => row.project),
        [project]
      )
    })
  )
  const expanded = await search('alpha', filter)
  assert.deepEqual(
    expanded.observations.map((row) => [row.project, row.merged_into_project, row.branch]),
    [
      ['alpha', null, null],
      ['alpha', null, null],
      ['charlie', 'alpha', null],
    ]
  )
  // Only #5 has independent checkout proof. #1 is manual (no cwd), #6 is a merge.
  const directory = join(cwd, 'alpha')
  await mkdir(directory)
  db.run("UPDATE sdk_sessions SET cwd=? WHERE memory_session_id='shadow'", [directory])
  const requests: string[] = []
  const returned: unknown[] = []
  const relay = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      requests.push(`${request.method} ${url.pathname} ${url.searchParams.get('project')}`)
      const response = await fetch(origin + url.pathname + url.search, {
        redirect: 'error',
        proxy: '',
      })
      const payload = (await response.json()) as Record<string, Body[]>
      returned.push(...payload.observations.map((item) => item.id))
      return Response.json(payload)
    },
  })
  try {
    const location = { directory }
    const scope = createCheckoutScope(
      { location, session: { get: async () => ({ id: 's', location }) } },
      {
        CLAUDE_MEM_DATA_DIR: join(cwd, '.claude-mem'),
        CLAUDE_MEM_WORKER_PORT: String(relay.port),
      }
    )
    const view = await scope.preview('s')
    assert.equal(view.state, 'ready')
    const page = await scope.search('s', view.token, 'scopeprobe', 'project')
    assert.deepEqual(requests, ['GET /api/search alpha'])
    assert.deepEqual(returned, [1, 5, 6])
    assert.equal(page.state, 'ready')
    assert.deepEqual(page.rows, [
      {
        id: 5,
        project: 'alpha',
        platform: 'opencode',
        kind: 'observation',
        session: 'shadow',
        at: 1704240000000,
        title: 'shadow',
        branch: 'unverified',
      },
    ])
    assert.equal(page.omitted, true)
    process.stdout.write(
      `${JSON.stringify({ requests, returned, displayed: page.rows.map((item) => item.id) })}\n`
    )
  } finally {
    await relay.stop(true)
  }
  db.run(`INSERT INTO session_summaries(memory_session_id,project,request,created_at,created_at_epoch)
    VALUES ('manual-alpha-opencode','alpha','scopeprobe','2024-01-03',1704240000000)`)
  const summaries = await search('alpha', { ...filter, type: 'sessions' })
  assert.deepEqual(
    summaries.sessions.map((row) => row.id),
    [1]
  )
  const prompt = 'scopeprobe: do not deploy；不要提交'
  const init = await post('sessions/init', {
    contentSessionId: 'fixture',
    project: 'alpha',
    platformSource: 'opencode',
    prompt,
  })
  const prompts = await search('alpha', { ...filter, type: 'prompts' })
  assert.deepEqual(
    prompts.prompts.map((row) => row.id),
    [1]
  )
  assert.equal(prompts.prompts[0].prompt_text, prompt)
  assert.deepEqual(prompts.observations, [])
  db.run(`INSERT INTO user_prompts(session_db_id,content_session_id,prompt_number,prompt_text,created_at,created_at_epoch)
    SELECT id,content_session_id,1,'scopeprobe alias bait','2024-01-01',1704067200000 FROM sdk_sessions WHERE project='charlie'`)
  const alias = await search('alpha', { ...filter, type: 'prompts' })
  assert.deepEqual(
    alias.prompts.map((row) => row.project),
    ['alpha', 'charlie']
  )
  const segment = { observation_id: 8, project: 'alpha', platformSource: 'opencode' }
  const turn = {
    project: 'alpha',
    platformSource: 'opencode',
    sessionDbId: init.sessionDbId,
    promptNumber: 1,
    question: 'decision?',
  }
  const missing = await post('transcript/segment', { ...segment, observation_id: 1 })
  assert.equal(missing.available, false)
  db.run(`UPDATE sdk_sessions SET memory_session_id='fixture' WHERE content_session_id='fixture';
    INSERT INTO observations(memory_session_id,project,type,title,narrative,prompt_number,created_at,created_at_epoch)
    VALUES ('fixture','alpha','decision','deployment','deploy',1,'2024-01-01',1704067200000);`)
  const chunks = await post('transcript/segment', segment)
  assert.equal(chunks.available, true)
  const partial = await post('transcript/turn', turn)
  assert.equal(partial.partial, true)
  const reply = 'archivecanary: blocked'
  await post('sessions/summarize', {
    contentSessionId: 'fixture',
    platformSource: 'opencode',
    last_assistant_message: reply,
    transcriptTurn: {
      partial: false,
      events: [
        { role: 'user', text: prompt },
        { role: 'assistant', text: reply },
      ],
    },
  })
  const archive = await post('transcript/turn', turn)
  assert.equal(archive.partial, false)
  assert.deepEqual(archive.sourceObservationIds, [8])
  assert.ok(Array.isArray(archive.events))
  assert.deepEqual(
    archive.events.map((e) => [
      e.project,
      e.platformSource,
      e.sessionDbId,
      e.promptNumber,
      e.role,
      e.text,
    ]),
    [
      ['alpha', 'opencode', init.sessionDbId, 1, 'user', prompt],
      ['alpha', 'opencode', init.sessionDbId, 1, 'assistant', reply],
    ]
  )
  assert.deepEqual(chunks.chunks, [{ role: 'user', chunk_index: 0, text: prompt }])
  for (const key of ['project', 'platformSource', 'sessionDbId']) {
    assert.ok(!(key in chunks))
  }
  await Promise.all(
    [{ project: 'beta' }, { platformSource: 'claude' }].map(async (mismatch) => {
      await post('transcript/turn', { ...turn, ...mismatch }, 404)
      await post('transcript/segment', { ...segment, ...mismatch }, 404)
    })
  )
  await post('transcript/turn', { ...turn, promptNumber: 2 }, 404)
  await post('transcript/turn', { project: 'alpha' }, 400)
  const miss = await search('alpha', { query: 'archivecanary' })
  assert.deepEqual([miss.observations, miss.prompts, miss.sessions], [[], [], []])
  for (const response of [
    miss,
    await search('alpha', { query: 'archivecanary', viewer: 'false', format: 'text' }),
  ]) {
    assert.doesNotMatch(JSON.stringify(response), /transcriptEvents|blocked|do not deploy/)
  }
  db.run("UPDATE sdk_sessions SET cwd=? WHERE project='alpha' AND platform_source='opencode'", [
    directory,
  ])
  db.run(`INSERT INTO tool_uses(tool_use_id,content_session_id,session_db_id,project,platform_source,tool_name,tool_input,created_at,created_at_epoch)
    SELECT 'probe',content_session_id,id,project,platform_source,'Read','hidden-input','2024-01-01',1704067200000 FROM sdk_sessions WHERE content_session_id='fixture'`)
  db.run(
    "UPDATE observations SET title='probe first' WHERE id=5; UPDATE observations SET title='probe second' WHERE id=8"
  )
  const location = { directory }
  const dialogs: string[] = []
  const reads: string[] = []
  const fault = { mode: 'normal' }
  const archiveRelay = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      reads.push(`${request.method} ${path}`)
      if (
        path !== '/api/health' &&
        path !== '/api/transcript/turn' &&
        path !== '/api/memory/save'
      ) {
        return new Response(null, { status: 403 })
      }
      if (path === '/api/memory/save' && fault.mode === 'before') {
        return new Response(null, { status: 503 })
      }
      const response = await fetch(origin + path, {
        method: request.method,
        headers: { 'content-type': 'application/json' },
        body: request.method === 'POST' ? await request.text() : undefined,
        redirect: 'error',
        proxy: '',
      })
      if (path === '/api/memory/save' && fault.mode === 'after') {
        await response.text()
        await Bun.sleep(1000)
        return new Response(null, { status: 504 })
      }
      return response
    },
  })
  const { search: advanced, tool } = createTranscriptEvidence(
    { location, session: { get: async () => ({ id: 's', location }) } },
    {
      CLAUDE_MEM_DATA_DIR: join(cwd, '.claude-mem'),
      CLAUDE_MEM_WORKER_PORT: String(archiveRelay.port),
    },
    async (message) => {
      dialogs.push(message)
      return true
    }
  )
  try {
    async function index(kind: string, query: string, cursor?: string) {
      const answer = await advanced.execute({ kind, query, limit: 1, cursor }, { sessionID: 's' })
      assert.doesNotMatch(answer.content, /hidden-input|do not deploy|archivecanary|alias bait/)
      return JSON.parse(answer.content)
    }
    const first = await index('observation', 'probe')
    assert.ok(first.cursor, JSON.stringify(first))
    const second = await index('observation', 'probe', first.cursor)
    assert.deepEqual([first.rows[0].id, second.rows[0].id], [5, 8])
    const kinds = await Promise.all([
      index('summary', 'scopeprobe'),
      index('prompt', 'scopeprobe'),
      index('tool', 'Read'),
      index('event', 'turn'),
    ])
    assert.deepEqual(
      kinds.map((p) => p.rows?.[0]?.kind),
      ['summary', 'prompt', 'tool', 'event'],
      JSON.stringify(kinds)
    )
    process.stdout.write('advanced: 5 sources, pages [5,8], no raw bodies\n')
    assert.equal(dialogs.length, 0)
    assert.equal(
      reads.every((r) => r === 'GET /api/health'),
      true
    )
    const local = await tool.execute({ hit: second.rows[0].hit }, { sessionID: 's' })
    assert.equal(local.content, 'displayed locally')
    assert.match(dialogs[0], /项目级原文，分支未核实/)
    assert.match(dialogs[1], /不要提交/)
    assert.match(dialogs[1], /archivecanary: blocked/)
    assert.deepEqual(
      reads.filter((r) => r !== 'GET /api/health'),
      ['POST /api/transcript/turn']
    )
    process.stdout.write(
      `evidence: #8, missing negation recovered locally, ${JSON.stringify(reads)}\n`
    )
    await disableArchive(true)
    const disabledIndex = await index('event', 'turn')
    assert.equal(disabledIndex.reason, 'Archive disabled')
    await post('transcript/turn', turn, 404)
    const segmentOnly = await post('transcript/segment', segment)
    assert.equal(segmentOnly.available, true)
    await disableArchive(false)
    await post('transcript/turn', turn, 404)
    // Disabling capture does NOT revoke reads of previously stored chunks.
    const disabled = await post('transcript/segment', segment)
    assert.equal(disabled.available, true)
    await checkHandoff(location, cwd, archiveRelay.port!, db, reads, fault)
  } finally {
    await archiveRelay.stop(true)
  }
})

async function checkHandoff(
  location: { directory: string },
  cwd: string,
  port: number,
  db: Database | undefined,
  reads: string[],
  fault: { mode: string }
) {
  let remote = false
  let onReply = () => {}
  let allowed = true
  const env = {
    CLAUDE_MEM_DATA_DIR: join(cwd, '.claude-mem'),
    CLAUDE_MEM_WORKER_PORT: String(port),
  }
  const call = { sessionID: 's', agent: 'build', messageID: 'msg_one' }
  const shown: string[] = []
  const host = {
    location,
    session: {
      get: async () => ({ id: 's', location, agent: 'build' }),
      form: {
        create: async (input: unknown) => {
          shown.push(JSON.stringify(input))
        },
        get: async ({ formID }: { formID: string }) => {
          onReply()
          return {
            id: formID,
            sessionID: 's',
            state: { status: 'answered', answer: { allow: true, remote } },
          }
        },
        cancel: async () => {},
      },
    },
  } as unknown as Plugin.Context
  const identity = {
    runID: 'run_fixture',
    generation: 1,
    decisionID: 'final',
    revision: 'a'.repeat(64),
  }
  const candidate = {
    ...identity,
    version: 1,
    findings: { decision: 'probe first choice' },
    sources: [
      {
        nodeID: 'implement',
        attempt: 1,
        generation: 1,
        project: 'Home',
        branch: 'unverified',
        verification: 'verified',
        checksPassed: ['test'],
      },
    ],
    reviews: [],
    review: 'unverified',
    implementation: 'unverified',
    merge: 'unverified',
    deployment: 'unverified',
  }
  const providers = {
    'opencode.session-memory-policy.v1': () => (allowed ? 'inherit' : 'read-only'),
    'opencode.home-memory-scope.v1': () => ({ ok: true, projects: [location] }),
    'opencode.flow-handoff.v1': () => ({ ok: true, candidate }),
  }
  for (const [key, fn] of Object.entries(providers)) {
    Reflect.set(globalThis, Symbol.for(key), new Set([fn]))
  }
  try {
    const run = async (extra: Body = {}, signal?: AbortSignal) => {
      const reply = await createHandoffSave(host, () => false, env).execute(
        { ...identity, target: 'Home', ...extra },
        { ...call, signal }
      )
      return reply.content
    }
    const generation = (value: number, decision: string) => {
      identity.generation = value
      candidate.generation = value
      candidate.sources[0].generation = value
      candidate.findings.decision = decision
    }
    if (!db) {
      remote = true
      assert.match(await run(), /^existing #/)
      generation(3, 'probe interrupted')
      assert.match(await run(), /unknown/)
      generation(4, 'probe lost reply')
      assert.match(await run(), /^existing #/)
      assert.equal(shown.length, 0)
      return
    }
    assert.match(await run(), /cancelled/)
    for (const text of ['probe first choice', 'alpha', 'implement', '远程', '近似', '#5']) {
      assert.ok(shown[0].includes(text), shown[0])
    }
    const writes = () => reads.filter((r) => r === 'POST /api/memory/save').length
    assert.equal(writes(), 0)
    remote = true
    onReply = () => {
      candidate.findings.decision = 'edited after display'
    }
    assert.match(await run(), /stale_preview/)
    onReply = () => {
      candidate.generation++
    }
    assert.match(await run(), /stale_preview/)
    candidate.generation = 1
    candidate.findings.decision = 'password hidden'
    assert.match(await run(), /stale_preview/)
    assert.doesNotMatch(JSON.stringify(shown), /password hidden/)
    candidate.findings.decision = 'probe first choice'
    onReply = () => {
      allowed = false
    }
    assert.match(await run(), /scope_changed/)
    allowed = true
    const key = Symbol.for('opencode.flow-handoff.v1')
    const active = Reflect.get(globalThis, key)
    onReply = () => {
      Reflect.deleteProperty(globalThis, key)
    }
    assert.match(await run(), /stale_preview/)
    assert.match(await run(), /stale_preview/)
    Reflect.set(globalThis, key, active)
    onReply = () => {
      env.CLAUDE_MEM_WORKER_PORT = '1'
    }
    assert.match(await run(), /scope_changed/)
    env.CLAUDE_MEM_WORKER_PORT = String(port)
    onReply = () => {}
    assert.equal(writes(), 0)
    const results = await Promise.all([run(), run()])
    assert.equal(writes(), 1, JSON.stringify(results))
    const rows = db
      .query(`SELECT id,project,narrative FROM observations WHERE title='probe first choice'`)
      .values()
    assert.equal(rows.length, 1)
    assert.equal(rows[0][1], 'alpha')
    assert.match(String(rows[0][2]), /implement/)
    assert.ok(results.includes(`saved #${rows[0][0]}`), JSON.stringify(results))
    assert.equal(await run(), `existing #${rows[0][0]}`)
    assert.equal(writes(), 1)
    assert.equal(await run({ confirmed: true }), 'invalid_input')
    assert.equal(await run({ target: 'unselected' }), 'target_unavailable')
    generation(2, 'probe correction')
    assert.equal(await run({ supersedes: 5 }), 'invalid_correction')
    const correction = { supersedes: rows[0][0] }
    assert.match(await run(correction), /^saved #/)
    assert.equal(writes(), 2)
    assert.deepEqual(
      db
        .query(
          `SELECT json_extract(narrative,'$.supersedes') FROM observations WHERE title='probe correction'`
        )
        .values(),
      [[rows[0][0]]]
    )
    assert.deepEqual(
      db
        .query(`SELECT id,project,narrative FROM observations WHERE title='probe first choice'`)
        .values(),
      rows
    )
    generation(3, 'probe interrupted')
    fault.mode = 'before'
    assert.match(await run(), /unknown/)
    const forms = shown.length
    assert.match(await run(), /unknown/)
    assert.equal(shown.length, forms, 'unresolved dispatch should not prompt to save again')
    assert.equal(writes(), 3)
    generation(4, 'probe lost reply')
    fault.mode = 'after'
    assert.match(await run({}, AbortSignal.timeout(500)), /unknown/)
    const replay = Bun.spawn(
      [
        process.execPath,
        import.meta.path,
        '--handoff-replay',
        cwd,
        location.directory,
        String(port),
      ],
      { env: { HOME: cwd }, stderr: 'inherit' }
    )
    assert.equal(await replay.exited, 0)
    assert.match(await run(), /^existing #/)
    assert.equal(writes(), 4)
    assert.equal(
      db
        .query(
          `SELECT id FROM observations WHERE title IN ('probe interrupted','probe lost reply')`
        )
        .values().length,
      1
    )
    const receipts = await Bun.file(join(env.CLAUDE_MEM_DATA_DIR, 'claude-mem.db.handoffs')).text()
    assert.doesNotMatch(receipts, /probe|implement|run_fixture/)
    process.stdout.write(
      `handoff: alpha ${writes()} POSTs, 3 new rows (original, correction, lost reply); interrupted dispatch not retried; no draft in receipts\n`
    )
  } finally {
    for (const key of Object.keys(providers)) {
      Reflect.deleteProperty(globalThis, Symbol.for(key))
    }
  }
}

await isolated('15.18.3', process.argv[3], async ({ post, cwd }) => {
  const location = { directory: cwd }
  const legacy = createAdvancedSearch(
    { location, session: { get: async () => ({ id: 's', location }) } },
    { CLAUDE_MEM_DATA_DIR: join(cwd, '.claude-mem') }
  )
  const unsupported = await legacy.execute({ query: 'probe' }, { sessionID: 's' })
  assert.match(unsupported.content, /requires local Worker 17.17.0/)
  await post('transcript/turn', { project: 'alpha' }, 404)
  const unavailable = await post(
    'transcript/turn',
    { project: 'alpha', sessionDbId: 1, promptNumber: 1, question: 'decision?' },
    404
  )
  assert.equal(unavailable.available, false)
})
