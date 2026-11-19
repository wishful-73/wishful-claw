/**
 * T-394 刀 A：`ctx.remote.$mount()` 真挂载 —— 成对插件的第一块地基。
 *
 * ## 这个文件解决什么
 *
 * dsh 的成对插件在 `apply` 里第一句就是：
 *
 * ```js
 * const disposeRemote = await ctx.remote.$mount(TYPERT_REMOTE)
 * ```
 *
 * `TYPERT_REMOTE` 是它自带的 descriptor 表（`{ package, descriptors: [{ namespace, method, ... }] }`），
 * 挂上之后插件才在自己的组件里调 `ctx.remote.<namespace>.<method>(...)`。
 * 以前这里是一个一律 reject 的桩（T-393 刀 2）：能查、能说话，但挂不上。
 *
 * ## 什么算「挂上了」
 *
 * **只有宿主真的能做这件事才算。** handler 表由宿主自己填（`installDshRemoteHandlers`），
 * 表里没有 `<namespace>/<method>` 就整批 reject，文案里点名缺哪一条 —— 不做「先假装挂上、
 * 等调用时再炸」那种半瓶子。市场里装着但用不了的插件已经够多了。
 *
 * ## 为什么一次挂载失败要整批回滚
 *
 * 一个插件常常在一条 `$mount` 里挂好几个 ns。挂一半的结果是：插件以为全有了，
 * 走到第二个 ns 才出错，而我们这边的记录里它是「大部分正常」。整批要么全挂、要么不挂。
 */

/** 宿主侧的一条实现：参数是 descriptor 里的参数**按声明顺序**。 */
export type DshRemoteHandler = (params: readonly unknown[]) => Promise<unknown>

/** key 用 `<namespace>/<method>`；descriptor 自报的 `id` 也认（dsh 里两者常相等）。 */
export type DshRemoteHandlerTable = Record<string, DshRemoteHandler>

export interface DshRemoteService {
  /** 挂 descriptor 表，返回撤销函数（dsh 的签名：`Promise<() => Promise<void>>`）。 */
  $mount: (contribution: unknown) => Promise<() => Promise<void>>
  /** 已经挂上的命名空间 —— 服务表据此展开 `remote.<ns>` 这一层名字。 */
  mountedNamespaces: () => readonly string[]
  /** 某个命名空间的服务对象（如 `{ resume }`）；没挂上返回 `undefined`。 */
  namespace: (name: string) => Record<string, unknown> | undefined
  /**
   * 凭据面（`describe / set / unset`）。
   *
   * 市场插件 `dsh-agent-plugins-market` 的 `inject` 里有 `remote.credentials`，并且**直接调**
   * 那三个方法 —— 这一面消失等于它当场崩。壳里没有凭据库，所以三个方法如实回 `unsupported`
   * （T-393 刀 2 的口径：可以说没有，不能说成功）。
   */
  credentials: {
    describe: () => Promise<DshRemoteCallFailure>
    set: () => Promise<DshRemoteCallFailure>
    unset: () => Promise<DshRemoteCallFailure>
  }
  /** 测试/重置用：撤掉全部挂载。 */
  reset: () => void
}

/** 一次调用的如实失败（形状照 dsh 的远程失败）。 */
export interface DshRemoteCallFailure {
  ok: false
  code: string
  message: string
}

interface DescriptorLine {
  id: string
  namespace: string
  method: string
}

/** 从 `{ descriptors: [...] }` 里取出干净的挂载行；任何一条不合法就抛人话。 */
function readDescriptorLines(contribution: unknown): DescriptorLine[] {
  if (!contribution || typeof contribution !== 'object') {
    throw new Error('$mount 需要一个 { descriptors: [...] } 对象')
  }
  const raw = (contribution as { descriptors?: unknown }).descriptors
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('$mount 的 descriptors 是空的 —— 没有可挂的东西')
  }
  return raw.map((entry, index) => {
    const descriptor = (entry ?? {}) as Record<string, unknown>
    const namespace = typeof descriptor.namespace === 'string' ? descriptor.namespace.trim() : ''
    const method = typeof descriptor.method === 'string' ? descriptor.method.trim() : ''
    if (!namespace || !method) {
      throw new Error(`$mount 的第 ${index + 1} 条 descriptor 没有 namespace/method`)
    }
    const reported = typeof descriptor.id === 'string' ? descriptor.id.trim() : ''
    return { id: reported || `${namespace}/${method}`, namespace, method }
  })
}

/**
 * @param handlers 宿主实现表。传函数而不是对象：handler 可能在插件被求值之后才装进来
 *                 （启动时序），每次 `$mount` 现取才不会被一张旧快照卡住。
 */
export function createDshRemote(handlers: () => DshRemoteHandlerTable): DshRemoteService {
  /** namespace → 已挂上的方法表。同一个 ns 可以被多个插件各挂不同方法。 */
  const mounted = new Map<string, Map<string, DshRemoteHandler>>()
  const unsupported = (what: string): Promise<DshRemoteCallFailure> =>
    Promise.resolve({
      ok: false,
      code: 'unsupported',
      message: `这个壳还没有凭据库，${what} 暂时不可用`
    })

  return new Proxy(
    {
      credentials: {
        describe: () => unsupported('读取凭据'),
        set: () => unsupported('保存凭据'),
        unset: () => unsupported('删除凭据')
      },

      async $mount(contribution) {
        const lines = readDescriptorLines(contribution)
        const table = handlers()
        const missing = lines.filter(
          (line) => (table[line.id] ?? table[`${line.namespace}/${line.method}`]) === undefined
        )
        if (missing.length > 0) {
          const names = missing.map((line) => `${line.namespace}/${line.method}`).join(' / ')
          throw new Error(
            `需要 dsh 宿主能力「${names}」，当前壳没有实现：` +
              '这一半是 host 侧语义（不是接口形状），得按壳自己的能力来写，不能假装挂上。'
          )
        }

        const attached: Array<{ namespace: string; method: string }> = []
        for (const line of lines) {
          const handler = (table[line.id] ??
            table[`${line.namespace}/${line.method}`]) as DshRemoteHandler
          const bucket = mounted.get(line.namespace) ?? new Map<string, DshRemoteHandler>()
          bucket.set(line.method, handler)
          mounted.set(line.namespace, bucket)
          attached.push({ namespace: line.namespace, method: line.method })
        }

        let disposed = false
        return async (): Promise<void> => {
          if (disposed) return
          disposed = true
          for (const line of attached) {
            const bucket = mounted.get(line.namespace)
            if (bucket === undefined) continue
            bucket.delete(line.method)
            if (bucket.size === 0) mounted.delete(line.namespace)
          }
        }
      },

      mountedNamespaces: () => [...mounted.keys()],

      namespace(name: string): Record<string, unknown> | undefined {
        const bucket = mounted.get(name)
        if (bucket === undefined || bucket.size === 0) return undefined
        const face: Record<string, unknown> = {}
        for (const [method, handler] of bucket) {
          // 插件按位置传参（`resume(sessionId)`），handler 拿数组自己按 descriptor 顺序取。
          face[method] = async (...args: unknown[]): Promise<unknown> => handler(args)
        }
        return face
      },

      reset() {
        mounted.clear()
      }
    } as DshRemoteService,
    {
      /**
       * T-394 刀 F：`$mount` 之后插件写的是 `ctx.remote.resumeButton.resume(...)` ——
       * 命名空间是 **`ctx.remote` 上的属性**，不是让我们自己调 `namespace()` 取。
       * 以前 `remote` 只有 `$mount` 那几个键，于是插件一句
       * `Cannot read properties of undefined (reading 'resume')`（按钮点了没反应的真因）。
       */
      get(target, prop, receiver) {
        if (typeof prop === 'string' && !(prop in target)) {
          const face = target.namespace(prop)
          if (face !== undefined) return face
        }
        return Reflect.get(target, prop, receiver)
      },
      has(target, prop) {
        if (typeof prop === 'string' && target.namespace(prop) !== undefined) return true
        return Reflect.has(target, prop)
      }
    }
  )
}
