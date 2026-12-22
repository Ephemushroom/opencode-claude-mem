import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { Database } from 'bun:sqlite'
import type { Plugin } from '@opencode/plugin'
import { createHandoffSave } from './worker-tools'
import { createScopedRecall } from './scoped-recall'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const selection = Symbol.for('opencode.home-memory-scope.v1')
const policy = Symbol.for('opencode.session-memory-policy.v1')
const clean: (() => void)[] = []
afterEach(() => {
  while (clean.length) {
    clean.pop()?.()
  }
})

function fixture(timeout = 8000) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'recall-')))
  clean.push(() => rmSync(root, { recursive: true, force: true }))
  const projects = ['home', 'alpha', 'beta', 'charlie'].map((name, i) => {
    const directory = join(root, name)
    mkdirSync(directory)
    return { directory, alias: ['', 'A', 'B', 'C'][i] || undefined, branch: 'main' }
  })
  const location = { directory: projects[0].directory }
  const call = { sessionID: 'ses_one', messageID: 'msg_one', agent: 'build' }
  const info = { id: call.sessionID, location, agent: call.agent, parentID: '' }
  const consent = { approve: () => false, shown: '' }
  const form = {
    create: async (input: unknown) => {
      consent.shown = JSON.stringify(input)
    },
    get: async ({ formID }: { formID: string }) => ({
      id: formID,
      sessionID: info.id,
      state: { status: 'answered', answer: { allow: consent.approve() } },
    }),
    cancel: async () => {},
  }
  const host = { location, session: { get: async () => info, form } }
  const env = { CLAUDE_MEM_DATA_DIR: root, CLAUDE_MEM_WORKER_PORT: '1' }
  const tool = createScopedRecall(host as unknown as Plugin.Context, () => false, env, timeout)
  const answer = { ok: true, projects: projects.slice(0, 3), expiresAt: Date.now() + 120000 }
  const install = (key: symbol, fn: () => unknown) => {
    const previous = Reflect.get(globalThis, key)
    Reflect.set(globalThis, key, new Set([fn]))
    clean.push(() => Reflect.set(globalThis, key, previous))
  }
  install(selection, () => answer)
  install(policy, () => 'inherit')
  const run = async (input: object = {}, signal?: AbortSignal) => {
    const result = await tool.execute(input, { ...call, signal })
    return result.content
  }
  return { root, projects, run, info, answer, install, env, host, consent }
}

function worker(timeout?: number) {
  const f = fixture(timeout)
  const db = new Database(join(f.root, 'claude-mem.db'))
  clean.push(() => db.close())
  db.run(`CREATE TABLE sdk_sessions(memory_session_id TEXT, project TEXT, platform_source TEXT, cwd TEXT);
    CREATE TABLE observations(id INTEGER, memory_session_id TEXT, project TEXT)`)
  const rows = f.projects.map(({ directory }, i) => {
    const project = ['home', 'alpha', 'beta', 'charlie'][i]
    db.run("INSERT INTO sdk_sessions VALUES (?,?,'opencode',?)", [project, project, directory])
    db.run('INSERT INTO observations VALUES (1,?,?)', [project, project])
    return {
      project,
      id: 1,
      platform_source: 'opencode',
      memory_session_id: project,
      created_at_epoch: 1704067200000,
      title: i === 3 ? 'C-bait' : project,
      narrative: 'private-body',
      score: i * 100,
    }
  })
  const requests: URL[] = []
  const reply = {
    send: async (project: string) => {
      const row = rows.find((r) => r.project === project)
      return Response.json({ observations: [rows[3], row, row] })
    },
  }
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const url = new URL(req.url)
      requests.push(url)
      return reply.send(url.searchParams.get('project') ?? '')
    },
  })
  f.env.CLAUDE_MEM_WORKER_PORT = String(server.port)
  clean.push(() => {
    void server.stop(true)
  })
  return { ...f, db, reply, requests }
}

const search = { mode: 'project', query: 'why' }
test('handoff_save refuses missing, failed or malformed evidence before any consent or Worker request', async () => {
  const f = worker()
  const save = createHandoffSave(f.host as unknown as Plugin.Context, () => false, f.env)
  const input = {
    runID: 'one',
    generation: 1,
    decisionID: 'final',
    revision: 'b'.repeat(64),
    target: 'A',
  }
  const call = { sessionID: f.info.id, messageID: 'msg_one', agent: f.info.agent }
  const candidate = {
    ...input,
    version: 1,
    findings: { decision: 'test' },
    sources: [
      {
        nodeID: 'build',
        attempt: 1,
        generation: 1,
        project: 'A',
        branch: 'unverified',
        verification: 'verified',
        checksPassed: ['test'],
      },
    ],
    reviews: [],
    implementation: 'unverified',
    merge: 'unverified',
    deployment: 'unverified',
    review: 'fail',
  }
  const request = () => save.execute(input, call)
  expect(await request()).toEqual({ content: 'stale_preview' })
  f.install(Symbol.for('opencode.flow-handoff.v1'), () => ({ ok: true, candidate }))
  expect(await request()).toEqual({ content: 'stale_preview' })
  candidate.review = 'unverified'
  candidate.sources[0].attempt = 0
  expect(await request()).toEqual({ content: 'stale_preview' })
  expect(f.consent.shown).toBe('')
  expect(f.requests).toHaveLength(0)
})
test('lost checkout before preview explains which reference failed and sends no request', async () => {
  const { answer, run, requests } = worker()
  answer.projects[2].directory += '/moved'
  expect(JSON.parse(await run()).targets[2]).toEqual({
    alias: 'B',
    reason: 'checkout_or_source_unverified',
  })
  expect(requests).toHaveLength(0)
})

test('a non-responsive selection provider cannot hold the tool open after cancellation', async () => {
  const { install, run, requests } = worker()
  install(selection, () => new Promise(() => {}))
  const result = await run(search, AbortSignal.timeout(40))
  expect(result).toContain('cancelled')
  expect(requests).toHaveLength(0)
}, 1000)

test('revocation while a slower target finishes suppresses even already returned leads', async () => {
  const { run, consent, reply, install } = worker()
  consent.approve = () => true
  const { send } = reply
  reply.send = async (project) => {
    if (project === 'alpha') {
      await Bun.sleep(150)
      install(policy, () => 'isolated')
    }
    return send(project)
  }
  expect(JSON.parse(await run(search)).rows).toEqual([])
})

test('same-key different checkout is not an alias, even if only one directory has history', async () => {
  const { run, consent, answer, root, requests } = worker()
  consent.approve = () => true
  const shadow = join(root, 'other', 'alpha')
  mkdirSync(shadow, { recursive: true })
  answer.projects[2].directory = shadow
  expect(await run(search)).toContain('project_conflict')
  expect(requests).toHaveLength(0)
})

test('slow A cannot hide other ranks or duplicate rows; cancellation discards all hits', async () => {
  const { run, consent, reply, requests } = worker(500)
  consent.approve = () => true
  const { send } = reply
  reply.send = async (project) =>
    project === 'alpha' ? new Promise<Response>(() => {}) : send(project)
  const result = JSON.parse(await run(search))
  expect(result.targets[1].state).toBe('timeout')
  expect(result.rows.map((r: { project: string }) => r.project)).toEqual(['home', 'beta'])
  expect(result.partial).toBe(true)
  expect(requests).toHaveLength(3)
  const cancel = new AbortController()
  reply.send = async (project) => {
    cancel.abort()
    return send(project)
  }
  const stopped = JSON.parse(await run(search, cancel.signal))
  expect(stopped.rows).toEqual([])
  expect(stopped.targets.map((r: { state: string }) => r.state)).toEqual([
    'cancelled',
    'cancelled',
    'cancelled',
  ])
})

test('only a host confirmation sends the three bounded reads; a renamed B invalidates consent', async () => {
  const { run, consent, requests, answer } = worker()
  await run({ ...search, allow: true })
  await run({ ...search, mode: 'branch' })
  expect(consent.shown).toBe('')
  expect(await run(search)).toContain('preview')
  expect(consent.shown).toContain('费用')
  expect(consent.shown).toContain('beta')
  expect(consent.shown).toContain('why')
  consent.approve = () => {
    answer.projects[2].alias = 'renamed'
    return true
  }
  await run(search)
  expect(requests).toHaveLength(0)
  consent.approve = () => true
  const text = await run(search)
  expect(requests.map((u) => u.searchParams.get('project')).toSorted()).toEqual([
    'alpha',
    'beta',
    'home',
  ])
  expect(
    requests.every((u) => u.pathname === '/api/search' && u.searchParams.get('limit') === '3')
  ).toBe(true)
  expect(text).not.toContain('C-bait')
  expect(text).not.toContain('private-body')
  expect(text).not.toContain('memory_session_id')
  expect(JSON.parse(text).rows).toEqual(
    ['home', 'alpha', 'beta'].map((project) => ({
      project,
      id: 1,
      title: project,
      kind: 'observation',
      date: '2024-01-01',
      branch: '分支未核实',
    }))
  )
})

test('late producer: preview explains the selected projects without claiming branch evidence', async () => {
  const { run, projects } = fixture()
  const text = await run()
  expect(JSON.parse(text).targets[2]).toMatchObject({
    alias: 'B',
    checkout: projects[2].directory,
    project: 'beta',
    branch: '分支未核实',
  })
  expect(text).not.toContain('charlie')
  expect(text).toContain('费用')
})

test('child, disabled policy, ambiguous or expired selection and missing producer cannot expand scope', async () => {
  const { run, info, answer, install, projects } = fixture()
  info.parentID = 'parent'
  expect(await run()).toContain('primary_turn_required')
  info.parentID = ''
  install(policy, () => 'isolated')
  expect(await run()).toContain('policy_denied')
  Reflect.deleteProperty(globalThis, policy)
  expect(await run()).toContain('policy_denied')
  install(policy, () => 'inherit')
  answer.projects.push(projects[3])
  expect(await run()).toContain('invalid_selection')
  answer.projects.pop()
  answer.projects[2].alias = 'A'
  expect(await run()).toContain('invalid_selection')
  answer.projects[2].alias = 'B'
  answer.expiresAt = 1
  expect(await run()).toContain('expired')
  answer.projects = []
  expect(await run()).toContain('invalid_selection')
  install(selection, () => ({ ok: false, reason: 'permission_denied' }))
  expect(await run()).toContain('permission_denied')
  Reflect.deleteProperty(globalThis, selection)
  expect(await run()).toContain('selection_unavailable')
})
