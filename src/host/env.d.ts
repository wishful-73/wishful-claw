// T-170：原来这里有一行 `/// <reference types="electron-vite/node" />`，
// 它只为给下面两件事提供类型，现已随 Electron 一起移除。
//
// 1. `process.resourcesPath` —— Electron 给 `process` 挂的扩展字段。
//    sidecar 是纯 Node 进程，运行期它是 `undefined`；声明成选填才诚实的，
//    调用方必须自己兜底（见 `plugin-command-handlers.ts`）。
// 2. `declare module '*.png'` —— 打包期把图片当模块解析，纯 Node 侧不需要，
//    但保留声明不影响任何东西。

export {}

declare global {
  namespace NodeJS {
    interface Process {
      /** Electron 专有字段。纯 Node 下为 `undefined`，调用方必须兜底。 */
      readonly resourcesPath?: string
    }
  }
}

declare module '*.png' {
  const src: string
  export default src
}
