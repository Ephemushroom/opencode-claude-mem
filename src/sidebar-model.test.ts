import { describe, expect, test } from 'bun:test'
import {
  describeDetail,
  emptyView,
  formatAge,
  formatCount,
  statsDetail,
  stripProjectName,
} from './sidebar-model'

describe('stripProjectName', () => {
  test('drops the project name and the punctuation it leaves behind', () => {
    expect(stripProjectName('发布 opencode-claude-mem 0.7.0 前核查', 'opencode-claude-mem')).toBe(
      '发布 0.7.0 前核查'
    )
    expect(stripProjectName('Opencode-Claude-Mem: fix sidebar', 'opencode-claude-mem')).toBe(
      'fix sidebar'
    )
    expect(stripProjectName('bump @scope/opencode-claude-mem to 0.7', 'opencode-claude-mem')).toBe(
      'bump to 0.7'
    )
  })

  test('keeps names inside longer tokens and titles that are only the name', () => {
    expect(stripProjectName('my-opencode-claude-mem-fork', 'opencode-claude-mem')).toBe(
      'my-opencode-claude-mem-fork'
    )
    expect(stripProjectName('opencode-claude-mem', 'opencode-claude-mem')).toBe(
      'opencode-claude-mem'
    )
  })
})

describe('formatAge', () => {
  const now = Date.UTC(2026, 10, 13, 12, 0)
  test('uses minutes, hours and days, then a calendar date', () => {
    expect(formatAge(now - 20_000, now)).toBe('now')
    expect(formatAge(now - 12 * 60_000, now)).toBe('12m')
    expect(formatAge(now - 3 * 3_600_000, now)).toBe('3h')
    expect(formatAge(now - 2 * 86_400_000, now)).toBe('2d')
    expect(formatAge(now - 30 * 86_400_000, now)).toMatch(/^\d{2}-\d{2}$/)
    expect(formatAge(null, now)).toBe('—')
  })
})

test('counts stay compact; global detail retains exact totals and unknowns', () => {
  expect(formatCount(null)).toBe('—')
  expect(formatCount(0)).toBe('0')
  expect(formatCount(81349)).toBe('81.3k')
  expect(formatCount(10200000)).toBe('10.2M')
  const { message } = statsDetail({
    ...emptyView('project'),
    scope: 'project',
    observations: 4,
    summaries: 6,
    sessions: 7,
    totalObservations: 81349,
    totalSummaries: 0,
  })
  expect(message).toContain('Observations: 81349')
  expect(message).toContain('Summaries: 0')
  expect(message).toContain('Sessions: unknown')
  expect(message).toContain('Queue depth: unknown')
})

describe('describeDetail', () => {
  test('renders an observation as Markdown with facts and a lookup hint', () => {
    const detail = describeDetail('observation', 7, {
      title: 'Fix &amp; ship',
      subtitle: 'Short',
      type: 'bugfix',
      narrative: 'Long story',
      facts: '["one","two"]',
      files_modified: '[]',
    })
    expect(detail?.title).toBe('#7 Fix & ship')
    expect(detail?.message).toContain('*Short*')
    expect(detail?.message).toContain('### Facts\n- one\n- two')
    expect(detail?.message).not.toContain('Files modified')
    expect(detail?.message).toContain('`get_observations([7])`')
  })

  test('renders files_modified as inline code items', () => {
    const detail = describeDetail('observation', 8, {
      title: 'With files',
      files_modified: '["src/cli.ts","src/sidebar-model.ts"]',
    })
    expect(detail?.message).toContain(
      '### Files modified\n- `src/cli.ts`\n- `src/sidebar-model.ts`'
    )
  })

  test('renders a session summary from its <item> lists as Markdown', () => {
    const detail = describeDetail('summary', 3, {
      request: 'Ship 0.7.0',
      learned: '<item>a</item>\n<item>b</item>',
    })
    expect(detail?.title).toBe('Ship 0.7.0')
    expect(detail?.message).toContain('### Learned\n- a\n- b')
    expect(describeDetail('summary', 3, null)).toBeNull()
  })
})
