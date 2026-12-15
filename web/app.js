(function packyLedgerApp() {
  "use strict"

  const $ = (id) => document.getElementById(id)
  const QUOTA_PER_USD = 500000
  const MODE_PREF_KEY = "packycode-usage-mode"
  const els = {
    loadingView: $("loadingView"),
    loadingText: $("loadingText"),
    reloadButton: $("reloadButton"),
    setupView: $("setupView"),
    dashboardView: $("dashboardView"),
    setupForm: $("setupForm"),
    setupTitle: $("setupTitle"),
    setupSubtitle: $("setupSubtitle"),
    setupNotice: $("setupNotice"),
    userId: $("userId"),
    systemToken: $("systemToken"),
    toggleToken: $("toggleToken"),
    setupSubmit: $("setupSubmit"),
    setupCancel: $("setupCancel"),
    setupError: $("setupError"),
    themeToggle: $("themeToggle"),
    modeSwitchButton: $("modeSwitchButton"),
    setupQuickTab: $("setupQuickTab"),
    setupConsoleTab: $("setupConsoleTab"),
    quickSetupCopy: $("quickSetupCopy"),
    consoleSetupCopy: $("consoleSetupCopy"),
    consoleSetupForm: $("setupForm"),
    quickSetupForm: $("quickSetupForm"),
    quickSetupTitle: $("quickSetupTitle"),
    quickSetupSubtitle: $("quickSetupSubtitle"),
    quickSetupNotice: $("quickSetupNotice"),
    quickApiKey: $("quickApiKey"),
    toggleQuickKey: $("toggleQuickKey"),
    quickSetupSubmit: $("quickSetupSubmit"),
    quickSetupCancel: $("quickSetupCancel"),
    quickSetupError: $("quickSetupError"),
    consoleDashboard: $("consoleDashboard"),
    quickDashboard: $("quickDashboard"),
    quickTokenName: $("quickTokenName"),
    quickMaskedKey: $("quickMaskedKey"),
    quickUnlimitedBadge: $("quickUnlimitedBadge"),
    quickRefreshButton: $("quickRefreshButton"),
    quickRefreshLabel: $("quickRefreshLabel"),
    quickSettingsButton: $("quickSettingsButton"),
    quickSettingsPanel: $("quickSettingsPanel"),
    editQuickButton: $("editQuickButton"),
    clearQuickButton: $("clearQuickButton"),
    quickConsoleBase: $("quickConsoleBase"),
    quickErrorBanner: $("quickErrorBanner"),
    quickErrorBannerText: $("quickErrorBannerText"),
    quickErrorRetryButton: $("quickErrorRetryButton"),
    quickWarningList: $("quickWarningList"),
    quickAvailableUsd: $("quickAvailableUsd"),
    quickAvailableQuota: $("quickAvailableQuota"),
    quickPeriodUsedUsd: $("quickPeriodUsedUsd"),
    quickGrantedUsd: $("quickGrantedUsd"),
    quickTotalUsedUsd: $("quickTotalUsedUsd"),
    quickQuotaBar: $("quickQuotaBar"),
    quickQuotaProgress: document.querySelector(".quota-progress"),
    quickRemainingRatio: $("quickRemainingRatio"),
    quickFetchedAt: $("quickFetchedAt"),
    quickExpiresAt: $("quickExpiresAt"),
    accountUser: $("accountUser"),
    accountBase: $("accountBase"),
    accountGroup: $("accountGroup"),
    refreshButton: $("refreshButton"),
    refreshLabel: $("refreshLabel"),
    settingsButton: $("settingsButton"),
    settingsPanel: $("settingsPanel"),
    editAccountButton: $("editAccountButton"),
    clearAccountButton: $("clearAccountButton"),
    retentionLabel: $("retentionLabel"),
    timezoneLabel: $("timezoneLabel"),
    errorBanner: $("errorBanner"),
    errorBannerText: $("errorBannerText"),
    errorRetryButton: $("errorRetryButton"),
    warningList: $("warningList"),
    balanceUsd: $("balanceUsd"),
    usedUsd: $("usedUsd"),
    accountRequests: $("accountRequests"),
    balanceUpdated: $("balanceUpdated"),
    rangeCoverage: $("rangeCoverage"),
    lastSync: $("lastSync"),
    partialBadge: $("partialBadge"),
    dashboardLoading: $("dashboardLoading"),
    dashboardLoadingText: $("dashboardLoadingText"),
    metricsGrid: $("metricsGrid"),
    dailyChart: $("dailyChart"),
    modelSort: $("modelSort"),
    modelRows: $("modelRows"),
    modelEmpty: $("modelEmpty"),
    tokenRows: $("tokenRows"),
    tokenEmpty: $("tokenEmpty"),
    recentRows: $("recentRows"),
    recentEmpty: $("recentEmpty"),
    toast: $("toast"),
  }

  const state = {
    token: "",
    baseUrl: null,
    configured: false,
    account: null,
    consoleBase: "",
    quick: null,
    quickConfigured: false,
    quickLoadingSeq: 0,
    setupMode: "quick",
    setupEditing: false,
    pageMode: "console",
    options: { timezone: "" },
    range: 1,
    overview: null,
    overviewSeq: 0,
    modelSort: "cost",
    toastTimer: null,
    theme: "light",
  }

  function h(tag, attrs, ...children) {
    const node = document.createElement(tag)
    if (attrs) {
      for (const [key, value] of Object.entries(attrs)) {
        if (value === undefined || value === null || value === false) continue
        if (key === "class") node.className = value
        else node.setAttribute(key, value === true ? "" : String(value))
      }
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue
      node.append(child instanceof Node ? child : document.createTextNode(String(child)))
    }
    return node
  }

  function svgEl(tag, attrs, text) {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag)
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value !== undefined && value !== null) node.setAttribute(key, String(value))
    }
    if (text !== undefined) node.textContent = text
    return node
  }

  function resolvePageBase() {
    const href = window.location.href.split("#")[0].split("?")[0]
    const directory = href.endsWith("/") ? href : href.replace(/[^/]*$/, "")
    return new URL(directory, window.location.href)
  }

  function apiUrl(path) {
    return new URL(path, state.baseUrl).href
  }

  async function request(path, { method = "GET", body, signal } = {}) {
    const headers = {
      "X-Packy-Token": state.token,
      "Accept": "application/json",
    }
    if (body !== undefined) headers["Content-Type"] = "application/json"
    let response
    try {
      response = await fetch(apiUrl(path), {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        cache: "no-store",
        credentials: "same-origin",
        signal,
      })
    } catch (error) {
      if (error && error.name === "AbortError") throw error
      const wrapped = new Error("无法连接本机账本服务。请确认插件已启用，或关闭后重新打开此页面。")
      wrapped.code = "network"
      throw wrapped
    }
    let data = null
    try {
      data = await response.json()
    } catch {
      data = null
    }
    if (!response.ok) {
      const message = data && typeof data.error === "string" && data.error
        ? data.error
        : `请求失败（HTTP ${response.status}）`
      const error = new Error(message)
      error.status = response.status
      error.code = data && typeof data.code === "string" ? data.code : "request_failed"
      error.data = data
      throw error
    }
    return data
  }

  function friendlyError(error) {
    if (!error) return "发生未知错误，请稍后重试。"
    if (error.code === "unauthorized") {
      return "本机会话已失效，请关闭并重新打开 PackyCode 用量页面。"
    }
    return error.message || "操作失败，请稍后重试。"
  }

  function formatUsd(value) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—"
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 2,
      maximumFractionDigits: 4,
    }).format(Number(value))
  }

  function formatInt(value) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—"
    return new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(Number(value))
  }

  function formatTokens(value) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—"
    const number = Number(value)
    if (Math.abs(number) >= 1e9) return `${(number / 1e9).toFixed(2)}B`
    if (Math.abs(number) >= 1e6) return `${(number / 1e6).toFixed(2)}M`
    if (Math.abs(number) >= 1e4) return `${(number / 1e3).toFixed(1)}K`
    return formatInt(number)
  }

  function getDateParts(timestamp, options) {
    if (timestamp === null || timestamp === undefined || !Number.isFinite(Number(timestamp))) return null
    const timezone = state.options && state.options.timezone ? state.options.timezone : undefined
    try {
      const formatter = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, hourCycle: "h23", ...options })
      const result = {}
      for (const part of formatter.formatToParts(new Date(Number(timestamp)))) {
        if (part.type !== "literal") result[part.type] = part.value
      }
      return result
    } catch {
      return null
    }
  }

  function formatDateTime(timestamp) {
    const parts = getDateParts(timestamp, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
    return parts ? `${parts.month}-${parts.day} ${parts.hour}:${parts.minute}` : "—"
  }

  function formatFullTime(timestamp) {
    const parts = getDateParts(timestamp, {
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    })
    return parts ? `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}` : "—"
  }

  function formatClock(timestamp) {
    const parts = getDateParts(timestamp, { hour: "2-digit", minute: "2-digit", second: "2-digit" })
    return parts ? `${parts.hour}:${parts.minute}:${parts.second}` : "—"
  }

  function showView(view) {
    els.loadingView.hidden = true
    els.loadingView.classList.remove("is-error")
    els.setupView.hidden = view !== "setup"
    els.dashboardView.hidden = view !== "dashboard"
    els.modeSwitchButton.hidden = view !== "dashboard"
    if (view === "dashboard") applyPageMode()
  }

  function applyPageMode() {
    const quick = state.pageMode === "quick"
    els.consoleDashboard.hidden = quick
    els.quickDashboard.hidden = !quick
    els.dashboardView.dataset.mode = state.pageMode
    els.modeSwitchButton.textContent = quick ? "切到控制台账本" : "切到 sk 快速模式"
    if (quick) renderQuick()
  }

  function saveModePreference(mode) {
    try {
      window.localStorage.setItem(MODE_PREF_KEY, mode)
    } catch {
      /* localStorage may be unavailable in restricted webviews */
    }
  }

  function readModePreference() {
    try {
      const value = window.localStorage.getItem(MODE_PREF_KEY)
      return value === "quick" || value === "console" ? value : ""
    } catch {
      return ""
    }
  }

  function showQuickError(message) {
    els.quickErrorBannerText.textContent = message
    els.quickErrorBanner.hidden = false
  }

  function hideQuickError() {
    els.quickErrorBanner.hidden = true
    els.quickErrorBannerText.textContent = ""
  }

  function showQuickSetupError(message) {
    els.quickSetupError.textContent = message
    els.quickSetupError.hidden = false
  }

  function hideQuickSetupError() {
    els.quickSetupError.hidden = true
    els.quickSetupError.textContent = ""
  }

  function setQuickSetupBusy(busy) {
    els.quickSetupSubmit.disabled = busy
    els.quickSetupSubmit.textContent = busy ? "正在向 PackyCode 验证…" : "验证并保存"
    els.quickApiKey.disabled = busy
    els.toggleQuickKey.disabled = busy
    els.quickSetupCancel.disabled = busy
  }

  function syncSetupMode() {
    const quick = state.setupMode === "quick"
    els.setupQuickTab.setAttribute("aria-pressed", String(quick))
    els.setupConsoleTab.setAttribute("aria-pressed", String(!quick))
    els.quickSetupCopy.hidden = !quick
    els.consoleSetupCopy.hidden = quick
    els.consoleSetupForm.hidden = quick
    els.quickSetupForm.hidden = !quick
    els.setupCancel.hidden = !(state.setupEditing && (state.configured || state.quickConfigured))
    els.quickSetupCancel.hidden = !(state.setupEditing && state.quickConfigured)
  }

  function numberOrNull(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : null
  }

  function formatQuota(value) {
    return value === null ? "—" : formatInt(value)
  }

  function renderQuick() {
    const quick = state.quick || {}
    const usage = quick.usage || null
    els.quickMaskedKey.textContent = quick.maskedKey || "—"
    els.quickConsoleBase.textContent = quick.consoleBase || state.consoleBase || "—"
    els.quickTokenName.textContent = usage && usage.name ? usage.name : "PackyCode API Key"
    const unlimited = Boolean(usage && usage.unlimited)
    els.quickUnlimitedBadge.hidden = !unlimited

    const available = usage ? numberOrNull(usage.totalAvailable) : null
    const granted = usage ? numberOrNull(usage.totalGranted) : null
    const totalUsed = usage ? numberOrNull(usage.totalUsed) : null
    const periodUsed = granted !== null && available !== null ? Math.max(granted - available, 0) : null

    els.quickAvailableUsd.textContent = unlimited
      ? "无限制"
      : available === null ? "—" : formatUsd(available / QUOTA_PER_USD)
    els.quickAvailableQuota.textContent = !usage
      ? "尚未查询额度"
      : unlimited
        ? "该 API Key 未设置总额度上限"
        : available === null
          ? "PackyCode 未返回可用额度"
          : `${formatQuota(available)} quota · 按 500000 quota = $1 换算`
    els.quickPeriodUsedUsd.textContent = unlimited
      ? "—"
      : periodUsed === null ? "—" : formatUsd(periodUsed / QUOTA_PER_USD)
    els.quickGrantedUsd.textContent = unlimited
      ? "无限制"
      : granted === null ? "—" : formatUsd(granted / QUOTA_PER_USD)
    els.quickTotalUsedUsd.textContent = totalUsed === null ? "—" : formatUsd(totalUsed / QUOTA_PER_USD)

    let ratio = null
    if (!unlimited && granted !== null && granted > 0 && available !== null) {
      ratio = Math.max(0, Math.min(100, (available / granted) * 100))
    }
    els.quickQuotaProgress.classList.toggle("is-unlimited", unlimited)
    els.quickQuotaBar.style.width = unlimited ? "100%" : ratio === null ? "0%" : `${ratio}%`
    els.quickRemainingRatio.textContent = unlimited
      ? "无限制"
      : ratio === null ? "—" : `${ratio.toFixed(1)}%`
    els.quickFetchedAt.textContent = quick.fetchedAt
      ? `${formatFullTime(quick.fetchedAt)}${quick.stale ? " · 已过期缓存" : ""}`
      : "—"
    els.quickExpiresAt.textContent = usage && usage.expiresAt
      ? formatFullTime(usage.expiresAt)
      : usage ? "永不过期或未返回" : "—"

    els.quickWarningList.replaceChildren()
    const warnings = Array.isArray(quick.warnings) ? quick.warnings : []
    els.quickWarningList.hidden = warnings.length === 0
    for (const warning of warnings) {
      els.quickWarningList.append(h("p", { class: "warning-item" }, warning.message || String(warning)))
    }
  }

  function setQuickLoading(loading) {
    els.quickRefreshButton.disabled = loading
    els.quickRefreshLabel.textContent = loading ? "刷新中…" : "刷新额度"
    els.quickDashboard.setAttribute("aria-busy", String(loading))
  }

  function showLoading(text) {
    els.setupView.hidden = true
    els.dashboardView.hidden = true
    els.loadingView.hidden = false
    els.loadingView.classList.remove("is-error")
    els.loadingText.textContent = text || "正在打开账本…"
    els.reloadButton.hidden = true
  }

  function showFatal(message) {
    els.setupView.hidden = true
    els.dashboardView.hidden = true
    els.loadingView.hidden = false
    els.loadingView.classList.add("is-error")
    els.loadingText.textContent = message
    els.reloadButton.hidden = false
  }

  function showToast(message) {
    if (!els.toast) return
    els.toast.textContent = message
    els.toast.hidden = false
    window.clearTimeout(state.toastTimer)
    state.toastTimer = window.setTimeout(() => {
      els.toast.hidden = true
    }, 3600)
  }

  function showDashboardError(message) {
    els.errorBannerText.textContent = message
    els.errorBanner.hidden = false
  }

  function hideDashboardError() {
    els.errorBanner.hidden = true
    els.errorBannerText.textContent = ""
  }

  function showSetupError(message) {
    els.setupError.textContent = message
    els.setupError.hidden = false
  }

  function hideSetupError() {
    els.setupError.hidden = true
    els.setupError.textContent = ""
  }

  function setSetupBusy(busy) {
    els.setupSubmit.disabled = busy
    els.setupSubmit.textContent = busy ? "正在向 PackyCode 验证…" : "验证并保存"
    els.userId.disabled = busy
    els.systemToken.disabled = busy
    els.toggleToken.disabled = busy
    els.setupCancel.disabled = busy
  }

  function openSetup({ editing = false, userId = "", mode = "quick" } = {}) {
    state.setupEditing = editing
    state.setupMode = mode === "console" ? "console" : "quick"
    hideSetupError()
    hideQuickSetupError()
    setSetupBusy(false)
    setQuickSetupBusy(false)
    els.setupForm.reset()
    els.quickSetupForm.reset()
    els.systemToken.type = "password"
    els.toggleToken.textContent = "显示"
    els.toggleToken.setAttribute("aria-label", "显示或隐藏系统访问令牌")
    els.quickApiKey.type = "password"
    els.toggleQuickKey.textContent = "显示"
    els.toggleQuickKey.setAttribute("aria-label", "显示或隐藏 PackyCode API Key")
    els.setupTitle.textContent = editing ? "更新控制台凭据" : "首次配置"
    els.setupSubtitle.textContent = editing
      ? "验证成功后才替换当前凭据"
      : "凭据只用于只读查询控制台账本"
    els.setupNotice.hidden = !editing
    els.setupNotice.textContent = editing
      ? "验证成功前，现有凭据与缓存保持可用。"
      : ""
    els.quickSetupTitle.textContent = editing ? "更新 PackyCode API Key" : "快速查看 API Key 额度"
    els.quickSetupSubtitle.textContent = editing
      ? "验证成功后才替换当前 API Key"
      : "粘贴 Magpie 中使用的 PackyCode API Key，只读查询该 Key 的额度"
    els.quickSetupNotice.hidden = !editing
    els.quickSetupNotice.textContent = editing
      ? "验证成功前，现有 API Key 与额度缓存保持可用。"
      : ""
    if (editing && userId) els.userId.value = String(userId)
    syncSetupMode()
    showView("setup")
    window.setTimeout(() => {
      if (state.setupMode === "quick") {
        els.quickApiKey.focus()
      } else {
        ;(editing ? els.systemToken : els.userId).focus()
      }
    }, 30)
  }

  function syncRangeTabs() {
    document.querySelectorAll(".range-tab").forEach((button) => {
      button.setAttribute("aria-pressed", String(Number(button.dataset.range) === state.range))
    })
  }

  function setDashboardLoading(loading, text) {
    els.dashboardLoading.hidden = !loading
    if (text) els.dashboardLoadingText.textContent = text
    els.dashboardView.setAttribute("aria-busy", String(loading))
  }

  async function loadBootstrap() {
    hideDashboardError()
    hideQuickError()
    showLoading("正在打开账本…")
    try {
      const info = await request("api/bootstrap")
      state.configured = Boolean(info.configured)
      state.account = info.account || null
      state.consoleBase = info.consoleBase || "https://www.packyapi.ai"
      state.quick = info.quick || null
      state.quickConfigured = Boolean(info.quick && info.quick.configured)
      state.options = info.options || { timezone: "" }
      els.retentionLabel.textContent = String(state.options.retentionDays ?? 90)
      els.timezoneLabel.textContent = state.options.timezone || "—"
      const preferred = readModePreference()
      if (preferred === "quick" && state.quickConfigured) {
        state.pageMode = "quick"
      } else if (preferred === "console" && state.configured) {
        state.pageMode = "console"
      } else if (!state.configured && state.quickConfigured) {
        state.pageMode = "quick"
      } else if (!state.quickConfigured && state.configured) {
        state.pageMode = "console"
      } else {
        state.pageMode = "quick"
      }
      if (!state.configured && !state.quickConfigured) {
        state.overview = null
        openSetup({ editing: false, mode: "quick" })
        return
      }
      showView("dashboard")
      syncRangeTabs()
      if (state.pageMode === "quick") {
        await loadQuick()
      } else {
        await loadOverview(state.range, { force: false })
      }
    } catch (error) {
      showFatal(friendlyError(error))
    }
  }

  async function loadQuick({ force = false } = {}) {
    if (!state.quickConfigured) return
    const seq = ++state.quickLoadingSeq
    setQuickLoading(true)
    hideQuickError()
    try {
      const data = force
        ? await request("api/quick/sync", { method: "POST", body: {} })
        : await request("api/quick")
      if (seq !== state.quickLoadingSeq) return
      state.quick = data
      state.quickConfigured = Boolean(data && data.configured)
      renderQuick()
      if (force) {
        const warnings = Array.isArray(data && data.warnings) ? data.warnings : []
        const syncWarning = warnings.find((item) => item && item.scope === "sync")
        if (syncWarning) showToast(syncWarning.message)
      }
    } catch (error) {
      if (seq !== state.quickLoadingSeq) return
      const message = friendlyError(error)
      showQuickError(message)
      if (force) showToast("这次额度刷新没有完成，仍保留上一次读取的结果。")
    } finally {
      if (seq === state.quickLoadingSeq) setQuickLoading(false)
    }
  }

  async function loadOverview(rangeDays, { force = false } = {}) {
    state.range = Number(rangeDays)
    syncRangeTabs()
    const seq = ++state.overviewSeq
    setDashboardLoading(true, force ? "正在向 PackyCode 刷新账本…" : "正在整理账本…")
    els.refreshButton.disabled = true
    els.refreshLabel.textContent = force ? "刷新中…" : "刷新账本"
    try {
      const data = force
        ? await request("api/sync", { method: "POST", body: { rangeDays: state.range, force: true } })
        : await request(`api/overview?range=${state.range}`)
      if (seq !== state.overviewSeq) return
      state.overview = data
      hideDashboardError()
      renderOverview(data)
    } catch (error) {
      if (seq !== state.overviewSeq) return
      if (!state.overview) renderOverview(makeEmptyOverview())
      showDashboardError(friendlyError(error))
      if (force) showToast("刷新失败，保留了上一次读取的账本。")
    } finally {
      if (seq === state.overviewSeq) {
        setDashboardLoading(false)
        els.refreshButton.disabled = false
        els.refreshLabel.textContent = "刷新账本"
      }
    }
  }

  function makeEmptyOverview() {
    return {
      account: state.account
        ? { userId: state.account.userId, consoleBase: state.account.consoleBase, group: null }
        : null,
      accountStale: false,
      range: null,
      totals: {
        calls: 0, quotaUsd: 0, promptTokens: 0, completionTokens: 0,
        cacheTokens: null, avgCostUsd: null,
      },
      byModel: [],
      byToken: [],
      daily: [],
      recent: [],
      partial: false,
      warnings: [],
      updatedAt: null,
    }
  }

  function renderOverview(data) {
    const overview = data || makeEmptyOverview()
    renderAccount(overview)
    renderWarnings(overview)
    renderRangeMeta(overview)
    renderMetrics(overview.totals || {})
    renderChart(Array.isArray(overview.daily) ? overview.daily : [])
    renderModelTable(overview.byModel || [], overview.totals || {})
    renderTokenTable(overview.byToken || [], overview.totals || {})
    renderRecent(overview.recent || [])
  }

  function renderAccount(data) {
    const account = data.account || state.account || {}
    els.accountUser.textContent = account.userId ? `用户 ${account.userId}` : "—"
    els.accountBase.textContent = account.consoleBase || state.consoleBase || "—"
    if (account.group) {
      els.accountGroup.hidden = false
      els.accountGroup.textContent = `分组 ${account.group}`
    } else {
      els.accountGroup.hidden = true
      els.accountGroup.textContent = ""
    }
    els.balanceUsd.textContent = formatUsd(account.balanceUsd)
    els.usedUsd.textContent = formatUsd(account.usedUsd)
    els.accountRequests.textContent = account.requestCount === null || account.requestCount === undefined
      ? "—"
      : formatInt(account.requestCount)
    els.balanceUpdated.textContent = formatDateTime(account.fetchedAt)
    if (account.fetchedAt) els.balanceUpdated.title = formatFullTime(account.fetchedAt)
  }

  function renderWarnings(data) {
    const items = []
    for (const warning of Array.isArray(data.warnings) ? data.warnings : []) {
      if (!warning || !warning.message) continue
      const scope = warning.scope === "account" ? "账户" : warning.scope === "sync" ? "同步" : "日志"
      const prefix = warning.date ? `${warning.date} · ${scope}` : scope
      items.push(`${prefix}：${warning.message}`)
    }
    const partialDays = (Array.isArray(data.daily) ? data.daily : []).filter((day) => day && (day.missing || day.partial))
    if (partialDays.length) {
      items.push(`有 ${partialDays.length} 个日期数据缺失或不完整，聚合结果可能偏少。`)
    }
    els.warningList.replaceChildren()
    els.warningList.hidden = items.length === 0
    for (const text of items) {
      els.warningList.append(
        h("div", { class: "warning-item" },
          h("span", { class: "warning-mark", "aria-hidden": "true" }, "!"),
          h("span", null, text),
        ),
      )
    }
  }

  function renderRangeMeta(data) {
    const range = data.range
    if (range && range.startDate && range.endDate) {
      const span = range.startDate === range.endDate
        ? range.startDate
        : `${range.startDate} → ${range.endDate}`
      els.rangeCoverage.textContent = `${span} · ${range.rangeDays} 天`
    } else {
      els.rangeCoverage.textContent = "—"
    }
    const updatedAt = data.syncedAt ?? data.updatedAt ?? (data.account && data.account.fetchedAt)
    els.lastSync.textContent = updatedAt ? `账本更新于 ${formatClock(updatedAt)}` : "尚未同步"
    els.lastSync.title = updatedAt ? formatFullTime(updatedAt) : ""
    els.partialBadge.hidden = !data.partial
    els.partialBadge.title = data.partial
      ? "有日期数据缺失、查询告警或日志达到上限，结果可能不完整。"
      : ""
  }

  function renderMetrics(totals) {
    const entries = [
      { label: "实际消耗", value: formatUsd(totals.quotaUsd), note: "范围内控制台扣费", accent: true },
      { label: "请求数", value: formatInt(totals.calls), note: "消费日志条数" },
      { label: "输入 tokens", value: formatTokens(totals.promptTokens), note: "prompt tokens" },
      { label: "输出 tokens", value: formatTokens(totals.completionTokens), note: "completion tokens" },
      {
        label: "缓存 tokens",
        value: totals.cacheTokens === null || totals.cacheTokens === undefined
          ? "—"
          : formatTokens(totals.cacheTokens),
        note: "读取 + 写入",
      },
      {
        label: "平均每次",
        value: totals.avgCostUsd === null || totals.avgCostUsd === undefined
          ? "—"
          : formatUsd(totals.avgCostUsd),
        note: "每次调用扣费",
      },
    ]
    els.metricsGrid.replaceChildren(
      ...entries.map((entry) => h("article", { class: entry.accent ? "metric metric-accent" : "metric" },
        h("span", { class: "metric-label" }, entry.label),
        h("strong", { class: "metric-value" }, entry.value),
        h("span", { class: "metric-note" }, entry.note),
      )),
    )
  }

  function niceCeiling(value) {
    if (!Number.isFinite(value) || value <= 0) return 1
    const exponent = 10 ** Math.floor(Math.log10(value))
    const fraction = value / exponent
    const niceFraction = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 2.5 ? 2.5 : fraction <= 5 ? 5 : 10
    return niceFraction * exponent
  }

  function formatAxisUsd(value) {
    if (value === 0) return "$0"
    if (value >= 100) return `$${Math.round(value)}`
    if (value >= 1) return `$${value.toFixed(1)}`
    if (value >= 0.01) return `$${value.toFixed(3)}`
    return `$${value.toFixed(4)}`
  }

  function renderChart(daily) {
    els.dailyChart.replaceChildren()
    const width = 840
    const height = 260
    const pad = { top: 18, right: 18, bottom: 34, left: 62 }
    const plotWidth = width - pad.left - pad.right
    const plotHeight = height - pad.top - pad.bottom
    const svg = svgEl("svg", {
      viewBox: `0 0 ${width} ${height}`,
      role: "img",
      "aria-label": "每日实际消耗柱状图",
      preserveAspectRatio: "xMidYMid meet",
    })
    els.dailyChart.append(svg)
    if (!daily.length) {
      svg.append(svgEl("text", { x: width / 2, y: height / 2, "text-anchor": "middle", class: "chart-empty" }, "还没有可绘制的每日消耗。"))
      return
    }
    const maxValue = Math.max(0, ...daily.map((day) => Number(day.quotaUsd) || 0))
    if (maxValue <= 0) {
      const hasMissing = daily.some((day) => day && day.missing)
      const label = hasMissing ? "部分日期数据尚未取得，请联系同步后重试。" : "这个范围内没有扣费记录。"
      svg.append(svgEl("text", { x: width / 2, y: height / 2, "text-anchor": "middle", class: "chart-empty" }, label))
      return
    }
    const niceMax = niceCeiling(maxValue)
    for (let index = 0; index <= 4; index += 1) {
      const y = pad.top + plotHeight - (plotHeight * index) / 4
      svg.append(svgEl("line", {
        x1: pad.left, x2: width - pad.right, y1: y, y2: y, class: "chart-grid",
      }))
      svg.append(svgEl("text", {
        x: pad.left - 9, y: y + 3.5, "text-anchor": "end", class: "chart-label",
      }, formatAxisUsd((niceMax * index) / 4)))
    }
    const count = daily.length
    const slot = plotWidth / count
    const gap = count > 14 ? 3 : 7
    const barWidth = Math.max(2, Math.min(46, slot - gap))
    daily.forEach((day, index) => {
      const value = Math.max(0, Number(day.quotaUsd) || 0)
      const slotX = pad.left + slot * index
      const barX = slotX + (slot - barWidth) / 2
      const group = svgEl("g")
      if (day.missing) {
        group.append(svgEl("title", null, `${day.date} · 未取得数据`))
        group.append(svgEl("rect", {
          x: barX, y: pad.top + plotHeight - 3, width: barWidth, height: 3, rx: 1, class: "chart-bar chart-bar-missing",
        }))
      } else if (value > 0) {
        const barHeight = Math.max(2, (value / niceMax) * plotHeight)
        group.append(svgEl("title", null, `${day.date} · ${formatUsd(value)} · ${formatInt(day.calls)} 次`))
        group.append(svgEl("rect", {
          x: barX, y: pad.top + plotHeight - barHeight, width: barWidth, height: barHeight, rx: 1.5, class: "chart-bar",
        }))
      }
      if (group.childNodes.length) svg.append(group)
    })
    const labelIndexes = new Set()
    if (count <= 8) {
      for (let index = 0; index < count; index += 1) labelIndexes.add(index)
    } else {
      labelIndexes.add(0)
      const step = Math.ceil(count / 6)
      for (let index = step; index < count - 1; index += step) labelIndexes.add(index)
      labelIndexes.add(count - 1)
    }
    for (const index of labelIndexes) {
      const day = daily[index]
      const label = typeof day.date === "string" && day.date.length >= 10 ? day.date.slice(5) : String(day.date || "")
      svg.append(svgEl("text", {
        x: pad.left + slot * index + slot / 2,
        y: height - 10,
        "text-anchor": "middle",
        class: "chart-label",
      }, label))
    }
  }

  function totalTokens(item) {
    return (Number(item.promptTokens) || 0) + (Number(item.completionTokens) || 0)
  }

  function sharePercent(share) {
    const numeric = Math.max(0, Math.min(100, (Number(share) || 0) * 100))
    if (numeric <= 0) return { value: 0, text: "0%" }
    return { value: numeric, text: `${numeric >= 10 ? numeric.toFixed(0) : numeric.toFixed(1)}%` }
  }

  function shareCell(share, title) {
    const percent = sharePercent(share)
    return h("td", { class: "share-col" },
      h("div", { class: "share-cell", title: title || "" },
        h("progress", { class: "share-bar", max: "100", value: percent.value.toFixed(2), "aria-label": `占比 ${percent.text}` }),
        h("span", { class: "share-num" }, percent.text),
      ),
    )
  }

  function renderModelTable(byModel, totals) {
    const list = [...byModel]
    if (state.modelSort === "calls") {
      list.sort((left, right) => (right.calls || 0) - (left.calls || 0) || (right.quotaUsd || 0) - (left.quotaUsd || 0))
    } else if (state.modelSort === "tokens") {
      list.sort((left, right) => totalTokens(right) - totalTokens(left) || (right.quotaUsd || 0) - (left.quotaUsd || 0))
    } else {
      list.sort((left, right) => (right.quotaUsd || 0) - (left.quotaUsd || 0) || (right.calls || 0) - (left.calls || 0))
    }
    const table = els.modelRows.closest("table")
    table.hidden = list.length === 0
    els.modelEmpty.hidden = list.length > 0
    els.modelRows.replaceChildren(...list.map((item, index) => {
      const combinedTokens = totalTokens(item)
      const share = item.share !== undefined
        ? item.share
        : (totals.quotaUsd > 0 ? (Number(item.quotaUsd) || 0) / totals.quotaUsd : 0)
      return h("tr", null,
        h("td", null,
          h("div", { class: "model-cell" },
            h("span", { class: "rank", "aria-hidden": "true" }, String(index + 1).padStart(2, "0")),
            h("div", { class: "model-text" },
              h("span", { class: "model-name" }, item.model || "未知模型"),
              combinedTokens > 0
                ? h("span", { class: "cell-sub" }, `入 ${formatInt(item.promptTokens)} · 出 ${formatInt(item.completionTokens)}`)
                : null,
            ),
          ),
        ),
        h("td", { class: "num" }, formatInt(item.calls)),
        h("td", { class: "num", title: `${formatInt(combinedTokens)} tokens` }, formatTokens(combinedTokens)),
        h("td", { class: "num cost-cell" }, formatUsd(item.quotaUsd)),
        shareCell(share, `${item.model || "模型"} 占范围费用 ${sharePercent(share).text}`),
      )
    }))
  }

  function renderTokenTable(byToken, totals) {
    const list = [...byToken].sort((left, right) => (
      (right.quotaUsd || 0) - (left.quotaUsd || 0) || (right.calls || 0) - (left.calls || 0)
    ))
    const table = els.tokenRows.closest("table")
    table.hidden = list.length === 0
    els.tokenEmpty.hidden = list.length > 0
    els.tokenRows.replaceChildren(...list.map((item) => {
      const share = item.share !== undefined
        ? item.share
        : (totals.quotaUsd > 0 ? (Number(item.quotaUsd) || 0) / totals.quotaUsd : 0)
      return h("tr", null,
        h("td", null, h("span", { class: "token-name" }, item.tokenName || "未命名令牌")),
        h("td", { class: "num" }, formatInt(item.calls)),
        h("td", { class: "num cost-cell" }, formatUsd(item.quotaUsd)),
        shareCell(share, `${item.tokenName || "未命名令牌"} 占范围费用 ${sharePercent(share).text}`),
      )
    }))
  }

  function renderRecent(recent) {
    const list = Array.isArray(recent) ? recent : []
    const table = els.recentRows.closest("table")
    table.hidden = list.length === 0
    els.recentEmpty.hidden = list.length > 0
    els.recentRows.replaceChildren(...list.map((item) => {
      const timeText = item.time ? formatDateTime(Date.parse(item.time)) : "—"
      return h("tr", null,
        h("td", { class: "time-cell", title: item.time ? formatFullTime(Date.parse(item.time)) : "" }, timeText),
        h("td", null, h("span", { class: "model-name" }, item.model || "未知模型")),
        h("td", null, h("span", { class: "token-name" }, item.tokenName || "—")),
        h("td", { class: "num" }, `${formatInt(item.promptTokens)} / ${formatInt(item.completionTokens)}`),
        h("td", { class: "num" }, item.cacheTokens === null || item.cacheTokens === undefined
          ? "—"
          : formatInt(item.cacheTokens)),
        h("td", { class: "num cost-cell" }, formatUsd(item.quotaUsd)),
      )
    }))
  }

  function applyTheme(theme, persist) {
    state.theme = theme === "dark" ? "dark" : "light"
    document.documentElement.dataset.theme = state.theme
    els.themeToggle.textContent = state.theme === "dark" ? "☀" : "◐"
    els.themeToggle.setAttribute("aria-label", state.theme === "dark" ? "切换到浅色主题" : "切换到深色主题")
    els.themeToggle.title = state.theme === "dark" ? "切换到浅色主题" : "切换到深色主题"
    if (persist) {
      try {
        window.localStorage.setItem("packycode-theme", state.theme)
      } catch {
        // Private browsing or disabled storage: theme still applies for this page.
      }
    }
  }

  function initTheme() {
    let saved = null
    try {
      saved = window.localStorage.getItem("packycode-theme")
    } catch {
      saved = null
    }
    const prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
    applyTheme(saved === "dark" || saved === "light" ? saved : (prefersDark ? "dark" : "light"), false)
  }

  function bindEvents() {
    els.themeToggle.addEventListener("click", () => {
      applyTheme(state.theme === "dark" ? "light" : "dark", true)
    })

    els.reloadButton.addEventListener("click", () => {
      loadBootstrap()
    })

    els.setupForm.addEventListener("submit", async (event) => {
      event.preventDefault()
      hideSetupError()
      const userId = els.userId.value.trim()
      const systemToken = els.systemToken.value.trim()
      if (!/^\d{1,20}$/.test(userId)) {
        showSetupError("请输入数字用户 ID。")
        els.userId.focus()
        return
      }
      if (!systemToken || /\s/.test(systemToken)) {
        showSetupError("请粘贴完整的系统访问令牌（不能包含空白字符）。")
        els.systemToken.focus()
        return
      }
      setSetupBusy(true)
      try {
        await request("api/account", { method: "PUT", body: { userId, systemToken } })
        els.systemToken.value = ""
        showToast(state.setupEditing ? "控制台凭据已更新。" : "验证成功，账本已连接。")
        await loadBootstrap()
      } catch (error) {
        showSetupError(friendlyError(error))
      } finally {
        setSetupBusy(false)
      }
    })

    els.toggleToken.addEventListener("click", () => {
      const show = els.systemToken.type === "password"
      els.systemToken.type = show ? "text" : "password"
      els.toggleToken.textContent = show ? "隐藏" : "显示"
      els.toggleToken.setAttribute("aria-label", show ? "隐藏系统访问令牌" : "显示系统访问令牌")
    })

    els.setupCancel.addEventListener("click", () => {
      if (!state.configured && !state.quickConfigured) return
      hideSetupError()
      showView("dashboard")
      if (state.pageMode === "console" && state.configured && !state.overview) {
        loadOverview(state.range, { force: false })
      }
    })

    els.refreshButton.addEventListener("click", () => {
      loadOverview(state.range, { force: true })
    })

    els.settingsButton.addEventListener("click", () => {
      const opening = els.settingsPanel.hidden
      els.settingsPanel.hidden = !opening
      els.settingsButton.setAttribute("aria-expanded", String(opening))
      els.settingsButton.textContent = opening ? "收起设置" : "凭据与设置"
    })

    els.editAccountButton.addEventListener("click", () => {
      els.settingsPanel.hidden = true
      els.settingsButton.setAttribute("aria-expanded", "false")
      els.settingsButton.textContent = "凭据与设置"
      const account = (state.overview && state.overview.account) || state.account || {}
      openSetup({ editing: true, userId: account.userId || "", mode: "console" })
    })

    els.clearAccountButton.addEventListener("click", async () => {
      const confirmed = window.confirm(
        "清除本机保存的 PackyCode 控制台凭据与缓存？\n\n这不会删除 Magpie 中的 PackyCode API Key，也不会删除 PackyCode 控制台上的令牌。",
      )
      if (!confirmed) return
      els.clearAccountButton.disabled = true
      try {
        await request("api/account", { method: "DELETE" })
        state.configured = false
        state.account = null
        state.overview = null
        els.settingsPanel.hidden = true
        els.settingsButton.setAttribute("aria-expanded", "false")
        els.settingsButton.textContent = "凭据与设置"
        showToast("已清除本机控制台凭据与缓存。")
        await loadBootstrap()
      } catch (error) {
        showDashboardError(friendlyError(error))
      } finally {
        els.clearAccountButton.disabled = false
      }
    })

    els.errorRetryButton.addEventListener("click", () => {
      loadOverview(state.range, { force: true })
    })

    document.querySelectorAll(".range-tab").forEach((button) => {
      button.addEventListener("click", () => {
        const next = Number(button.dataset.range)
        if (next === state.range && state.overview) return
        loadOverview(next, { force: false })
      })
    })

    els.modelSort.addEventListener("change", () => {
      state.modelSort = els.modelSort.value
      if (state.overview) {
        renderModelTable(state.overview.byModel || [], state.overview.totals || {})
      }
    })

    els.modeSwitchButton.addEventListener("click", async () => {
      if (state.pageMode === "quick") {
        if (!state.configured) {
          openSetup({ editing: state.quickConfigured, mode: "console" })
          return
        }
        state.pageMode = "console"
        saveModePreference("console")
        applyPageMode()
        syncRangeTabs()
        if (!state.overview) await loadOverview(state.range, { force: false })
        return
      }
      if (!state.quickConfigured) {
        openSetup({ editing: state.configured, mode: "quick" })
        return
      }
      state.pageMode = "quick"
      saveModePreference("quick")
      applyPageMode()
      await loadQuick()
    })

    els.setupQuickTab.addEventListener("click", () => {
      state.setupMode = "quick"
      hideQuickSetupError()
      hideSetupError()
      syncSetupMode()
      els.quickApiKey.focus()
    })

    els.setupConsoleTab.addEventListener("click", () => {
      state.setupMode = "console"
      hideQuickSetupError()
      hideSetupError()
      syncSetupMode()
      ;(state.setupEditing ? els.systemToken : els.userId).focus()
    })

    els.toggleQuickKey.addEventListener("click", () => {
      const show = els.quickApiKey.type === "password"
      els.quickApiKey.type = show ? "text" : "password"
      els.toggleQuickKey.textContent = show ? "隐藏" : "显示"
      els.toggleQuickKey.setAttribute("aria-label", show ? "隐藏 PackyCode API Key" : "显示 PackyCode API Key")
    })

    els.quickSetupForm.addEventListener("submit", async (event) => {
      event.preventDefault()
      hideQuickSetupError()
      const apiKey = els.quickApiKey.value.trim()
      if (!/^sk-\S+$/.test(apiKey)) {
        showQuickSetupError("请输入以 sk- 开头的 PackyCode API Key，且不要包含空白字符。")
        els.quickApiKey.focus()
        return
      }
      setQuickSetupBusy(true)
      try {
        await request("api/quick", { method: "PUT", body: { apiKey } })
        els.quickApiKey.value = ""
        state.pageMode = "quick"
        saveModePreference("quick")
        showToast("API Key 已验证并保存。")
        await loadBootstrap()
      } catch (error) {
        showQuickSetupError(friendlyError(error))
      } finally {
        setQuickSetupBusy(false)
      }
    })

    els.quickSetupCancel.addEventListener("click", () => {
      if (!state.quickConfigured) return
      hideQuickSetupError()
      showView("dashboard")
      if (state.pageMode === "quick") renderQuick()
    })

    els.quickRefreshButton.addEventListener("click", () => {
      loadQuick({ force: true })
    })

    els.quickErrorRetryButton.addEventListener("click", () => {
      loadQuick({ force: true })
    })

    els.quickSettingsButton.addEventListener("click", () => {
      const opening = els.quickSettingsPanel.hidden
      els.quickSettingsPanel.hidden = !opening
      els.quickSettingsButton.setAttribute("aria-expanded", String(opening))
      els.quickSettingsButton.textContent = opening ? "收起设置" : "Key 与设置"
    })

    els.editQuickButton.addEventListener("click", () => {
      els.quickSettingsPanel.hidden = true
      els.quickSettingsButton.setAttribute("aria-expanded", "false")
      els.quickSettingsButton.textContent = "Key 与设置"
      openSetup({ editing: true, mode: "quick" })
    })

    els.clearQuickButton.addEventListener("click", async () => {
      const confirmed = window.confirm(
        "移除本机保存的 PackyCode API Key 与额度缓存？\n\n这不会删除 Magpie 中的 API Key，也不会影响已配置的控制台账本凭据。",
      )
      if (!confirmed) return
      els.clearQuickButton.disabled = true
      try {
        await request("api/quick", { method: "DELETE" })
        state.quick = null
        state.quickConfigured = false
        els.quickSettingsPanel.hidden = true
        els.quickSettingsButton.setAttribute("aria-expanded", "false")
        els.quickSettingsButton.textContent = "Key 与设置"
        showToast("已移除本机 API Key 与额度缓存。")
        await loadBootstrap()
      } catch (error) {
        showQuickError(friendlyError(error))
      } finally {
        els.clearQuickButton.disabled = false
      }
    })
  }

  async function init() {
    state.baseUrl = resolvePageBase()
    initTheme()
    const tokenMeta = document.querySelector('meta[name="packy-token"]')
    state.token = tokenMeta ? String(tokenMeta.getAttribute("content") || "") : ""
    if (!state.token || state.token === "__PACKY_TOKEN__") {
      showFatal("页面缺少本机会话令牌，请从 Magpie 重新打开 PackyCode 用量页面。")
      return
    }
    bindEvents()
    await loadBootstrap()
  }

  init()
})()
