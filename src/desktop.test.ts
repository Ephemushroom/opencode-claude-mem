import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { Database } from 'bun:sqlite'
import { join } from 'node:path'
import { readProjectActivity } from './worker-client'
import { tmpdir } from 'node:os'

test('thirty local calendar days include merged rows and summaries, never an incomplete sample', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mem-activity-'))
  const path = join(root, 'test.db')
  const now = new Date(2026, 11, 19, 17)
  const db = new Database(path)
  try {
    db.run(
      'CREATE TABLE observations (project TEXT, merged_into_project TEXT, created_at_epoch INTEGER)'
    )
    expect(await readProjectActivity(path, 'alpha', now)).toBeNull()
    db.run(
      'CREATE TABLE session_summaries (project TEXT, merged_into_project TEXT, created_at_epoch INTEGER)'
    )
    db.run(
      `INSERT INTO observations VALUES ('alpha', NULL, ?), ('alpha', NULL, ?), ('other', NULL, ?), ('old', 'ALPHA', ?)`,
      [
        new Date(2026, 10, 19, 23, 59).getTime(),
        new Date(2026, 10, 20).getTime(),
        now.getTime(),
        now.getTime() / 1000,
      ]
    )
    db.run("INSERT INTO session_summaries VALUES ('Alpha', NULL, ?)", [now.getTime()])
    const counts = await readProjectActivity(path, 'alpha', now)
    expect(counts).toEqual([1, ...Array(28).fill(0), 2])
    db.run("INSERT INTO observations VALUES ('alpha', NULL, NULL)")
    expect(await readProjectActivity(path, 'alpha', now)).toBeNull()
    const other = await readProjectActivity(path, 'other', now)
    expect(other?.[29]).toBe(1)
  } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test.each(['memory-driver.ts', 'gui-driver.mjs'])(
  'Desktop contract: %s',
  async (driver) => {
    const child = Bun.spawn([process.execPath, `src/test-fixtures/${driver}`], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect({ code, stderr }, stdout).toEqual({ code: 0, stderr: '' })
    expect(stdout).toContain('PASS')
  },
  15000
)
