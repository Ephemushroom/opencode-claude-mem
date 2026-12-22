import type { Plugin } from '@opencode/plugin'
import { isRecord } from './worker-client'

const POLICY = Symbol.for('opencode.session-memory-policy.v1')
const LOOKUP_MS = 250
type Mode = 'inherit' | 'read-only' | 'isolated'
type Info = Awaited<ReturnType<Plugin.Context['session']['get']>>
type Resolver = (session: Info) => unknown
export type PolicyHost = Partial<Pick<Plugin.Context, 'location' | 'session' | 'tool' | 'event'>>

// A producer can load after us, or unload while the checkout stays open. Never install a
// registry here, and never use metadata, the hook's agent, or a previous answer as policy.
function resolvers(): Resolver[] {
  const registry: unknown = Reflect.get(globalThis, POLICY)
  return registry instanceof Set
    ? [...registry].filter((entry): entry is Resolver => typeof entry === 'function')
    : []
}

function stillActive(active: Resolver[]): boolean {
  const current = resolvers()
  return current.length === active.length && current.every((fn) => active.includes(fn))
}

function local(ctx: PolicyHost, location: unknown): boolean {
  return (
    isRecord(location) &&
    typeof ctx.location?.directory === 'string' &&
    location['directory'] === ctx.location.directory &&
    location['workspaceID'] === ctx.location.workspaceID
  )
}

async function resolveMode(
  ctx: PolicyHost,
  id: unknown,
  active: Resolver[],
  disposed: () => boolean,
  subscription?: AbortSignal,
  requireInherit = false
): Promise<Mode> {
  if (typeof id !== 'string' || !id.trim() || typeof ctx.session?.get !== 'function') {
    return 'isolated'
  }
  // Bound the entire lookup, even for a resolver or host that ignores cancellation. A
  // failed check with a producer installed must not turn a child into an ordinary session.
  const { session } = ctx
  const controller = new AbortController()
  const { signal } = controller
  const cancelled = Promise.withResolvers<Mode>()
  const cancel = () => {
    cancelled.resolve('isolated')
    controller.abort()
  }
  const timer = setTimeout(cancel, LOOKUP_MS)
  subscription?.addEventListener('abort', cancel, { once: true })
  const lookup = async (): Promise<Mode> => {
    const info = await session.get({ sessionID: id }, { signal })
    if (signal.aborted || disposed() || info?.id !== id || !local(ctx, info.location)) {
      return 'isolated'
    }
    // A checkout may have unloaded while session.get or an async resolver was running.
    if (!stillActive(active)) {
      return 'isolated'
    }
    const modes = await Promise.all(active.map(async (resolve) => resolve(info)))
    if (requireInherit && !modes.includes('inherit')) {
      return 'isolated'
    }
    if (!stillActive(active)) {
      return 'isolated'
    }
    if (modes.some((mode) => mode !== undefined && mode !== 'inherit' && mode !== 'read-only')) {
      return 'isolated'
    }
    return modes.includes('read-only') ? 'read-only' : 'inherit'
  }
  try {
    return await Promise.race([lookup(), cancelled.promise])
  } catch {
    return 'isolated'
  } finally {
    clearTimeout(timer)
    subscription?.removeEventListener('abort', cancel)
  }
}

// Unlike automatic capture, expanding a read requires a live, affirmative producer.
export async function permitsRecall(
  ctx: PolicyHost,
  id: string,
  disposed: () => boolean,
  signal: AbortSignal
) {
  const active = resolvers()
  return (
    active.length > 0 &&
    !signal.aborted &&
    (await resolveMode(ctx, id, active, disposed, signal, true)) === 'inherit'
  )
}

// A private view, including for frozen host domains. Preserve the receiver for host methods
// such as session.get and tool.transform. Registrations and their disposers stay host-owned.
function view<T extends object>(host: T, overrides: object): T {
  return new Proxy(Object.create(host) as T, {
    get(_, key) {
      if (Object.hasOwn(overrides, key)) {
        return Reflect.get(overrides, key)
      }
      const value = Reflect.get(host, key)
      return typeof value === 'function' ? value.bind(host) : value
    },
  })
}

// Both summary triggers and their inputs. In particular session.deleted must reach the
// official plugin to clear its state, even though session.get can no longer find the row.
const CAPTURE_EVENTS = new Set<unknown>([
  'session.text.ended',
  'session.tool.called',
  'session.execution.succeeded',
  'session.compaction.ended',
])

/** Only the downloaded plugin's setup sees this view. No second event subscription. */
export function officialContext<T extends PolicyHost>(ctx: T, disposed: () => boolean): T {
  const guard = <Input extends { readonly sessionID: string }>(
    callback: (input: Input) => void | Promise<void>,
    context = false
  ) =>
    function guarded(this: unknown, input: Input, ...rest: unknown[]) {
      if (disposed()) {
        return
      }
      const active = resolvers()
      if (!active.length) {
        return Reflect.apply(callback, this, [input, ...rest])
      }
      return resolveMode(ctx, input?.sessionID, active, disposed).then((mode) => {
        if (disposed() || mode === 'isolated' || (mode === 'read-only' && !context)) {
          return
        }
        // 17.x can replay previously primed per-message context on continuations. Allow
        // its startup system block, but keep those edits off the real request in read-only.
        if (mode === 'read-only' && 'messages' in input && Array.isArray(input.messages)) {
          input = { ...input, messages: [...input.messages] }
        }
        return Reflect.apply(callback, this, [input, ...rest])
      })
    }

  async function* filter<E>(source: AsyncIterable<E>, signal?: AbortSignal) {
    for await (const event of source) {
      if (disposed() || signal?.aborted) {
        return
      }
      let allowed = true
      if (isRecord(event) && CAPTURE_EVENTS.has(event['type'])) {
        const active = resolvers()
        if (active.length) {
          const { data, location } = event
          // Preserve text-before-summary ordering within this subscription only.
          allowed =
            isRecord(data) &&
            (location === undefined || local(ctx, location)) &&
            // eslint-disable-next-line no-await-in-loop
            (await resolveMode(ctx, data['sessionID'], active, disposed, signal)) === 'inherit'
        }
      }
      if (disposed() || signal?.aborted) {
        return
      }
      if (allowed) {
        yield event
      }
    }
  }

  const { session, tool, event } = ctx
  const domains: Partial<Record<'session' | 'tool' | 'event', object>> = {}
  if (typeof session?.hook === 'function') {
    const hook: typeof session.hook = (name, callback, ...options) => {
      // Upstream's compaction hook only evicts cached context. Keep that cleanup even
      // for isolated turns; the summary write is on session.compaction.ended above.
      const automatic = name === 'prompt' || name === 'context'
      return session.hook(
        name,
        automatic ? guard(callback, name === 'context') : callback,
        ...options
      )
    }
    domains.session = view(session, { hook })
  }
  if (typeof tool?.hook === 'function') {
    const hook: typeof tool.hook = (name, callback, ...options) => {
      const automatic = name === 'execute.before' || name === 'execute.after'
      return tool.hook(name, automatic ? guard(callback) : callback, ...options)
    }
    domains.tool = view(tool, { hook })
  }
  if (typeof event?.subscribe === 'function') {
    const subscribe: typeof event.subscribe = (...args) =>
      filter(event.subscribe(...args), args[0]?.signal)
    domains.event = view(event, { subscribe })
  }
  return view(ctx, domains)
}
