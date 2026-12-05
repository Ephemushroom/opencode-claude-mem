import {
  type ProjectNameIO,
  type ProjectNameOptions,
  projectNameFromRemote,
  resolveProjectName,
} from './project-name'
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

function unavailable(): never {
  throw new Error('Unavailable filesystem or git')
}

function fixture(overrides: ProjectNameOptions = {}): ProjectNameOptions {
  return {
    env: {},
    rawSettings: null,
    home: '/home/user',
    temp: '/tmp',
    ...overrides,
    io: {
      git: unavailable,
      exists: () => false,
      isFile: () => false,
      readFile: unavailable,
      realpath: (directory) => directory,
      ...overrides.io,
    },
  }
}

function mapped(pattern: string, options: ProjectNameOptions = {}): ProjectNameOptions {
  return fixture({
    rawSettings: JSON.stringify({
      CLAUDE_MEM_PROJECT_ENVIRONMENTS: [{ name: 'mapped', patterns: [pattern] }],
    }),
    ...options,
  })
}

describe('environment mappings', () => {
  test.each([
    ['/work/home', '/work/home'],
    ['/work/home', '/work/**'],
    ['/work', '/work/**'],
    ['/work/home/src', '/work/**'],
    ['/work/home', '/work/**/home'],
    ['/work/deep/home', '/work/**/home'],
    ['/work/home', '**/home'],
    ['/work/home', 'ho?e'],
    ['/work/home', 'hom*'],
    ['/work/home', ' /work/home/ '],
    ['/work/home', '/work/home/*'],
    ['/work/a.b+[test](x)', '/work/a.b+[test](x)'],
    ['~/work/home', '~/work/**'],
    ['~', '/home/user'],
    [String.raw`D:\work\home`, 'D:/work/**'],
    ['D:/work/home', String.raw`D:\work\**`],
  ])('Given cwd %s and pattern %s, when resolved, then it matches', (cwd, pattern) => {
    expect(resolveProjectName(cwd, mapped(pattern))).toBe('mapped')
  })

  test.each([
    ['/work/home/src', '/work/*'],
    ['/work/home', 'Home'],
    ['/work/homes', 'ho?e'],
    ['/work/home', '/other/**'],
    ['/work/axb', '/work/a.b'],
    ['/work/home', ''],
  ])('Given cwd %s and pattern %s, when unmatched, then it uses the path', (cwd, pattern) => {
    expect(resolveProjectName(cwd, mapped(pattern))).toBe(cwd.split('/').at(-1) ?? '')
  })

  test('Given a symlink, when its realpath matches, then the mapping wins before git', () => {
    const calls: string[] = []
    const options = mapped('/real/project/*', {
      io: {
        realpath: () => '/real/project',
        git: (directory) => {
          calls.push(directory)
          return '/git/root'
        },
      },
    })
    expect(resolveProjectName('/link', options)).toBe('mapped')
    expect(calls).toEqual([])
  })

  test('Given a failed realpath, when the original cwd matches, then the mapping survives', () => {
    expect(
      resolveProjectName('/work/home', mapped('home', { io: { realpath: unavailable } }))
    ).toBe('mapped')
  })

  test('Given an unresolved trailing slash, when only the slashless path matches, then it falls back', () => {
    expect(
      resolveProjectName(
        '/work/home/',
        mapped('/work/home', {
          io: { realpath: unavailable },
        })
      )
    ).toBe('home')
  })

  test.each([false, true])(
    'Given settings with stringified=%s mappings, when parsed, then arrays and strings both work',
    (stringified) => {
      const entries = [{ name: ' settings-name ', patterns: ['home'], inherit: ['parent'] }]
      const rawSettings = `\uFEFF${JSON.stringify({
        env: { CLAUDE_MEM_PROJECT_ENVIRONMENTS: stringified ? JSON.stringify(entries) : entries },
      })}`
      expect(resolveProjectName('/work/home', fixture({ rawSettings }))).toBe('settings-name')
    }
  )

  test('Given overlapping env mappings and settings, when resolved, then the first env match wins', () => {
    const options = mapped('home', {
      env: {
        CLAUDE_MEM_PROJECT_NAME_SOURCE: 'git-remote',
        CLAUDE_MEM_PROJECT_ENVIRONMENTS: JSON.stringify([
          { name: 'first', patterns: ['home'] },
          { name: 'second', patterns: ['**'] },
        ]),
      },
      io: { git: () => '/git/root' },
    })
    expect(resolveProjectName('/work/home', options)).toBe('first')
  })

  test.each(['', ' ', '{broken', '{}', 'null', '42', '[]'])(
    'Given env value %s, when invalid or empty, then it suppresses settings mappings',
    (value) => {
      expect(
        resolveProjectName(
          '/work/home',
          mapped('home', {
            env: { CLAUDE_MEM_PROJECT_ENVIRONMENTS: value },
          })
        )
      ).toBe('home')
    }
  )

  test('Given malformed entries, when parsed, then valid entries still match', () => {
    const entries = [
      null,
      42,
      {},
      { name: ' ', patterns: ['*'] },
      { name: 'bad', patterns: 'home' },
      { name: 'bad', patterns: [null, 1, ' '] },
      { name: 'valid', patterns: [null, false, 'home'] },
    ]
    const rawSettings = JSON.stringify({ CLAUDE_MEM_PROJECT_ENVIRONMENTS: entries })
    expect(resolveProjectName('/work/home', fixture({ rawSettings }))).toBe('valid')
  })

  test.each([null, 'parent', [''], [42], ['a,b']])(
    'Given invalid inherit %j, when parsed, then it falls back without throwing',
    (inherit) => {
      const rawSettings = JSON.stringify({
        CLAUDE_MEM_PROJECT_ENVIRONMENTS: [{ name: 'mapped', patterns: ['home'], inherit }],
      })
      expect(resolveProjectName('/work/home', fixture({ rawSettings }))).toBe('home')
    }
  )
})

describe('origin remote names', () => {
  test.each([
    ['https://github.com/owner/repo.git', 'owner/repo'],
    [' SSH://git@host:2222/team/repo.GIT/// ', 'team/repo'],
    ['git@host:owner/repo.git', 'owner/repo'],
    ['host:repo', 'repo'],
    ['https://host/group/team/repo', 'team/repo'],
    ['https://host/org/project/_git/repo', 'project/repo'],
    ['https://host//owner///repo.git', 'owner/repo'],
    ['git://host/repo.git', 'repo'],
  ])('Given remote %s, when parsed, then its project is %s', (remote, expected) => {
    expect(projectNameFromRemote(remote)).toBe(expected)
  })

  test.each([
    '',
    ' ',
    'file:///repo',
    'FILE:repo',
    '/repo',
    './repo',
    '../repo',
    '~/repo',
    String.raw`\\server\repo`,
    String.raw`C:\repo`,
    'C:/repo',
    'repo',
    'https://host',
    'https://host/',
    'https://host/_git',
    'host:',
    'host://',
  ])('Given unusable remote %s, when parsed, then it returns null', (remote) =>
    expect(projectNameFromRemote(remote)).toBeNull()
  )

  test.each([
    [undefined, ' GiT-ReMoTe ', 'owner/repo'],
    [' GIT-REMOTE ', 'path', 'owner/repo'],
    ['', 'git-remote', 'root'],
    ['path', 'git-remote', 'root'],
    ['invalid', 'git-remote', 'root'],
  ])(
    'Given env source %s and setting %s, when resolved, then it returns %s',
    (source, setting, expected) => {
      const calls: [string, string[]][] = []
      const options = fixture({
        env: { CLAUDE_MEM_PROJECT_NAME_SOURCE: source },
        rawSettings: JSON.stringify({ CLAUDE_MEM_PROJECT_NAME_SOURCE: setting }),
        io: {
          git: (directory, args) => {
            calls.push([directory, args])
            return args[0] === 'rev-parse' ? '/git/root\n' : 'git@host:owner/repo.git\n'
          },
        },
      })
      expect(resolveProjectName('/git/root/src', options)).toBe(expected)
      expect(calls).toEqual(
        expected === 'root'
          ? [['/git/root/src', ['rev-parse', '--show-toplevel']]]
          : [
              ['/git/root/src', ['rev-parse', '--show-toplevel']],
              ['/git/root', ['remote', 'get-url', 'origin']],
            ]
      )
    }
  )

  test.each([false, true])(
    'Given unusable origin (throws=%s), when remote mode is enabled, then it uses path mode',
    (throws) => {
      const options = fixture({
        env: { CLAUDE_MEM_PROJECT_NAME_SOURCE: 'git-remote' },
        io: {
          git: (_directory, args) => {
            if (args[0] === 'rev-parse') {
              return '/git/root'
            }
            return throws ? unavailable() : '/local/repo'
          },
        },
      })
      expect(resolveProjectName('/git/root/src', options)).toBe('root')
    }
  )
})

describe('path roots and markers', () => {
  test.each([
    ['', 'unknown-project'],
    ['  ', 'unknown-project'],
    ['/', 'unknown-project'],
    ['/work/project/', 'project'],
    ['D:/work/cli-fixture', 'cli-fixture'],
    [`${String.raw`D:\work\cli-fixture`}\\`, 'cli-fixture'],
    ['D:/', 'drive-D'],
    ['d:\\', 'drive-D'],
    ['~/project', 'project'],
    ['~', 'user'],
  ])('Given cwd %s with failing git, when resolved, then its name is %s', (cwd, expected) => {
    expect(resolveProjectName(cwd, fixture())).toBe(expected)
  })

  test('Given a git subdirectory and marker, when resolved, then git root takes priority', () => {
    expect(
      resolveProjectName(
        '/work/repo/src',
        fixture({
          io: { git: () => '/work/repo\n', exists: () => true },
        })
      )
    ).toBe('repo')
  })

  test.each(['.claude-mem-project', '.claude-mem.json'])(
    'Given a non-git parent with %s, when resolving a child, then it uses the nearest marker',
    (marker) => {
      const options = fixture({
        io: { exists: (file) => [`/work/repo/${marker}`, `/work/${marker}`].includes(file) },
      })
      expect(resolveProjectName('/work/repo/src', options)).toBe('repo')
    }
  )

  test.each(['/home/user', '/tmp', '/', '/config', '/real/home', '/real/tmp', '/real/config'])(
    'Given a marker at boundary %s, when walking upward, then it is not used',
    (boundary) => {
      const options = fixture({
        env: { CLAUDE_CONFIG_DIR: '/config' },
        io: {
          exists: (file) => file === `${boundary === '/' ? '' : boundary}/.claude-mem-project`,
          realpath: (directory) =>
            new Map([
              ['/home/user', '/real/home'],
              ['/tmp', '/real/tmp'],
              ['/config', '/real/config'],
            ]).get(directory) ?? directory,
        },
      })
      expect(resolveProjectName(`${boundary}/child`, options)).toBe('child')
    }
  )

  test.each(['/home/user/.claude', '/config', '/real/config'])(
    'Given cwd inside config boundary %s, when markers exist below it, then scanning is skipped',
    (boundary) => {
      const checked: string[] = []
      const options = fixture({
        env: boundary === '/home/user/.claude' ? {} : { CLAUDE_CONFIG_DIR: '/config' },
        io: {
          exists: (file) => {
            checked.push(file)
            return true
          },
          realpath: (directory) => (directory === '/config' ? '/real/config' : directory),
        },
      })
      expect(resolveProjectName(`${boundary}/project/child`, options)).toBe('child')
      expect(checked).toEqual([])
    }
  )

  test('Given a data directory or config-prefix sibling, when marked, then scanning is allowed', () => {
    const options = fixture({
      env: { CLAUDE_MEM_DATA_DIR: '/data', CLAUDE_CONFIG_DIR: '/config' },
      io: {
        exists: (file) =>
          [
            '/data/project/.claude-mem-project',
            '/config-other/project/.claude-mem-project',
          ].includes(file),
      },
    })
    expect(resolveProjectName('/data/project/child', options)).toBe('project')
    expect(resolveProjectName('/config-other/project/child', options)).toBe('project')
  })

  test.each([
    [63, 'marked'],
    [64, 'child'],
  ])(
    'Given a marker %s ancestors up, when walking at most 64 levels, then it returns %s',
    (depth, expected) => {
      const cwd = `/marked/${Array.from({ length: Number(depth) }, () => 'child').join('/')}`
      const options = fixture({ io: { exists: (file) => file === '/marked/.claude-mem-project' } })
      expect(resolveProjectName(cwd, options)).toBe(expected)
    }
  )

  test('Given failing filesystem operations, when resolved, then it silently uses the cwd', () => {
    const io: ProjectNameIO = {
      git: unavailable,
      exists: unavailable,
      isFile: unavailable,
      readFile: unavailable,
      realpath: unavailable,
    }
    expect(resolveProjectName('/work/project', fixture({ io, rawSettings: '{broken' }))).toBe(
      'project'
    )
  })
})

describe('worktrees and submodules', () => {
  test.each([
    ['/trees/feature', '/repos/main/.git/worktrees/internal-id', 'main/feature'],
    ['/trees/main', '/repos/main/.git/worktrees/internal-id', 'main'],
    ['/repos/main/feature', '../.git/worktrees/internal-id', 'main/feature'],
    [
      '/repos/main/libs/nested/lib',
      '/repos/main/.git/modules/libs/nested/lib',
      'main/libs/nested/lib',
    ],
    ['/outside/lib', '/repos/main/.git/modules/lib', 'main/lib'],
    ['/repos/main', '/repos/main/.git/modules/lib', 'main/main'],
    ['/repos', '/repos/main/.git/modules/lib', 'main/repos'],
    ['/repos/main-other/lib', '/repos/main/.git/modules/lib', 'main/lib'],
    ['D:/trees/feature', String.raw`D:\repos\main\.git\worktrees\id`, 'main/feature'],
    ['D:/repos/main/libs/lib', String.raw`D:\repos\main\.git\modules\lib`, 'main/libs/lib'],
    ['E:/trees/lib', String.raw`D:\repos\main\.git\modules\lib`, 'main/lib'],
    ['C:/trees/feature', String.raw`C:\.git\worktrees\id`, 'feature'],
    ['/trees/feature', '/repos/main.git/worktrees/id', 'main/feature'],
    ['/trees/main', '/repos/main.git/worktrees/id', 'main'],
    ['/trees/feature', '/repos/main/.git/worktrees/id', 'main/feature'],
    ['/trees/feature', '/repos/main/.bare/worktrees/id', 'main/feature'],
  ])('Given checkout %s with gitdir %s, when resolved, then it is %s', (root, gitdir, expected) => {
    const options = fixture({
      io: {
        git: () => `${root}\n`,
        isFile: () => true,
        readFile: () => `gitdir: ${gitdir}\n`,
        exists: (file) => file.endsWith('commondir'),
      },
    })
    expect(resolveProjectName(`${root}/src`, options)).toBe(expected)
  })

  test.each(['not gitdir', 'gitdir: ', 'gitdir: /custom/git', 'gitdir: /bare.git/worktrees/id'])(
    'Given unsupported .git file %s, when no commondir exists, then it keeps the basename',
    (content) => {
      expect(
        resolveProjectName(
          '/trees/feature',
          fixture({
            io: {
              isFile: () => true,
              readFile: () => content,
            },
          })
        )
      ).toBe('feature')
    }
  )

  test('Given an unreadable .git file, when inspected, then it keeps the basename', () => {
    expect(
      resolveProjectName(
        '/trees/feature',
        fixture({
          io: {
            isFile: () => true,
            readFile: unavailable,
          },
        })
      )
    ).toBe('feature')
  })

  test('Given a worktree with a usable origin, when remote mode is set, then origin wins', () => {
    expect(
      resolveProjectName(
        '/trees/feature',
        fixture({
          env: { CLAUDE_MEM_PROJECT_NAME_SOURCE: 'git-remote' },
          io: {
            git: (_directory, args) =>
              args[0] === 'rev-parse' ? '/trees/feature' : 'host:owner/repo',
            isFile: () => true,
            readFile: () => 'gitdir: /repos/main/.git/worktrees/id',
          },
        })
      )
    ).toBe('owner/repo')
  })
})

describe('real git and settings integration', () => {
  const directory = mkdtempSync(join(import.meta.dir, '..', '.project-name-test-'))
  afterAll(() => rmSync(directory, { recursive: true, force: true }))

  test('Given a real git subdirectory, when using native I/O, then root and origin names resolve', () => {
    const root = join(directory, 'repo')
    mkdirSync(join(root, 'src'), { recursive: true })
    const git = (args: string[]) =>
      execFileSync('git', args, {
        cwd: root,
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2000,
      })
    git(['init'])
    git(['remote', 'add', 'origin', 'https://host/owner/remote-repo.git'])
    expect(resolveProjectName(join(root, 'src'), { env: {}, rawSettings: null })).toBe('repo')
    expect(
      resolveProjectName(join(root, 'src'), {
        env: { CLAUDE_MEM_PROJECT_NAME_SOURCE: 'git-remote' },
        rawSettings: null,
      })
    ).toBe('owner/remote-repo')
  })

  test('Given settings in the data directory, when read normally, then mapping arrays survive', () => {
    const data = join(directory, 'data')
    mkdirSync(data)
    writeFileSync(
      join(data, 'settings.json'),
      JSON.stringify({
        env: {
          CLAUDE_MEM_PROJECT_ENVIRONMENTS: [{ name: 'from-disk', patterns: ['cli-fixture'] }],
        },
      })
    )
    expect(
      resolveProjectName('D:/work/cli-fixture', {
        env: { CLAUDE_MEM_DATA_DIR: data },
      })
    ).toBe('from-disk')
    expect(
      resolveProjectName('D:/work/cli-fixture', {
        env: { CLAUDE_MEM_DATA_DIR: join(directory, 'missing') },
      })
    ).toBe('cli-fixture')
  })

  test('Given a real gitdir file, when git cannot open its target, then metadata still names the worktree', () => {
    const root = join(directory, 'feature')
    mkdirSync(root)
    writeFileSync(join(root, '.git'), 'gitdir: ../repo/.git/worktrees/fixture-id\n')
    expect(resolveProjectName(root, { env: {}, rawSettings: null })).toBe('repo/feature')
  })
})
