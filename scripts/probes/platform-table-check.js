// T-427 判据：渲染层平台表 9 键是否真的 register 上了。
// 用法: node scripts/probes/cdp-eval.mjs --port 9334 --file scripts/probes/platform-table-check.js
//
// 只看窗口名判断没用 —— 声明了 9 键、register 了 6 键，插件 require 到 undefined
// 才炸。这里直接调 require 拿真值。
;(() => {
  const loader = window.__ModuleLoader__
  if (!loader) return JSON.stringify({ error: 'window.__ModuleLoader__ 不存在' }, null, 2)

  let state = null
  for (const key of Reflect.ownKeys(loader)) {
    const value = loader[key]
    if (value && typeof value === 'object' && value.factories instanceof Map) {
      state = value
      break
    }
  }

  const specs = [
    'react',
    'react/jsx-runtime',
    'react-dom',
    'react-dom/client',
    '@deepseek-ai/cordis',
    '@deepseek-ai/dsh-client-store',
    '@deepseek-ai/dsh-client-ui-slots',
    '@deepseek-ai/dsh-client-ui-dockkit',
    '@deepseek-ai/dsh-client-ui-primitives'
  ]
  const require = state && state.system ? state.system.require : null
  const resolve = {}
  for (const spec of specs) {
    if (typeof require !== 'function') {
      resolve[spec] = 'NO_SYSTEM'
      continue
    }
    try {
      const value = require(spec)
      resolve[spec] = value === undefined ? 'UNDEFINED' : `ok:${typeof value}`
    } catch (error) {
      resolve[spec] = `ERR:${String((error && error.message) || error).slice(0, 110)}`
    }
  }

  const primitives = (() => {
    if (typeof require !== 'function') return null
    try {
      const mod = require('@deepseek-ai/dsh-client-ui-primitives')
      if (!mod) return null
      const names = [
        'observeComposition',
        'modalSelector',
        'closeTopModal',
        'isBehindModal',
        'useModalLayer'
      ]
      return names.map((name) => `${name}:${name in mod}`)
    } catch (error) {
      return [`ERR:${String((error && error.message) || error).slice(0, 110)}`]
    }
  })()

  return JSON.stringify(
    {
      mode: loader.mode,
      stateFound: state !== null,
      pendingIds: state ? state.queue.map((item) => item.id) : null,
      loadedIds: state ? [...state.exportedById.keys()] : null,
      availableKeys:
        state && state.live && state.live.availableKeys ? state.live.availableKeys() : null,
      resolve,
      primitivesExtraExports: primitives
    },
    null,
    2
  )
})()
