/**
 * T-626-103：`resources` 服务 —— 资源协议注册表 + `useResource` 标准钩子。
 *
 * 上游 `packages/client/resources/src/client/resources.ts` 的 `Resources` 面：
 * provider 按 `protocol` 注册（`dsh-resource://<type>/…` 的 host），`source(address)` 给一份
 * live 快照，`pin(address, signal)` 不订阅也把资源占住。订阅者 / pin 归零就 abort 流、
 * 状态回 `idle`（记录本身留着 —— 上游注释：保住 `source()` 的引用稳定，React 的
 * 渲染-订阅窗口和 StrictMode 重挂才不会每次都重开流）。
 *
 * 与上游的差别（如实写，不假装）：
 * - 上游用 `ctx.effect` 管 provider 生命周期；我们没接 cordis effect，`register` 直接返回幂等 disposer；
 * - 没做 `ResourceProtocolMap` 的类型注册表（我们这层全是 unknown），类型只作提示。
 *
 * `useResource` 不在服务对象上 —— 它是**标准钩子**，由 `createDshUseResource(resources)` 造出来
 * 挂进 slot 标准 props（见 `dsh-slot-standard-hooks.ts`）。
 */

import { useMemo, useSyncExternalStore } from 'react'
import { createDshStore, type DshObservableSnapshot } from './dsh-observable'

/** 上游 `RESOURCE_SCHEME`：资源地址只认这一个 scheme（`sidebar://…` 是导航地址不是资源）。 */
export const DSH_RESOURCE_SCHEME = 'dsh-resource'

export type DshResourceStatus = 'none' | 'loading' | 'live' | 'failed'

export interface DshResourceSnapshot<T = unknown> {
  readonly status: DshResourceStatus
  readonly value: T | undefined
  readonly failure: unknown
}

/** 上游 `RemoteResult<T>`：`ok` 帧换值，失败帧记 `failure` 但保留上一个值。 */
export type DshRemoteResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: unknown }

export interface DshResourceOpenContext {
  readonly signal: AbortSignal
}

export interface DshResourceProvider<T = unknown> {
  readonly protocol: string
  open(address: string, ctx: DshResourceOpenContext): AsyncIterable<DshRemoteResult<T>>
}

export interface DshResourcesService {
  register(provider: DshResourceProvider): () => void
  pin(address: string, signal: AbortSignal): void
  source(address: string): DshObservableSnapshot<DshResourceSnapshot>
}

/**
 * 一个地址的 protocol key：`dsh-resource://` 的 host（小写）。
 * 别的 scheme 或 URL 解析不了的地址不算资源地址（与上游 `protocolOf` 同义）。
 */
export function dshResourceProtocolOf(address: string): string | undefined {
  let parsed: URL
  try {
    parsed = new URL(address)
  } catch {
    return undefined
  }
  if (parsed.protocol !== `${DSH_RESOURCE_SCHEME}:`) return undefined
  return parsed.hostname === '' ? undefined : parsed.hostname.toLowerCase()
}

function idle(status: 'none' | 'loading'): DshResourceSnapshot {
  return { status, value: undefined, failure: undefined }
}

interface ResourceRecord {
  readonly address: string
  readonly protocol: string | undefined
  readonly store: ReturnType<typeof createDshStore<DshResourceSnapshot>>
  readonly source: DshObservableSnapshot<DshResourceSnapshot>
  /** 订阅者 + pin 计数；> 0 时流开着。 */
  holders: number
  controller: AbortController | undefined
}

export function createDshResources(): DshResourcesService {
  const providers = new Map<string, DshResourceProvider>()
  const records = new Map<string, ResourceRecord>()

  const providerOf = (protocol: string | undefined): DshResourceProvider | undefined =>
    protocol === undefined ? undefined : providers.get(protocol)

  const recordsOf = (protocol: string): ResourceRecord[] => {
    const out: ResourceRecord[] = []
    for (const record of records.values()) if (record.protocol === protocol) out.push(record)
    return out
  }

  const start = (record: ResourceRecord): void => {
    const provider = providerOf(record.protocol)
    if (provider === undefined) return
    const controller = new AbortController()
    record.controller = controller
    if (record.store.getSnapshot().status !== 'loading') record.store.set(idle('loading'))
    void consume(record, provider, controller.signal)
  }

  const stop = (record: ResourceRecord): void => {
    record.controller?.abort()
    record.controller = undefined
  }

  /** 流里的失败是帧、不是异常；流自己抛是 provider 写错了，让它冒出来（上游同义）。 */
  const consume = async (
    record: ResourceRecord,
    provider: DshResourceProvider,
    signal: AbortSignal
  ): Promise<void> => {
    try {
      const stream = provider.open(record.address, { signal })
      for await (const frame of stream) {
        if (signal.aborted) break
        record.store.set(
          frame.ok
            ? { status: 'live', value: frame.value, failure: undefined }
            : { status: 'failed', value: record.store.getSnapshot().value, failure: frame.error }
        )
      }
    } catch (error) {
      if (signal.aborted) return
      console.warn('[dsh-resources] provider 的流自己抛了（上游约定失败应走 failure 帧）:', error)
      record.store.set({
        status: 'failed',
        value: record.store.getSnapshot().value,
        failure: error
      })
    }
  }

  const hold = (record: ResourceRecord): void => {
    record.holders += 1
    if (record.holders === 1) start(record)
  }

  const release = (record: ResourceRecord): void => {
    if (record.holders <= 0) return
    record.holders -= 1
    if (record.holders > 0) return
    stop(record)
    record.store.set(idle(providerOf(record.protocol) === undefined ? 'none' : 'loading'))
  }

  const attach = (record: ResourceRecord): void => {
    if (record.holders > 0) {
      start(record)
      return
    }
    record.store.set(idle('loading'))
  }

  const detach = (record: ResourceRecord): void => {
    stop(record)
    record.store.set(idle('none'))
  }

  const recordOf = (address: string): ResourceRecord => {
    const existing = records.get(address)
    if (existing !== undefined) return existing
    const protocol = dshResourceProtocolOf(address)
    const store = createDshStore<DshResourceSnapshot>(
      idle(providerOf(protocol) === undefined ? 'none' : 'loading')
    )
    const record: ResourceRecord = {
      address,
      protocol,
      store,
      holders: 0,
      controller: undefined,
      source: {
        getSnapshot: () => store.getSnapshot(),
        subscribe: (listener) => {
          const unsubscribe = store.subscribe(listener)
          hold(record)
          let active = true
          return () => {
            if (!active) return
            active = false
            unsubscribe()
            release(record)
          }
        }
      }
    }
    records.set(address, record)
    return record
  }

  return {
    register(provider: DshResourceProvider): () => void {
      const protocol = provider?.protocol
      if (typeof protocol !== 'string' || protocol === '') {
        throw new Error('resources.register: provider 需要 protocol（资源地址的 host）')
      }
      if (providers.has(protocol)) {
        throw new Error(`resources: protocol "${protocol}" already has a provider`)
      }
      providers.set(protocol, provider)
      for (const record of recordsOf(protocol)) attach(record)
      let live = true
      return () => {
        if (!live) return
        live = false
        if (providers.get(protocol) !== provider) return
        providers.delete(protocol)
        for (const record of recordsOf(protocol)) detach(record)
      }
    },

    pin(address: string, signal: AbortSignal): void {
      if (signal.aborted) return
      const record = recordOf(address)
      hold(record)
      signal.addEventListener('abort', () => release(record), { once: true })
    },

    source(address: string): DshObservableSnapshot<DshResourceSnapshot> {
      return recordOf(address).source
    }
  }
}

/**
 * 造 `useResource(address)` 钩子（上游 GlobalStandardProps 的根键控钩子）。
 * 地址变了换 source；同一个地址拿到的是同一份记录（引用稳定，不会每次渲染重开流）。
 */
export function createDshUseResource(resources: DshResourcesService): <T = unknown>(
  address: string
) => DshResourceSnapshot<T> {
  return function useResource<T = unknown>(address: string): DshResourceSnapshot<T> {
    const source = useMemo(() => resources.source(address), [resources, address])
    return useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot) as DshResourceSnapshot<T>
  }
}

/** 没有任何 provider 时的写法：`useResource` 拿到的就是 `{ status: 'none' }`。 */
export function readDshResourceSnapshot(address: string): DshResourceSnapshot {
  return dshResourceProtocolOf(address) === undefined
    ? idle('none')
    : { status: 'loading', value: undefined, failure: undefined }
}
