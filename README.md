# dsh-butler

一句话进来，一份能开工的活派出去，一个结果回到用户眼前。

七个同类项目的首屏，全都在讲「从哪装」。开发那一侧最多留一条链接。我们反过来：把被省略的那半屏做成正文——一句话进来，判定该走哪条链、加载哪个 skill、会动什么，确认之后才动手。

## 30 秒看懂

一个包，三个命令：

- **`/dev-hub`**：把一句开发请求路由到六条链之一，只判定、不实现；默认 `dryRun`，只报「走哪条链、会动什么」，不落盘不派活。
- **`/dsh-plugin-team`**：`team` 那条链的执行体——产任务书与任务图、按就绪集派活、读状态机、收终态报告。
- **`/butler`**：管家一屏入口——不带参数看全部工单（状态翻成人话、钉住与「需要你动手」优先），带一句话直接开工，`show` / `pin` / `unpin` / `cleanup` 是四个高频动作的短写，`doctor` 自检桌面那份使用说明（加 `--rewrite-guide` 重写一份）。

两条命令共用同一份路由表（`src/services/router.js` 的 `ROUTES`）、同一份错误码表（`src/lib/errors.js`）、同一份任务书存储与 `pluginTeam` 服务。单包之后不存在「另一个插件没装」这个状态。

四个模型工具：`dev_hub_route`（六条开发链）、`plugin_team`（任务书与派活）、`butler_board`（工单看板）、`butler_route`（分层选路，见下一节）。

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

## 分层选路：一次只答一层（`butler_route`）

上一节那张表回答的是「走哪条链」，只管开发类请求；`butler_route` 回答的是更前面的一问——**这件事该按哪一层的规矩来办**。上一层只给这一层要用的东西，下一层要用的正文再按需读：

| 层 | 回答什么 | 给调用方什么 |
|---|---|---|
| `catalog` | 手上有哪些本事 | 目录清单：每棵树、每个分支、每个 skill 一行摘要（名字 / 一句话什么时候用 / 会不会不可逆）。**不含任何 SKILL.md 正文**——这就是「按需加载」的全部意义。 |
| `domain` | 这是文学还是非文学 | 领域 + 置信度 + 一句人话理由；判不准时 `needsClarify` 加一句现成的反问，不瞎猜。 |
| `branch` | 落在哪一类 | 分支 id + 候选 skill 名单。 |
| `leaf` | 具体用哪个 skill | 一个 skill + 什么时候用 + 副作用；拿不准时 `needsMoreBranch` 为真，附下一层选项，让团队在 a/b/c 里再分一次。 |
| `taskState` | 接着旧单还是新活 | `continue`（带单号）/ `new` + 理由。**拿不准一律偏 `new`**，并给一句确认问句——把新活挂到旧单上比多问一句贵得多。 |
| `teamPlan` | 交给谁 | 复用现有团队还是另起一支、先派哪个角色、要用多大劲、依赖哪几张未结的单。只出建议，不查不建不发。 |

用法就是顺着往下推：先 `catalog` 报家底 → 用户说了事 → `domain` → `branch` → `leaf`（要再分支就按 `options` 问一句）→ `taskState` → `teamPlan`。每一层都可以停：用户只说「帮我看看有什么」，到 `catalog` 就够了。

判定全是纯函数（`src/services/router.js`），不读盘、不发消息、不建团队、不写工单；读 skills 目录的只有 `src/services/skills-index.js` 一个 IO 模块（默认 `$DSH_HOME/skills`，其次 `~/.dsh/skills`；同一个进程里 60 秒缓存一次；扫不到返回空目录加一句人话，绝不抛）。八条 `OUT_OF_SCOPE` 仍然先过，命中即拒。

## 安装

```bash
pnpm add ./plugins/dsh-butler
```

装完在 DSH 插件列表里启用。宿主按 `package.json` 的 `dsh.bundle.patch` 找到 `./cordis.patch.yml`，它只 `insert` 一个 group（`dsh-butler-root`，2026-11-17 起行 id 去掉冒号，市场页补丁层的行 ID 正则不收 `:`），不动根 `cordis.yml`。

要求：Node `^22.19.0 || >=24.0.0`；DSH `>=0.2.0-rc.1 <0.3.0-0`（**只写在 `engines.dsh` 一处**，比较逻辑集中在 `src/lib/version.js`）。

> **npm 安装的用户请注意**：本包的 `files` 白名单不含 `examples/` 与 `tests/`，所以 `npm run example` 与 `npm run smoke` **仅克隆仓库内可用**；npm 安装的用户请用下一节的自检命令。

## 装完怎么确认能用

克隆仓库的用户：`cd plugins/dsh-butler && npm run smoke`，最后一行会打印汇总条数。分段固定为十四套套件加两段自检：`suite-hub` / `suite-team` / `suite-t41` / `suite-wechat` / `suite-repair2` / `suite-bridge` / `suite-client-widgets` / `suite-guide` / `suite-workspace-guide` / `suite-speech` / `suite-router` / `suite-boot-inject` / `suite-health-note` / `suite-deliver` 十四套 + 契约接缝自检 + 接线自检；**具体条数随改动增减，本文不写死**——以当次输出为准（本轮收口复跑是 1128/1128）。另有 `npm run check:all` 逐文件语法检查。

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
样例：plugins/dsh-butler/docs/小组件接入.md#L9（现成文件的一行，不是现做的例子）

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

## 界面：五种小组件 + 灯柱 + 侧栏入口（`client.js`）

2026-11-11 起本包是**双入口**：宿主侧一套命令 / 工具 / 服务（`src/`），浏览器侧一个客户端界面（`client.js`）。`package.json` 的 `dsh.client.inject` **只剩一项**：`@deepseek-ai/dsh-client-ui-slots`（挂槽）；`platform` 是 `web`。宿主据此把 `client.js` 当 client 插件加载，`exports["./client"]` 指向同一文件。

原先这里声明五项（另含 `ui-renderer` / `ui-workspace` / `ui-layout` / `api-workspace-controller`），已收敛到一项 —— **两处 inject 是两套东西，别混**：`package.json` 的 `dsh.client.inject` 只是「这些包要在我之前到达」的加载顺序提示（写了不存在的包名宿主静默跳过，不报错）；`client.js` 工厂返回的 `exports.inject` 才是 cordis 的服务依赖，硬要求。收敛的动因见下一节。

`client.js` 与 `dsh-widget-shell` 同形：`window.__ModuleLoader__.load({ id: 'dsh-butler', factory })`。工厂 `factory(require)` 三态兼容（老 loader 传 `require` 函数、新 runner 直接传 `React` 本体、`verify-layout-avoid.mjs` 完全无参调用），返回 `{ apply, dispose, inject: ['slots'], placeCard, loadState, statusTone }` 六键——`placeCard` / `loadState` / `statusTone` 是布局验证脚本的入口，不许删。样式是单个 `<style id="dsh-butler-style">`，类名一律 `dbutler-` / `dbw-` 前缀；小组件位置 / 尺寸 / 开合 / 款式存 `localStorage` 的 `dsh.butler.client.v1`，便签另存 `dsh.butler.notes.v1`。

界面挂五个宿主 slot：`shell.overlay`（id `dsh-butler-overlay`，order 100）放小组件层，`conversation.hero.brand.mark`（id `dsh-butler-whale`，order 100）放像素鲸鱼（146px，3.6s 呼吸动效）。另有三个 React 挂件：`conversation.input.right`（id `dsh-butler-seal`，order 60，封板键）、`settings.section`（id `dsh-butler-settings`，order 140，管家界面设置页）、`sidebar.footer.action`（id `dsh-butler-entry`，order 200，label `Butler`，宽栏带文字、收起只留图标）。五个挂槽都包了 guard，一个挂不上只 `console.warn`，不连累插件。

界面底板只剩一样常驻东西：**底部灯柱细条**（`.dbutler-strip`，设置页里可关，默认开着）。早先的右下快捷按钮行（`.dbutler-tools`，刷新 / 麦克风 / 重置布局 / 清空便签四颗）、左下齿轮（`.dbutler-gear`）与「＋ 小组件」画廊（`.dbutler-gallery`）已整套删除：这些能力全部并进宿主原生设置页的「管家界面」一节（见下），界面上不再有第二套设置入口。

### 启动：inject 只留 `slots`，apply 分段降级，信标自证（2026-11-16）

这一节记的是「插件到底有没有跑起来」这件事本身 —— 之前它是不可观测的。

**A. cordis `inject` 从四个服务收敛到一个。** 工厂返回的 `inject` 原来是 `['slots', 'uiWorkspace', 'workspaces', 'layout']`。cordis 的 `inject` 是硬依赖：写进去的服务只要有一个没被 `provide`，fiber 就停在「等待激活」，`apply` **一次都不会执行** —— 宿主里看到的是 `client-modules/<id> is waiting` 加一个空的插槽列表，界面上什么都不缺、也什么都不出现。`workspaces` 在宿主侧根本没有（`@deepseek-ai/dsh-api-workspace-controller` 的 `workspaces` 服务不是每个宿主都有），于是整段界面被这一条声明挡死。现在 `inject: ['slots']`，只留真正必需的那一个；另外三个改用到的时候才 `serviceOf(name)` 懒取（`reflect.get` → 直接属性 → `null`），取不到就走降级路径，不抛：

| 少了的服务 | 降级后 |
|---|---|
| `layout` | 启动时不收侧栏（`console.warn` 一次就返回），排版改读 `[class*="_centerCol"]` 的矩形 |
| `uiWorkspace` / `workspaces` | 入口按钮 `data-blocked` + `title` 写明缺哪个服务；`enterButler()` 由 `throw` 改 `warn` + `return null`，调用点先判空再播报，**不误报成功** |

**B. `apply` 分段降级：画一点，胜过全有或全无。** 整个 `apply` 体按「⓪ 注册槽位 → ① 骨架（注入样式 / 建根 / 渲染 / 排版）→ ② 数据刷新（看板 / 策略 / 审计 / 语音 / 可见项）→ ③ 事件（`connectEvents` / `visibilitychange` / `keydown` / `resize` / `MutationObserver`）→ ④ 侧栏收起与小组件 API」分五段，每段过一遍内联的 `step(what, run)`：同步异常就地 `catch`，异步段（`refresh*` 都是 async）另接 `.catch()` —— 不接就是 unhandled rejection，在宿主控制台里看着像本插件崩了。任一段失败只 `console.warn('[dsh-butler] …失败：…')`，**已渲染的东西不回滚**。整段外面还有一层兜底 `catch`（`apply 中断`），专收漏网的异常。

**C. 启动信标：把「我到了」写进磁盘。** 真机上拿不到浏览器 console（launch token 只在内存、没开 remote-debugging、屏幕还锁着），于是 `apply` 一旦跑到槽注册之后就往 `POST /api/dsh-butler/beacon` 发一条 `{ phase: 'applied', pluginVersion, hasBootRow: true, slots: { registered } }`；兜底 `catch` 发 `{ phase: 'apply-error', error, stack }`（各截 2000 字）。发不出去就闷掉 —— 连 `new URL()` 都包在 `try` 里，信标**绝不允许影响渲染**。桥把它追加进 `<DSH_HOME>/butler/diag/beacon.jsonl`（与 `work_orders/` 同级派生，按 1 MiB 滚动，**超过 7 天也不删**）。四个 phase 与白名单见 `src/core/beacon.js`。

**D. 一条命令取证（`scripts/verify/verify-client-boot.mjs`）。** 读那份 JSONL，把「没跑 / 跑了 / 跑挂了」判成一个退出码：`0` 最近 15 分钟内有 `applied`、`1` 有上报但始终没到 `applied`（`apply-error` 打 error 与 stack 前 500 字）、`2` 只有更早的历史信标、`77` 跳过（信标文件不存在或包导不进来）。用法、路径派生（`core/beacon.js` 的 `beaconFile()`，与写的那一侧同一个函数）、坏行跳过、以及**两条边界**（`applied` 开头那条只证到槽注册为止，2026-11-16 起另有 `stage:"skeleton"` 的骨架快照信标；`~/.dsh/dsh-console-client-slots.log` 不能当判据）见本文「验证」章里那一节。

### 五种小组件

小组件是 `shell.overlay` 里可拖、可缩、可关的独立方块。**卡片没有「头」**：整块就是内容，顶部 12px 是一条透明抓取条（`.dbutler-grip`，鼠标按上去光标变 `grab`），放大镜似的缩放手柄压在右下角、悬停或卡内有焦点才显形。关掉一张卡走**右键菜单**里的「移除」（写进存档、刷新后仍关着）；外面再加双保险——设置页「小组件」小节的每类开关。要加回来或再要一张同类型的，去宿主原生设置页「管家界面」→「小组件」小节：每类一行开关（有没有开着）+ 一个「＋」（再要一张）。同一类型可以同时开多张。

| 类型 | 标题 | 数据来源 | 款式 |
|---|---|---|---|
| `board` | 工单看板 | `POST /board` → `workOrders` / `attentionBudget` / `degradedListing` | — |
| `dashboard` | 仪表盘 | `POST /dashboard` → `metrics`（数组，八项指标） | 紧凑 / 详细 |
| `audit` | 审计流 | `POST /audit` → `entries` / `truncated` / `reason` / `badLines` | 紧凑 / 详细 |
| `clock` | 时钟 | 纯本地（`requestAnimationFrame`） | 数字 / 指针 / 电子 |
| `notes` | 便签 | 纯本地 `localStorage`（键 `dsh.butler.notes.v1`） | — |

2026-11-13 削掉三种：`policy`（模型路由）不再是卡片，结论并进工单卡底部那行「谁判断 / 谁执行」；`quick`（快捷操作）不再是一张卡；`lampbar`（灯柱）改成常驻细条 + 设置开关。理由一致：三者都不是数据卡，做成可拖方块只占地方、还要跟真的卡片抢位置。

2026-11-14 又拆了一次：**便签从时钟的第四个款式拆成独立的 `notes` 卡**（`clock` 只剩数字 / 指针 / 电子三款）。旧存档里 `clock` 卡上的 `mode: 'notes'` 由 `loadState()` 迁移成一张 `notes-<n>` 卡，`LAYOUT_REV` 同时 4→5，几何按新版本重排一次。

**默认只有三张**（工单看板 / 审计流 / 时钟），其余两种由用户点「＋」自己加。理由不是审美：`verify-layout-avoid.mjs` 用 27 条断言钉死了默认三张卡的逐值几何，默认多出组件会让用例⑨⑬ 变红。新增实例走 `state.extra` 通道，与默认三张的几何恢复通道互不干扰。

三款式时钟都是真画，且都**铺满整张卡**（`padding: 0`，卡头拆掉之后没有别的东西占位）：指针款 60 格刻度（major 1.5px / opacity 1，minor .6px / opacity .42）+ 三根带圆尾的针，盘面是**圆盘**不是超椭圆 —— `<circle class="dbw-dial" r="50">` 抵满 100×100 外接方框，边线是同心 `<circle class="dbw-rim" r="49.5">`（`fill:none`、`stroke:var(--dsh-line-strong)`、`non-scaling-stroke`），无渐变、无投影、无滤镜；电子款是 `segGeom()` 画的真七段多边形（不是点阵字体）；数字款大字 + 日期。

三款共用四个苹果色 token：`--dbw-clock-accent`（闹钟橙，秒针 / 秒针尾点 / 轴心 / 电子款秒位）、`--dbw-clock-dial`（表盘底）、`--dbw-notes-accent`（备忘录黄，便签光标与字数）、`--dbw-notes-ink`（便签正文色）。两个强调色明暗同值，深色主题只换盘底与便签字色两项。**款式切换走卡片右键菜单**，即改即画、存档。

### 卡片交互：右键菜单 + 顶部抓取条

原来卡头那一行（标题 / 款式下拉 / 刷新 / ×）整套删了 —— 它既吃掉 8px 12px 的竖向空间，又让「整卡铺满」做不到。四件事现在的落点：

- **拖**：卡片顶部 12px 的透明抓取条（`.dbutler-grip`，`cursor: grab` / `:active` 变 `grabbing`）。卡片本身 `tabIndex = -1`，只接受程序聚焦，不占 Tab 序列。
- **缩**：右下角 `.dbutler-resize`，默认 `opacity: 0`，`.dbutler-card:hover` 或 `:focus-within` 才以 `.15s` 淡入。
- **事件角标**：看板卡右上角一颗 8px 圆点 `span.dbutler-dot[data-event-badge]`（`top:14px right:10px`，让开抓取条；默认 `opacity:0`，`data-down="true"` 才亮，颜色 `--dsh-danger`）。
- **其余全进右键菜单**（`contextmenu` → 单例 `div.dbutler-menu[role="menu"]`），六组顺序：**款式**（只有该类型真有多个款式时才出现）→ **放到** tl / tr / bl / br 四角 → **大小** 小 / 中 / 大 → **刷新**（只有带数据源的卡才有）→ **置顶** → **移除**（`data-tone="danger"`）。当前生效的项带 `aria-checked="true"`。

菜单的键盘与关闭：打开即聚焦第一项，↑ / ↓ 循环，Enter / Space 触发，Escape 关掉并把焦点还给那张卡；外部 `mousedown`（捕获段）、`resize`、`scroll`（捕获段）、再右键一次都会关掉它。定位先落在右键点，右 / 下越界就翻到反方向。`render()` 与 `dispose()` 开头都先 `closeMenu()`，免得菜单挂在一个已经被拆掉的卡片上。

**三档大小按出厂尺寸算，不按当前尺寸算**：小 = 出厂 ×0.72、中 = 出厂、大 = 出厂 ×1.45，结果夹 `MIN_W` / `MIN_H`。所以点几次「小」都停在同一档，不会一路缩到下限、也不用自己找回「中」。

### 工单看板：三段分组 + 详情展开 + 行尾推进

看板是唯一一张**可写**的卡（其余都是只读快照）。

**三段分组**按 `statusTone()` 那一套判据分：等你动手 / 正在跑 / 已结束，段标题带张数（「等你动手 2 张」）。空段不画标题，省得满屏空分段。`status` 字段缺失的单不丢：归到第四段「状态未知」里留着。归档单另起一段「已归档 N 张」，最多列 12 行，多出的写「另有 N 张未展开」。

**详情展开**：每行行尾一颗「详情 / 收起」，点整行也能开合（按钮与详情块自己拦冒泡，别点着文字就把卡收起来）。状态说给读屏听（`aria-expanded`）。展开态只存在内存里（`boardExpanded` 这个 Set），SSE 刷新不清空 —— 用户正看着的那张不该自己收起来。详情**只列 `/board` 的 list 投影真有的字段**（状态 / 目标 / 摘要 / 回到会话 / 任务书齐缺 / 钉住 / 卡住 / 归档时间 / 任务书版本 / 创建 / 更新）；`done_when` / `verdict` / 派发任务 id 这些投影里没有的，宁可不画也不画一行「未知」。

**行尾推进按钮**按当前状态给，全走 `POST /api/dsh-butler/advance`：

| 当前状态 | 按钮 |
|---|---|
| `draft` | 确认 → `confirmed`；取消 → `cancelled` |
| `reported` / `expired` / `failed` / `abandoned` | 收工 → `closed`；取消 → `cancelled` |
| `interrupted` | 接着干 → `running`；取消 → `cancelled` |
| `confirmed` / `dispatched` / `running` | 只有取消 |
| `closed` / `cancelled` | 没有按钮 |

主推进那颗给主色，「取消」保持静音 —— 两颗都亮就分不出主次。请求期间行内按钮禁用；成功播报一句、整块重画（服务端的顺序与状态才是真源）；失败把服务端给的理由原样写在这一行里（红字），不 alert、不跳走，行留在原地。没有 `id` 的投影推不动也展不开，行尾整块按钮区不画。

卡底还有一行「谁判断 / 谁执行」，读的是同一份 `/policy` 快照。

### 灯柱细条的双语义

灯柱不是小组件，是贴在最底部的一条 34px 细条（`.dbutler-strip`），开关在宿主设置页「管家界面」→「灯柱」行，**默认开着**。同一个条两种含义，靠明暗区分：

- **任务态（深色）**：柱高 ∝ 每分钟输出 token 数，数据来自 `POST /rate`（90 秒滚动窗口，每列一个 run，最多 24 列，标签 `任务 <runId 前 6 位>`）。柱高按窗口内峰值归一。**一个 run 都没有时不再整条消失**：改画静息态 —— 24 根 `height:6px`、`opacity:.35` 的空柱，底下垫一条 1px 底线 + 一句「现在没有在跑的任务」（`dataset.resting = 'true'`）。原因很直接：之前空态整条不渲染，用户看到一条空白以为插件坏了；静息态让「它在、只是没活干」这件事看得见，而且静息↔任务切换时列宽不变，不会整条跳一下。`/rate` 还没就绪（`phase !== 'ready'`）时同样画静息柱，文案换成「正在看有没有任务在跑…」；`error` 分支照旧只报错，不画柱。
- **语音态（浅色）**：32 根柱的波形 × 实时音量，来自 `getUserMedia({audio:true})` + `AnalyserNode.getByteTimeDomainData()`。**只有用户点了麦克风键才申请权限**；设置里没开灯柱时点麦克风只播报「先在设置里打开灯柱，再开麦克风」；缺 `navigator.mediaDevices`、缺 `AudioContext`、用户拒权三种情况都静默回落任务态 + 播报一句原因，不弹窗。

`subagent/start` 事件不带工单号，所以灯柱的 `workOrderId` 拿不到时给 `null`，绝不拿 runId 冒充。

### 管家界面：宿主原生设置页里的一节

本插件**没有自己的设置浮层**。所有开关都长在宿主原生设置页（左下原生齿轮点开那一页）里的一节 `settings.section`（id `dsh-butler-settings`，order 140），标题「管家界面」，一行小字说明「主页会话只做 Butler：派单、建团队、分任务。数据卡与小组件都在这里管。」

节里从上到下六行 + 「语音朗读」分节（八行）+ 「派活默认」分节 + 一个「小组件」小节（顺序即代码里的顺序）：

| 行 | 做什么 |
|---|---|
| 灯柱 | 一个开关，默认开 |
| 启动时收起侧栏 | 一个开关，默认开。**只收一次**：第一次挂载时如果侧栏还开着就调宿主的 `layout` 服务 `toggleSidebar()` 收起来，之后按 ⌘B 开就是开着（详见下节） |
| 布局 | 两颗按钮，都带行内二次确认（点一次变「确定？」，再点才执行）：「恢复出厂三卡」= 卡片集合回到默认三张 + 几何回出厂；「只排当前这些卡」= 不增不减，只把位置尺寸排回出厂值 |
| 便签 | 「清空便签」：清掉本机 `localStorage` 里那段文字，不动任何工单 |
| 麦克风 | 「麦克风跟随」/「停止跟随」：灯柱跟随官方语音输入 |
| Butler 工作区 | 一个「进入 Butler 工作区」按钮：建一个独立工作区（`butler-workspace`）并切过去，下次再点直接回那个会话。也吃全局键 ⌘/Ctrl+Shift+B |
| 语音朗读 | 八行：开关 / 自动朗读 / 音色 / 语速 / 音量 / 朗读风格 / 小米密钥 / 试听停一下，末尾一行状态（详见下节）|
| 派活默认 | 三行下拉：渠道 / 模型 / 思考档位，加一颗「保存」和一颗「重新读设置」。渠道清单复用 `/policy` 的 `available.providers`（不另发请求）；点了保存只有端回 `saved:true` 才算成功。渠道选出来却零模型时保存禁用 |
| 小组件 | 每类一行开关（有没有开着）+ 一个「＋」（再要一张，可重复）。五种类型全体列在这里 |

### 启动时收起侧栏（第 6 批 C）

宿主自己就是侧栏的主人，本插件只在**第一次**挂载时帮它收一次，之后不再干预。`ensureSidebarCollapsedOnce()` 的判据全在这里：

- 设置页那个开关关着 → 直接返回，什么都不做。
- `sessionStorage` 的一次性标记 `dsh.butler.sidebar.collapsed.v1` 已经是 `'1'` → 返回（同一个标签页不重复收）。
- 用 `requestAnimationFrame` 轮询等宿主骨架 `[class*="_frame"]` 出现，超时 `SIDEBAR_WAIT_MS = 2000` 用 `Date.now()` 判 —— **不引 `setTimeout`**，保住「零定时轮询」那条断言。
- 骨架已在位就先读 `[data-sidebar-collapsed]`：已经收起就只置标记，不再调一次（免得用户明明收好了又被我们切一次）。
- 取 `serviceOf('layout')`，只有 `typeof toggleSidebar === 'function'` 才调。
- 拿不到服务或调用抛错：`console.warn` 一次，不重试、不弹窗、不 `announce` —— 收不起侧栏是观感问题，不该打断用户。
- 入口带 `stopSidebarWait()`，`dispose()` 里也调一次，防热重载叠出两串 rAF 轮询。

用户在设置页把开关重新打开时会顺手清掉那个 `sessionStorage` 标记，否则「关掉开关 → 再打开」要等到清缓存才生效。

页首还有一行**工作区健康**（`.dbw-set-health`）：只在 `/dashboard` 真给了数字时出现，写「正在跑 N 个会话」「卡住 N 张单」这类。拿不到的项不写、不填 0。

设置落 `$DSH_HOME/butler/settings.json`（与 `work_orders/` 同级），`src/session/launcher.js` 派活时读它并翻成宿主的 `AgentOptions`；调用方显式传了 `agentOptions` 就以调用方为准，不被用户偏好悄悄覆盖。

**默认模型 / 思考档位在设置页里改**：第 1 批拆浮层时那套「渠道 → 模型 → 思考强度」三级联动选择器一起删了，只剩服务端能力；t16 已在同一节的「派活默认」分节补回三行下拉 —— 选完点「保存」，写进 `$DSH_HOME/butler/settings.json` 的 `defaultModel`，建子会话时由 `src/session/launcher.js` 的 5.5 / 5.6 段折进 `agentOptions`。手改文件仍有效，只是不再是唯一路径。

### 语音朗读：云端合成 + 系统语音兜底

设置页「管家界面」里有一节「语音朗读」，一行小字说明「管家把话说出来。云端合成（小米 MiMo）与系统语音二选一，云端不通就自动退回系统语音。」下面八行 + 一行状态：

| 行 | 做什么 | 判据 / 细节 |
|---|---|---|
| 语音朗读 | 一个开关，默认**关** | 关着就一声不念（连系统语音也不念）。打开时行内小字顺手写清「云端合成已就绪：<音色>」或「还没配小米密钥，念的时候走系统语音」 |
| 自动朗读 | 一个开关，默认关 | 每轮助手说完自动念一遍。**判据是宿主的 `[data-chat-running]` 属性消失**，不是「界面上有新文字」—— 后者在流式输出时每帧都成立，会把一段话念成几十段 |
| 音色 | 下拉，8 条：冰糖（活泼少女）/ 茉莉（知性女声）/ 苏打（阳光少年）/ 白桦（成熟男声）/ Mia / Chloe / Milo / Dean | 选项来自 `/speech-capabilities` 的 `voices`；端没给就回落客户端内置的同八条 |
| 语速 | 下拉 0.75× / 1× / 1.25× / 1.5× | 只改 `<audio>.playbackRate`，不动系统语音 |
| 音量 | 下拉 40% / 70% / 100% | 只影响管家念出来的声音，不动宿主的提示音 |
| 朗读风格 | 自由文字，上限 200 字，**失焦或回车才写盘** | 一句语气提示（「温柔一点、语速慢一些」）。每敲一个字存一次会在宿主那边写成几十个请求 |
| 小米密钥 | `type=password` 输入框 + 「存下」+「清除」 | 框里的值**永远是本地那串临时输入**，绝不从端上取回来 —— 端上根本没有明文（`/settings` 回包里 `speech.apiKey` 恒为空串，只带 `hasApiKey` 布尔）。存下即清空输入框，免得截图或投屏把它带出去。「清除」走 `clearApiKey: true` |
| 试听 | 「试听」+「停一下」 | 试听念一句固定的「你好，我是管家。」；开关没开时先播报「先把「语音朗读」打开」，不假装念过 |

末尾那行状态（`.dbw-set-status[data-tone]`）只在有记录时变色：存下是 `ok`，没存下是 `warn`。

**取数、合成、播放三段的落点**：

- 能力快照 `refreshSpeech()` 走桥的 `/speech-capabilities`（`callBridge` 那条路，8 秒超时够）；失败只在自己那一行写「读不到语音能力：<原因>」，不弹窗不播报。
- 合成 `sayText()` **不走 `callBridge`，自己 `fetch` `/speech`**。原因很实在：`callBridge` 的超时是 8 秒，而一段长文在宿主侧要等上游 30 秒（`SPEECH_TIMEOUT_MS`），共用那条超时等于长文必失败。这里自带 `AbortSignal.timeout(45000)`。
- 播放是**队列**：`SPEECH_MAX_QUEUE = 4`，超了先丢最旧的一段；`createObjectURL` 只在一处创建、也只在一处（`releaseSpeechUrl`）释放；`onended` / `onerror` / `play().catch()` 三条出口都先释放再下一段。`dispose()` 里 `stopAutoRead()` + `stopSpeech()` 一起收（后者清队列、`pause()`、释放 URL，并 `speechSynthesis.cancel()`）。

**永远不哑掉**是这一节的底线：没配密钥、`fetch` 抛错、上游非 2xx、拿回来的 blob 解不开 —— 四种情况一律 `announce()` 一句原因 + 退回系统语音（`speechSynthesis`，`lang: 'zh-CN'`）。系统语音那条路还带一层去重：同一句话 2 秒内不重复念，防回声。

文本在开口之前先洗一遍（`cleanSpeechText()`，宿主侧对应 `cleanForSpeech()`）：代码围栏整块删掉、表格行删掉、URL 删掉、行内反引号和井号列表符去掉、图片与链接只留文字 —— 念出来不该是「左括号左括号反引号」。

### 宿主壳：2 条 CSS 补丁 + 三轨交还宿主

`CHROME_HIDE` 只有两条（`applyChrome()`，`client.js:3974`），插件活着就生效（没有开关），全部只改 `display`：

| 选择器 | 藏掉的东西 | 为什么非藏不可 |
|---|---|---|
| `_handle` | 第一轨的列拖拽把手 | 透明的 8px 命中带（`position:absolute`、`top:0`/`bottom:0`、`width:8px`、`margin-left:-4px`），正骑在侧栏与正文的列边界上。overlay 铺满正文后它压在左侧卡片边缘，想拖卡片会误触成拖列宽，一拖宿主三轨列定义就变 |
| `_widthHandle` | 会话宽度拖拽条 | `width:min(10px, …)` 的命中带。正文宽度由管家界面自己定，这条拖了也没效果，只剩吃掉右侧 10px —— 正好落在右上那张看板卡的右缘，截走卡的点击 |

**这两条的共同点是：肉眼看不见的拖拽命中带，不是内容、不是状态。** 判据只有一句 —— 遮罩式清场只能在真的压住卡片时才做，而且要能指着具体像素说清压了哪里。

**2026-11-16 撤掉了九条**（用户原话：「顶栏没了，底栏也没了。看不了上下文占用和子代理数量和预设选择和智能体团队之类的东西了」）。它们曾是这张表的主体，现在全部作废、**不许再加回来**（`tests/suite-client-widgets.mjs` 有反向断言）：

| 撤掉的选择器 | 它是什么 | 当初为什么藏 / 为什么错 |
|---|---|---|
| `_titleGroup` | 首页「探索未至之境」标题组 | 为「主页只留鲸鱼」而藏。只在空会话 hero 出现，挡不住任何卡片，藏掉的纯粹是「这是哪」的标识 |
| `_previewBadge` | 「预览版」角标 | 同上，跟卡片没有像素交集 |
| `_headerBlank` | 空会话顶部「DeepSeek · 新会话」行 | 它同时是空会话态唯一的状态行 |
| `_modes` | 输入框左下权限切换器 | 当初的理由是「默认已是完全权限」。看不见权限本身就是风险，这不是理由 |
| `_dock` | 输入卡下方状态行（上下文占用 / 速度 / 缓存命中 / token 累计） | **整个界面里唯一能读运行状态的地方**，用户点名要的第一件东西 |
| `_titleCluster` | 正文态面包屑标题行 | 预设选择、子代理数都挂在这一行上（`_header` 本体始终没动 —— 那是唯一的窗口拖动区） |
| `_headerUtilities` | 标题行右侧动作（「更多」） | 智能体团队入口在这一组里 |
| `_notice` | 输入卡里的 info 横幅 | 报错走 Toast，但「已复制」这类反馈不是报错 |
| `_tabs` | 视图标签行（轨迹 / 统计） | 「管家界面只该有一屏」不成立 —— 这两屏是宿主的能力 |

**一句话总结这九条**：没有一条是「挡住卡片的壳」，全是「读状态与进功能的入口」。当初的错不是藏得多，是把「挡住画面的东西」和「我能拿来看状态的东西」混成了一类。

**侧边栏与「默认工作区 / 标准模式」那行不在表里，而且是故意放出来的**（2026-11-14 第 2 批）：侧栏是本插件「管家界面」设置页的唯一入口，藏它等于把自己的设置页一起藏了；工作区行不放开，换了工作区也看不出在哪个。

**插件一行 `gridTemplateColumns` 都不写**。`_frame` 的骨架轨道归宿主（三条：`.sidebarCol` / `.centerCol` / `.rightbarCol`，见 `AppFrame.tsx:295` 与 `AppFrame.module.css:60/:69/:265`）。早先那套「`frameTrackCount()` 数轨道 → `frameColumnsFor()` 生成列定义 → `applyFrameColumns()` 写入」与本插件直接隐藏 `_sidebarCol` 的做法，2026-11-14 第 2 批整段删除；连带 `normalizeColumns()`（比对前把 `minmax(0,1fr)` 与 `minmax(0px, 1fr)` 抹平）也不再需要 —— 不写列定义就没有「读回值 ≠ 写出去值 → 再写 → MutationObserver → 再写」的死循环。那场事故（renderer 顶到 71% CPU、整页假死）的复盘保留在 `docs/交接.md` §27。

`applyChrome()` 开头有一道早退：宿主还没挂上 `_frame` 就什么都不做。写的时候逐条先核对当前 inline 值再写（`element.style[prop] !== value`），并先清掉已经不在文档里的孤儿元素。

关掉插件（`dispose()`）时逐条按记下的 inline 原值还原，不靠删 className。宿主首屏的壳是分批挂载的，所以 `scheduleLayout()` 的 rAF 里还会再补一次 `applyChrome(false)`（不重排，避免 rAF 自激）。

**没有「打开管家界面」这个开关**（2026-11-13 删掉）。它原本长在设置面板里 —— 而设置面板本身就长在管家界面里，一旦关掉，面板跟着消失，用户再也点不回来。真机上真的踩到了：存档里留着 `"enabled":false`，重启后整层界面全部不渲染，看起来像「插件根本没加载」。现在界面常驻，旧存档里的 `false` 由 `loadState()` 直接忽略。

### 封板键与预设

输入框右侧一枚「封板」。桥里除 `/settings` 外全是只读快照，没有派单写入口，所以这一键不假装落单：读出宿主输入框（`div[contenteditable="true"][role="textbox"]`）里的草稿 → 复制到剪贴板 → `aria-live` 播报「粘到 `/butler` 后面就是一张派单任务书」。真能落单的路是 `/butler` 命令与 `plugin_team` 工具，两条都在宿主侧。

剪贴板走同步 `execCommand('copy')`：`navigator.clipboard.writeText` 在非真用户手势下会一直挂着（既不 resolve 也不 reject），`await` 它等于把按钮钉死在「封板中」。临时 textarea 追加在 `#dsh-butler-root` 里、复制完立刻摘掉，不往 `document.body` 加节点。

预设选择器读 `POST /api/dsh-butler/presets`（宿主没有 `agentPresets` 服务时整块不显示，不硬编码任何预设名）。宿主已有「停止生成」键，这里**不做第二个停止键**。

### 第三方接入

```js
window.__DSH_BUTLER__.registerWidget({ id, name, size: { w, h }, render(container), destroy? })
```

`window.__DSH_BUTLER__` 七键：`version` / `registerWidget` / `listWidgets` / `addWidget` / `removeWidget` / `unregisterWidget` / `snapshot`。`registerWidget` 对非对象、缺 id、`render` 非函数、重复 id 一律返回 `false`、不抛；`render(container)` 收到真实 DOM 容器，抛错只让那一格显示「小组件渲染失败」，不影响别的组件。第三方实例存档 `type: 'external'`、key 前缀 `ext-`。完整约定见 `docs/小组件接入.md`，设计取舍见 `docs/交接.md` §3。

### 拿不到数据时

| 情况 | 显示 |
|---|---|
| 请求失败 | `数据源未接入：<原因>` |
| 请求成功但没条目 | 空态 + 端点给的 `reason` 原文 |
| 指标不可得 | `不可得` + 原因进 `title`，**不填 0、不估算** |
| `/rate` 未就绪 | 画 24 根 `height:6px` / `opacity:.35` 静息空柱（下垫 1px 底线）+ `正在看有没有任务在跑…` |
| `/rate` 就绪但没有 run | 同上静息空柱，文案 `现在没有在跑的任务` |
| 屏幕排不下新组件 | 按 1 / 0.85 / 0.72 / 0.6 / 0.5 逐档缩小再找位；连最小都放不下就如实播报「放不下，先把别的组件挪开或关掉一个」，**绝不叠着加** |

最后一条是有代价的决定：叠着加的那张会盖住底下的卡，而被盖住的卡既拖不动也点不到 ×，用户看到的是一块点不动的板——比不加更糟。

### `/api/dsh-butler` 桥（十三条端点；十条 exact 路由 + advance + beacon + session）

实现在 `src/web/`：`http.js`（守卫）/ `routes.js`（路由与入参）/ `events.js`（SSE）/ `changed.js`（事件源中转）/ `index.js`（装到 `webServer` 的 effect）。

| 端点 | 方法 | 请求体 | 响应 |
|---|---|---|---|
| `/api/dsh-butler/board` | POST | `{ includeArchived?: boolean }` | `{ ok: true, data: { ok, workOrders, attentionBudget, degradedListing } }` |
| `/api/dsh-butler/dashboard` | POST | `{}`（多任何一个键都 400） | `{ ok: true, data: <collectDashboard 的返回> }` |
| `/api/dsh-butler/policy` | POST | `{ taskType?, size?, writeScope?, reviewCount?, failureCount?, costRemainingUsd? }` | `{ ok: true, data: { inputs, decision, rules, available } }`；`available.providers[]` 是运行时 `llm.listProviders()` 的内容，取不到时 `{ providers: [], unavailable: { code, message } }` |
| `/api/dsh-butler/audit` | POST | `{ limit?: number }`（缺省 20，钳到 1..200） | `{ ok: true, data: { entries, truncated, reason?, badLines? } }`；读不到也是 200，不是 500 |
| `/api/dsh-butler/rate` | POST | `{}` | `{ ok: true, data: { runs: [{ runId, workOrderId, columns: [{ label, tokensPerMinute, samples }] }], windowMs: 90000 } }`；采样器在装配期建一个共用，样本 <2 的 run 不输出 |
| `/api/dsh-butler/settings` | POST | `{}` 只读；`{ defaultModel?: { provider, model, reasoningEffort }, butlerSessionId?: string }` 写入（两键可单给也可同给） | `{ ok: true, data: { ok, settings, path, existed } }` 或 `{ ok: true, data: { ok, settings, path, saved: true } }`；只写 `settings.json`；没配落盘根时写回 500、读回 `{ ok: false, code: 'settings-unavailable' }`。`butlerSessionId` 非字符串当没给、trim 后写入、空串有意义（清除通知回流的落点）、超过 200 字符回 400 且不落盘 |
| `/api/dsh-butler/advance` | POST | `{ workOrderId: string, to: 'confirmed' \| 'cancelled' \| 'closed' \| 'running' }` | `{ ok: true, data: { ok, workOrderId, from, status, nextStep } }`；`to` 只认这四个（`ADVANCE_TARGETS` 映射到 `confirmWorkOrder` / `cancelWorkOrder` / `closeWorkOrder` / `resumeWorkOrder`）。缺 `workOrderId` 或 `to` 不合法 → 400 + `{ ok: false, code, message }`（400 消息里会列出四个允许值）；服务或方法缺失 → 500；状态不允许这条推进 → 500 带服务端的人话理由（含 `allowedFrom` 与 `nextStep.back`） |
| `/api/dsh-butler/presets` | POST | `{}` | `{ ok: true, data: { presets: [{ id, name?, description?, order?, broken? }] } }`；宿主没有 `agentPresets` 服务时回 `{ presets: [], unavailable: { code, message } }`（**不编默认预设**）；宿主 `list()` 抛错回 500 带原因 |
| `/api/dsh-butler/events` | GET | 无 | SSE：首帧 `: connected\n\n`，之后 `data: {"type":"changed","card","at","reason"}\n\n`；`card` ∈ `board` / `dashboard` / `audit` / `policy` / `rate` / `settings` |
| `/api/dsh-butler/speech` | POST | `{ text: string, voice?: string, instruction?: string }`（`text` 上限 3000 字，`instruction` 上限 200 字） | **成功回二进制**：`content-type: audio/mpeg` + `content-length` + `cache-control: no-store` + `referrer-policy: no-referrer`，body 是一段 MP3。失败回 JSON 信封 `{ ok: false, code, message }`：400 `speech-text-required` / `speech-text-too-long` / `speech-bad-request`，409 `speech-disabled` / `speech-not-configured`，502 `speech-provider-rejected` / `speech-provider-failed` / `speech-audio-invalid` |
| `/api/dsh-butler/speech-capabilities` | POST | `{}` | `{ ok: true, data: { ok, enabled, configured, provider, model, voice, voices: [{ value, label, summary }]（8 条）, models: ['mimo-v2.5-tts','mimo-v2.5-tts-voicedesign'], hasApiKey: boolean, maxTextLength: 3000 } }`；**永远不含 apiKey 明文** |

守卫三条，**顺序写死**：

1. 来源不合法 → `403`，body 逐字 `requests must come from the local host or a configured trusted host`。判据六道：`sec-fetch-site: cross-site` 直接拒；`origin.host` 与 `Host` 不等拒；loopback 的 `Host` 必须配 loopback 的 `remoteAddress`；再比 trust 列表；最后 `localAddress` 兜底。
2. 方法不对 → `405`，body 是 `method not allowed: <方法>`。因为 403 在前，`cross-site + GET` 拿到的是 **403 而不是 405**。
3. 体不对 → `400`：坏 JSON 与超过 64 KiB 共用 `malformed JSON body`；顶层不是对象用 `body must be a JSON object`。

`/events` 是唯一允许 GET 的例外。另有一条**旁路端点** `/beacon`（`POST`）：客户端 `apply` 跑到槽注册之后发一条自证信标，桥追加进 `<DSH_HOME>/butler/diag/beacon.jsonl`。它不读 store、不派生看板字段，也**没有**进 `createBridgeRoutes` 那张被断言钉着顺序与条数的表，而是和 `/advance` 一样在 `src/web/index.js` 里单独 push —— 它是诊断旁路，不是数据端点。取证用 `node scripts/verify/verify-client-boot.mjs`（见上文「启动」一节）。帧里**不带业务数据**，只说「哪张卡变了」，数据永远由客户端另发 POST 去取——单一数据源，不出现「帧里一份、拉取又一份」。

装配有一条硬规矩：`webServer` **不能写进顶层 `inject`**。cordis 4.0.4 / 4.0.5 的 `Inject.resolve` 没有 optional 语义，写进去会让没有 web 宿主的场景（命令行、测试夹具）**整个插件不装配**。正确写法是 `host.inject(['webServer'], (sctx) => { sctx.effect(...) })` 子 fiber；桥挂不上只 `logger.warn`，命令 / 工具 / 服务照旧。卸载时先摘路由再 `channel.dispose()`，后者对每条存活连接 `res.destroy()`（不是 `end()`）。

客户端侧**零轮询**：数据只在五处拉——首屏 `apply()`、SSE `changed` 帧、`visibilitychange` 回可见（只补工单卡）、卡片右键菜单里的「刷新」（只刷新本卡数据源；卡头下拉已随卡头一起删了）、在设置页把灯柱打开时补拉一次 `/rate`。**没有「每卡刷新」按钮**（随右下按钮行一起删了）；卡片只在**出错态**给一颗「重试」，那是重跑本卡的拉取，不是常驻刷新。SSE 断线只挂一条角标「事件通道断开，改用手动刷新」，不清已有数据、不自己重连（交由 `EventSource` 的浏览器默认行为）。

### 视觉 token（Japlos 截图深色）

照 `docs/交接.md` §19 与 §20 做。硬约束：抬升不用 `box-shadow` / `backdrop-filter`，分隔只用 1px 细线；圆角只用 `5 / 6 / 7 / 8 / 9 / 12`；字号只用 `11 / 12 / 13 / 15 / 20`（实际落点 `11/12/13/20`，`15` 只声明未用）；动效只有 `background .15s`，另有一条 `prefers-reduced-motion` 全关。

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

卸载即移除 `dsh-butler-root` group，并回调 `apply` 返回的卸载函数：按注册反序回收命令、工具、`pluginTeam` 服务与两条广播订阅。配了 `workOrderRoot` 的话，已落盘的任务书不会被自动删除。

## 验证

仅克隆仓库内可用（`tests/`、`examples/`、`scripts/` 都不在 `files` 白名单里）：

```bash
npm run check:all   # 语法检查：index.js + src / examples / tests / scripts 下每个 .js/.mjs（当前 90 个文件；不含根 client.js，它由 verify:layout 与 npm run check 覆盖）
npm run check       # 只查两个入口（index.js、src/index.js），装完快速自检用
npm run smoke       # 合并冒烟：hub / team / t41 / wechat / repair2 / bridge / client-widgets / guide / workspace-guide / speech / router / boot-inject / health-note / deliver 十四套 + 契约接缝自检 + 接线自检，条数以当次输出为准（当前 1128；BASELINE 同步抬到 1128，删测试会立刻红）
npm run acceptance  # 四层验收脚本（交付层 / 结构层 / 可复算层 / 行为层，共 18 项）
npm run verify:layout  # 只跑布局避让纯函数（27 条），改 client.js 布局后可单独快跑
npm run example     # 不装宿主的最小示例
```

2026-11-15 第 7 批（语音）收口实测（全绿）：`check:all` **81 个文件**、`smoke` **872/872**（基线 202，+670）、`acceptance` **18/18**、`verify:layout` **22/22**、`suite-speech` **112/112**、`suite-bridge` **167/167**、`suite-client-widgets` **133/133**、`suite-team` **181/181**、`suite-hub` **88/88**、`suite-guide` **31/31**、`suite-workspace-guide` **42/42**、`suite-t41` **26/26**、`suite-wechat` **19/19**、`suite-repair2` **20/20**、`verify-real-context` **13/13**。

2026-11-15 第 9 批 C（分层选路）收口实测（全绿）：`check:all` **85 个文件**、`smoke` **959/959**（基线 202，+757）、`acceptance` **18/18**、`verify:layout` **22/22**、`verify-real-context` **13/13**、`suite-router` **65/65**；其余套件条数见当次输出。

2026-11-16 客户端 inject 收敛 + 分段降级 + 启动信标收口实测（全绿）：`node --check client.js` 通过、`check:all` **88 个文件**（本轮新增 `tests/suite-boot-inject.mjs` 与 `scripts/verify/verify-client-boot.mjs`，另有同期并行的 `scripts/verify/verify-client-delivery.mjs`）、`smoke` **987/987**（基线 987，+0；`suite-boot-inject` 的 28 条已并入 `tests/smoke.mjs` 的 `SUITES`，套件数 11→12，`BASELINE` 同步 202→987）、`acceptance` **18/18**、`verify:layout` **22/22**、`verify-real-context` **13/13**、`suite-boot-inject` **28/28**。

2026-11-16 真机不渲染修复 + 宿主壳交还收口实测（全绿）：`node --check client.js` 通过、`check:all` **88 个文件**、`smoke` **1012/1012**（基线 992，+20；十二套件 + 两段自检）、`acceptance` **18/18**、`verify:layout` **22/22**、`verify-real-context` **13/13**、`suite-client-widgets` **158/158**、`suite-bridge` **189/189**、`suite-team` **181/181**、`suite-hub` **88/88**、`suite-guide` **31/31**、`suite-speech` **112/112**、`suite-workspace-guide` **42/42**、`suite-router` **65/65**、`suite-boot-inject` **28/28**、`suite-t41` **26/26**、`suite-wechat` **19/19**、`suite-repair2` **20/20**。

2026-11-17 文档与账本同步批收口实测（全绿，**本文所有读数以这一行为准**）：`node --check client.js` 通过、`check:all` **90 个文件**、`smoke` **1128/1128**（基线 1128，+0；十四套件 + 两段自检）、`acceptance` **18/18**、`verify:layout` **27/27**、`verify-real-context` **13/13**、`suite-bridge` **204/204**、`suite-client-widgets` **190/190**、`suite-team` **181/181**、`suite-speech` **112/112**、`suite-hub` **88/88**、`suite-router` **65/65**、`suite-workspace-guide` **51/51**、`suite-guide` **38/38**、`suite-deliver` **29/29**（新增）、`suite-boot-inject` **28/28**、`suite-t41` **26/26**、`suite-health-note` **24/24**、`suite-repair2` **20/20**、`suite-wechat` **19/19**。

套件条数会随改动变化，**每次增减都要同步**：本节、`tests/smoke.mjs` 的 `BASELINE`（「不许倒退」的下限，目前 **1128**；实测 **1128/1128**，差额 +0 —— 差额不为 0 属正常（新增还没并进基线），只有实测**低于**基线才红，所以删测试会立刻红）、以及 `scripts/verify/run-acceptance.mjs` 的 `SMOKE_BASELINE`（acceptance 里那道硬门槛，目前 **1128**）。

**两处基线已对齐到 1128**：`tests/smoke.mjs` 的 `BASELINE` 与 `scripts/verify/run-acceptance.mjs` 的 `SMOKE_BASELINE` 必须是同一个数（`run-acceptance.mjs:22` 的注释写的就是这一条），否则「合计 >= 基线」这道门槛会悄悄放水 —— 改一处必须同时改另一处。这个数是「不许倒退」的下限，不是某次跑的实测值，实测高于它属正常。

`npm run acceptance` 里的冒烟基线是硬门槛（`合计 >= SMOKE_BASELINE 且失败 0`，`SMOKE_BASELINE` 当前 **1128**），所以先把 `npm run smoke` 跑绿再跑它。

### 一条命令判断「插件这次到底跑没跑」

```bash
node scripts/verify/verify-client-boot.mjs; echo "exit=$?"
```

它读客户端自证信标 `<DSH_HOME>/butler/diag/beacon.jsonl`（默认 `~/.dsh`，可用 `DSH_HOME` 覆盖；脚本里没有写死任何用户名），只看**最近 15 分钟**的条目：

| exit | 含义 | 说明 |
| --- | --- | --- |
| `0` | 客户端已跑起来（apply 成功） | 窗口内有 `phase:"applied"`，并打印插槽注册数 |
| `1` | 跑过但没跑完 | 末条是 `apply-error`（打印 error / stack 前 500 字），或只有 `loaded` / `slot-error` |
| `2` | 只有历史信标 | 文件在、15 分钟窗口内一条没有 ⇒ 本次启动没上报 |
| `77` | 信标文件不存在 | 客户端从未上报（跳过，不算失败） |

**`applied` 有两种载荷，别把两者混为一谈。** `apply` 开头那条只证到「槽注册完」——cordis 真的进了 `apply`、`inject: ['slots']` 满足了、五个槽注册成功，也就是「插件被宿主装上了」。**2026-11-16 起，全部 `step()` 跑完之后会再发一条同样 `phase:"applied"` 的信标，`stage` 字段是 `skeleton`，带骨架实测快照**：`failed`（哪几段挂了）、`stageErrors`（每段抛的原文，各截 300 字）、`stages`（每段 ok/fail）、`rootInDom` / `rootChildren` / `rootIdCount` / `styleId`（根节点与样式表在不在文档里）、`cards` / `cardsInDoc`（建了几张卡、几张真在文档里）、`hiddenCount` / `hiddenJoined` / `stripHidden`（被隐藏的卡与灯柱）、`widgetCount`、`centerCol`、`bodyChildren`、`rootRect` / `card0Rect` / `card0Display` / `card0Visibility` / `card0Opacity`。所以「界面到底建出来没有」现在有信标可查：`stage:"skeleton"` 且 `failed:"none"`、`cardsInDoc > 0` 就是建出来了。**早先那条「骨架段成没成信标证不了」的结论已作废**——它正是「真机五张卡全不出来、信标却一路报 registered:5」那次误判留下的说法（根因见 CHANGELOG 的 A 段）。

**`~/.dsh/dsh-console-client-slots.log` 不能用来判断本插件是否运行。** 那份日志只记 settings 段（宿主自己的 `slots` 契约记录），本插件在它里面没有条目是常态。曾经就是拿它当判据，得出过「客户端从来没被看见」的错判——实际信标表里早就有 `applied` + `registered:5`。判断运行与否只看信标，不看这份 log。

## 目录

```
index.js                 # 兼容入口，re-export ./src/index.js
cordis.patch.yml         # 只 insert dsh-butler-root
LICENSE / CHANGELOG.md   # 许可与版本记录
DECISIONS.md             # 合并期的取舍记录（唯一真源写在这里）
docs/交接.md              # 唯一一份交接文档：架构、契约、视觉取值、逆向取证、事故复盘（35 节）
docs/小组件接入.md        # 第三方 registerWidget 的接口约定（会被写进给用户的首次使用说明）
docs/使用说明.md          # 给用户看的那份（与桌面生成的同源：buildGuideText 的渲染产物）
docs/japlos-reverse.md    # Japlos 逆向进程说明书：路线、已解出什么、下一步（1322 行，只读取证）
docs/japlos-routeC-datamodel.md # Japlos v2 运行时数据库结构报告（routeC 只读勘察：kernel/auth 库逐表逐列，全程 sqlite3 -readonly，583 行）
docs/japlos-routeC-plan.md      # 路线 C 动态调试抓包计划书（起于 2026-11-17，抓什么、怎么抓、证据怎么落，57 行）
docs/inject-rootcause.md  # 「客户端为什么卡在 inject」的根因报告（宿主源码取自 npm 全局 dsh 0.2.0-rc.2，427 行）
docs/client-delivery.md   # 客户端投递链取证（任务 t4(tC)，只读取证，380 行）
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
src/services/router.js           # 路由表唯一真源 + 分层选路五层（catalog / domain / branch / leaf / taskState / teamPlan）
src/services/skills-index.js     # 扫 skills 目录成索引（唯一的 IO；60 秒缓存；扫不到不抛）
src/services/hub-service.js      # 链执行器
src/services/team-service.js     # pluginTeam 服务
src/services/host-probe.js       # AgentTeams 探测
src/{members,orchestrator,stages}.js  # 编制 / 编排 / 阶段表
src/tools/index.js               # 四个工具一份工厂
src/effects/index.js             # 成对回收的订阅
src/web/index.js                 # 桥的装配（webServer 子 fiber + effect）
src/web/http.js                  # 守卫 / JSON 读写 / 信封（十条 exact 路由共用；advance 走同一套 guard + writeFailure）
src/web/routes.js                # 十三个端点：board / dashboard / policy / audit / rate / settings / presets / events / speech / speech-capabilities + advance + beacon + session
src/core/speech.js               # 语音合成的服务端能力（小米 MiMo）：归一 / 清洗 / 切块 / base64 解码 + 魔数校验 / 密钥脱敏
src/web/changed.js               # 三处事件源共用的静默中转（emitChanged / attachChangedChannel）
src/model/channels.js            # 运行时渠道枚举（llm.listProviders/listModels/resolveModel，60s TTL）
src/host/rate-tracker.js         # token/min 采样器（session/event → assistant/message usage.outputTokens，90s 窗口）
src/web/events.js                # SSE 通道（连接集合 / 帧 / destroy 回收）
client.js                        # 浏览器侧界面（裸 DOM + 三个 React 挂件；五种小组件 + 灯柱细条 + 侧栏 Butler 入口 + 宿主设置页一节（含语音朗读八行））
```

**验收脚本与测试套件**（都不在 `files` 白名单，仅克隆仓库内可用）

```
scripts/verify/run-acceptance.mjs  # 四层验收脚本：交付层 / 结构层 / 可复算层 / 行为层（共 18 项）
scripts/verify/verify-real-context.mjs  # 真 cordis Context 装配验证（假 ctx 照不出的「插件装不上」）
scripts/verify/verify-sse-live.mjs      # SSE 端到端：真 http.Server + 真 fetch，业务动作变数据帧（8 条）
scripts/verify/verify-layout-avoid.mjs  # 布局避让纯函数 placeCard（27 条，npm run verify:layout）
scripts/verify/verify-client-boot.mjs   # 启动取证：读 <DSH_HOME>/butler/diag/beacon.jsonl，一条命令判「这次到底跑起来没有」（exit 0 / 1 / 2 / 77）
tests/smoke.mjs                    # 冒烟入口：依次跑十四套套件 + 两段自检（契约接缝 37 + 接线 16），BASELINE=1128（不许倒退）
tests/suite-router.mjs            # 分层选路：catalog 不含正文 / 领域高低置信 / 再分支 / taskState 偏 new / teamPlan / 目录缺失不抛（65 条）
tests/suite-hub.mjs                # 路由与链执行 / 仪表盘聚合 / 工作区健康段（88 条）
tests/suite-team.mjs               # 工单与团队服务 / 停滞标记 / 通知预算 / 用户推进 / 思考强度透传（181 条）
tests/suite-t41.mjs                # schema / 状态机 / 发布脚本 / 唤醒 / 记忆（26 条）
tests/suite-wechat.mjs             # 企业微信 webhook companion 桥（19 条）
tests/suite-repair2.mjs            # 修复轮回归网：审计项 F-10 ~ F-13（20 条）
tests/suite-bridge.mjs             # 客户端桥：守卫 / 信封 / 十条 exact 端点 / settings 读写 / presets 转述 / 语音两条 / JSONL 尾部读（204 条）
tests/suite-client-widgets.mjs     # 客户端小组件：factory 契约 / 存档迁移 / 五种类型 / 款式持久化 / 右键菜单 / 抓取条 / 看板详情与推进（含「取消」两次确认与卡底「下一张」）/ 设置页 / 语音朗读八行 / 视觉纪律 / 宿主壳遮罩清单（190 条）
tests/suite-speech.mjs             # 语音：归一器 / 白名单 / 密钥脱敏 / 文本清洗 / 切块 / MP3·WAV 魔数 / 上游错误翻译 / 路由 409 与 502 分支（112 条）
tests/suite-guide.mjs              # 首次使用说明：四道判定 / 坏状态 / 写失败 / 正文口径 / doctor / 「你会看到」两拍（38 条）
tests/suite-workspace-guide.mjs    # Butler 工作区首启引导 / 读数≠动作（51 条；需宿主模块，缺则整条跳过）
tests/suite-boot-inject.mjs        # 客户端启动契约：factory 形状 / inject 恰为 ['slots'] / apply 体内信标 / 分段降级与兜底 / 无裸读服务 / 三条降级路径（28 条）
tests/suite-health-note.mjs        # 工作区健康那一句话：读不到就说读不到（不填 0）/ 真 0 出 0 / 清单读不全时明说覆盖范围；只随终态回流那次投递走（24 条）
tests/suite-deliver.mjs           # 终态投递的反注入信封：只加前缀不改正文 / 两条通道都带 / 失败分支不带 / 正文里的伪指令原样保留（29 条）
examples/minimal.mjs               # 不装宿主的最小示例
```

## 设计决定

1. **单包多个命令**（合并时两个，现为三个）：任务书从未规定包名与目录，「收/认/派/回」是一条连续对话体验；拆两个包会让使用者先装两个、再理解谁调谁。
2. **`inject` 收空**：单包之后 `pluginTeam` 是包内服务，「另一个插件没装」这个状态不存在；原 `E_CHAIN_NOT_INSTALLED` 只保留给「服务没注册上」这种装配 bug。
3. **落盘根 `$DSH_HOME/butler/work_orders`**：任务书第 62 行原文，原实现写的 `dev-hub` 是双包命名带出来的偏差。
4. **`files` 不含 `examples/` 与 `tests/`**：包保持干净；npm 用户走导出面自检，克隆用户才跑 smoke/example。
5. **写 `dsh.client`，双入口**（2026-11-11 改）：原先「本包没有 client 侧 UI」的结论已不成立。现在 `main` 指 `index.js`（宿主侧），`dsh.client` 指 `client.js`（浏览器侧），两边共用一个包、一套 `--dsh-*` token 表。改动理由与端点契约见 `docs/交接.md` §8～§10。
6. **配置不用 schemastery**：宿主 `Config` 导出形状未取证，先用不依赖第三方包的普通校验。

## 未取证

- **已真机装进 desktop profile**（2026-11-12）：`dependencies` 加 `link:`、`pnpm install` 后 `dsh.profile.bundles` 39 项含 `dsh-butler`。桌面端进程不继承 `process.env.DSH_HOME`，所以 `~/.dsh/profiles/desktop/cordis.patch.yml` 里给它配了 `config.workOrderRoot`——不带这个键时会以 `E_DSH_HOME_MISSING` 中止装配（`docs/交接.md` §17 缺口 G-2 的有意设计，不静默退化成纯内存）。
- `$DSH_HOME` 的实际值只在本机取证过（取值形如 `<用户主目录>/.dsh`，本文不写具体路径）；派生逻辑不依赖这个具体值。
- 锁是文件级互斥（`open(path,'wx')`），不是跨主机的分布式锁：同一台机器上多进程安全，多机共享一个目录不安全。
- **客户端界面在真宿主里逐项验过**（2026-11-13，临时 profile `rescue`，端口 18491，视口 1280×813）：三种小组件全部渲染、× 关掉后刷新仍关着（**× 已随卡头一起删除**，第 6 批之后关卡片走右键菜单「移除」或设置页开关）、时钟三款式切换并跨重载持久化、拖拽与缩放落盘、`/settings` 写盘真落 `settings.json`、第三方 `registerWidget` 最小示例跑通、封板键真鼠标点下去播报「已复制到剪贴板」。**只验过 1280×813 一种视口**；1080p、窄窗口、长工单列表滚动没测。

  这条验机记录是**第 1 批之前**的版本：当时写的「侧边栏与空白会话文案八条常驻隐藏」「左下齿轮面板四段全渲染（渠道 4 项 / 灯柱开关 / 五组件开关 / 重置与清空）」这两项**已经作废** —— 侧栏在第 2 批放出来了、左下齿轮面板在第 1 批整套删除、默认模型选择器随面板消失后又由 t16 在原生设置页「派活默认」补回。这两项按现行版本没有真机复验记录，见下面「本轮改动没验到的」。
- **灯柱语音态没验到底**：`navigator.mediaDevices` 与 `AudioContext` 都在、权限 API 报 `prompt`，但在这个 headless 的 ego 会话里 `getUserMedia` 既不 resolve 也不 reject（真浏览器带真麦克风时不会这样）。代码三条回落路径（缺 API / 缺 AudioContext / 拒权）都写了，**真机拾音跳动没眼见为实**。
- **灯柱任务态没验到有柱的样子**：本机没有正在运行的多 agent 任务，`/rate` 恒返回 `{ runs: [], windowMs: 90000 }`。第 5 批之后这个空态**不再整条消失**，改画静息态（24 根 `height:6px`、`opacity:.35` 空柱 + 1px 底线 + 「现在没有在跑的任务」），代码路径有单元断言，但静息↔任务态切换的真实观感没有实拍。柱高归一与 24 列上限同样只有单元断言覆盖。

#### 本轮五批改动没验到的（2026-11-14）

- **工单看板的详情展开与行尾推进按钮没在真机上点过**（第 3、4 批）：`boardExpanded` 开合、`aria-expanded`、三段分组、`POST /advance` 的四个目标、失败红字留在原地 —— 全部只有 `suite-client-widgets` 的断言与 `verify:layout` 的纯函数覆盖。真机上「点详情会不会把卡收起来」「推进后 SSE 重画会不会把展开态丢掉」都没眼见为实。
- **放回侧栏后的小组件定位没在真机确认**（第 2 批）：`layoutAll()` 拿的是 `_centerCol` 的矩形，侧栏一出现中栏就左移、`.dbutler-root` 跟着变窄。1280 宽下三张默认卡是否仍然全部避开输入区，只有 `verify-layout-avoid.mjs` 在纯函数层算过（用例⑨⑬），**没有真宿主截图**。
- **时钟改平面、灯柱改静息态只在 1280×813 推算过**（第 5 批）：`circle.dbw-rim` 的 `non-scaling-stroke` 边线在不同 DPR 下的粗细（第 6 批已从 `path` 改同心圆 `r=49.5`）、60 格刻度两档在 240×190 卡里的观感、`--dbw-pad` 的留白（第 6 批已从 6.5cqmin 收到 3cqmin），都没有实拍对比。
- **Butler 独立工作区没跑通完整链路**（第 4 批）：`buildButlerWorkspace()` 要真宿主给 `workspaces.create` 与 `ui.connectWorkspace`，本机只在假 ctx 上验过 `readButlerSettings` / `saveButlerSessionId` 的读写；建目录 → 建工作区 → 切过去 → 记住会话 id 这条链没有真机走完。⌘/Ctrl+Shift+B 也只验了监听注册，没验按下效果。
- **两颗回滚布局按钮没点过**（第 5 批）：`restoreFactoryLayout()` / `resetLayout()` 的行内二次确认（点一次变「确定？」，再点才执行）只有断言覆盖，真机上「第二次点之前会不会被别的事件清掉 armed 态」没测。
- **通知回路（第 6 项）没在真机看到第二跳**：`handleTerminalReport` 除 `origin_session` 之外还会投一次 `butlerSessionId`，本机只有单元断言（`butlerWoken` / `butlerWakeError` 两个返回键），真宿主里「主会话真被叫醒并弹出一句」没有实拍。
- **SSE 全链路已在真宿主上验过**（2026-11-12 01:38）：临时 profile 里用一次性探针调真业务函数 `recordAudit()`，浏览器 `EventSource` 经**真实 `dsh-host-webserver` 路由分发**实收 4 帧（间隔 ~5 秒、`card:'audit'`），**审计卡自动重绘**、无需手动刷新。落仓回归：`tests/suite-bridge.mjs` 137 条 + `npm run acceptance` 第 17 项（`verify-sse-live.mjs` 8 条，真 `http.Server` + 真 `fetch`）。三处事件源（`team-service` dispatch/pin/status、`core/audit` `recordAudit`、`host/wake` `handleTerminalReport`）都经 `src/web/changed.js` 的 `emitChanged()` 发帧。**仍未验**：A 处（工单状态变更）与 C 处（终态回流）只在合成探针下跑过，没在真实多 agent 会话里端到端跑过。
- **1280 宽下加不满五种组件**：三张默认卡 + 再加两张时整屏就找不到 ≥200×120 的空位（穷举实测），再往后会按 1 / 0.85 / 0.72 / 0.6 / 0.5 逐档缩小再找，连最小都放不下就如实播报「放不下」。宽屏（overlay 1448）推算多张组件零重叠，所以这是窗口太窄，不是算法错。
- **`/policy` 的 `available.providers` 只有本机的实测形状**：本机所有渠道的 `efforts` 都是空数组（模型不支持选思考档位），所以「有档位时怎么渲染」只走了代码路径、没见到真数据。三条硬规矩写在 `src/model/channels.js` 文件头：不写死档位名、`efforts` 空就不显示不传、失效回落要在 UI 说明原因。

#### 本轮第 6 批改动没验到的（2026-11-15）

- **右键菜单没真机点过**（第 6 批 A）：六组（款式 / 放到 / 大小 / 刷新 / 置顶 / 移除）的排布、越界翻向、↑↓ 循环与 Escape 还焦点，只有 `suite-client-widgets` 的断言把结构、顺序、关闭条件钉住；真宿主里「右键会不会先被宿主自己吃掉」「菜单贴着卡边缘时会不会被 overlay 裁掉」都没眼见过。
- **顶部抓取条与右下手柄的手感没验**（第 6 批 A）：12px 高的透明抓取条压在卡顶，是否会和卡内便签的点击/选中抢事件、14×14 缩放手柄 hover 才显形是否够容易找到，都只有静态断言。
- **三档大小的「按出厂算」没在真机反复点过**（第 6 批 A）：小 ×0.72 / 中 ×1 / 大 ×1.45 都以 `SIZE_OF_TYPE` 为基准并夹 `MIN_W`/`MIN_H`，所以理论上可以反复切换而不会越缩越小；实际连点十次的行为没测。
- **时钟圆盘与三款「铺满整卡」的观感没实拍**（第 6 批 B）：`<circle r=50>` 是否真抵满 100×100、`--dbw-pad:3cqmin` 与 `--dbw-date-h:9cqmin` 下日期带会不会挤、数字款 `min(41cqmin,27cqw)` 在 240×190 与 360×256 两种卡上是否都合身，只有断言与推算。
- **启动时收起侧栏没验**（第 6 批 C）：本机没有可在里面挂载的宿主实例，`@deepseek-ai/dsh-client-ui-layout` 全盘找不到，**`toggleSidebar` 是否真存在、`[class*="_frame"]` 这个选择器是否对得上宿主现状，都没有取证**；拿不到服务时按设计只 `console.warn` 一次并静默跳过，所以最坏情况是「什么都没发生」而不是报错。

#### 本轮第 7 批（语音）改动没验到的（2026-11-15）

- **云端合成没真调过上游**（第 7 批）：小米 MiMo 的 `/chat/completions` 只在测试里用注入的 `fetchImpl` 打过；真密钥 + 真网络下的返回体、`audio.data` 的字段名、一段 3000 字的合成耗时（宿主侧超时给的是 30 s）都**没有实拍**。所有 502 分支（`speech-provider-rejected` / `speech-provider-failed` / `speech-audio-invalid`）都只有断言覆盖。
- **真 MP3 字节流的播放没验过**：解码校验按 MP3 的两种魔数（`ID3` / `0xFFEx` 帧同步）与 WAV 的 `RIFF....WAVE` 放过，但拿真实上游音频喂进 `<audio>` 能不能立刻 play、`duration` 是否可读、`onended` 会不会在部分浏览器上不触发，都没有真机确认。
- **自动朗读的判据只在合成 DOM 上测过**：`MutationObserver` 盯的是 `document.body` 的 `data-chat-running` 属性；宿主真实会话里这个属性的出现/消失时机（尤其是工具调用中途会不会短暂消失）没有真机观察，所以「会不会念半截」这一点是未知。
- **系统语音兜底的音质与去重窗口没验**：`speechSynthesis` 走的 `lang: 'zh-CN'` 在本机可用，但不同系统的音色差异、以及「同一句 2 秒内不重念」在真实连续两轮相同内容时的手感没有实测。
- **密钥框的浏览器密码管理器行为没验**：输入框带 `autoComplete="off"` 且 `type=password`，存下即清空；某些浏览器会弹「是否保存密码」，弹窗会不会打断设置页的其它行没有眼见过。

## License

MIT，见 `LICENSE`。
