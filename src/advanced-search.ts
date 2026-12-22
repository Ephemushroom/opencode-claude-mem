import { WorkerClient, isRecord, parseSettings, readSettingsRaw } from './worker-client'
import type { Database } from 'bun:sqlite'
import { createCheckoutScope } from './checkout-scope'
import { createHash } from 'node:crypto'

type Host = Parameters<typeof createCheckoutScope>[0]
export interface Call {
  sessionID: string
  signal?: AbortSignal
}

const day = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Inclusive UTC day' }
const memoryJoin = 'r.memory_session_id=s.memory_session_id AND r.project=s.project COLLATE NOCASE'
const contentJoin = 'r.session_db_id=s.id AND r.content_session_id=s.content_session_id'
// Only these constant fragments enter SQL. Even the index never selects raw text or I/O.
const sources = {
  observation: {
    table: 'observations',
    join: memoryJoin,
    field: 'title',
    label: 'substr(r.title,1,120)',
  },
  summary: {
    table: 'session_summaries',
    join: memoryJoin,
    field: 'request',
    label: "'Session summary'",
  },
  prompt: {
    table: 'user_prompts',
    join: contentJoin,
    field: 'prompt_text',
    label: "'User prompt'",
  },
  event: {
    table: 'transcript_events',
    join: 'r.session_db_id=s.id',
    field: 'slot',
    label: "'Archive event'",
  },
  tool: {
    table: 'tool_uses',
    join: `${contentJoin} AND r.project=s.project COLLATE NOCASE AND r.platform_source=s.platform_source`,
    field: 'tool_name',
    label: 'substr(r.tool_name,1,120)',
  },
}
const properties = {
  query: { type: 'string', minLength: 1, maxLength: 256 },
  platform: { type: 'string', enum: ['opencode', 'claude'] },
  kind: { type: 'string', enum: Object.keys(sources) },
  cursor: {
    type: 'string',
    description: 'Repeat identical filters with this single-use cursor within 60 seconds.',
  },
  start: day,
  end: day,
  limit: { type: 'integer', minimum: 1, maximum: 10 },
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function date(value: unknown, fallback: number) {
  if (value === undefined) {
    return fallback
  }
  if (typeof value !== 'string' || !new RegExp(day.pattern).test(value)) {
    return NaN
  }
  const ms = Date.parse(value)
  return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(value) ? ms : NaN
}

export function archiveEnabled(env: Record<string, string | undefined>) {
  const archive = 'CLAUDE_MEM_TRANSCRIPT_ARCHIVE_ENABLED'
  return (
    String(env[archive] ?? parseSettings(readSettingsRaw(env))[archive] ?? true).toLowerCase() ===
    'true'
  )
}

export function createAdvancedSearch(
  host: Host,
  env: Record<string, string | undefined> = process.env,
  bind?: (
    db: Database,
    stamp: string,
    sessionID: string,
    id: number,
    project: string,
    at: string,
    title: string
  ) => string | undefined,
  scope = createCheckoutScope(host, env)
) {
  const pages = new Map<
    string,
    { filters: string; stamp: string; digest: string; offset: number; expires: number }
  >()
  const restart = { reason: 'Scope, cursor or index changed; restart without cursor' }
  async function search(input: unknown, call: Call) {
    if (
      !isRecord(input) ||
      Object.keys(input).some((key) => !Object.hasOwn(properties, key)) ||
      typeof input.query !== 'string' ||
      !input.query.trim() ||
      input.query.length > 256 ||
      input.query.includes('\0')
    ) {
      return { reason: 'invalid filters' }
    }
    const { platform = 'opencode', kind = 'observation', limit = 5 } = input
    const start = date(input.start, 1)
    const end = date(input.end, 253402214400000) + 86400000
    if (
      !(start < end) ||
      typeof limit !== 'number' ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 10 ||
      (platform !== 'opencode' && platform !== 'claude') ||
      typeof kind !== 'string' ||
      !Object.hasOwn(sources, kind)
    ) {
      return { reason: 'Use valid inclusive UTC dates YYYY-MM-DD, supported source and limit 1–10' }
    }
    const filters = JSON.stringify([call.sessionID, input.query, platform, kind, start, end, limit])
    const saved = typeof input.cursor === 'string' ? pages.get(input.cursor) : undefined
    if (
      input.cursor !== undefined &&
      (!saved || saved.filters !== filters || saved.expires <= Date.now())
    ) {
      return restart
    }
    const timeout = AbortSignal.timeout(5000)
    const signal = call.signal ? AbortSignal.any([timeout, call.signal]) : timeout
    const before = await scope.current(call.sessionID, signal, platform)
    if (saved && before?.stamp !== saved.stamp) {
      return restart
    }
    if (!before?.dirs.size) {
      return {
        reason:
          'Checkout or session cwd not verified; requires local Worker 17.17.0 and matching local database',
      }
    }
    const version = await WorkerClient.localVersion(env, signal)
    if (version !== '17.17.0') {
      return { reason: 'requires local Worker 17.17.0' }
    }
    const { Database } = await import('bun:sqlite')
    const current = await scope.current(call.sessionID, signal, platform)
    if (!current || current.stamp !== before.stamp) {
      return restart
    }
    const { project, dirs, path } = current
    if (kind === 'event' && !archiveEnabled(env)) {
      return { reason: 'Archive disabled' }
    }
    const source = sources[kind as keyof typeof sources]
    const db = new Database(path, { readonly: true })
    try {
      const matches = db
        .query(`SELECT r.id, r.created_at_epoch AS at, ${source.label} AS title, s.cwd, s.id AS session, count(*) AS owners
        FROM ${source.table} r JOIN sdk_sessions s ON ${source.join}
        WHERE s.project=? COLLATE NOCASE AND s.platform_source=? AND s.cwd IS NOT NULL
        AND r.created_at_epoch>=? AND r.created_at_epoch<? AND instr(lower(r.${source.field}),lower(?))>0
        GROUP BY r.id ORDER BY r.created_at_epoch DESC,r.id DESC LIMIT 101`)
        .all(project, platform, start, end, input.query.trim())
      const rows = matches.flatMap((row) => {
        if (
          !isRecord(row) ||
          row.owners !== 1 ||
          typeof row.cwd !== 'string' ||
          !dirs.has(row.cwd) ||
          !positive(row.at) ||
          !positive(row.id) ||
          !positive(row.session)
        ) {
          return []
        }
        return [
          {
            project,
            platform,
            kind,
            id: row.id,
            at: new Date(row.at).toISOString(),
            branch: 'unverified',
            title: typeof row.title === 'string' ? row.title : '',
          },
        ]
      })
      const digest = createHash('sha256').update(JSON.stringify(matches)).digest('hex')
      if (
        saved &&
        (!pages.delete(String(input.cursor)) ||
          saved.digest !== digest ||
          saved.expires <= Date.now())
      ) {
        return restart
      }
      const offset = saved?.offset ?? 0
      const next = Math.min(offset + limit, 100)
      const cursor = next < Math.min(rows.length, 100) ? crypto.randomUUID() : undefined
      if (cursor) {
        if (pages.size >= 128) {
          pages.clear()
        }
        pages.set(cursor, {
          filters,
          stamp: current.stamp,
          digest,
          offset: next,
          expires: Date.now() + 60000,
        })
      }
      const page = rows.slice(offset, next)
      if (bind && kind === 'observation' && platform === 'opencode') {
        for (const row of page) {
          const hit = bind(db, current.stamp, call.sessionID, row.id, project, row.at, row.title)
          if (hit) {
            Object.assign(row, { hit })
          }
        }
      }
      return {
        rows: page,
        cursor,
        truncated: matches.length > 100,
        omitted: rows.length !== matches.length,
      }
    } finally {
      db.close()
    }
  }
  return {
    name: 'advanced_search',
    options: { namespace: 'claude_mem' },
    description:
      'On request only: literal search in verified current project (branch unverified). Observation title (default), summary request, user prompt, archive slot or tool name. Local short index, newest then ID descending, 5 per page, max 10/page and 100 total.',
    input: { type: 'object', properties, required: ['query'], additionalProperties: false },
    async execute(input: unknown, call: Call) {
      try {
        const result = await search(input, call)
        return { content: JSON.stringify(call.signal?.aborted ? { reason: 'cancelled' } : result) }
      } catch {
        return { content: JSON.stringify({ reason: 'local index unavailable' }) }
      }
    },
  }
}
