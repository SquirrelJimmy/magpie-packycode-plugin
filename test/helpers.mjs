import http from "node:http"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

export function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  })
}

export async function makeTempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "packycode-test-"))
  if (t && typeof t.after === "function") {
    t.after(() => rm(dir, { recursive: true, force: true }))
  }
  return dir
}

export function httpRequest(port, path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined
      ? null
      : Buffer.from(typeof body === "string" ? body : JSON.stringify(body))
    const finalHeaders = { ...headers }
    if (payload) {
      if (!Object.keys(finalHeaders).some((key) => key.toLowerCase() === "content-type")) {
        finalHeaders["content-type"] = "application/json"
      }
      finalHeaders["content-length"] = payload.length
    }
    const req = http.request(
      { host: "127.0.0.1", port, path, method, headers: finalHeaders },
      (res) => {
        const chunks = []
        res.on("data", (chunk) => chunks.push(chunk))
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8")
          let json = null
          try {
            json = JSON.parse(text)
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json })
        })
      },
    )
    req.on("error", reject)
    if (payload) req.write(payload)
    req.end()
  })
}

export function apiRequest(port, token, path, { headers = {}, ...options } = {}) {
  const merged = { ...headers }
  if (token !== null && token !== undefined) merged["x-packy-token"] = token
  return httpRequest(port, path, { ...options, headers: merged })
}

export function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}
