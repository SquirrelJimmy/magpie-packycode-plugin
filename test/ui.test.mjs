import test from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import vm from "node:vm"

const root = new URL("../", import.meta.url)
const read = (path) => readFile(new URL(path, root), "utf8")

test("package manifest declares a zero-dependency magpie provider with a sandboxed service page", async () => {
  const pkg = JSON.parse(await read("package.json"))
  assert.equal(pkg.name, "magpie-packycode")
  assert.equal(pkg.version, "0.3.0")
  assert.equal(pkg.type, "module")
  assert.equal(pkg.main, "./index.mjs")
  assert.equal(pkg.exports["."], "./index.mjs")
  assert.equal(Object.keys(pkg.dependencies || {}).length, 0)
  assert.equal(pkg.scripts.test, "node --test test/*.test.mjs")
  assert.equal(pkg.engines.node, ">=22")
  assert.equal(pkg.magpie.maxConcurrency, 4)
  assert.deepEqual(pkg.magpie.permissions, [])
  assert.deepEqual(pkg.magpie.options, { port: 3928, retentionDays: 90, timezone: "" })
  assert.equal(pkg.magpie.page.file, "page/index.html")
  assert.equal(pkg.magpie.page.icon, "page/icon.svg")
  assert.deepEqual(pkg.magpie.page.service, { port: 3928, option: "port" })
  assert.equal(pkg.magpie.page.titles.zh, "PackyCode 用量")
  assert.match(pkg.magpie.icon, /^data:image\/svg\+xml;base64,/)
  const icon = await read("page/icon.svg")
  assert.equal(Buffer.from(pkg.magpie.icon.split(",")[1], "base64").toString("utf8"), icon)
  assert.match(icon, /viewBox="0 0 64 64"/)
  assert.equal((icon.match(/<path\b/g) || []).length, 3)
  assert.equal(icon.includes(">P<"), false)
  assert.ok(pkg.files.includes("README.md"))
})

test("dashboard markup is same-origin only, CSP-friendly and contains no inline script or handlers", async () => {
  const html = await read("web/index.html")
  assert.match(html, /<meta name="packy-token" content="__PACKY_TOKEN__">/)
  assert.match(html, /<link rel="icon" href="\.\/icon\.svg" type="image\/svg\+xml">/)
  assert.match(html, /<script src="\.\/app\.js" defer><\/script>/)
  assert.match(html, /<link rel="stylesheet" href="\.\/app\.css">/)
  assert.match(html, /<img class="brand-mark" src="\.\/icon\.svg"/)
  assert.equal(/(?:src|href)="\/(?!\/)/.test(html), false)
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false)
  assert.equal(/\son[a-z]+\s*=/i.test(html), false)
  assert.equal(/<iframe\b/i.test(html), false)
  assert.equal(html.includes('type="password"'), true)
  assert.equal(html.includes("系统访问令牌"), true)
  assert.equal(html.includes("公告 · 网站地址更新"), true)
  assert.equal(html.includes("不再支持中国大陆直接访问"), true)
  assert.equal(html.includes('href="https://packyapi.net"'), true)
  assert.equal(html.includes('href="https://packyapi.ai"'), true)
  assert.equal(html.includes("https://cf.api.fan"), true)
  assert.equal(html.includes("https://slb-v1.api.fan"), true)
  assert.equal(/aria-hidden="true">P<\/span>/.test(html), false)
  assert.equal(html.includes("id=\"dailyChart\""), true)
  assert.equal(html.includes("id=\"modelRows\""), true)
  assert.equal(html.includes("id=\"tokenRows\""), true)
  assert.equal(html.includes("id=\"recentRows\""), true)
})

test("dashboard script uses the per-run token header, relative API routes and text-only rendering", async () => {
  const script = await read("web/app.js")
  assert.equal(script.includes('"X-Packy-Token"'), true)
  for (const route of ["api/bootstrap", "api/overview", "api/sync", "api/account"]) {
    assert.equal(script.includes(route), true, `missing route ${route}`)
  }
  assert.equal(script.includes("new URL(path, state.baseUrl)"), true)
  assert.equal(script.includes("textContent"), true)
  assert.equal(script.includes("createElementNS"), true)
  assert.equal(/\.innerHTML\s*=/.test(script), false)
  assert.equal(/\beval\s*\(/.test(script), false)
  assert.equal(/new Function\b/.test(script), false)
  assert.equal(/document\.cookie/.test(script), false)
  assert.equal(/fetch\(\s*["'`]https?:/.test(script), false)
  assert.equal(script.includes("window.localStorage"), true)
})

test("bridge page references only local plugin assets and waits for magpie.ready", async () => {
  const html = await read("page/index.html")
  assert.match(html, /<meta http-equiv="refresh" content="8;url=http:\/\/127\.0\.0\.1:3928\/">/)
  assert.match(html, /<a id="manualLink" href="http:\/\/127\.0\.0\.1:3928\/">/)
  assert.match(html, /<script src="_magpie\/bridge\.js"><\/script>/)
  assert.match(html, /<script src="boot\.js"><\/script>/)
  assert.match(html, /<img class="mark" src="icon\.svg"/)
  assert.equal(html.includes('<div class="mark" aria-hidden="true">P</div>'), false)
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false)
  const boot = await read("page/boot.js")
  assert.equal(boot.includes("window.magpie.ready"), true)
  assert.equal(boot.includes("options?.get"), true)
  assert.equal(boot.includes("window.magpie?.service"), true)
  assert.equal(boot.includes('resolved.protocol === "http:" || resolved.protocol === "https:"'), true)
})

async function runBoot({ magpie, href, hasMeta = true }) {
  const code = await read("page/boot.js")
  const replaced = []
  const manualLink = { href: "" }
  const meta = hasMeta ? { content: "" } : null
  const appended = []
  const location = {
    href,
    replace(url) {
      replaced.push(url)
    },
  }
  const window = {
    magpie,
    location,
    setTimeout(fn) {
      fn()
      return 1
    },
  }
  const document = {
    getElementById(id) {
      return id === "manualLink" ? manualLink : null
    },
    querySelector(selector) {
      return hasMeta && selector.includes('meta[http-equiv="refresh"]') ? meta : null
    },
    createElement(tag) {
      return { tag }
    },
    head: {
      appendChild(node) {
        appended.push(node)
      },
    },
  }
  const context = vm.createContext({ window, document, URL })
  await vm.runInContext(code, context, { filename: "page/boot.js" })
  return { manualLink, meta, appended, replaced }
}

test("boot.js resolves a relative magpie.service URL and redirects to it", async () => {
  const magpie = {
    service: "",
    options: { get: async () => ({ port: 4123 }) },
  }
  magpie.ready = Promise.resolve().then(async () => {
    await Promise.resolve()
    await Promise.resolve()
    magpie.service = "./service"
  })
  const result = await runBoot({
    href: "https://magpie.local/api/plugin-pages/demo/index.html",
    magpie,
  })
  const expected = "https://magpie.local/api/plugin-pages/demo/service/"
  assert.equal(result.manualLink.href, expected)
  assert.equal(result.meta.content, `8;url=${expected}`)
  assert.deepEqual(result.replaced, [expected])
  assert.equal(result.appended.length, 0)
})

test("boot.js honors configured ports for the desktop loopback fallback", async () => {
  const result = await runBoot({
    href: "http://127.0.0.1:9999/page/index.html",
    magpie: {
      ready: Promise.resolve(),
      options: { get: async () => ({ port: 4123 }) },
    },
  })
  const expected = "http://127.0.0.1:4123/"
  assert.equal(result.manualLink.href, expected)
  assert.equal(result.meta.content, `8;url=${expected}`)
  assert.deepEqual(result.replaced, [expected])
})

test("boot.js rejects unsafe service schemes and invalid ports", async () => {
  const result = await runBoot({
    href: "https://magpie.local/api/plugin-pages/demo/index.html",
    magpie: {
      ready: async () => {},
      service: "javascript:alert(1)",
      options: { get: async () => ({ port: "not-a-port" }) },
    },
  })
  const expected = "http://127.0.0.1:3928/"
  assert.equal(result.manualLink.href, expected)
  assert.equal(result.meta.content, `8;url=${expected}`)
  assert.deepEqual(result.replaced, [expected])
})

test("boot.js creates a refresh meta when missing and defaults to port 3928", async () => {
  const result = await runBoot({
    href: "http://127.0.0.1:9999/page/index.html",
    magpie: undefined,
    hasMeta: false,
  })
  const expected = "http://127.0.0.1:3928/"
  assert.equal(result.manualLink.href, expected)
  assert.equal(result.meta, null)
  assert.equal(result.appended.length, 1)
  assert.equal(result.appended[0].tag, "meta")
  assert.equal(result.appended[0].httpEquiv, "refresh")
  assert.equal(result.appended[0].content, `8;url=${expected}`)
  assert.deepEqual(result.replaced, [expected])
})
