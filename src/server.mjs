import { randomBytes, createHash, timingSafeEqual } from "node:crypto"
import { createServer } from "node:http"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import {
  effectiveTimeZone,
  endpointsFromEnv,
  normalizeOptions,
  resolveConfigDir,
} from "./config.mjs"
import {
  PackyError,
  abortError,
  createConsoleClient,
  createRequestGate,
  sleep,
} from "./packy-client.mjs"
import { createLedger } from "./ledger.mjs"
import { accountFingerprint, createStore } from "./store.mjs"

const BODY_LIMIT = 16 * 1024
const VERSION = "0.1.0"

function buildCsp(port) {
  const loopback = `http://127.0.0.1:${port} http://localhost:${port}`
  return [
    "default-src 'none'",
    `script-src 'self' ${loopback}`,
    `style-src 'self' ${loopback}`,
    `img-src 'self' data: ${loopback}`,
    `connect-src 'self' ${loopback}`,
    "frame-ancestors 'self' wails: *",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ")
}

const STATIC_FILES = new Map([
  ["/", { file: "web/index.html", type: "text/html; charset=utf-8", html: true, root: "web" }],
  ["/index.html", { file: "web/index.html", type: "text/html; charset=utf-8", html: true, root: "web" }],
  ["/app.js", { file: "web/app.js", type: "text/javascript; charset=utf-8", root: "web" }],
  ["/app.css", { file: "web/app.css", type: "text/css; charset=utf-8", root: "web" }],
  ["/icon.svg", { file: "page/icon.svg", type: "image/svg+xml; charset=utf-8", root: "page" }],
])

class HttpError extends Error {
  constructor(status, message, code = "http_error") {
    super(message)
    this.name = "HttpError"
    this.status = status
    this.code = code
  }
}

function applySecurityHeaders(res, port) {
  res.setHeader("Content-Security-Policy", buildCsp(port))
  res.setHeader("X-Content-Type-Options", "nosniff")
  res.setHeader("Referrer-Policy", "no-referrer")
  res.setHeader("Cache-Control", "no-store")
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return
  const text = JSON.stringify(payload)
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    ...extraHeaders,
  })
  res.end(text)
}

function sendText(res, status, text, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    ...extraHeaders,
  })
  res.end(text)
}

function tokenMatches(provided, expected) {
  if (typeof provided !== "string") return false
  const providedDigest = createHash("sha256").update(provided).digest()
  const expectedDigest = createHash("sha256").update(expected).digest()
  return timingSafeEqual(providedDigest, expectedDigest)
}

function packyErrorStatus(error) {
  switch (error.kind) {
    case "auth":
    case "config":
    case "parse":
      return 400
    case "rate_limit":
      return 429
    case "timeout":
      return 504
    case "challenge":
    case "network":
    case "server":
    case "upstream":
      return 502
    default:
      return 502
  }
}

function validateAccountInput(body, consoleBase) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "请求体必须是 JSON 对象。", "invalid_body")
  }
  const systemToken = typeof body.systemToken === "string" ? body.systemToken.trim() : ""
  if (!systemToken || systemToken.length > 4096 || /[\s\u0000-\u001f\u007f]/.test(systemToken)) {
    throw new HttpError(400, "系统访问令牌不能为空或包含空白字符。", "invalid_token")
  }
  const rawUserId = typeof body.userId === "number" ? String(body.userId) : body.userId
  const userId = typeof rawUserId === "string" ? rawUserId.trim() : ""
  if (!/^\d{1,20}$/.test(userId)) {
    throw new HttpError(400, "PackyCode 用户 ID 必须是数字。", "invalid_user_id")
  }
  return { consoleBase, userId, systemToken }
}

async function readJsonBody(req) {
  const contentType = String(req.headers["content-type"] || "").toLowerCase()
  if (!contentType.includes("application/json")) {
    throw new HttpError(415, "写接口只接受 application/json 请求。", "unsupported_media_type")
  }
  const contentLength = Number(req.headers["content-length"])
  if (Number.isFinite(contentLength) && contentLength > BODY_LIMIT) {
    throw new HttpError(413, "请求体过大。", "payload_too_large")
  }
  const chunks = []
  let total = 0
  try {
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buffer.length
      if (total > BODY_LIMIT) {
        throw new HttpError(413, "请求体过大。", "payload_too_large")
      }
      chunks.push(buffer)
    }
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw new HttpError(400, "无法读取请求体。", "invalid_body")
  }
  if (!total) throw new HttpError(400, "请求体不能为空。", "empty_body")
  let parsed
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } catch {
    throw new HttpError(400, "请求体不是有效的 JSON。", "invalid_json")
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "请求体必须是 JSON 对象。", "invalid_body")
  }
  return parsed
}

function publicAccount(account) {
  if (!account) return null
  return {
    userId: account.userId,
    consoleBase: account.consoleBase,
    savedAt: account.savedAt || null,
  }
}

export function createUsageService({
  options = {},
  env = process.env,
  configDir,
  fetchImpl = fetch,
  sleepImpl = sleep,
  now = Date.now,
  listenPortOverride,
  roots,
} = {}) {
  const normalized = normalizeOptions(options)
  const store = createStore(configDir || resolveConfigDir({ env }))
  const endpoints = endpointsFromEnv(env)
  const timeZone = effectiveTimeZone(normalized.timezone)
  const pageToken = randomBytes(32).toString("hex")
  const lifecycle = new AbortController()
  const requestGate = createRequestGate({ now, sleepImpl })
  let account = null
  let ledger = null
  let server = null
  let actualPort = null
  let started = false
  let initPromise = null
  let startPromise = null
  let mutationQueue = Promise.resolve()
  const baseRoots = roots || {
    web: fileURLToPath(new URL("../web/", import.meta.url)),
    page: fileURLToPath(new URL("../page/", import.meta.url)),
  }

  function createLedgerFor(accountRecord) {
    return createLedger({
      store,
      account: accountRecord,
      timezone: timeZone,
      retentionDays: normalized.retentionDays,
      now,
      fetchImpl,
      sleepImpl,
      gate: requestGate,
    })
  }

  async function ensureInit() {
    if (!initPromise) {
      initPromise = (async () => {
        const loaded = await store.loadAccount()
        if (loaded) {
          account = loaded
          ledger = createLedgerFor(loaded)
        }
      })().catch(() => {
        account = null
        ledger = null
      })
    }
    await initPromise
  }

  async function requireLedger() {
    await ensureInit()
    if (!account) {
      throw new HttpError(409, "尚未配置 PackyCode 控制台凭据。", "not_configured")
    }
    if (!ledger) ledger = createLedgerFor(account)
    return ledger
  }

  function enqueueMutation(task) {
    const run = mutationQueue.then(task, task)
    mutationQueue = run.catch(() => {})
    return run
  }

  function allowedHosts() {
    const port = actualPort ?? normalized.port
    return new Set([`127.0.0.1:${port}`, `localhost:${port}`])
  }

  function allowedOrigins() {
    const port = actualPort ?? normalized.port
    return new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`])
  }

  async function serveStatic(res, entry) {
    const root = baseRoots[entry.root]
    const filePath = `${root}${entry.file.replace(/^web\//, "").replace(/^page\//, "")}`
    let text
    try {
      text = await readFile(filePath, "utf8")
    } catch (error) {
      if (error?.code === "ENOENT") throw new HttpError(404, "资源不存在。", "not_found")
      throw error
    }
    if (entry.html) text = text.replaceAll("__PACKY_TOKEN__", pageToken)
    if (res.writableEnded || res.destroyed) return
    res.writeHead(200, {
      "Content-Type": entry.type,
      "Content-Length": Buffer.byteLength(text),
    })
    res.end(text)
  }

  async function handleRequest(req, res) {
    const host = String(req.headers.host || "").toLowerCase()
    if (!allowedHosts().has(host)) {
      sendText(res, 403, "Forbidden host")
      return
    }
    const originHeader = req.headers.origin
    const origin = originHeader === undefined ? undefined : String(originHeader)
    if (origin !== undefined && origin !== "null" && !allowedOrigins().has(origin.toLowerCase())) {
      sendJson(res, 403, { error: "拒绝跨站请求。", code: "forbidden_origin" })
      return
    }
    let url
    try {
      url = new URL(req.url || "/", "http://127.0.0.1")
    } catch {
      throw new HttpError(400, "请求地址无效。", "invalid_url")
    }
    const pathname = url.pathname
    const method = req.method || "GET"

    const staticEntry = STATIC_FILES.get(pathname)
    if (staticEntry) {
      if (method !== "GET") {
        sendText(res, 405, "Method Not Allowed", { Allow: "GET" })
        return
      }
      await serveStatic(res, staticEntry)
      return
    }

    if (!pathname.startsWith("/api/")) {
      throw new HttpError(404, "资源不存在。", "not_found")
    }

    if (origin !== undefined) {
      res.setHeader("Access-Control-Allow-Origin", origin === "null" ? "null" : origin)
      res.setHeader("Vary", "Origin")
    }

    if (method === "OPTIONS") {
      if (origin === undefined) {
        sendText(res, 405, "Method Not Allowed", { Allow: "GET, POST, PUT, DELETE" })
        return
      }
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE")
      res.setHeader("Access-Control-Allow-Headers", "X-Packy-Token, Content-Type")
      res.setHeader("Access-Control-Max-Age", "600")
      res.writeHead(204)
      res.end()
      return
    }

    if (!tokenMatches(req.headers["x-packy-token"], pageToken)) {
      sendJson(res, 401, { error: "未授权访问。", code: "unauthorized" })
      return
    }

    if (pathname === "/api/bootstrap") {
      if (method !== "GET") {
        sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "GET" })
        return
      }
      await ensureInit()
      sendJson(res, 200, {
        configured: Boolean(account),
        account: publicAccount(account),
        consoleBase: account?.consoleBase || endpoints.consoleBase,
        options: {
          port: actualPort ?? normalized.port,
          retentionDays: normalized.retentionDays,
          timezone: timeZone,
        },
        ranges: [1, 7, 30],
        version: VERSION,
      })
      return
    }

    if (pathname === "/api/overview") {
      if (method !== "GET") {
        sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "GET" })
        return
      }
      const rawRange = url.searchParams.get("range") ?? "1"
      if (!["1", "7", "30"].includes(rawRange)) {
        throw new HttpError(400, "range 只能是 1、7 或 30。", "invalid_range")
      }
      const rangeDays = Number(rawRange)
      const activeLedger = await requireLedger()
      const result = await activeLedger.overview({ rangeDays, cacheOnly: true })
      sendJson(res, 200, { configured: true, ...result })
      return
    }

    if (pathname === "/api/sync") {
      if (method !== "POST") {
        sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "POST" })
        return
      }
      const body = await readJsonBody(req)
      if (!Number.isInteger(body.rangeDays) || body.rangeDays < 1 || body.rangeDays > 366) {
        throw new HttpError(400, "rangeDays 必须是 1 到 366 之间的整数。", "invalid_range")
      }
      if (body.force !== undefined && typeof body.force !== "boolean") {
        throw new HttpError(400, "force 必须是布尔值。", "invalid_force")
      }
      const force = body.force !== false
      const activeLedger = await requireLedger()
      const result = await activeLedger.overview({ rangeDays: body.rangeDays, force })
      sendJson(res, 200, { configured: true, syncedAt: result.updatedAt ?? now(), ...result })
      return
    }

    if (pathname === "/api/account") {
      if (method === "PUT") {
        const body = await readJsonBody(req)
        const candidate = validateAccountInput(body, endpoints.consoleBase)
        const saved = await enqueueMutation(async () => {
          await ensureInit()
          const validationClient = createConsoleClient({
            consoleBase: candidate.consoleBase,
            userId: candidate.userId,
            systemToken: candidate.systemToken,
            fetchImpl,
            sleepImpl,
            now,
            gate: requestGate,
          })
          await validationClient.getSelf(lifecycle.signal)
          const candidateFingerprint = accountFingerprint(candidate)
          if (account?.fingerprint !== candidateFingerprint) {
            if (ledger) {
              ledger.abort()
              await ledger.flush()
              ledger = null
            }
            await store.clearCache()
            account = await store.saveAccount(candidate)
            ledger = createLedgerFor(account)
          } else {
            account = await store.saveAccount(candidate)
          }
          return account
        })
        sendJson(res, 200, { ok: true, configured: true, account: publicAccount(saved) })
        return
      }
      if (method === "DELETE") {
        await enqueueMutation(async () => {
          await ensureInit()
          if (ledger) {
            ledger.abort()
            await ledger.flush()
            ledger = null
          }
          await store.clearAccount()
          await store.clearCache()
          account = null
        })
        sendJson(res, 200, { ok: true, configured: false })
        return
      }
      sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "PUT, DELETE" })
      return
    }

    throw new HttpError(404, "接口不存在。", "not_found")
  }

  function handleFailure(res, error) {
    if (res.writableEnded || res.destroyed) return
    if (error instanceof HttpError) {
      sendJson(res, error.status, { error: error.message, code: error.code })
      return
    }
    if (error instanceof PackyError) {
      const headers = {}
      if (error.kind === "rate_limit" && error.retryAfterMs !== null) {
        headers["Retry-After"] = String(Math.max(1, Math.ceil(error.retryAfterMs / 1000)))
      }
      sendJson(res, packyErrorStatus(error), { error: error.message, code: error.kind }, headers)
      return
    }
    if (error?.name === "AbortError" || lifecycle.signal.aborted) {
      sendJson(res, 409, { error: "请求已取消或账户已切换，请重试。", code: "aborted" })
      return
    }
    sendJson(res, 500, { error: "本机服务处理请求时发生错误。", code: "internal_error" })
  }

  function start() {
    if (startPromise) return startPromise
    startPromise = new Promise((resolve) => {
      const httpServer = createServer((req, res) => {
        applySecurityHeaders(res, actualPort ?? normalized.port)
        handleRequest(req, res).catch((error) => handleFailure(res, error))
      })
      server = httpServer
      const onError = (error) => {
        httpServer.removeListener("listening", onListening)
        server = null
        if (error?.code === "EADDRINUSE") {
          console.warn(`[packycode] 本机用量页面端口 ${listenPortOverride ?? normalized.port} 已被占用，供应商功能不受影响。`)
          resolve({ started: false, reason: "EADDRINUSE" })
        } else {
          console.warn("[packycode] 本机用量页面服务未能启动，供应商功能不受影响。")
          resolve({ started: false, reason: error?.code || "listen_failed" })
        }
      }
      const onListening = () => {
        httpServer.removeListener("error", onError)
        actualPort = httpServer.address().port
        started = true
        resolve({ started: true, port: actualPort })
      }
      httpServer.once("error", onError)
      httpServer.once("listening", onListening)
      httpServer.listen(listenPortOverride ?? normalized.port, "127.0.0.1")
    })
    return startPromise
  }

  async function stop() {
    if (!lifecycle.signal.aborted) lifecycle.abort()
    if (ledger) {
      ledger.abort()
      await ledger.flush()
    }
    if (server?.listening) {
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(() => resolve()))
    }
    started = false
  }

  return {
    start,
    stop,
    getInfo() {
      return {
        started,
        port: actualPort,
        token: pageToken,
        configDir: store.configDir,
        consoleBase: endpoints.consoleBase,
        timezone: timeZone,
      }
    },
  }
}
