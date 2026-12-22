import type {
  Capture,
  Detail,
  DetailResult,
  Entry,
  Kind,
  Overview,
  PageResult,
} from '../gui/contract'
import { WorkerClient, isRecord, readWorkerSetting } from './worker-client'
import { decodeEntities, readMemView } from './sidebar-model'
import { matchesProject, resolveProjectName } from './project-name'
import type { Plugin } from '@opencode/plugin'
import { Rpc } from '@opencode/plugin/rpc'
import { createCheckoutScope } from './checkout-scope'

const PAGE_SIZE = 20
const MAX_OFFSET = 10000
const common = {
  sessionId: { type: 'string', minLength: 1, maxLength: 256 },
  kind: { type: 'string', enum: ['observation', 'summary'] },
}
const output = { type: 'object', required: ['state'], properties: { state: { type: 'string' } } }

export const MemoryRpc = Rpc.define({
  id: 'opencode-claude-mem',
  methods: {
    scopePreview: {
      input: {
        type: 'object',
        properties: { sessionId: common.sessionId },
        required: ['sessionId'],
        additionalProperties: false,
      },
      output,
    },
    scopeSearch: {
      input: {
        type: 'object',
        properties: {
          sessionId: common.sessionId,
          token: { type: 'string', minLength: 1, maxLength: 64 },
          query: { type: 'string', minLength: 1, maxLength: 256 },
          mode: { type: 'string', enum: ['project', 'branch'] },
        },
        required: ['sessionId', 'token', 'query', 'mode'],
        additionalProperties: false,
      },
      output,
    },
    page: {
      input: {
        type: 'object',
        properties: { ...common, offset: { type: 'integer', minimum: 0, maximum: MAX_OFFSET } },
        required: ['sessionId', 'kind', 'offset'],
        additionalProperties: false,
      },
      output,
    },
    detail: {
      input: {
        type: 'object',
        properties: {
          ...common,
          id: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
        },
        required: ['sessionId', 'kind', 'id'],
        additionalProperties: false,
      },
      output,
    },
  },
  events: {},
})

type RecordData = Record<string, unknown>

function text(value: unknown): string {
  return typeof value === 'string' ? decodeEntities(value).trim() : ''
}

function lines(value: unknown): string[] {
  const raw = text(value)
  let items = value
  if (raw.startsWith('[')) {
    try {
      items = JSON.parse(typeof value === 'string' ? value : raw)
    } catch {
      // Some Workers store prose rather than a JSON list.
    }
  }
  if (Array.isArray(items)) {
    return items.map(text).filter(Boolean)
  }
  const parts = [...raw.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => m[1].trim())
  return parts.length ? parts : [raw].filter(Boolean)
}

function epoch(value: unknown): number | null {
  if (typeof value !== 'number' || value <= 0) {
    return null
  }
  const ms = value < 100000000000 ? value * 1000 : value
  return Number.isFinite(new Date(ms).getTime()) ? ms : null
}

function files(item: RecordData): string[] {
  return [
    ...new Set(['files_read', 'files_modified', 'files_edited'].flatMap((k) => lines(item[k]))),
  ]
}

function title(item: RecordData, kind: Kind): string {
  return kind === 'summary' ? text(item.request) : text(item.title) || text(item.subtitle)
}

function entry(item: unknown, project: string, kind: Kind): Entry | null {
  if (
    !isRecord(item) ||
    typeof item.id !== 'number' ||
    !Number.isSafeInteger(item.id) ||
    item.id < 1
  ) {
    return null
  }
  if (
    !matchesProject(item.project, project) &&
    !matchesProject(item.merged_into_project, project)
  ) {
    return null
  }
  return {
    id: item.id,
    kind,
    title: title(item, kind).slice(0, 512),
    type: kind === 'summary' ? 'summary' : text(item.type).slice(0, 64),
    at: epoch(item.created_at_epoch),
    files: files(item)
      .slice(0, 32)
      .map((file) => file.slice(0, 512)),
    project: text(item.project).slice(0, 512) || project,
    source: text(item.platform_source).slice(0, 128),
    branch: text(item.branch).slice(0, 512),
    session: (
      text(item.content_session_id) ||
      text(item.session_id) ||
      text(item.memory_session_id)
    ).slice(0, 256),
  }
}

function describe(row: Entry, item: RecordData): Detail {
  const fields =
    row.kind === 'summary'
      ? ['investigated', 'learned', 'completed', 'next_steps', 'notes']
      : ['subtitle', 'narrative', 'text', 'facts', 'concepts']
  const sections: Detail['sections'] = []
  const heading = title(item, row.kind)
  let truncated = heading.length > 4096
  let remaining = 64000
  for (const key of [...fields, 'files_read', 'files_modified', 'files_edited']) {
    const body = lines(item[key]).join('\n')
    if (body && body !== heading && !sections.some((section) => section.text === body)) {
      if (body.length > remaining) {
        truncated = true
      }
      if (remaining > 0) {
        sections.push({ key, text: body.slice(0, remaining) })
        remaining -= Math.min(body.length, remaining)
      }
    }
  }
  return { ...row, title: heading.slice(0, 4096), sections, truncated }
}

async function page(
  project: string,
  kind: Kind,
  offset: number,
  capture: () => Capture,
  signal: AbortSignal
): Promise<PageResult> {
  const [view, feed] = await Promise.all([
    readMemView(project, true, '', signal),
    WorkerClient.getPage(kind, project, offset, PAGE_SIZE, signal),
  ])
  const online =
    view.healthy || Array.isArray(feed?.items) || (await WorkerClient.reachable(signal))
  const overview: Overview = {
    project,
    online,
    capture: capture(),
    scope: view.scope,
    observations: view.observations,
    summaries: view.summaries,
    sessions: view.sessions,
    queue: view.queueDepth,
    processing: view.isProcessing,
    activity:
      view.scope === 'project' && offset === 0
        ? await WorkerClient.getProjectActivity(project)
        : null,
  }
  if (
    !feed ||
    !Array.isArray(feed.items) ||
    feed.items.length > PAGE_SIZE ||
    (feed.offset !== undefined && feed.offset !== offset)
  ) {
    return {
      state: online ? 'failed' : 'offline',
      rows: [],
      overview,
      next: null,
      limited: false,
      omitted: false,
    }
  }
  const rows: Entry[] = []
  for (const item of feed.items) {
    const row = entry(item, project, kind)
    if (row) {
      rows.push(row)
    }
  }
  const count = feed.items.length
  const more =
    count > 0 && (feed.hasMore === true || (feed.hasMore === undefined && count === PAGE_SIZE))
  const limited = feed.offsetCapReached === true || (more && offset + count > MAX_OFFSET)
  return {
    state: 'ready',
    overview,
    rows,
    next: more && !limited ? offset + count : null,
    limited,
    omitted: rows.length !== count,
  }
}

export async function registerMemoryRpc(ctx: Plugin.Context, capture: () => Capture) {
  const { directory } = ctx.location
  let project: string | undefined = undefined
  const current = async (id: string, signal: AbortSignal) => {
    const session = await ctx.session.get({ sessionID: id }, { signal })
    return !signal.aborted && session.id === id && session.location.directory === directory
  }
  const read = async <T extends PageResult | DetailResult>(
    input: unknown,
    field: 'offset' | 'id',
    cancelled: AbortSignal,
    run: (name: string, kind: Kind, n: number, signal: AbortSignal) => Promise<T>
  ): Promise<T | { state: 'unavailable' }> => {
    const unavailable = { state: 'unavailable' } as const
    try {
      if (
        !isRecord(input) ||
        Object.keys(input).length !== 3 ||
        readWorkerSetting('CLAUDE_MEM_WORKER_URL')
      ) {
        return unavailable
      }
      const { sessionId, kind } = input
      const n = input[field]
      if (
        typeof sessionId !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,256}$/.test(sessionId) ||
        (kind !== 'summary' && kind !== 'observation') ||
        typeof n !== 'number' ||
        !Number.isSafeInteger(n) ||
        (field === 'id' ? n < 1 : n < 0 || n > MAX_OFFSET)
      ) {
        return unavailable
      }
      const signal = AbortSignal.any([cancelled, AbortSignal.timeout(8000)])
      if (!(await current(sessionId, signal))) {
        return unavailable
      }
      project ??= resolveProjectName(directory)
      if (!project || project === 'unknown-project') {
        return unavailable
      }
      const workerSignal = AbortSignal.any([signal, AbortSignal.timeout(6000)])
      const result = await run(project, kind, n, workerSignal)
      return (await current(sessionId, signal)) ? result : unavailable
    } catch {
      return unavailable
    }
  }
  const scope = createCheckoutScope(ctx)
  const deadline = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(8000)])
  return ctx.rpc.register(MemoryRpc, {
    scopePreview: async (input, context) => {
      if (!isRecord(input) || typeof input.sessionId !== 'string') {
        return { state: 'unavailable' }
      }
      return scope.preview(input.sessionId, deadline(context.signal))
    },
    scopeSearch: async (input, context) => {
      if (
        !isRecord(input) ||
        typeof input.sessionId !== 'string' ||
        typeof input.token !== 'string' ||
        typeof input.query !== 'string' ||
        typeof input.mode !== 'string'
      ) {
        return { state: 'unavailable' }
      }
      return scope.search(
        input.sessionId,
        input.token,
        input.query,
        input.mode,
        deadline(context.signal)
      )
    },
    page: (input, context) =>
      read<PageResult>(input, 'offset', context.signal, (name, kind, offset, signal) =>
        page(name, kind, offset, capture, signal)
      ),
    detail: (input, context) =>
      read<DetailResult>(input, 'id', context.signal, async (name, kind, id, signal) => {
        const item = await WorkerClient.getDetail(kind, id, signal)
        if (!item) {
          return { state: (await WorkerClient.reachable(signal)) ? 'failed' : 'offline' }
        }
        const row = entry(item, name, kind)
        if (!row || row.id !== id) {
          return { state: 'unavailable' }
        }
        return { state: 'ready', project: name, detail: describe(row, item) }
      }),
  })
}
