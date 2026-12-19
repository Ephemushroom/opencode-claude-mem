import type { Detail, Entry, Kind, Page } from './contract'

export interface Target {
  serverId: string
  directory: string
  id: string
}

export interface BrowserState {
  target: Target
  kind: Kind
  compact: boolean | null
  filter: string
  page: Page | null
  error: '' | 'failed' | 'unavailable' | 'offline' | 'disconnected'
  pending: boolean
  selected: Entry | null
  detail: Detail | null
  detailError: '' | 'failed' | 'unavailable'
  paged: boolean
}

export function initial(target: Target): BrowserState {
  return {
    target: { serverId: target.serverId, directory: target.directory, id: target.id },
    kind: 'observation',
    compact: null,
    filter: '',
    page: null,
    error: '',
    pending: false,
    selected: null,
    detail: null,
    detailError: '',
    paged: false,
  }
}

export function sameTarget(a: Target | null, b: Target): boolean {
  return Boolean(a && a.id === b.id && a.directory === b.directory && a.serverId === b.serverId)
}

export function appendPage(first: Page, more: Page): Page {
  const ids = new Set(first.rows.map((row) => row.id))
  const rows = [...first.rows]
  for (const row of more.rows) {
    if (!ids.has(row.id)) {
      rows.push(row)
      ids.add(row.id)
    }
  }
  return {
    ...more,
    overview: {
      ...more.overview,
      activity: more.overview.scope === 'project' ? first.overview.activity : null,
    },
    rows,
    omitted: first.omitted || more.omitted,
  }
}

export function filterRows(rows: Entry[], query: string, type: string): Entry[] {
  const keyword = query.trim().toLowerCase()
  return rows.filter((row) => {
    if (type && type !== row.type) {
      return false
    }
    if (!keyword) {
      return true
    }
    return [row.title, `#${row.id}`, row.type, ...row.files].some((word) =>
      word.toLowerCase().includes(keyword)
    )
  })
}

export function reference(detail: Detail, t: (key: string) => string): string {
  const paragraphs = [detail.title]
  for (const section of detail.sections) {
    paragraphs.push(`${t(section.key)}: ${section.text}`)
  }
  if (detail.truncated) {
    paragraphs.push(t('truncated'))
  }
  const body = paragraphs
    .join('\n')
    .replace(/\r\n?|\u2028|\u2029/g, '\n')
    .split('\n')
  const header = `[Memory #${detail.id}] ${detail.kind} · ${t('reference')}`
  return `\n${header}\n${body.map((line) => `> ${line}`).join('\n')}\n`
}
