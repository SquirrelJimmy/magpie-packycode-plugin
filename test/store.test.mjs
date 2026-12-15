import test from "node:test"
import assert from "node:assert/strict"
import { readdir, readFile, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  ACCOUNT_FILE,
  CACHE_FILE,
  accountFingerprint,
  atomicWriteJson,
  createStore,
} from "../src/store.mjs"
import { makeTempDir } from "./helpers.mjs"

test("store saves accounts atomically with 0600 permissions and reloads them", async (t) => {
  const dir = await makeTempDir(t)
  const store = createStore(dir)
  const account = {
    consoleBase: "https://www.packyapi.ai",
    userId: "12345",
    systemToken: "sys-token-secret",
  }
  const saved = await store.saveAccount(account)
  assert.equal(saved.userId, "12345")
  assert.equal(saved.fingerprint, accountFingerprint(account))
  assert.equal(saved.fingerprint.length, 64)
  assert.match(saved.savedAt, /^\d{4}-\d{2}-\d{2}T/)

  const fileStat = await stat(join(dir, ACCOUNT_FILE))
  assert.equal(fileStat.mode & 0o777, 0o600)
  const raw = JSON.parse(await readFile(join(dir, ACCOUNT_FILE), "utf8"))
  assert.equal(raw.schemaVersion, 1)
  assert.equal(raw.systemToken, "sys-token-secret")

  const loaded = await store.loadAccount()
  assert.equal(loaded.userId, "12345")
  assert.equal(loaded.systemToken, "sys-token-secret")
  assert.equal(loaded.fingerprint, saved.fingerprint)

  const leftovers = (await readdir(dir)).filter((name) => name.endsWith(".tmp"))
  assert.deepEqual(leftovers, [])

  await store.clearAccount()
  assert.equal(await store.loadAccount(), null)
})

test("store rejects malformed account files and validates input", async (t) => {
  const dir = await makeTempDir(t)
  const store = createStore(dir)
  assert.equal(await store.loadAccount(), null)

  await writeFile(join(dir, ACCOUNT_FILE), JSON.stringify({ schemaVersion: 1, userId: "abc", systemToken: "x", consoleBase: "https://x.test" }), "utf8")
  assert.equal(await store.loadAccount(), null)

  await writeFile(join(dir, ACCOUNT_FILE), "{not-json", "utf8")
  assert.equal(await store.loadAccount(), null)

  await assert.rejects(
    store.saveAccount({ consoleBase: "ftp://x.test", userId: "1", systemToken: "x" }),
    /账户凭据格式无效/,
  )
  await assert.rejects(
    store.saveAccount({ consoleBase: "https://x.test", userId: "1", systemToken: "line\nbreak" }),
    /账户凭据格式无效/,
  )
})

test("account fingerprints separate every credential component", () => {
  const base = { consoleBase: "https://www.packyapi.ai", userId: "1", systemToken: "token" }
  assert.notEqual(accountFingerprint(base), accountFingerprint({ ...base, consoleBase: "https://other.test" }))
  assert.notEqual(accountFingerprint(base), accountFingerprint({ ...base, userId: "2" }))
  assert.notEqual(accountFingerprint(base), accountFingerprint({ ...base, systemToken: "other" }))
  assert.equal(accountFingerprint(base), accountFingerprint({ ...base }))
})

test("cache is bound to account fingerprint, timezone and schema", async (t) => {
  const dir = await makeTempDir(t)
  const store = createStore(dir)
  const cache = {
    accountFingerprint: "fp-1",
    timezone: "Asia/Shanghai",
    updatedAt: 1234,
    rateLimitedUntil: 9876,
    account: { userId: "42", consoleBase: "https://www.packyapi.ai", balanceUsd: 3, usedUsd: 1 },
    days: { "2026-01-02": { fetchedAt: 1000, calls: 2, quota: 500000, byModel: {}, byToken: {} } },
    recent: [{ id: "1", model: "m", quotaUsd: 1 }],
  }
  await store.saveCache(cache)
  const loaded = await store.loadCache("fp-1", "Asia/Shanghai")
  assert.deepEqual(loaded, {
    schemaVersion: 1,
    accountFingerprint: "fp-1",
    timezone: "Asia/Shanghai",
    updatedAt: 1234,
    rateLimitedUntil: 9876,
    account: cache.account,
    days: cache.days,
    recent: cache.recent,
  })
  assert.equal(await store.loadCache("fp-2", "Asia/Shanghai"), null)
  assert.equal(await store.loadCache("fp-1", "UTC"), null)
  assert.equal((await stat(join(dir, CACHE_FILE))).mode & 0o777, 0o600)
  assert.equal((await stat(dir)).mode & 0o777, 0o700)

  await store.saveCache({ ...cache, accountFingerprint: "fp-2" })
  assert.equal(await store.loadCache("fp-1", "Asia/Shanghai"), null)
  await store.clearCache()
  assert.equal(await store.loadCache("fp-2", "Asia/Shanghai"), null)

  await writeFile(join(dir, CACHE_FILE), JSON.stringify({ schemaVersion: 99, accountFingerprint: "fp-1", timezone: "Asia/Shanghai", days: {} }), "utf8")
  assert.equal(await store.loadCache("fp-1", "Asia/Shanghai"), null)
})

test("atomicWriteJson creates missing directories and leaves no temporary file behind", async (t) => {
  const dir = await makeTempDir(t)
  const nested = join(dir, "nested", "data.json")
  await atomicWriteJson(nested, { ok: true })
  assert.deepEqual(JSON.parse(await readFile(nested, "utf8")), { ok: true })
  const entries = await readdir(join(dir, "nested"))
  assert.deepEqual(entries, ["data.json"])
})
