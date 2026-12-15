import {
  ACCOUNT_CACHE_TTL_MS,
  MIN_FORCE_SYNC_INTERVAL_MS,
  PAST_DAY_CACHE_TTL_MS,
  QUOTA_PER_USD,
  RATE_LIMIT_COOLDOWN_MS,
  TODAY_CACHE_TTL_MS,
} from "./config.mjs"
import {
  PackyError,
  abortError,
  createConsoleClient,
  finiteNumber,
  sleep,
} from "./packy-client.mjs"
import {
  addDays,
  dayWindowSeconds,
  isValidDateString,
  listDateRange,
  localDateString,
} from "./time.mjs"

export const MAX_LOGS_PER_DAY = 10000
export const MAX_WINDOWS_PER_DAY = 1500
export const MAX_PAGES_PER_WINDOW = 100
export const LOG_PAGE_SIZE = 100
export const STORE_SCHEMA_VERSION = 1

function emptyGroupTotals() {
  return {
    calls: 0,
    quota: 0,
    promptTokens: 0,
    completionTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheSamples: 0,
  }
}

function addToGroup(groups, name, item) {
  const group = groups[name] || (groups[name] = emptyGroupTotals())
  group.calls += item.calls ?? 1
  group.quota += item.quota ?? 0
  group.promptTokens += item.promptTokens ?? 0
  group.completionTokens += item.completionTokens ?? 0
  group.cacheReadTokens += item.cacheRead ?? 0
  group.cacheWriteTokens += item.cacheWrite ?? 0
  group.cacheSamples += item.cacheSamples ?? 0
}

function addToTotals(target, item) {
  target.calls += item.calls ?? 1
  target.quota += item.quota ?? 0
  target.promptTokens += item.promptTokens ?? 0
  target.completionTokens += item.completionTokens ?? 0
  target.cacheReadTokens += item.cacheReadTokens ?? 0
  target.cacheWriteTokens += item.cacheWriteTokens ?? 0
  target.cacheSamples += item.cacheSamples ?? 0
}

function parseCacheTokens(raw) {
  if (raw === null || raw === undefined) return { cacheRead: null, cacheWrite: null }
  let other = raw
  if (typeof other === "string") {
    try {
      other = JSON.parse(other)
    } catch {
      return { cacheRead: null, cacheWrite: null }
    }
  }
  if (!other || typeof other !== "object" || Array.isArray(other)) {
    return { cacheRead: null, cacheWrite: null }
  }
  const sources = [other]
  if (other.usage && typeof other.usage === "object" && !Array.isArray(other.usage)) sources.push(other.usage)
  const readKeys = [
    "cache_read_tokens",
    "cache_read_input_tokens",
    "cacheReadTokens",
    "cache_read",
    "cacheRead",
    "cache_tokens",
    "cacheTokens",
  ]
  const writeKeys = [
    "cache_write_tokens",
    "cache_creation_tokens",
    "cache_creation_input_tokens",
    "cacheWriteTokens",
    "cache_write",
    "cacheReadCreation",
  ]
  let cacheRead = null
  let cacheWrite = null
  for (const source of sources) {
    if (cacheRead === null) {
      for (const key of readKeys) {
        const value = finiteNumber(source[key])
        if (value !== null) {
          cacheRead = value
          break
        }
      }
    }
    if (cacheWrite === null) {
      for (const key of writeKeys) {
        const value = finiteNumber(source[key])
        if (value !== null) {
          cacheWrite = value
          break
        }
      }
    }
  }
  return { cacheRead, cacheWrite }
}

function cleanLabel(value, fallback) {
  return typeof value === "string" && value.trim() ? value.trim() : fallback
}

export function normalizeLogItem(item) {
  const createdRaw = finiteNumber(item?.created_at ?? item?.createdAt)
  const createdMs = createdRaw === null ? null : createdRaw < 1e12 ? createdRaw * 1000 : createdRaw
  const model = cleanLabel(item?.model_name ?? item?.model, "未知模型")
  const tokenName = cleanLabel(item?.token_name ?? item?.tokenName, null)
  const quota = finiteNumber(item?.quota) ?? 0
  const promptTokens = finiteNumber(item?.prompt_tokens) ?? 0
  const completionTokens = finiteNumber(item?.completion_tokens) ?? 0
  const cache = parseCacheTokens(item?.other ?? item?.metadata ?? null)
  const cacheSamples = cache.cacheRead !== null || cache.cacheWrite !== null ? 1 : 0
  const id = item?.id !== undefined && item?.id !== null
    ? String(item.id)
    : [
        String(createdRaw ?? ""),
        String(item?.request_id ?? item?.upstream_request_id ?? ""),
        model,
        tokenName ?? "",
        String(quota),
        String(promptTokens),
        String(completionTokens),
        String(item?.group ?? ""),
      ].join("|")
  return {
    id,
    createdMs,
    model,
    tokenName,
    quota,
    promptTokens,
    completionTokens,
    cacheRead: cache.cacheRead,
    cacheWrite: cache.cacheWrite,
    cacheSamples,
  }
}

function createAccumulator(nowMs) {
  return {
    fetchedAt: nowMs,
    complete: false,
    partial: false,
    calls: 0,
    quota: 0,
    promptTokens: 0,
    completionTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheSamples: 0,
    byModel: {},
    byToken: {},
    items: [],
  }
}

function addItemToAccumulator(accumulator, item) {
  accumulator.calls += 1
  accumulator.quota += item.quota
  accumulator.promptTokens += item.promptTokens
  accumulator.completionTokens += item.completionTokens
  accumulator.cacheReadTokens += item.cacheRead ?? 0
  accumulator.cacheWriteTokens += item.cacheWrite ?? 0
  accumulator.cacheSamples += item.cacheSamples
  addToGroup(accumulator.byModel, item.model, item)
  addToGroup(accumulator.byToken, item.tokenName || "未命名令牌", item)
  accumulator.items.push(item)
}

function finalizeAccumulator(accumulator) {
  const recent = accumulator.items
    .map((item) => ({
      id: item.id,
      createdAtMs: item.createdMs,
      time: item.createdMs === null ? null : new Date(item.createdMs).toISOString(),
      model: item.model,
      tokenName: item.tokenName,
      quotaUsd: item.quota / QUOTA_PER_USD,
      promptTokens: item.promptTokens,
      completionTokens: item.completionTokens,
      cacheTokens: item.cacheSamples
        ? (item.cacheRead ?? 0) + (item.cacheWrite ?? 0)
        : null,
    }))
    .sort((left, right) => (right.createdAtMs ?? 0) - (left.createdAtMs ?? 0))
  return {
    bucket: {
      fetchedAt: accumulator.fetchedAt,
      complete: !accumulator.partial,
      partial: accumulator.partial,
      calls: accumulator.calls,
      quota: accumulator.quota,
      promptTokens: accumulator.promptTokens,
      completionTokens: accumulator.completionTokens,
      cacheReadTokens: accumulator.cacheReadTokens,
      cacheWriteTokens: accumulator.cacheWriteTokens,
      cacheSamples: accumulator.cacheSamples,
      byModel: accumulator.byModel,
      byToken: accumulator.byToken,
    },
    recent,
  }
}

export function isLimitLikeError(error) {
  if (!(error instanceof PackyError) || error.kind !== "upstream") return false
  return /最多|上限|超过|超出|条数|数量|时间|跨度|范围|限制|limit|range|time|too many|maximum|exceed/i.test(error.message)
}

export function splitRange(start, end) {
  const span = end - start + 1
  let chunkSize
  if (span > 21600) chunkSize = 21600
  else if (span > 3600) chunkSize = 3600
  else if (span > 60) chunkSize = 60
  else chunkSize = Math.max(1, Math.floor(span / 2))
  const segments = []
  for (let cursor = start; cursor <= end; cursor += chunkSize) {
    segments.push({ start: cursor, end: Math.min(end, cursor + chunkSize - 1) })
    if (segments.length > 200000) break
  }
  return segments
}

async function fetchLogWindow({
  client,
  start,
  end,
  seen,
  accumulator,
  signal,
  maxLogs = MAX_LOGS_PER_DAY,
  maxPages = MAX_PAGES_PER_WINDOW,
}) {
  let page = 1
  while (true) {
    if (signal?.aborted) throw abortError(signal)
    if (seen.size >= maxLogs) {
      accumulator.partial = true
      return
    }
    let response
    try {
      response = await client.listLogs({
        start,
        end,
        page,
        pageSize: LOG_PAGE_SIZE,
        signal,
      })
    } catch (error) {
      if (isLimitLikeError(error) && page > 1) {
        accumulator.partial = true
        return
      }
      throw error
    }
    const items = Array.isArray(response?.items) ? response.items : []
    let newCount = 0
    for (const raw of items) {
      const item = normalizeLogItem(raw)
      if (seen.has(item.id)) continue
      if (seen.size >= maxLogs) {
        accumulator.partial = true
        continue
      }
      seen.add(item.id)
      addItemToAccumulator(accumulator, item)
      newCount += 1
    }
    const total = finiteNumber(response?.total)
    const hasMore = total !== null
      ? page * LOG_PAGE_SIZE < total
      : items.length === LOG_PAGE_SIZE
    if (!hasMore) return
    if (seen.size >= maxLogs) {
      accumulator.partial = true
      return
    }
    if (newCount === 0 && page > 1) {
      accumulator.partial = true
      return
    }
    if (page >= maxPages) {
      accumulator.partial = true
      return
    }
    page += 1
  }
}

export async function syncDay({
  client,
  date,
  timezone,
  signal,
  nowMs = Date.now(),
  maxLogs = MAX_LOGS_PER_DAY,
  maxWindows = MAX_WINDOWS_PER_DAY,
  maxPages = MAX_PAGES_PER_WINDOW,
}) {
  const accumulator = createAccumulator(nowMs)
  const seen = new Set()
  const { start, end } = dayWindowSeconds(date, timezone)
  if (start > end) return finalizeAccumulator(accumulator)
  const stack = [{ start, end }]
  let windowsProcessed = 0
  while (stack.length) {
    if (signal?.aborted) throw abortError(signal)
    if (windowsProcessed >= maxWindows) {
      accumulator.partial = true
      break
    }
    const current = stack.pop()
    windowsProcessed += 1
    try {
      await fetchLogWindow({
        client,
        start: current.start,
        end: current.end,
        seen,
        accumulator,
        signal,
        maxLogs,
        maxPages,
      })
    } catch (error) {
      if (isLimitLikeError(error)) {
        if (current.end > current.start) {
          const segments = splitRange(current.start, current.end)
          if (segments.length > 1) {
            for (let index = segments.length - 1; index >= 0; index -= 1) stack.push(segments[index])
            continue
          }
        }
        accumulator.partial = true
        continue
      }
      throw error
    }
    if (accumulator.partial) break
  }
  return finalizeAccumulator(accumulator)
}

function publicGroupEntries(groups, totalQuota) {
  const entries = []
  for (const [name, group] of Object.entries(groups || {})) {
    const quotaUsd = (Number(group.quota) || 0) / QUOTA_PER_USD
    const cacheSamples = Number(group.cacheSamples) || 0
    entries.push({
      name,
      calls: Number(group.calls) || 0,
      quotaUsd,
      share: totalQuota > 0 ? quotaUsd / totalQuota : 0,
      promptTokens: Number(group.promptTokens) || 0,
      completionTokens: Number(group.completionTokens) || 0,
      cacheReadTokens: Number(group.cacheReadTokens) || 0,
      cacheWriteTokens: Number(group.cacheWriteTokens) || 0,
      cacheTokens: cacheSamples
        ? (Number(group.cacheReadTokens) || 0) + (Number(group.cacheWriteTokens) || 0)
        : null,
      cacheSamples,
    })
  }
  return entries.sort((left, right) => (
    right.quotaUsd - left.quotaUsd
    || right.calls - left.calls
    || left.name.localeCompare(right.name)
  ))
}

export function mergeRecent(existing, incoming, limit = 30) {
  const byId = new Map()
  for (const item of Array.isArray(existing) ? existing : []) {
    if (item && typeof item === "object") byId.set(String(item.id), item)
  }
  for (const item of Array.isArray(incoming) ? incoming : []) {
    if (item && typeof item === "object") byId.set(String(item.id), item)
  }
  return [...byId.values()]
    .sort((left, right) => (Number(right.createdAtMs) || 0) - (Number(left.createdAtMs) || 0))
    .slice(0, limit)
}

function publicRecent(recent) {
  return (Array.isArray(recent) ? recent : []).slice(0, 30).map((item) => ({
    id: item.id,
    time: item.time ?? (Number.isFinite(item.createdAtMs) ? new Date(item.createdAtMs).toISOString() : null),
    model: item.model,
    tokenName: item.tokenName ?? null,
    quotaUsd: Number(item.quotaUsd) || 0,
    promptTokens: Number(item.promptTokens) || 0,
    completionTokens: Number(item.completionTokens) || 0,
    cacheTokens: item.cacheTokens ?? null,
  }))
}

export function buildOverview({
  cache,
  dates,
  rangeDays,
  timezone,
  transientBuckets = new Map(),
  warnings = [],
}) {
  const totals = emptyGroupTotals()
  const combinedModels = {}
  const combinedTokens = {}
  const daily = []
  let anyPartial = false
  for (const date of dates) {
    const bucket = cache.days[date] || transientBuckets.get(date) || null
    if (!bucket) {
      anyPartial = true
      daily.push({
        date,
        calls: 0,
        quotaUsd: 0,
        promptTokens: 0,
        completionTokens: 0,
        cacheTokens: null,
        partial: true,
        missing: true,
        fetchedAt: null,
      })
      continue
    }
    addToTotals(totals, bucket)
    const cacheSamples = Number(bucket.cacheSamples) || 0
    if (bucket.partial) anyPartial = true
    daily.push({
      date,
      calls: Number(bucket.calls) || 0,
      quotaUsd: (Number(bucket.quota) || 0) / QUOTA_PER_USD,
      promptTokens: Number(bucket.promptTokens) || 0,
      completionTokens: Number(bucket.completionTokens) || 0,
      cacheTokens: cacheSamples
        ? (Number(bucket.cacheReadTokens) || 0) + (Number(bucket.cacheWriteTokens) || 0)
        : null,
      partial: Boolean(bucket.partial),
      missing: false,
      fetchedAt: Number(bucket.fetchedAt) || null,
    })
    for (const [name, group] of Object.entries(bucket.byModel || {})) {
      addToGroup(combinedModels, name, group)
    }
    for (const [name, group] of Object.entries(bucket.byToken || {})) {
      addToGroup(combinedTokens, name, group)
    }
  }
  const totalQuotaUsd = totals.quota / QUOTA_PER_USD
  if (warnings.length) anyPartial = true
  const totalCacheSamples = totals.cacheSamples
  return {
    range: {
      startDate: dates[0] || null,
      endDate: dates[dates.length - 1] || null,
      rangeDays,
      timezone,
    },
    totals: {
      calls: totals.calls,
      quotaUsd: totalQuotaUsd,
      promptTokens: totals.promptTokens,
      completionTokens: totals.completionTokens,
      cacheReadTokens: totals.cacheReadTokens,
      cacheWriteTokens: totals.cacheWriteTokens,
      cacheTokens: totalCacheSamples ? totals.cacheReadTokens + totals.cacheWriteTokens : null,
      cacheSamples: totalCacheSamples,
      avgCostUsd: totals.calls > 0 ? totalQuotaUsd / totals.calls : null,
    },
    byModel: publicGroupEntries(combinedModels, totalQuotaUsd).map(({ name, ...rest }) => ({ model: name, ...rest })),
    byToken: publicGroupEntries(combinedTokens, totalQuotaUsd).map(({ name, ...rest }) => ({ tokenName: name, ...rest })),
    daily,
    recent: publicRecent(cache.recent),
    updatedAt: cache.updatedAt || null,
    partial: anyPartial,
    warnings,
  }
}

async function mapWithConcurrency(items, concurrency, worker) {
  let cursor = 0
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor
      cursor += 1
      await worker(items[index], index)
    }
  })
  await Promise.all(runners)
}

export function createLedger({
  store,
  account,
  timezone,
  retentionDays = 90,
  now = Date.now,
  fetchImpl = fetch,
  sleepImpl = sleep,
  concurrency = 1,
  todayTtlMs = TODAY_CACHE_TTL_MS,
  pastTtlMs = PAST_DAY_CACHE_TTL_MS,
  accountTtlMs = ACCOUNT_CACHE_TTL_MS,
  minForceIntervalMs = MIN_FORCE_SYNC_INTERVAL_MS,
  rateLimitCooldownMs = RATE_LIMIT_COOLDOWN_MS,
  gate = null,
  client = null,
}) {
  const consoleClient = client || createConsoleClient({
    consoleBase: account.consoleBase,
    userId: account.userId,
    systemToken: account.systemToken,
    fetchImpl,
    sleepImpl,
    now,
    gate,
    rateLimitCooldownMs,
  })
  const configuredIdentity = { userId: account.userId, consoleBase: account.consoleBase }
  let cache = null
  let loaded = false
  let queue = Promise.resolve()
  let controller = new AbortController()
  let closed = false
  let inFlightOverview = new Map()
  let lastForceAt = 0

  function ensureOpen() {
    if (closed || controller.signal.aborted) throw abortError(controller.signal)
  }

  async function ensureCache() {
    if (loaded && cache) return cache
    const existing = await store.loadCache(account.fingerprint, timezone)
    const today = localDateString(now(), timezone)
    const cutoff = addDays(today, -(retentionDays - 1))
    if (existing) {
      const days = {}
      for (const [date, bucket] of Object.entries(existing.days)) {
        if (!isValidDateString(date) || date < cutoff || date > today) continue
        if (bucket && typeof bucket === "object") days[date] = bucket
      }
      existing.days = days
      existing.recent = mergeRecent(existing.recent, [], 30)
      existing.rateLimitedUntil = Number(existing.rateLimitedUntil) > 0 ? Number(existing.rateLimitedUntil) : 0
      cache = existing
    } else {
      cache = {
        schemaVersion: STORE_SCHEMA_VERSION,
        accountFingerprint: account.fingerprint,
        timezone,
        updatedAt: now(),
        days: {},
        recent: [],
        rateLimitedUntil: 0,
      }
    }
    loaded = true
    return cache
  }

  async function computeOverview({ rangeDays = 1, force = false, cacheOnly = false } = {}) {
    ensureOpen()
    await ensureCache()
    const current = now()
    const endDate = localDateString(current, timezone)
    const startDate = addDays(endDate, -(rangeDays - 1))
    const dates = listDateRange(startDate, endDate)
    const cutoff = addDays(endDate, -(retentionDays - 1))
    const warnings = []
    let dirty = false
    let dataDirty = false
    let account = cache.account ? { ...cache.account, ...configuredIdentity } : null
    let accountStale = false
    let rateLimitedUntil = Number(cache.rateLimitedUntil) || 0

    const cooldownActive = () => now() < rateLimitedUntil
    const rateLimitWarning = (scope) => ({
      scope,
      message: `PackyCode 控制台触发限流（HTTP 429），已暂停同步至 ${new Date(rateLimitedUntil).toISOString()}，当前显示本地缓存数据。`,
      at: now(),
    })
    const enterCooldown = (error) => {
      if (error) {
        const wait = Math.max(Number(error.retryAfterMs) || 0, rateLimitCooldownMs)
        const until = Math.max(rateLimitedUntil, now() + wait)
        if (until !== rateLimitedUntil) {
          rateLimitedUntil = until
          cache.rateLimitedUntil = until
          dirty = true
        }
      }
      return rateLimitedUntil
    }

    let effectiveForce = false
    let forceThrottled = false
    if (!cacheOnly && force) {
      if (current - lastForceAt >= minForceIntervalMs) {
        effectiveForce = true
        lastForceAt = current
      } else {
        forceThrottled = true
        const waitSeconds = Math.max(1, Math.ceil((minForceIntervalMs - (current - lastForceAt)) / 1000))
        warnings.push({
          scope: "sync",
          message: `刷新间隔过短，本次使用本地缓存，请在约 ${waitSeconds} 秒后再试。`,
          at: current,
        })
      }
    }

    const accountAge = account ? now() - (Number(account.fetchedAt) || 0) : Infinity
    const accountWantsRefresh = !account || effectiveForce || accountAge >= accountTtlMs
    if (!cacheOnly) {
      if (cooldownActive()) {
        if (accountWantsRefresh) {
          accountStale = true
          warnings.push(rateLimitWarning("account"))
        }
      } else if (accountWantsRefresh) {
        try {
          const self = await consoleClient.getSelf(controller.signal)
          account = { ...self, ...configuredIdentity, fetchedAt: now() }
          cache.account = account
          dirty = true
          dataDirty = true
        } catch (error) {
          if (controller.signal.aborted) throw abortError(controller.signal)
          accountStale = true
          if (error instanceof PackyError && error.kind === "rate_limit") {
            enterCooldown(error)
            warnings.push(rateLimitWarning("account"))
          } else {
            warnings.push({
              scope: "account",
              message: error?.message || "账户余额查询失败，请稍后重试。",
              at: now(),
            })
          }
        }
      }
    }

    let needsRefresh = []
    if (!cacheOnly) {
      for (const date of dates) {
        const bucket = cache.days[date]
        const age = now() - (Number(bucket?.fetchedAt) || 0)
        if (date === endDate) {
          if (effectiveForce || !bucket || age >= todayTtlMs) needsRefresh.push(date)
        } else if (!bucket || age >= pastTtlMs) {
          needsRefresh.push(date)
        }
      }
      if (cooldownActive()) {
        if (needsRefresh.length > 0) warnings.push(rateLimitWarning("logs"))
        needsRefresh = []
      }
    } else if (!account && Object.keys(cache.days).length === 0) {
      warnings.push({
        scope: "account",
        message: "暂无本地缓存数据，请点击「刷新账本」手动同步。",
        at: now(),
      })
    }
    if (cacheOnly && cooldownActive()) warnings.push(rateLimitWarning("sync"))

    const transientBuckets = new Map()
    const recentIncoming = []
    let rateLimitWarned = false
    await mapWithConcurrency(needsRefresh, Math.max(1, Math.min(concurrency, 2)), async (date) => {
      ensureOpen()
      if (cooldownActive()) return
      try {
        const result = await syncDay({
          client: consoleClient,
          date,
          timezone,
          signal: controller.signal,
          nowMs: now(),
        })
        if (date >= cutoff) cache.days[date] = result.bucket
        else transientBuckets.set(date, result.bucket)
        recentIncoming.push(...result.recent)
        dirty = true
        dataDirty = true
      } catch (error) {
        if (controller.signal.aborted) throw abortError(controller.signal)
        if (error instanceof PackyError && error.kind === "rate_limit") {
          enterCooldown(error)
          if (!rateLimitWarned) {
            rateLimitWarned = true
            warnings.push(rateLimitWarning("logs"))
          }
        } else {
          warnings.push({
            scope: "logs",
            date,
            message: error?.message || "消费日志查询失败，请稍后重试。",
            at: now(),
          })
        }
      }
    })

    if (dirty) {
      if (recentIncoming.length) cache.recent = mergeRecent(cache.recent, recentIncoming, 30)
      if (dataDirty) cache.updatedAt = now()
      await store.saveCache(cache)
    }

    const overview = buildOverview({
      cache,
      dates,
      rangeDays,
      timezone,
      transientBuckets,
      warnings,
    })
    return {
      account: account
        ? {
            userId: account.userId,
            consoleBase: account.consoleBase,
            group: account.group ?? null,
            balanceUsd: account.balanceUsd,
            usedUsd: account.usedUsd,
            requestCount: account.requestCount ?? null,
            fetchedAt: account.fetchedAt ?? null,
          }
        : null,
      accountStale,
      ...overview,
    }
  }

  function exclusive(task) {
    const run = queue.then(task, task)
    queue = run.catch(() => {})
    return run
  }

  return {
    async overview({ rangeDays = 1, force = false, cacheOnly = false } = {}) {
      ensureOpen()
      const key = `${rangeDays}:${cacheOnly ? "cache" : force ? "force" : "auto"}`
      if (inFlightOverview.has(key)) return inFlightOverview.get(key)
      const pending = exclusive(() => computeOverview({ rangeDays, force, cacheOnly })).finally(() => {
        inFlightOverview.delete(key)
      })
      inFlightOverview.set(key, pending)
      return pending
    },

    abort() {
      closed = true
      controller.abort()
    },

    async flush() {
      try {
        await queue
      } catch {
        // The caller observes errors through the individual overview promises.
      }
    },
  }
}
