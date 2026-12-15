import test from "node:test"
import assert from "node:assert/strict"
import { readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { createUsageService } from "../src/server.mjs"
import { ACCOUNT_FILE, CACHE_FILE } from "../src/store.mjs"
import { apiRequest, httpRequest, jsonResponse, makeTempDir } from "./helpers.mjs"

const TEST_ENV = {
  PACKYCODE_TEST_MODE: "1",
  PACKYCODE_TEST_CONSOLE_BASE: "https://console.test",
  PACKYCODE_TEST_INFERENCE_BASE: "https://relay.test/v1",
}
const TEST_OPTIONS = { port: 4123, retentionDays: 30, timezone: "UTC" }
const FIXED_CLOCK = Date.parse("2026-01-05T10:00:00Z")

function makeFetch(state) {
  return async function fetchImpl(url) {
    const parsed = new URL(url)
    assert.equal(parsed.hostname, "console.test")
    if (parsed.pathname === "/api/user/self") {
      state.selfCalls += 1
      if (state.selfMode === "auth") {
        return jsonResponse(401, { success: false, message: "无权进行此操作，access token 无效" })
      }
      if (state.selfMode === "challenge") {
        return new Response("<html><body>Just a moment...</body></html>", {
          status: 403,
          headers: { "content-type": "text/html; charset=utf-8" },
        })
      }
      if (state.selfMode === "rate") {
        return jsonResponse(429, { success: false, message: "too many requests" }, { "retry-after": "1" })
      }
      return jsonResponse(200, {
        success: true,
        data: { group: "vip", quota: 5_000_000, used_quota: 1_000_000, request_count: 12 },
      })
    }
    if (parsed.pathname === "/api/log/self") {
      state.logCalls += 1
      if (state.logMode === "server") {
        return jsonResponse(503, { success: false, message: "日志服务暂不可用" })
      }
      const start = Number(parsed.searchParams.get("start_timestamp"))
      const date = new Date(start * 1000).toISOString().slice(0, 10)
      return jsonResponse(200, {
        success: true,
        data: {
          items: [{
            id: `${date}-1`,
            created_at: start + 10,
            type: 2,
            model_name: date === "2026-01-05" ? "claude-sonnet-4" : "gpt-5",
            token_name: "dev",
            quota: 500000,
            prompt_tokens: 100,
            completion_tokens: 50,
            other: JSON.stringify({ usage: { cache_read_input_tokens: 10 } }),
          }],
          total: 1,
        },
      })
    }
    throw new Error(`unexpected upstream request: ${url}`)
  }
}

test("usage service enforces boundaries, validates account input and serves ledger APIs", async (t) => {
  const dir = await makeTempDir(t)
  const state = { selfMode: "ok", logMode: "ok", selfCalls: 0, logCalls: 0 }
  let clock = FIXED_CLOCK
  const service = createUsageService({
    options: TEST_OPTIONS,
    env: TEST_ENV,
    configDir: dir,
    fetchImpl: makeFetch(state),
    sleepImpl: async () => {},
    now: () => clock,
    listenPortOverride: 0,
  })
  const started = await service.start()
  t.after(() => service.stop())
  assert.equal(started.started, true)
  const port = started.port
  const { token } = service.getInfo()
  assert.match(token, /^[0-9a-f]{64}$/)
  assert.equal(service.getInfo().port, port)
  assert.equal(service.getInfo().started, true)
  assert.equal(service.getInfo().consoleBase, "https://console.test")
  assert.equal(service.getInfo().timezone, "UTC")

  const page = await httpRequest(port, "/")
  assert.equal(page.status, 200)
  assert.equal(page.text.includes(token), true)
  assert.equal(page.text.includes("__PACKY_TOKEN__"), false)
  assert.match(page.headers["content-type"], /^text\/html/)
  const csp = String(page.headers["content-security-policy"])
  assert.match(csp, /^default-src 'none'/)
  assert.match(csp, /frame-ancestors 'self' wails: \*/)
  assert.ok(csp.includes("script-src 'self' http://127.0.0.1:" + port + " http://localhost:" + port))
  assert.ok(csp.includes("connect-src 'self' http://127.0.0.1:" + port + " http://localhost:" + port))
  assert.equal(page.headers["x-content-type-options"], "nosniff")
  assert.equal(page.headers["referrer-policy"], "no-referrer")
  assert.equal(page.headers["cache-control"], "no-store")

  const index = await httpRequest(port, "/index.html")
  assert.equal(index.status, 200)
  assert.equal(index.text.includes(token), true)
  const appJs = await httpRequest(port, "/app.js")
  assert.equal(appJs.status, 200)
  assert.match(appJs.headers["content-type"], /^text\/javascript/)
  assert.equal(appJs.text.includes("X-Packy-Token"), true)
  assert.equal((await httpRequest(port, "/app.css")).status, 200)
  const icon = await httpRequest(port, "/icon.svg")
  assert.equal(icon.status, 200)
  assert.match(icon.headers["content-type"], /^image\/svg\+xml/)
  assert.equal((await httpRequest(port, "/..%2fpackage.json")).status, 404)
  const wrongStaticMethod = await httpRequest(port, "/", { method: "POST" })
  assert.equal(wrongStaticMethod.status, 405)
  assert.equal(wrongStaticMethod.headers.allow, "GET")

  assert.equal((await apiRequest(port, null, "/api/bootstrap")).status, 401)
  assert.equal((await apiRequest(port, "wrong-token", "/api/bootstrap")).status, 401)
  const wrongBootstrapMethod = await apiRequest(port, token, "/api/bootstrap", { method: "POST" })
  assert.equal(wrongBootstrapMethod.status, 405)
  assert.equal(wrongBootstrapMethod.headers.allow, "GET")
  const unknownApi = await apiRequest(port, token, "/api/not-real")
  assert.equal(unknownApi.status, 404)
  assert.equal(unknownApi.json.code, "not_found")

  const badHost = await apiRequest(port, token, "/api/bootstrap", { headers: { host: "evil.test" } })
  assert.equal(badHost.status, 403)
  assert.equal(badHost.text, "Forbidden host")
  const badOrigin = await apiRequest(port, token, "/api/bootstrap", { headers: { origin: "https://evil.test" } })
  assert.equal(badOrigin.status, 403)
  assert.equal(badOrigin.json.code, "forbidden_origin")
  const loopbackOrigin = await apiRequest(port, token, "/api/bootstrap", { headers: { origin: `http://127.0.0.1:${port}` } })
  assert.equal(loopbackOrigin.status, 200)
  assert.equal(loopbackOrigin.headers["access-control-allow-origin"], `http://127.0.0.1:${port}`)
  const opaqueOrigin = await apiRequest(port, token, "/api/bootstrap", { headers: { origin: "null" } })
  assert.equal(opaqueOrigin.status, 200)
  assert.equal(opaqueOrigin.headers["access-control-allow-origin"], "null")
  assert.equal(opaqueOrigin.headers.vary, "Origin")
  const opaquePage = await httpRequest(port, "/", { headers: { origin: "null" } })
  assert.equal(opaquePage.status, 200)
  assert.equal(opaquePage.text.includes(token), true)
  assert.equal(opaquePage.headers["access-control-allow-origin"], undefined)
  const opaqueAsset = await httpRequest(port, "/app.js", { headers: { origin: "null" } })
  assert.equal(opaqueAsset.status, 200)
  assert.equal(opaqueAsset.headers["access-control-allow-origin"], undefined)
  const unauthenticatedOpaque = await apiRequest(port, null, "/api/bootstrap", { headers: { origin: "null" } })
  assert.equal(unauthenticatedOpaque.status, 401)
  assert.equal(unauthenticatedOpaque.headers["access-control-allow-origin"], "null")
  const preflightGet = await httpRequest(port, "/api/bootstrap", {
    method: "OPTIONS",
    headers: {
      origin: "null",
      "access-control-request-method": "GET",
      "access-control-request-headers": "x-packy-token",
    },
  })
  assert.equal(preflightGet.status, 204)
  assert.equal(preflightGet.headers["access-control-allow-origin"], "null")
  assert.equal(preflightGet.headers["access-control-allow-methods"], "GET, POST, PUT, DELETE")
  assert.equal(preflightGet.headers["access-control-allow-headers"], "X-Packy-Token, Content-Type")
  assert.equal(preflightGet.headers.vary, "Origin")
  const preflightPut = await httpRequest(port, "/api/account", {
    method: "OPTIONS",
    headers: {
      origin: "null",
      "access-control-request-method": "PUT",
      "access-control-request-headers": "content-type, x-packy-token",
    },
  })
  assert.equal(preflightPut.status, 204)
  assert.equal(preflightPut.headers["access-control-allow-methods"].includes("PUT"), true)
  const badPreflight = await httpRequest(port, "/api/bootstrap", {
    method: "OPTIONS",
    headers: { origin: "https://evil.test", "access-control-request-method": "GET" },
  })
  assert.equal(badPreflight.status, 403)
  assert.equal(badPreflight.json.code, "forbidden_origin")
  assert.equal(badPreflight.headers["access-control-allow-origin"], undefined)
  assert.equal((await httpRequest(port, "/api/bootstrap", { method: "OPTIONS" })).status, 405)
  assert.equal((await apiRequest(port, token, "/api/bootstrap", { headers: { host: `localhost:${port}` } })).status, 200)

  const before = await apiRequest(port, token, "/api/bootstrap")
  assert.equal(before.status, 200)
  assert.deepEqual(before.json, {
    configured: false,
    account: null,
    consoleBase: "https://console.test",
    options: { port, retentionDays: 30, timezone: "UTC" },
    ranges: [1, 7, 30],
    version: "0.1.0",
  })

  assert.equal((await apiRequest(port, token, "/api/overview?range=1")).json.code, "not_configured")
  assert.equal((await apiRequest(port, token, "/api/overview?range=1")).status, 409)
  const badRange = await apiRequest(port, token, "/api/overview?range=5")
  assert.equal(badRange.status, 400)
  assert.equal(badRange.json.code, "invalid_range")
  assert.equal((await apiRequest(port, token, "/api/sync", { method: "POST", body: { rangeDays: 1 } })).status, 409)
  assert.equal((await apiRequest(port, token, "/api/account")).status, 405)

  const secret = "server-test-system-token-abc123"
  const validBody = { userId: "42", systemToken: secret }
  const badContentType = await apiRequest(port, token, "/api/account", {
    method: "PUT",
    headers: { "content-type": "text/plain" },
    body: JSON.stringify(validBody),
  })
  assert.equal(badContentType.status, 415)
  assert.equal((await apiRequest(port, token, "/api/account", { method: "PUT", body: { userId: "abc", systemToken: secret } })).json.code, "invalid_user_id")
  assert.equal((await apiRequest(port, token, "/api/account", { method: "PUT", body: { userId: "42", systemToken: "has space" } })).json.code, "invalid_token")
  assert.equal((await apiRequest(port, token, "/api/account", { method: "PUT", body: [] })).json.code, "invalid_body")
  assert.equal((await apiRequest(port, token, "/api/account", { method: "PUT", headers: { "content-type": "application/json" }, body: "{bad json" })).json.code, "invalid_json")
  const tooLarge = await apiRequest(port, token, "/api/account", {
    method: "PUT",
    body: { userId: "42", systemToken: "x".repeat(17 * 1024) },
  })
  assert.equal(tooLarge.status, 413)
  assert.equal(tooLarge.json.code, "payload_too_large")

  state.selfMode = "auth"
  const authFailure = await apiRequest(port, token, "/api/account", { method: "PUT", body: validBody })
  assert.equal(authFailure.status, 400)
  assert.equal(authFailure.json.code, "auth")
  state.selfMode = "challenge"
  const challengeFailure = await apiRequest(port, token, "/api/account", { method: "PUT", body: validBody })
  assert.equal(challengeFailure.status, 502)
  assert.equal(challengeFailure.json.code, "challenge")
  state.selfMode = "rate"
  state.selfCalls = 0
  const rateFailure = await apiRequest(port, token, "/api/account", { method: "PUT", body: validBody })
  assert.equal(rateFailure.status, 429)
  assert.equal(rateFailure.json.code, "rate_limit")
  assert.equal(rateFailure.headers["retry-after"], "1")
  assert.equal(state.selfCalls, 1)
  assert.equal((await apiRequest(port, token, "/api/bootstrap")).json.configured, false)

  clock += 60_000
  state.selfMode = "ok"
  state.selfCalls = 0
  const saved = await apiRequest(port, token, "/api/account", { method: "PUT", body: validBody })
  assert.equal(saved.status, 200)
  assert.equal(saved.json.ok, true)
  assert.equal(saved.json.configured, true)
  assert.equal(saved.json.account.userId, "42")
  assert.equal(saved.json.account.consoleBase, "https://console.test")
  assert.equal(typeof saved.json.account.savedAt, "string")
  assert.equal(Number.isNaN(Date.parse(saved.json.account.savedAt)), false)
  assert.equal(saved.text.includes(secret), false)
  const accountPath = join(dir, ACCOUNT_FILE)
  const accountStat = await stat(accountPath)
  assert.equal(accountStat.mode & 0o777, 0o600)
  assert.equal((await readFile(accountPath, "utf8")).includes(secret), true)

  const configured = await apiRequest(port, token, "/api/bootstrap")
  assert.equal(configured.json.configured, true)
  assert.equal(configured.json.account.userId, "42")
  assert.equal(configured.text.includes(secret), false)

  state.selfCalls = 0
  state.logCalls = 0
  const emptyOverview = await apiRequest(port, token, "/api/overview?range=1")
  assert.equal(emptyOverview.status, 200)
  assert.equal(emptyOverview.json.configured, true)
  assert.equal(emptyOverview.json.totals.calls, 0)
  assert.equal(emptyOverview.json.warnings.length, 1)
  assert.equal(state.selfCalls, 0)
  assert.equal(state.logCalls, 0)

  const synced = await apiRequest(port, token, "/api/sync", { method: "POST", body: { rangeDays: 1 } })
  assert.equal(synced.status, 200)
  assert.equal(synced.json.syncedAt, clock)
  assert.equal(synced.json.account.balanceUsd, 10)
  assert.equal(synced.json.account.usedUsd, 2)
  assert.equal(synced.json.account.group, "vip")
  assert.equal(synced.json.totals.calls, 1)
  assert.equal(synced.json.totals.quotaUsd, 1)
  assert.equal(synced.json.totals.cacheReadTokens, 10)
  assert.equal(synced.json.daily[0].date, "2026-01-05")
  assert.equal(synced.json.byModel[0].model, "claude-sonnet-4")
  assert.equal(synced.json.partial, false)
  assert.equal(synced.text.includes(secret), false)
  assert.equal(state.selfCalls, 1)
  assert.equal(state.logCalls, 1)

  const throttled = await apiRequest(port, token, "/api/sync", {
    method: "POST",
    body: { rangeDays: 1, force: true },
  })
  assert.equal(throttled.status, 200)
  assert.equal(throttled.json.syncedAt, clock)
  assert.ok(throttled.json.warnings.some((warning) => warning.scope === "sync"))
  assert.equal(state.selfCalls, 1)
  assert.equal(state.logCalls, 1)

  const overviewAgain = await apiRequest(port, token, "/api/overview?range=1")
  assert.equal(overviewAgain.status, 200)
  assert.equal(overviewAgain.json.totals.calls, 1)
  assert.equal(state.selfCalls, 1)
  assert.equal(state.logCalls, 1)

  clock += 61_000
  const syncedAgain = await apiRequest(port, token, "/api/sync", { method: "POST", body: { rangeDays: 1 } })
  assert.equal(syncedAgain.status, 200)
  assert.equal(syncedAgain.json.syncedAt, clock)
  assert.equal(state.logCalls, 2)

  const invalidSyncRange = await apiRequest(port, token, "/api/sync", { method: "POST", body: { rangeDays: 0 } })
  assert.equal(invalidSyncRange.status, 400)
  assert.equal(invalidSyncRange.json.code, "invalid_range")
  const invalidSyncForce = await apiRequest(port, token, "/api/sync", { method: "POST", body: { rangeDays: 1, force: "yes" } })
  assert.equal(invalidSyncForce.status, 400)
  assert.equal(invalidSyncForce.json.code, "invalid_force")
  const missingSyncRange = await apiRequest(port, token, "/api/sync", { method: "POST", body: {} })
  assert.equal(missingSyncRange.status, 400)
  assert.equal(missingSyncRange.json.code, "invalid_range")
  const syncPlainText = await apiRequest(port, token, "/api/sync", {
    method: "POST",
    headers: { "content-type": "text/plain" },
    body: JSON.stringify({ rangeDays: 1 }),
  })
  assert.equal(syncPlainText.status, 415)

  const cachePath = join(dir, CACHE_FILE)
  const cacheBefore = await readFile(cachePath, "utf8")
  const sameCredentials = await apiRequest(port, token, "/api/account", { method: "PUT", body: validBody })
  assert.equal(sameCredentials.status, 200)
  assert.equal(await readFile(cachePath, "utf8"), cacheBefore)

  const newSecret = "server-test-system-token-xyz789"
  const changed = await apiRequest(port, token, "/api/account", {
    method: "PUT",
    body: { userId: "43", systemToken: newSecret },
  })
  assert.equal(changed.status, 200)
  assert.equal(changed.json.account.userId, "43")
  assert.equal(changed.text.includes(newSecret), false)
  assert.equal((await apiRequest(port, token, "/api/bootstrap")).json.account.userId, "43")
  await assert.rejects(readFile(cachePath, "utf8"), (error) => error.code === "ENOENT")

  const freshOverview = await apiRequest(port, token, "/api/overview?range=1")
  assert.equal(freshOverview.status, 200)
  assert.equal(freshOverview.json.account, null)
  assert.equal(freshOverview.json.totals.calls, 0)
  const freshSync = await apiRequest(port, token, "/api/sync", {
    method: "POST",
    body: { rangeDays: 1, force: true },
  })
  assert.equal(freshSync.status, 200)
  assert.equal(freshSync.json.account.userId, "43")
  assert.equal(freshSync.json.totals.calls, 1)
  const logCallsBeforeFailure = state.logCalls
  state.logMode = "server"
  clock += 61_000
  const degraded = await apiRequest(port, token, "/api/sync", {
    method: "POST",
    body: { rangeDays: 1, force: true },
  })
  assert.equal(degraded.status, 200)
  assert.equal(degraded.json.partial, true)
  assert.equal(degraded.json.totals.calls, 1)
  assert.ok(degraded.json.warnings.some((warning) => warning.scope === "logs"))
  assert.ok(state.logCalls > logCallsBeforeFailure)
  assert.equal(degraded.text.includes(newSecret), false)
  state.logMode = "ok"

  const removed = await apiRequest(port, token, "/api/account", { method: "DELETE" })
  assert.equal(removed.status, 200)
  assert.deepEqual(removed.json, { ok: true, configured: false })
  const afterDelete = await apiRequest(port, token, "/api/bootstrap")
  assert.equal(afterDelete.json.configured, false)
  assert.equal(afterDelete.json.account, null)
  await assert.rejects(stat(accountPath), (error) => error.code === "ENOENT")
  await assert.rejects(stat(cachePath), (error) => error.code === "ENOENT")
  assert.equal((await apiRequest(port, token, "/api/overview?range=1")).status, 409)
})

test("port conflicts report EADDRINUSE without affecting an existing service", async (t) => {
  const dirA = await makeTempDir(t)
  const dirB = await makeTempDir(t)
  const state = { selfMode: "ok", logMode: "ok", selfCalls: 0, logCalls: 0 }
  const serviceA = createUsageService({
    options: TEST_OPTIONS,
    env: TEST_ENV,
    configDir: dirA,
    fetchImpl: makeFetch(state),
    sleepImpl: async () => {},
    now: () => FIXED_CLOCK,
    listenPortOverride: 0,
  })
  const startedA = await serviceA.start()
  t.after(() => serviceA.stop())
  assert.equal(startedA.started, true)

  const serviceB = createUsageService({
    options: TEST_OPTIONS,
    env: TEST_ENV,
    configDir: dirB,
    fetchImpl: makeFetch(state),
    sleepImpl: async () => {},
    now: () => FIXED_CLOCK,
    listenPortOverride: startedA.port,
    listenRetryMaxAttempts: 0,
  })
  t.after(() => serviceB.stop())
  const startedB = await serviceB.start()
  assert.deepEqual(startedB, { started: false, reason: "EADDRINUSE" })
  assert.equal(serviceB.getInfo().started, false)

  const response = await apiRequest(startedA.port, serviceA.getInfo().token, "/api/bootstrap")
  assert.equal(response.status, 200)
  assert.equal(response.json.configured, false)
})

test("a conflicting port retries locally and starts after the previous listener exits", async (t) => {
  const dirA = await makeTempDir(t)
  const dirB = await makeTempDir(t)
  const state = { selfMode: "ok", logMode: "ok", selfCalls: 0, logCalls: 0 }
  const serviceA = createUsageService({
    options: TEST_OPTIONS,
    env: TEST_ENV,
    configDir: dirA,
    fetchImpl: makeFetch(state),
    sleepImpl: async () => {},
    now: () => FIXED_CLOCK,
    listenPortOverride: 0,
  })
  const startedA = await serviceA.start()
  t.after(() => serviceA.stop())
  assert.equal(startedA.started, true)

  const serviceB = createUsageService({
    options: TEST_OPTIONS,
    env: TEST_ENV,
    configDir: dirB,
    fetchImpl: makeFetch(state),
    now: () => FIXED_CLOCK,
    listenPortOverride: startedA.port,
    listenRetryDelayMs: 10,
    listenRetryMaxAttempts: 50,
  })
  t.after(() => serviceB.stop())
  const startingB = serviceB.start()
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(serviceB.getInfo().started, false)
  await serviceA.stop()
  const startedB = await startingB
  assert.equal(startedB.started, true)
  assert.equal(startedB.port, startedA.port)
  assert.equal(serviceB.getInfo().started, true)

  const response = await apiRequest(startedB.port, serviceB.getInfo().token, "/api/bootstrap")
  assert.equal(response.status, 200)
  assert.equal(response.json.configured, false)
  assert.equal(state.selfCalls, 0)
  assert.equal(state.logCalls, 0)
})
