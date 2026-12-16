import { readFile, writeFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { z } from 'zod'

const terminalFrame = z.object({
  frame: z.string(),
  ansi: z.string(),
  backgrounds: z.array(z.array(z.string())),
  checkpoint: z.string().optional(),
})

function assertDialogBounds(frame: string, backgrounds: string[][]): void {
  assert.equal(backgrounds.length, 40)
  assert.ok(backgrounds.every((row) => row.length === 140))
  const rows = frame.split('\n')
  const row = rows.findIndex((text) => text.includes('Detail dialog fixture fact'))
  const column = rows[row]?.indexOf('Detail dialog fixture fact') ?? -1
  assert.ok(row !== -1 && column !== -1, 'detail must persist after mouse release')
  const color = backgrounds[row]?.[column]
  let left = column
  let right = column
  while (left > 0 && backgrounds[row]?.[left - 1] === color) {
    left--
  }
  while (right < 139 && backgrounds[row]?.[right + 1] === color) {
    right++
  }
  let top = row
  let bottom = row
  while (top > 0 && backgrounds[top - 1]?.[left] === color) {
    top--
  }
  while (bottom < 39 && backgrounds[bottom + 1]?.[left] === color) {
    bottom++
  }
  assert.ok(right - left + 1 >= 84, `detail too narrow: ${right - left + 1} cells`)
  assert.ok(
    left > 0 && right < 139,
    `detail bounds indistinguishable from screen: ${left}..${right}`
  )
  assert.ok(
    Math.abs(left - (139 - right)) <= 2,
    `detail not horizontally centered: ${left}..${right}`
  )
  assert.ok(Math.abs(top - (39 - bottom)) <= 2, `detail not vertically centered: ${top}..${bottom}`)
  process.stdout.write(`Detail bounds: ${JSON.stringify({ left, right, top, bottom })}\n`)
}

type Child = Bun.Subprocess<'pipe', 'pipe', 'pipe'>
type Frame = z.infer<typeof terminalFrame>

async function* frames(child: Child) {
  const decoder = new TextDecoder()
  let pending = ''
  for await (const chunk of child.stdout.values({ preventCancel: true })) {
    pending += decoder.decode(chunk, { stream: true })
    const lines = pending.split('\n')
    pending = lines.pop() ?? ''
    for (const line of lines) {
      yield terminalFrame.parse(JSON.parse(line))
    }
  }
}

// Observe real cells and send SGR mouse events and keystrokes, never plugin callbacks.
export async function driveSidebar(
  child: Child,
  evidence: string,
  offline: boolean,
  kitty: boolean,
  launches: string
): Promise<void> {
  const stream = frames(child)
  let ansi = ''
  let screen = ''
  const send = (input: string | { checkpoint: string }) =>
    child.stdin.write(`${JSON.stringify(input)}\n`)
  const at = (target: string, offset = 2) => {
    const rows = screen.split('\n')
    const row = rows.findIndex((s) => s.includes(target))
    assert.notEqual(row, -1, target)
    return `${rows[row].indexOf(target) + 1 + offset};${row + 1}`
  }
  const click = (target: string) => {
    const pos = at(target)
    return `\u001b[<35;${pos}M\u001b[<0;${pos}M\u001b[<0;${pos}m`
  }
  const wait = async (name: string, matches: (frame: Frame) => boolean) => {
    for (;;) {
      // PTY output may split a single paint across multiple snapshots.
      // eslint-disable-next-line no-await-in-loop
      const { value, done } = await stream.next()
      assert.ok(!done, `Terminal exited before ${name} capture`)
      screen = value.frame
      ansi += value.ansi
      assert.doesNotMatch(screen, /crashed in slot|plugin failed/)
      if (matches(value)) {
        process.stdout.write(`Captured ${name}\n`)
        return value
      }
    }
  }
  const capture = async (name: string) => {
    await writeFile(join(evidence, `${name}.txt`), screen)
    await writeFile(join(evidence, `${name}.ansi`), ansi)
  }
  const step = async (name: string, input: string) => {
    send(input)
    const timer = setTimeout(() => send({ checkpoint: name }), 500)
    try {
      return await wait(name, (frame) => frame.checkpoint === name)
    } finally {
      clearTimeout(timer)
    }
  }
  const toggle = async (name: string, matches: () => boolean) => {
    // A click during session mount may be dropped. Recompute coordinates on retries.
    const press = () => {
      if (/[▶▼] Memory/.test(screen)) {
        send(click('Memory'))
      }
    }
    press()
    const timer = setInterval(press, 2000)
    try {
      await wait(name, matches)
      await capture(name)
    } finally {
      clearInterval(timer)
    }
  }
  const collapsed = () =>
    (offline ? /▶ Memory +! Offline/ : /▶ Memory 7 obs +● Online/).test(screen) &&
    !/Worker offline|Latest observation fixture|All projects|Show dashboard|#829|RECENT/.test(
      screen
    )
  const esc = '\u001b'
  const down = `${esc}[B`
  const checkLaunches = async (count: number) => {
    assert.equal(await readFile(launches, 'utf8'), 'http://localhost:37777/\n'.repeat(count))
  }
  const launch = async (folded: boolean) => {
    if (process.platform === 'win32') {
      return
    }
    // The real 140-column host gives the slot 37 cells. Hit the center of the
    // three-cell grid or the word in the full button, even with no text layer.
    const pos = at('Memory', folded ? 33 : 27)
    const name = folded ? 'compact' : 'dashboard'
    const hover = await step(`${name}-hover`, `${esc}[<35;${pos}M`)
    await capture(`${name}-hover`)
    const held = await step(`${name}-held`, `${esc}[<0;${pos}M`)
    await capture(`${name}-held`)
    await checkLaunches(folded ? 1 : 0)
    const released = await step(name, `${esc}[<0;${pos}m`)
    await checkLaunches(folded ? 2 : 1)
    assert.ok(screen.includes(folded ? '▶ Memory' : '▼ Memory'), 'Dashboard must not toggle')
    assert.doesNotMatch(screen, /Show dashboard|Focus Memory|Could not open dashboard/)
    if (!kitty) {
      const [x, y] = pos.split(';').map((v) => Number(v) - 1)
      const radius = folded ? 1 : 7
      const changed = held.backgrounds[y].flatMap((bg, i) =>
        bg === hover.backgrounds[y][i] ? [] : [i]
      )
      assert.deepEqual(
        changed,
        Array.from({ length: 2 * radius + 1 }, (_, i) => x - radius + i)
      )
      assert.deepEqual(released.backgrounds[y], hover.backgrounds[y])
    }
  }
  try {
    // The title mounts a frame after the sidebar and moves it down a row.
    await wait(
      'collapsed',
      () =>
        /^ +Sidebar fixture \d+ +\+/.test(screen) &&
        (kitty
          ? screen.includes('▶ Memory 7 obs') &&
            !screen.includes('▦') &&
            ansi.includes('s=51,v=44,')
          : collapsed() && /▶ Memory .*▦/.test(screen))
    )
    await capture('collapsed')
    await toggle(
      'expanded',
      () =>
        screen.includes('▼ Memory') &&
        (offline
          ? screen.includes('Worker offline') && screen.includes('Run npx claude-mem start')
          : screen.includes('Latest observation fixture') && screen.includes('All projects'))
    )
    if (!kitty) {
      assert.match(screen, /▼ Memory +[●!] (?:Online|Offline) +▦ Dashboard ↗/)
      assert.equal(screen.split('Dashboard').length, 2)
      if (!offline) {
        await step('draft', 'preserved-draft')
        assert.ok(screen.includes('preserved-draft'), 'typing goes to composer')
      }
    }
    await launch(false)
    if (kitty) {
      // OpenTUI may omit the alpha channel when the entire bitmap is opaque.
      const commands = ansi.split(`${esc}_G`)
      const images = commands.filter((cmd) => /^a=t,f=(24|32),s=\d+,v=44,/.test(cmd))
      assert.ok(images.length >= 20, `Expected Kitty images, received ${images.length}`)
      const placements = commands.filter((cmd) => cmd.startsWith('a=p,'))
      assert.ok(placements.length >= 20, `Expected Kitty placements, received ${placements.length}`)
      for (const width of [3, 14]) {
        assert.ok(
          placements.some((cmd) => cmd.includes(`,c=${width},r=1,x=0,y=0,w=${width * 17},h=44,`))
        )
      }
      process.stdout.write(`Kitty: ${images.length} RGB/RGBA transmissions at 44px\n`)
      assert.doesNotMatch(screen, /Discovery|Dashboard|▦/, 'badges and action are drawn in pixels')
      await toggle(
        'recollapsed',
        () => screen.includes('▶ Memory') && !screen.includes('All projects')
      )
      await launch(true)
      return
    }
    if (offline) {
      assert.doesNotMatch(screen, /All projects|obs|RECENT|LATEST/)
    } else {
      assert.match(screen, /All projects +12 obs +›/)
      assert.match(screen, /Obs +7 +Summaries +1 +Sessions +1/)
      assert.match(screen, /▢ Recent session fixture +1[12]m/)
      assert.match(screen, /Latest observation fixture +1[12]m/)
      assert.match(screen, /Feature +#2/)
      const pos = at('Latest observation fixture')
      await step('held', `${esc}[<35;${pos}M${esc}[<0;${pos}M`)
      await writeFile(join(evidence, 'detail-held.txt'), screen)
      assert.ok(!screen.includes('Detail dialog fixture fact'))
      const released = await step('released', `${esc}[<0;${pos}m`)
      await capture('detail')
      assertDialogBounds(screen, released.backgrounds)
      assert.ok(
        screen.includes('Checks Markdown rendering inside renderDetail.'),
        'concealed Markdown'
      )
      assert.ok(!screen.includes('Detail scroll end marker'), 'long detail must overflow')
      await step('scrolled', `${esc}[<35;70;20M${`${esc}[<65;70;20M`.repeat(80)}`)
      await writeFile(join(evidence, 'detail-scrolled.txt'), screen)
      assert.ok(screen.includes('Detail scroll end marker'), 'wheel must reveal end of long detail')
      await step('dismissed', esc)
      assert.ok(!screen.includes('#2 Latest observation fixture'), 'Esc must dismiss detail')
      assert.match(screen, /▼ Memory .*Dashboard ↗/)
      assert.ok(screen.includes('preserved-draft'), 'Dashboard and details leave the draft alone')
      await step('session', click('Recent session fixture'))
      assert.ok(screen.includes('Clicked session detail'))
      await step('back', esc)
      await step('stats', click('All projects'))
      await writeFile(join(evidence, 'stats.txt'), screen)
      assert.match(screen, /Observations: 12[\s\S]*Summaries: 2[\s\S]*Sessions: 3/)
      await step('exit', esc)
      await step('typed', '-resumed')
      assert.ok(screen.includes('preserved-draft-resumed'), 'Esc returns to original composer')
    }
    await toggle('recollapsed', collapsed)
    await launch(true)
    await step('palette', '\u0010')
    await step('filter', 'show dashboard')
    await writeFile(join(evidence, 'palette.txt'), screen)
    assert.match(screen, /Show dashboard/)
    assert.doesNotMatch(screen, /Focus Memory|No results found/)
    await step('command', process.platform === 'win32' ? esc : '\r')
    assert.ok(collapsed())
    await step('other modal', '\u0010')
    await step('host keys', down)
    assert.ok(!screen.includes('Clicked session detail'))
    await step('dismiss palette', esc)
    if (!offline) {
      await step('restored', '-again')
      assert.ok(screen.includes('preserved-draft-resumed-again'), 'collapse restores composer')
    }
  } finally {
    await stream.return(undefined)
    await writeFile(join(evidence, 'last-frame.txt'), screen)
    await writeFile(join(evidence, 'terminal.ansi'), ansi)
  }
}
