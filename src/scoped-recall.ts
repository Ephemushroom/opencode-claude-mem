import { checkoutIdentity, matchesProject } from './project-name'
import type { Plugin } from '@opencode/plugin'
import { createCheckoutScope } from './checkout-scope'
import { isRecord } from './worker-client'
import { permitsRecall } from './session-memory-policy'
import { realpathSync } from 'node:fs'

const selection = Symbol.for('opencode.home-memory-scope.v1')
const notice = '项目级线索，分支未核实，不代表已合入。查询可能发往远程服务并产生费用。'
export interface Call {
  sessionID: string
  agent: string
  messageID: string
  signal?: AbortSignal
  automation?: unknown
}

export async function confirm(ctx: Plugin.Context, call: Call, description: string, save = false) {
  const { form } = ctx.session
  const key = { sessionID: call.sessionID, formID: `frm_${crypto.randomUUID()}` }
  const timeout = AbortSignal.timeout(45000)
  const signal = call.signal ? AbortSignal.any([timeout, call.signal]) : timeout
  try {
    await form.create(
      {
        id: key.formID,
        sessionID: key.sessionID,
        title: save ? '确认保存一条 Flow 交接' : '确认本次项目检索',
        fields: [
          {
            key: 'allow',
            type: 'boolean',
            title: save ? '仅保存此条？' : '允许仅本次查询？',
            description,
            default: false,
          },
          ...(save
            ? [
                {
                  key: 'remote',
                  type: 'boolean' as const,
                  title: '同意可能的远程索引、数据外发与费用？',
                  default: false,
                },
              ]
            : []),
        ],
      },
      { signal }
    )
    while (!signal.aborted) {
      // eslint-disable-next-line no-await-in-loop
      const detail = await form.get(key, { signal })
      if (detail.id !== key.formID || detail.sessionID !== key.sessionID) {
        return false
      }
      if (detail.state.status !== 'pending') {
        return (
          detail.state.status === 'answered' &&
          detail.state.answer.allow === true &&
          (!save || detail.state.answer.remote === true)
        )
      }
      // eslint-disable-next-line no-await-in-loop
      await Bun.sleep(250)
    }
  } catch {
    return false
  } finally {
    await form?.cancel(key, { signal: AbortSignal.timeout(1000) }).catch(() => {})
  }
  return false
}

interface Row {
  project: string
  kind: string
  id: number
  title: string
  at: number
}
function merge(groups: Row[][]) {
  const seen = new Set<string>()
  const rows = []
  for (let rank = 0; rank < 3; rank++) {
    for (const row of groups.flatMap((group) => group.slice(rank, rank + 1))) {
      const { project, kind, id, title, at } = row
      const key = JSON.stringify([project.toLowerCase(), kind, id])
      if (!seen.has(key)) {
        seen.add(key)
        rows.push({
          project,
          kind,
          id,
          title,
          date: new Date(at).toISOString().slice(0, 10),
          branch: '分支未核实',
        })
      }
      if (rows.length === 3) {
        return rows
      }
    }
  }
  return rows
}

export function createSelection(
  ctx: Plugin.Context,
  disposed: () => boolean,
  env: Record<string, string | undefined> = process.env,
  timeoutMs = 8000
) {
  return async (call: Call) => {
    const registry: unknown = Reflect.get(globalThis, selection)
    if (!(registry instanceof Set) || !registry.size || disposed()) {
      return { reason: 'selection_unavailable' }
    }
    const { sessionID, agent, messageID } = call
    const request = { ...ctx.location, sessionID, agent, messageID }
    const producers = [...registry]
    const lookup = async (signal: AbortSignal): Promise<unknown> => {
      const info = await ctx.session.get({ sessionID }, { signal })
      if (
        !agent ||
        !messageID ||
        call.automation ||
        info.parentID ||
        info.fork ||
        info.agent !== agent ||
        info.metadata?.iolaus_dag_run !== undefined ||
        info.metadata?.iolaus_dag_node !== undefined
      ) {
        return { reason: 'primary_turn_required' }
      }
      if (!(await permitsRecall(ctx, sessionID, disposed, signal))) {
        return { reason: 'policy_denied' }
      }
      const results: unknown[] = await Promise.all(producers.map((fn) => fn(request)))
      if (
        disposed() ||
        signal.aborted ||
        Reflect.get(globalThis, selection) !== registry ||
        producers.length !== registry.size ||
        producers.some((fn) => !registry.has(fn))
      ) {
        return null
      }
      const local = results.filter((item) => item !== undefined)
      return local.length === 1 ? local[0] : null
    }
    // Registry callbacks do not accept an AbortSignal. Bound their wait separately.
    const resolve = async (deadline = AbortSignal.timeout(timeoutMs)) => {
      const signal = call.signal ? AbortSignal.any([deadline, call.signal]) : deadline
      const stopped = Promise.withResolvers<null>()
      const stop = () => stopped.resolve(null)
      if (signal.aborted) {
        return null
      }
      signal.addEventListener('abort', stop, { once: true })
      try {
        return await Promise.race([lookup(signal), stopped.promise])
      } finally {
        signal.removeEventListener('abort', stop)
      }
    }
    const choice = await resolve()
    if (call.signal?.aborted) {
      return { reason: 'cancelled' }
    }
    if (!isRecord(choice) || choice.ok !== true || !Array.isArray(choice.projects)) {
      const reason = isRecord(choice) ? choice.reason : null
      return {
        reason:
          typeof reason === 'string' && /^[a-z_]{1,64}$/.test(reason)
            ? reason
            : 'selection_unavailable',
      }
    }
    const { projects } = choice
    const aliases = new Set(['home'])
    if (
      !projects.length ||
      projects.length > 3 ||
      projects.some((p, i) => {
        if (!isRecord(p) || typeof p.directory !== 'string' || !p.directory) {
          return true
        }
        if (!i) {
          return p.alias !== undefined || p.directory !== realpathSync(request.directory)
        }
        if (typeof p.alias !== 'string' || !p.alias.trim() || aliases.has(p.alias.toLowerCase())) {
          return true
        }
        aliases.add(p.alias.toLowerCase())
        return false
      }) ||
      new Set(projects.map((p) => p.directory)).size !== projects.length
    ) {
      return { reason: 'invalid_selection' }
    }
    const expires = choice.expiresAt ?? (projects.length === 1 ? Number.MAX_SAFE_INTEGER : 0)
    if (typeof expires !== 'number' || !Number.isSafeInteger(expires) || expires <= Date.now()) {
      return { reason: 'expired' }
    }
    const stamp = JSON.stringify(choice)
    // Check all selected keys together before a DB mismatch can hide one side of a collision.
    const identities = projects.map(({ directory }) => {
      try {
        return checkoutIdentity(directory, env)
      } catch {
        return null
      }
    })
    if (
      identities.some(
        (identity, i) =>
          identity &&
          identities.some(
            (other, j) => i !== j && other && matchesProject(identity.project, other.project)
          )
      )
    ) {
      return { reason: 'project_conflict' }
    }
    const validate = async (signal: AbortSignal) =>
      JSON.stringify(await resolve(signal)) === stamp && Date.now() < expires
    const plans = await Promise.all(
      projects.map(async ({ alias = 'Home', directory }, index) => {
        const scope = createCheckoutScope(ctx, env, { directory, validate })
        const preview = await scope.preview(sessionID)
        if (
          preview.state !== 'ready' ||
          preview.checkout !== directory ||
          preview.project !== identities[index]?.project
        ) {
          return { target: { alias, reason: 'checkout_or_source_unverified' } }
        }
        return {
          target: {
            alias,
            checkout: preview.checkout,
            project: preview.project,
            branch: '分支未核实',
          },
          search: (query: string, signal: AbortSignal) =>
            scope.search(sessionID, preview.token, query, 'project', signal),
          scope,
        }
      })
    )
    return { plans, validate }
  }
}

export function createScopedRecall(
  ctx: Plugin.Context,
  disposed: () => boolean,
  env: Record<string, string | undefined> = process.env,
  timeoutMs = 8000
) {
  const selectionFor = createSelection(ctx, disposed, env, timeoutMs)
  async function recall(input: unknown, call: Call) {
    if (!isRecord(input) || Object.keys(input).some((k) => k !== 'query' && k !== 'mode')) {
      return { reason: 'invalid_input' }
    }
    if (input.mode === 'branch') {
      return { reason: 'branch-unverified' }
    }
    const selected = await selectionFor(call)
    if (!selected.plans) {
      return selected
    }
    const { plans, validate } = selected
    const targets = plans.map((p) => p.target)
    const preview = { state: 'preview', notice, targets }
    const { query } = input
    if (
      input.mode !== 'project' ||
      typeof query !== 'string' ||
      !query.trim() ||
      query.length > 256 ||
      !plans.some((p) => p.search) ||
      !(await confirm(ctx, call, `${notice}\n${JSON.stringify({ query, targets })}`))
    ) {
      return preview
    }
    const results = await Promise.all(
      plans.map(async ({ target, search }) => {
        if (!search) {
          return { target, rows: [] }
        }
        const timeout = AbortSignal.timeout(timeoutMs)
        const signal = call.signal ? AbortSignal.any([timeout, call.signal]) : timeout
        const result = await search(query, signal)
        const state = timeout.aborted ? 'timeout' : result.state
        return {
          target: { ...target, state },
          rows: result.state === 'ready' && !signal.aborted ? result.rows : [],
          omitted: result.state !== 'ready' || result.omitted || signal.aborted,
        }
      })
    )
    if (call.signal?.aborted) {
      return {
        targets: targets.map(({ alias }) => ({ alias, state: 'cancelled' })),
        rows: [],
        partial: true,
      }
    }
    if (!(await validate(AbortSignal.timeout(timeoutMs)))) {
      return { reason: 'selection_changed', rows: [], partial: true }
    }
    return {
      notice,
      partial: results.some((r) => r.omitted ?? true),
      targets: results.map((r) => r.target),
      rows: merge(results.map((r) => r.rows)),
    }
  }
  return {
    name: 'scoped_recall',
    options: { namespace: 'claude_mem' },
    description:
      'Preview this turn’s Iolaus Home selection. Only on explicit request, mode project + query asks the user to authorize up to three project-level leads. Not branch evidence.',
    input: {
      type: 'object',
      properties: {
        mode: { enum: ['preview', 'project', 'branch'], type: 'string' },
        query: { type: 'string', maxLength: 256 },
      },
      additionalProperties: false,
    },
    async execute(input: unknown, call: Call) {
      try {
        return { content: JSON.stringify(await recall(input, call)) }
      } catch {
        return { content: JSON.stringify({ reason: 'unavailable' }) }
      }
    },
  }
}
