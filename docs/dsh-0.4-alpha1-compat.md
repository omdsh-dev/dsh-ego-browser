# DSH 0.4.0-alpha.1 兼容性审计与适配报告（dsh-ego-browser 0.18.0 前置工作）

- 审计基线：本仓库 `bf9bcc4`（v0.17.3）；对比宿主版本 `0.4.0-alpha.1`（npm dist-tag `alpha`，发布于 2026-12-23）与 `0.3.0-rc.4`（npm `latest`）/ `0.3.0-rc.5`（npm `next`）。
- 证据来源：预解包包 `D:\AIWORK\.tasks\dsh-040-alpha1\`；额外 `npm pack` 到工作区外临时目录（`D:\AIWORK\.tasks\dsh-040-audit`）的旧版本对照包（`0.3.0-rc.4`、`0.3.0-rc.5`、`typert-protocol@0.2.2-rc.1`、`cordis-plugin-loader@1.2.1`、`cordis@4.2.2-alpha.3`、`dsh-client-web`、`dsh-client-ui-react` 等），以及在本 worktree 安装后实测运行（Node v24.17.0、pnpm 11.7.0）。
- 所有相对路径引用默认指被审计 npm 包内的 `package/` 目录；本仓库文件另注明。

## 结论速览

面向 `0.4.0-alpha.1` 不需要破坏性运行时代码改写：本插件用到的 host API 在 0.3.0-rc.4 → 0.4.0-alpha.1 之间绝大多数 **源码逐字节一致**，其余差异为增量重构或注释/版本号调整，且代码本身已做了能力探测（`settings.register` 缺失回退、`systemPrompt.section` 探测、可选 slot `slots.inject`）。

真正需要处理的是三类问题：

1. **既有功能缺陷在 0.4 同样存在（非 0.4 新引入）**：`toolProfile: auto` 依赖的 `{ when }` 在 `0.3.0-rc.4/rc.5` 和 `0.4.0-alpha.1` 都已被宿主忽略（#144），挂载时按浏览器进程存活激活（#148）同样不受宿主版本影响。详见第 5 节独立判断。
2. **开发/类型依赖版本严重滞后**：`devDependencies` 原先锁 `@deepseek-ai/dsh-typert-protocol@0.2.2-rc.1`、cordis `~4.1.0`，而 pnpm 将 `peerDependencies` 按最低满足版本自动装到 `dsh-tools@0.1.2-rc.1`、`dsh-settings@0.1.2-rc.1`。`pnpm typecheck` 实际上一直在对 0.1.2 类型做检查。本次已对齐 0.4 alpha 类型并通过真实 0.4 类实测。
3. **pnpm 11.7 默认 24h `minimumReleaseAge` 拦截刚发布的传递包**：0.4 alpha 的依赖图里有几个包发布不足 24 小时，导致 `pnpm install` 及 pnpm 脚本前置依赖检查（`verifyDepsBeforeRun`）报 `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`。已通过精确版本豁免解决（见 2.4）。

manifest 层面的 `@deepseek-ai/dsh-client-ui-settings-plugins` 残留（#146）由 lead 负责，本次 **刻意不改那三行** 以免和 lead 的 worktree 冲突；审计结论是它在 0.4 同样不会阻塞加载。

---

## 1. 按严重度排列的发现

### 高（既有问题，0.4 未修复）：`toolProfile: auto` 在 0.3 / 0.4 退化为 `full`（#144 与 #148）

证据：

- `@deepseek-ai/dsh-tools` `0.4.0-alpha.1` 的 `src/index.ts:168` 声明并实现 `register(tool: ToolDefinition): () => void`；`0.3.0-rc.4` 与 `0.3.0-rc.5` 的 `lib/types/index.d.ts:77` 也完全相同，均为 **1 个形参**。JS 调用多传第二个参数 `{ when }` 会被静默忽略。
- 本插件 `src/index.ts:2778` 仍写 `ctx.tools.register(tool, autoLazy ? { when: () => autoToolsActivated } : undefined)`；`ToolDefinition`（`dsh-tools/src/contracts.ts` `ToolDefinition` + `dsh-llm/src/types.ts:510-521` `ToolSchema`）没有任何 `when` / `enabled` 字段。因此 `auto` 下 38 个工具全部无条件注册进层链。
- 现有 `tests/tool-profile-auto.test.ts` 全绿是因为它自带的 mock `register(tool, options)` 实现了 `options.when` 过滤（测试文件第 55–62 行）。也就是说 CI 验证的是一个 0.3/0.4 宿主并不具备的行为。
- 宿主条件/延迟机制的替代候选逐一核查均不能直接替代 `when`：
  - `ctx.tools.restrict({ allow, deny })`：在 `dsh-tools@0.4.0-alpha.1/src/index.ts:276` 对非作用域上下文直接抛错（本机实测原样报错）：`tools.restrict() requires a scoped context (agent.ctx): a context-global restriction would mask every agent — deny the tool for the intended agent instead`。插件 `apply(ctx)` 处于插件/root 非作用域上下文，不能用 `restrict` 做全局 `auto` 过滤；且它是静态名称集合掩码，不是步级谓词。
  - `ToolSchema.deferLoading?: true`：在 `dsh-tools/src/schema.ts:501` 定义，由 `dsh-llm` 消费（`dsh-llm/src/types.ts:510-516` 注释 "Uses Anthropic's defer_loading terminology"）。它面向模型路由的原生延迟加载（`tool-addition` / `tool-removal` developer message，`dsh-llm/src/content.ts:312-338`）。在**不支持 tool-update 的路由**上，`dsh-llm/src/content.ts:372-378` 的 fallback 会直接剥掉 `deferLoading` 并把所有工具作为 `immediateTools` 立即下发——同样退化为全量；且它的激活由 tool-search / 模型声明驱动，不等于"首次调用 ego_* 后补齐"。该字段在 `0.3.0-rc.4` 也已存在。
  - `ctx.tools.setRoot` / `include(registry)`：0.3/0.4 改为 root + 层（`ScopedLayers`）路由模型。注意 `ctx.tools.getAll()` 在未 `setRoot`（native 或 PTC root）时会抛 `ToolRegistryUnavailableError`（本机实测 `TOOL_REGISTRY_UNAVAILABLE`）；宿主组合里由 `@deepseek-ai/dsh-tool-registry-native`（`dsh-tool-registry-native@0.4.0-alpha.1/src/index.ts:31` 调用 `ctx.tools.setRoot`）负责挂载 native root，插件自身不应去 `setRoot` 覆盖宿主 root。延迟 `ctx.tools.register` 补注册在 native root 下立即可见（本机已实测）。
- #148：本仓库 `src/index.ts:2744-2748` 在 `toolProfile === 'auto'` 挂载时调用 `readBrowserStateWithFallback()`，若 `state.running` 就把 `autoToolsActivated = true`。这是进程级残留状态，不区分会话；在 `when` 被忽略后该 flag 本身已无宿主消费方（只影响 mock 测试），但一旦补上延迟注册，这行挂载探测就会立即变成 #148 的跨会话全量激活源。

### 中：开发/类型依赖钉在旧版本，掩盖了 0.3/0.4 类型契约

证据（修改前 `package.json` + 初次 `pnpm install` 输出）：

- `devDependencies` 原来为 `@deepseek-ai/cordis: ~4.1.0`、`@deepseek-ai/dsh-typert-protocol: 0.2.2-rc.1`；`peerDependencies` 均为 `>=0.1.2-rc.1`（typert 为 `>=0.2.2-rc.1`），pnpm 实际安装的是最低满足版本 `dsh-tools@0.1.2-rc.1`、`dsh-settings@0.1.2-rc.1`、`dsh-client-ui-slots@0.1.2-rc.1`。
- 0.4 宿主核心包的 peer/dep 基线：
  - `@deepseek-ai/dsh-tools@0.4.0-alpha.1/package.json`：peer `@deepseek-ai/cordis ~4.2.2-alpha.3`，依赖 `@deepseek-ai/schemastery ~3.20.2-alpha.3`。
  - `@deepseek-ai/dsh-settings@0.4.0-alpha.1/package.json`：peer `@deepseek-ai/schemastery ~3.20.2-alpha.3`（不是普通 dependency，因此根项目若装 `3.20.1` 会产生 peer 不匹配警告）。
  - `dsh-app-boot` / `dsh-typert-protocol` / `dsh-client-*` 在 0.4 的 peer 均为 cordis `~4.2.2-alpha.3`。

处理：将 dev 依赖与 schemastery 对齐到 0.4.0-alpha.1 图谱（见第 3 节），对齐后 `pnpm peers check` 输出 `No peer dependency issues found`，`tsc` 双 tsconfig 无错误通过。`peerDependencies` 的开放下界（`>=0.1.2-rc.1` / `>=0.2.2-rc.1`）保持不变，继续兼容 0.2 / 0.3 宿主。

### 中（工程链，非插件运行时）：pnpm 11.7 的 `minimumReleaseAge` 默认 24h 拦截新发布 alpha 依赖

- 现象：加入 0.4 devDeps 后，`pnpm install` 初次解析会自动往 `pnpm-workspace.yaml` 写 30 条精确豁免，但漏了已有其他版本条目的 `@deepseek-ai/cosmokit` 与 `@deepseek-ai/schemastery`；随后 `pnpm typecheck`（pnpm 11 前置 `verifyDepsBeforeRun` 会重跑 `install` 并做 lockfile supply-chain policy check）报：
  - `@deepseek-ai/cosmokit@1.10.2-alpha.3`（发布于 `2026-12-23T13:26:55Z`）
  - `@deepseek-ai/schemastery@3.20.2-alpha.3`（发布于 `2026-12-23T13:27:20Z`）
  均在 24h cutoff 之内，报 `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`。
- 排查还发现 pnpm 11.7 的 `minimumReleaseAgeExclude` 匹配规则（本机 `pnpm/dist/pnpm.mjs` 中 `createPackageVersionPolicy` / `evaluateVersionPolicy` / `parseVersionPolicyRule`，约 64037–64115 行）：
  - 每个规则按包名匹配，**遇到第一条匹配的包名规则就返回**，同包后面的条目会被遮蔽；
  - 多版本联合必须写在**同一条**里，用 `||` 分隔精确版本（如 `'@deepseek-ai/cosmokit@1.8.4 || 1.10.2-alpha.3'`）。
- 处理：`pnpm-workspace.yaml` 中每个包只保留一条 `||` 精确版本联合（保留原有的 `cosmokit@1.8.4`、`schemastery@3.18.3` 豁免，追加 0.4 alpha 所需的精确版本）。删缓存锁文件重解析后，`pnpm install` 校验通过且重复执行幂等，不再改写 `pnpm-workspace.yaml`。

### 低：manifest 中已删除的 `@deepseek-ai/dsh-client-ui-settings-plugins`（#146，0.4 实测不阻塞）

证据：

- npm 上该包最高发布版本停留在 `0.2.2-rc.5`（dist-tags `next: 0.2.2-rc.5`、`alpha: 0.2.2-alpha.3`，无 0.3 / 0.4 版本）；`@deepseek-ai/dsh-web-app@0.4.0-alpha.1/package.json` 的 dependencies 列表中也没有它。
- `dsh-app-boot@0.4.0-alpha.1` 源码 grep 无 `dsh.client` / `client.inject` 读取；其兼容门（见 2.2）只看 `engines.dsh` 或 `peerDependencies` 中 `@deepseek-ai/dsh*` 的包名。
- `dsh.client.inject` 由 `dsh-client-modules` 消费：
  - `src/protocol.ts:201-215` `parseDshClient` 只校验 `platform` 是 string、`inject` / `external` 是可选 string 数组，不要求目标包存在。
  - `@deepseek-ai/dsh-package-manifest/src/types.ts` `DshClientManifest.inject` 官方注释即为 `Informational package-name dependencies, not Cordis service injection`。
  - `src/client/system.ts:423-426` `arriveGraphRow`：`for (const packageName of row.inject) { const dependency = this.graphRows.get(packageName); if (dependency !== undefined) await this.arriveDependency(...) }`——缺失行直接跳过。`prune`（同文件 702 行附近）对不在 `graphRows` 中的 id 也只查空表、不会抛错。
  - 浏览器侧 Cordis 插件 fiber 的 `inject` 来自客户端模块自身导出的 `export const inject = ['slots', 'locale', 'connection']`（本仓库 `src/client/index.ts:203`），`ClientEntries.create` 调用 `loader.create({ name: id })` 时只传 `name`，并不把 `dsh.client.inject` 当成服务名去等 Cordis 服务。
- 结论：0.4 不会因此拒绝加载；按 #146 清理三处残留即可（`dsh.client.inject` 只留 `@deepseek-ai/dsh-client-locale`，删 `peerDependencies` 与 `peerDependenciesMeta` 对应项）。**本任务未改这三行**，留给 lead 的 #146 分支合入。

### 低：客户端个别遗留 slot / React peer 范围属陈旧声明（均不阻塞 0.4）

- `settings.plugin.item`：在 `dsh-client-ui-settings@0.4.0-alpha.1` 与 `dsh-client-ui-plugin-manager@0.4.0-alpha.1` 的 SlotMap 中均无声明。本仓库通过 `ctx.slots.inject('settings.plugin.item', ...)`（`src/client/index.ts:2065`）注册，`slots.inject` 对未声明 slot 只是挂起等待，无副作用；`settings.section` 与 `plugins.row.config` 仍然有效（见 2.5），因此设置入口存在。属于可选清理项。
- `peerDependencies.react` 为 `^18.2.0`：`dsh-client-ui-react@0.4.0-alpha.1/package.json` 依赖 `react ^19.3.1`，通过 `provides` 向模块表提供 `react`、`react/jsx-runtime`、`react-dom`、`react-dom/client` 等 id。宿主兼容门只检查 `@deepseek-ai/dsh` / `@deepseek-ai/dsh-*` peer（`plugin-compatibility.ts` `unmetRequirements`），`react` peer 又是 `optional: true`，不影响安装门；`src/client/index.ts` 仅用 `useSyncExternalStore`、`useRef` 等 React 18/19 共有 API（无 `defaultProps` / `ReactDOM.render` / `findDOMNode`）。可选后续把 peer 写成 `^18.2.0 || ^19.0.0`，本次为最小改动未动。
- `ToolDefinition.timeoutMs`：0.4 `contracts.d.ts` 注释说明超时由 `@deepseek-ai/dsh-tool-call-timeout-policy`（`tools/execute` wrapper）协作式执行，声明 `timeoutMs` 意味着工具会把 `exec.signal` 转发给协作实现。本插件继续声明 `TOOL_TIMEOUT_MS = 120_000` 不构成编译或加载问题。

---

## 2. 各 host API 域逐项核对（兼容项与证据）

### 2.1 `ctx.tools.register` 与 `ToolDefinition`

- `defineTool` 仍是 `dsh-tools` 根导出（`lib/types/index.d.ts:271` `export * from './schema.ts'`），签名 `(options: DefineToolOptions<S, O>) => ToolDefinition`；`src/index.ts` 内所有调用点均以 `DefineToolOpts = any` 传入 `name` / `description` / `parameters` / `output: { schema, render }` / `timeoutMs` / `execute`，0.4 全部接受（新增可选字段 `deferLoading`、`host`、`guidance`、`projectContent` 等不影响现有调用）。
- `commonOutputSchema`（`src/index.ts:2283-2290`）是 0.4 支持的 JSON Schema 子集（`type: 'object'`、`additionalProperties: true`、property `required: true`）；已在测试中对全部 38 个工具调用 0.4 真实 `projectToolSchema(tool, false)` 验证通过。
- `reg()` 对 `tool.description` 与 `tool.execute` 的就地修改在 0.4 类型下合法：`ToolSchema.description` 非 readonly，`ToolDefinition.execute` 是方法签名；运行时也实测通过。
- 0.4 `ToolsService` 构造需要 `systemPrompt`（`src/index.ts:114` `static inject = ['systemPrompt']`，构造函数调用 `ctx.systemPrompt.tools(...)` 注册 schema 投影器），并需要宿主选择 root（native root 由 `@deepseek-ai/dsh-tool-registry-native` 挂载）。在真实 Cordis 4.2.2-alpha.3 `Context` + `ToolsService` + `NativeToolRegistry` 下运行本插件 `apply()`，full 与 lite 注册和 fiber dispose 注销均符合预期。

### 2.2 manifest（`engines`、`dsh.client`、`bundle.patch`）与 `dsh-app-boot` 校验

- `engines.dsh`：`dsh-app-boot@0.4.0-alpha.1/src/plugin-compatibility.ts` 与 `0.3.0-rc.4` 完全一致（该文件不在两版 diff 列表里）。
  - `unmetRequirements`（55–74 行）：只要 `engines` 自己有 `dsh` 字段，就用 `semver.satisfies(runtimeVersion, range, { includePrerelease: true })` 检查 `engines.dsh`，**完全忽略 `peerDependencies`**；无 `engines.dsh` 时才遍历 `peerDependencies` 中 `@deepseek-ai/dsh` 或 `@deepseek-ai/dsh-*`。
  - 本插件 `engines.dsh` 与 `dsh.engines.dsh` 均为 `>=0.1.2-rc.1`（两者必须一致，已有测试钉住），`includePrerelease: true` 下 `0.4.0-alpha.1` 满足 `>=0.1.2-rc.1`，无需改动上界。`tests/plugin-compat.test.ts` 的 `VERIFIED_HOSTS` 已补入 `0.3.0-rc.4` 和 `0.4.0-alpha.1`。
- `dsh.client`：`package.json` 声明 `{ platform: 'web', inject: [...] }`，`exports['./client']` 为字符串 `./lib/client.js`，符合 `client-modules/src/index.ts:201-211` `clientExportOf`（接受 string 或 `{ default: string }`）和 `parseDshClient`。
- `dsh.bundle.patch`：`dsh-package-manifest/src/types.ts` `DshBundleManifest.patch` 仍为 `string | string[]`；`dsh-app-boot` 的 `profile.ts` diff 仅为 `Object.hasOwn(PROFILE_TEMPLATES, name)` 防原型键查找与注释压缩；loader `1.2.1` → `1.2.2-alpha.3` 的 `src/` diff **只有** `src/config/isolate.ts`（对 `isolate` / `intercept` 键跑 `normalizeServiceName`）。`cordis.patch.yml` 的 `- insert: [{ id: ego-browser, name: "dsh-ego-browser" }]` 格式与包名规则不变。
- `dsh-plugin.json`（根目录，`manifestVersion: "0.15"`，`x-dsh-tui`）**不被** `dsh-app-boot` 或 `dsh-package-manifest` 读取。注意 `dsh-package-manifest/src/types.ts:34` 的 `manifestVersion?: 1` 指的是 **`package.json.dsh.manifestVersion`**，与本仓库根目录 `dsh-plugin.json` 不是同一文件。根 `dsh-plugin.json` 面向 `dsh-tui` 宿主（其 npm 上没有 `@deepseek-ai/dsh-tui` 包，属单独分发），未在 0.4 TUI 构建上实测（见第 4 节）。

### 2.3 `ctx.settings` 与 schemastery volatile / 配置形态

- `@deepseek-ai/dsh-settings` 的 `src/` 在 `0.3.0-rc.4` 与 `0.4.0-alpha.1` 之间 `diff -rq` 为空（逐字节一致）。`lib/types/index.d.ts` 中没有 `register` 方法，暴露 `describe`、`update`、`replace`、`mutate`（`src/index.ts:350` `async update(ns: string, patch: object, expectedRevision?: number)`）。
- 本插件 `src/settings.ts:100` 已做 `typeof service.register !== 'function'` 分支：改用 `liveSource` 合并 `ctx.config`（或 loader 传入的 `config`）读取活值，并订阅 `settings/document-updated`。`dsh-settings@0.4.0-alpha.1/src/index.ts:319、340` 仍在 `describe()` 更新时 emit 该事件，`ns` 参数为 `entry.options.id`（本插件 loader 行 id 即 `ego-browser`）。`src/gateway.ts` 的 `settings.update(ns, patch)` 签名匹配。
- `isUnloading` 数值守卫（`ctx.fiber.state === 4 || 5`）：在 `@deepseek-ai/cordis@4.2.2-alpha.3` 的 `lib/types/fiber.d.ts:94-95` 中 `FiberState` 仍为 `DISPOSED = 4`、`UNLOADING = 5`，一致。
- volatile schema 跨副本互操作：
  - loader `1.2.2-alpha.3/src/config/diff.ts:7-8` 用 `schema?.['~standard'].vendor === 'schemastery'` 识别 schemastery，不依赖 `instanceof`；`diff.ts:18` 检查 `schema.meta.volatile`。实测 `Config` 的 `['~standard'].vendor === 'schemastery'`。
  - `dsh-settings/src/schema.ts` `plainSchema` 用 `new z(schema.toJSON())` 在宿主自己的 schemastery 实例上重建，再按 `dict` / `inner` / `list` 与 `node.meta.volatile` 遍历——纯结构遍历，跨副本安全（已在测试中模拟该 round-trip）。
  - cosmokit 的 volatile 引用标记键是全局注册表 Symbol：`const write = Symbol.for("cosmokit.volatile.write")`（`@deepseek-ai/cosmokit/lib/index.js:83`），`isVolatile` / `volatileEntries` / `updateVolatile` 基于该 Symbol，因此插件打包内 schemastery 产出的 `Volatile` 引用与 loader 的 `cosmokit@1.10.2-alpha.3` 跨副本互通。`unwrapVolatile` 的符号名兜底检查也匹配该命名。
- `src/config.ts` 继续使用 `@deepseek-ai/schemastery`（fork 版）的 `.volatile()`；本次把该依赖从 `^3.18.3`（解析到 `3.20.1`）调到 `~3.20.2-alpha.3`，与 0.4 `dsh-settings` 的 peer 完全一致并消除唯一 peer 警告。

### 2.4 `@deepseek-ai/dsh-typert-protocol`（Remote / TypertRemoteService）

- `0.4.0-alpha.1` 与 `0.3.0-rc.4` 的 `src/` 与 `lib/types/`（除 `.map`）逐字节一致。
- 与旧 devDep `0.2.2-rc.1` 对比：
  - `lib/types/index.d.ts` 完全相同（`TypertRemoteService` 构造 `(ctx: Context, serviceKey: string, options?: TypertGatewayBindingOptions)`、`Remote(endpoint)` 重载、`remoteMethods(service): readonly RemoteMethodMarker[]` 均不变）。`.d.ts` 仅 `json-value.d.ts`、`remote-error.d.ts` 有差异。
  - 运行时 `lib/index.js` 变化三处：
    1. `RemoteError` 由 `extends Error` 改为 `extends HarnessError`（从 `@deepseek-ai/dsh-error` 导入），因此 0.4 包运行时需要 `@deepseek-ai/dsh-error`——这是 0.4 宿主自带包，且我们 external 引用宿主侧 `dsh-typert-protocol`。
    2. `provideInvocationAccessor` 改用 `ctx[Context.root]` 替代 `ctx.root`（`lib/index.js:362-365`），与 Cordis 4.2 的 symbol root 键约定一致，必须用 Cordis 4.2 环境运行（宿主 0.4 即 4.2.2-alpha.3）。
    3. `isRemoteJsonValue` 改用 `hasPlainPrototype`（`@deepseek-ai/dsh-util-values`），允许跨 realm 的 plain object/array，仍拒绝 `undefined`、非有限数、`-0` 等。本插件 `egoBrowser/status` 与 `egoBrowser/watch` 返回值均为普通 JSON 可序列化对象（`normalizeWatchRequest` 也刻意省略 undefined 字段），实测 `isRemoteJsonValue` 为 `true`。
- `src/remote.ts` 手工驱动 decorator factory 的 `markRemote` 与 0.4 的 `Remote` 内部实现（`remoteDecorator` → `addMarkerInitializer` → `context.addInitializer` → 写 `version: 1` 原型描述符）完全匹配；`lib/remote.js` 保持 lazy `import('./remote.js')`，不在无 gateway / headless 环境强加载可选 peer。
- 已在真实 Cordis 4.2.2-alpha.3 `new Context()` 上实例化 `EgoRemoteGateway`：服务注册键与 `typertRemote.namespace` 均为 `'egoBrowser'`，root `reflect.props` 增加 `egoBrowser` 与 `invocation`；对 `ctx.get('egoBrowser')`（Cordis 4.2 返回的服务代理对象）调用 `remoteMethods` 返回 `status`、`watch` 两个 `invocation.kind === 'direct'` 标记。注意 Cordis 4.2 下 `ctx.get(...)` 返回代理，因此断言用行为与标记检查，而非 `===` 原实例引用。

### 2.5 客户端 slot / locale / store 与模块表

- `dsh-client-ui-slots` 与 `dsh-client-store` 的 `src/` 在 `0.3.0-rc.4` → `0.4.0-alpha.1` 零差异；`dsh-client-locale` 仅 `src/locales/ru.ts` 文案差异。`locale.register(ns, { zh, en })`、`locale.bind(ns)` 与宿主自带 `ui-settings-shell`（`src/client/index.ts:42-44`）用法一致；`createSnapshotStore` 仍由 `@deepseek-ai/dsh-client-store` 根导出（`src/client/index.ts:132`）。
- Slot 名核对（0.4）：
  - `settings.section`：`dsh-client-ui-settings/src/client/contract/slots.ts:75`（`kind: 'list'`, `scope: 'root'`），注释要求注册项携带 `id`、`order`、`label`——本仓库 `src/client/index.ts:2081-2088` 三者齐全。
  - `settings.section.icon`：同文件 `:83`（`inline: true`），注释要求 `id` 与目标 section 的 `id` 相等——本仓库传 `id: 'ego-browser'`（`:2094`），一致。
  - `plugins.row.config`：`dsh-client-ui-plugin-manager/src/client/slot-contract.ts:347`（`kind: 'keyed'`）——本仓库在 `:2059` 传了 `key`（`...#ego-browser`）。
  - `sidebar.right.pane.tab`：`dsh-client-ui-sidebar-right@0.4.0-alpha.1/src/client/index.ts:242` 声明（`keyed`, `scope: 'session'`），本仓库传 `key`。
- 模块表 require 解析（0.4 重写的 `client/system.ts`）：
  - 产物 `lib/client.js` 中全部外部 `require(...)` 只有两处：`require("react")` 和 `require("@deepseek-ai/dsh-client-store")`。
  - `dsh-client-web@0.4.0-alpha.1/src/platform.ts` 的 `PLATFORM_MODULES`（隐式基线列表）同时包含这两个 id；`dsh-client-store` 由 shell 静态表种入（`src/seed.ts:34`），`react` 由 `ui-react`（`immediately: true`）的 `provides` 提供。因此本插件不声明 `dsh.client.external` 也能在 0.4 模块表中同步解析，不会因新增 `external` 规则而报 `require(...) missed the module table`。

### 2.6 其它 host 服务用法

- `ctx.subprocess.spawn`：`dsh-subprocess@0.4.0-alpha.1/lib/types/types.d.ts:69-95` `SubprocessSpawnSpec` 的 `cwd` 在 TS 类型中为必填（运行时 seam 要求显式目录），已核查 `src/index.ts` 全部 6 处 `subprocess.spawn` 均传 `cwd: process.cwd()`；`stdio`（`stdin: { data }`、`stdout/stderr: { maxBytes, spill }`）、`graceMs`、`env`、`signal` 与返回句柄 `done` / `collected.stdout.readFrom` 字段全部匹配。
- `ctx.webServer.register`：`dsh-host-webserver@0.4.0-alpha.1/lib/types/index.d.ts:74、99-107、262`：`kind` 允许 `'exact' | 'prefix'`（本插件 cast-server 用 `'exact'`、gateway 用 `'prefix'`），`auth` 允许 `'anonymous' | 'required' | 'deny' | fn`（本插件传 `'required'`），`handler(req, res, peer?)` 与 `RegisterRouteOptions` 兼容。
- `ctx.systemPrompt.section`：`dsh-system-prompt@0.4.0-alpha.1` 保留 `section(section: PromptSection): () => void`，`text` 支持字符串或回调函数；本插件 `src/rules.ts` 做了 `typeof systemPrompt.section === 'function'` 探测，安全降级。
- `ctx.get('agents')` / `sessionProjections` / `attachments` 均为可选链 + 能力探测调用，0.4 Cordis `Context` 提供 `ctx.get`。

---

## 3. 本次改动清单

1. `package.json`
   - `devDependencies`：
     - `@deepseek-ai/cordis`: `~4.1.0` → `~4.2.2-alpha.3`（与 0.4 宿主一致）
     - `@deepseek-ai/dsh-typert-protocol`: `0.2.2-rc.1` → `0.4.0-alpha.1`
     - 新增 `@deepseek-ai/dsh-tools`: `0.4.0-alpha.1`（覆盖 pnpm 自动装的 `0.1.2-rc.1` 最小 peer，让 typecheck 真正面向 0.4）
     - 新增 `@deepseek-ai/dsh-settings`: `0.4.0-alpha.1`（同理）
   - `dependencies['@deepseek-ai/schemastery']`: `^3.18.3` → `~3.20.2-alpha.3`（满足 `dsh-settings@0.4.0-alpha.1` 的 peer `~3.20.2-alpha.3`，消除唯一 peer 警告；运行时与 0.2/0.3 宿主经 `~standard`、`meta`、`toJSON`、`Symbol.for` 跨副本兼容）。
   - **未改**：`version`（仍为 `0.17.3`）、`engines.dsh` / `dsh.engines.dsh`（`>=0.1.2-rc.1` 开放下界已兼容 0.4 alpha）、`peerDependencies` 与 `dsh.client.inject`（避免与 lead 的 #146 改动冲突）、`src/index.ts` 的 `auto` 逻辑与 `src/client/index.ts`。
2. `pnpm-workspace.yaml`
   - 在 `minimumReleaseAgeExclude` 中以**每包单条 `||` 精确版本联合**补充 0.4.0-alpha.1 依赖图内发布未满 24h 的精确版本豁免（保留原有 `cosmokit@1.8.4`、`schemastery@3.18.3`），修复 `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION` 及同包规则遮蔽问题。未使用包名通配或关闭 `minimumReleaseAge`。
3. `src/types.ts`
   - 仅更新 `ToolRegistrar.register` 的 JSDoc 注释，准确说明 0.2.x 支持 `options.when`，而 0.3.x / 0.4.0-alpha.1 为一参签名并忽略多余参数（类型签名本身不变，保持对 0.2 与测试 bench 的结构兼容；无运行时产物变化）。
4. `tests/plugin-compat.test.ts`
   - `VERIFIED_HOSTS` 增加 `'0.3.0-rc.4'`、`'0.4.0-alpha.1'`。
5. `tests/dsh-0.4-compat.test.ts`（新增，10 个用例）
   - manifest / `dsh.client` / `bundle.patch` / peer 下界对 0.4 的声明检查；
   - 在真实 `@deepseek-ai/cordis@4.2.2-alpha.3` `Context` + 0.4 `ToolsService` + 0.4 `NativeToolRegistry` root 上通过 `ctx.plugin(apply, ...)` 挂载本插件：full 注册 38 个工具、逐个 `projectToolSchema` 成功、fiber `dispose()` 后全部注销；lite 精确等于 `LITE_TOOL_NAMES`；
   - 固化 0.4 真实注册表行为（`register.length === 1`、忽略 `{ when }`、unscoped `restrict` 抛错），作为 #144 的证据钉；
   - 在真实 Cordis 4.2 上实例化 `EgoRemoteGateway` 并验证 `typertRemote` 绑定、`ctx.get('egoBrowser')` 代理上的 `remoteMethods`、0.4 `isRemoteJsonValue` 对 status/watch 结果通过；
   - `Config` 的 `~standard` 品牌、`meta.volatile` 经 `new z(Config.toJSON())`（模拟 `dsh-settings` `plainSchema`）保留、`unwrapVolatile` 解包与 `resolveConfig` 正确解析。

### 验证命令与结果（均在最终提交树上执行）

| 命令 | 结果 | 说明 |
|---|---|---|
| `pnpm install` | 通过 | `Lockfile passes supply-chain policies`，重复执行幂等，`Done` |
| `pnpm peers check` | 通过 | `No peer dependency issues found` |
| `pnpm typecheck` | 通过 | `tsc -p tsconfig.json && tsc -p tsconfig.client.json` 均无错误（面向 0.4.0-alpha.1 类型） |
| `pnpm test` | 通过 | Test Files **92 passed / 3 skipped (95)**；Tests **947 passed / 8 skipped (955)**（改动前基线为 91/3 文件、937/8 用例；新增 1 个文件 10 个用例） |
| `pnpm build` | 通过 | tsdown 三产物（host `lib/index.js`+`lib/remote.js`、client `lib/client.js`、worker `bin/ego-cast-worker.mjs`）全部构建成功 |

注：`lib/` 与 `bin/` 在本仓库为 git 跟踪产物，但仓库未提交 `pnpm-lock.yaml`（`.gitignore` 忽略），本次无锁文件解析得到的 tsdown `0.23.11` / `ws` 版本与上次提交产物存在纯打包器格式漂移（如数字十六进制字面量、`__copyProps` 模板、闭包内联），与本次源码改动无关（本次唯一 `src` 改动是类型接口 JSDoc，不产生 JS）。为保持最小 diff，`pnpm build` 验证通过后已用 `git checkout -- lib bin` 回滚这些纯构建漂移文件，回滚后重新跑过 `pnpm typecheck` 和 `pnpm test` 仍全绿。

---

## 4. 没有验证到的部分（限制）

- **未启动完整 DSH 0.4.0-alpha.1 桌面/Web 宿主进程做端到端运行**：没有实际把插件装进 `$DSH_HOME/profiles/<name>` 走 loader 完整启动、WebSocket RPC 链路（`typertGateway` SRC 发现 → `connection.rpc` 调用）、真实 Chrome 浏览器会话或浏览器客户端面板渲染。上述 Remote 与 Tools 验证是在 vitest/Node 中调用 0.4 真实类与真实 Cordis 上下文完成。
- **`settings/document-updated` 在运行态宿主的事件投递**：验证了 `dsh-settings` 源码会 emit 该事件、事件名与 ns 匹配，但未在真实 loader + SettingsService + 多 fiber 实例下触发一次真实 `settings.mutate` 并断言推送链路收到。考虑到 `dsh-settings` 与 loader `entry.ts` 在 0.3.0-rc.4 → 0.4.0-alpha.1 间源码未变，回归风险低。
- **`dsh-plugin.json`（TUI manifest）在 `dsh-tui` 0.4 的校验**：`dsh-tui` 不在预下载包集内，npm 也无 `@deepseek-ai/dsh-tui` 包；`manifestVersion: "0.15"`、`presentation.dsh/v1alpha1`、`tui.dsh/v1alpha1` SettingsSection 的兼容性未对 TUI 0.4 源码核对。
- **Cordis `SettingsBridge` 的 `SHARED_SCOPE_KEY` 全局缓存**：`src/settings.ts` 的 `getSharedScope()` 使用 `globalThis` Symbol 缓存 `scope`，而 0.1.7+ 已不走 `scope` 分支（无 `register`），多 fiber 分支在 0.4 只会走 `liveSource`；未额外改这段历史逻辑。

---

## 5. 对 #144 / #148 的独立判断与 0.18.0 建议

### 在 0.4 上怎么做才对？

**结论：放弃 `{ when }` 与 `deferLoading`，用「只注册核心 + 首次调用后补注册」的延迟注册；挂载时不要用浏览器进程存活状态触发激活。**

1. **为什么不用宿主新机制**：
   - 0.4 没有条件注册 API（`register(tool)` 1 参数）；`restrict` 明确要求 scoped context 且只是静态名称掩码。
   - `deferLoading` 是模型路由级延迟声明：不支持 tool-update 的路由会立即全量下发（`dsh-llm/src/content.ts:372-378`），且激活时机由工具搜索/声明决定，不能保证"首次 ego_* 调用后补齐"。依赖它会再次得到一个"部分模型上退化为 full"的 `auto`。
2. **延迟注册在 0.4 的正确姿势**：
   - `apply()` 同步段内先建好核心 disposer 收纳容器并挂一次 `ctx.effect(() => () => disposeAll())`（不要在异步工具回调里再新注册 `ctx.effect`，避免 fiber 正在卸载时追加副作用）。所有补注册的 disposer 统一放入该集合。
   - `toolProfile === 'auto'` 挂载时只调 `ctx.tools.register(tool)` 注册 `AUTO_CORE_TOOL_NAMES`（8 个），其余 30 个（当前代码注释写 29，测试常量 `38 - 8 = 30`）`defineTool` 产物留在闭包 `pending` 数组里，**不调 `ctx.tools.register`**。
   - 在 `reg` 包装的核心工具 `execute` 里：首次任意 `ego_*` 调用先翻转 `activated` 标志并同步遍历 `pending` 执行 `ctx.tools.register(t)`（把 disposer 收进集合、清空 `pending`），再执行原工具体。补注册发生在工具执行前，因此即使模型下一步想调长尾工具也已就位；`ctx.tools.register` 内部会 emit `tools/change` 通知 prompt 组装层刷新。
   - **删掉 `src/index.ts:2744-2748` 挂载时的 `readBrowserStateWithFallback()` 激活分支**：这正是 #148 的跨会话污染源，且在浏览器未运行/已残留进程时都与"本会话是否首次使用浏览器"无关。
   - `full` / `lite` 分支完全不变；不要再传 `{ when }`（0.3/0.4 忽略，0.2 上延迟注册本身同样成立，因此**无需按版本分叉**，同一套延迟注册路径即可覆盖 0.2 / 0.3 / 0.4）。
   - 顺带修正注释与 `dsh-plugin.json` / `src/config.ts` 中 `auto` 描述里的工具数量不一致（描述写 8 核心 / 实际长尾 30），以及让测试不要再用自实现 `when` 的 mock 冒充宿主行为。

3. **#148 的"只在本会话内保持"要不要做严格按会话隔离？**
   - 本插件 `ctx` 是非作用域（root 层）上下文，`ctx.tools.register(tool)` 注册进插件层后对该 root 下所有可见 scope 生效；在 root ctx 上调用延迟补注册，**任何一个会话首次调用 `ego_*` 后，其他并行会话也会看到长尾工具**（但只限插件本次挂载期间，新会话重挂载后回到 8 核心）。
   - 若接受「**按插件挂载周期内首次 ego_* 调用一次性激活并保持（不随浏览器进程残留误激活，且避免 prompt cache 反复抖动）**」——这是改动最小、与 `src/index.ts:2738-2741` 原设计意图（"never back... thrash the prompt cache. State lives in this mount's closure"）最一致的做法。对 #148 可在 issue 里说明：跨会话污染来自"残留浏览器进程触发挂载即激活"，去掉该触发源后新会话启动时一定是 8 核心；首次使用后保持全量是为了缓存稳定。
   - 若维护者要求字面意义的「只在本会话内可见并保持」，0.4 下可行路径是 `ctx.tools.include(customRegistry)`（其 `get(name, scope)` / `getAll(scope)` 会带 viewing scope 查询，按 scope 记录激活集合并配合 `tools/change` 通知），或在每个 Agent 作用域上下文上注册——复杂度与 prompt cache 影响都明显更高，建议不要塞进同一个热修 PR 里硬做。

### 0.18.0 应不应该修？

**应该，而且建议 #144 与 #148 作为一个改动一起修。**

- `auto` 是设置面板里公开可选的档位（`dsh-plugin.json`、`src/config.ts` 文案宣称"空闲省约 71% 工具定义 token"），但在当前主支持目标 0.3.x 和即将到来的 0.4.0-alpha.1 上它**100% 失效等同 `full`**，且现有单测因 mock 造假无法发现。对 0.18.0 这是一个真实用户可感知的功能 bug，不是 alpha 专属边缘问题。
- 修复面小、完全基于现有稳定 API（`register` + disposer + `ctx.effect`），在 0.2 / 0.3 / 0.4 行为一致，与 PR #143（Retina DPR）和 #146（删失效 peer/inject）互不冲突。
- 推荐落地顺序：lead 合入本兼容分支与 #143/#146 → 在 0.18.0 内单独提交 #144/#148 延迟注册改造（同步重写 `tests/tool-profile-auto.test.ts`：mock `register` 只记录真实注册表，`admittedNames()` 直接等于 `registry.keys()`，断言挂载只注册 8 个、残留浏览器 `running: true` 也不扩量、首次 `ego_*` 调用后补齐 38 个且只补一次、dispose 后清零）。

---

## 6. Lead 实现记录（0.18.0 最终方案）

第 5 节的「最小」选项之外，0.18.0 实际采用了**字面意义的分会话隔离**：`apply()` 挂载时只把 8 个核心工具调用 `ctx.tools.register(tool)`；30 个长尾 `ToolHandle` 留在闭包 `autoDeferred` 中，不注册。`tool.execute` 的 wrapper 在**该会话首次调用任意 ego_\* 工具**时，通过 `exec.agent.ctx.tools.register(tool)` 把长尾注册进调用方 agent 的 scope（用 `agent.ctx.effect(() => dispose)` 回收；agent scope / 插件 dispose 时一并撤销）。没有 agent-scoped 注册能力的宿主才回退成 root scope 一次性补注册。顺带删除了挂载时的 `readBrowserStateWithFallback()` 激活分支。

已在 `tests/dsh-0.4-compat.test.ts` 中用 **真实的 0.4 ToolsService + NativeToolRegistry + dsh-scope.createScope** 验证：两个 agent scope A/B 初始都只有 8 个核心；A 调一次 `ego_help` 后 A 可见 38 个、B 仍 8 个、root 层仍 8 个；B 自己首次调用后也补齐 38 个；销毁 A 的 scope 不影响 B；root 层始终没有被补注册。另在 `tests/tool-profile-auto.test.ts` 覆盖挂载时浏览器在运行也不预激活、无 agent scope 的回退、dispose 回收。

仍未做完整 DSH 0.4 宿主进程 E2E（见第 4 节）。
