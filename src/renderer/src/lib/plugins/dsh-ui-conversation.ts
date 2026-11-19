/**
 * T-394 刀 D：`uiConversation` 服务 —— 只到「能通过依赖检查、真调用就说话」为止。
 *
 * ## 为什么不是空对象
 *
 * 成对插件（`client-resume-button`）的 `apply` 里写着
 * `ctx.inject(['slots','locale','remote','remote.resumeButton','uiConversation'], applySurface)`；
 * cordis 的语义是**少一个就整段不跑**。我们缺 `uiConversation`，于是按钮从来没注册过 ——
 * 表现是「装上了、启用了、输入框右边什么都没有」，最难查的那一类。
 *
 * 给一个 `{}` 能让它跑起来，但插件里任何一处 `ctx.uiConversation.binding(id)` 都会拿到
 * `undefined` 再以 `undefined is not a function` 炸在别处，看起来像我们的渲染错了。
 * 所以这里给的是**会说话的**对象：访问任何成员都当场抛，并说清 dsh 的 `uiConversation`
 * 到底是什么、我们为什么没有。
 *
 * ## 这不是「已实现 uiConversation」
 *
 * dsh 的 `uiConversation` 是整块会话界面装配服务（`binding` / `views` / `groups` / `events` /
 * `imageUrl` / `seedImageUrl` …），我们没有它 —— 我们的会话界面是自己的组件树。
 * 这个对象唯一的职责是让**只把它当依赖**的插件跑过检查；真拿它干活的插件会在第一次调用时
 * 得到一句人话，而不是一个 `undefined` 崩在深处。
 *
 * 什么时候删掉它：当某个插件开始真调 `uiConversation.*` 时，按它的实际用法补真实现，
 * 而不是继续加只会抛的成员。
 */

/** 这些属性是 JS/React 自己来探的（`then` 判 thenable、`Symbol.iterator` 判可迭代），不该抛。 */
const PROBES = new Set(['then', 'toJSON', 'constructor', 'valueOf', 'toString', 'inspect'])

export function createDshUiConversation(): Record<string, unknown> {
  return new Proxy({} as Record<string, unknown>, {
    get(_target, property) {
      if (typeof property === 'symbol') return undefined
      const name = property
      if (PROBES.has(name)) return undefined
      return (): never => {
        throw new Error(
          `uiConversation.${name} 这个壳没有实现：dsh 的 uiConversation 是整块会话界面装配服务` +
            `（binding / views / groups / events / imageUrl …），我们的会话界面是自己的组件树。` +
            `插件拿它当依赖没问题，真要调它得按本壳的会话接口重写那一段。`
        )
      }
    },
    // `'uiConversation' in ctx` / `Object.keys` 这类探针要看到它存在。
    has: () => true,
    ownKeys: () => []
  })
}
