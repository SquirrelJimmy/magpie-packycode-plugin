import test from "node:test"
import assert from "node:assert/strict"
import {
  PackyError,
  classifyResponse,
  createConsoleClient,
  createRequestGate,
  fetchJsonWithRetry,
  fetchTokenUsage,
  parseRetryAfterMs,
  parseTokenUsagePayload,
  sleep,
} from "../src/packy-client.mjs"
import { jsonResponse } from "./helpers.mjs"

function textResponse(status, text, headers = {}) {
  return new Response(text, { status, headers })
}

test("classifyResponse distinguishes rate limits, auth failures, challenges, server errors and parse errors", () => {
  assert.throws(
    () => classifyResponse({
      status: 429,
      headers: new Headers({ "retry-after": "2" }),
      text: "",
      nowMs: 0,
    }),
    (error) => error instanceof PackyError && error.kind === "rate_limit" && error.retryAfterMs === 2000,
  )

  assert.throws(
    () => classifyResponse({
      status: 401,
      headers: new Headers({ "content-type": "text/html" }),
      text: "<!doctype html><title>Just a moment</title>",
      authMessage: "认证失败",
    }),
    (error) => error instanceof PackyError && error.kind === "challenge" && error.status === 401,
  )

  assert.throws(
    () => classifyResponse({
      status: 403,
      headers: new Headers({ "content-type": "application/json" }),
      text: JSON.stringify({ message: "无权进行此操作" }),
      authMessage: "认证失败",
    }),
    (error) => error instanceof PackyError && error.kind === "auth" && /认证失败/.test(error.message),
  )

  assert.throws(
    () => classifyResponse({
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      text: JSON.stringify({ success: false, message: "access token 无效" }),
    }),
    (error) => error instanceof PackyError && error.kind === "auth",
  )

  assert.throws(
    () => classifyResponse({
      status: 503,
      headers: new Headers({ "content-type": "application/json" }),
      text: JSON.stringify({ message: "maintenance" }),
    }),
    (error) => error instanceof PackyError && error.kind === "server" && error.status === 503,
  )

  assert.throws(
    () => classifyResponse({
      status: 200,
      headers: new Headers({ "content-type": "text/plain" }),
      text: "not-json",
    }),
    (error) => error instanceof PackyError && error.kind === "parse",
  )

  const payload = classifyResponse({
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    text: JSON.stringify({ success: true, data: { quota: 10 } }),
  })
  assert.equal(payload.data.quota, 10)
})

test("fetchJsonWithRetry retries transient errors and never retries 429 or auth failures", async () => {
  const sleeps = []
  let attempts = 0
  const flakyFetch = async () => {
    attempts += 1
    if (attempts === 1) return jsonResponse(500, { message: "temporary" })
    return jsonResponse(200, { success: true, data: { ok: true } })
  }
  const result = await fetchJsonWithRetry({
    url: "https://console.test/api/user/self",
    headers: {},
    fetchImpl: flakyFetch,
    sleepImpl: async (ms) => sleeps.push(ms),
    maxRetries: 1,
    retryDelays: [123],
  })
  assert.equal(result.data.ok, true)
  assert.equal(attempts, 2)
  assert.deepEqual(sleeps, [123])

  let authAttempts = 0
  await assert.rejects(
    fetchJsonWithRetry({
      url: "https://console.test/api/user/self",
      headers: {},
      fetchImpl: async () => {
        authAttempts += 1
        return jsonResponse(401, { message: "invalid" })
      },
      sleepImpl: async () => {
        throw new Error("must not sleep on auth failures")
      },
      maxRetries: 3,
    }),
    (error) => error.kind === "auth",
  )
  assert.equal(authAttempts, 1)

  let limitedAttempts = 0
  const limitedSleeps = []
  await assert.rejects(
    fetchJsonWithRetry({
      url: "https://console.test/api/user/self",
      headers: {},
      fetchImpl: async () => {
        limitedAttempts += 1
        return jsonResponse(429, {}, { "retry-after": "60" })
      },
      sleepImpl: async (ms) => limitedSleeps.push(ms),
      maxRetries: 2,
      maxRetryAfterMs: 5000,
    }),
    (error) => error.kind === "rate_limit" && error.retryAfterMs === 60000,
  )
  assert.equal(limitedAttempts, 1)
  assert.deepEqual(limitedSleeps, [])

  let retryAfterAttempts = 0
  const retryAfterSleeps = []
  await assert.rejects(
    fetchJsonWithRetry({
      url: "https://console.test/api/user/self",
      headers: {},
      fetchImpl: async () => {
        retryAfterAttempts += 1
        return jsonResponse(429, {}, { "retry-after": "2" })
      },
      sleepImpl: async (ms) => retryAfterSleeps.push(ms),
      maxRetries: 1,
      maxRetryAfterMs: 5000,
    }),
    (error) => error.kind === "rate_limit" && error.retryAfterMs === 2000,
  )
  assert.equal(retryAfterAttempts, 1)
  assert.deepEqual(retryAfterSleeps, [])
})

test("fetchJsonWithRetry respects an aborted signal without issuing a request", async () => {
  let called = false
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    fetchJsonWithRetry({
      url: "https://console.test/api/user/self",
      headers: {},
      signal: controller.signal,
      fetchImpl: async () => {
        called = true
        return jsonResponse(200, { success: true })
      },
    }),
    (error) => error.name === "AbortError",
  )
  assert.equal(called, false)
})

test("console client sends PackyCode auth headers and parses account and logs", async () => {
  const requests = []
  const fakeFetch = async (url, init) => {
    requests.push({ url: String(url), init })
    const parsed = new URL(url)
    if (parsed.pathname === "/api/user/self") {
      return jsonResponse(200, {
        success: true,
        data: { quota: 1_000_000, used_quota: 250_000, group: "pro", request_count: 12 },
      })
    }
    if (parsed.pathname === "/api/log/self") {
      return jsonResponse(200, {
        success: true,
        data: {
          total: 3,
          items: [
            { id: 1, type: 2, model_name: "claude-sonnet" },
            { id: 2, type: 1, model_name: "ignored" },
            { id: 3, model_name: "no-type" },
          ],
        },
      })
    }
    throw new Error(`unexpected URL ${url}`)
  }
  const client = createConsoleClient({
    consoleBase: "https://console.test/",
    userId: "42",
    systemToken: "sys-secret",
    fetchImpl: fakeFetch,
    sleepImpl: async () => {},
  })
  const self = await client.getSelf()
  assert.deepEqual(self, { group: "pro", balanceUsd: 2, usedUsd: 0.5, requestCount: 12 })

  const logs = await client.listLogs({ start: 100, end: 200, page: 2, pageSize: 100 })
  assert.deepEqual(logs, {
    items: [{ id: 1, type: 2, model_name: "claude-sonnet" }, { id: 3, model_name: "no-type" }],
    total: 3,
  })

  const logUrl = new URL(requests[1].url)
  assert.equal(requests[1].init.headers.authorization, "Bearer sys-secret")
  assert.equal(requests[1].init.headers["new-api-user"], "42")
  assert.equal(logUrl.searchParams.get("type"), "2")
  assert.equal(logUrl.searchParams.get("start_timestamp"), "100")
  assert.equal(logUrl.searchParams.get("end_timestamp"), "200")
  assert.equal(logUrl.searchParams.get("p"), "2")
  assert.equal(logUrl.searchParams.get("page_size"), "100")

  await assert.rejects(
    client.listLogs({ start: 200, end: 100, page: 1 }),
    (error) => error.kind === "config",
  )
  assert.throws(
    () => createConsoleClient({
      consoleBase: "https://console.test",
      userId: "not-a-number",
      systemToken: "sys-secret",
    }),
    (error) => error.kind === "config",
  )
})

test("token usage parser accepts snake_case, camelCase and unlimited tokens", () => {
  const parsed = parseTokenUsagePayload({
    success: true,
    data: {
      token_name: "dev-key",
      total_granted: "1000000",
      total_available: "750000",
      total_used: 250000,
      expires_at: 1767225600,
    },
  })
  assert.deepEqual(parsed, {
    name: "dev-key",
    unlimited: false,
    totalGranted: 1_000_000,
    totalAvailable: 750_000,
    totalUsed: 250_000,
    expiresAt: "2026-01-01T00:00:00.000Z",
  })

  const derived = parseTokenUsagePayload({
    data: { name: "derived", total_granted: 500, total_available: 300 },
  })
  assert.equal(derived.totalUsed, 200)

  const unlimited = parseTokenUsagePayload({
    data: { name: "unlimited", unlimited_quota: true, total_available: 0 },
  })
  assert.equal(unlimited.unlimited, true)

  assert.throws(
    () => parseTokenUsagePayload({ data: { name: "broken" } }),
    (error) => error instanceof PackyError && error.kind === "parse",
  )
})

test("fetchTokenUsage calls /api/usage/token/ with the API key and never leaks it in errors", async () => {
  const requests = []
  const parsed = await fetchTokenUsage({
    apiKey: "sk-usage-secret",
    consoleBase: "https://console.test/",
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), init })
      if (String(url).includes("fail.example")) return jsonResponse(401, { message: "invalid" })
      return jsonResponse(200, {
        success: true,
        data: { name: "dev", total_granted: 500000, total_available: 250000, total_used: 250000 },
      })
    },
    sleepImpl: async () => {},
  })
  assert.equal(requests[0].url, "https://console.test/api/usage/token/")
  assert.equal(requests[0].init.headers.authorization, "Bearer sk-usage-secret")
  assert.equal(parsed.totalAvailable, 250000)

  await assert.rejects(fetchTokenUsage({ apiKey: "", consoleBase: "https://console.test" }), (error) => error.kind === "config")
  await assert.rejects(
    fetchTokenUsage({
      apiKey: "sk-bad-secret",
      consoleBase: "https://console.test",
      fetchImpl: async () => jsonResponse(401, { message: "invalid" }),
      sleepImpl: async () => {},
    }),
    (error) => error.kind === "auth" && !error.message.includes("sk-bad-secret"),
  )
})

test("parseRetryAfterMs handles seconds, HTTP dates and garbage", () => {
  assert.equal(parseRetryAfterMs("3"), 3000)
  assert.equal(parseRetryAfterMs("", 0), null)
  assert.equal(parseRetryAfterMs("not-a-date", 0), null)
  const now = Date.parse("2026-01-02T00:00:00.000Z")
  assert.equal(parseRetryAfterMs("Fri, 02 Jan 2026 00:00:05 GMT", now), 5000)
  assert.equal(parseRetryAfterMs("Thu, 01 Jan 2026 00:00:00 GMT", now), 0)
})

test("sleep resolves after its delay and rejects immediately when aborted", async () => {
  await sleep(1)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(sleep(50, controller.signal), (error) => error.name === "AbortError")
})

test("createRequestGate serializes concurrent tasks, spaces them and fails fast during 429 cooldown", async () => {
  let clock = 1000
  let active = 0
  let maxActive = 0
  const sleeps = []
  const gate = createRequestGate({
    now: () => clock,
    minIntervalMs: 500,
    rateLimitCooldownMs: 60_000,
    sleepImpl: async (ms) => {
      sleeps.push(ms)
      clock += ms
    },
  })
  async function runTask(mode) {
    active += 1
    maxActive = Math.max(maxActive, active)
    await Promise.resolve()
    active -= 1
    if (mode === "limit") {
      clock += 100
      throw new PackyError("HTTP 429", { kind: "rate_limit", status: 429, retryAfterMs: 1000 })
    }
    return clock
  }
  const first = gate.schedule(() => runTask("ok"))
  const second = gate.schedule(() => runTask("ok"))
  const third = gate.schedule(() => runTask("limit"))
  assert.equal(await first, 1000)
  assert.equal(await second, 1500)
  await assert.rejects(third, (error) => error.kind === "rate_limit")
  assert.equal(maxActive, 1)
  assert.deepEqual(sleeps, [500, 500])

  const beforeCooldown = clock
  let calledDuringCooldown = false
  await assert.rejects(
    gate.schedule(() => {
      calledDuringCooldown = true
    }),
    (error) => error.kind === "rate_limit" && error.status === 429 && /HTTP 429/.test(error.message),
  )
  assert.equal(calledDuringCooldown, false)
  assert.equal(clock, beforeCooldown)

  clock += 60_000
  assert.equal(await gate.schedule(() => runTask("ok")), clock)
})
