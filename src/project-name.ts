import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isRecord, parseSettings, readSettingsRaw } from './worker-client'
import { execFileSync } from 'node:child_process'
import path from 'node:path'

export interface ProjectNameIO {
  git(directory: string, args: string[]): string
  exists(file: string): boolean
  isFile(file: string): boolean
  readFile(file: string): string
  realpath(directory: string): string
}

// Match SQLite NOCASE, not Unicode case folding or a path prefix.
export function matchesProject(value: unknown, project: string): boolean {
  const fold = (name: string) => name.replace(/[A-Z]/g, (c) => c.toLowerCase())
  return typeof value === 'string' && fold(value) === fold(project)
}

export interface ProjectNameOptions {
  strictMappings?: boolean
  env?: Record<string, string | undefined>
  rawSettings?: string | null
  home?: string
  temp?: string
  io?: Partial<ProjectNameIO>
}

const defaultIO: ProjectNameIO = {
  git: (directory, args) =>
    execFileSync('git', args, {
      cwd: directory,
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }),
  exists: existsSync,
  isFile: (file) => statSync(file).isFile(),
  readFile: (file) => readFileSync(file, 'utf8'),
  realpath: realpathSync,
}

function attempt<T>(read: () => T, fallback: T): T {
  try {
    return read()
  } catch {
    return fallback
  }
}

function pathsFor(directory: string): typeof path {
  return /^[a-z]:[\\/]|^\\\\/i.test(directory) || directory.includes('\\') ? path.win32 : path
}

function expandHome(directory: string, home: string): string {
  if (directory === '~') {
    return home
  }
  return directory.startsWith('~/') || directory.startsWith('~\\')
    ? pathsFor(home).join(home, directory.slice(2))
    : directory
}

function baseName(directory: string): string {
  const name = pathsFor(directory).basename(directory)
  if (name) {
    return name
  }
  const drive = directory.match(/^([a-z]):[\\/]/i)
  return drive ? `drive-${drive[1].toUpperCase()}` : 'unknown-project'
}

function globRegex(pattern: string, home: string): RegExp {
  const expanded = expandHome(pattern.replace(/\\/g, '/'), home).replace(/\\/g, '/')
  const escaped = expanded
    .replace(/[.+^${}()|[\]\\]/g, String.raw`\$&`)
    .replace(/(^|\/)\*\*(?=\/)/g, '$1<<<GLOBSTAR_DIR>>>')
    .replace(/\*\*/g, '<<<GLOBSTAR>>>')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/<<<GLOBSTAR>>>/g, '.*')
    .replace(/<<<GLOBSTAR_DIR>>>\//g, '(?:.*/)?')
  return new RegExp(`^${escaped}$`, 's')
}

function matchesPattern(directory: string, pattern: string, home: string): boolean {
  const normalized = directory.replace(/\\/g, '/')
  const trimmed = pattern.trim().replace(/[\\/]+$/, '') || pattern.trim()
  const regex = globRegex(trimmed, home)
  return (
    regex.test(normalized) ||
    regex.test(path.posix.basename(normalized)) ||
    (trimmed.replace(/\\/g, '/').endsWith('/**') &&
      globRegex(trimmed.slice(0, -3), home).test(normalized.replace(/\/+$/, '')))
  )
}

function environmentName(
  directory: string,
  value: unknown,
  home: string,
  io: ProjectNameIO,
  strict = false
): string | null {
  const entries: unknown =
    typeof value === 'string' ? attempt(() => JSON.parse(value), null) : value
  if (!Array.isArray(entries)) {
    return strict && value ? 'unknown-project' : null
  }
  const environments = entries.flatMap((entry) => {
    if (
      !isRecord(entry) ||
      typeof entry['name'] !== 'string' ||
      !Array.isArray(entry['patterns'])
    ) {
      return []
    }
    const name = entry['name'].trim()
    const patterns = entry['patterns'].filter(
      (pattern): pattern is string => typeof pattern === 'string' && Boolean(pattern.trim())
    )
    return name && patterns.length ? [{ name, patterns, entry }] : []
  })
  if (
    (strict && environments.length !== entries.length) ||
    environments.some(({ entry }) => {
      const { inherit } = entry
      return (
        'inherit' in entry &&
        (!Array.isArray(inherit) ||
          inherit.some((name) => typeof name !== 'string' || !name.trim() || name.includes(',')))
      )
    })
  ) {
    return strict ? 'unknown-project' : null
  }
  const candidates = [
    ...new Set([directory, attempt(() => io.realpath(directory), directory)]),
  ].flatMap((candidate) => [candidate, `${candidate.replace(/[\\/]+$/, '')}/`])
  const matched = environments.filter(({ patterns }) =>
    candidates.some((candidate) =>
      patterns.some((pattern) => attempt(() => matchesPattern(candidate, pattern, home), false))
    )
  )
  return strict && matched.length > 1 ? 'unknown-project' : (matched[0]?.name ?? null)
}

export function projectNameFromRemote(remote: string): string | null {
  const trimmed = remote.trim()
  if (
    !trimmed ||
    /^file:/i.test(trimmed) ||
    /^[/.~]/.test(trimmed) ||
    trimmed.startsWith(String.raw`\\`) ||
    /^[a-z]:[\\/]/i.test(trimmed)
  ) {
    return null
  }
  const cleaned = trimmed.replace(/\/+$/, '').replace(/\.git$/i, '')
  const url = cleaned.match(/^[a-z][a-z0-9+.-]*:\/\/[^/]+\/(.+)$/i)
  const scp = url ? null : cleaned.match(/^(?:[^/@\s]+@)?[^:/\s]+:(?!\/\/)(.+)$/)
  const remotePath = url?.[1] ?? scp?.[1]
  const segments = remotePath?.split('/').filter((segment) => segment && segment !== '_git')
  return segments?.length ? segments.slice(-2).join('/') : null
}

function isInside(directory: string, parent: string): boolean {
  const paths = pathsFor(directory)
  const relative = paths.relative(parent, directory)
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${paths.sep}`) && !paths.isAbsolute(relative))
  )
}

function markerRoot(
  directory: string,
  home: string,
  temp: string,
  config: string,
  io: ProjectNameIO
): string | null {
  const paths = pathsFor(directory)
  let current = paths.resolve(directory)
  const boundaries = [home, temp, config].flatMap((boundary) => {
    const absolute = paths.resolve(boundary)
    return [absolute, attempt(() => io.realpath(absolute), absolute)]
  })
  if (boundaries.slice(-2).some((boundary) => isInside(current, boundary))) {
    return null
  }
  for (let depth = 0; depth < 64; depth++) {
    const parent = paths.dirname(current)
    if (boundaries.includes(current) || parent === current) {
      return null
    }
    if (
      ['.claude-mem-project', '.claude-mem.json'].some((marker) =>
        attempt(() => io.exists(paths.join(current, marker)), false)
      )
    ) {
      return current
    }
    current = parent
  }
  return null
}

function checkoutName(root: string, name: string, io: ProjectNameIO): string {
  const paths = pathsFor(root)
  const gitFile = paths.join(root, '.git')
  if (!attempt(() => io.isFile(gitFile), false)) {
    return name
  }
  const gitdir = attempt(() => io.readFile(gitFile).trim(), '').match(/^gitdir:\s*(.+)$/s)?.[1]
  if (!gitdir) {
    return name
  }
  const target = paths.resolve(root, gitdir)
  const worktree = target.match(/^(.+)[/\\]\.git[/\\]worktrees[/\\]([^/\\]+)$/s)
  const submodule = target.match(/^(.+)[/\\]\.git[/\\]modules[/\\](.+)$/s)
  const bare = target.match(/^(.+)[/\\]worktrees[/\\]([^/\\]+)$/s)
  const parent = worktree?.[1] ?? submodule?.[1]
  if (parent) {
    const parentName = paths.basename(parent)
    if (!parentName) {
      return name
    }
    if (submodule) {
      const relative = paths.relative(parent, root)
      const suffix = relative && isInside(root, parent) ? relative.split(paths.sep).join('/') : name
      return `${parentName}/${suffix}`
    }
    return parentName === name ? parentName : `${parentName}/${name}`
  }
  if (bare && attempt(() => io.exists(paths.join(target, 'commondir')), false)) {
    let parentName = paths.basename(bare[1]).replace(/\.git$/, '')
    if (!parentName || parentName.startsWith('.')) {
      parentName = paths.basename(paths.dirname(bare[1]))
    }
    if (parentName) {
      return parentName === name ? parentName : `${parentName}/${name}`
    }
  }
  return name
}

export function resolveProjectName(directory: string, options: ProjectNameOptions = {}): string {
  if (!directory.trim()) {
    return 'unknown-project'
  }
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const io = { ...defaultIO, ...options.io }
  const cwd = expandHome(directory, home)
  const settings = parseSettings(
    options.rawSettings === undefined ? readSettingsRaw(env, home) : options.rawSettings
  )
  const environment = environmentName(
    cwd,
    env['CLAUDE_MEM_PROJECT_ENVIRONMENTS'] ?? settings['CLAUDE_MEM_PROJECT_ENVIRONMENTS'],
    home,
    io,
    options.strictMappings
  )
  if (environment) {
    return environment
  }
  const gitRoot = attempt(
    () => io.git(cwd, ['rev-parse', '--show-toplevel']).replace(/\n$/, ''),
    ''
  )
  const source = env['CLAUDE_MEM_PROJECT_NAME_SOURCE'] ?? settings['CLAUDE_MEM_PROJECT_NAME_SOURCE']
  if (
    gitRoot &&
    String(source ?? 'path')
      .trim()
      .toLowerCase() === 'git-remote'
  ) {
    const remote = attempt(() => io.git(gitRoot, ['remote', 'get-url', 'origin']), '')
    const name = projectNameFromRemote(remote)
    if (name) {
      return name
    }
  }
  const root =
    gitRoot ||
    markerRoot(
      cwd,
      home,
      options.temp ?? tmpdir(),
      env['CLAUDE_CONFIG_DIR'] || pathsFor(home).join(home, '.claude'),
      io
    ) ||
    cwd
  return checkoutName(gitRoot || cwd, baseName(root), io)
}

// Unlike sidebar labels, scoped reads cannot fall back to a directory name on broken Git.
export function checkoutIdentity(directory: string, env: Record<string, string | undefined>) {
  const cwd = realpathSync(directory)
  const root = attempt(
    () => defaultIO.git(cwd, ['rev-parse', '--show-toplevel']).replace(/\r?\n$/, ''),
    ''
  )
  const checkout = root ? realpathSync(root) : cwd
  if (!isInside(cwd, checkout)) {
    return null
  }
  // Git can skip a corrupt .git and report a valid ancestor instead.
  const stop = root ? checkout : null
  for (let dir = cwd; dir !== stop; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, '.git'))) {
      return null
    }
    if (dir === path.dirname(dir)) {
      break
    }
  }
  const head = root ? defaultIO.git(cwd, ['rev-parse', '--verify', 'HEAD^{commit}']).trim() : ''
  const rawSettings = readSettingsRaw(env)
  const project = resolveProjectName(directory, {
    env,
    rawSettings,
    strictMappings: true,
    io: { git: (dir, args) => (args[0] === 'rev-parse' ? root : defaultIO.git(dir, args)) },
  })
  // Detect switches between branches sharing a commit, not historical ownership.
  const ref = root ? defaultIO.git(cwd, ['rev-parse', '--symbolic-full-name', 'HEAD']).trim() : ''
  return { checkout, project, head, ref }
}
