import { createHash, randomBytes } from "node:crypto"
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join, basename } from "node:path"

export const ACCOUNT_FILE = "packycode-usage-account.json"
export const CACHE_FILE = "packycode-usage-cache.json"
export const QUICK_FILE = "packycode-usage-quick.json"
export const STORE_SCHEMA_VERSION = 1

async function readJsonSafe(filePath) {
  try {
    const text = await readFile(filePath, "utf8")
    return JSON.parse(text)
  } catch {
    return null
  }
}

export async function atomicWriteJson(filePath, value, { mode = 0o600 } = {}) {
  const directory = dirname(filePath)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temporary = join(
    directory,
    `.${basename(filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  )
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode })
    await chmod(temporary, mode).catch(() => {})
    await rename(temporary, filePath)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

export function accountFingerprint({ consoleBase, userId, systemToken }) {
  return createHash("sha256").update(`${consoleBase}\n${userId}\n${systemToken}`).digest("hex")
}

export function validateAccountRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const consoleBase = typeof value.consoleBase === "string" ? value.consoleBase.replace(/\/+$/, "") : ""
  const userId = typeof value.userId === "string" ? value.userId.trim() : ""
  const systemToken = typeof value.systemToken === "string" ? value.systemToken.trim() : ""
  if (!consoleBase || !/^https?:\/\//.test(consoleBase)) return null
  if (!/^\d+$/.test(userId) || !systemToken) return null
  if (/[\r\n]/.test(systemToken)) return null
  return { consoleBase, userId, systemToken }
}

export function validateQuickRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const consoleBase = typeof value.consoleBase === "string" ? value.consoleBase.replace(/\/+$/, "") : ""
  const apiKey = typeof value.apiKey === "string" ? value.apiKey.trim() : ""
  if (!consoleBase || !/^https?:\/\//.test(consoleBase)) return null
  if (!apiKey.startsWith("sk-") || apiKey.length < 4 || /[\s\r\n]/.test(apiKey)) return null
  const usage = value.usage && typeof value.usage === "object" && !Array.isArray(value.usage) ? value.usage : null
  return {
    apiKey,
    consoleBase,
    savedAt: typeof value.savedAt === "string" ? value.savedAt : null,
    fetchedAt: typeof value.fetchedAt === "number" ? value.fetchedAt : 0,
    lastAttemptAt: typeof value.lastAttemptAt === "number" ? value.lastAttemptAt : 0,
    rateLimitedUntil: typeof value.rateLimitedUntil === "number" ? value.rateLimitedUntil : 0,
    usage,
  }
}

export function createStore(configDir) {
  const accountPath = join(configDir, ACCOUNT_FILE)
  const cachePath = join(configDir, CACHE_FILE)
  const quickPath = join(configDir, QUICK_FILE)

  return {
    configDir,
    accountPath,
    cachePath,
    quickPath,

    async loadAccount() {
      const raw = await readJsonSafe(accountPath)
      if (!raw || raw.schemaVersion !== STORE_SCHEMA_VERSION) return null
      const account = validateAccountRecord(raw)
      if (!account) return null
      return { ...account, fingerprint: accountFingerprint(account), savedAt: raw.savedAt || null }
    },

    async saveAccount({ consoleBase, userId, systemToken }) {
      const account = validateAccountRecord({ consoleBase, userId, systemToken })
      if (!account) throw new Error("账户凭据格式无效")
      const record = {
        schemaVersion: STORE_SCHEMA_VERSION,
        ...account,
        savedAt: new Date().toISOString(),
      }
      await atomicWriteJson(accountPath, record, { mode: 0o600 })
      return { ...account, fingerprint: accountFingerprint(account), savedAt: record.savedAt }
    },

    async clearAccount() {
      await rm(accountPath, { force: true })
    },

    async loadCache(accountFingerprintValue, timeZone) {
      const raw = await readJsonSafe(cachePath)
      if (!raw || raw.schemaVersion !== STORE_SCHEMA_VERSION) return null
      if (raw.accountFingerprint !== accountFingerprintValue || raw.timezone !== timeZone) return null
      if (!raw.days || typeof raw.days !== "object" || Array.isArray(raw.days)) return null
      return {
        schemaVersion: STORE_SCHEMA_VERSION,
        accountFingerprint: accountFingerprintValue,
        timezone: timeZone,
        updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
        rateLimitedUntil: typeof raw.rateLimitedUntil === "number" ? raw.rateLimitedUntil : 0,
        account: raw.account && typeof raw.account === "object" && !Array.isArray(raw.account) ? raw.account : null,
        days: raw.days,
        recent: Array.isArray(raw.recent) ? raw.recent : [],
      }
    },

    async saveCache(cache) {
      const record = {
        schemaVersion: STORE_SCHEMA_VERSION,
        accountFingerprint: cache.accountFingerprint,
        timezone: cache.timezone,
        updatedAt: cache.updatedAt || Date.now(),
        rateLimitedUntil: typeof cache.rateLimitedUntil === "number" ? cache.rateLimitedUntil : 0,
        account: cache.account && typeof cache.account === "object" ? cache.account : null,
        days: cache.days || {},
        recent: Array.isArray(cache.recent) ? cache.recent : [],
      }
      await atomicWriteJson(cachePath, record, { mode: 0o600 })
      return record
    },

    async clearCache() {
      await rm(cachePath, { force: true })
    },

    async loadQuick() {
      const raw = await readJsonSafe(quickPath)
      if (!raw || raw.schemaVersion !== STORE_SCHEMA_VERSION) return null
      return validateQuickRecord(raw)
    },

    async saveQuick(record) {
      const quick = validateQuickRecord(record)
      if (!quick) throw new Error("PackyCode API Key 格式无效")
      const stored = {
        schemaVersion: STORE_SCHEMA_VERSION,
        ...quick,
      }
      await atomicWriteJson(quickPath, stored, { mode: 0o600 })
      return quick
    },

    async clearQuick() {
      await rm(quickPath, { force: true })
    },
  }
}
