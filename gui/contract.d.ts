// Shared wire types only. Desktop never loads the server, its dependencies or settings.
export type Kind = 'observation' | 'summary'
export type Capture = 'on' | 'off' | 'unknown'
export interface Overview {
  project: string
  capture: Capture
  online: boolean
  queue: number | null
  processing: boolean
  scope: 'project' | 'all'
  observations: number | null
  summaries: number | null
  sessions: number | null
  activity: number[] | null
}

export interface Entry {
  id: number
  kind: Kind
  title: string
  type: string
  at: number | null
  files: string[]
  project: string
  source: string
  branch: string
  session: string
}

export interface Detail extends Entry {
  sections: { key: string; text: string }[]
  truncated: boolean
}

export interface Page {
  state: 'ready' | 'offline' | 'failed'
  overview: Overview
  rows: Entry[]
  next: number | null
  limited: boolean
  omitted: boolean
}
export type PageResult = Page | { state: 'unavailable' }
export type DetailResult =
  | { state: 'ready'; project: string; detail: Detail }
  | { state: 'unavailable' | 'failed' | 'offline' }
