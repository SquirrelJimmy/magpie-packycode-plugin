import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import {
  INFERENCE_PRESETS,
  PROVIDER_ID,
  PROVIDER_NAME,
  QUOTA_PER_USD,
  TOKEN_CACHE_TTL_MS,
  TOKEN_STALE_MS,
  TOKEN_USAGE_TIMEOUT_MS,
  USER_AGENT,
  endpointsFromEnv,
  formatUsd,
  resolveInferenceBase,
  validateAccountRemark,
  validateCustomBaseUrl,
} from "./config.mjs"
import {
  buildCatalog,
  normalizeModelIds,
  normalizePricing,
  pricingIntersectsAccount,
} from "./catalog.mjs"
import { PackyError, createRequestGate, fetchTokenUsage, sleep } from "./packy-client.mjs"

let bundledSnapshot

export function loadSnapshotSync() {
  if (!bundledSnapshot) {
    const snapshotPath = new URL("../catalog.snapshot.json", import.meta.url)
    bundledSnapshot = JSON.parse(readFileSync(snapshotPath, "utf8"))
  }
  return bundledSnapshot
}

async function fetchJsonWithTimeout(url, init, timeoutMs, fetchImpl) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  try {
    const response = await fetchImpl(url, { ...init, signal: controller.signal })
    if (!response.ok) return null
    return await response.json()
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

function keyFingerprint(key) {
  return createHash("sha256").update(key).digest("hex")
}

export function buildTokenUsageResult(parsed) {
  const result = {}
  if (parsed.name) result.plan = parsed.name
  if (parsed.expiresAt) result.until = parsed.expiresAt
  const windows = []
  if (parsed.unlimited) {
    windows.push({
      name: "令牌额度",
      display: "不限额（仍受账户余额约束）",
    })
  } else {
    const availableUsd = parsed.totalAvailable / QUOTA_PER_USD
    windows.push({
      name: "令牌余额",
      balance: availableUsd,
      unit: "USD",
      balanceText: formatUsd(availableUsd),
    })
    if (parsed.totalGranted !== null && parsed.totalGranted > 0 && parsed.totalUsed !== null) {
      const usedUsd = parsed.totalUsed / QUOTA_PER_USD
      const grantedUsd = parsed.totalGranted / QUOTA_PER_USD
      const usedPercent = Math.max(0, (parsed.totalUsed / parsed.totalGranted) * 100)
      windows.push({
        name: "令牌已用",
        used: Math.round(usedPercent * 100) / 100,
        aside: true,
        amount: usedUsd,
        limit: grantedUsd,
        unit: "USD",
        display: `${formatUsd(usedUsd)} / ${formatUsd(grantedUsd)}`,
      })
    }
  }
  result.windows = windows
  return result
}

export function createProviderRuntime({
  env = process.env,
  fetchImpl = fetch,
  sleepImpl = sleep,
  now = Date.now,
  snapshot = loadSnapshotSync(),
  pricingTtlMs = 10 * 60 * 1000,
  pricingFailureTtlMs = 60 * 1000,
  liveTimeoutMs = 5000,
  tokenTimeoutMs = TOKEN_USAGE_TIMEOUT_MS,
  tokenCacheTtlMs = TOKEN_CACHE_TTL_MS,
  tokenStaleMs = TOKEN_STALE_MS,
  tokenMaxRetries = 1,
  tokenRetryDelays = [500],
  tokenMaxRetryAfterMs = 10000,
  gate = null,
  rateLimitCooldownMs,
} = {}) {
  const { consoleBase, inferenceBase } = endpointsFromEnv(env)
  const baseCatalog = buildCatalog(snapshot, inferenceBase)
  let pricingCache = null
  const tokenCache = new Map()
  const inFlightUsage = new Map()
  const requestGate = gate || createRequestGate({
    now,
    sleepImpl,
    ...(rateLimitCooldownMs === undefined ? {} : { rateLimitCooldownMs }),
  })

  async function getLivePricing() {
    const current = now()
    if (pricingCache && pricingCache.expiresAt > current) return pricingCache.payload
    const payload = await fetchJsonWithTimeout(
      `${consoleBase}/api/pricing`,
      { method: "GET", headers: { accept: "application/json", "user-agent": USER_AGENT } },
      liveTimeoutMs,
      fetchImpl,
    )
    const valid = payload && normalizePricing(payload).length > 0 ? payload : null
    pricingCache = {
      expiresAt: current + (valid ? pricingTtlMs : pricingFailureTtlMs),
      payload: valid,
    }
    return valid
  }

  function accountInferenceBase(auth) {
    return resolveInferenceBase(auth?.metadata, { env, defaultInferenceBase: inferenceBase })
  }

  async function getAccountModelIds(apiKey, accountBase) {
    const payload = await fetchJsonWithTimeout(
      `${accountBase}/models`,
      {
        method: "GET",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${apiKey}`,
          "user-agent": USER_AGENT,
        },
      },
      liveTimeoutMs,
      fetchImpl,
    )
    if (!payload) return null
    const ids = normalizeModelIds(payload)
    return ids.size ? ids : null
  }

  function config(cfg) {
    cfg.provider ??= {}
    cfg.provider[PROVIDER_ID] ??= {
      name: PROVIDER_NAME,
      npm: "@ai-sdk/openai-compatible",
      api: inferenceBase,
      models: baseCatalog,
    }
  }

  async function loader(getAuth) {
    const auth = typeof getAuth === "function" ? await getAuth() : getAuth
    const key = auth?.type === "api" && typeof auth.key === "string" ? auth.key.trim() : ""
    if (!key) throw new Error("尚未登录 PackyCode API Key。")
    const accountBase = accountInferenceBase(auth)
    const expected = new URL(accountBase)
    const basePath = expected.pathname.replace(/\/+$/, "") || "/"

    async function packyFetch(input, init = {}) {
      let requestUrl
      if (typeof input === "string" || input instanceof URL) requestUrl = input.toString()
      else if (input && typeof input.url === "string") requestUrl = input.url
      else throw new Error("PackyCode 推理请求地址无效。")
      let target
      try {
        target = new URL(requestUrl)
      } catch {
        throw new Error("PackyCode 推理请求地址无效。")
      }
      const pathAllowed = basePath === "/"
        || target.pathname === basePath
        || target.pathname.startsWith(`${basePath}/`)
      if (target.origin !== expected.origin || !pathAllowed) {
        throw new Error("拒绝将 PackyCode 凭据发送到非配置的推理地址。")
      }
      const headers = new Headers(init.headers ?? undefined)
      for (const name of ["authorization", "x-api-key", "x-goog-api-key", "cookie", "proxy-authorization"]) {
        headers.delete(name)
      }
      headers.set("authorization", `Bearer ${key}`)
      return fetchImpl(target.href, { ...init, headers, redirect: "manual" })
    }

    return {
      baseURL: accountBase,
      apiKey: "",
      fetch: packyFetch,
    }
  }

  async function queryUsage(apiKey) {
    const parsed = await fetchTokenUsage({
      apiKey,
      consoleBase,
      fetchImpl,
      sleepImpl,
      timeoutMs: tokenTimeoutMs,
      maxRetries: tokenMaxRetries,
      retryDelays: tokenRetryDelays,
      maxRetryAfterMs: tokenMaxRetryAfterMs,
      now,
      gate: requestGate,
    })
    return buildTokenUsageResult(parsed)
  }

  async function usage(getAuth) {
    let auth
    try {
      auth = typeof getAuth === "function" ? await getAuth() : getAuth
    } catch {
      return { error: "无法读取 PackyCode 登录状态，请重新登录该账号。" }
    }
    const key = auth?.type === "api" && typeof auth.key === "string" ? auth.key.trim() : ""
    if (!key) return { error: "尚未登录 PackyCode API Key，请先登录该账号。" }

    const fingerprint = keyFingerprint(key)
    const cached = tokenCache.get(fingerprint)
    if (cached && now() - cached.successAt < tokenCacheTtlMs) {
      return structuredClone(cached.result)
    }
    if (inFlightUsage.has(fingerprint)) {
      return structuredClone(await inFlightUsage.get(fingerprint))
    }

    const pending = (async () => {
      try {
        const result = await queryUsage(key)
        tokenCache.set(fingerprint, { successAt: now(), result })
        while (tokenCache.size > 64) {
          const oldestKey = tokenCache.keys().next().value
          tokenCache.delete(oldestKey)
        }
        return result
      } catch (error) {
        const previous = tokenCache.get(fingerprint)
        const message = error instanceof PackyError
          ? error.message
          : "查询 PackyCode 令牌余额失败，请稍后重试。"
        const completedAt = now()
        if (previous && completedAt - previous.successAt <= tokenStaleMs) {
          return {
            ...structuredClone(previous.result),
            error: `${message}（显示最近一次成功结果，可能已过期）`,
            signIn: "kept",
          }
        }
        return { error: message }
      } finally {
        inFlightUsage.delete(fingerprint)
      }
    })()
    inFlightUsage.set(fingerprint, pending)
    return structuredClone(await pending)
  }

  async function models(provider, context = {}) {
    let auth = context?.auth
    if (typeof auth === "function") auth = await auth()
    const key = auth?.type === "api" && typeof auth.key === "string" ? auth.key.trim() : ""
    if (!key) return { ...baseCatalog }
    const accountBase = accountInferenceBase(auth)
    const [pricing, accountIds] = await Promise.all([
      getLivePricing(),
      getAccountModelIds(key, accountBase),
    ])
    if (pricing && accountIds && pricingIntersectsAccount(pricing, accountIds)) {
      return buildCatalog(pricing, accountBase, accountIds)
    }
    return buildCatalog(snapshot, accountBase)
  }

  const hooks = {
    config,
    auth: {
      provider: PROVIDER_ID,
      methods: [
        {
          type: "api",
          label: "PackyCode API Key",
          placeholder: "sk-...",
          prompts: [
            {
              type: "select",
              key: "inferencePreset",
              message: "PackyCode API 接入地址（仅影响推理与模型目录；余额仍查询控制台）",
              options: [
                {
                  label: INFERENCE_PRESETS.cf.label,
                  value: "cf",
                  hint: INFERENCE_PRESETS.cf.hint,
                },
                {
                  label: INFERENCE_PRESETS.slb.label,
                  value: "slb",
                  hint: INFERENCE_PRESETS.slb.hint,
                },
                {
                  label: INFERENCE_PRESETS.custom.label,
                  value: "custom",
                  hint: INFERENCE_PRESETS.custom.hint,
                },
              ],
            },
            {
              type: "text",
              key: "customBaseUrl",
              message: "自定义 API Base URL（建议包含 /v1；只填域名时自动补 /v1）",
              placeholder: "https://relay.example.com/v1",
              when: { key: "inferencePreset", op: "eq", value: "custom" },
              validate: validateCustomBaseUrl,
            },
            {
              type: "text",
              key: "email",
              message: "账号备注（可选，如：公司 / 个人；留空显示 API Key 尾号，最多 32 个字符）",
              placeholder: "可选，例如：公司",
              validate: validateAccountRemark,
            },
          ],
        },
      ],
      loader,
      usage,
      same(first, second) {
        if (first?.type !== "api" || second?.type !== "api") return undefined
        return typeof first.key === "string" && first.key.length > 0 && first.key === second.key
      },
    },
    provider: {
      id: PROVIDER_ID,
      models,
    },
  }

  return {
    hooks,
    endpoints: { consoleBase, inferenceBase },
    baseCatalog,
  }
}
