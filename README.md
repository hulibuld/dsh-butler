# dsh-butler

一句话进来，一份能开工的活派出去，一个结果回到用户眼前。

七个同类项目的首屏，全都在讲「从哪装」。开发那一侧最多留一条链接。我们反过来：把被省略的那半屏做成正文——一句话进来，判定该走哪条链、加载哪个 skill、会动什么，确认之后才动手。

## 30 秒看懂

一个包，三个命令：

- **`/dev-hub`**：把一句开发请求路由到六条链之一，只判定、不实现；默认 `dryRun`，只报「走哪条链、会动什么」，不落盘不派活。
- **`/dsh-plugin-team`**：`team` 那条链的执行体——产任务书与任务图、按就绪集派活、读状态机、收终态报告。
- **`/butler`**：管家一屏入口——不带参数看全部工单（状态翻成人话、钉住与「需要你动手」优先），带一句话直接开工，`show` / `pin` / `unpin` / `cleanup` 是四个高频动作的短写，`doctor` 自检桌面那份使用说明（加 `--rewrite-guide` 重写一份）。

两条命令共用同一份路由表（`src/services/router.js` 的 `ROUTES`）、同一份错误码表（`src/lib/errors.js`）、同一份任务书存储与 `pluginTeam` 服务。单包之后不存在「另一个插件没装」这个状态。

## 你说什么 → 走哪条链（数据来自 `ROUTES`）

| 你说什么 | 走哪条链 | 产出什么 | 副作用 |
|---|---|---|---|
| 这个项目被 AI 改乱了，我不敢动 | `checkup` | 项目整理方案（哪里乱、按什么顺序收） | `draft` |
| 帮我把这个插件发到 npm 上 | `publish` | 发布前体检清单 → 当次确认 → 派活 | `irreversible` |
| 把这个文件夹传到 GitHub | `repo` | 上传方案草稿 → 当次确认 → 派活 | `irreversible` |
| 按老流程建个团队把这个插件写出来 | `team` | 团队 DAG + 成员编制 → 派活（走 `pluginTeam` 服务） | `draft` |
| cordis 里 effect 该怎么写 | `constraint` | 技术约束清单（ENTRY / FLOW / BOOST 三层） | `none` |
| 我想做一个剪贴板历史搜索插件，值不值得做 | `sourcing` | 立项卡（一句话价值 + MVP 边界 + 用户流程 + 上线前要定的事） | `none` |

每行的「你说什么」取该链 `ROUTES[*].examples[0]`，「产出什么」取 `produce`，「副作用」取 `sideEffect`；改路由只改 `router.js` 一处，表与 `renderHelp()` 一起变。

## 安装

```bash
pnpm add ./plugins/dsh-butler
```

装完在 DSH 插件列表里启用。宿主按 `package.json` 的 `dsh.bundle.patch` 找到 `./cordis.patch.yml`，它只 `insert` 一个 group（`dsh-butler:root`），不动根 `cordis.yml`。

要求：Node `^22.19.0 || >=24.0.0`；DSH `>=0.2.0-rc.1 <0.3.0-0`（**只写在 `engines.dsh` 一处**，比较逻辑集中在 `src/lib/version.js`）。

> **npm 安装的用户请注意**：本包的 `files` 白名单不含 `examples/` 与 `tests/`，所以 `npm run example` 与 `npm run smoke` **仅克隆仓库内可用**；npm 安装的用户请用下一节的自检命令。

## 装完怎么确认能用

克隆仓库的用户：`cd plugins/dsh-butler && npm run smoke`，最后一行会打印汇总条数。分段固定为八段：`suite-hub` / `suite-team` / `suite-t41` / `suite-wechat` / `suite-repair2` / `suite-bridge` / 契约接缝自检 / 接线自检；**具体条数随改动增减，本文不写死**——以当次输出为准（本轮收口时会复跑一次）。另有 `npm run check:all` 逐文件语法检查。

npm 安装的用户（不依赖 examples/ 与 tests/，只打导出面）：

```bash
node -e "import('dsh-butler').then(m=>console.log(Object.keys(m).sort().join(',')))"
```

期望输出 `apply,describeFailure,inject,name` —— 有 `apply` 就说明宿主能装载它，有 `name` 说明包名对得上，`describeFailure` 是给错误格式化用的导出。

## 配置

全部可省。默认值在 `src/config.js`，`cordis.patch.yml` 只覆盖默认值。

| 键 | 默认 | 说明 |
|---|---|---|
| `routing.provider` / `model` / `reasoningEffort` | `''` | **预留键，本版不生效**；空串 = 继承宿主运行时路由，任何 provider 都不写死 |
| `chainsEnabled` | 六条全开 | 关掉某链只影响路由，不卸载 skill |
| `security.allowIrreversible` | `false` | 保守侧默认：`repo` / `publish` 只出草稿 |
| `security.requireConfirmEachTime` | `true` | 不可逆动作每次都要当次确认 |
| `teams.maxMembers` | `3` | **单次派活批次**的成员上限（任务书 §七） |
| `teams.defaultTemplate` | `standard` | `standard` / `slim` / `scaled` |
| `teams.confirmMax` | `2` | 确认次数上限（任务书 §八） |
| `teams.reviewRound` | `1` | 四审轮次，修复后为 2 |
| `workOrderRoot` | `''` | 空串 = 按 `$DSH_HOME` 派生 `$DSH_HOME/butler/work_orders`（任务书第 62 行）。**派生不出来（既没配这一项、环境里也没有 `$DSH_HOME`）就是装配期显式报错 `E_DSH_HOME_MISSING`，不会静默退化成纯内存。** 只有测试/示例可以直接 `createWorkOrderStore({ logger })`，那是显式选择的 `mode:'memory'` + `degraded` 标记 |
| `memoryRoot` | `''` | 空串 = `$DSH_HOME/butler/memory` |
| `skillsRoot` / `paths.docsRoot` | `''` / `docs` | 预留键，本版不生效 |
| `paths.reviewChecklist` | `docs/审查清单.md` | 四审条目文件 |
| `logLevel` | `info` | `debug` / `info` / `warn` / `error` |

配置校验失败在 `normalizeConfig` 返回 `E_CONFIG_INVALID` + `fields`（不抛）；`apply` 装配期才把它转成异常并中止，避免半装配状态。

### 落盘与锁（为什么等锁只有 120ms）

每张单一个目录：`index.json` 是当前 rev 的指针，`<rev>.json` 是那一版的完整快照，写入期间多一个 `.lock`。写入顺序是「先落 `<rev>.json`，再原子换 `index.json`」，中途崩掉只会留下一个没人指向的孤儿快照，读的时候只认指针。

锁是文件级互斥（`open(path,'wx')`）。等锁是同步的（会占住事件循环），所以上限压到 **120ms**、每 5ms 试一次：单次写盘的重叠窗口只有一次 `rename` 那么长，120ms 足够同进程并发写排队，又不会让一次用户可见的操作卡住。拿不到锁就立刻返回结构化失败（`E_TEAM_EXECUTION_FAILED` + 持有者 pid/时间 + `retryable: true`），由调用方重试；需要严格不阻塞时传 `lockWaitMs: 0`，一次都不睡。残留锁（进程被杀）超过 30s 直接抢。

## 最小示例

```
/dev-hub 我想做一个把剪贴板历史变成搜索面板的插件
```

默认 `--dry-run=true`：只回「走 `sourcing` 链，加载 `vibe-check`」，不落盘不派活。

```
/dsh-plugin-team 做一个把剪贴板历史变成搜索面板的插件
```

返回任务书 id、成员编制（标准档 9 人）、任务数 11、首批 ≤3 个任务 id、延后批次、四审清单路径、阶段表。默认只到 `plan`，不派活。

## 确认卡长什么样（只有三样）

```text
样例：docs/交接-给下一个会话.md#L52（现成文件的一行，不是现做的例子）

不做的事：
  1. 不装依赖
  2. 不提交 git
  3. 不发布

风险：这条别人能看到，删得掉。
撤销：/dsh-plugin-team --action=status --work-order=<工单 id>
```

三样之外什么都不放。字段表写死在 `src/surface/confirm.js` 的 `CONFIRM_FIELDS`（`sample` / `notDoing` / `riskLine`）：多传一个键整张拒（`E_TASK_CONTRACT_INVALID` + `fields`），「三条不做的事」少一条或多一条也拒。刻意不做「我理解你要的是 X」的复述校对——那是全流程里最难的一次抽象校对，压给最不会校对的人只会退化成点头。

风险那一句由两个字段翻出来，不写抽象代价：

| `external_side_effect` | `reversibility` | 一句话 |
|---|---|---|
| false | reversible | 这条只动你本机的东西，改坏了能退回去。 |
| false | replayable | 这条在本机跑一遍，跑坏了重跑一次就行。 |
| false | irreversible | 这条会删掉东西，删了就找不回来。 |
| true | reversible | 这条别人能看到，删得掉。 |
| true | replayable | 这条别人能看到，发出去还能再发一遍更正。 |
| true | irreversible | 这条别人能看到，发出去就收不回来。 |

撤销路径必须指向一个真的能点的东西。本版没有 `butler_cancel` 动作，所以不编一个不存在的命令；可点的只有两条，都实测 `checkCancelPath()` 返回 `ok`：

| 撤销路径 | 效果 |
|---|---|
| `/dsh-plugin-team --action=status --work-order=<工单 id>` | 先看状态；停在 `plan` 就没派活，不派即不产生副作用 |
| `pnpm remove dsh-butler` | 卸载整包，命令 / 工具 / 服务 / 订阅按注册反序回收 |

`/` 开头的命令会去 `COMMANDS` 里查是否真注册过，查不到就拒（`E_CHAIN_UNKNOWN` + `supported`），不写概念。

## 界面：五种小组件 + 灯柱 + 快捷按钮（`client.js`）

2026-11-11 起本包是**双入口**：宿主侧一套命令 / 工具 / 服务（`src/`），浏览器侧一个客户端界面（`client.js`）。`package.json` 的 `dsh.client = { "inject": ["@deepseek-ai/dsh-client-ui-renderer", "@deepseek-ai/dsh-client-ui-slots"], "platform": "web" }` 让宿主把 `client.js` 当 client 插件加载，`exports["./client"]` 指向同一文件。

`client.js` 与 `dsh-widget-shell` 同形：`window.__ModuleLoader__.load({ id: 'dsh-butler', factory })`。工厂 `factory(require)` 三态兼容（老 loader 传 `require` 函数、新 runner 直接传 `React` 本体、`verify-layout-avoid.mjs` 完全无参调用），返回 `{ apply, dispose, inject: ['slots'], placeCard, loadState }` 五键——后两键是布局验证脚本的入口，不许删。样式是单个 `<style id="dsh-butler-style">`，类名一律 `dbutler-` / `dbw-` 前缀；小组件位置 / 尺寸 / 开合 / 款式存 `localStorage` 的 `dsh.butler.client.v1`，便签另存 `dsh.butler.notes.v1`。

界面挂两个宿主 slot：`shell.overlay`（id `dsh-butler-overlay`，order 100）放小组件层，`conversation.hero.brand.mark`（id `dsh-butler-whale`，order 100）放像素鲸鱼（146px，3.6s 呼吸动效）。另有两个 React 挂件：`conversation.input.right`（封板键）与 `settings.section`（管家界面设置页）。

界面底板还常驻三样东西，它们不是小组件、不跟着拖拽走：**左侧灯柱细条**（`.dbutler-strip`，只有设置里打开才出现）、**右下快捷按钮行**（`.dbutler-tools`，四颗：刷新 / 麦克风 / 重置布局 / 清空便签）、**左下齿轮**（`.dbutler-gear`，点开是管家设置面板）。

### 五种小组件

小组件是 `shell.overlay` 里可拖、可缩、可关的独立方块。任意组件右上角有 ×，关掉写进存档、刷新后仍关着；右下角「＋ 小组件」点开是画廊，已开的标亮、点一下关掉，没开的点一下加上。

| 类型 | 标题 | 数据来源 | 款式 |
|---|---|---|---|
| `board` | 工单看板 | `POST /board` → `workOrders` / `attentionBudget` / `degradedListing` | — |
| `dashboard` | 仪表盘 | `POST /dashboard` → `metrics`（数组，八项指标） | 紧凑 / 详细 |
| `audit` | 审计流 | `POST /audit` → `entries` / `truncated` / `reason` / `badLines` | 紧凑 / 详细 |
| `clock` | 时钟 | 纯本地（`requestAnimationFrame`） | 数字 / 指针 / 电子 / 便签 |
| `notes` | 便签 | 纯本地 `localStorage` | — |

2026-11-13 削掉三种：`policy`（模型路由）不再是卡片，结论并进工单卡底部那行「谁判断 / 谁执行」与设置面板；`quick`（快捷操作）改成右下按钮行；`lampbar`（灯柱）改成常驻细条 + 设置开关。理由一致：三者都不是数据卡，做成可拖方块只占地方、还要跟真的卡片抢位置。

**默认只有三张**（工单看板 / 审计流 / 时钟），其余两种由用户点「＋」自己加。理由不是审美：`verify-layout-avoid.mjs` 用 22 条断言钉死了默认三张卡的逐值几何，默认多出组件会让用例⑨⑬ 变红。新增实例走 `state.extra` 通道，与默认三张的几何恢复通道互不干扰。

三款式时钟都是真画：指针款 12 格刻度 + 三根针（秒针走强调色），电子款 3×5 点阵七段数字，数字款大字 + 日期。款式切换在标题栏，即改即画、存档。

### 灯柱细条的双语义

灯柱不是小组件，是贴在最底部的一条 34px 细条（`.dbutler-strip`），在左下齿轮面板里开。同一个条两种含义，靠明暗区分：

- **任务态（深色）**：柱高 ∝ 每分钟输出 token 数，数据来自 `POST /rate`（90 秒滚动窗口，每列一个 run，最多 24 列，标签 `任务 <runId 前 6 位>`）。柱高按窗口内峰值归一；**一个 run 都没有时整条不显示**——空着的灯柱只会让人以为它坏了。
- **语音态（浅色）**：32 根柱的波形 × 实时音量，来自 `getUserMedia({audio:true})` + `AnalyserNode.getByteTimeDomainData()`。**只有用户点了麦克风键才申请权限**；设置里没开灯柱时点麦克风只播报「先在设置里打开灯柱，再开麦克风」；缺 `navigator.mediaDevices`、缺 `AudioContext`、用户拒权三种情况都静默回落任务态 + 播报一句原因，不弹窗。

`subagent/start` 事件不带工单号，所以灯柱的 `workOrderId` 拿不到时给 `null`，绝不拿 runId 冒充。

### 左下齿轮：管家设置面板

页面左下角一颗胶囊键，点开四段：

1. **Butler 默认模型**：渠道 → 模型 → 思考强度三级联动，数据来自 `POST /policy` 的 `available.providers`。选完点「存下来」写 `POST /settings`。档位为空时如实写「这个模型没有可选的思考档位」——本机所有渠道的 `efforts` 都是空数组，所以这一行长期是这句话，不是 bug。
2. **灯柱**：一个开关。
3. **小组件**：五种逐个开关。
4. **其它**：重置布局 / 清空便签。

存进 `$DSH_HOME/butler/settings.json`（与 `work_orders/` 同级），`src/session/launcher.js` 派活时读它并翻成宿主的 `AgentOptions`；调用方显式传了 `agentOptions` 就以调用方为准，不被用户偏好悄悄覆盖。

### 侧边栏与空白会话文案常驻隐藏

`CHROME_HIDE` 八条 CSS 补丁（`applyChrome()`），插件活着就生效（没有开关）：

| 选择器 | 藏掉的东西 |
|---|---|
| `_sidebarCol` → `visibility: hidden` | 整个侧边栏（**不能用 `display:none`**，见下） |
| `_handle` | 侧边栏拖拽把手 |
| `_titleGroup` | 「探索未至之境」标题组 |
| `_previewBadge` | 「预览版」角标 |
| `_heroWorkspaceRow` | 「默认工作区」与「标准模式」按钮行 |
| `_headerBlank` | 空白会话顶部那条标题行 |
| `_modes` | 输入框左下的权限切换器（默认已是完全权限） |

**骨架的列由运行期算，不写死条数**：`applyFrameColumns()` 先用 `frameTrackCount()` 读一次宿主 `_frame` 的计算值数出轨道数（`0.2.2-rc.3` 是三条：侧栏 / 中栏 / 右栏），再生成「首轨 `0px`、次轨 `minmax(0,1fr)`、其余 `0px`」。写死两轨会让三轨宿主的第 3 列掉进隐式第二行（`auto` 高），中栏塌成 0 高 —— 真机上表现为「界面全空、只剩右下角按钮、还带半透明玻璃感」。

**侧栏为什么只能 `visibility:hidden`**：`0.2.0` 的 CSS 里 `.centerCol` / `.rightbarCol` 没有 `grid-column`，靠自动流排布；`display:none` 会让侧栏退出网格流，后续子元素整体左移一格，主栏照样被挤进 0 宽的第一轨。`visibility:hidden` 仍占位，那条轨道由 `frameColumnsFor()` 归零，两种宿主版本都不会错位。

**写 style 不能拿读回值裸比**：浏览器会把 `minmax(0,1fr)` 规范化成 `minmax(0px, 1fr)`，字符串永不相等 → 判定不一致 → 再写 → 触发 `MutationObserver(attributes)` → 再写。真机把 renderer 顶到 71% CPU、整页假死。比较前过 `normalizeColumns()`（去空白 + `0px`→`0`）。

关掉插件（`dispose()`）时逐条按记下的 inline 原值还原，不靠删 className。宿主首屏的侧边栏与 hero 文字是分批挂载的，所以 `scheduleLayout()` 的 rAF 里还会再补一次 `applyChrome(false)`（不重排，避免 rAF 自激）。

**没有「打开管家界面」这个开关**（2026-11-13 删掉）。它原本长在设置面板里 —— 而设置面板本身就长在管家界面里，一旦关掉，面板跟着消失，用户再也点不回来。真机上真的踩到了：存档里留着 `"enabled":false`，重启后整层界面（卡片、齿轮、灯柱、鲸鱼之外的挂件）全部不渲染，看起来像「插件根本没加载」。现在界面常驻，旧存档里的 `false` 由 `loadState()` 直接忽略。

### 封板键与预设

输入框右侧一枚「封板」。桥里除 `/settings` 外全是只读快照，没有派单写入口，所以这一键不假装落单：读出宿主输入框（`div[contenteditable="true"][role="textbox"]`）里的草稿 → 复制到剪贴板 → `aria-live` 播报「粘到 `/butler` 后面就是一张派单任务书」。真能落单的路是 `/butler` 命令与 `plugin_team` 工具，两条都在宿主侧。

剪贴板走同步 `execCommand('copy')`：`navigator.clipboard.writeText` 在非真用户手势下会一直挂着（既不 resolve 也不 reject），`await` 它等于把按钮钉死在「封板中」。临时 textarea 追加在 `#dsh-butler-root` 里、复制完立刻摘掉，不往 `document.body` 加节点。

预设选择器读 `POST /api/dsh-butler/presets`（宿主没有 `agentPresets` 服务时整块不显示，不硬编码任何预设名）。宿主已有「停止生成」键，这里**不做第二个停止键**。

### 第三方接入

```js
window.__DSH_BUTLER__.registerWidget({ id, name, size: { w, h }, render(container), destroy? })
```

`window.__DSH_BUTLER__` 七键：`version` / `registerWidget` / `listWidgets` / `addWidget` / `removeWidget` / `unregisterWidget` / `snapshot`。`registerWidget` 对非对象、缺 id、`render` 非函数、重复 id 一律返回 `false`、不抛；`render(container)` 收到真实 DOM 容器，抛错只让那一格显示「小组件渲染失败」，不影响别的组件。第三方实例存档 `type: 'external'`、key 前缀 `ext-`。完整约定见 `docs/小组件接入.md`。

### 拿不到数据时

| 情况 | 显示 |
|---|---|
| 请求失败 | `数据源未接入：<原因>` |
| 请求成功但没条目 | 空态 + 端点给的 `reason` 原文 |
| 指标不可得 | `不可得` + 原因进 `title`，**不填 0、不估算** |
| `/rate` 未就绪 | `当前没有正在跑的任务（采样窗口内不足两个样本）` |
| 屏幕排不下新组件 | 按 1 / 0.85 / 0.72 / 0.6 / 0.5 逐档缩小再找位；连最小都放不下就如实播报「放不下，先把别的组件挪开或关掉一个」，**绝不叠着加** |

最后一条是有代价的决定：叠着加的那张会盖住底下的卡，而被盖住的卡既拖不动也点不到 ×，用户看到的是一块点不动的板——比不加更糟。

### `/api/dsh-butler` 桥（八个端点）

实现在 `src/web/`：`http.js`（守卫）/ `routes.js`（路由与入参）/ `events.js`（SSE）/ `changed.js`（事件源中转）/ `index.js`（装到 `webServer` 的 effect）。

| 端点 | 方法 | 请求体 | 响应 |
|---|---|---|---|
| `/api/dsh-butler/board` | POST | `{ includeArchived?: boolean }` | `{ ok: true, data: { ok, workOrders, attentionBudget, degradedListing } }` |
| `/api/dsh-butler/dashboard` | POST | `{}`（多任何一个键都 400） | `{ ok: true, data: <collectDashboard 的返回> }` |
| `/api/dsh-butler/policy` | POST | `{ taskType?, size?, writeScope?, reviewCount?, failureCount?, costRemainingUsd? }` | `{ ok: true, data: { inputs, decision, rules, available } }`；`available.providers[]` 是运行时 `llm.listProviders()` 的内容，取不到时 `{ providers: [], unavailable: { code, message } }` |
| `/api/dsh-butler/audit` | POST | `{ limit?: number }`（缺省 20，钳到 1..200） | `{ ok: true, data: { entries, truncated, reason?, badLines? } }`；读不到也是 200，不是 500 |
| `/api/dsh-butler/rate` | POST | `{}` | `{ ok: true, data: { runs: [{ runId, workOrderId, columns: [{ label, tokensPerMinute, samples }] }], windowMs: 90000 } }`；采样器在装配期建一个共用，样本 <2 的 run 不输出 |
| `/api/dsh-butler/settings` | POST | `{}` 只读；`{ defaultModel: { provider, model, reasoningEffort } }` 写入 | `{ ok: true, data: { ok, settings, path, existed } }` 或 `{ ok: true, data: { ok, settings, path, saved: true } }`；这是桥里**唯一会写盘**的端点，只写 `settings.json`；没配落盘根时写回 500、读回 `{ ok: false, code: 'settings-unavailable' }` |
| `/api/dsh-butler/presets` | POST | `{}` | `{ ok: true, data: { presets: [{ id, name?, description?, order?, broken? }] } }`；宿主没有 `agentPresets` 服务时回 `{ presets: [], unavailable: { code, message } }`（**不编默认预设**）；宿主 `list()` 抛错回 500 带原因 |
| `/api/dsh-butler/events` | GET | 无 | SSE：首帧 `: connected\n\n`，之后 `data: {"type":"changed","card","at","reason"}\n\n`；`card` ∈ `board` / `dashboard` / `audit` / `policy` / `rate` / `settings` |

守卫三条，**顺序写死**：

1. 来源不合法 → `403`，body 逐字 `requests must come from the local host or a configured trusted host`。判据六道：`sec-fetch-site: cross-site` 直接拒；`origin.host` 与 `Host` 不等拒；loopback 的 `Host` 必须配 loopback 的 `remoteAddress`；再比 trust 列表；最后 `localAddress` 兜底。
2. 方法不对 → `405`，body 是 `method not allowed: <方法>`。因为 403 在前，`cross-site + GET` 拿到的是 **403 而不是 405**。
3. 体不对 → `400`：坏 JSON 与超过 64 KiB 共用 `malformed JSON body`；顶层不是对象用 `body must be a JSON object`。

`/events` 是唯一允许 GET 的例外。帧里**不带业务数据**，只说「哪张卡变了」，数据永远由客户端另发 POST 去取——单一数据源，不出现「帧里一份、拉取又一份」。

装配有一条硬规矩：`webServer` **不能写进顶层 `inject`**。cordis 4.0.4 / 4.0.5 的 `Inject.resolve` 没有 optional 语义，写进去会让没有 web 宿主的场景（命令行、测试夹具）**整个插件不装配**。正确写法是 `host.inject(['webServer'], (sctx) => { sctx.effect(...) })` 子 fiber；桥挂不上只 `logger.warn`，命令 / 工具 / 服务照旧。卸载时先摘路由再 `channel.dispose()`，后者对每条存活连接 `res.destroy()`（不是 `end()`）。

客户端侧**零轮询**：数据只在五处拉——首屏 `apply()`、SSE `changed` 帧、每卡的刷新按钮、`visibilitychange` 回可见（仅工单卡）、页内下拉变更。SSE 断线只挂一条角标「事件通道断开，改用手动刷新」，不清已有数据、不自己重连（交由 `EventSource` 的浏览器默认行为）。

### 视觉 token（Japlos 截图深色）

照 `docs/契约-客户端桥-2026-11-11.md` §5 做。硬约束：抬升不用 `box-shadow` / `backdrop-filter`，分隔只用 1px 细线；圆角只用 `5 / 6 / 7 / 8 / 9 / 12`；字号只用 `11 / 12 / 13 / 15 / 20`（实际落点 `11/12/13/20`，`15` 只声明未用）；动效只有 `background .15s`，另有一条 `prefers-reduced-motion` 全关。

颜色全部写成 `var(--dsh-*, <兜底值>)`。这里有个坑：**宿主从不定义 `--dsh-*`**，只写 `var()` 会恒取兜底、根本不跟主题。所以 `.dbutler-root` 里补了一层映射声明，把 `--dsh-*` 接到宿主真实的 `--dsw-alias-*` / `--dsw-radius-*`。九色里七色跟随宿主；不跟的两档各有理由：按钮底 `#406e75`（宿主没有「深强调填充底」这个语义 token，硬映射会让按钮在深色主题下变亮蓝、与青色前景打架）、focus 环 `#ad7200`（宿主 `--dsw-focus-ring-color` 实测是 `transparent`，映射过去等于没有焦点环）。四条取舍在契约 §5.3 逐条写明。

灰阶**只从一个基色派生**（照 Japlos 的实测手法：整份二进制只有 15 个 RGB 字面量、114 处 `.opacity()`，层级差靠叠白/叠黑而不是上百个常量）。`--dsh-ink` 是唯一的基色，`--dsh-bg-card` / `--dsh-bg-sunken` / `--dsh-border` / `--dsh-bg-hover` 四层都用 `color-mix(in srgb, var(--dsh-ink) N%, #fff)` 往上叠；宿主给了 `--dsw-alias-bg-*` 时仍然优先用宿主的。**改主题只改 `--dsh-ink` 一个值**，实测 `var(--dsh-ink)` 5 处消费。

灰阶不是一堆常量，而是**从一个基色派生**（照 Japlos 的做法：整份二进制只有 15 个 RGB 字面量、114 处 `.opacity()`，层级差靠叠白/叠黑）。`--dsh-ink` 是唯一基色，`bg-card` / `bg-sunken` / `border` / `bg-hover` 四层全是 `color-mix(in srgb, var(--dsh-ink) N%, #fff)` 派生；宿主给了 `--dsw-*` 时仍然优先用宿主的。**改主题只改一个值。**

其中**四个 token 声明了但本轮零消费**（`--dsh-bg-base`、`--dsh-radius-sm`、`--dsh-radius-md`、`--dsh-font-15`，`var()` 消费次数实测全 0）。保留是故意的，理由是「宿主有这档、我们先声明对齐」，将来落点真用到时直接 `var()` 即可、不必回头补声明：

- **字号**五档是字面值，不接 `--dsw-font-*`——宿主 font token 是 shorthand，接过去会把行高绑死。实际落点只有 `11 / 12 / 13 / 20`，`15` 未用。
- **圆角** `--dsh-radius-sm/md` 未消费——实际落点只有 `9px`（外壳）/ `5px`（按钮、chip、状态点）/ `6px`（提示行、列表项），这三个档宿主本来就没有对应值，所以没走 `var()` 是对的；将来真要用 `8px` / `12px` 才必须走 `var(--dsh-radius-*, …)`。
- **`--dsh-bg-base`** 只作为 `--dsh-ink` 的兜底链节点存在（`--dsh-ink` 已是 `var(--dsw-alias-bg-base,#171717)`），卡片底色走 `--dsh-bg-card`（9 处）与 `--dsh-bg-sunken`（4 处），用不到它。

这四条在契约 §5.2 末尾逐条写明。

## 卸载

```bash
pnpm remove dsh-butler
```

卸载即移除 `dsh-butler:root` group，并回调 `apply` 返回的卸载函数：按注册反序回收命令、工具、`pluginTeam` 服务与两条广播订阅。配了 `workOrderRoot` 的话，已落盘的任务书不会被自动删除。

## 验证

仅克隆仓库内可用（`tests/`、`examples/`、`scripts/` 都不在 `files` 白名单里）：

```bash
npm run check:all   # 语法检查：index.js + src / examples / tests / scripts 下每个 .js/.mjs（当前 76 个文件；不含根 client.js，它由 verify:layout 与 npm run check 覆盖）
npm run check       # 只查两个入口（index.js、src/index.js），装完快速自检用
npm run smoke       # 合并冒烟：hub / team / t41 / wechat / repair2 / bridge / client-widgets / guide 八套 + 契约接缝自检 + 接线自检，条数以当次输出为准（当前 584）
npm run acceptance  # 四层验收脚本（交付层 / 结构层 / 可复算层 / 行为层，共 18 项）
npm run verify:layout  # 只跑布局避让纯函数（22 条），改 client.js 布局后可单独快跑
npm run example     # 不装宿主的最小示例
```

2026-11-14 实测（全绿）：`check:all` **76 个文件**、`smoke` **650/650**（基线 202，+448）、`acceptance` **18/18**、`verify:layout` **22/22**、`suite-client-widgets` **110/110**、`suite-bridge` **152/152**、`suite-guide` **31/31**、`verify-real-context` **13/13**。

套件条数会随改动变化，**每次增减都要同步**：本节、`scripts/verify/run-acceptance.mjs` 的 `SMOKE_BASELINE`、以及 `tests/smoke.mjs` 的 `BASELINE`（后者目前是 202，只作「不许倒退」的下限保护；要让冒烟失败得更早，应把它提到与实测一致）。

`npm run acceptance` 里的冒烟基线是硬门槛（`合计 >= 202 且失败 0`），所以先把 `npm run smoke` 跑绿再跑它。

## 目录

```
index.js                 # 兼容入口，re-export ./src/index.js
cordis.patch.yml         # 只 insert dsh-butler:root
LICENSE / CHANGELOG.md   # 许可与版本记录
DECISIONS.md             # 合并期的取舍记录（唯一真源写在这里）
docs/架构.md             # 架构与逐文件判定
docs/能力对齐.md          # Butler 三项能力设计（会话创建 / 同权 / 动态选择 + 插件安装）
docs/参考-superagent-与-butler-调研.md  # 外部参考调研（候选级证据，未抓正文）
docs/证据-宿主能力-2026-11-09.md      # 宿主能力只读取证：usage/延迟/备份/UI slot 的真实形状（第 9 节记侧边栏阻塞）
docs/证据-成熟插件借鉴-2026-11-09.md  # 市面成熟实现调研（六方向；只记证据，不代表已实现）
docs/交付报告.md          # 本轮交付的实测证据与已知限制
src/index.js             # 装配：name / inject / apply（落盘根派生、扫描、反序回收）
src/config.js            # 配置默认值与校验（两包并集）
```

**落盘与状态机**（任务书 §六 的主战场）

```
src/core/state-machine.js        # 11 态 TRANSITIONS + PROMOTERS + 三个时间阈值（唯一状态机真源）
src/core/paths.js                # 落盘根派生（$DSH_HOME/butler/work_orders）与目录诊断
src/core/memory.js               # 最小任务记忆：只收 must_hold / not_doing，20 条 / 80 字 / 8KB
src/core/write-scope.js          # write_scope 重叠只提示不拦截（hintWriteScope）
src/core/guide.js                # 首次使用说明：桌面那份 md + state.json 的 firstRunDone（计划书 §九）
src/core/settings.js             # Butler 默认模型（provider/model/reasoningEffort）与 toAgentOptions
src/core/index.js                # core 层出口
src/schema/index.js              # 16 字段清单（唯一一份）+ 转出 work-order-schema 的校验函数
src/lib/work-order-schema.js     # 字段校验实现（done_when 四要素 / cancel_path / context_refs / tools_allow）
src/services/store-io.js         # 落盘与锁：index.json 指针 + <rev>.json 每版一份 + .lock
src/services/work-order-store.js # 状态编排：create / advance / scan / recordDispatch / remember
```

**宿主接入**

```
src/host/index.js                # 宿主层唯一对外入口（六模块汇总导出）
src/host/bridge.js               # probe / dispatch / wake / publish 四方法
src/host/probe-ledger.js         # 派活前的重探记录
src/host/idempotent-dispatch.js   # 派活幂等账本
src/host/wake.js                 # 终态报告 → 推进者校验 → 唤醒 origin_session
src/host/publish-script.js       # 发布四动作固定脚本（init → commit → push → tag，最多重试一次）
src/host/missing-agentteams.js   # 缺宿主时的三段式提示与降级出口
src/lib/host-api.js              # 唯一注册适配层
src/lib/host-bridge.js           # 内部适配层（仅为 t41 保留的名字与失败码，新代码别用）
src/lib/{errors,log,version}.js  # 错误码并集 / 日志 / DSH 版本区间比较
```

**命令与话术**

```
src/commands/index.js            # 三个命令的元数据表 + renderHelp
src/commands/dev-hub.js          # /dev-hub
src/commands/dsh-plugin-team.js  # /dsh-plugin-team
src/commands/butler.js           # /butler
src/commands/register.js         # 唯一注册适配点
src/surface/                     # 确认卡（恰好三样）/ 回报（一句话 + ≤3 要点 + 一个下一步）
src/prompts/                     # 话术（改文案不动代码，不并入运行时）
src/services/router.js           # 路由表唯一真源
src/services/hub-service.js      # 链执行器
src/services/team-service.js     # pluginTeam 服务
src/services/host-probe.js       # AgentTeams 探测
src/{members,orchestrator,stages}.js  # 编制 / 编排 / 阶段表
src/tools/index.js               # 两个工具一份工厂
src/effects/index.js             # 成对回收的订阅
src/web/index.js                 # 桥的装配（webServer 子 fiber + effect）
src/web/http.js                  # 守卫 / JSON 读写 / 信封（八条路由共用）
src/web/routes.js                # 八个端点：board / dashboard / policy / audit / rate / settings / presets / events
src/web/changed.js               # 三处事件源共用的静默中转（emitChanged / attachChangedChannel）
src/model/channels.js            # 运行时渠道枚举（llm.listProviders/listModels/resolveModel，60s TTL）
src/host/rate-tracker.js         # token/min 采样器（session/event → assistant/message usage.outputTokens，90s 窗口）
src/web/events.js                # SSE 通道（连接集合 / 帧 / destroy 回收）
client.js                        # 浏览器侧界面（裸 DOM + 两个 React 挂件；五种小组件 + 灯柱细条 + 快捷按钮 + 左下齿轮）
```

**验收脚本与测试套件**（都不在 `files` 白名单，仅克隆仓库内可用）

```
scripts/verify/run-acceptance.mjs  # 四层验收脚本：交付层 / 结构层 / 可复算层 / 行为层（共 18 项）
scripts/verify/verify-real-context.mjs  # 真 cordis Context 装配验证（假 ctx 照不出的「插件装不上」）
scripts/verify/verify-sse-live.mjs      # SSE 端到端：真 http.Server + 真 fetch，业务动作变数据帧（8 条）
scripts/verify/verify-layout-avoid.mjs  # 布局避让纯函数 placeCard（22 条，npm run verify:layout）
tests/smoke.mjs                    # 冒烟入口：依次跑八套套件 + 两段自检（契约接缝 37 + 接线 16）
tests/suite-hub.mjs                # 路由与链执行 / 仪表盘聚合（78 条）
tests/suite-team.mjs               # 工单与团队服务 / 停滞标记 / 通知预算（157 条）
tests/suite-t41.mjs                # schema / 状态机 / 发布脚本 / 唤醒 / 记忆（26 条）
tests/suite-wechat.mjs             # 企业微信 webhook companion 桥（19 条）
tests/suite-repair2.mjs            # 修复轮回归网：审计项 F-10 ~ F-13（20 条）
tests/suite-bridge.mjs             # 客户端桥：守卫 / 信封 / 八个端点 / settings 读写 / presets 转述 / JSONL 尾部读（152 条）
tests/suite-client-widgets.mjs     # 客户端小组件：factory 契约 / 存档迁移 / 五种类型 / 款式持久化 / 视觉纪律（47 条）
tests/suite-guide.mjs              # 首次使用说明：四道判定 / 坏状态 / 写失败 / 正文口径 / doctor（31 条）
examples/minimal.mjs               # 不装宿主的最小示例
```

## 设计决定

1. **单包多个命令**（合并时两个，现为三个）：任务书从未规定包名与目录，「收/认/派/回」是一条连续对话体验；拆两个包会让使用者先装两个、再理解谁调谁。
2. **`inject` 收空**：单包之后 `pluginTeam` 是包内服务，「另一个插件没装」这个状态不存在；原 `E_CHAIN_NOT_INSTALLED` 只保留给「服务没注册上」这种装配 bug。
3. **落盘根 `$DSH_HOME/butler/work_orders`**：任务书第 62 行原文，原实现写的 `dev-hub` 是双包命名带出来的偏差。
4. **`files` 不含 `examples/` 与 `tests/`**：包保持干净；npm 用户走导出面自检，克隆用户才跑 smoke/example。
5. **写 `dsh.client`，双入口**（2026-11-11 改）：原先「本包没有 client 侧 UI」的结论已不成立。现在 `main` 指 `index.js`（宿主侧），`dsh.client` 指 `client.js`（浏览器侧），两边共用一个包、一套 `--dsh-*` token 表。改动理由与端点契约见 `docs/契约-客户端桥-2026-11-11.md`。
6. **配置不用 schemastery**：宿主 `Config` 导出形状未取证，先用不依赖第三方包的普通校验。

## 未取证

- **已真机装进 desktop profile**（2026-11-12）：`dependencies` 加 `link:`、`pnpm install` 后 `dsh.profile.bundles` 39 项含 `dsh-butler`。桌面端进程不继承 `process.env.DSH_HOME`，所以 `~/.dsh/profiles/desktop/cordis.patch.yml` 里给它配了 `config.workOrderRoot`——不带这个键时会以 `E_DSH_HOME_MISSING` 中止装配（`docs/架构.md` G-2 的有意设计，不静默退化成纯内存）。
- `$DSH_HOME` 的实际值只在本机取证过（取值形如 `<用户主目录>/.dsh`，本文不写具体路径）；派生逻辑不依赖这个具体值。
- 锁是文件级互斥（`open(path,'wx')`），不是跨主机的分布式锁：同一台机器上多进程安全，多机共享一个目录不安全。
- **客户端界面在真宿主里逐项验过**（2026-11-13，临时 profile `rescue`，端口 18491，视口 1280×813）：三种小组件全部渲染、× 关掉后刷新仍关着、时钟三款式切换并跨重载持久化、拖拽与缩放落盘、侧边栏与空白会话文案八条常驻隐藏（各元素 `display:none` 实测）、左下齿轮面板四段全渲染（渠道 4 项 / 灯柱开关 / 五组件开关 / 重置与清空）、`/settings` 写盘真落 `settings.json`、第三方 `registerWidget` 最小示例跑通、封板键真鼠标点下去播报「已复制到剪贴板」。**只验过 1280×813 一种视口**；1080p、窄窗口、长工单列表滚动没测。
- **灯柱语音态没验到底**：`navigator.mediaDevices` 与 `AudioContext` 都在、权限 API 报 `prompt`，但在这个 headless 的 ego 会话里 `getUserMedia` 既不 resolve 也不 reject（真浏览器带真麦克风时不会这样）。代码三条回落路径（缺 API / 缺 AudioContext / 拒权）都写了，**真机拾音跳动没眼见为实**。
- **灯柱任务态没验到有柱的样子**：本机没有正在运行的多 agent 任务，`/rate` 恒返回 `{ runs: [], windowMs: 90000 }`，卡片如实显示「当前没有正在跑的任务（采样窗口内不足两个样本）」。柱高归一与 24 列上限只有单元断言覆盖。
- **SSE 全链路已在真宿主上验过**（2026-11-12 01:38）：临时 profile 里用一次性探针调真业务函数 `recordAudit()`，浏览器 `EventSource` 经**真实 `dsh-host-webserver` 路由分发**实收 4 帧（间隔 ~5 秒、`card:'audit'`），**审计卡自动重绘**、无需手动刷新。落仓回归：`tests/suite-bridge.mjs` 137 条 + `npm run acceptance` 第 17 项（`verify-sse-live.mjs` 8 条，真 `http.Server` + 真 `fetch`）。三处事件源（`team-service` dispatch/pin/status、`core/audit` `recordAudit`、`host/wake` `handleTerminalReport`）都经 `src/web/changed.js` 的 `emitChanged()` 发帧。**仍未验**：A 处（工单状态变更）与 C 处（终态回流）只在合成探针下跑过，没在真实多 agent 会话里端到端跑过。
- **1280 宽下加不满五种组件**：三张默认卡 + 再加两张时整屏就找不到 ≥200×120 的空位（穷举实测），再往后会按 1 / 0.85 / 0.72 / 0.6 / 0.5 逐档缩小再找，连最小都放不下就如实播报「放不下」。宽屏（overlay 1448）推算多张组件零重叠，所以这是窗口太窄，不是算法错。
- **`/policy` 的 `available.providers` 只有本机的实测形状**：本机所有渠道的 `efforts` 都是空数组（模型不支持选思考档位），所以「有档位时怎么渲染」只走了代码路径、没见到真数据。三条硬规矩写在 `src/model/channels.js` 文件头：不写死档位名、`efforts` 空就不显示不传、失效回落要在 UI 说明原因。

## License

MIT，见 `LICENSE`。
