import {
  WorkerClient,
  isRecord,
  parseSettings,
  parseWorkerEndpoint,
  readSettingsRaw,
  resolveDatabasePath,
} from './worker-client'
import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs'
import { checkoutIdentity, matchesProject } from './project-name'
import { homedir } from 'node:os'
import { isAbsolute } from 'node:path'

interface ScopeHost {
  location: { directory: string }
  session: {
    get(
      input: { sessionID: string },
      options: { signal: AbortSignal }
    ): Promise<{
      id: string
      location: { directory: string }
    }>
  }
}

export function createCheckoutScope(
  host: ScopeHost,
  env: Record<string, string | undefined> = process.env,
  selected?: { directory: string; validate: (signal: AbortSignal) => Promise<boolean> }
) {
  const home = host.location.directory
  const directory = selected?.directory ?? home
  const unavailable = { state: 'unavailable' } as const
  const pending = new Map<string, { token: string; stamp: string; expires: number }>()
  async function current(sessionID: string, signal: AbortSignal, platform = 'opencode') {
    try {
      if (!/^[a-zA-Z0-9_-]{1,256}$/.test(sessionID)) {
        return null
      }
      const session = await host.session.get({ sessionID }, { signal })
      if (
        signal.aborted ||
        !isAbsolute(directory) ||
        session.id !== sessionID ||
        host.location.directory !== home ||
        session.location.directory !== home ||
        (selected && !(await selected.validate(signal)))
      ) {
        return null
      }
      accessSync(directory, constants.R_OK | constants.X_OK)
      const identity = checkoutIdentity(directory, env)
      if (
        !identity ||
        !identity.project.trim() ||
        matchesProject(identity.project, 'unknown-project') ||
        identity.project.includes(',') ||
        identity.project === '*'
      ) {
        return null
      }
      const raw = readSettingsRaw(env)
      const settings = parseSettings(raw)
      const path = resolveDatabasePath(env, raw, homedir())
      if (!path || env.CLAUDE_MEM_WORKER_URL || settings.CLAUDE_MEM_WORKER_URL) {
        return null
      }
      const { checkout, project } = identity
      const dirs = new Set<string>()
      if (existsSync(path)) {
        const { Database } = await import('bun:sqlite')
        const db = new Database(path, { readonly: true })
        try {
          // No prefix matching: even a nested directory can be a different checkout.
          const sources = db
            .query(`SELECT DISTINCT cwd FROM sdk_sessions WHERE project=? COLLATE NOCASE
            AND platform_source=? AND cwd IS NOT NULL LIMIT 33`)
            .all(project, platform)
          if (sources.length > 32) {
            return null
          }
          for (const source of sources) {
            if (!isRecord(source) || typeof source.cwd !== 'string' || !isAbsolute(source.cwd)) {
              return null
            }
            const cwd = realpathSync(source.cwd)
            if (cwd !== checkout && checkoutIdentity(cwd, env)?.checkout !== checkout) {
              return null
            }
            dirs.add(source.cwd)
          }
        } finally {
          db.close()
        }
      }
      const { dev, ino, mode } = statSync(directory)
      const stamp = JSON.stringify([
        identity,
        realpathSync(directory),
        dev,
        ino,
        mode,
        path,
        parseWorkerEndpoint(env, raw),
        env.CLAUDE_MEM_PROJECT_ENVIRONMENTS ?? settings.CLAUDE_MEM_PROJECT_ENVIRONMENTS,
        env.CLAUDE_MEM_PROJECT_NAME_SOURCE ?? settings.CLAUDE_MEM_PROJECT_NAME_SOURCE,
      ])
      return signal.aborted ? null : { ...identity, path, dirs, stamp }
    } catch {
      return null
    }
  }
  async function preview(sessionID: string, signal = AbortSignal.timeout(8000)) {
    pending.delete(sessionID)
    const scope = await current(sessionID, signal)
    if (!scope) {
      return unavailable
    }
    const { checkout, project, head, stamp } = scope
    const token = crypto.randomUUID()
    if (pending.size >= 128) {
      pending.clear()
    }
    pending.set(sessionID, { token, stamp, expires: Date.now() + 60000 })
    return {
      state: 'ready',
      checkout,
      project,
      branch: 'unverified',
      git: Boolean(head),
      token,
    } as const
  }
  async function search(
    sessionID: string,
    token: string,
    query: string,
    mode: string,
    signal = AbortSignal.timeout(8000)
  ) {
    const saved = pending.get(sessionID)
    if (!saved || saved.token !== token) {
      return unavailable
    }
    pending.delete(sessionID)
    if (mode === 'branch') {
      return { state: 'branch-unverified' } as const
    }
    if (mode !== 'project' || !query.trim() || query.length > 256 || Date.now() >= saved.expires) {
      return unavailable
    }
    const before = await current(sessionID, signal)
    if (!before?.dirs.size || before.stamp !== saved.stamp) {
      return unavailable
    }
    const items = await WorkerClient.searchProject(env, before.project, query, signal)
    if (!items) {
      return unavailable
    }
    try {
      const scope = await current(sessionID, signal)
      if (!scope || scope.stamp !== saved.stamp || Date.now() >= saved.expires) {
        return unavailable
      }
      const { Database } = await import('bun:sqlite')
      const db = new Database(scope.path, { readonly: true })
      try {
        // IDs are local to a kind; neither a merge target nor the filter proves ownership.
        const source =
          db.query(`SELECT s.cwd FROM observations o JOIN sdk_sessions s USING(memory_session_id)
          WHERE o.id=? AND o.memory_session_id=? AND o.project=? COLLATE NOCASE
          AND s.project=? COLLATE NOCASE AND s.platform_source='opencode'`)
        const rows = items.slice(0, 3).flatMap((item) => {
          if (
            !isRecord(item) ||
            typeof item.project !== 'string' ||
            !matchesProject(item.project, scope.project) ||
            item.platform_source !== 'opencode' ||
            typeof item.id !== 'number' ||
            !Number.isSafeInteger(item.id) ||
            item.id < 1 ||
            typeof item.memory_session_id !== 'string' ||
            !item.memory_session_id.trim() ||
            item.memory_session_id.length > 256 ||
            typeof item.created_at_epoch !== 'number' ||
            item.created_at_epoch <= 0 ||
            !Number.isFinite(new Date(item.created_at_epoch).getTime())
          ) {
            return []
          }
          const session = source.get(item.id, item.memory_session_id, scope.project, scope.project)
          if (
            !isRecord(session) ||
            typeof session.cwd !== 'string' ||
            !scope.dirs.has(session.cwd)
          ) {
            return []
          }
          return [
            {
              id: item.id,
              project: item.project,
              platform: item.platform_source,
              kind: 'observation',
              session: item.memory_session_id,
              at: item.created_at_epoch,
              title: typeof item.title === 'string' ? item.title.slice(0, 160) : '',
              branch: 'unverified',
            },
          ]
        })
        return { state: 'ready', rows, omitted: rows.length !== items.length } as const
      } finally {
        db.close()
      }
    } catch {
      return unavailable
    }
  }
  return { preview, search, current }
}
