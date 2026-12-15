import { normalizeOptions, resolveConfigDir } from "./src/config.mjs"
import { createProviderRuntime } from "./src/provider.mjs"
import { createUsageService } from "./src/server.mjs"

async function packyCodePlugin(input, options) {
  const normalized = normalizeOptions(options)
  const env = process.env
  const runtime = createProviderRuntime({ env })
  const service = createUsageService({
    options: normalized,
    env,
    configDir: resolveConfigDir({ env }),
  })
  service.start().catch(() => {
    console.warn("[packycode] 本机用量页面服务未能启动，供应商功能不受影响。")
  })
  return runtime.hooks
}

export default {
  id: "magpie-packycode",
  server: packyCodePlugin,
}
