import { isChatEndpoint } from "./config.mjs"

export const ENDPOINT_TO_NPM = Object.freeze({
  anthropic: "@ai-sdk/anthropic",
  "openai-response": "@ai-sdk/openai",
  openai: "@ai-sdk/openai-compatible",
  gemini: "@ai-sdk/google",
})

const DEFAULT_ENDPOINT_ORDER = ["openai", "openai-response", "anthropic", "gemini"]

function endpointList(value) {
  if (Array.isArray(value)) return value.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim())
  if (typeof value === "string" && value.trim()) {
    return value.split(/[\s,]+/).map((item) => item.trim()).filter(Boolean)
  }
  return []
}

export function normalizePricing(payload) {
  const rows = Array.isArray(payload?.data) ? payload.data : []
  const merged = new Map()
  for (const row of rows) {
    if (!row || typeof row !== "object") continue
    const id = typeof row.model_name === "string" ? row.model_name.trim() : ""
    if (!id) continue
    const chatEndpoints = [...new Set(endpointList(row.supported_endpoint_types).filter(isChatEndpoint))]
    if (!chatEndpoints.length) continue
    const existing = merged.get(id)
    if (existing) {
      for (const endpoint of chatEndpoints) existing.endpoints.add(endpoint)
    } else {
      merged.set(id, { id, endpoints: new Set(chatEndpoints) })
    }
  }
  return [...merged.values()].map(({ id, endpoints }) => ({
    id,
    endpoints: DEFAULT_ENDPOINT_ORDER.filter((endpoint) => endpoints.has(endpoint)),
  }))
}

export function normalizeModelIds(payload) {
  const rows = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : []
  const ids = new Set()
  for (const row of rows) {
    const id = typeof row === "string" ? row : typeof row?.id === "string" ? row.id : ""
    if (id.trim()) ids.add(id.trim())
  }
  return ids
}

export function chooseEndpoint(id, endpoints) {
  const available = new Set(endpoints)
  const lower = id.toLowerCase()
  if (/(?:^|[-_/])claude(?:[-_.]|$)|claude/i.test(lower) && available.has("anthropic")) return "anthropic"
  if (/(?:^|[-_/])(?:gpt|codex|o[1345])(?:[-_.]|$)/i.test(lower) && available.has("openai-response")) {
    return "openai-response"
  }
  for (const endpoint of DEFAULT_ENDPOINT_ORDER) {
    if (available.has(endpoint)) return endpoint
  }
  return null
}

export function buildModelEntry(id, endpoints, inferenceBase) {
  const primary = chooseEndpoint(id, endpoints)
  if (!primary) return null
  const npm = ENDPOINT_TO_NPM[primary]
  const also = []
  for (const endpoint of endpoints) {
    if (endpoint === primary || !ENDPOINT_TO_NPM[endpoint]) continue
    const packageName = ENDPOINT_TO_NPM[endpoint]
    if (packageName !== npm && !also.includes(packageName)) also.push(packageName)
  }
  const model = {
    name: id,
    id,
    provider: { npm, api: inferenceBase },
  }
  if (also.length) model.also = also
  return model
}

export function buildCatalog(pricingPayload, inferenceBase, allowedIds = null) {
  const models = {}
  const allowed = allowedIds instanceof Set ? allowedIds : null
  for (const item of normalizePricing(pricingPayload)) {
    if (allowed && !allowed.has(item.id)) continue
    const model = buildModelEntry(item.id, item.endpoints, inferenceBase)
    if (model) models[item.id] = model
  }
  return Object.fromEntries(Object.entries(models).sort(([left], [right]) => left.localeCompare(right)))
}

export function pricingIntersectsAccount(pricingPayload, accountIds) {
  if (!(accountIds instanceof Set) || accountIds.size === 0) return false
  return normalizePricing(pricingPayload).some((item) => accountIds.has(item.id))
}
