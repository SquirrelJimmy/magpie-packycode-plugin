import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

export const PROVIDER_ID = "packycode"
export const PROVIDER_NAME = "PackyCode"
export const INFERENCE_PRESETS = Object.freeze({
  cf: Object.freeze({ baseUrl: "https://cf.api.fan/v1", label: "CF（默认）", hint: "https://cf.api.fan/v1" }),
  slb: Object.freeze({ baseUrl: "https://slb-v1.api.fan/v1", label: "SLB", hint: "https://slb-v1.api.fan/v1" }),
  custom: Object.freeze({ label: "自定义 Base URL", hint: "自建或第三方中转地址" }),
})
export const SITE_URLS = Object.freeze({
  ai: "https://packyapi.ai",
  net: "https://packyapi.net",
})
export const DEFAULT_INFERENCE_BASE = INFERENCE_PRESETS.cf.baseUrl
export const DEFAULT_CONSOLE_BASE = "https://www.packyapi.ai"
export const DEFAULT_PORT = 3928
export const DEFAULT_RETENTION_DAYS = 90
export const QUOTA_PER_USD = 500000
export const USER_AGENT = "magpie-packycode/0.3.0"
export const ACCOUNT_REMARK_MAX_LENGTH = 32

export const TOKEN_USAGE_TIMEOUT_MS = 8000
export const CONSOLE_TIMEOUT_MS = 8000
export const TOKEN_CACHE_TTL_MS = 5 * 60 * 1000
export const TOKEN_STALE_MS = 15 * 60 * 1000
export const TODAY_CACHE_TTL_MS = 5 * 60 * 1000
export const ACCOUNT_CACHE_TTL_MS = 5 * 60 * 1000
export const PAST_DAY_CACHE_TTL_MS = 24 * 60 * 60 * 1000
export const CONSOLE_MIN_INTERVAL_MS = 500
export const RATE_LIMIT_COOLDOWN_MS = 60 * 1000
export const MIN_FORCE_SYNC_INTERVAL_MS = 30 * 1000
export const SERVICE_BIND_RETRY_DELAY_MS = 5000
export const SERVICE_BIND_RETRY_MAX_ATTEMPTS = 180
export const DEFAULT_OPTIONS = Object.freeze({
  port: DEFAULT_PORT,
  retentionDays: DEFAULT_RETENTION_DAYS,
  timezone: "",
})

const CHAT_ENDPOINTS = new Set(["anthropic", "openai-response", "openai", "gemini"])

function trimSlash(value) {
  return value.replace(/\/+$/, "")
}

function validHttpUrl(value) {
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null
    if (parsed.username || parsed.password) return null
    return trimSlash(parsed.toString())
  } catch {
    return null
  }
}

export class EndpointConfigError extends Error {
  constructor(message) {
    super(message)
    this.name = "EndpointConfigError"
  }
}

export function normalizeCustomBaseUrl(value) {
  const raw = typeof value === "string" ? value.trim() : ""
  if (!raw) throw new EndpointConfigError("请填写自定义 API Base URL。")
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    throw new EndpointConfigError("自定义 API 地址不是有效的 URL。")
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new EndpointConfigError("自定义 API 地址仅支持 http:// 或 https://。")
  }
  if (parsed.username || parsed.password) {
    throw new EndpointConfigError("自定义 API 地址不能包含用户名或密码。")
  }
  if (parsed.search || parsed.hash) {
    throw new EndpointConfigError("自定义 API 地址不能包含查询参数或 # 片段。")
  }
  const pathname = parsed.pathname.replace(/\/+$/, "") || "/v1"
  return `${parsed.origin}${pathname}`
}

export function validateCustomBaseUrl(value) {
  try {
    normalizeCustomBaseUrl(value)
    return undefined
  } catch (error) {
    return error instanceof EndpointConfigError ? error.message : "自定义 API 地址无效。"
  }
}

export function validateAccountRemark(value) {
  const remark = typeof value === "string" ? value.trim() : ""
  if (!remark) return undefined
  if (remark.length > ACCOUNT_REMARK_MAX_LENGTH) {
    return `账号备注最多 ${ACCOUNT_REMARK_MAX_LENGTH} 个字符。`
  }
  if (/[\u0000-\u001f\u007f]/.test(remark)) {
    return "账号备注不能包含换行或其他控制字符。"
  }
  return undefined
}

export function resolveInferenceBase(metadata, { env = process.env, defaultInferenceBase } = {}) {
  const direct = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata : {}
  const nested = direct.answers && typeof direct.answers === "object" && !Array.isArray(direct.answers)
    ? direct.answers
    : {}
  const read = (key) => direct[key] ?? nested[key]
  const rawPreset = read("inferencePreset") ?? read("endpoint") ?? read("inferenceEndpoint")
  const preset = typeof rawPreset === "string" ? rawPreset.trim().toLowerCase() : ""
  if (!preset || preset === "default") {
    return trimSlash(defaultInferenceBase || endpointsFromEnv(env).inferenceBase)
  }
  if (preset === "cf") return INFERENCE_PRESETS.cf.baseUrl
  if (preset === "slb") return INFERENCE_PRESETS.slb.baseUrl
  if (preset === "custom") {
    return normalizeCustomBaseUrl(read("customBaseUrl") ?? read("baseUrl") ?? read("customEndpoint"))
  }
  throw new EndpointConfigError(`不支持的 PackyCode API 线路 "${preset}"，请在账号登录时重新选择接入地址。`)
}

export function isValidTimeZone(timeZone) {
  if (typeof timeZone !== "string" || !timeZone.trim()) return false
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timeZone.trim() }).format(0)
    return true
  } catch {
    return false
  }
}

export function normalizeOptions(options) {
  const input = options && typeof options === "object" && !Array.isArray(options) ? options : {}
  const portValue = Number(input.port)
  const retentionValue = Number(input.retentionDays)
  const port = Number.isInteger(portValue) && portValue >= 1024 && portValue <= 65535 ? portValue : DEFAULT_OPTIONS.port
  const retentionDays = Number.isInteger(retentionValue) && retentionValue >= 1 && retentionValue <= 3650
    ? retentionValue
    : DEFAULT_OPTIONS.retentionDays
  const timezone = typeof input.timezone === "string" && isValidTimeZone(input.timezone) ? input.timezone.trim() : ""
  return { port, retentionDays, timezone }
}

export function effectiveTimeZone(timeZone) {
  if (isValidTimeZone(timeZone)) return timeZone.trim()
  const detected = Intl.DateTimeFormat().resolvedOptions().timeZone
  return isValidTimeZone(detected) ? detected : "UTC"
}

export function endpointsFromEnv(env = process.env) {
  const testMode = env.PACKYCODE_TEST_MODE === "1"
  const consoleBase = testMode && env.PACKYCODE_TEST_CONSOLE_BASE
    ? validHttpUrl(env.PACKYCODE_TEST_CONSOLE_BASE)
    : null
  const inferenceBase = testMode && env.PACKYCODE_TEST_INFERENCE_BASE
    ? validHttpUrl(env.PACKYCODE_TEST_INFERENCE_BASE)
    : null
  return {
    consoleBase: consoleBase || DEFAULT_CONSOLE_BASE,
    inferenceBase: inferenceBase || DEFAULT_INFERENCE_BASE,
  }
}

export function isChatEndpoint(endpoint) {
  return CHAT_ENDPOINTS.has(endpoint)
}

export function resolveConfigDir({ env = process.env, cwd = process.cwd(), exists = existsSync } = {}) {
  const explicit = typeof env.MAGPIE_CONFIG_DIR === "string" ? env.MAGPIE_CONFIG_DIR.trim() : ""
  if (explicit) return resolve(explicit)
  const cwdResolved = resolve(cwd)
  for (const marker of ["plugins.json", "providers.json", "usage.jsonl"]) {
    if (exists(resolve(cwdResolved, marker))) return cwdResolved
  }
  const xdg = typeof env.XDG_CONFIG_HOME === "string" ? env.XDG_CONFIG_HOME.trim() : ""
  const home = typeof env.HOME === "string" && env.HOME.trim() ? env.HOME.trim() : homedir()
  const configRoot = xdg || join(home, ".config")
  return resolve(configRoot, "magpie")
}

export function isAbortError(error) {
  return Boolean(error) && (error.name === "AbortError" || error.code === "ABORT_ERR")
}

export function formatUsd(value) {
  if (!Number.isFinite(value)) return "—"
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value)
}
