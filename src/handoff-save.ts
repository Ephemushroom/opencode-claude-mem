import { type Call, confirm, createSelection } from './scoped-recall'
import { existsSync, statSync } from 'node:fs'
import { isRecord, parseWorkerEndpoint, readSettingsRaw, workerUrl } from './worker-client'
import { Database } from 'bun:sqlite'
import type { Plugin } from '@opencode/plugin'
import { createAdvancedSearch } from './advanced-search'
import { createHash } from 'node:crypto'

const registry = Symbol.for('opencode.flow-handoff.v1')
const properties = {
  supersedes: {
    type: 'integer',
    minimum: 1,
    description: 'For corrections: existing confirmed handoff observation ID in this checkout.',
  },
  runID: { type: 'string' },
  generation: { type: 'integer', minimum: 1 },
  decisionID: { type: 'string', enum: ['final'] },
  revision: { type: 'string' },
  target: { type: 'string' },
}

async function resolveDraft(ctx: Plugin.Context, call: Call, input: Record<string, unknown>) {
  const { runID, generation, decisionID, revision } = input
  const providers: unknown = Reflect.get(globalThis, registry)
  if (!(providers instanceof Set) || call.signal?.aborted) {
    return null
  }
  const request = {
    ...ctx.location,
    sessionID: call.sessionID,
    messageID: call.messageID,
    agent: call.agent,
    runID,
    generation,
    decisionID,
    revision,
  }
  const active = [...providers]
  const deadline = AbortSignal.timeout(5000)
  const signal = call.signal ? AbortSignal.any([call.signal, deadline]) : deadline
  const results: unknown[] = await Promise.race([
    Promise.all(active.map((fn) => fn(request))),
    new Promise<[]>((resolve) =>
      signal.addEventListener('abort', () => resolve([]), { once: true })
    ),
  ])
  if (
    signal.aborted ||
    Reflect.get(globalThis, registry) !== providers ||
    active.length !== providers.size ||
    active.some((fn) => !providers.has(fn))
  ) {
    return null
  }
  const local = results.filter((value) => value !== undefined)
  const [result] = local
  if (
    local.length !== 1 ||
    !isRecord(result) ||
    result.ok !== true ||
    !isRecord(result.candidate)
  ) {
    return null
  }
  const c = result.candidate
  if (
    c.version !== 1 ||
    c.runID !== runID ||
    c.generation !== generation ||
    c.decisionID !== decisionID ||
    c.revision !== revision ||
    !isRecord(c.findings) ||
    typeof c.findings.decision !== 'string' ||
    !c.findings.decision.trim() ||
    !Array.isArray(c.sources) ||
    !c.sources.length
  ) {
    return null
  }
  if (
    Object.entries(c.findings).some(
      ([key, value]) =>
        !['decision', 'problem', 'basis', 'rejected', 'unknowns'].includes(key) ||
        typeof value !== 'string' ||
        value.length > 240
    ) ||
    !Array.isArray(c.reviews)
  ) {
    return null
  }
  const invalidNode = (s: unknown) =>
    !isRecord(s) ||
    typeof s.nodeID !== 'string' ||
    !/^[-\p{L}\p{N}_.]{1,120}$/u.test(s.nodeID) ||
    typeof s.attempt !== 'number' ||
    !Number.isSafeInteger(s.attempt) ||
    s.attempt < 1
  if (
    c.review !== (c.reviews.length ? 'pass' : 'unverified') ||
    c.reviews.some(invalidNode) ||
    [c.merge, c.deployment, c.implementation].some((value) => value !== 'unverified') ||
    c.sources.some(
      (s) =>
        !isRecord(s) ||
        invalidNode(s) ||
        s.generation !== generation ||
        s.branch !== 'unverified' ||
        typeof s.project !== 'string' ||
        !s.project ||
        typeof s.verification !== 'string' ||
        !['verified', 'clean', 'unverified'].includes(s.verification) ||
        !Array.isArray(s.checksPassed) ||
        s.checksPassed.some((check) => !['test', 'typecheck', 'lint', 'build'].includes(check))
    )
  ) {
    return null
  }
  const sources = c.sources.map(
    ({ nodeID, attempt, project, branch, verification, checksPassed }) => ({
      nodeID,
      attempt,
      generation,
      project,
      branch,
      verification,
      checksPassed,
    })
  )
  const reviews = c.reviews.map(({ nodeID, attempt }) => ({ nodeID, attempt }))
  const text = JSON.stringify({
    runID,
    generation,
    decisionID,
    supersedes: input.supersedes,
    findings: c.findings,
    sources,
    reviews,
    implementation: c.implementation,
    review: c.review,
    merge: c.merge,
    deployment: c.deployment,
  })
  if (
    text.length > 6000 ||
    /password|passwd|secret|credential|token|authorization|bearer|cookie|api.?key|private.?key|sk-|gh[pousr]_|github_pat_|AKIA|xox[baprs]-|prompt|tool.?output|stdout|stderr|审批|批准|密钥|口令|密码|凭证|提示词|工具日志|approved|\\|[\p{Cf}]/iu.test(
      text
    )
  ) {
    return null
  }
  return { text, title: c.findings.decision }
}

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function validCorrection(path: string, project: string, checkout: string, id: unknown) {
  if (id === undefined) {
    return true
  }
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) {
    return false
  }
  try {
    const db = new Database(path, { readonly: true })
    try {
      const row = db
        .query(
          `SELECT narrative,json_extract(metadata,'$.sourceFingerprint') AS fingerprint FROM observations WHERE id=? AND project=?`
        )
        .get(id, project)
      if (
        !isRecord(row) ||
        typeof row.fingerprint !== 'string' ||
        typeof row.narrative !== 'string' ||
        proof(path, project, row.fingerprint, row.narrative) !== id
      ) {
        return false
      }
      const ledger = new Database(`${path}.handoffs`, { readonly: true })
      try {
        return Boolean(
          ledger
            .query('SELECT 1 FROM receipts WHERE observation=? AND fingerprint=? AND binding=?')
            .get(id, row.fingerprint, digest([checkout, row.narrative]))
        )
      } finally {
        ledger.close()
      }
    } finally {
      db.close()
    }
  } catch {
    return false
  }
}

function proof(path: string, project: string, key: string, text: string) {
  const db = new Database(path, { readonly: true })
  try {
    const rows = db
      .query(`SELECT o.id, o.narrative=? AS matches FROM observations o JOIN sdk_sessions s USING(memory_session_id)
      WHERE o.project=? AND s.project=o.project AND s.platform_source='opencode'
      AND json_valid(o.metadata) AND json_extract(o.metadata,'$.sourceFingerprint')=? AND json_extract(o.metadata,'$.platformSource')='opencode' LIMIT 2`)
      .all(text, project, key)
    const [row] = rows
    if (!rows.length) {
      return null
    }
    return rows.length === 1 &&
      isRecord(row) &&
      row.matches === 1 &&
      typeof row.id === 'number' &&
      Number.isSafeInteger(row.id) &&
      row.id > 0
      ? row.id
      : false
  } finally {
    db.close()
  }
}

type Send = (
  base: string,
  settings: string | null,
  input: object,
  directory: string,
  signal: AbortSignal
) => Promise<Response>
export function handoffTool(send: Send) {
  return function createHandoffSave(
    ctx: Plugin.Context,
    disposed: () => boolean,
    env: Record<string, string | undefined> = process.env
  ) {
    const selection = createSelection(ctx, disposed, env)
    async function save(input: unknown, call: Call) {
      if (
        !isRecord(input) ||
        Object.keys(input).some((key) => !Object.hasOwn(properties, key)) ||
        typeof input.runID !== 'string' ||
        !/^[-\w.]{1,128}$/.test(input.runID) ||
        typeof input.generation !== 'number' ||
        !Number.isSafeInteger(input.generation) ||
        input.generation < 1 ||
        input.decisionID !== 'final' ||
        typeof input.revision !== 'string' ||
        !/^[a-f0-9]{64}$/.test(input.revision) ||
        typeof input.target !== 'string'
      ) {
        return 'invalid_input'
      }
      const selected = await selection(call)
      const plan = selected.plans?.find((p) => p.target.alias === input.target)
      if (!plan?.scope) {
        return 'target_unavailable'
      }
      const draft = await resolveDraft(ctx, call, input)
      if (!draft) {
        return 'stale_preview'
      }
      const before = await plan.scope.current(
        call.sessionID,
        call.signal ?? AbortSignal.timeout(8000)
      )
      if (!before || before.project !== plan.target.project) {
        return 'target_unavailable'
      }
      const { project, path, checkout } = before
      if (!validCorrection(path, project, checkout, input.supersedes)) {
        return 'invalid_correction'
      }
      const stamp = () => digest([statSync(path).dev, statSync(path).ino, readSettingsRaw(env)])
      const initial = stamp()
      const sourceFingerprint = digest([
        input.runID,
        input.generation,
        input.decisionID,
        project.toLowerCase(),
        'opencode',
      ])
      const verify = () => proof(path, project, sourceFingerprint, draft.text)
      const binding = digest([checkout, draft.text])
      const unknown = 'outcome unknown; verify manually'
      const existing = verify()
      if (existsSync(`${path}.handoffs`)) {
        const ledger = new Database(`${path}.handoffs`, { create: false })
        try {
          const receipt = ledger
            .query('SELECT binding,observation FROM receipts WHERE fingerprint=?')
            .get(sourceFingerprint)
          if (isRecord(receipt)) {
            if (
              !existing ||
              receipt.binding !== binding ||
              (receipt.observation !== null && receipt.observation !== existing)
            ) {
              return unknown
            }
            if (receipt.observation === null) {
              ledger
                .query(
                  'UPDATE receipts SET observation=? WHERE fingerprint=? AND observation IS NULL'
                )
                .run(existing, sourceFingerprint)
            }
            return `existing #${existing}`
          }
        } finally {
          ledger.close()
        }
      }
      if (existing !== null) {
        return 'conflicting decision'
      }
      const index = createAdvancedSearch(ctx, env, undefined, plan.scope)
      const query = draft.title.split(/\s+/)[0].slice(0, 12)
      const page = await index.execute({ query, limit: 3 }, call)
      const matches = JSON.parse(page.content)
      if (!Array.isArray(matches.rows)) {
        return 'index_unavailable'
      }
      const similar = matches.rows.map((row: { id: number }) => `#${row.id}`).join(', ') || '无匹配'
      const description = `目标（分支未核实）：${JSON.stringify(plan.target)}\n近似标题（最多三条）：${similar}\n最终正文与来源：${draft.text}`
      if (!(await confirm(ctx, call, description, true))) {
        return 'cancelled'
      }
      const timeout = AbortSignal.timeout(8000)
      const signal = call.signal ? AbortSignal.any([timeout, call.signal]) : timeout
      const current = await plan.scope.current(call.sessionID, signal)
      if (current?.stamp !== before.stamp || initial !== stamp() || signal.aborted || disposed()) {
        return 'scope_changed'
      }
      const latest = await resolveDraft(ctx, call, input)
      if (latest?.text !== draft.text || signal.aborted || disposed()) {
        return 'stale_preview'
      }
      const checked = await plan.scope.current(call.sessionID, signal)
      if (checked?.stamp !== before.stamp || initial !== stamp() || signal.aborted || disposed()) {
        return 'scope_changed'
      }
      const settings = readSettingsRaw(env)
      const base = workerUrl(parseWorkerEndpoint(env, settings))
      // Commit the reservation before dispatch. An interrupted send can never be retried blindly.
      const receipts = new Database(`${path}.handoffs`)
      try {
        if (!validCorrection(path, project, checkout, input.supersedes)) {
          return 'invalid_correction'
        }
        receipts.run(
          'CREATE TABLE IF NOT EXISTS receipts(fingerprint TEXT PRIMARY KEY, binding TEXT NOT NULL, observation INTEGER)'
        )
        const claim = receipts
          .query('INSERT OR IGNORE INTO receipts(fingerprint,binding) VALUES (?,?)')
          .run(sourceFingerprint, binding)
        if (!claim.changes) {
          return unknown
        }
        try {
          const response = await send(
            base,
            settings,
            { ...draft, project, metadata: { platformSource: 'opencode', sourceFingerprint } },
            checkout,
            signal
          )
          const result: unknown = response.ok ? await response.json() : null
          const id = verify()
          if (id && isRecord(result) && result.success === true && result.id === id) {
            receipts
              .query('UPDATE receipts SET observation=? WHERE fingerprint=?')
              .run(id, sourceFingerprint)
            return `saved #${id}`
          }
        } catch {
          /* Request may already have committed. */
        }
        return unknown
      } finally {
        receipts.close()
      }
    }
    return {
      name: 'handoff_save',
      options: { namespace: 'claude_mem', permission: 'claude_mem_save_memory' },
      description:
        'Only on explicit request after flow.handoff: request human approval for one decision in Home or a selected alias. Never retry via save_memory.',
      input: {
        type: 'object',
        properties,
        required: ['runID', 'generation', 'decisionID', 'revision', 'target'],
        additionalProperties: false,
      },
      async execute(input: unknown, call: Call) {
        try {
          return { content: await save(input, call) }
        } catch {
          return { content: 'unavailable' }
        }
      },
    }
  }
}
