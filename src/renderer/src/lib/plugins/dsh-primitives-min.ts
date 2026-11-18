/**
 * `@deepseek-ai/dsh-client-ui-primitives` 的最小实现（T-390 刀 1）。
 *
 * ## 为什么不把 dsh 那份 12700 行搬进来
 *
 * 实测 10 个 ui 插件的 `require` 全集只用到两类东西：**图标组件**和**几个工具函数**。
 * 而 dsh 那份 primitives 里还带着整条 markdown / shiki / katex / diff 链路 ——
 * 那是 dsh 自己的聊天区组件，插件根本碰不到。搬它等于把一条我们已经有（且风格不同）的
 * 渲染栈再引一遍，收益是 0，代价是构建变慢、样式打架、两个 markdown 渲染器抢同一片 DOM。
 *
 * ## 缺的导出为什么用占位而不是抛
 *
 * 插件在 `apply` 阶段就会解构图标（`const { IconPlay } = require('…')`），抛错等于整个插件装不上。
 * 占位组件渲染成一个空的内联块：插件照常跑、界面不炸、控制台留一行「缺了 icon:X」。
 * 这是**明确可见**的降级，不是假装成功 —— 面板与日志里查得到缺什么。
 *
 * ## 图标为什么是 Proxy
 *
 * dsh 的图标名有几百个（`IconPlayOutlineRegular` 这种命名），而一个插件通常只用 2-3 个。
 * 逐个实现没有意义；Proxy 让任意名字都能拿到，「用到哪个缺哪个」由日志说话。
 *
 * ## 光有 Proxy 不够：esbuild 的 `__toESM` 会把动态名丢掉
 *
 * 插件的构建产物是这么拿模块的：
 *
 * ```js
 * let prim = require('@deepseek-ai/dsh-client-ui-primitives')
 * prim = __toESM(prim, 1)
 * ```
 *
 * 而 `__toESM` 是 `Object.create(Object.getPrototypeOf(mod))` + 只拷 `Object.getOwnPropertyNames(mod)`。
 * Proxy 没拦 `ownKeys`，`getOwnPropertyNames` 返回的只是 target 上那几个真实键 —— 于是
 * **`__toESM` 之后拿到的是个不带任何图标的新对象**，插件里 `prim.IconSettingsOutlineMedium`
 * 就是 `undefined`，`jsx(undefined)` 把整棵树的界外边界打成白屏。
 *
 * 修法不是去列举几百个图标名，而是把这个漏洞按机制堵上：让 `getPrototypeOf` 指向**另一层
 * 同样「什么名字都有」的 Proxy**。`Object.create` 出来的命名空间自身没有该名字时沿原型链找，
 * 照样落到占位组件上。esbuild 怎么拷都影响不到原型。
 */

import { createElement, type ReactNode } from 'react'
import { DSH_PRIMITIVE_CONTROLS } from './dsh-primitives-controls'
import { resolveDshIcon } from './dsh-primitives-icons'
import * as DSH_VENDOR_PRIMITIVES from '../../vendor/dsh-primitives'

/** 没实现的名字 → 只报一次的记录器。 */
export type MissingReporter = (name: string) => void

export interface PrimitivesOptions {
  /** 缺导出时的通知。默认 `console.warn`，每个名字只报一次。 */
  onMissing?: MissingReporter
  /** 占位组件的爱 class。默认空块，不占布局。 */
  placeholderClassName?: string
}

function defaultReporter(name: string): void {
  console.warn(`[dsh-primitives] 还没有实现 "${name}"，已用占位替代（不影响插件其余部分）`)
}

/**
 * 造一个「什么名字都有」的图标占位组件。
 *
 * 用函数组件而不是字符串标签：dsh 的图标是 `React.forwardRef` 组件，
 * 插件会把 `className` / `size` 传进来，字符串标签会把未知属性喷到 DOM 上。
 */
function placeholderIcon(name: string, className: string | undefined): unknown {
  const Placeholder = (props: { className?: string; size?: number }): ReactNode =>
    createElement('span', {
      'data-dsh-icon': name,
      'data-dsh-missing': 'true',
      className: [className, props.className].filter(Boolean).join(' ') || undefined,
      style: { display: 'inline-block', width: props.size ?? 16, height: props.size ?? 16 }
    })
  Placeholder.displayName = `DshMissingIcon(${name})`
  return Placeholder
}

/**
 * 造 primitives 门面。
 *
 * 已实现的：`writeClipboard` / `readClipboard` / `clsx` 语义的 `cx` / `noop`。
 * 其余任何名字（图标为主）拿到的是占位组件。
 */
export function createDshPrimitives(options: PrimitivesOptions = {}): Record<string, unknown> {
  const report = options.onMissing ?? defaultReporter
  const reported = new Set<string>()

  const real: Record<string, unknown> = {
    /**
     * 兜底：自研的 5 个控件（T-391 刀 2）与下拉菜单（T-394 刀 G）。
     *
     * 上面那层（dsh 原版）已经有同名实现时会盖掉它们 —— 保留只是为了
     * 万一 vendor 侧某个导出被裁掉时不至于是空的。
     */
    ...DSH_PRIMITIVE_CONTROLS,
    /**
     * dsh 原版 primitives（T-394 刀 H）。
     *
     * 市场插件用到 39 个名字，其中一半是有行为的组件（可展开行 / 分段页签 / JSON 树 /
     * 设置表单 / 图标全量）。占位块能骗过 `!== undefined`，却画不出东西 ——
     * 那就是「装了等于没装」。所以原样搬，插件看到的就是 dsh 自己的组件。
     */
    ...DSH_VENDOR_PRIMITIVES,
    /** 插件最常用的那个：把文本写进剪贴板。 */
    writeClipboard: async (text: string): Promise<boolean> => {
      try {
        await navigator.clipboard.writeText(String(text))
        return true
      } catch {
        return false
      }
    },
    readClipboard: async (): Promise<string> => {
      try {
        return await navigator.clipboard.readText()
      } catch {
        return ''
      }
    },
    noop: (): void => undefined,
    /** dsh 内部用的 className 拼接（就是 clsx 的两个参数子集）。 */
    cx: (...parts: Array<string | false | null | undefined>): string => parts.filter(Boolean).join(' ')
  }

  /** 缺哪个名字就报一次、给一个占位。两个 Proxy 共用同一条记录，不会重复刷屏。 */
  const placeholderFor = (prop: string): unknown => {
    // 图标先走语义表（T-394 刀 G）：`IconSettingsOutlineMedium` → lucide 的 Settings。
    // 查不到才降级 —— 这两步合起来让「缺图标」不再是「一片空白」。
    const icon = resolveDshIcon(prop)
    if (icon !== undefined) return icon
    if (!reported.has(prop)) {
      reported.add(prop)
      report(prop)
    }
    return placeholderIcon(prop, options.placeholderClassName)
  }

  /**
   * 动态层：`__toESM` 造出来的命名空间的原型。
   *
   * 它自己也要先看 `real` —— 万一某个真实键没被拷过去（比如 `__toESM` 的 except 分支），
   * 原型上还能拿到真实现，而不是又一次降级成图标占位。
   */
  const dynamicLayer = new Proxy(
    {},
    {
      get(_target, prop) {
        if (Reflect.has(real, prop)) return Reflect.get(real, prop)
        // `then` / `Symbol.toStringTag` 这些是运行时/工具库探测的，不该被当成缺图标。
        if (typeof prop !== 'string' || prop === 'then' || prop === 'toJSON') return undefined
        return placeholderFor(prop)
      }
    }
  ) as Record<string, unknown>

  return new Proxy(real, {
    get(target, prop) {
      if (prop in target) return Reflect.get(target, prop)
      // `then` / `Symbol.toStringTag` 这些是运行时/工具库探测的，不该被当成缺图标。
      if (typeof prop !== 'string' || prop === 'then' || prop === 'toJSON') return undefined
      return placeholderFor(prop)
    },
    has(target, prop) {
      return prop in target || typeof prop === 'string'
    },
    /** 就靠这一条把 `__toESM` 的拷贝挡住：它拷的是自身键，找的是原型链。 */
    getPrototypeOf() {
      return dynamicLayer
    }
  })
}
