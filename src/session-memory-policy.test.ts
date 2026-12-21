import { type PolicyHost, officialContext } from './session-memory-policy'
import { afterEach, describe, expect, test } from 'bun:test'

const key = Symbol.for('opencode.session-memory-policy.v1')
const original = Object.getOwnPropertyDescriptor(globalThis, key)
afterEach(() => {
  if (original) {
    Object.defineProperty(globalThis, key, original)
  } else {
    Reflect.deleteProperty(globalThis, key)
  }
})

function install(...entries: unknown[]) {
  const registry = new Set(entries)
  Reflect.set(globalThis, key, registry)
  return registry
}

const location = { directory: '/one' }
const info = (id: string) => ({
  id,
  location,
  agent: 'same-agent',
  parentID: id === 'native' ? 'parent' : undefined,
  metadata: { memory_policy: { version: 1, mode: 'isolated' } },
})
interface Input {
  sessionID: string
  system?: string[]
  messages?: string[]
}
type Callback = (input: Input) => unknown

// The real V2 domains have generic registrations and branded session IDs. Exercise those
// boundaries with simple frozen hosts; the installed-host fixture uses the actual SDK.
function host(
  fetchInfo: ((id: string) => unknown) | null = info,
  source: AsyncIterable<unknown> = sequence([])
) {
  const calls: string[] = []
  const lookups: string[] = []
  const callbacks = new Map<string, Callback>()
  let disposed = false
  const options = { providerID: 'fixture' }
  const registration = { dispose: () => calls.push('dispose') }
  const session = Object.freeze({
    get: fetchInfo
      ? function get(this: unknown, { sessionID }: Input) {
          expect(this).toBe(session)
          lookups.push(sessionID)
          return fetchInfo(sessionID)
        }
      : undefined,
    hook(name: string, callback: Callback, scope?: object) {
      expect(this).toBe(session)
      expect(scope).toBe(options)
      callbacks.set(name, callback)
      return registration
    },
  })
  const tool = Object.freeze({
    hook(name: string, callback: Callback) {
      expect(this).toBe(tool)
      callbacks.set(name, callback)
      return registration
    },
    transform() {
      expect(this).toBe(tool)
      return registration
    },
  })
  const controller = new AbortController()
  const streamOptions = { signal: controller.signal, types: ['session.text.ended'] }
  const event = Object.freeze({
    subscribe(input: object) {
      expect(this).toBe(event)
      expect(input).toBe(streamOptions)
      return source
    },
  })
  const ctx = Object.freeze({ session, tool, event, location, permission: {} })
  const wrapped = officialContext(
    ctx as unknown as PolicyHost,
    () => disposed
  ) as unknown as typeof ctx
  const receiver = {}
  const record = (name: string) =>
    function capture(this: unknown, request: Input) {
      expect(this).toBe(receiver)
      calls.push(name)
      if (name === 'context') {
        request.system?.push('startup')
        request.messages?.push('primed earlier')
      }
      return request.sessionID
    }
  for (const name of ['context', 'prompt', 'compaction', 'title']) {
    expect(wrapped.session.hook(name, record(name), options)).toBe(registration)
  }
  for (const name of ['execute.before', 'execute.after']) {
    expect(wrapped.tool.hook(name, record(name))).toBe(registration)
  }
  return {
    calls,
    lookups,
    ctx,
    wrapped,
    registration,
    controller,
    stream: () => wrapped.event.subscribe(streamOptions),
    invoke: (name: string, input: Input) => callbacks.get(name)?.call(receiver, input),
    dispose() {
      disposed = true
    },
  }
}

async function* sequence(events: unknown[]) {
  yield* events
}

describe('automatic memory only', () => {
  test('no producer: synchronous passthrough, same registrations, no extra session reads', () => {
    Reflect.deleteProperty(globalThis, key)
    const { ctx, wrapped, registration, invoke, calls, lookups } = host(null)
    expect(invoke('prompt', { sessionID: 'a' })).toBe('a')
    expect(Object.hasOwn(globalThis, key)).toBe(false)
    Reflect.set(globalThis, key, { resolve: () => 'isolated' })
    expect(invoke('execute.after', { sessionID: 'b' })).toBe('b')
    install(null, 12)
    expect(invoke('context', { sessionID: 'c' })).toBe('c')
    install(() => 'isolated')
    expect(wrapped.permission).toBe(ctx.permission)
    expect(wrapped.tool.transform()).toBe(registration)
    expect(invoke('title', { sessionID: 'a' })).toBe('a')
    expect(lookups).toEqual([])
    expect(calls).toEqual(['prompt', 'execute.after', 'context', 'title'])
    expect(officialContext<PolicyHost>({}, () => false).session).toBeUndefined()
  })

  test('one fresh real session per decision, not the hint, event agent or previous execution', async () => {
    const issued: unknown[] = []
    const resolved: unknown[][] = []
    let execution = 1
    const { invoke, lookups } = host((id) => {
      const current = { ...info(id), execution }
      issued.push(current)
      return Promise.resolve(current)
    })
    const registry = install(async (...args: [ReturnType<typeof info> & { execution: number }]) => {
      resolved.push(args)
      const [session] = args
      if (session.parentID || session.execution === 2) {
        return 'isolated'
      }
      return undefined
    })
    const input = { sessionID: 'first', agent: 'not-trusted', parentID: 'not-trusted' }
    expect(await invoke('prompt', input)).toBe('first')
    expect(await invoke('prompt', { sessionID: 'native' })).toBeUndefined()
    execution = 2
    expect(await invoke('execute.after', input)).toBeUndefined()
    execution = 3
    expect(await invoke('execute.before', input)).toBe('first')
    expect(lookups).toEqual(['first', 'native', 'first', 'first'])
    expect(resolved).toEqual(issued.map((value) => [value]))
    resolved.forEach(([value], index) => expect(value).toBe(issued[index]))
    registry.clear()
    expect(invoke('prompt', { sessionID: 'native' })).toBe('native')
    expect(lookups).toHaveLength(4)
  })

  test('most restrictive wins in either order; read-only allows only startup context', async () => {
    const { invoke, calls } = host()
    const input: Input = { sessionID: 'a', system: [], messages: ['prompt'] }
    const read = async () => 'read-only'
    const isolate = () => 'isolated'
    const inherit = () => 'inherit'
    install(inherit, read, () => undefined)
    await Promise.all(
      ['prompt', 'execute.before', 'execute.after', 'context'].map((name) => invoke(name, input))
    )
    expect(calls).toEqual(['context'])
    expect(input.system).toEqual(['startup'])
    expect(input.messages).toEqual(['prompt'])
    install(read, isolate, inherit)
    await invoke('context', input)
    install(inherit, isolate, read)
    await invoke('context', input)
    expect(input.system).toEqual(['startup'])
    install(inherit)
    await invoke('context', input)
    expect(input.messages).toEqual(['prompt', 'primed earlier'])
  })

  test('compaction still evicts cached memory after the session becomes restricted', () => {
    const { invoke, calls } = host()
    const input = { sessionID: 'reuse' }
    for (const mode of ['inherit', 'read-only', 'isolated']) {
      install(() => mode)
      expect(invoke('compaction', input)).toBe('reuse')
    }
    expect(calls).toEqual(['compaction', 'compaction', 'compaction'])
  })

  test('missing, malformed, stale or cross-checkout host results never reach a producer', async () => {
    const seen: unknown[] = []
    install((session: unknown) => seen.push(session))
    const hosts = [
      host(null),
      host(() => Promise.reject(new Error('missing'))),
      host(() => null),
      host(() => ({ id: 'native' })),
      host(() => info('wrong')),
      host((id) => ({ ...info(id), location: { directory: '/two' } })),
      host((id) => ({ ...info(id), location: { ...location, workspaceID: 'other' } })),
    ]
    await Promise.all(hosts.map((mock) => mock.invoke('prompt', { sessionID: 'native' })))
    expect(hosts.flatMap((mock) => mock.calls)).toEqual([])
    expect(seen).toEqual([])
  })

  test('throws, rejections, invalid answers and stalled checks cannot grant access or hang a hook', async () => {
    const { invoke, calls } = host()
    const input = { sessionID: 'native' }
    install(() => {
      throw new Error('failed')
    })
    await invoke('prompt', input)
    install(
      () => 'inherit',
      () => Promise.reject(new Error('failed'))
    )
    await invoke('context', input)
    install(() => ({ mode: 'inherit' }))
    await invoke('context', input)
    install(() => new Promise(() => {}))
    await Promise.all([invoke('execute.after', input), invoke('context', input)])
    expect(calls).toEqual([])
  })

  test('unload and registry replacement discard late answers', async () => {
    const { invoke, dispose, calls } = host()
    const input = { sessionID: 'a' }
    const ready = Promise.withResolvers<void>()
    const pending = Promise.withResolvers<string>()
    install(() => {
      ready.resolve()
      return pending.promise
    })
    const first = invoke('context', input)
    await ready.promise
    install(() => 'isolated')
    pending.resolve('inherit')
    await first
    install(async () => 'inherit')
    const second = invoke('prompt', input)
    dispose()
    await second
    await invoke('execute.after', input)
    expect(calls).toEqual([])
  })

  test('a resolver removed during session lookup is never called', async () => {
    const pending = Promise.withResolvers<unknown>()
    const { invoke, calls } = host(() => pending.promise)
    const registry = install(() => calls.push('stale resolver'))
    const first = invoke('context', { sessionID: 'a' })
    registry.clear()
    pending.resolve(info('a'))
    await first
    expect(calls).toEqual([])
  })
})

describe('official event subscription', () => {
  const event = (type: string, id = 'a') => ({ type, data: { sessionID: id }, location })
  const text = event('session.text.ended')
  const done = event('session.execution.succeeded')
  const compact = event('session.compaction.ended')
  const deleted = event('session.deleted')

  test('lookup only relevant local events; deletion, unknown and unrelated events pass through', async () => {
    const unrelated = [event('session.text.delta'), event('other'), { other: true }, null]
    const events = [
      ...unrelated,
      { ...done, location: { directory: '/two' } },
      { ...done, data: null },
      { ...done, data: { sessionID: '' } },
      event('session.tool.called'),
      text,
      done,
      compact,
      deleted,
      event('session.execution.succeeded', 'native'),
    ]
    const { stream, lookups } = host(info, sequence(events))
    install(async ({ id }: { id: string }) => (id === 'a' ? 'read-only' : 'isolated'))
    expect(await Array.fromAsync(stream())).toEqual([...unrelated, deleted])
    expect(lookups).toEqual(['a', 'a', 'a', 'a', 'native'])
  })

  test('policy is live across a single subscription; no cached grant for summaries', async () => {
    async function* source() {
      yield text
      const registry = install(() => 'inherit')
      yield done
      registry.add(() => 'isolated')
      yield compact
      registry.clear()
      yield deleted
    }
    const { stream, lookups } = host(info, source())
    expect(await Array.fromAsync(stream())).toEqual([text, done, deleted])
    expect(lookups).toEqual(['a', 'a'])
  })

  test('early return closes the underlying iterator exactly once', async () => {
    let closed = 0
    async function* source() {
      try {
        yield text
        yield done
      } finally {
        closed++
      }
    }
    const { stream } = host(info, source())
    const iterator = stream()[Symbol.asyncIterator]()
    expect(await iterator.next()).toEqual({ value: text, done: false })
    await iterator.return?.()
    expect(closed).toBe(1)
  })

  test('a pending decision does not stall another stream; abort closes without another pull', async () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<string>()
    install(({ id }: { id: string }) => {
      if (id === 'a') {
        entered.resolve()
        return release.promise
      }
      return 'inherit'
    })
    let closed = false
    async function* source() {
      try {
        yield text
        throw new Error('read after cancellation')
      } finally {
        closed = true
      }
    }
    const slow = host(info, source())
    const fast = event('session.execution.succeeded', 'b')
    const pending = Array.fromAsync(slow.stream())
    await entered.promise
    expect(await Array.fromAsync(host(info, sequence([fast])).stream())).toEqual([fast])
    slow.controller.abort()
    expect(await pending).toEqual([])
    expect(closed).toBe(true)
    release.resolve('inherit')
  })
})
