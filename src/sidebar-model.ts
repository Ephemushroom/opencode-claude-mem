import { type CaptureStatus, readCaptureStatus } from './capture-status'
import { WorkerClient } from './worker-client'

export const POLL_INTERVAL_MS = 5000
const RECENT_SUMMARIES = 3
const RECENT_OBSERVATIONS = 3

export interface MemSidebarView {
  readonly healthy: boolean
  /** What this package's server part reported; null when it is not loaded. */
  readonly capture: CaptureStatus | null
  readonly project: string
  /** `project` when counts come from the Worker database; `all` for the global fallback. */
  readonly scope: 'project' | 'all'
  readonly totalObservations: number | null
  readonly totalSessions: number | null
  readonly totalSummaries: number | null
  readonly observations: number | null
  readonly sessions: number | null
  readonly summaries: number | null
  readonly queueDepth: number | null
  readonly isProcessing: boolean
  /** Start of the minute the ages are measured from; ticks once a minute. */
  readonly asOf: number
  readonly recentLoaded: boolean
  readonly recentSummaries: readonly { id: number; request: string; at: number | null }[]
  readonly recentObservations: readonly {
    id: number
    type: string
    title: string
    at: number | null
  }[]
}

export type RecentItemKind = 'summary' | 'observation'

export type Selection = { kind: RecentItemKind; id: number } | { kind: 'stats' }

const HTML_ENTITIES: Record<string, string> = {
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&amp;': '&',
}

export function decodeEntities(value: string): string {
  return value.replace(/&(?:lt|gt|quot|#39|amp);/g, (entity) => HTML_ENTITIES[entity] ?? entity)
}

/**
 * Drops the current project's name from a title: every row in this sidebar already belongs
 * to that project, so repeating it costs the space the rest of the title needs. Whole-token
 * matches only, so a name inside a longer word survives. Returns the input when nothing else
 * is left.
 */
export function stripProjectName(value: string, project: string): string {
  const decoded = decodeEntities(value)
  const name = project.trim()
  if (!name) {
    return decoded
  }
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)
  const stripped = decoded
    .replace(new RegExp(`(?<![\\w.@-])(?:[\\w.@-]+/)?${escaped}(?![\\w.-])`, 'giu'), ' ')
    .replaceAll(/\s{2,}/g, ' ')
    .replaceAll(/\s+([，。、；：,.:;])/g, '$1')
    .replace(/^[\s:：,，、;；·|–—-]+/u, '')
    .trim()
  return stripped || decoded
}

/** Single-column age, then a calendar date for older records. */
export function formatAge(at: number | null, now: number): string {
  if (at === null || !Number.isFinite(new Date(at).getTime())) {
    return '—'
  }
  const minutes = Math.floor(Math.max(0, now - at) / 60_000)
  if (minutes < 1) {
    return 'now'
  }
  if (minutes < 60) {
    return `${minutes}m`
  }
  const hours = Math.floor(minutes / 60)
  if (hours < 24) {
    return `${hours}h`
  }
  const days = Math.floor(hours / 24)
  if (days < 7) {
    return `${days}d`
  }
  const date = new Date(at)
  return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

export function formatCount(value: number | null): string {
  if (value === null) {
    return '—'
  }
  if (value < 10000) {
    return String(value)
  }
  const power = Math.floor(Math.log10(value) / 3)
  const scaled = value / 1000 ** power
  if (scaled >= 999.5) {
    return `1.0${' kMBTQ'[power + 1]}`
  }
  return scaled.toFixed(scaled >= 99.95 ? 0 : 1) + ' kMBTQ'[power]
}

export function viewKey(view: MemSidebarView): string {
  return JSON.stringify(view)
}

function readCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

export function emptyView(project: string, capture: CaptureStatus | null = null): MemSidebarView {
  return {
    healthy: false,
    capture,
    project,
    scope: 'all',
    totalObservations: null,
    totalSummaries: null,
    totalSessions: null,
    observations: null,
    sessions: null,
    summaries: null,
    queueDepth: null,
    isProcessing: false,
    asOf: 0,
    recentLoaded: false,
    recentSummaries: [],
    recentObservations: [],
  }
}

export async function readMemView(
  project: string,
  collapsed: boolean,
  directory = '',
  signal?: AbortSignal
): Promise<MemSidebarView> {
  const [stats, counts] = await Promise.all([
    WorkerClient.getStats(signal),
    WorkerClient.getProjectCounts(project),
  ])
  const capture = directory ? readCaptureStatus(directory) : null
  if (!stats) {
    return emptyView(project, capture)
  }

  // Recent items are only rendered when expanded — skip the extra requests
  // while collapsed to keep the poll loop cheap.
  const [recentSummaries, recentObservations] = collapsed
    ? [[], []]
    : await Promise.all([
        WorkerClient.getRecentSummaries(project, RECENT_SUMMARIES),
        WorkerClient.getRecentObservations(project, RECENT_OBSERVATIONS),
      ])

  const totalObservations = readCount(stats.database?.observations)
  const totalSummaries = readCount(stats.database?.summaries)
  const totalSessions = readCount(stats.database?.sessions)
  return {
    healthy: true,
    capture,
    project,
    scope: counts ? 'project' : 'all',
    totalObservations,
    totalSummaries,
    totalSessions,
    observations: counts ? counts.observations : totalObservations,
    sessions: counts ? counts.sessions : totalSessions,
    summaries: counts ? counts.summaries : totalSummaries,
    queueDepth: readCount(stats.processing?.queueDepth),
    isProcessing: stats.processing?.isProcessing === true,
    asOf: Math.floor(Date.now() / 60_000) * 60_000,
    recentLoaded: !collapsed,
    recentSummaries: recentSummaries.slice(0, RECENT_SUMMARIES),
    recentObservations: recentObservations.slice(0, RECENT_OBSERVATIONS),
  }
}

export interface MemDetail {
  readonly title: string
  readonly message: string
}

/** Same Worker snapshot as the navigation count, never the checkout's SQLite counts. */
export function statsDetail(view: MemSidebarView): MemDetail {
  return {
    title: 'All projects',
    message: [
      '### Worker totals',
      `- Observations: ${view.totalObservations ?? 'unknown'}`,
      `- Summaries: ${view.totalSummaries ?? 'unknown'}`,
      `- Sessions: ${view.totalSessions ?? 'unknown'}`,
      `- Queue depth: ${view.queueDepth ?? 'unknown'}`,
      '',
      'Read-only snapshot. Recent rows are filtered to the current project.',
    ].join('\n'),
  }
}

function field(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  return typeof value === 'string' ? decodeEntities(value).trim() : ''
}

/** `<item>` lists (summaries) or JSON string arrays (facts, files) as Markdown list items. */
function listLines(value: string, codeItems = false): string[] {
  const wrap = (item: string) => (codeItems ? `- \`${item.replaceAll('`', '')}\`` : `- ${item}`)
  const items = [...value.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((match) => match[1] ?? '')
  if (items.length > 0) {
    return items.map((item) => wrap(item.trim()))
  }
  if (value.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(value)
      if (Array.isArray(parsed)) {
        return parsed.filter((item) => typeof item === 'string').map(wrap)
      }
    } catch {
      // Not JSON: show the text as written.
    }
  }
  return value ? [value] : []
}

function section(heading: string, lines: readonly string[]): string[] {
  return lines.length > 0 ? ['', `### ${heading}`, ...lines] : []
}

function formatTime(record: Record<string, unknown>): string {
  const at = record['created_at_epoch']
  return typeof at === 'number' && Number.isFinite(at) ? new Date(at).toLocaleString() : ''
}

/** Dialog Markdown for one observation or session summary; null when the Worker has none. */
export function describeDetail(
  kind: RecentItemKind,
  id: number,
  record: Record<string, unknown> | null
): MemDetail | null {
  if (!record) {
    return null
  }
  const meta = [kind === 'observation' ? field(record, 'type') : 'session', formatTime(record)]
  if (kind === 'observation') {
    const subtitle = field(record, 'subtitle')
    return {
      title: `#${id} ${field(record, 'title')}`.trim(),
      message: [
        ...(subtitle ? [`*${subtitle}*`] : []),
        ...section('Narrative', listLines(field(record, 'narrative'))),
        ...section('Facts', listLines(field(record, 'facts'))),
        ...section('Files modified', listLines(field(record, 'files_modified'), true)),
        '',
        '---',
        '',
        [...meta, `\`get_observations([${id}])\``].filter(Boolean).join(' · '),
      ]
        .join('\n')
        .trim(),
    }
  }
  return {
    title: field(record, 'request') || `Session #${id}`,
    message: [
      ...section('Investigated', listLines(field(record, 'investigated'))),
      ...section('Learned', listLines(field(record, 'learned'))),
      ...section('Completed', listLines(field(record, 'completed'))),
      ...section('Next steps', listLines(field(record, 'next_steps'))),
      ...section('Notes', listLines(field(record, 'notes'))),
      '',
      '---',
      '',
      [...meta, `#${id}`].filter(Boolean).join(' · '),
    ]
      .join('\n')
      .trim(),
  }
}

export async function readDetail(kind: RecentItemKind, id: number): Promise<MemDetail | null> {
  return describeDetail(kind, id, await WorkerClient.getDetail(kind, id))
}
