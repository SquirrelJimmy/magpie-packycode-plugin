# magpie-packycode

一个为 [magpie](https://usemagpie.ai) 编写的原创、轻量 PackyCode 自定义供应商插件。ESM、零运行时依赖、无构建步骤，Node.js 22 及以上可用。

它把三类信息分开处理：

- **推理 API Key**（`sk-` 开头）：在 magpie 里登录为 `packycode` 供应商账号，用于模型调用和按 Key 查询令牌额度。
- **令牌余额卡片**：magpie 原生 Usage 卡片、`magpie quota` 和 `GET /v1/magpie/quotas` 直接展示每个 API Key 的令牌余额。
- **控制台用量页面**：用 PackyCode 控制台的系统访问令牌 + 数字用户 ID 查询账户钱包余额，以及按模型、日期、PackyCode 令牌归集的真实消费记录。

本项目不 fork、不依赖，也不修改第三方 `egenchen/magpie-packycode` 插件的代码或资源。

## 公告

- 网站访问地址已更改为 `https://packyapi.net` 与 `https://packyapi.ai`（会跳转到 `www.` 控制台）。两个域名均不再支持中国大陆直接访问，账户、余额与服务数据不受影响。
- API 接入地址为 `https://cf.api.fan` 与 `https://slb-v1.api.fan`（请求使用 `/v1` 前缀）。
- 控制台用量接口与推理接口地址不同：令牌余额卡片和控制台用量页面仍固定访问 `https://www.packyapi.ai`。

## 功能

### 供应商接入

- 供应商 id：`packycode`，显示名：`PackyCode`。
- 通过 magpie 的 API Key 登录方式添加一个或多个 `sk-` 账号。
- 每个账号登录时可选择推理地址预设：`https://cf.api.fan/v1`（默认）、`https://slb-v1.api.fan/v1`，或自定义 Base URL。
- 自定义 Base URL 仅接受 `http://` 或 `https://` 地址，不能包含用户名、密码、查询串或片段；末尾 `/` 会被去掉。只填域名（如 `https://relay.example.com`）时自动补 `/v1`，填写带路径的地址（如 `https://relay.example.com/api/v1`）时保留该路径。自定义地址不会改变余额查询所使用的控制台地址。
- 推理地址按账号保存在登录 metadata 中，`loader` 与模型目录各自解析当前账号的地址；旧账号没有保存地址时使用默认地址（或测试环境覆盖地址）。
- 登录时可填写可选的账号备注（最多 32 个字符，例如“公司”“个人”），它作为 Magpie 账号列表和额度卡片里的账号显示名；留空时显示 API Key 尾号。备注只用于显示：账号判同仍以 API Key 本身为准，不同 Key 即使备注相同也不会合并（依赖 Magpie 的 `auth.same` 钩子）。
- 按模型支持的端点自动选择协议包：
  - `anthropic` → `@ai-sdk/anthropic`（`/v1/messages`）
  - `openai-response` → `@ai-sdk/openai`（`/v1/responses`）
  - `openai` → `@ai-sdk/openai-compatible`（`/v1/chat/completions`）
  - `gemini` → `@ai-sdk/google`
- 模型目录优先取 `GET https://www.packyapi.ai/api/pricing` 与当前 Key 的 `GET <该账号 Base URL>/models`（预设地址下即 `/v1/models`）交集；无交集、请求失败或离线时回退到随包快照 `catalog.snapshot.json`，模型条目使用该账号的推理地址。只展示聊天类模型。
- 自定义 `fetch` 只对当前账号配置的推理 origin 注入 `Authorization: Bearer <api key>`，且请求路径必须位于该账号 Base URL 的路径下；会先剥离调用方传入的授权、`x-api-key`、`x-goog-api-key`、Cookie 等头，并禁用自动跟随重定向；流式响应不缓冲、不重试。
- 目录读取失败不会阻断对话路由。

### 令牌余额卡片

`auth.usage(getAuth, provider)` 调用 `GET https://www.packyapi.ai/api/usage/token/`，使用对应 API Key 的 Bearer 鉴权。

- 将 `total_available / 500000` 作为 USD 余额放入钱包窗口，供 magpie 卡片与路由使用（余额为 0 会被路由视为用尽）。
- 有限额度且 `total_granted > 0` 时，额外附一个 `aside: true` 的“令牌已用”百分比窗口（不参与路由）。
- 无限额度只显示“不限额（仍受账户余额约束）”，不虚构百分比。
- 令牌名显示为 `plan`，`expires_at` 有效时显示到期时间。
- 成功结果缓存 60 秒；失败时可在 15 分钟内回退到最近一次快照，同时明确带上错误提示；超过窗口后只显示错误，不把缺数据当成 0。
- 429 遵守 `Retry-After`（过长的等待不阻塞请求），5xx/超时最多重试一次。

### “PackyCode 用量”页面

在 magpie 的插件页面中打开 **PackyCode 用量**（`PackyCode Usage`）。

首次打开会引导填写控制台凭据：

1. 在 PackyCode 个人设置中生成**系统访问令牌**；
2. 在个人设置页顶部找到**数字用户 ID**；
3. 填入页面并保存，服务端会先请求 `GET /api/user/self` 验证成功后才保存。

注意：这里使用的是**系统访问令牌 + 数字用户 ID**，不是推理用的 `sk-` API Key。系统访问令牌和用户 ID 只保存在本机插件数据文件中，页面接口不会把它们返回给浏览器。

页面展示：

- 账户钱包余额、已用额度、分组、请求次数（来自 `/api/user/self`）；
- 今日 / 7 天 / 30 天消耗汇总：实际扣费、请求数、输入/输出 tokens、缓存 tokens（日志提供时）、平均每请求费用；
- 按模型汇总的消耗排行，可按费用、调用数或 tokens 排序；
- 每日消耗柱状图（纯 SVG）；
- 按 PackyCode 令牌名归集的消耗；
- 最近 30 条脱敏消费记录；
- 同步时间、手动刷新、部分数据提示、警告与错误横幅；
- 更新或清除控制台凭据，支持明暗主题与窄屏布局。

页面顶部同步展示官网地址变更公告，并提供 `packyapi.net` / `packyapi.ai` 的入口链接。页面标志与插件卡片图标使用 PackyCode 官网 `/logo.svg` 的官方标记（重新着色并适配方形），写入 `page/icon.svg` 与 `package.json` 的 `magpie.icon`。

金额换算沿用 New API / PackyCode 控制台口径：`1 USD = 500000 quota`。页面金额是控制台消费日志的 `quota` 汇总，**不乘模型单价、不按 magpie 本地价格估算**。它覆盖所有使用该 PackyCode 账户的客户端，因此可能大于只经过 magpie 的本地用量。

## 安装

要求：

- magpie `0.1.6542`（本插件在该版本的环境下开发与测试）；
- Node.js `>= 22`（仅运行测试和本地开发需要；magpie 插件宿主自带运行环境）。

在本目录执行：

```bash
magpie plugin add ./
```

安装前请确认 magpie 中还没有使用 `packycode` 这个 provider id 的插件；同一个 provider id 只能由一个插件服务。

安装后登录供应商并添加 API Key：

```bash
magpie plugin login packycode
```

登录时会先选择推理地址：CF（默认）、SLB 或自定义 Base URL；只有选择自定义时才需要填写地址。地址选择会随账号保存。最后会询问可选的账号备注（如“公司”或“个人”），留空则沿用默认显示。备注和地址都随账号保存；已有账号需要更换地址或添加/修改备注时，用同一把 Key 重新登录即可更新原账号，不会新增一条。

多个账号可使用 `--account` 分别登录，或在 magpie 客户端中管理。查看原生命令行额度卡片：

```bash
magpie quota
```

在已运行的 magpie 客户端中，如果页面没有立刻出现，可按 magpie 插件管理器的提示关闭再启用本插件（宿主进程重载后才加载新清单）。

### 插件选项

默认选项：

```json
{
  "port": 3928,
  "retentionDays": 90,
  "timezone": ""
}
```

- `port`：本机用量页面服务端口，`1024..65535`，默认 `3928`。端口被占用时只记录非敏感警告，供应商与原生余额卡片仍可正常使用。
- `retentionDays`：日志缓存保留天数，`1..3650`，默认 `90`。
- `timezone`：日志按哪个时区的自然日归桶；留空使用系统时区，时区无效时回退 UTC。

可通过 magpie 的插件选项界面修改，或使用 CLI：

```bash
magpie plugin options "$PWD" '{"port":3928,"retentionDays":90,"timezone":"Asia/Shanghai"}'
```

本地目录插件按安装时的绝对路径识别，因此上面的命令要在本插件目录执行；`magpie-plugin-name` 这样的猜测短名不会被本地路径插件识别。修改端口、保留天数或时区后，需要让插件重新加载。端口被占用且不是本插件的另一个实例时，页面会无法访问；先释放端口或换一个可用端口。

## 页面如何连接本机服务

- 插件页面是一个极小的带路页：加载 `_magpie/bridge.js`，等待 `magpie.ready` Promise 完成后，再读取 `magpie.service` 与插件选项里的 `port`。
- 在 `magpie web` 场景下优先跳转到 `magpie.service`（由 magpie 将插件服务反代到 loopback）；桌面端直接跳转到 `http://127.0.0.1:<port>/`。带路页同时保留 8 秒 `meta refresh` 兜底。
- 真正的页面和 API 由插件自带的本机 HTTP 服务在 `127.0.0.1:<port>` 上提供。

### 本机服务安全边界

- 只绑定 `127.0.0.1`，不监听外网地址。
- 每次进程启动生成随机页面口令，通过 HTML 的 `<meta name="packy-token">` 注入；所有 `/api/*` 请求必须带 `X-Packy-Token`，服务端使用常量时间比较。
- 校验 Host 只允许 `127.0.0.1:<port>` / `localhost:<port>`；校验 Origin 只允许缺失、`null` 或同源，拒绝其他跨源请求。沙箱页面属于 opaque origin（`Origin: null`），服务只会为允许来源的 `/api/*` 响应返回 `Access-Control-Allow-Origin`（`null` 或原同源 loopback 地址）与 `Vary: Origin`，并响应 `OPTIONS /api/*` 预检（204，允许 GET/POST/PUT/DELETE 及 `X-Packy-Token, Content-Type` 请求头）；实际 API 请求仍必须通过页面口令校验。静态页面与资源不带 CORS 许可头，避免其他沙箱页面跨源读取注入了口令的 HTML。
- 静态文件仅允许固定白名单（`/`、`/index.html`、`/app.js`、`/app.css`、`/icon.svg`），页面资源使用相对路径以兼容 `magpie web` 的反代子路径；无目录列举、无任意文件或 URL 代理。
- 写接口仅接受 `application/json`，请求体上限 16 KiB，字段严格校验；控制台返回的用户可控文本在页面上一律通过 `textContent` / DOM API 渲染。
- 响应设置 `X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`Cache-Control: no-store` 和严格 CSP；`frame-ancestors` 包含 `'self' wails: *`，兼容桌面 WebKit 沙箱页面。
- 页面脚本全部同源、无内联脚本、无内联事件处理器、无外部字体/CDN；浏览器端不直接访问 PackyCode，也没有任意 URL 代理接口。

不要将本机端口通过隧道、反向代理暴露到局域网或公网；页面口令是面向本机浏览器的防跨站调用边界，不是远程用户认证系统。

## 凭据与数据文件

magpie 配置目录按以下顺序定位：

1. 环境变量 `MAGPIE_CONFIG_DIR`（测试/自定义配置目录用）；
2. 当前目录若已包含 `plugins.json`、`providers.json` 或 `usage.jsonl`；
3. `$XDG_CONFIG_HOME/magpie`；
4. `~/.config/magpie`。

本插件只写两个文件，均在配置目录下：

| 文件 | 内容 | 权限与行为 |
| --- | --- | --- |
| `packycode-usage-account.json` | 控制台地址、数字用户 ID、系统访问令牌、保存时间 | `0600`，目录 `0700`，临时文件 + rename 原子写；清除凭据时删除 |
| `packycode-usage-cache.json` | 按天聚合的模型/令牌用量桶、账户快照、最近 30 条脱敏记录、schema 版本、账号指纹、时区 | `0600`，原子写；不保存系统访问令牌；切换账号/时区或 schema 变化时清空 |

推理 API Key 不写入上述文件，由 magpie 自己的插件登录机制保存（`plugin-auth.json`）。`loader` 返回的 `apiKey` 为空字符串，真实 Key 只在自定义 `fetch` 发出的请求头里出现，避免通过 loader 选项暴露给其他插件。

控制台凭据仅发往固定地址 `https://www.packyapi.ai`；本机服务不提供可配置的任意控制台 URL，避免被页面请求利用为 SSRF。测试模式下可用环境变量覆盖两个端点，见下文。

## 同步、缓存与故障处理

- 账户余额和日志来自：
  - `GET /api/user/self`（账户余额、已用额度、分组、请求次数）；
  - `GET /api/log/self?type=2`（仅消费日志；闭区间 `start_timestamp` / `end_timestamp`，`page_size=100`，服务端按 `p` 翻页）。
- 日期按所选时区自然日切分。今日数据 TTL 60 秒，历史日期 24 小时；手动刷新强制重新抓取当前范围，并用整日新桶替换旧桶，不重复累加。
- 同一范围并发请求会合流到同一个在途同步；切换账号会中止旧同步并清除旧缓存。
- 如果上游因单次查询条数/时间跨度限制拒绝请求，会按天 → 6 小时 → 1 小时 → 1 分钟递归拆分；跨窗口按日志 id 去重。
- 单日达到 10000 条、窗口数达到 1500 或单窗口分页超过 100 页时停止，并标记 `partial`，页面显示“部分数据/已截断”，不冒充完整结果。
- 429 遵守 `Retry-After`（超过等待上限则直接报错）；5xx/网络错误/超时最多重试 3 次并退避。
- 401/403 JSON 鉴权失败提示系统访问令牌或用户 ID 无效；403 HTML 多为控制台 Cloudflare 验证，页面提示先用浏览器打开控制台 `https://www.packyapi.ai`（也可从 `https://packyapi.ai` 或 `https://packyapi.net` 进入）完成验证后再手动重试。插件不会绕过验证、不会自动登录，也没有密码/滑块登录。
- 上游失败时保留已有缓存数据，并在响应里附带警告、`accountStale`、上次成功时间与失败原因；首次没有数据时返回空数据与警告，不伪造 0 花费。

## 不做的事

- 不自动创建、轮换、删除 PackyCode 令牌，也不自动充值。
- 不提供密码/滑块登录、OAuth 或浏览器自动化。
- 不比较分组倍率、不做“最便宜分组”路由或自动故障切换。
- 不实现 `auth.calls`，不把控制台日志二次写入 magpie 的 Usage 账本，因此不会与 `magpie usage` 双计；页面也不替代内置 Usage 页面。
- v1 只支持一套控制台账号。推理 API Key 仍可通过 magpie 添加多个账号。
- 不展示图片/视频等非聊天模型。
- 控制台日志无法可靠归因到 magpie Agent、会话或 Gateway Key；只归因到 PackyCode 令牌名与模型。
- 日志里的缓存 tokens 只有在上游 `other` / `usage` 字段提供时才显示，否则显示 `—`；不根据 prompt tokens 猜测。
- 不按模型单价估算费用，也不把 `magpie usage` 的估算值混入控制台实际扣费。

## 开发与测试

无第三方依赖，无需构建：

```bash
node --test test/*.test.mjs
```

测试使用假上游与临时配置目录，覆盖：

- 模型目录的端点映射、随包快照、动态交集与回退；
- 每个账号的推理地址预设（CF / SLB）、自定义 Base URL 规范化与校验、旧账号回退、按账号解析模型目录与自定义 `fetch` 路径边界；
- API Key loader 的头剥离、Bearer 注入、跨源拒绝、流式透传；
- 令牌余额窗口、缓存、过期回退、429 `Retry-After`；
- 控制台鉴权头、日志解析、错误分类与重试；
- 账本自然日窗口、递归拆窗、重叠分页去重、partial、TTL、强制刷新替换、失败保留、并发合流与不含系统令牌的缓存；
- 本机服务的 Host/Origin/页面口令校验、沙箱 `Origin: null` CORS 与预检、CSP、安全头、账户验证保存/指纹隔离/清除、参数校验、端口占用；
- 页面清单（含官方图标 data URI 与 `page/icon.svg` 一致性）、公告与官网链接、无内联脚本、同源渲染与 `boot.js` 的跳转解析。

仅限本地假上游联调的环境变量：

```bash
PACKYCODE_TEST_MODE=1 \
PACKYCODE_TEST_CONSOLE_BASE=https://console.test \
PACKYCODE_TEST_INFERENCE_BASE=https://relay.test/v1 \
magpie plugin add ./
```

生产环境不要设置 `PACKYCODE_TEST_MODE`。真实 PackyCode 账号的日志权限、最大查询时间跨度、分页上限与字段内容由服务端策略决定，可能与假上游不同；如果控制台返回 `partial` 或错误，以页面提示为准。

## 目录结构

```text
index.mjs                 magpie 插件入口（默认导出 { id, server }）
catalog.snapshot.json     随包聊天模型快照
src/
  config.mjs              选项、环境变量与配置目录
  catalog.mjs             模型目录与协议映射
  provider.mjs            config/auth/provider 钩子、loader 与余额卡片
  packy-client.mjs        控制台与令牌额度 HTTP 客户端、错误分类与重试
  store.mjs               账户/缓存文件与权限
  time.mjs                时区与自然日窗口
  ledger.mjs              日志同步、拆窗、聚合与缓存
  server.mjs              仅本机 HTTP 服务、静态资源与 API
page/                     magpie 带路页
  icon.svg                官方标记适配的方形插件图标
web/                      用量页面（HTML/CSS/原生 JS）与页面图标
test/                     node:test 测试
```
