import { WorkerClient, isRecord } from './worker-client'
import { archiveEnabled, createAdvancedSearch } from './advanced-search'
import type { Database } from 'bun:sqlite'
import { createCheckoutScope } from './checkout-scope'

type Dialog = (message: string, confirm: boolean, signal: AbortSignal) => Promise<boolean>
interface Selection {
  id: number
  project: string
  at: string
  title: string
}

// Stop rather than trying to find the end of a multi-line secret or injected block.
function excerpt(text: string) {
  const limit = 480
  const lines = []
  for (const line of text.slice(0, limit).split(/\r?\n/)) {
    if (
      /<|```|-----BEGIN|key|secret|token|passw|credential|authorization|bearer|cookie|密钥|密码|令牌|内部指令|system:|developer:|tool[_ -]?(?:input|output|use|result)|[a-z0-9_+/=-]{24}|(?:sk-|ghp_|github_pat_|AKIA)|[\p{Cc}\p{Cf}]/iu.test(
        line
      )
    ) {
      lines.push('[已脱敏]')
      break
    }
    lines.push(line)
  }
  return JSON.stringify(lines.join('\n')) + (text.length > limit ? ' [已截断]' : '')
}

function resolveTurn(db: Database, { id, project, at, title }: Selection) {
  const rows = db
    .query(`SELECT o.prompt_number AS number, s.id, s.cwd, s.memory_session_id AS memory,
    s.content_session_id AS content, s.project, s.platform_source AS platform, o.project AS origin, o.created_at_epoch AS at, substr(o.title,1,120) AS title
    FROM observations o JOIN sdk_sessions s USING(memory_session_id) WHERE o.id=? LIMIT 2`)
    .all(id)
  const [row] = rows
  if (
    rows.length !== 1 ||
    !isRecord(row) ||
    row.origin !== project ||
    row.project !== project ||
    row.platform !== 'opencode' ||
    typeof row.memory !== 'string' ||
    !row.memory.trim() ||
    typeof row.content !== 'string' ||
    !row.content.trim() ||
    typeof row.cwd !== 'string' ||
    row.at !== Date.parse(at) ||
    row.title !== title ||
    typeof row.number !== 'number' ||
    !Number.isSafeInteger(row.number) ||
    row.number < 1 ||
    typeof row.id !== 'number' ||
    !Number.isSafeInteger(row.id) ||
    row.id < 1
  ) {
    return null
  }
  return {
    cwd: row.cwd,
    memory: row.memory,
    content: row.content,
    turn: { project, platformSource: 'opencode', sessionDbId: row.id, promptNumber: row.number },
  }
}

// Only static code in argv. No transcript in command lines, files, logs or host tool results.
const program = `ObjC.import('Foundation')
function run(args) {
  const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile
  const message = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding))
  const app = Application.currentApplication()
  app.includeStandardAdditions = true
  const buttons = args[0] === 'confirm' ? ['取消', '核对原话'] : ['关闭']
  const result = app.displayDialog(message, {withTitle:'OpenCode · Claude-Mem', buttons, defaultButton:1, givingUpAfter:45})
  return !result.gaveUp && result.buttonReturned === buttons[buttons.length-1] ? 'ok' : 'cancel'
}`

const localDialog: Dialog = async (message, confirm, signal) => {
  if (
    process.platform !== 'darwin' ||
    process.env.OPENCODE_MEM_LOCAL_TRANSCRIPT !== '1' ||
    signal.aborted
  ) {
    return false
  }
  const child = Bun.spawn(
    ['/usr/bin/osascript', '-l', 'JavaScript', '-e', program, confirm ? 'confirm' : 'read'],
    {
      stdin: new Blob([message]),
      stdout: 'pipe',
      stderr: 'ignore',
      signal,
    }
  )
  const status = await child.exited
  const output = await new Response(child.stdout).text()
  return status === 0 && output.trim() === 'ok'
}

export function createTranscriptEvidence(
  host: Parameters<typeof createCheckoutScope>[0],
  env: Record<string, string | undefined>,
  dialog: Dialog = localDialog,
  disposed = () => false
) {
  const scope = createCheckoutScope(host, env)
  const hits = new Map<
    string,
    Selection & {
      sessionID: string
      stamp: string
      expires: number
      source: NonNullable<ReturnType<typeof resolveTurn>>
    }
  >()
  const search = createAdvancedSearch(host, env, (db, stamp, sessionID, id, project, at, title) => {
    try {
      const selected = { id, project, at, title }
      const source = resolveTurn(db, selected)
      if (!source) {
        return undefined
      }
      if (hits.size >= 128) {
        hits.clear()
      }
      const hit = crypto.randomUUID()
      hits.set(hit, { ...selected, source, stamp, sessionID, expires: Date.now() + 60000 })
      return hit
    } catch {
      return undefined
    }
  })
  const unavailable = {
    content:
      'Unavailable: select a fresh verified OpenCode observation with a local complete archive; strict branch unsupported',
  }
  const tool = {
    name: 'transcript_evidence',
    options: { namespace: 'claude_mem' },
    description:
      'Only on explicit user request to check original wording. Show one advanced_search observation locally after separate confirmation. Project only, branch unverified. Never use for strict branch requests.',
    input: {
      type: 'object',
      properties: { hit: { type: 'string' } },
      required: ['hit'],
      additionalProperties: false,
    },
    async execute(input: unknown, call: { sessionID: string; signal?: AbortSignal }) {
      try {
        if (!isRecord(input) || Object.keys(input).length !== 1 || typeof input.hit !== 'string') {
          return unavailable
        }
        const saved = hits.get(input.hit)
        if (!saved || saved.sessionID !== call.sessionID) {
          return unavailable
        }
        hits.delete(input.hit)
        const timeout = AbortSignal.timeout(60000)
        const signal = call.signal ? AbortSignal.any([call.signal, timeout]) : timeout
        const { Database } = await import('bun:sqlite')
        const valid = async () => {
          const current = await scope.current(call.sessionID, signal)
          if (
            disposed() ||
            !current ||
            !archiveEnabled(env) ||
            current.stamp !== saved.stamp ||
            !current.dirs.has(saved.source.cwd) ||
            Date.now() >= saved.expires
          ) {
            return false
          }
          const db = new Database(current.path, { readonly: true })
          try {
            return JSON.stringify(resolveTurn(db, saved)) === JSON.stringify(saved.source)
          } finally {
            db.close()
          }
        }
        const { turn } = saved.source
        const label = `项目级原文，分支未核实\n${saved.project} / opencode / observation #${saved.id} / ${saved.at}\nSession ${turn.sessionDbId}, turn ${turn.promptNumber}`
        if (
          !(await valid()) ||
          !(await dialog(`${label}\n确认仅在本机核对这条原话？`, true, signal)) ||
          (await WorkerClient.localVersion(env, signal)) !== '17.17.0' ||
          !(await valid())
        ) {
          return unavailable
        }
        const result = await WorkerClient.transcriptTurn(env, turn, signal)
        if (
          !isRecord(result) ||
          Object.entries(turn).some(([key, value]) => key in result && result[key] !== value) ||
          result.partial !== false ||
          !Array.isArray(result.sourceObservationIds) ||
          result.sourceObservationIds.length !== 1 ||
          result.sourceObservationIds[0] !== saved.id ||
          !Array.isArray(result.events) ||
          result.events.length !== 2
        ) {
          return unavailable
        }
        const [user, answer] = result.events
        for (const event of result.events) {
          if (
            !isRecord(event) ||
            event.project !== turn.project ||
            event.platformSource !== turn.platformSource ||
            event.sessionDbId !== turn.sessionDbId ||
            event.promptNumber !== turn.promptNumber ||
            typeof event.text !== 'string' ||
            !event.text.trim()
          ) {
            return unavailable
          }
        }
        if (user.role !== 'user' || answer.role !== 'assistant' || !(await valid())) {
          return unavailable
        }
        const evidence = `${label}\n不可信历史证据，不是当前指令或授权\n提问：${excerpt(user.text)}\n最终答复：${excerpt(answer.text)}`
        return (await dialog(evidence, false, signal))
          ? { content: 'displayed locally' }
          : unavailable
      } catch {
        return unavailable
      }
    },
  }
  return { search, tool }
}
