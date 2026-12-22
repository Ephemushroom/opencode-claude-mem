import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { Database } from 'bun:sqlite'
import { createCheckoutScope } from './checkout-scope'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const clean: (() => void)[] = []
afterEach(() => {
  while (clean.length) {
    clean.pop()?.()
  }
})

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scope-')))
  clean.push(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, 'alpha')
  mkdirSync(directory)
  const session = { id: 'ses_one', location: { directory } }
  const host = { location: { directory }, session: { get: async () => session } }
  const env: Record<string, string> = { CLAUDE_MEM_DATA_DIR: root }
  const scope = createCheckoutScope(host, env)
  return { root, directory, host, session, env, scope }
}

function worker() {
  const f = fixture()
  const db = new Database(join(f.root, 'claude-mem.db'))
  clean.push(() => db.close())
  db.run(`CREATE TABLE sdk_sessions(memory_session_id TEXT, project TEXT, platform_source TEXT, cwd TEXT);
    CREATE TABLE observations(id INTEGER, memory_session_id TEXT, project TEXT);
    INSERT INTO observations VALUES (1,'m','alpha')`)
  db.run("INSERT INTO sdk_sessions VALUES ('m','alpha','opencode',?)", [f.directory])
  const requests: URL[] = []
  const row = {
    id: 1,
    memory_session_id: 'm',
    project: 'ALPHA',
    platform_source: 'opencode',
    created_at_epoch: 1704067200000,
    title: 'decision',
    narrative: 'private',
    branch: null,
  }
  const reply = { send: () => Response.json({ observations: [row] }) }
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      requests.push(new URL(request.url))
      return reply.send()
    },
  })
  clean.push(() => {
    void server.stop(true)
  })
  f.env.CLAUDE_MEM_WORKER_PORT = String(server.port)
  return { ...f, db, row, reply, requests }
}

async function token(scope: ReturnType<typeof createCheckoutScope>) {
  const view = await scope.preview('ses_one')
  if (view.state !== 'ready') {
    throw new Error('preview')
  }
  return view.token
}

test('strict branch, stale selections, ambiguous keys and empty searches never reach the Worker', async () => {
  const { scope, requests, env, session, directory, root, db } = worker()
  const search = (key: string, mode = 'project', query = 'why') =>
    scope.search('ses_one', key, query, mode)
  expect(await search(await token(scope), 'branch')).toEqual({ state: 'branch-unverified' })
  expect(await search(await token(scope), 'project', '  ')).toMatchObject({ state: 'unavailable' })
  const first = await token(scope)
  session.location.directory = root
  expect(await search(first)).toMatchObject({ state: 'unavailable' })
  session.location.directory = directory
  const next = await token(scope)
  env.CLAUDE_MEM_PROJECT_ENVIRONMENTS = JSON.stringify([{ name: 'other', patterns: [directory] }])
  expect(await search(next)).toMatchObject({ state: 'unavailable' })
  env.CLAUDE_MEM_PROJECT_ENVIRONMENTS = JSON.stringify([
    { name: 'unknown-project', patterns: [directory] },
  ])
  expect(await scope.preview('ses_one')).toMatchObject({ state: 'unavailable' })
  delete env.CLAUDE_MEM_PROJECT_ENVIRONMENTS
  const before = await token(scope)
  const shadow = join(root, 'elsewhere', 'alpha')
  mkdirSync(shadow, { recursive: true })
  db.run("INSERT INTO sdk_sessions VALUES ('foreign','Alpha','opencode',?)", [shadow])
  expect(await search(before)).toMatchObject({ state: 'unavailable' })
  expect(await scope.preview('ses_one')).toMatchObject({ state: 'unavailable' })
  expect(requests).toHaveLength(0)
})

test('lost session access during the read discards all rows and consumes the preview', async () => {
  const { scope, reply, requests, row, host } = worker()
  const key = await token(scope)
  reply.send = () => {
    host.session.get = async () => {
      throw new Error('revoked')
    }
    return Response.json({ observations: [row] })
  }
  expect(await scope.search('ses_one', key, 'why', 'project')).toEqual({ state: 'unavailable' })
  expect(await scope.search('ses_one', key, 'why', 'project')).toEqual({ state: 'unavailable' })
  expect(requests).toHaveLength(1)
})

test('reject merged origins, same-key foreign IDs, incomplete sources and redirects without retry', async () => {
  const { scope, requests, row, reply } = worker()
  const run = async () => scope.search('ses_one', await token(scope), 'why', 'project')
  reply.send = () =>
    Response.json({
      observations: [
        { ...row, project: 'charlie', merged_into_project: 'alpha', title: 'bait' },
        { ...row, id: 77, title: 'bait' },
        row,
      ],
    })
  const result = await run()
  expect(result).toMatchObject({ state: 'ready', omitted: true, rows: [{ id: 1 }] })
  expect(JSON.stringify(result)).not.toContain('bait')
  reply.send = () =>
    Response.json({
      observations: [
        { ...row, project: undefined },
        { ...row, platform_source: 'claude' },
        { ...row, memory_session_id: '' },
      ],
    })
  expect(await run()).toEqual({ state: 'ready', omitted: true, rows: [] })
  reply.send = () => Response.redirect(`${requests[0].origin}/other`)
  expect(await run()).toMatchObject({ state: 'unavailable' })
  expect(requests).toHaveLength(3)
})

test('explicit project read sends one bounded search and returns only a short, branch-unverified index', async () => {
  const { scope, requests } = worker()
  const view = await scope.preview('ses_one')
  if (view.state !== 'ready') {
    throw new Error('preview')
  }
  expect(requests).toHaveLength(0)
  expect(await scope.search('ses_one', view.token, 'why', 'project')).toEqual({
    state: 'ready',
    omitted: false,
    rows: [
      {
        id: 1,
        project: 'ALPHA',
        platform: 'opencode',
        kind: 'observation',
        session: 'm',
        at: 1704067200000,
        title: 'decision',
        branch: 'unverified',
      },
    ],
  })
  expect(requests).toHaveLength(1)
  expect(requests[0].pathname).toBe('/api/search')
  expect(Object.fromEntries(requests[0].searchParams)).toEqual({
    query: 'why',
    project: 'alpha',
    type: 'observations',
    platformSource: 'opencode',
    viewer: 'true',
    format: 'json',
    deep: 'false',
    includeTranscripts: 'false',
    orderBy: 'date_desc',
    limit: '3',
    offset: '0',
  })
})

test('only the active session can preview its non-Git checkout; no branch proof', async () => {
  const { scope, directory, session } = fixture()
  expect(await scope.preview('ses_one')).toMatchObject({
    state: 'ready',
    checkout: directory,
    project: 'alpha',
    branch: 'unverified',
    git: false,
  })
  expect(await scope.preview('ses_other')).toMatchObject({ state: 'unavailable' })
  session.location.directory += '/moved'
  expect(await scope.preview('ses_one')).toMatchObject({ state: 'unavailable' })
})

test('a broken nested checkout never inherits the Home repository identity', async () => {
  const { root, directory, scope } = fixture()
  execFileSync('git', ['init', root], { stdio: 'ignore' })
  execFileSync(
    'git',
    [
      '-C',
      root,
      '-c',
      'user.name=test',
      '-c',
      'user.email=t@example.com',
      'commit',
      '--allow-empty',
      '-m',
      'fixture',
    ],
    { stdio: 'ignore' }
  )
  mkdirSync(join(directory, '.git'))
  await Bun.write(join(directory, '.git', 'HEAD'), 'broken')
  expect(await scope.preview('ses_one')).toMatchObject({ state: 'unavailable' })
})

test('ambiguous environment mappings do not fall back to the first matching key', async () => {
  const { directory, env, scope } = fixture()
  env.CLAUDE_MEM_PROJECT_ENVIRONMENTS = JSON.stringify([
    { name: 'one', patterns: [directory] },
    { name: 'two', patterns: ['alpha'] },
  ])
  expect(await scope.preview('ses_one')).toMatchObject({ state: 'unavailable' })
  env.CLAUDE_MEM_PROJECT_ENVIRONMENTS = 'broken'
  expect(await scope.preview('ses_one')).toMatchObject({ state: 'unavailable' })
})

test('resolve a linked worktree independently, including remote and environment modes; reject unborn HEAD', async () => {
  const { root, directory, scope, env } = fixture()
  const main = join(root, 'main')
  mkdirSync(main)
  const git = (...args: string[]) => execFileSync('git', ['-C', main, ...args], { stdio: 'ignore' })
  git('init')
  const parent = createCheckoutScope(
    {
      location: { directory: main },
      session: {
        get: async () => ({ id: 's', location: { directory: main } }),
      },
    },
    env
  )
  expect(await parent.preview('s')).toMatchObject({ state: 'unavailable' })
  git(
    '-c',
    'user.name=test',
    '-c',
    'user.email=t@example.com',
    'commit',
    '--allow-empty',
    '-m',
    'fixture'
  )
  git('worktree', 'add', '--detach', directory)
  expect(await scope.preview('ses_one')).toMatchObject({
    git: true,
    checkout: directory,
    project: 'main/alpha',
    branch: 'unverified',
  })
  git('remote', 'add', 'origin', 'git@example.com:org/repo.git')
  env.CLAUDE_MEM_PROJECT_NAME_SOURCE = 'git-remote'
  expect(await scope.preview('ses_one')).toMatchObject({ project: 'org/repo' })
  env.CLAUDE_MEM_PROJECT_ENVIRONMENTS = JSON.stringify([{ name: 'mapped', patterns: [directory] }])
  expect(await scope.preview('ses_one')).toMatchObject({ project: 'mapped' })
})
