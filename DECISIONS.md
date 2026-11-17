# DECISIONS —— 合并决策与影响面（t35）

四栏制：假设 / 依据 / 待补项 / 影响面。凡「原文没写、只能这么定」的地方都在这里留痕。

| # | 假设 | 依据 | 待补项 | 影响面 |
|---|---|---|---|---|
| 1 | 包名 `dsh-butler`、目录 `plugins/dsh-butler/`、单包两个命令 | 任务书**从未规定**包名、目录、命令数（全文 112 行逐行读过，`grep -nE 'dsh-butler\|/dev-hub\|/dsh-plugin-team\|package\.json\|目录结构\|注册'` 零命中）。唯一命名证据是产品名（第 1 行标题、第 13/27/60/104 行称 Butler）与落盘目录（第 62 行 `$DSH_HOME/butler/work_orders`） | 若用户要求独立包名或分仓，改 `package.json` 的 `name` 与 `repository` 两处即可，目录可保留 | `package.json`、`cordis.patch.yml` 的 `id: dsh-butler-root`、README 标题 |
| 2 | 单包不是双包：`/dev-hub` 与 `/dsh-plugin-team` 是同一插件暴露的两个命令 | 第 9 行「本版只交付一件事：一句话进来，一份能开工的活派出去，一个结果回到用户眼前」——「一件事」指闭环，拆两个包会让使用者先装两个再理解谁调谁；第 104 行把「Butler」与「用户做的插件」并列为两个整体产物 | 无 | `src/commands/index.js` 的 `COMMANDS`（2 条）、`src/index.js` 的 `apply` |
| 3 | **落盘根改为 `$DSH_HOME/butler/work_orders`** | 任务书第 62 行原文：`$DSH_HOME/butler/work_orders/<id>/index.json`。原两包实现写的是 `$DSH_HOME/dev-hub/work_orders`，这是双包命名带出来的偏差，不是原文要求 | `$DSH_HOME` 实际值未取证，派生不出来时退化为纯内存 | `src/index.js` 的 `deriveRoot(config.workOrderRoot, ['butler','work_orders'])`；`memoryRoot` 同步为 `['butler','memory']` |
| 4 | **清掉「两包假设」9 类**，其中软依赖整套语义改为包内服务 | 单包之后「另一个插件没装」这个状态不存在。原语义是 `inject: { optional: ['pluginTeam'] }` + `E_CHAIN_NOT_INSTALLED` + `nextStep{install,where,back}` + 「装哪个/点哪里/装完怎么回来」，出处是 `docs/架构.md` §2/§12、dev-hub README 与 CHANGELOG、smoke 两条断言 | `docs/架构.md` 的 §2（40–64）、§6.3（209）、§6.4（216–235）、§8（300–311）、§15（402）需按单包口径改写——`docs/` 不在 t35 写面，只读未动 | `src/index.js` 的 `inject = { optional: [] }`；`src/lib/errors.js` 新增 `E_SUBACTION_NOT_IMPLEMENTED`；`tests/suite-hub.mjs` 里那两条断言改写为「同一包内 team 链转调成功」——**没有删掉留死断言**，而是换成单包下真实可测的语义 |
| 5 | `E_CHAIN_NOT_INSTALLED` 保留但收窄：只表示「`pluginTeam` 服务没注册上」这种装配 bug | 单包内该服务由 `apply` 自己 `provideService` 注册；注册失败属 bug，不是用户可修的状态。对外错误码字符串不变，避免破坏调用方分支 | 若将来允许「只装路由、不装团队」的裁剪安装，需要重新引入可恢复语义 | `src/lib/errors.js` 的 CODES 与 GUIDANCE；`src/services/hub-service.js` 的 `getPluginTeam` |
| 6 | 测试合并方式：保留两套原生命令套件，用 `tests/smoke.mjs` 作为汇总入口 | 重写 164 条断言既无必要也会引入新错；用 `execFileSync` 依次跑 `suite-hub.mjs` 与 `suite-team.mjs` 并汇总通过数，断言一条不丢 | 汇总入口依赖子进程；若将来要单进程跑，需把两套 suite 改造成可导出的函数 | `tests/smoke.mjs`、`tests/suite-hub.mjs`、`tests/suite-team.mjs`；`package.json` 的 `scripts.smoke` |
| 7 | `files` 白名单不含 `examples/` 与 `tests/` | 包保持干净；npm 用户走导出面自检（`node -e "import('dsh-butler')..."`），克隆仓库用户才跑 smoke/example | 无 | `package.json` 的 `files`；README 的「装完怎么确认能用」段 |
| 8 | 不写 `dsh.client`；不用 schemastery | 本包无 client 侧 UI；宿主 `Config` 导出形状未取证（沿用原 D-3/原 D-5 结论） | 若将来加 UI，`client.js` + `exports['./client']` + `dsh.client` 三件一起补；若取证到 Config 形状，可换 schemastery | `package.json` 的 `dsh` 段；`src/config.js` |

## 47 个文件 → 单包映射（对齐 t34）

| 原路径 | 新路径 | 处理 |
|---|---|---|
| `plugins/dev-hub/index.js` | `plugins/dsh-butler/index.js` | 保留（re-export） |
| `plugins/dev-hub/src/index.js` + `plugins/dsh-plugin-team/src/index.js` | `plugins/dsh-butler/src/index.js` | 合并：单次 apply，两个命令共用一套服务 |
| `plugins/dev-hub/src/config.js` + `plugins/dsh-plugin-team/src/config.js` | `plugins/dsh-butler/src/config.js` | 合并：按键取并集，默认值一份 |
| `plugins/dev-hub/src/lib/errors.js` + `plugins/dsh-plugin-team/src/lib/errors.js` | `plugins/dsh-butler/src/lib/errors.js` | 合并：码表并集 + GUIDANCE |
| `plugins/dsh-plugin-team/src/lib/{host-api,log,version}.js` | 同名 | 保留一份（dev-hub 的 log/version 与 team 的实现等价，取 team 版并改前缀） |
| `plugins/dev-hub/src/services/router.js` | `plugins/dsh-butler/src/services/router.js` | 保留（路由表唯一真源） |
| `plugins/dev-hub/src/services/hub-service.js` | 同名 | 保留（链执行器） |
| `plugins/dsh-plugin-team/src/services/{team-service,work-order-store,host-probe}.js` | 同名 | 保留各一份 |
| `plugins/dev-hub/src/commands/hub.js` | `plugins/dsh-butler/src/commands/dev-hub.js` | 改名（命令一个文件） |
| `plugins/dsh-plugin-team/src/commands/team.js` | `plugins/dsh-butler/src/commands/dsh-plugin-team.js` | 改名 |
| 两包 `src/commands/index.js` | `plugins/dsh-butler/src/commands/index.js` | 合并：两命令一张元数据表 |
| 两包 `src/commands/register.js` | `plugins/dsh-butler/src/commands/register.js` | 合并：一份注册适配点（含「怎么办」兜底 + logger 记 stack） |
| 两包 `src/tools/index.js` | `plugins/dsh-butler/src/tools/index.js` | 合并：一份工厂出两个工具 |
| 两包 `src/effects/index.js` | `plugins/dsh-butler/src/effects/index.js` | 合并：只订阅一次两条广播 |
| `plugins/dsh-plugin-team/src/{members,orchestrator,stages}.js` | 同名 | 保留（编制 / 编排 / 阶段表） |
| 两包 `tests/smoke.mjs` | `tests/suite-hub.mjs` / `tests/suite-team.mjs` + `tests/smoke.mjs` | 原样保留断言，只改导入路径与合并后的期望值；新 `smoke.mjs` 汇总 |
| 两包 `examples/minimal.mjs` | `plugins/dsh-butler/examples/minimal.mjs` | 合并成一个 |
| 两包 `README/CHANGELOG/DECISIONS/LICENSE` | 各一份 | 合并重写 |

## t39：`src/butler/` 遗留文件的处置

**来源**：未知。7 个文件 mtime 全为 2026-11-07 13:27–13:30，与 t35 合并产物的写入时段错开；内容一律是契约数据 + `throw new Error('TODO(butler/…): …')` 的签名，**没有一行可执行实现**；全包零 import 指向 `src/butler`，该目录也不 import 包内其他模块。判断是另一条并行支线（按任务书原文做「ButlerService + 六工具」设计）留下的骨架，从未接入装配。

**总判定**：7 个文件全部是骨架，**没有可「并」的现成实现**——任何「并进 services」都等于新写一份 schema 校验器 / 文件锁协议 / 工具层，属功能开发，不是清理。故整目录移出包外到 `docs/legacy/src-butler/`，包内不留无人 import 的死代码。

| 文件 | 行 | 导出面 | 它想解决什么 | 是否被现有实现覆盖 | 处置 |
|---|---|---|---|---|---|
| `schema.js` | 149 | `SCHEMA_VERSION` / `MAX_READABLE_SCHEMA_VERSION` / `WORK_ORDER_FIELDS` / 5 个 TODO 校验函数 | 任务书 §五 的 13 字段工单 schema 与逐字段校验 | 否。现有 `work-order-store` 只存 meta/goal/template/members/status/history/dispatchedTaskIds | 移出（零实现，只有契约文本） |
| `state-machine.js` | 114 | `TRANSITIONS` / `TERMINAL_STATUSES` / `STATUSES` / `PROMOTERS` / `TIME_THRESHOLDS` / 3 个 TODO 函数 | 任务书 §六 的状态机 + 推进者矩阵 + 三个惰性判定阈值 | 部分。现有 `TRANSITIONS` 覆盖主链与五分支，但**没有 `by` 维度、没有时间阈值**，且缺 `draft→abandoned`、`confirmed→abandoned` 两条边 | 移出；缺口见下第 2 条 |
| `store.js` | 71 | `INDEX_FILE` / `LOCK_FILE` / `LOCK_TIMEOUT_MS` / `LOCK_TTL_MS` / `STORE_METHODS` / 2 个 TODO 函数 | index.json 指针 + `.lock` 单写者锁 + 原子写 + 由 rev 重建 index | 否。现有落盘是尽力而为（tmp→rename），**无锁、无 index.json、无重建**，且 root 为空时退化为纯内存（与该文件「不许降级」的硬定相反） | 移出（零实现） |
| `index.js` | 67 | `BUTLER_COMMANDS` / `SERVICE_METHODS` / `createButlerService` / `registerButler` / `registerButlerEffects` | 另一套装配顺序（store→memory→hostBridge→service→tools→commands→effects）与六方法 service | 否。现有 `src/index.js` 装配 store→team-service→tools→commands→effects，service 面是 plan/dispatch/status/report | 移出（属竞争实现，留着就是「两套」） |
| `memory.js` | 59 | `MEMORY_ALLOWED_KEYS` / `MEMORY_MAX_BYTES` / `MEMORY_MAX_ITEMS` / `MEMORY_MAX_ITEM_CHARS` / `MEMORY_FORBIDDEN` / `MEMORY_METHODS` / 1 个 TODO 函数 | 最小任务记忆：只许两键、体积/条数/字数上限、命中画像特征即拒写 | 部分。现有 `remember`/`recall` 只做两键校验，**无上限、无禁止项扫描、无落盘、无 `normalizeTaskKind`** | 移出；缺口见下第 4 条 |
| `host-bridge.js` | 60 | `PUBLISH_ACTIONS` / `PUBLISH_MAX_RETRY` / `HOST_MISSING_HINTS` / `BRIDGE_METHODS` / 2 个 TODO 函数 | 任务书 §二.1 的发布固定脚本（只认 init/commit/push/tag、失败最多重试一次）+ 终态 `wake(origin_session)` + 三段式缺宿主提示 | 部分。现有 `host-probe` 只做 probe，`team-service` 只做 createTask；**没有 publish、没有 wake** | 移出；缺口见下第 3 条 |
| `tools.js` | 185 | `BUTLER_TOOL_NAMES`（6 个）/ `FAILURE_ENVELOPE_SCHEMA` / `createButlerToolDefs` | 六个细粒度工具（intake/confirm/dispatch/report/status/cancel）与统一失败信封 | 否。现有只有两个工具（`dev_hub_route` / `plugin_team`），粒度为命令级；**没有 cancel 入口** | 移出（竞争工具面） |

**顺带发现的四处真缺口（现有实现没覆盖，不能因为目录挪走就当不存在）**：

1. **任务书 §五 的 13 字段工单 schema 未实现**。现有 `work-order-store` 只存 `meta/goal/template/members/status/history/dispatchedTaskIds`；`done_when`（四要素 + verifier）、`not_doing`、`boundary`、`must_hold`、`may_vary`、`write_scope`、`assumptions`、`context_refs`（可打开定位符）、`external_side_effect`、`publish_target`、`reversibility`、`cancel_path`（存在性校验）、`tools_allow`、`open_questions`、`confirm`、`dispatch` 全都没有。契约表保留在 `docs/legacy/src-butler/schema.js`，可直接作为后续卡的字段清单。
   > **现状（2026-11-17 核对）：已闭合。** 16 字段契约已落进包内唯一实现：`src/lib/work-order-schema.js:15 SCHEMA_VERSION = 1`、`:30 FIELD_GROUPS`（13 组，逐组标了任务书行号）、`:47 REQUIRED_FIELDS`；对外字段集由 `src/schema/index.js:40 WORK_ORDER_FIELDS` 从 `FIELD_GROUPS` 推导（`scope_arrays` 拆成 not_doing / boundary / must_hold / may_vary），实测 `count = 16`、required = 13。写入路径：`src/services/work-order-store.js:298 completeFields` 逐字段补齐并记 `completeness.missing`（缺的不伪造）、`:309` 落 `completeness`、`:497 return validateWorkOrder(record, contractEnv)`（`:144 export function validateWorkOrder` 是全包唯一校验实现）、`src/services/team-service.js:175 collectContract` 收契约字段。断言在 `tests/suite-team.mjs:541`（字段表取自 `WORK_ORDER_FIELDS`）、`:550`（整单 16 字段逐个在场，`fieldNames.length === 16`）与 `:555`（反向控制：删掉 `tools_allow` 必须报缺且只缺它）。原文「全都没有」在当时成立，现在不成立。
2. **任务书 §六 的推进者矩阵与三个惰性阈值未实现**。现有 `advance(id, next, by)` 的 `by` 只写进 history，不参与校验；`TRANSITIONS` 也缺 `draft→abandoned`、`confirmed→abandoned`。任务书明写「推进者写死」，现在等于没写死。
   > **现状（2026-11-17 核对）：已闭合。** ① 矩阵：`src/core/state-machine.js:71 PROMOTERS` 23 条边，`:108 PROMOTER_IDENTITIES` 定五个身份（user / butler / executor / butler:scan / auto-archive）。② `by` 参与校验：`src/services/work-order-store.js:536 advance(id, next, by)` → `:555 const promoters = promotersOf(record.status, next)`，越权返 `E_PROMOTER_NOT_ALLOWED`（码在 `src/lib/errors.js:27`，人话在 `:69`），省略 by 且该边多身份时直接拒、不猜。③ 两条边：`TRANSITIONS`（`:27`）现有 11 态，`draft→abandoned`、`confirmed→abandoned` 都在。④ 三阈值：`:114 TIME_THRESHOLDS` = `INTERRUPTED_STALE_MS` 24h / `ABANDONED_MS` 3d / `EXPIRED_CLAIM_MS` 6h，由 `lazyStatusOf`（`:249`，阈值默认值在 `:253-255`）在读取时惰性判定，零定时器。断言在 `tests/suite-t41.mjs:140` / `:149` 两条 `E_PROMOTER_NOT_ALLOWED`。
3. **任务书 §二.1 的发布固定脚本与 `wake` 唤醒未实现**。现有实现里 publish 链只路由到 `npm-publish` skill，插件本身不持有「只认四动作、最多重试一次」的脚本白名单；`origin_session` 唤醒也只在 schema 里有字段、没有执行体。
   > **现状（2026-11-17 核对）：部分闭合 —— 两半已落，缺的是执行器。**
   >
   > - 已落 · 发布固定脚本：`src/host/publish-script.js:18 PUBLISH_ACTIONS = ['init','commit','push','tag']`、`:29 PUBLISH_MAX_RETRY = 1`、`:155 export async function runPublishPlan(plan, options)`（清单外动作拒、跳步拒、失败原样报错、最多重试一次）；入口 `src/host/bridge.js:188 async publish(action, payload)` → `:193 runPublishPlan(...)`，装配在 `src/index.js:304-319`，前置 `butler.publish` 的 draft-only / execute 双档闸（`:306 validatePublishAction`）。
   > - 已落 · wake 唤醒：`src/host/wake.js:56 originSessionOf` 读 `meta.origin_session`，`:243` 起按它投递，`:304 const delivered = await deliver(originSession, rendered.text)`，`:314-345` 再把一句结论回流 Butler 主会话；投递器 `src/host/deliver.js:35 createDeliverer`，装配在 `src/index.js:186-206`。
   > - **仍开着**：执行器不在包内。实测 `createHostBridge({host:{},logger}).bridge.publish('init',{})` → `{"ok":false,"code":"E_HOST_API_MISSING","missing":["execute"],"message":"发布脚本没有执行器：发布只能走注入的固定执行器，不在这里拼 shell。"}`；`src/index.js:186-206` 传给 `createHostBridge` 的只有 host / logger / store / deliver / publishMaxRetry / resolveService / resolveCaller，**没有 execute**。`scripts/` 下只有 `verify/` 与 `wechat-bridge.mjs`，没有发布脚本；`src/services/router.js:50` 里「发到 npm / 发包 / npm publish」仍路由到 `npm-publish` skill。现状是「白名单与重试策略有了，真正跑命令的那只手要宿主注入」。
4. **记忆的硬上限与画像特征拦截未实现**。现有只做两键校验，没有 8KB/20 条/80 字上限，也没有 `identity` / `preference` / `rawText` 的命中即拒。
   > **现状（2026-11-17 核对）：已闭合，一条残留见末句。** `src/core/memory.js:20 MEMORY_ALLOWED_KEYS = ['must_hold','not_doing']`、`:23 MEMORY_MAX_ITEM_CHARS = 80`、`:26 MEMORY_MAX_ITEMS = 20`、`:29 MEMORY_MAX_BYTES = 8*1024`、`:35 MEMORY_FORBIDDEN`（identity / preference / rawText 三组关键词）、`:49 export function validateMemoryEntry` 逐条查三上限并命中即拒；落盘也有：`:127` 默认文件名 `memory.json`、`:177-178` 临时文件 + rename 原子写，读取时坏条目跳过并 warn（`:150`），对外经 `src/services/work-order-store.js:785 remember()`。**残留**：`normalizeTaskKind` 全仓零命中（`grep -rn normalizeTaskKind`，排除 `docs/legacy`），taskKind 现在只做非空校验、没有归一化步骤 —— 这一项没闭，不并入上面那段。

这四条都属新功能，不在 t39 的处置范围（本卡只做「读清、判定、移出包」）。已按上文留档，后续派卡时可从 `docs/legacy/src-butler/` 直接取契约数据，不必重写。

## 未取证

- 未真机装进 profile（禁做项含不装依赖）；`pnpm add` 三条命令未在干净 profile 取到输出。
- `$DSH_HOME` 实际值未取证，落盘默认退化为纯内存。
- `ctx.set` / `ctx.provide` 是否可用未实测，`provideService` 保留三级回退。

## t8：集成接线与落盘根（2026-11-07）

| # | 决定 | 理由 | 落点 |
|---|---|---|---|
| 1 | `butler.enabled` 默认 `true` | 不接线等于这一层白写；默认关会让用户装了包却用不到闭环 | `src/index.js` 的 `normalizeButler` |
| 2 | `wake` 只被动唤醒，零定时器 | 任务书第三节「回」只要求执行体终态报告唤醒 Butler，不做主动心跳 | `src/index.js` 的 `startWake`（首次 dispatch 时惰性订阅） |
| 3 | `publish` 默认 `draft-only` | 对外发布不可逆；默认只出草稿，真跑需显式改 `execute` 且 `security.allowIrreversible=true` | `src/host/publish-script.js` + `cordis.patch.yml` |
| 4 | 不在装配期订阅终态事件，改到首次派活 | 一张单都没派过时终态事件不可能到达；装配期多挂订阅会改变宿主订阅面，撞既有「effects 只注册一个」断言 | `src/index.js` 的 `startWake` |
| 5 | `$DSH_HOME` 缺失时装配显式失败 | 任务书第六节要求磁盘为真源；静默退化为纯内存会重启丢单，且用户看到「一切正常」 | `src/index.js` 改用 `resolveWorkOrderRoot`，抛 `E_DSH_HOME_MISSING` |
| 6 | 冒烟给子进程注入临时 `DSH_HOME` | 两套既有 suite 都用 `apply(host, {})` 且不设 DSH_HOME；这是夹具，不是放宽实现——新增断言本身在测失败分支 | `tests/smoke.mjs` 的 `SMOKE_DSH_HOME` |
| 7 | smoke 汇总行只在全绿时写「通过」 | 旧版把失败套件列在末尾却仍打印「35/35 通过」，会被误读成全绿 | `tests/smoke.mjs` runSuite 汇总 |

**过程教训**：t8 首轮在 `src/index.js` 第 175 行引入了 TDZ——`onDispatchStart: startWake` 写在 `const startWake = …` 声明之前，`apply()` 一执行就抛 `ReferenceError: Cannot access 'startWake' before initialization`，`suite-hub` 与 `suite-team` 双双崩溃，冒烟一度只有 35/35。修法是改成惰性箭头 `onDispatchStart: () => startWake()`。教训：`apply()` 里所有被回调用到的 `const` 函数，声明必须在使用点之前，或改成函数声明。

## t21 收口：F-01 / F-02 / F-03 / F-04 / F-05（2026-11-08，captain 直接执行）

| # | 决定 | 理由 | 落点 |
|---|---|---|---|
| F-01 | 模型经工具通道 dispatch 一张 draft 单时拒绝，不自报 `by='user'` | 任务书第六节要求推进者写死；history 里不能出现「用户确认」而实际是模型确认 | `src/services/team-service.js` 的 `dispatchWorkOrder`：`initiatedBy === 'model'` 且 status 为 draft 时返回 `E_TASK_CONTRACT_INVALID`；命令通道与测试直调保持原行为 |
| F-02 | `confirm` 暴露到工具面与命令面，`confirmId` / `evidence` 入参补齐 | 否则确认卡与 dispatch 的 `confirmId` 对账分支在生产路径永不执行 | `src/tools/index.js` 的 action 枚举与 parameters；`src/commands/dsh-plugin-team.js` 的 `--action=confirm` / `--confirm-id` / `--evidence` |
| F-03 | `registerEffects` 第二条订阅失败时反序回收第一条的 disposer | 否则泄漏一个宿主监听器，且 apply 的 collect 只记 error 不回收 | `src/effects/index.js`，错误信封带 `rolledBack` 计数 |
| F-04 | 同模块两条 import 合并；卸载 catch 记 debug | 无行为变化，只改可读性与可查性 | `src/index.js`、`src/effects/index.js` |
| F-05 | `src/host/index.js` 继续转出 `validatePublishStep` / `wake` / `formatHostMissingLegacy`，但明确标注为兼容层 | `tests/suite-t41.mjs` 依赖对外入口，且三者与入口同名不同签名；强行搬实现会打红 26 条断言。保留转出并写清「内部适配层只出现在兼容转出处」，后续迁移测试后再收窄 | `src/host/index.js` 尾部注释 |

**验证口径**：改动后仍要求三项全绿、全部 exit=0；任一不达标即回退本条改动，不带病交付。当前实测值见 README「装完怎么确认能用」与「验证」两段；此处不写死数字，避免又一次文档与实测脱节。



## t10：修复轮（代码质量与交付文档）

| # | 决定 | 理由 | 落点 |
|---|---|---|---|
| 1 | **`src/host/index.js` 是宿主层唯一对外入口**；`src/lib/host-bridge.js` 降为内部适配层 | 两份桥曾并存：`host/*`（t3，`createHostBridge` 四方法 + `validatePublishAction` + 字符串版 `formatHostMissing`）与 `lib/host-bridge.js`（t41 契约，`validatePublishStep` + `{ok,text}` 版 `formatHostMissing` + `E_PUBLISH_ACTION_REJECTED`）。不是重复实现而是同名不同签名，直接删一份会断掉 t41 的 5 条断言 | `lib/host-bridge.js` 的头注释写明「不是对外入口」；`PUBLISH_ACTIONS` / `PUBLISH_MAX_RETRY` 改为从 `src/host/publish-script.js` re-export，`validatePublishStep` 内部委托 `validatePublishAction` 只翻译失败码；三段式提示文案复用 `HOST_MISSING_DEFAULTS`。新代码只用 `src/host/index.js` |
| 2 | 落盘与锁拆出 `src/services/store-io.js`，`work-order-store.js` 只管状态编排 | 原单文件 809 行同时管「怎么落盘」与「状态怎么走」，读一处要跳两种关注点 | `store-io.js` 持有 `withLock` / `atomicWriteJson` / `createWorkOrderIo`（`persist` / `readFromDisk` / `listDirectories` / `hydrate`）与锁参数；`work-order-store.js` 不再 import `node:fs` 的写面，契约表也不许出现在 io 层 |
| 3 | 等锁上限从 2000ms 降到 **120ms**（重试间隔 5ms），并支持 `lockWaitMs: 0` 完全不阻塞 | 同步等锁（`Atomics.wait`）占住事件循环，2000ms 是用户可感知的卡顿；而单次写盘的重叠窗口只有一次 `rename` 那么长，120ms 足够同进程并发写排队。拿不到锁就立刻返回结构化失败让调用方重试，比卡死更诚实 | `store-io.js` 的 `LOCK_WAIT_MS` / `LOCK_RETRY_MS` / `withLock(…,{waitMs,retryMs,staleMs})`；`createWorkOrderStore({ lockWaitMs })` 透传 |
| 4 | 读不出来不再当空目录：`describeRoot` 与 `list()` 区分 ENOENT 与真错 | `try{readdir}catch{}` 会把「权限不足 / 路径不是目录」说成「一张单都没有」，调用方据此做决策就是错的 | `src/core/paths.js` 的 `describeRoot(root, listDirs, {source, logger})` 返回 `{listable, degraded}`，非 ENOENT 才降级并 `logger.warn`；`store.list()` 返回 `degradedListing`，`store.describe()` 透出 `listable` / `degradedListing` |
| 5 | `write_scope` 重叠只提示不拦截（G-10 的落地方式） | 任务书 §五 / §七 要求只提示，判定以 AgentTeams 为准；而队内成员写面互斥是**编排质量门**，两者不是一回事 | `src/core/write-scope.js` 的 `hintWriteScope` / `hintMemberScopes` 永远 `ok:true`，只在 `create()` 与 `planWorkOrder()` 的 `hints` 里报重叠；`members.js` 的 `assertWriteScopesDisjoint` 保持拦截语义，只管队内 |
| 6 | 冒烟基线写死在两处，必须同步 | `tests/smoke.mjs` 的 `BASELINE` 与 `scripts/verify/run-acceptance.mjs` 的 `SMOKE_BASELINE` 各自判断「条数不能倒退」；不同步会出现「smoke 绿、acceptance 红」 | 基线常量 202（hub 52 + team 112 + t41 26 + 接线自检 12；它只是「不许倒退」的下限，不等于实测总数）；README「验证」段写明每次增减要同步这两处 + 本节 |
| 7 | 日志前缀统一 `[dsh-butler]`，命令名仍是 `/dsh-plugin-team` | 包已合并为 `dsh-butler`，前缀还写旧包名会让人以为要装两个包；但命令名被 README、测试与话术大量引用，改名是另一件事 | `src/lib/log.js`、`src/lib/version.js`、`src/lib/host-api.js` 三处；`src/commands/dsh-plugin-team.js` 的 `nextStep.install/where` 改为「确认 dsh-butler 已启用」 |

## t18 工具面收敛（repair-round-2）

| # | 决定 | 依据 | 影响面 |
|---|---|---|---|
| t18-1 | 本版工具面 = `dev_hub_route` + `plugin_team` 两个；任务书六件套（butler_intake / confirm / dispatch / report / status / cancel）**不在本版实现** | 六件套在 t1 架构文档附录 A 只是目标形状；本版实际入口是两条命令 + 两个工具 | `src/tools/index.js`、`docs/架构.md` 附录 A |
| t18-2 | `plugin_team` 以 `action` 枚举承载 plan / dispatch / status / report 四动作；confirm 与 cancel 暂无独立动作 | 补 confirm/cancel 需同步改命令解析与状态机，超出本轮写面 | 后续版本 |
| t18-3 | `plugin_team` 的 `additionalProperties: false` **已存在**，与 `dev_hub_route` 对齐，本轮不做改动 | 源码核对：`src/tools/index.js` 的 parameters 尾部已有该键 | 无 |


## t20 契约接缝处置（repair-round-3）

| # | 结论 | 依据 | 处置 |
|---|---|---|---|
| t20-1 | F-01 只差声明：confirmId 的解析与对账**实现早已存在** | `src/services/team-service.js` 的 `dispatchWorkOrder` 内已读 `input.confirmId` 并与 `confirmCards` 对账；缺的只是方法 JSDoc 仍写 `{ workOrderId, caller? }` | 已把 confirmId 补进 JSDoc 并写明两条判定路径，逻辑未改 |
| t20-2 | F-02 本版工具面仍为 2 个 | `src/tools/index.js` 只有 `dev_hub_route` 与 `plugin_team`；附录 A 的六件套已标 legacy | 维持 t18-1/t18-2：本版以 `plugin_team` 的 action 枚举承载 plan/dispatch/status/report，confirm 走服务方法 `confirmWorkOrder` |
| t20-3 | F-03 静态环已断 | `team-service.js` 用 `import('../surface/confirm.js')` 懒加载；`confirm.js → commands/index.js → commands/dsh-plugin-team.js → team-service.js` 是单向静态链，回边是动态 import | 本轮不改代码，仅记录：真正要拆的是 confirm 对 COMMANDS 的静态依赖，留待后续 |
| t20-4 | F-04 不能直接删 | `tests/suite-team.mjs` 仍 `import { toAgentTeamsRequest } from '../src/orchestrator.js'`，tests 不在本轮写面；删除会打穿 239 条基线 | 保留该导出并标「仅调试」，待测试迁移到 `host/task-request.js` 后再收窄 |
| t20-5 | F-05 赋值点已存在 | `team-service.js` 的 `writeScopesOf(workOrder, task)` 已在派活时传入 `context.writeScopes`；缺的是「给了却变空」的断言 | 已在 `assertTaskRequest` 增加写面断言：调用方给非空写面而请求为空数组即报错 |
