import test from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { PackyError } from "../src/packy-client.mjs"
import {
  buildOverview,
  createLedger,
  isLimitLikeError,
  mergeRecent,
  normalizeLogItem,
  splitRange,
  syncDay,
} from "../src/ledger.mjs"
import { CACHE_FILE, createStore } from "../src/store.mjs"
import { deferred, makeTempDir } from "./helpers.mjs"

test("normalizeLogItem normalizes timestamps, labels, cache tokens and fallback ids", () => {
  const snake = normalizeLogItem({
    id: 7,
    created_at: 1_700_000_000,
    model_name: "  claude-sonnet-4  ",
    token_name: " dev ",
    quota: "500000",
    prompt_tokens: "10",
    completion_tokens: 20,
    other: JSON.stringify({ usage: { cache_read_input_tokens: 5, cache_creation_input_tokens: 2 } }),
  })
  assert.deepEqual(snake, {
    id: "7",
    createdMs: 1_700_000_000_000,
    model: "claude-sonnet-4",
    tokenName: "dev",
    quota: 500000,
    promptTokens: 10,
    completionTokens: 20,
    cacheRead: 5,
    cacheWrite: 2,
    cacheSamples: 1,
  })

  const camel = normalizeLogItem({
    created_at: 1_700_000_000_000,
    model: "gpt-5",
    metadata: { cacheReadTokens: 3 },
  })
  assert.equal(camel.id.length > 0, true)
  assert.equal(camel.model, "gpt-5")
  assert.equal(camel.tokenName, null)
  assert.equal(camel.cacheRead, 3)
  assert.equal(camel.cacheWrite, null)
  assert.equal(camel.cacheSamples, 1)
  assert.equal(
    normalizeLogItem({ created_at: 1_700_000_000_000, model: "gpt-5", metadata: { cacheReadTokens: 3 } }).id,
    camel.id,
  )

  const incomplete = normalizeLogItem({ other: "{bad json" })
  assert.equal(incomplete.model, "未知模型")
  assert.equal(incomplete.quota, 0)
  assert.equal(incomplete.promptTokens, 0)
  assert.equal(incomplete.completionTokens, 0)
  assert.equal(incomplete.cacheRead, null)
  assert.equal(incomplete.cacheWrite, null)
  assert.equal(incomplete.cacheSamples, 0)
  assert.equal(typeof incomplete.id, "string")
})

test("isLimitLikeError only matches upstream range or count limitation errors", () => {
  assert.equal(isLimitLikeError(new PackyError("最多查询 10000 条", { kind: "upstream", status: 400 })), true)
  assert.equal(isLimitLikeError(new PackyError("time range too large", { kind: "upstream", status: 400 })), true)
  assert.equal(isLimitLikeError(new PackyError("请求过于频繁", { kind: "upstream", status: 429 })), false)
  assert.equal(isLimitLikeError(new PackyError("最多查询 10000 条", { kind: "auth", status: 401 })), false)
  assert.equal(isLimitLikeError(new PackyError("gateway exploded", { kind: "server", status: 500 })), false)
  assert.equal(isLimitLikeError(new Error("range")), false)
})

test("splitRange returns ordered, contiguous, non-overlapping segments that cover the input", () => {
  for (const [start, end] of [[0, 10], [0, 100], [0, 7200], [0, 86400]]) {
    const segments = splitRange(start, end)
    assert.ok(segments.length >= 1)
    assert.equal(segments[0].start, start)
    assert.equal(segments.at(-1).end, end)
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index]
      assert.ok(segment.start <= segment.end)
      if (index > 0) assert.equal(segment.start, segments[index - 1].end + 1)
    }
  }
})

test("syncDay recursively splits limited windows, deduplicates overlapping pages and aggregates usage", async () => {
  const dayStart = Date.UTC(2026, 0, 2) / 1000
  const calls = []
  const client = {
    async listLogs({ start, end, page, pageSize }) {
      calls.push({ start, end, page, pageSize })
      if (end - start > 3600) {
        throw new PackyError("时间范围超过限制", { kind: "upstream", status: 400 })
      }
      if (start !== dayStart) return { items: [], total: 0 }
      if (page === 1) {
        return {
          items: Array.from({ length: 100 }, (_, index) => ({
            id: index + 1,
            created_at: start + 10 + index,
            type: 2,
            model_name: "claude-sonnet-4",
            token_name: "dev",
            quota: 500000,
            prompt_tokens: 10,
            completion_tokens: 5,
          })),
          total: 102,
        }
      }
      if (page === 2) {
        return {
          items: [
            { id: 100, created_at: start + 10, type: 2, model_name: "claude-sonnet-4", token_name: "dev", quota: 500000, prompt_tokens: 10, completion_tokens: 5 },
            { id: 101, created_at: start + 109, type: 2, model_name: "claude-sonnet-4", token_name: "dev", quota: 500000, prompt_tokens: 10, completion_tokens: 5 },
            { id: 102, created_at: start + 110, type: 2, model_name: "claude-sonnet-4", token_name: "dev", quota: 500000, prompt_tokens: 10, completion_tokens: 5 },
          ],
          total: 102,
        }
      }
      return { items: [], total: 102 }
    },
  }
  const result = await syncDay({ client, date: "2026-01-02", timezone: "UTC", nowMs: 12345 })
  assert.equal(calls.length, 30)
  assert.equal(calls[0].end - calls[0].start + 1, 86400)
  assert.equal(calls.filter((call) => call.page === 2).length, 1)
  assert.ok(calls.every((call) => call.pageSize === 100))
  assert.equal(result.bucket.calls, 102)
  assert.equal(result.bucket.quota, 102 * 500000)
  assert.equal(result.bucket.partial, false)
  assert.equal(result.bucket.complete, true)
  assert.equal(result.bucket.byModel["claude-sonnet-4"].calls, 102)
  assert.equal(result.bucket.byToken.dev.calls, 102)
  assert.equal(result.bucket.fetchedAt, 12345)
  assert.equal(result.recent.length, 102)
  assert.equal(result.recent[0].id, "102")
  assert.equal(new Set(result.recent.map((item) => item.id)).size, 102)
})

test("syncDay marks partial results at log, page and window limits and propagates non-limit errors", async () => {
  const baseStart = Date.UTC(2026, 0, 2) / 1000
  const item = (id) => ({
    id,
    created_at: baseStart + 5,
    type: 2,
    model_name: "m",
    token_name: "t",
    quota: 500000,
    prompt_tokens: 1,
    completion_tokens: 1,
  })

  const limitedLogs = await syncDay({
    client: { async listLogs() { return { items: [item(1), item(2), item(3)], total: 3 } } },
    date: "2026-01-02",
    timezone: "UTC",
    maxLogs: 2,
  })
  assert.equal(limitedLogs.bucket.calls, 2)
  assert.equal(limitedLogs.bucket.partial, true)

  let windowCalls = 0
  const limitedWindows = await syncDay({
    client: {
      async listLogs() {
        windowCalls += 1
        throw new PackyError("时间范围超过限制", { kind: "upstream", status: 400 })
      },
    },
    date: "2026-01-02",
    timezone: "UTC",
    maxWindows: 1,
  })
  assert.equal(windowCalls, 1)
  assert.equal(limitedWindows.bucket.calls, 0)
  assert.equal(limitedWindows.bucket.partial, true)

  let pageCalls = 0
  const limitedPages = await syncDay({
    client: {
      async listLogs({ start }) {
        pageCalls += 1
        return {
          items: Array.from({ length: 100 }, (_, index) => item(`${pageCalls}-${index}-${start}`)),
        }
      },
    },
    date: "2026-01-02",
    timezone: "UTC",
    maxPages: 1,
  })
  assert.equal(pageCalls, 1)
  assert.equal(limitedPages.bucket.calls, 100)
  assert.equal(limitedPages.bucket.partial, true)

  await assert.rejects(
    syncDay({
      client: { async listLogs() { throw new PackyError("网络错误", { kind: "server", status: 500 }) } },
      date: "2026-01-02",
      timezone: "UTC",
    }),
    /网络错误/,
  )

  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    syncDay({
      client: { async listLogs() { throw new Error("should not be called") } },
      date: "2026-01-02",
      timezone: "UTC",
      signal: controller.signal,
    }),
    (error) => error.name === "AbortError",
  )
})

test("mergeRecent deduplicates by id, keeps the latest entry and caps the list", () => {
  const merged = mergeRecent(
    [{ id: "1", createdAtMs: 100, model: "old-1" }, { id: "2", createdAtMs: 300, model: "old-2" }],
    [{ id: "2", createdAtMs: 200, model: "new-2" }, { id: "3", createdAtMs: 400, model: "new-3" }, { id: "4", createdAtMs: 50, model: "new-4" }],
    2,
  )
  assert.deepEqual(merged.map((item) => item.id), ["3", "2"])
  assert.equal(merged[1].model, "new-2")
  assert.deepEqual(mergeRecent(null, null), [])
})

test("buildOverview aggregates buckets, tokens, missing dates, warnings and transient buckets", () => {
  const group = (calls, quota, prompt, completion, read = 0, write = 0, samples = 0) => ({
    calls, quota, promptTokens: prompt, completionTokens: completion,
    cacheReadTokens: read, cacheWriteTokens: write, cacheSamples: samples,
  })
  const cache = {
    days: {
      "2026-01-01": {
        fetchedAt: 111,
        partial: false,
        calls: 3,
        quota: 1_500_000,
        promptTokens: 110,
        completionTokens: 55,
        cacheReadTokens: 10,
        cacheWriteTokens: 5,
        cacheSamples: 1,
        byModel: {
          claude: group(2, 1_000_000, 100, 50, 10, 5, 1),
          gpt: group(1, 500_000, 10, 5),
        },
        byToken: {
          dev: group(2, 1_000_000, 100, 50, 10, 5, 1),
          未命名令牌: group(1, 500_000, 10, 5),
        },
      },
      "2026-01-02": {
        fetchedAt: 222,
        partial: true,
        calls: 1,
        quota: 500_000,
        promptTokens: 20,
        completionTokens: 10,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheSamples: 1,
        byModel: { claude: group(1, 500_000, 20, 10, 0, 0, 1) },
        byToken: { dev: group(1, 500_000, 20, 10, 0, 0, 1) },
      },
    },
    recent: [
      { id: "a", time: "2026-01-01T00:00:00.000Z", model: "claude", tokenName: "dev", quotaUsd: 1, promptTokens: 1, completionTokens: 1 },
    ],
    updatedAt: 999,
  }
  const overview = buildOverview({
    cache,
    dates: ["2026-01-01", "2026-01-02", "2026-01-03"],
    rangeDays: 3,
    timezone: "UTC",
  })
  assert.equal(overview.range.startDate, "2026-01-01")
  assert.equal(overview.range.endDate, "2026-01-03")
  assert.equal(overview.totals.calls, 4)
  assert.equal(overview.totals.quotaUsd, 4)
  assert.equal(overview.totals.promptTokens, 130)
  assert.equal(overview.totals.completionTokens, 65)
  assert.equal(overview.totals.cacheReadTokens, 10)
  assert.equal(overview.totals.cacheWriteTokens, 5)
  assert.equal(overview.totals.cacheTokens, 15)
  assert.equal(overview.totals.cacheSamples, 2)
  assert.equal(overview.totals.avgCostUsd, 1)
  assert.equal(overview.byModel[0].model, "claude")
  assert.equal(overview.byModel[0].calls, 3)
  assert.equal(overview.byModel[0].quotaUsd, 3)
  assert.ok(Math.abs(overview.byModel[0].share - 0.75) < 1e-9)
  assert.equal(overview.byModel[1].model, "gpt")
  assert.equal(overview.byToken[0].tokenName, "dev")
  assert.equal(overview.byToken.length, 2)
  assert.equal(overview.daily.length, 3)
  assert.equal(overview.daily[0].fetchedAt, 111)
  assert.equal(overview.daily[1].partial, true)
  assert.equal(overview.daily[2].missing, true)
  assert.equal(overview.daily[2].partial, true)
  assert.equal(overview.recent.length, 1)
  assert.equal(overview.updatedAt, 999)
  assert.equal(overview.partial, true)
  assert.deepEqual(overview.warnings, [])

  const withWarning = buildOverview({
    cache: { ...cache, days: {} },
    dates: ["2026-01-03"],
    rangeDays: 1,
    timezone: "UTC",
    transientBuckets: new Map([["2026-01-03", {
      ...cache.days["2026-01-02"],
      partial: false,
      partialOverride: false,
      calls: 1,
      quota: 250_000,
    }]]),
    warnings: [{ scope: "logs", date: "2026-01-03", message: "failed", at: 5 }],
  })
  assert.equal(withWarning.totals.calls, 1)
  assert.equal(withWarning.totals.quotaUsd, 0.5)
  assert.equal(withWarning.daily[0].missing, false)
  assert.equal(withWarning.partial, true)
  assert.equal(withWarning.warnings.length, 1)
})

test("createLedger refreshes balances, applies TTLs, replaces forced buckets, preserves failed data and isolates cache secrets", async (t) => {
  const dir = await makeTempDir(t)
  const store = createStore(dir)
  const draft = { consoleBase: "https://console.test", userId: "42", systemToken: "ledger-system-token-xyz" }
  const account = await store.saveAccount(draft)
  const state = { selfCalls: 0, logCalls: 0, failSelf: false, failLogs: false, balance: 12.5 }
  const client = {
    async getSelf() {
      state.selfCalls += 1
      if (state.failSelf) throw new PackyError("余额查询失败", { kind: "server", status: 500 })
      return { group: "default", balanceUsd: state.balance, usedUsd: 3.5, requestCount: 7 }
    },
    async listLogs({ start, page }) {
      state.logCalls += 1
      if (state.failLogs) throw new PackyError("日志查询失败", { kind: "server", status: 500 })
      if (page > 1) return { items: [], total: 1 }
      const date = new Date(start * 1000).toISOString().slice(0, 10)
      return {
        items: [{
          id: `${date}-${start}-1`,
          created_at: start + 10,
          type: 2,
          model_name: date === "2026-01-05" ? "claude-model" : "gpt-model",
          token_name: "dev",
          quota: 500000,
          prompt_tokens: 100,
          completion_tokens: 50,
        }],
        total: 1,
      }
    },
  }
  let clock = Date.parse("2026-01-05T10:00:00Z")
  const ledger = createLedger({
    store,
    account,
    timezone: "UTC",
    retentionDays: 90,
    now: () => clock,
    client,
  })

  const first = await ledger.overview({ rangeDays: 1 })
  assert.equal(first.account.balanceUsd, 12.5)
  assert.equal(first.account.userId, "42")
  assert.equal(first.account.group, "default")
  assert.equal(first.accountStale, false)
  assert.equal(first.totals.calls, 1)
  assert.equal(first.totals.quotaUsd, 1)
  assert.equal(first.byModel[0].model, "claude-model")
  assert.equal(first.daily[0].date, "2026-01-05")
  assert.equal(first.partial, false)
  assert.equal(state.selfCalls, 1)
  assert.equal(state.logCalls, 1)

  const cachedText = await readFile(join(dir, CACHE_FILE), "utf8")
  assert.equal(cachedText.includes("ledger-system-token-xyz"), false)
  assert.equal(cachedText.includes("systemToken"), false)

  state.balance = 13
  clock += 1000
  const second = await ledger.overview({ rangeDays: 1 })
  assert.equal(state.selfCalls, 1)
  assert.equal(state.logCalls, 1)
  assert.equal(second.account.balanceUsd, 12.5)

  const forced = await ledger.overview({ rangeDays: 1, force: true })
  assert.equal(state.logCalls, 2)
  assert.equal(state.selfCalls, 2)
  assert.equal(forced.account.balanceUsd, 13)
  assert.equal(forced.totals.calls, 1)

  clock += 61_000
  await ledger.overview({ rangeDays: 1 })
  assert.equal(state.logCalls, 2)
  assert.equal(state.selfCalls, 2)

  clock += 5 * 60 * 1000
  await ledger.overview({ rangeDays: 1 })
  assert.equal(state.logCalls, 3)
  assert.equal(state.selfCalls, 3)

  state.failLogs = true
  const degraded = await ledger.overview({ rangeDays: 1, force: true })
  assert.equal(state.logCalls, 4)
  assert.equal(state.selfCalls, 4)
  assert.equal(degraded.partial, true)
  assert.equal(degraded.totals.calls, 1)
  assert.equal(degraded.byModel[0].model, "claude-model")
  assert.equal(degraded.warnings.length, 1)
  assert.equal(degraded.warnings[0].scope, "logs")
  assert.equal(degraded.warnings[0].date, "2026-01-05")
  assert.equal(degraded.account.balanceUsd, 13)

  state.failLogs = false
  const week = await ledger.overview({ rangeDays: 7 })
  assert.equal(state.logCalls, 10)
  assert.equal(week.daily.length, 7)
  assert.equal(week.totals.calls, 7)
  assert.equal(week.totals.quotaUsd, 7)
  assert.equal(week.daily[6].date, "2026-01-05")
  const claude = week.byModel.find((item) => item.model === "claude-model")
  const gpt = week.byModel.find((item) => item.model === "gpt-model")
  assert.equal(claude.calls, 1)
  assert.equal(gpt.calls, 6)
  assert.equal(week.partial, false)

  state.failSelf = true
  clock += 5 * 60 * 1000 + 1000
  const stale = await ledger.overview({ rangeDays: 1 })
  assert.equal(stale.accountStale, true)
  assert.equal(stale.partial, true)
  assert.equal(stale.account.userId, "42")
  assert.equal(stale.account.balanceUsd, 13)
  assert.equal(stale.warnings.length, 1)
  assert.equal(stale.warnings[0].scope, "account")
  assert.equal(stale.totals.calls, 1)

  ledger.abort()
  await ledger.flush()
  await assert.rejects(ledger.overview({ rangeDays: 1 }), (error) => error.name === "AbortError")
})

test("createLedger coalesces concurrent same-range overview calls", async (t) => {
  const dir = await makeTempDir(t)
  const store = createStore(dir)
  const account = await store.saveAccount({ consoleBase: "https://console.test", userId: "7", systemToken: "coalesce-secret" })
  const gate = deferred()
  let selfCalls = 0
  let logCalls = 0
  const client = {
    async getSelf() {
      selfCalls += 1
      await gate.promise
      return { group: "default", balanceUsd: 5, usedUsd: 1, requestCount: 2 }
    },
    async listLogs() {
      logCalls += 1
      return { items: [], total: 0 }
    },
  }
  const ledger = createLedger({
    store,
    account,
    timezone: "UTC",
    now: () => Date.parse("2026-01-05T10:00:00Z"),
    client,
  })
  const first = ledger.overview({ rangeDays: 1 })
  const second = ledger.overview({ rangeDays: 1 })
  gate.resolve()
  const [left, right] = await Promise.all([first, second])
  assert.equal(selfCalls, 1)
  assert.equal(logCalls, 1)
  assert.equal(left.totals.calls, 0)
  assert.equal(right.account.balanceUsd, 5)
  ledger.abort()
  await ledger.flush()
})

test("createLedger persists a 429 cooldown across restarts, serves cached data and resumes after expiry", async (t) => {
  const dir = await makeTempDir(t)
  const store = createStore(dir)
  const account = await store.saveAccount({ consoleBase: "https://console.test", userId: "42", systemToken: "ledger-system-token-xyz" })
  const state = { selfCalls: 0, logCalls: 0, selfMode: "ok", balance: 12.5 }
  const client = {
    async getSelf() {
      state.selfCalls += 1
      if (state.selfMode === "rate") {
        throw new PackyError("HTTP 429", { kind: "rate_limit", status: 429, retryAfterMs: 1000 })
      }
      return { group: "default", balanceUsd: state.balance, usedUsd: 3.5, requestCount: 7 }
    },
    async listLogs({ start, page }) {
      state.logCalls += 1
      if (page > 1) return { items: [], total: 1 }
      const date = new Date(start * 1000).toISOString().slice(0, 10)
      return {
        items: [{
          id: `${date}-${start}-1`,
          created_at: start + 10,
          type: 2,
          model_name: "claude-model",
          token_name: "dev",
          quota: 500000,
          prompt_tokens: 100,
          completion_tokens: 50,
        }],
        total: 1,
      }
    },
  }
  let clock = Date.parse("2026-01-05T10:00:00Z")
  const ledgerOptions = {
    store,
    account,
    timezone: "UTC",
    now: () => clock,
    client,
    concurrency: 1,
    todayTtlMs: 60_000,
    pastTtlMs: 60_000,
    accountTtlMs: 60_000,
    minForceIntervalMs: 0,
    rateLimitCooldownMs: 60_000,
  }
  const ledger = createLedger(ledgerOptions)
  const first = await ledger.overview({ rangeDays: 1 })
  assert.equal(first.partial, false)
  assert.equal(first.totals.calls, 1)
  assert.equal(first.account.balanceUsd, 12.5)
  assert.equal(state.selfCalls, 1)
  assert.equal(state.logCalls, 1)

  clock += 61_000
  state.selfMode = "rate"
  const limited = await ledger.overview({ rangeDays: 1, force: true })
  assert.equal(state.selfCalls, 2)
  assert.equal(state.logCalls, 1)
  assert.equal(limited.partial, true)
  assert.equal(limited.accountStale, true)
  assert.equal(limited.account.balanceUsd, 12.5)
  assert.equal(limited.totals.calls, 1)
  assert.equal(limited.updatedAt, first.updatedAt)
  assert.ok(limited.warnings.some((warning) => warning.scope === "account" && /HTTP 429/.test(warning.message)))
  assert.ok(limited.warnings.some((warning) => warning.scope === "logs" && /HTTP 429/.test(warning.message)))
  const cached = await store.loadCache(account.fingerprint, "UTC")
  assert.ok(cached.rateLimitedUntil > clock)
  ledger.abort()
  await ledger.flush()

  const reopened = createLedger(ledgerOptions)
  const fromDisk = await reopened.overview({ rangeDays: 1, cacheOnly: true })
  assert.equal(state.selfCalls, 2)
  assert.equal(state.logCalls, 1)
  assert.equal(fromDisk.account.balanceUsd, 12.5)
  assert.equal(fromDisk.totals.calls, 1)
  assert.ok(fromDisk.warnings.some((warning) => warning.scope === "sync" && /HTTP 429/.test(warning.message)))

  const blocked = await reopened.overview({ rangeDays: 1, force: true })
  assert.equal(state.selfCalls, 2)
  assert.equal(state.logCalls, 1)
  assert.equal(blocked.account.balanceUsd, 12.5)
  assert.equal(blocked.totals.calls, 1)
  assert.equal(blocked.partial, true)

  clock += 60_000
  state.selfMode = "ok"
  state.balance = 13.5
  const recovered = await reopened.overview({ rangeDays: 1, force: true })
  assert.equal(state.selfCalls, 3)
  assert.equal(state.logCalls, 2)
  assert.equal(recovered.partial, false)
  assert.equal(recovered.accountStale, false)
  assert.equal(recovered.account.balanceUsd, 13.5)
  reopened.abort()
  await reopened.flush()
})
