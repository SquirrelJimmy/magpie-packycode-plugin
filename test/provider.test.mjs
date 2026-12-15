import test from "node:test"
import assert from "node:assert/strict"
import plugin from "../index.mjs"
import {
  buildCatalog,
  buildModelEntry,
  chooseEndpoint,
  normalizePricing,
} from "../src/catalog.mjs"
import {
  buildTokenUsageResult,
  createProviderRuntime,
  loadSnapshotSync,
} from "../src/provider.mjs"
import { parseTokenUsagePayload } from "../src/packy-client.mjs"
import { jsonResponse } from "./helpers.mjs"

const TEST_ENV = {
  PACKYCODE_TEST_MODE: "1",
  PACKYCODE_TEST_CONSOLE_BASE: "https://console.test",
  PACKYCODE_TEST_INFERENCE_BASE: "https://relay.test/v1",
}

const SNAPSHOT = {
  success: true,
  data: [
    { model_name: "claude-sonnet-4", supported_endpoint_types: ["openai", "anthropic", "openai-response"] },
    { model_name: "gpt-5-codex", supported_endpoint_types: ["openai-response", "openai"] },
    { model_name: "embedding-only", supported_endpoint_types: ["embeddings"] },
  ],
}

test("plugin entry exports the expected magpie plugin shape without executing a server", () => {
  assert.equal(plugin.id, "magpie-packycode")
  assert.equal(typeof plugin.server, "function")
})

test("model catalog maps chat protocols to AI SDK packages and hides non-chat models", () => {
  const normalized = normalizePricing({
    data: [
      ...SNAPSHOT.data,
      { model_name: "claude-sonnet-4", supported_endpoint_types: ["gemini"] },
    ],
  })
  assert.deepEqual(normalized, [
    { id: "claude-sonnet-4", endpoints: ["openai", "openai-response", "anthropic", "gemini"] },
    { id: "gpt-5-codex", endpoints: ["openai", "openai-response"] },
  ])

  assert.equal(chooseEndpoint("claude-sonnet-4", ["openai", "anthropic"]), "anthropic")
  assert.equal(chooseEndpoint("gpt-5-codex", ["openai", "openai-response"]), "openai-response")
  assert.equal(chooseEndpoint("o3-mini", ["openai-response"]), "openai-response")
  assert.equal(chooseEndpoint("gemini-2.5-pro", ["gemini"]), "gemini")
  assert.equal(chooseEndpoint("unknown-model", ["openai", "gemini"]), "openai")

  const catalog = buildCatalog({ data: SNAPSHOT.data }, "https://relay.test/v1")
  assert.deepEqual(Object.keys(catalog), ["claude-sonnet-4", "gpt-5-codex"])
  assert.equal(catalog["claude-sonnet-4"].provider.npm, "@ai-sdk/anthropic")
  assert.equal(catalog["claude-sonnet-4"].provider.api, "https://relay.test/v1")
  assert.deepEqual(catalog["claude-sonnet-4"].also, ["@ai-sdk/openai-compatible", "@ai-sdk/openai"])
  assert.equal(catalog["gpt-5-codex"].provider.npm, "@ai-sdk/openai")
  assert.deepEqual(catalog["gpt-5-codex"].also, ["@ai-sdk/openai-compatible"])
  assert.equal(buildModelEntry("embedding-only", ["embeddings"], "https://relay.test/v1"), null)

  const filtered = buildCatalog({ data: SNAPSHOT.data }, "https://relay.test/v1", new Set(["gpt-5-codex", "not-there"]))
  assert.deepEqual(Object.keys(filtered), ["gpt-5-codex"])
})

test("bundled catalog snapshot is populated and only exposes chat models", () => {
  const snapshot = loadSnapshotSync()
  assert.ok(Array.isArray(snapshot.data) && snapshot.data.length >= 30)
  const catalog = buildCatalog(snapshot, "https://cf.api.fan/v1")
  assert.ok(Object.keys(catalog).length > 10)
  for (const model of Object.values(catalog)) {
    assert.ok(["@ai-sdk/anthropic", "@ai-sdk/openai", "@ai-sdk/openai-compatible", "@ai-sdk/google"].includes(model.provider.npm))
  }
})

test("config hook registers PackyCode with the configured inference base and static catalog", () => {
  const runtime = createProviderRuntime({
    env: TEST_ENV,
    snapshot: SNAPSHOT,
    fetchImpl: async () => {
      throw new Error("should not fetch")
    },
  })
  const cfg = {}
  runtime.hooks.config(cfg)
  assert.equal(cfg.provider.packycode.name, "PackyCode")
  assert.equal(cfg.provider.packycode.npm, "@ai-sdk/openai-compatible")
  assert.equal(cfg.provider.packycode.api, "https://relay.test/v1")
  assert.deepEqual(Object.keys(cfg.provider.packycode.models), ["claude-sonnet-4", "gpt-5-codex"])
  assert.deepEqual(runtime.endpoints, { consoleBase: "https://console.test", inferenceBase: "https://relay.test/v1" })

  runtime.hooks.config(cfg)
  assert.equal(cfg.provider.packycode.name, "PackyCode")
})

test("loader injects the Bearer key itself, strips caller auth/cookie headers and blocks other origins", async () => {
  const calls = []
  const runtime = createProviderRuntime({
    env: TEST_ENV,
    snapshot: SNAPSHOT,
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return jsonResponse(200, { ok: true })
    },
  })
  const getAuth = async () => ({ type: "api", key: "sk-real-secret" })
  const loaded = await runtime.hooks.auth.loader(getAuth)
  assert.equal(loaded.baseURL, "https://relay.test/v1")
  assert.equal(loaded.apiKey, "")

  await loaded.fetch("https://relay.test/v1/messages", {
    method: "POST",
    headers: {
      authorization: "Bearer stale",
      "x-api-key": "stale-anthropic",
      "x-goog-api-key": "stale-google",
      cookie: "session=abc",
      "proxy-authorization": "Basic abc",
      "x-keep": "yes",
      "content-type": "application/json",
    },
    body: "{}",
  })
  assert.equal(calls.length, 1)
  const headers = new Headers(calls[0].init.headers)
  assert.equal(headers.get("authorization"), "Bearer sk-real-secret")
  assert.equal(headers.get("x-keep"), "yes")
  assert.equal(headers.get("content-type"), "application/json")
  for (const forbidden of ["x-api-key", "x-goog-api-key", "cookie", "proxy-authorization"]) {
    assert.equal(headers.get(forbidden), null)
  }
  assert.equal(calls[0].init.redirect, "manual")

  await assert.rejects(
    loaded.fetch("https://evil.test/v1/messages", { method: "POST", headers: { authorization: "Bearer attacker" } }),
    /拒绝将 PackyCode 凭据发送到非配置的推理地址/,
  )
  assert.equal(calls.length, 1)

  await assert.rejects(runtime.hooks.auth.loader(async () => ({ type: "api", key: "" })), /尚未登录 PackyCode API Key/)
})

test("loader reads the API key from a getAuth function and from a direct auth object", async () => {
  const seenKeys = []
  const runtime = createProviderRuntime({
    env: TEST_ENV,
    snapshot: SNAPSHOT,
    fetchImpl: async (url, init) => {
      seenKeys.push(new Headers(init.headers).get("authorization"))
      return jsonResponse(200, {})
    },
  })
  const loaded = await runtime.hooks.auth.loader(async () => ({ type: "api", key: "  sk-trimmed  " }))
  await loaded.fetch("https://relay.test/v1/chat/completions", {})
  const loadedDirect = await runtime.hooks.auth.loader({ type: "api", key: "sk-direct" })
  await loadedDirect.fetch("https://relay.test/v1/chat/completions", { headers: {} })
  assert.deepEqual(seenKeys, ["Bearer sk-trimmed", "Bearer sk-direct"])
})

test("buildTokenUsageResult produces a routing-aware wallet window and an aside usage window", () => {
  const parsed = parseTokenUsagePayload({
    data: {
      name: "dev-key",
      total_granted: 1_000_000,
      total_available: 750_000,
      total_used: 250_000,
      expires_at: "2027-01-01T00:00:00.000Z",
    },
  })
  const result = buildTokenUsageResult(parsed)
  assert.equal(result.plan, "dev-key")
  assert.equal(result.until, "2027-01-01T00:00:00.000Z")
  assert.deepEqual(result.windows[0], {
    name: "令牌余额",
    balance: 1.5,
    unit: "USD",
    balanceText: "$1.50",
  })
  assert.equal(result.windows[1].name, "令牌已用")
  assert.equal(result.windows[1].used, 25)
  assert.equal(result.windows[1].aside, true)
  assert.equal(result.windows[1].amount, 0.5)
  assert.equal(result.windows[1].limit, 2)
  assert.equal(result.windows[1].unit, "USD")
  assert.equal(result.windows[1].display, "$0.50 / $2.00")

  const unlimited = buildTokenUsageResult(parseTokenUsagePayload({
    data: { name: "inf", unlimited_quota: true, total_available: 0 },
  }))
  assert.equal(unlimited.windows.length, 1)
  assert.equal(unlimited.windows[0].name, "令牌额度")
  assert.equal(unlimited.windows[0].balance, undefined)
  assert.match(unlimited.windows[0].display, /不限额/)
  assert.equal(unlimited.plan, "inf")
})

test("usage card caches successes, serves stale data briefly and then reports only errors", async () => {
  let clock = 1_000_000
  let fetches = 0
  let mode = "ok"
  const usageFetch = async () => {
    fetches += 1
    if (mode === "fail") return jsonResponse(401, { message: "无效的令牌" })
    if (mode === "429-once") {
      mode = "ok"
      return jsonResponse(429, {}, { "retry-after": "1" })
    }
    return jsonResponse(200, {
      success: true,
      data: { name: "dev-key", total_granted: 1_000_000, total_available: 500_000, total_used: 500_000 },
    })
  }
  const sleeps = []
  const runtime = createProviderRuntime({
    env: TEST_ENV,
    snapshot: SNAPSHOT,
    fetchImpl: usageFetch,
    sleepImpl: async (ms) => sleeps.push(ms),
    now: () => clock,
    tokenCacheTtlMs: 60_000,
    tokenStaleMs: 900_000,
    tokenMaxRetries: 1,
    tokenRetryDelays: [10],
    tokenMaxRetryAfterMs: 5000,
  })
  const auth = async () => ({ type: "api", key: "sk-usage-key" })

  const first = await runtime.hooks.auth.usage(auth)
  assert.equal(first.plan, "dev-key")
  assert.equal(first.windows[0].balance, 1)
  assert.equal(fetches, 1)

  const cached = await runtime.hooks.auth.usage(auth)
  assert.equal(cached.plan, "dev-key")
  assert.equal(fetches, 1)

  clock += 61_000
  mode = "fail"
  const stale = await runtime.hooks.auth.usage(auth)
  assert.equal(fetches, 2)
  assert.equal(stale.plan, "dev-key")
  assert.equal(stale.windows[0].balance, 1)
  assert.equal(stale.signIn, "kept")
  assert.match(stale.error, /最近一次成功结果/)

  clock += 900_001
  const failed = await runtime.hooks.auth.usage(auth)
  assert.equal(fetches, 3)
  assert.deepEqual(Object.keys(failed), ["error"])
  assert.match(failed.error, /API Key 无效/)
  assert.equal(failed.windows, undefined)

  const missing = await runtime.hooks.auth.usage(async () => ({ type: "api", key: "" }))
  assert.match(missing.error, /尚未登录/)

  mode = "429-once"
  const limited = await runtime.hooks.auth.usage(async () => ({ type: "api", key: "sk-retry-key" }))
  assert.deepEqual(Object.keys(limited), ["error"])
  assert.match(limited.error, /HTTP 429/)
  assert.equal(fetches, 4)
  assert.deepEqual(sleeps, [500])

  const cooling = await runtime.hooks.auth.usage(async () => ({ type: "api", key: "sk-retry-key" }))
  assert.deepEqual(Object.keys(cooling), ["error"])
  assert.match(cooling.error, /HTTP 429/)
  assert.equal(fetches, 4)
  assert.deepEqual(sleeps, [500])

  clock += 60_000
  const recovered = await runtime.hooks.auth.usage(async () => ({ type: "api", key: "sk-retry-key" }))
  assert.equal(recovered.plan, "dev-key")
  assert.equal(fetches, 5)
})

test("provider.models intersects live pricing with the account's model list and falls back safely", async () => {
  const seen = []
  let accountModelIds = ["claude-sonnet-4"]
  let pricingAvailable = true
  const runtime = createProviderRuntime({
    env: TEST_ENV,
    snapshot: SNAPSHOT,
    fetchImpl: async (url, init) => {
      seen.push({ url: String(url), headers: new Headers(init.headers) })
      const parsed = new URL(url)
      if (parsed.pathname === "/api/pricing") {
        if (!pricingAvailable) return jsonResponse(503, { message: "down" })
        return jsonResponse(200, {
          success: true,
          data: [
            ...SNAPSHOT.data,
            { model_name: "live-only", supported_endpoint_types: ["openai"] },
          ],
        })
      }
      if (parsed.pathname === "/v1/models") {
        return jsonResponse(200, { data: accountModelIds.map((id) => ({ id })) })
      }
      throw new Error(`unexpected URL ${url}`)
    },
    sleepImpl: async () => {},
    pricingTtlMs: 0,
    pricingFailureTtlMs: 0,
  })
  const auth = async () => ({ type: "api", key: "sk-live-secret" })
  const models = await runtime.hooks.provider.models({}, { auth })
  assert.deepEqual(Object.keys(models), ["claude-sonnet-4"])
  assert.equal(seen[0].url, "https://console.test/api/pricing")
  const modelsCall = seen.find((entry) => entry.url === "https://relay.test/v1/models")
  assert.equal(modelsCall.headers.get("authorization"), "Bearer sk-live-secret")

  accountModelIds = ["not-in-pricing"]
  const fallback = await runtime.hooks.provider.models({}, { auth })
  assert.deepEqual(Object.keys(fallback), ["claude-sonnet-4", "gpt-5-codex"])

  accountModelIds = ["live-only"]
  pricingAvailable = false
  const offlinePricing = await runtime.hooks.provider.models({}, { auth })
  assert.deepEqual(Object.keys(offlinePricing), ["claude-sonnet-4", "gpt-5-codex"])

  const noKey = await runtime.hooks.provider.models({}, { auth: { type: "api", key: "" } })
  assert.deepEqual(Object.keys(noKey), ["claude-sonnet-4", "gpt-5-codex"])
})

test("auth method exposes inference presets and a conditional validated custom Base URL", () => {
  const runtime = createProviderRuntime({
    env: {},
    snapshot: SNAPSHOT,
    fetchImpl: async () => {
      throw new Error("should not fetch")
    },
  })
  const cfg = {}
  runtime.hooks.config(cfg)
  assert.equal(cfg.provider.packycode.api, "https://cf.api.fan/v1")
  assert.deepEqual(runtime.endpoints, {
    consoleBase: "https://www.packyapi.ai",
    inferenceBase: "https://cf.api.fan/v1",
  })

  const method = runtime.hooks.auth.methods[0]
  assert.equal(method.type, "api")
  assert.equal(method.placeholder, "sk-...")
  assert.equal(method.authorize, undefined)
  assert.equal(method.prompts.some((prompt) => prompt.type === "password"), false)

  const preset = method.prompts.find((prompt) => prompt.key === "inferencePreset")
  assert.equal(preset.type, "select")
  assert.deepEqual(preset.options.map((option) => option.value), ["cf", "slb", "custom"])
  assert.match(preset.options.find((option) => option.value === "cf").hint, /cf\.api\.fan/)
  assert.match(preset.options.find((option) => option.value === "slb").hint, /slb-v1\.api\.fan/)

  const custom = method.prompts.find((prompt) => prompt.key === "customBaseUrl")
  assert.equal(custom.type, "text")
  assert.deepEqual(custom.when, { key: "inferencePreset", op: "eq", value: "custom" })
  assert.equal(custom.validate("https://relay.example.com"), undefined)
  assert.equal(custom.validate("https://relay.example.com/api/v1/"), undefined)
  assert.match(custom.validate("ftp://relay.example.com/v1"), /仅支持/)
  assert.match(custom.validate("https://relay.example.com/v1?x=1"), /查询参数|片段/)
  assert.match(custom.validate("https://user:pass@relay.example.com/v1"), /用户名或密码/)
  assert.match(custom.validate("https://relay.example.com/v1#hash"), /查询参数|片段/)
  assert.equal(custom.validate(""), "请填写自定义 API Base URL。")
})

test("auth exposes an optional account remark and keeps API keys with the same remark apart", () => {
  const runtime = createProviderRuntime({
    env: {},
    snapshot: SNAPSHOT,
    fetchImpl: async () => {
      throw new Error("should not fetch")
    },
  })
  const auth = runtime.hooks.auth
  const method = auth.methods[0]
  const remark = method.prompts.find((prompt) => prompt.key === "email")
  assert.ok(remark)
  assert.equal(remark.type, "text")
  assert.equal(remark.when, undefined)
  assert.equal(remark.validate(""), undefined)
  assert.equal(remark.validate("  "), undefined)
  assert.equal(remark.validate("公司"), undefined)
  assert.equal(remark.validate("个".repeat(32)), undefined)
  assert.match(remark.validate("个".repeat(33)), /32/)
  assert.match(remark.validate("公司\n个人"), /控制字符/)
  assert.equal(method.prompts.some((prompt) => prompt.type === "password"), false)

  assert.equal(typeof auth.same, "function")
  const company = { type: "api", key: "sk-company", metadata: { email: "公司" } }
  const personal = { type: "api", key: "sk-personal", metadata: { email: "公司" } }
  assert.equal(auth.same(company, personal), false)
  assert.equal(auth.same(company, { ...company, metadata: { email: "新备注" } }), true)
  assert.equal(auth.same(company, { type: "api", key: "" }), false)
  assert.equal(auth.same(company, { type: "oauth", access: "sk-company" }), undefined)
  assert.equal(auth.same({ type: "oauth" }, { type: "api", key: "sk-company" }), undefined)
})

test("loader resolves per-account inference base and confines requests to its origin and path", async () => {
  const calls = []
  const runtime = createProviderRuntime({
    env: TEST_ENV,
    snapshot: SNAPSHOT,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization") })
      return jsonResponse(200, { ok: true })
    },
  })

  const slb = await runtime.hooks.auth.loader(async () => ({
    type: "api",
    key: "sk-slb",
    metadata: { inferencePreset: "slb" },
  }))
  assert.equal(slb.baseURL, "https://slb-v1.api.fan/v1")
  assert.equal(slb.apiKey, "")
  await slb.fetch("https://slb-v1.api.fan/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer stale" },
  })
  assert.deepEqual(calls[0], {
    url: "https://slb-v1.api.fan/v1/chat/completions",
    authorization: "Bearer sk-slb",
  })
  await assert.rejects(slb.fetch("https://cf.api.fan/v1/chat/completions", {}), /拒绝/)
  await assert.rejects(slb.fetch("https://slb-v1.api.fan/v2/chat/completions", {}), /拒绝/)

  const custom = await runtime.hooks.auth.loader(async () => ({
    type: "api",
    key: "sk-custom",
    metadata: {
      answers: { inferencePreset: "custom", customBaseUrl: "https://relay.example.com/api/v1/" },
    },
  }))
  assert.equal(custom.baseURL, "https://relay.example.com/api/v1")
  await custom.fetch("https://relay.example.com/api/v1/messages", { method: "POST" })
  await assert.rejects(custom.fetch("https://relay.example.com/api/v2/messages", {}), /拒绝/)
  await assert.rejects(custom.fetch("https://relay.example.com/api/v10/messages", {}), /拒绝/)

  const legacy = await runtime.hooks.auth.loader(async () => ({ type: "api", key: "sk-old" }))
  assert.equal(legacy.baseURL, "https://relay.test/v1")

  await assert.rejects(
    runtime.hooks.auth.loader(async () => ({
      type: "api",
      key: "sk-bad",
      metadata: { inferencePreset: "custom", customBaseUrl: "file:///etc/passwd" },
    })),
    /仅支持/,
  )
  await assert.rejects(
    runtime.hooks.auth.loader(async () => ({
      type: "api",
      key: "sk-bad",
      metadata: { inferencePreset: "unknown" },
    })),
    /不支持/,
  )
})

test("provider.models uses the account relay for model IDs and fallbacks, while pricing stays on the console", async () => {
  const seen = []
  let pricingAvailable = true
  const runtime = createProviderRuntime({
    env: TEST_ENV,
    snapshot: SNAPSHOT,
    pricingTtlMs: 0,
    pricingFailureTtlMs: 0,
    fetchImpl: async (url) => {
      seen.push(String(url))
      const parsed = new URL(url)
      if (parsed.hostname === "console.test" && parsed.pathname === "/api/pricing") {
        if (!pricingAvailable) return jsonResponse(503, { message: "down" })
        return jsonResponse(200, { success: true, data: SNAPSHOT.data })
      }
      if (parsed.hostname === "slb-v1.api.fan" && parsed.pathname === "/v1/models") {
        return jsonResponse(200, { data: [{ id: "claude-sonnet-4" }] })
      }
      if (parsed.hostname === "relay.example.com" && parsed.pathname === "/api/v1/models") {
        return jsonResponse(503, { message: "down" })
      }
      throw new Error(`unexpected URL ${url}`)
    },
  })

  const models = await runtime.hooks.provider.models({}, {
    auth: async () => ({ type: "api", key: "sk-slb", metadata: { inferencePreset: "slb" } }),
  })
  assert.deepEqual(Object.keys(models), ["claude-sonnet-4"])
  assert.equal(models["claude-sonnet-4"].provider.api, "https://slb-v1.api.fan/v1")
  assert.equal(seen.includes("https://console.test/api/pricing"), true)
  assert.equal(seen.includes("https://slb-v1.api.fan/v1/models"), true)
  assert.equal(seen.some((url) => url.startsWith("https://relay.test/")), false)

  pricingAvailable = false
  const fallback = await runtime.hooks.provider.models({}, {
    auth: async () => ({
      type: "api",
      key: "sk-custom",
      metadata: { inferencePreset: "custom", customBaseUrl: "https://relay.example.com/api/v1" },
    }),
  })
  assert.deepEqual(Object.keys(fallback), ["claude-sonnet-4", "gpt-5-codex"])
  assert.equal(fallback["claude-sonnet-4"].provider.api, "https://relay.example.com/api/v1")
  assert.equal(seen.includes("https://relay.example.com/api/v1/models"), true)
})
