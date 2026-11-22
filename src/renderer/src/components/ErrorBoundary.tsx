import { Component, Fragment, type ReactNode } from 'react'

interface Props {
  children: ReactNode
  /**
   * 变化时自动清除错误状态。
   *
   * T-167 加的：原先整个应用只有 App 根部一层边界，任何子树抛一次
   * 就把**所有**界面（包括已经渲染好的聊天窗口）换成一张堆栈图，用户只能重启。
   * 一个装饰性的首字母取值不该有这种杀伤力 —— 传入当前视图 / tab 的标识，
   * 崩溃就被限制在那一次视图的生命周期里，切走再切回来即可恢复。
   */
  resetKey?: unknown
  /**
   * 自定义兜底。`retry` 会原地重试一次；不传就退回原始的堆栈面板。
   */
  fallback?: (error: Error | null, retry: () => void) => ReactNode
  /**
   * T-456：接管报错日志。
   *
   * 座位里的插件部件经常**成片**崩（一个插件在同一个座位注册十来个部件，
   * 全都依赖本壳没提供的服务），每个边界都 `console.error` 一遍同一个堆栈，
   * 一次启动就是几十条 —— 真正要紧的错误被埋掉。
   *
   * 传了它就由调用方决定怎么记（去重、带上座位名），这里不再自己打。
   */
  onError?: (error: Error | null) => void
}

interface State {
  hasError: boolean
  error: Error | null
  /** 上一次见到的 resetKey，用来判断外部是不是想让我们复位。 */
  resetKey: unknown
  /**
   * 点一次「重试」自增一次，作为子树的 key。
   *
   * T-212 加的：原来 `retry` 只是把 `hasError` 清掉，React 会把**同一棵子树**
   * 再渲染一遍 —— 子树里已经写进 state 的坏数据还在，或者挂载期的 useEffect
   * 根本不会再跑，于是立刻二次崩溃，用户看到的就是「点了重试没反应」。
   * 换 key 强制卸载重挂，MCP 面板这类靠挂载时拉数据的页面才真有机会恢复。
   */
  attempt: number
}

export class ErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props)
    this.state = { hasError: false, error: null, resetKey: props.resetKey, attempt: 0 }
  }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { hasError: true, error }
  }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    if (props.resetKey === state.resetKey) return null
    // resetKey 变了：既要记住新值，也要在出错态时复位 —— 否则报错页会卡到重启。
    return state.hasError
      ? { hasError: false, error: null, resetKey: props.resetKey }
      : { resetKey: props.resetKey }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    // T-456：调用方接管日志时（座位层级）不再自己刷 —— 成片崩溃会淹掉真正的错误。
    if (this.props.onError !== undefined) {
      this.props.onError(error)
      return
    }
    console.error('ErrorBoundary caught:', error, info)
  }

  private retry = (): void => {
    // attempt 必须一起自增：只清 hasError 的话子树是被「复用」而不是重挂载，
    // 崩在挂载期的页面会原地再崩一次，按钮看着像坏的。
    this.setState((prev) => ({ hasError: false, error: null, attempt: prev.attempt + 1 }))
  }

  render(): ReactNode {
    if (this.state.hasError) {
      if (this.props.fallback) return this.props.fallback(this.state.error, this.retry)
      return (
        <div style={{ padding: 32, fontFamily: 'monospace', fontSize: 14, color: '#f00', whiteSpace: 'pre-wrap' }}>
          <h2 style={{ marginBottom: 16 }}>Renderer Error</h2>
          <div>{this.state.error?.message}</div>
          <div style={{ marginTop: 16, color: '#666' }}>{this.state.error?.stack}</div>
        </div>
      )
    }
    return <Fragment key={this.state.attempt}>{this.props.children}</Fragment>
  }
}
