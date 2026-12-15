(async function bootPackyPage() {
  "use strict"

  const DEFAULT_PORT = 3928
  let port = DEFAULT_PORT
  let serviceTarget = ""

  try {
    const ready = window.magpie ? window.magpie.ready : undefined
    await (typeof ready === "function" ? ready() : ready)
  } catch {}

  try {
    const options = await window.magpie?.options?.get?.()
    const configuredPort = Number(options?.port)
    if (Number.isInteger(configuredPort) && configuredPort >= 1024 && configuredPort <= 65535) {
      port = configuredPort
    }
  } catch {}

  try {
    const service = window.magpie?.service
    if (typeof service === "string" && service.trim()) {
      const resolved = new URL(service.trim(), window.location.href)
      if (resolved.protocol === "http:" || resolved.protocol === "https:") {
        if (!resolved.pathname.endsWith("/")) resolved.pathname = `${resolved.pathname}/`
        serviceTarget = resolved.href
      }
    }
  } catch {}

  if (!serviceTarget) serviceTarget = `http://127.0.0.1:${port}/`

  const manualLink = document.getElementById("manualLink")
  if (manualLink) manualLink.href = serviceTarget

  let refresh = document.querySelector('meta[http-equiv="refresh"]')
  if (!refresh) {
    refresh = document.createElement("meta")
    refresh.httpEquiv = "refresh"
    document.head.appendChild(refresh)
  }
  refresh.content = `8;url=${serviceTarget}`

  window.setTimeout(() => {
    window.location.replace(serviceTarget)
  }, 220)
})()
