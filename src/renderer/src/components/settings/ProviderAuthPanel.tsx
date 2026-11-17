/**
 * 三方授权（S-218）。
 *
 * 独立于「服务商」页：那里的服务商靠 API Key 计费，这里的是用你自己的账号登录、
 * 消耗你已有的套餐额度 —— 登录走 server_poll 流程，不用填 Key，也不用做客户端注册。
 *
 * 目前只有 WorkBuddy 两个 build 走这条路；面板按 flowType 自动收录，新增同类服务商
 * 只需在预设里声明 oauthConfig，不用改这里。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { CalendarCheck, Loader2, LogIn, LogOut, ShieldAlert, ShieldCheck, UserCheck } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@renderer/components/ui/button'
import { Switch } from '@renderer/components/ui/switch'
import { useProviderStore } from '@renderer/stores/provider-store'
import { useSettingsStore } from '@renderer/stores/settings-store'
import { signInWithWorkBuddy } from '@renderer/lib/auth/workbuddy-signin'
import { pressCheckin } from '@renderer/lib/auth/workbuddy-checkin'
import { buildOAuthProviderPatch, disconnectProviderOAuth } from '@renderer/lib/auth/provider-auth'
import { setProviderAuth, getProviderById } from '@renderer/lib/auth/provider-auth-utils'
import type { AIProvider } from '../../../../shared/types/provider'

function isServerPollProvider(provider: AIProvider): boolean {
  return provider.authMode === 'oauth' && provider.oauthConfig?.flowType === 'server_poll'
}

function accountLabelOf(provider: AIProvider): string {
  return provider.oauth?.accountId || provider.oauth?.uid || ''
}

function ProviderAuthCard({
  provider,
  busy,
  checkinBusy,
  signInDisabled,
  onSignIn,
  onCancel,
  onDisconnect,
  onCheckin,
  onToggleAutoCheckin,
  onToggleEnabled
}: {
  provider: AIProvider
  busy: boolean
  checkinBusy: boolean
  signInDisabled: boolean
  onSignIn: (provider: AIProvider) => void
  onCancel: () => void
  onDisconnect: (provider: AIProvider) => void
  onCheckin: (provider: AIProvider) => void
  onToggleAutoCheckin: (provider: AIProvider, enabled: boolean) => void
  onToggleEnabled: (provider: AIProvider, enabled: boolean) => void
}): React.JSX.Element {
  const { t } = useTranslation('settings')
  const connected = Boolean(provider.oauth?.accessToken)
  const accountLabel = accountLabelOf(provider)
  const autoCheckin = provider.oauth?.autoCheckin !== false
  // S-229 §2.4：只有 server_poll 通道有签到接口，别给将来放宽收录的服务商渲染一个点了必报错的按钮
  const canCheckin = provider.oauthConfig?.flowType === 'server_poll'
  // S-229：预设名不动，靠 tagline（国内版 / 国际版）区分 —— 两个 build 同名时用户分不出该登哪个
  const subtitle = connected && accountLabel
    ? accountLabel
    : [provider.tagline, provider.homepage].filter(Boolean).join(' · ')

  return (
    <div className="rounded-lg border bg-background">
      <div className="flex items-center gap-4 px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-sm font-medium">{provider.name}</span>
            {/* §5.2：第三方接入与官方 API Key 服务商视觉分开 —— 用户看到「免费」时必须同时看到「有风险」 */}
            <span className="shrink-0 rounded-full bg-amber-500/12 px-2 py-0.5 text-[11px] font-medium text-amber-600 dark:text-amber-400">
              {t('providerAuth.thirdParty', { defaultValue: '第三方' })}
            </span>
            {connected ? (
              <span className="shrink-0 rounded-full bg-emerald-500/12 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                {t('providerAuth.connected', { defaultValue: '已连接' })}
              </span>
            ) : null}
          </div>
          <div className="mt-0.5 truncate text-xs text-muted-foreground">{subtitle}</div>
        </div>

        {busy ? (
          <div className="flex shrink-0 items-center gap-2">
            <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" />
              {t('providerAuth.waiting', { defaultValue: '等待浏览器登录…' })}
            </span>
            <Button size="sm" variant="ghost" className="h-8 px-2.5 text-xs" onClick={onCancel}>
              {t('providerAuth.cancel', { defaultValue: '取消' })}
            </Button>
          </div>
        ) : connected ? (
          <div className="flex shrink-0 items-center gap-1.5">
            {canCheckin ? (
              <Button
                size="sm"
                variant="outline"
                className="h-8 gap-1.5 px-2.5 text-xs"
                disabled={checkinBusy}
                onClick={() => onCheckin(provider)}
              >
                {checkinBusy ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <CalendarCheck className="size-3.5" />
                )}
                {t('providerAuth.checkin', { defaultValue: '签到' })}
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="outline"
              className="h-8 gap-1.5 px-2.5 text-xs"
              onClick={() => onSignIn(provider)}
            >
              <LogIn className="size-3.5" />
              {t('providerAuth.reauthorize', { defaultValue: '重新授权' })}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="h-8 gap-1.5 px-2.5 text-xs text-muted-foreground hover:text-destructive"
              onClick={() => onDisconnect(provider)}
            >
              <LogOut className="size-3.5" />
              {t('providerAuth.disconnect', { defaultValue: '断开' })}
            </Button>
          </div>
        ) : (
          <Button
            size="sm"
            className="h-8 shrink-0 gap-1.5 px-3 text-xs"
            disabled={signInDisabled}
            title={signInDisabled ? t('providerAuth.riskRequired', { defaultValue: '请先勾选确认上述风险' }) : undefined}
            onClick={() => onSignIn(provider)}
          >
            <LogIn className="size-3.5" />
            {t('providerAuth.signIn', { defaultValue: '登录' })}
          </Button>
        )}
      </div>

      {connected ? (
        <>
          {/* 启用开关放在登录之后：登录成功的下一步就是「能选到它的模型」。
              以前只有「服务商」页有开关，用户在这张卡上看不到入口。 */}
          <div className="flex items-center justify-between gap-4 border-t px-4 py-2.5">
            <div className="min-w-0">
              <div className="text-xs font-medium">
                {t('providerAuth.enable', { defaultValue: '启用' })}
              </div>
              <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                {t('providerAuth.enableHint', { defaultValue: '关掉后不会出现在模型选择器里。' })}
              </p>
            </div>
            <Switch
              size="sm"
              checked={provider.enabled}
              onCheckedChange={(next) => onToggleEnabled(provider, next)}
            />
          </div>
          <div className="flex items-center justify-between gap-4 border-t px-4 py-2.5">
            <div className="min-w-0">
              <div className="text-xs font-medium">
                {t('providerAuth.autoCheckin', { defaultValue: '自动签到' })}
              </div>
              <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                {t('providerAuth.autoCheckinHint', {
                  defaultValue: '应用运行时每天自动领一次；关掉后仍可手动签到。'
                })}
              </p>
            </div>
            <Switch
              size="sm"
              checked={autoCheckin}
              onCheckedChange={(next) => onToggleAutoCheckin(provider, next)}
            />
          </div>
        </>
      ) : null}
    </div>
  )
}

function ProviderAuthPanel(): React.JSX.Element {
  const { t } = useTranslation('settings')
  const providers = useProviderStore((s) => s.providers)
  const updateProvider = useProviderStore((s) => s.updateProvider)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [checkinBusyId, setCheckinBusyId] = useState<string | null>(null)
  // §5.1：接入前必须勾选确认，未勾选时登录按钮不可点。
  // 勾选状态跟 settings 一起落盘 —— 提示条一直留着，但用户勾过一次就不用再勾第二次。
  const riskAccepted = useSettingsStore((s) => s.providerAuthRiskAccepted)
  const updateSettings = useSettingsStore((s) => s.updateSettings)
  const abortRef = useRef<AbortController | null>(null)

  const targets = useMemo(() => providers.filter(isServerPollProvider), [providers])

  // 面板卸载时中断还在跑的轮询，免得后台挂满 5 分钟
  useEffect(() => () => abortRef.current?.abort(), [])

  const handleSignIn = async (provider: AIProvider): Promise<void> => {
    if (busyId) return
    const controller = new AbortController()
    abortRef.current = controller
    setBusyId(provider.id)
    try {
      const { token } = await signInWithWorkBuddy(provider, controller.signal)
      setProviderAuth(provider.id, {
        ...buildOAuthProviderPatch(provider, token),
        // S-229: 登录成功的下一步必然是用它。内置 OAuth 预设投影出来 `enabled: false`
        // （createProviderFromPreset 的 `preset.defaultEnabled ?? false`，WorkBuddy 两个
        // build 都没写 defaultEnabled），不在这里打开，模型选择器的
        // isProviderAvailableForModelSelection 第一道 `if (!provider.enabled)` 就把它筛掉，
        // 用户看到的是「登录成功但选不到模型」。
        enabled: true
      })
      toast.success(
        t('providerAuth.signInSuccess', {
          defaultValue: '已连接：{{account}}',
          account: token.accountId ?? provider.name
        })
      )
    } catch (error) {
      if (!controller.signal.aborted) {
        toast.error(error instanceof Error ? error.message : String(error))
      }
    } finally {
      setBusyId(null)
      abortRef.current = null
    }
  }

  const handleCancel = (): void => {
    abortRef.current?.abort()
  }

  const handleDisconnect = (provider: AIProvider): void => {
    disconnectProviderOAuth(provider.id)
    toast.success(t('providerAuth.disconnectDone', { defaultValue: '已断开' }))
  }

  const handleCheckin = async (provider: AIProvider): Promise<void> => {
    if (checkinBusyId) return
    setCheckinBusyId(provider.id)
    try {
      const result = await pressCheckin(provider)
      if (result.outcome === 'claimed') {
        toast.success(
          t('providerAuth.checkinClaimed', {
            defaultValue: '签到成功：+{{credit}} 额度，连续 {{streak}} 天',
            credit: result.credit ?? 0,
            streak: result.streak ?? 0
          })
        )
      } else if (result.outcome === 'done') {
        toast.info(
          t('providerAuth.checkinDone', {
            defaultValue: '今天已经签过了（今日 {{credit}} 额度，连续 {{streak}} 天）',
            credit: result.credit ?? 0,
            streak: result.streak ?? 0
          })
        )
      } else if (result.outcome === 'captcha') {
        toast.warning(
          t('providerAuth.checkinCaptcha', {
            defaultValue: '服务商要求人机验证，请到官网手动签到。'
          })
        )
      } else {
        toast.error(result.message || t('providerAuth.checkinFailed', { defaultValue: '签到失败' }))
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setCheckinBusyId(null)
    }
  }

  // 开关落在 provider.oauth 上，壳里的签到调度器每分钟重读 provider 文件，所以不需要额外通知。
  //
  // T-356：**不能整块回写 oauth** —— 闭包里的 `provider.oauth` 是渲染时的旧快照，
  // 若此刻后台刚续过期，这里会把新 token 覆盖成旧的，用户被动掉登录
  // （原仓 review_report 第 48 条点名过同一处）。取 store 最新值再合并。
  const handleToggleAutoCheckin = (provider: AIProvider, enabled: boolean): void => {
    const latest = getProviderById(provider.id) ?? provider
    setProviderAuth(provider.id, {
      oauth: { ...latest.oauth, accessToken: latest.oauth?.accessToken ?? '', autoCheckin: enabled }
    })
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto">
      <div className="mx-auto w-full max-w-3xl px-8 pb-16 pt-10">
        <header className="mb-6">
          <h2 className="flex items-center gap-2 text-lg font-semibold">
            <UserCheck className="size-4 text-muted-foreground" />
            {t('tabs.providerAuth.label', { defaultValue: '三方授权' })}
          </h2>
          <p className="mt-1.5 text-sm text-muted-foreground">
            {t('providerAuth.description', {
              defaultValue: '用你自己的账号登录，消耗你已有的套餐额度，不需要填写 API Key。'
            })}
          </p>
        </header>

        {/* §5.1 三层提示：写死在面板上、不得折叠隐藏；缺勾选不算尽责 */}
        <div className="mb-4 rounded-lg border border-amber-500/30 bg-amber-500/[0.06] px-4 py-3">
          <div className="flex items-start gap-2">
            <ShieldAlert className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <div className="min-w-0 flex-1">
              <p className="text-xs font-medium text-amber-700 dark:text-amber-300">
                {t('providerAuth.riskTitle', { defaultValue: '接入前请确认' })}
              </p>
              <ul className="mt-1.5 space-y-1 text-[11px] leading-relaxed text-muted-foreground">
                <li>
                  · {t('providerAuth.riskUnofficial', { defaultValue: '这是非官方接入，用的是你自己账号的额度。' })}
                </li>
                <li>
                  · {t('providerAuth.riskRestrict', { defaultValue: '腾讯有权判定异常并限制你的账号。' })}
                </li>
              </ul>
              {riskAccepted ? (
                <p className="mt-2.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                  <ShieldCheck className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                  {t('providerAuth.riskAccepted', { defaultValue: '已确认，不再重复询问。' })}
                </p>
              ) : (
                <Button
                  size="sm"
                  variant="outline"
                  className="mt-2.5 h-7 gap-1.5 border-amber-600/40 px-2.5 text-[11px] text-amber-700 hover:bg-amber-500/10 dark:text-amber-300"
                  onClick={() => updateSettings({ providerAuthRiskAccepted: true })}
                >
                  {t('providerAuth.riskAcknowledge', { defaultValue: '我已了解上述风险，仍要连接。' })}
                </Button>
              )}
            </div>
          </div>
        </div>

        {targets.length === 0 ? (
          <div className="rounded-lg border border-dashed px-4 py-8 text-center text-sm text-muted-foreground">
            {t('providerAuth.empty', { defaultValue: '暂无支持账号登录的服务商。' })}
          </div>
        ) : (
          <div className="space-y-2.5">
            {targets.map((provider) => (
              <ProviderAuthCard
                key={provider.id}
                provider={provider}
                busy={busyId === provider.id}
                checkinBusy={checkinBusyId === provider.id}
                signInDisabled={!riskAccepted}
                onSignIn={(target) => void handleSignIn(target)}
                onCancel={handleCancel}
                onDisconnect={handleDisconnect}
                onCheckin={(target) => void handleCheckin(target)}
                onToggleAutoCheckin={handleToggleAutoCheckin}
                onToggleEnabled={(target, enabled) => updateProvider(target.id, { enabled })}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

export { ProviderAuthPanel }
