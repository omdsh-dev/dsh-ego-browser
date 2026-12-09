# ego-browser 架构与维护指南

> 本文档是**代码健康**的核心：让任何维护者（含未来的科研整合包）在改代码前先看懂结构，
> 知道"改哪里、怎么改、别踩什么坑"，从而避免深度冲突和"改不动"。

## 0. 一句话

这是一个 DSH 插件：**自带 ego-lite 运行时**，把浏览器自动化能力封装成 `ego_*` 结构化工具，
并提供**双后端实时观察窗 + 人机验证提醒 + 下载捕获**。

---

## 1. 顶层结构

```
ego-browser/
  package.json          # 版本号、build=语法校验、exports
  lib/index.js          # [后端] 插件入口 + 30+ ego_* 工具注册（权威）
  src/remote.ts         # [后端] Remote 服务 egoBrowser/status + egoBrowser/watch（前端走 connection.rpc，禁止轮询）
  lib/cast-server.js    # [后端] host 路由：把前端 /api/ego/* 转发到观察窗 worker
  lib/ffmpeg-installation.js # [后端] FFmpeg 检测、下载、校验与托管缓存
  lib/ffmpeg-manifest.js # 固定平台资源、版本、SHA-256 与 GitHub 镜像改写
  lib/client.js         # [前端] 右下角观察窗（通过 DSH 注入加载，单文件）
  bin/ego-cast-worker.mjs  # [后端] 观察窗 worker：attach 浏览器、SSE 实时画面、humanCheck
  bin/cdp-client.mjs       # CDP 请求/错误/事件封装
  bin/capture-manager.mjs  # watcher lease、单后端状态机、generation
  bin/capture-cdp.mjs      # control session + 单 target JPEG capture
  bin/capture-ffmpeg.mjs   # FFmpeg 进程与 fMP4 发布
  bin/ffmpeg-probe.mjs     # 可执行性、平台输入与 H.264 编码器探测
  bin/capture-platform.mjs # 平台来源/crop/argv
  bin/mp4-fragments.mjs    # 有界 ISO BMFF box parser
  runtime/              # vendored ego-lite 运行时（只读参照，本地改动见 runtime/PATCHES.md）
  docs/ARCH.md          # 本文件
```

**关键约定**：`lib/` 是唯一权威源。**不要**再建 `src/`、不要用 tsc 编译覆盖 lib
（v0.6.0 已删除 src 和 tsconfig，`npm run build` 只做语法校验）。

---

## 2. lib/index.js — 工具层（最大、最重要）

它内部已按职责清晰分区（虽然在一个文件里）：

| 行号段 | 职责 | 说明 |
|---|---|---|
| 顶部常量 | SENTINEL、探针、默认值 | 运行时哨兵、配置默认 |
| `withEgoLock` | 全插件工具互斥锁 | 所有 ego_* 串行，防争用同一浏览器 |
| `findChromeBinary` / `resolveEgoEnv` | Chrome 探测 / 环境自适应 | 找 Chrome/Edge/Brave，headless 兜底 |
| `runEgoScript` / `parseSentinel` / `withWarmupRetry` | 脚本执行引擎 | 每个工具 spawn `ego-browser nodejs` 跑一段 JS |
| `defineEgoTool` / `t()` | 工具封装基座 | 统一加锁 + 冷启动重试 + 输出 |
| `registerActionTools` | **大部分 ego_* 工具** | 用 `t({ name, description, parameters, buildScript })` 逐个注册 |
| `registerHelpAndDoctor` | ego_help / ego_doctor / ego_script / ego_captcha | 辅助工具 |
| `EGO_HELP_INDEX` / `HUMAN_CHECK_PROBE` | 工具索引文案 / 人机验证探针 | 数据为主 |

### 怎么加一个工具（新功能入口）
1. 在 `registerActionTools` 里 `reg(t({ name:'ego_xxx', description, parameters:{...}, buildScript:(args)=>\`…\` }))`
2. `buildScript` 返回一段会在 `ego-browser nodejs` 里执行的 JS（可用 `page/browser/taskSpaces/site/fetch/cdp`）
3. 结束后用 `console.log('@@DSH_RESULT@@'+JSON.stringify(payload))` 回传结构化结果
4. 在 `EGO_HELP_INDEX` 补一条；改完跑 `npm run build` 校验

### 注意
- 所有操作浏览器的工具**必须**走 `withEgoLock`（`t()` 会自动包）——不要绕过它
- 对话框类工具**不要在对话框弹出时**执行 `page.evaluate`（会挂起），用 CDP `Page.handleJavaScriptDialog`
- `fetch.server`（Node 侧）在 Windows runtime 会触发 libuv 崩溃——`ego_http` 默认走 `fetch.browser`

---

## 3. lib/client.js — 观察窗前端（单文件，受 DSH 注入机制限制）

受 `window.__ModuleLoader__.load({...})` 打包机制限制，**前端只能单文件**，不要拆物理文件。
内部按 section 组织：CSS → icons → apply() → 各交互/渲染函数。

维护时要同步注意：
- 数据源：`/api/ego/stream` 提供元数据、CDP JPEG 与 capture status；`/api/ego/video` 提供 FFmpeg 二进制 fMP4
- 宿主状态：executor 诊断 / 登录桥健康 / worker watch 状态统一来自宿主 Remote 服务 `egoBrowser/status`（`src/remote.ts`，经 `connection.rpc` 调用）；**不得**再用前端定时器轮询插件路由。刷新时机 = 面板挂载 / `connection/reset` / 窗口 focus / SSE `spaces` 帧（4s 节流）/ 用户动作
- 生命周期：浮窗/side Tab 通过 Remote 端点 `egoBrowser/watch`（action = start/switch/stop）获取/释放租约；组件逻辑隐藏或 dispose 时释放，`document.hidden` 不释放，以避免后台切换重建 WGC/FFmpeg
- renderer：CDP 用 `<img>` + rAF 最新帧；FFmpeg 用 generation-aware `MediaSource` + `<video>`
- 坐标交互：`makeDraggable`（球/窗口各自拖动）、`browserXY`（坐标逆映射）
- 键盘交互：画面点击聚焦透明 textarea；beforeinput/composition 发送 `Input.insertText`，控制键/快捷键发送 keyDown/keyUp。禁止 document 全局键盘监听
- 状态：`pageMeta`（vw/vh）、`frameCache`、`lastList`
- FFmpeg 设置：`/ego/api/ffmpeg-*` 读取宿主安装状态；未通过检测时 `<option value="ffmpeg">` 必须禁用，不能只依赖后端启动失败兜底
- 提醒条：`maybeShowLoginGuide` / `maybeShowCaptchaGuide`（读 `space.humanCheck`）

---

## 4. bin/ego-cast-worker.mjs — 观察窗 worker

独立 Node 进程，attach 到 agent 浏览器。控制面由 `TargetSessions` 持有，捕获停止时输入、viewport 与 humanCheck 不依赖 screencast session。`CaptureManager` 维护 lease、backend、target 与 generation；CDP/FFmpeg 后端只负责画面生产。JPEG 留在 SSE，fMP4 走独立二进制响应并处理背压。

watch lease TTL 为 120 秒，抵抗浏览器后台定时器节流。host 对 start/switch 使用 30 秒 POST 超时并透传 worker 状态；其他控制请求保持短超时。FFmpeg 能力探针不得使用 `spawnSync`，否则会阻塞 health 并触发 sibling worker 误替换。

CDP 帧必须使用 `params.sessionId` 作为 `Page.screencastFrameAck` 参数，同时使用事件外层 session 作为命令路由 session。不要再次把二者合并。

Windows FFmpeg 后端必须走 `Browser.getWindowForTarget` + Win32 顶层窗口枚举匹配 HWND，再使用 `gfxcapture`。禁止恢复 `gdigrab desktop` fallback：它会在 Chrome 被遮挡时串流用户前台应用。`h264_mf` 的能力探针必须使用真实 D3D11 窗口输入，不能用 `lavfi` 软件帧代替。

FFmpeg 二进制不属于 worker 生命周期。宿主 `FfmpegInstallationManager` 按自定义路径、PATH、托管缓存的顺序检测，并把最终 `ffmpegResolvedPath` 作为运行态配置传给 worker。托管下载必须固定 manifest 和 SHA-256，临时目录完成校验/解压/探测后才能原子发布；CDP 路径不得触发下载。

**观察窗「适配侧栏」`POST /api/ego/viewport`**：用 `Emulation.setDeviceMetricsOverride`（不是 `Browser.setWindowBounds`——Chrome 不会把窗口缩到约 500px 以下）。body 为 `{ targetId?, width, height, deviceScaleFactor? }` 应用，或 `{ targetId?, clear: true }` 清除；host 先校验并钳制（宽高取整并限制在 240×160 至 3840×2160，`deviceScaleFactor` 限制在 1–3 并保留两位小数）再转发 worker `/api/viewport`。覆盖只在持有它的 CDP session 上有效，所以 worker 对每个已适配 target 专门保留**一个** flat session（`src/worker/viewport-fit.ts` 的 `ViewportFitRegistry`，CDP 通过注入的 `call`/`on` 访问，可脱离浏览器单测），`clear` 或 detach 即还原，无需记住旧尺寸。已适配页面在 `/api/spaces` 与 SSE `spaces` 里带 `fit: { width, height, deviceScaleFactor }`（未适配则无此键）；观察窗消失超过 5 分钟且没有任何请求时，worker 会自动清除所有适配，避免 agent 浏览器停在侧栏宽度。

**带 `clip` 的 `Page.captureScreenshot` 会破坏页面的设备仿真**（Chrome 158 实测）：`clip.scale ≠ 1` 的截图在运行期间会临时改写页面的设备仿真，结束时写回它「开始时看到的状态」。后果有三层：(1) 在持有适配的 session 之外的 session 上截图，会把适配的 `deviceScaleFactor` 重置为 1；(2) 与 apply/clear 重叠，会让新覆盖丢失，或让刚清除的覆盖「复活」；(3) 两个来自不同 session 的带 clip 截图（至少一个 `scale ≠ 1`）在时间上重叠，页面视口会永久停在其中一个的临时尺寸（1280×813 的页面停在 960×610，侧栏 400×700 的停在 200×350），**不需要任何适配就会发生**。陷入 (2)(3) 之后再 apply 或 clear 都无法恢复（clear 只会回到那个尺寸），只有重新载入、导航（例如 `ego_navigate` 到当前 URL）或真实窗口尺寸变化（`Browser.setWindowBounds`）能恢复。不带 `clip` 的截图与 apply、clear 重叠（各 36 次），或与**另一个** session 上带 clip 的截图重叠（56 次），都无此副作用；但在**同一个** session 上，一张普通截图若在带 clip 截图进行期间启动，会把对方的临时仿真当成「开始时的状态」记下来，自己结束时写回——这之间若 apply 了适配，适配就被抹掉（实测 8 次里丢 7 次、6 次、1 次，取决于启动时机；不同 session 上 24 次全部正常）。

据此 worker 的规则是：**产出观察窗画面的路径不带 `clip`，并与同一页面上其他动仿真的操作排成一条队**。CDP 后端的 backstop 与适配后的补拍（`CdpCaptureBackend.refresh`）都是普通截图（帧宽是 Chrome 自己的像素宽；运行时以 `--force-device-scale-factor=1` 启动，所以就是 CSS 宽度，`vw`/`vh` 也是 CSS 像素），这顺带消除了「静止页面每 3 秒一张带 clip 的 backstop 截图，与 agent 的 `ego_screenshot`（clip，scale 为 1/dpr）重叠」这个原本就存在的风险。它们通过 `runExclusive` 进入 `ViewportFitRegistry.exclusive` 的串行队列，与同一页面的缩略图、apply/clear 互不重叠——这是为了避开上面「同一 session」的情形（缩略图和 backstop 在未适配页面上共用 worker 的控制 session）。`/api/snapshot`（缩略图必须缩小，没有别的办法）仍然带 clip，同样走这条队列，并且在已适配页面上改用持有适配的 session 截图，clip 的 `scale` 再除以该 session 的 `deviceScaleFactor`（那个 session 出图按设备像素，除后仍是 CSS 宽度）。

worker 管不到 agent 一侧的 `ego_screenshot`（执行器自己的 session，带 clip）：它会把已适配页面的 DPR 重置为 1，甚至让适配整个丢失，而 worker 登记表里这个适配还在。所以只要面板应用过适配，host 在每次 ego_* 脚本结束后（`runWithStaleSpaceRetry` 的 `finally`）会 fire-and-forget 地调用 worker 的 `POST /api/viewport/repair`（只在 host 与 worker 之间，不是 `/api/ego/*` 对外路由；没应用过适配时不发任何请求，worker 回报没有适配或已不在时 host 随即停手；该路由不算「观察窗仍在」，不会推迟 5 分钟自动清除）。worker 用 `Runtime.evaluate` 读页面的 `[innerWidth, innerHeight, devicePixelRatio]`，与登记的适配不符就在持有适配的 session 上重发——Chromium 会忽略与 session 已持有值完全相同的 set，所以先发宽度 +1 的再发真实值——120 ms 后复核，仍不符说明别的东西（页面脚本、浏览器缩放）可能在改视口，这个页面 30 秒内不再尝试（重新 apply 则立即恢复）。实测 `page.info`/`evaluate`/`snapshot`/`screenshot`（含一次脚本里连拍三张）以及带 `Emulation.setDeviceMetricsOverride` 的前导脚本之后，适配都在几十毫秒内恢复，之后 clear 仍能还原。

修复只覆盖**已适配**页面的漂移。缩略图与 agent 的带 clip 截图在几十毫秒内重叠（(3)），或 agent 的截图与 clear 重叠让清除丢失，页面会停在临时尺寸，没有任何仿真命令能救回来。根治需要缩略图也不用 clip（例如 worker 内自行缩小 PNG），这是后续工作。

`apply`/`clear` 应答后 Chrome 还要几十毫秒才把新视口交给渲染进程，而静止页面不会产生 screencast 帧，所以 worker 在 150 ms 防抖后主动补拍一帧并重发 `spaces`（`CaptureManager.refresh` → `CdpCaptureBackend.refresh`，`src/worker/settle.ts` 做按 target 的防抖）。

**手动释放 `POST /api/ego/release`**：与空闲回收共用同一个 `stopAgentBrowser`（`ego-browser --stop` 加 pid 确认），未运行返回 `{ ok: true, stopped: false }`，成功 `{ ok: true, stopped: true }`，失败 502。不动 worker 与 resident 执行器：下一次 `ego_*` 调用按冷启动路径重启浏览器。

**`POST /api/ego/open-window`** 可带可选 `sessionId`（1–200 字符，其他一律忽略）：开启会话级空间时页面落在该会话自己的 `dsh-agent-<sid8>` 空间，而不是共享的 `dsh-agent`。

**改动需重启 worker**（DSH 的 cast-server 检测到 worker 死后会重启，或手动重启）。
worker 与 lib/index.js 的探针逻辑（humanCheck）是两份相似实现——改动一处要同步另一处，
或后续抽公共文件（当前为规避跨运行时 import 风险保持两份）。

---

## 5. runtime/ — vendored 运行时（只读参照）

`runtime/` 来自 ego-lite（MIT），我们只做了少量本地改动：
- `cursor.mjs`：默认水印 Claude → DeepSeek（品牌）
- `task-spaces.mjs` / `transport.mjs` 等：针对性 bug 修复
- `chrome.mjs`：代理支持

**跟进上游 / 排查时**：每次改 runtime 请在 `runtime/PATCHES.md` 记录「改了什么 + 为什么」，
避免与上游合并时冲突到无从回溯。

---

## 6. 防冲突规范（最重要）
1. **lib/ 是唯一权威**：别建 src/，别 tsc 覆盖。
2. **改 lib/index.js 后记得同步已安装副本**（`~/.dsh/.external-plugins/ego-browser/lib/`）并
   `node --check`。前端/worker 改动需重启 DSH。
3. **加工具走 t() + withEgoLock**，补 help 索引。
4. **跨运行时（前端/worker/工具）的重复逻辑**改动时要同步两份，并标注「改动时同步」。
5. **发版本**：改 `package.json` 版本 → 更新 README 章节 → `git tag vX.Y.Z` branch 打 tag → push。
6. `npm run build` 只做语法校验，不生成/覆盖任何东西。
