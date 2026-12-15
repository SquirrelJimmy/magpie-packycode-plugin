import {
  CONSOLE_MIN_INTERVAL_MS,
  CONSOLE_TIMEOUT_MS,
  QUOTA_PER_USD,
  RATE_LIMIT_COOLDOWN_MS,
  TOKEN_USAGE_TIMEOUT_MS,
  USER_AGENT,
  isAbortError,
} from "./config.mjs"

export class PackyError extends Error {
  constructor(message, { kind = "upstream", status = 0, retryAfterMs = null, cause } = {}) {
    super(message, cause ? { cause } : undefined)
    this.name = "PackyError"
    this.kind = kind
    this.status = status
    this.retryAfterMs = retryAfterMs
    this.retryable = ["server", "timeout", "network"].includes(kind)
  }
}

export function abortError(signal) {
  if (signal?.reason instanceof Error && signal.reason.name === "AbortError") return signal.reason
  const error = new Error("请求已取消")
  error.name = "AbortError"
  return error
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError(signal))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

export function createRequestGate({
  minIntervalMs = CONSOLE_MIN_INTERVAL_MS,
  rateLimitCooldownMs = RATE_LIMIT_COOLDOWN_MS,
  now = Date.now,
  sleepImpl = sleep,
} = {}) {
  let nextAllowedAt = 0
  let cooldownUntil = 0
  let chain = Promise.resolve()

  function cooldownError(remainingMs) {
    const seconds = Math.max(1, Math.ceil(remainingMs / 1000))
    return new PackyError(`PackyCode 控制台请求过于频繁（HTTP 429），请在约 ${seconds} 秒后重试。`, {
      kind: "rate_limit",
      status: 429,
      retryAfterMs: remainingMs,
    })
  }

  function schedule(task, signal) {
    if (signal?.aborted) return Promise.reject(abortError(signal))
    const run = chain.then(async () => {
      if (signal?.aborted) throw abortError(signal)
      const current = now()
      if (current < cooldownUntil) throw cooldownError(cooldownUntil - current)
      const waitMs = nextAllowedAt - current
      if (waitMs > 0) {
        await sleepImpl(waitMs, signal)
        if (signal?.aborted) throw abortError(signal)
        if (now() < cooldownUntil) throw cooldownError(cooldownUntil - now())
      }
      try {
        return await task()
      } catch (error) {
        if (error instanceof PackyError && error.kind === "rate_limit") {
          const wait = Math.max(Number(error.retryAfterMs) || 0, rateLimitCooldownMs)
          cooldownUntil = Math.max(cooldownUntil, now() + wait)
        }
        throw error
      } finally {
        nextAllowedAt = now() + Math.max(0, minIntervalMs)
      }
    })
    chain = run.then(() => {}, () => {})
    return run
  }

  return {
    schedule,
    cooldownUntil: () => cooldownUntil,
  }
}

export function finiteNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

export function parseRetryAfterMs(value, nowMs = Date.now()) {
  if (value === null || value === undefined) return null
  const text = String(value).trim()
  if (!text) return null
  if (/^\d+(?:\.\d+)?$/.test(text)) return Math.max(0, Math.round(Number(text) * 1000))
  const timestamp = Date.parse(text)
  if (!Number.isFinite(timestamp)) return null
  return Math.max(0, timestamp - nowMs)
}

function cleanMessage(value, limit = 160) {
  if (typeof value !== "string") return ""
  const normalized = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim()
  return normalized.length > limit ? `${normalized.slice(0, limit)}…` : normalized
}

function htmlResponse(status, text, contentType) {
  const trimmed = text.trimStart()
  return /text\/html/i.test(contentType || "")
    || /^<!doctype\s+html/i.test(trimmed)
    || /^<html[\s>]/i.test(trimmed)
}

async function readTextWithTimeout(url, init, { timeoutMs, signal, fetchImpl }) {
  if (signal?.aborted) throw abortError(signal)
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  timer.unref?.()
  const onAbort = () => controller.abort()
  signal?.addEventListener("abort", onAbort, { once: true })
  try {
    const response = await fetchImpl(url, { ...init, signal: controller.signal })
    const text = await response.text()
    return {
      status: response.status,
      headers: response.headers,
      text,
    }
  } catch (error) {
    if (signal?.aborted) throw abortError(signal)
    if (timedOut || isAbortError(error)) {
      throw new PackyError("请求 PackyCode 控制台超时，请稍后重试。", { kind: "timeout", cause: error })
    }
    throw new PackyError("无法连接 PackyCode 控制台，请检查网络或代理设置。", { kind: "network", cause: error })
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", onAbort)
  }
}

export function classifyResponse({ status, headers, text, authMessage, nowMs = Date.now() }) {
  const contentType = headers?.get?.("content-type") || ""
  const trimmed = typeof text === "string" ? text.trim() : ""
  let payload = null
  if (trimmed) {
    try {
      payload = JSON.parse(trimmed)
    } catch {
      payload = null
    }
  }
  const upstreamMessage = cleanMessage(payload?.message || payload?.error?.message || "", 160)

  if (status === 429) {
    const retryAfterMs = parseRetryAfterMs(headers?.get?.("retry-after"), nowMs)
    const retryHint = retryAfterMs !== null ? `请在约 ${Math.max(1, Math.ceil(retryAfterMs / 1000))} 秒后重试。` : "请稍后重试。"
    throw new PackyError(`PackyCode 控制台请求过于频繁（HTTP 429），${retryHint}`, {
      kind: "rate_limit",
      status,
      retryAfterMs,
    })
  }

  if (status === 401 || status === 403) {
    if (htmlResponse(status, typeof text === "string" ? text : "", contentType)) {
      throw new PackyError(
        `PackyCode 控制台返回了 Cloudflare 验证页面（HTTP ${status}）。请先在浏览器打开控制台完成验证，再手动重试。`,
        { kind: "challenge", status },
      )
    }
    throw new PackyError(
      `${authMessage || "系统访问令牌或用户 ID 无效，请重新核对后保存。"}${upstreamMessage ? `（${upstreamMessage}）` : ""}`,
      { kind: "auth", status },
    )
  }

  if (htmlResponse(status, typeof text === "string" ? text : "", contentType)) {
    throw new PackyError(
      `PackyCode 控制台返回了网页验证或登录页面（HTTP ${status}）。请先在浏览器打开控制台完成验证，再手动重试。`,
      { kind: "challenge", status },
    )
  }

  if (status >= 500) {
    throw new PackyError(
      `PackyCode 控制台暂时不可用（HTTP ${status}）${upstreamMessage ? `：${upstreamMessage}` : "。"}`,
      { kind: "server", status },
    )
  }

  if (status >= 400) {
    throw new PackyError(
      `PackyCode 控制台请求失败（HTTP ${status}）${upstreamMessage ? `：${upstreamMessage}` : "。"}`,
      { kind: "upstream", status },
    )
  }

  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new PackyError("PackyCode 控制台返回的数据格式无法解析。", { kind: "parse", status })
  }

  if (payload.success === false) {
    const message = cleanMessage(payload.message || payload.error?.message || "", 160)
    const authLike = /access token|令牌|token|登录|用户|权限|无权/i.test(message)
      && /无效|无权|不存在|过期|失败|invalid|expired|unauthor/i.test(message)
    if (authLike) {
      throw new PackyError(
        `${authMessage || "系统访问令牌或用户 ID 无效或无权查询。"}${message ? `（${message}）` : ""}`,
        { kind: "auth", status },
      )
    }
    throw new PackyError(
      `PackyCode 控制台拒绝了请求${message ? `：${message}` : "。"}`,
      { kind: "upstream", status },
    )
  }

  return payload
}

export async function fetchJsonWithRetry({
  url,
  headers,
  timeoutMs = CONSOLE_TIMEOUT_MS,
  maxRetries = 1,
  retryDelays = [500, 1500, 4000],
  maxRetryAfterMs = 30000,
  nowMs = Date.now(),
  signal,
  fetchImpl = fetch,
  sleepImpl = sleep,
  authMessage,
  gate = null,
}) {
  let attempt = 0
  while (true) {
    try {
      const task = async () => {
        const response = await readTextWithTimeout(
          url,
          { method: "GET", headers },
          { timeoutMs, signal, fetchImpl },
        )
        return classifyResponse({ ...response, authMessage, nowMs })
      }
      return gate ? await gate.schedule(task, signal) : await task()
    } catch (error) {
      if (signal?.aborted) throw abortError(signal)
      if (!(error instanceof PackyError) || !error.retryable || attempt >= maxRetries) throw error
      let waitMs = retryDelays[Math.min(attempt, retryDelays.length - 1)] ?? 0
      waitMs = Math.max(0, Math.min(waitMs, maxRetryAfterMs))
      attempt += 1
      if (waitMs > 0) await sleepImpl(waitMs, signal)
    }
  }
}

function normalizedBase(value) {
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    throw new PackyError("PackyCode 控制台地址无效。", { kind: "config" })
  }
  if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password) {
    throw new PackyError("PackyCode 控制台地址无效。", { kind: "config" })
  }
  return parsed.toString().replace(/\/+$/, "")
}

export function createConsoleClient({
  consoleBase,
  userId,
  systemToken,
  fetchImpl = fetch,
  sleepImpl = sleep,
  timeoutMs = CONSOLE_TIMEOUT_MS,
  maxRetries = 1,
  retryDelays = [500, 1500, 4000],
  maxRetryAfterMs = 30000,
  now = Date.now,
  gate = null,
  minIntervalMs = CONSOLE_MIN_INTERVAL_MS,
  rateLimitCooldownMs = RATE_LIMIT_COOLDOWN_MS,
}) {
  const base = normalizedBase(consoleBase)
  const normalizedUserId = String(userId ?? "").trim()
  const token = String(systemToken ?? "").trim()
  if (!/^\d+$/.test(normalizedUserId)) {
    throw new PackyError("PackyCode 用户 ID 必须是数字。", { kind: "config" })
  }
  if (!token || /[\r\n]/.test(token)) {
    throw new PackyError("PackyCode 系统访问令牌不能为空。", { kind: "config" })
  }
  const headers = {
    accept: "application/json",
    authorization: `Bearer ${token}`,
    "new-api-user": normalizedUserId,
    "user-agent": USER_AGENT,
  }
  const requestGate = gate || createRequestGate({ minIntervalMs, rateLimitCooldownMs, now, sleepImpl })

  async function request(path, params = [], signal) {
    const url = new URL(`${base}${path}`)
    for (const [key, value] of params) url.searchParams.set(key, String(value))
    return fetchJsonWithRetry({
      url: url.toString(),
      headers,
      timeoutMs,
      maxRetries,
      retryDelays,
      maxRetryAfterMs,
      signal,
      fetchImpl,
      sleepImpl,
      gate: requestGate,
    })
  }

  return {
    async getSelf(signal) {
      const payload = await request("/api/user/self", [], signal)
      const data = payload?.data
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new PackyError("控制台返回的账户数据格式无法解析。", { kind: "parse" })
      }
      const quota = finiteNumber(data.quota)
      const usedQuota = finiteNumber(data.used_quota)
      if (quota === null || usedQuota === null) {
        throw new PackyError("控制台返回的账户余额字段无法解析。", { kind: "parse" })
      }
      const requestCount = finiteNumber(data.request_count)
      return {
        group: typeof data.group === "string" && data.group.trim() ? data.group.trim() : null,
        balanceUsd: quota / QUOTA_PER_USD,
        usedUsd: usedQuota / QUOTA_PER_USD,
        requestCount,
      }
    },

    async listLogs({ start, end, page, pageSize = 100, signal } = {}) {
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) {
        throw new PackyError("日志时间范围无效。", { kind: "config" })
      }
      if (!Number.isInteger(page) || page < 1) {
        throw new PackyError("日志页码无效。", { kind: "config" })
      }
      if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
        throw new PackyError("日志分页大小必须在 1 到 100 之间。", { kind: "config" })
      }
      const payload = await request("/api/log/self", [
        ["type", "2"],
        ["start_timestamp", String(start)],
        ["end_timestamp", String(end)],
        ["p", String(page)],
        ["page_size", String(pageSize)],
      ], signal)
      const data = payload?.data
      let items
      let total = null
      if (Array.isArray(data)) {
        items = data
      } else if (data && typeof data === "object" && Array.isArray(data.items)) {
        items = data.items
        total = finiteNumber(data.total)
      } else {
        throw new PackyError("控制台返回的消费日志格式无法解析。", { kind: "parse" })
      }
      const filtered = items.filter((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return false
        if (item.type === undefined || item.type === null) return true
        return Number(item.type) === 2
      })
      return { items: filtered, total }
    },
  }
}

function parseExpiresAt(value) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") return null
  let milliseconds = null
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null
    milliseconds = value < 1e12 ? value * 1000 : value
  } else if (typeof value === "string") {
    const trimmed = value.trim()
    if (!trimmed) return null
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed)
      if (numeric <= 0) return null
      milliseconds = numeric < 1e12 ? numeric * 1000 : numeric
    } else {
      const parsed = Date.parse(trimmed)
      if (Number.isFinite(parsed)) milliseconds = parsed
    }
  }
  if (milliseconds === null || !Number.isFinite(milliseconds) || milliseconds <= 0) return null
  const date = new Date(milliseconds)
  if (Number.isNaN(date.getTime())) return null
  return date.toISOString()
}

export function parseTokenUsagePayload(payload) {
  const data = payload?.data && typeof payload.data === "object" && !Array.isArray(payload.data)
    ? payload.data
    : payload
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new PackyError("PackyCode 令牌用量返回的数据格式无法解析。", { kind: "parse" })
  }
  const rawName = data.name ?? data.token_name
  const name = typeof rawName === "string" && rawName.trim() ? rawName.trim() : null
  const unlimited = data.unlimited_quota === true
  let totalGranted = finiteNumber(data.total_granted)
  let totalAvailable = finiteNumber(data.total_available)
  let totalUsed = finiteNumber(data.total_used)
  if (totalAvailable === null && totalGranted !== null && totalUsed !== null) totalAvailable = totalGranted - totalUsed
  if (totalGranted === null && totalAvailable !== null && totalUsed !== null) totalGranted = totalAvailable + totalUsed
  if (totalUsed === null && totalGranted !== null && totalAvailable !== null) totalUsed = totalGranted - totalAvailable
  if (!unlimited && totalAvailable === null) {
    throw new PackyError("PackyCode 令牌用量响应缺少可用额度字段。", { kind: "parse" })
  }
  return {
    name,
    unlimited,
    totalGranted,
    totalAvailable,
    totalUsed,
    expiresAt: parseExpiresAt(data.expires_at ?? data.expiresAt),
  }
}

export async function fetchTokenUsage({
  apiKey,
  consoleBase,
  fetchImpl = fetch,
  sleepImpl = sleep,
  timeoutMs = TOKEN_USAGE_TIMEOUT_MS,
  maxRetries = 1,
  retryDelays = [500],
  maxRetryAfterMs = 10000,
  signal,
  now = Date.now,
  gate = null,
  minIntervalMs = CONSOLE_MIN_INTERVAL_MS,
  rateLimitCooldownMs = RATE_LIMIT_COOLDOWN_MS,
}) {
  const key = typeof apiKey === "string" ? apiKey.trim() : ""
  if (!key || /[\r\n]/.test(key)) throw new PackyError("PackyCode API Key 无效。", { kind: "config" })
  const base = normalizedBase(consoleBase)
  const requestGate = gate || createRequestGate({ minIntervalMs, rateLimitCooldownMs, now, sleepImpl })
  const payload = await fetchJsonWithRetry({
    url: `${base}/api/usage/token/`,
    headers: {
      accept: "application/json",
      authorization: `Bearer ${key}`,
      "user-agent": USER_AGENT,
    },
    timeoutMs,
    maxRetries,
    retryDelays,
    maxRetryAfterMs,
    signal,
    fetchImpl,
    sleepImpl,
    authMessage: "PackyCode API Key 无效或已过期，请重新登录该账号。",
    gate: requestGate,
  })
  return parseTokenUsagePayload(payload)
}
