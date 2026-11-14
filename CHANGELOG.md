# Changelog

版本号与 `package.json` 的 `version` 保持一致。

### 文档统合成一份（2026-11-14，未发版）

`docs/` 从 29 份压到 2 份：`docs/交接.md`（3835 行 / 34 节，唯一一份交接与取证记录）与 `docs/小组件接入.md`（第三方接口约定，会被写进给用户的首次使用说明）。删掉的 27 份是历轮交接（09/11/13/14）、交付报告、五份审计、四份计划书、两份证据、三份 Japlos 报告、契约、架构、能力对齐、管家能力清单、设计规范、视觉规范、superagent 对齐与调研。

统合不是拼接：历轮交接里已作废的结论一律写成 `~~旧~~ → 现状`；证据保留等级标注（`[官方]` / `[本机]` / `[实测]` / `[二手]` / `[推断]` / `[估]`），推断不写成实测；四款时钟、画廊、面板这些**已落地**的内容与「规范提案但没落地」的内容分开写，避免后来的人照着提案去「补」一个被断言挡回去的设计。

代码里 17 处指向旧文档的注释同步改指 `docs/交接.md` 的对应节（`client.js:5`、`index.js:2`、`src/core/state-machine.js:5,69`、`src/core/write-scope.js:5`、`src/core/guide.js:161`、`src/host/task-request.js:211`、`src/web/http.js:5`、`src/model/policy.js:4`、`src/commands/dev-hub.js:6`、`src/services/{hub-service,router,host-probe,dashboard}.js`、`src/session/launcher.js:2`、`src/members.js` 五处、`src/stages.js:32`）。`README.md` 的文档清单与四处引用同步。

删除前整包备份在 `/tmp/butler-docs-backup-20261114.tar.gz`（30 个条目 / 400 kB）。

基线不变：`check:all` 76 文件、`smoke` 650/650、`acceptance` 18/18、`verify:layout` 22/22、`verify-real-context` 13/13、`suite-client-widgets` 110/110、`suite-bridge` 152/152、`suite-guide` 31/31。

### 四款时钟重做 + 画廊与设置面板按原型落地 + 三处真机布局缺陷（2026-11-14，未发版）

**一、四款时钟全部重做**（按 `/tmp/clock-proto/` 里先跑通的 HTML 原型移植）。指针款改成真表盘：超椭圆盘面（45 点采样 `squirclePath`）、60 根刻度（整点 47.2→43.8 宽 1.4，分钟 47.9→46.4 宽 .62）、三针（时针 2.6 / 分针 1.55 / 秒针 .72 走强调色），秒针用 `getMilliseconds()` 连续扫动。数字款 `HH:MM` 用 `33.5cqmin / 650 / -.04em`，冒号压到 `.42`，小秒跟在基线右侧。电子款是真七段多边形（`segGeom` 现算，笔画 .152、端缩 .15、宽高比 1.72），每格另叠一套 `opacity:.075` 的熄灭段。便签款铺满 textarea、顶部留 15cqmin 让开款式切换钮。四款共用 `.dbw-face` 骨架、只用 `cqmin/cqw`，240×190 与 360×256 同一套数。

**二、画廊与设置面板按原型落地**。画廊：360 宽、搜索框（值存 `galleryQuery` 不写 DOM）、每行 36px 图标 + 款式胶囊 + 一句说明、已添加行灰态「✓ 已添加」（悬停淡出露「移除」）、页脚「随工作区保存」+「完成」、`::after` 20px 渐隐、`[hidden]{display:none!important}`（否则 `.footgrid{display:grid}` 会顶掉 `hidden` 属性）。设置面板：三段（默认模型三连 select / 灯柱开关 / 五个组件开关 + 重置·清空），保存条只在真改过时变亮（`dirty = !picksEqual(settingsPick, savedPick)`，不记 flag），确认用内联 `.dbutler-confirm` 而不是 `window.confirm`。token 层补齐 `--dsh-sp-1..4`（8/12/16/20）、`--dsh-fill-1..4`、`--dsh-line-strong`、`--dsh-rim`、焦点环 `2px + offset 2px`。

**三、三处真机才暴露的布局缺陷**
1. **解互压把输入区避让抵消掉**。`placeCard` 先把时钟推到输入区下方（531），`resolveCardCollisions` 为躲开审计卡又上移回 329 —— 正好落回输入区。修法：`resolveCardCollisions(rects, viewport, composer)` 收第三个参数，每个候选落点先用 `hitsComposer()` 与已固定的卡一起判 `blocked()`，压住就换下一个方向，四个方向都不行保持原位。
2. **输入区矩形的形状不一致**。`measureComposer` 给的是 `{top, bottom, left, right}`，`intersects` 要 `{left, top, w, h}` —— 不换算时 `b.w/b.h` 是 `undefined`，NaN 比较一律返回「相交」，所有候选落点都被判成压住，解互压整段失效。修法：先换成 `zone` 同口径再比。
3. **输入区量错了容器**。`_composerStack` 在 hero 态把上方「探索未至之境」那行也包进来（实测 y245–519，而输入框卡只有 y373–487），右上角看板明明挡不着输入框却被推走。修法：新增 `composerRect()`，从 `[contenteditable="true"][role="textbox"]` 本体往上找「高度不超过输入框 3 倍」的那层，拿不到才退回旧容器。

**四、设置面板高度用 vh 会顶出屏幕**。`max-height:min(94vh,780px)` 在 763 高窗口里算出 717px，加 `bottom:64px` 顶到 -18px，面板标题被切掉一半。改成 `max-height:calc(100% - 80px)`（overlay 就是可用区）。

**测试**：`suite-client-widgets` **110/110**（+33：时钟四款的结构断言、画廊与面板的行为断言、三处布局缺陷各一条防回退）。`smoke` **650/650**；`acceptance` 18/18；`verify-layout-avoid` 22/22；`check:all` 76 文件。

**真机复验（1200×763）**：三卡 `board[824,16]` / `audit[16,517]` / `clock[216,172]`、`overlaps: []`、`hitComposer: []`；四款时钟逐款截图确认（指针款日期移到盘下方、电子款七段齐全且有红秒、数字款大字 + 小秒、便签款占位「写点什么（只存本机，不上报）」）；设置面板完整露出「管家设置」标题与全部四段；画廊显示「3 个已添加 2 个可添加」、搜索框、五行组件（三行灰态「✓ 已添加」两行「添加」）。

### 桥请求超时 + 第八端点 /presets + 卡片互压解冲突（2026-11-14，未发版）

三个真机才暴露的缺陷，都是从用户截图上「工单看板一直读取中」「时钟压在审计卡上」追出来的。

**一、桥请求没有超时，一次卡住的请求会把加载锁永久占住**。`refreshBoard()` 里 `if (boardState.phase === 'loading') return` 是互斥锁：第一个请求没有回来（页面被整页重打包打断、或 fetch 被丢弃），`phase` 永远停在 `loading`，之后点「刷新」也进不去，界面就永远「读取中…」。修法：`callBridge()` 加 `BRIDGE_TIMEOUT_MS = 8000` + `AbortController`，`catch` 里区分 `AbortError`（报「请求超时（8000ms 没有回应）」）与其它错误。

**二、加载锁只看相位、没有寿命**。五个 state（`boardState`/`policyState`/`auditState`/`dashboardState`/`rateState`）各加 `at` 时间戳，`isLoading(state)` 里判 `Date.now() - (state.at || 0) < LOADING_LOCK_MS`（`BRIDGE_TIMEOUT_MS + 4000`），超龄的锁自动失效。**注意声明顺序**：`LOADING_LOCK_MS` 引用 `BRIDGE_TIMEOUT_MS`，两个常量必须 `BRIDGE_TIMEOUT_MS` 在前，否则运行时 TDZ 报错而 `node --check` 查不出来。

**三、`/api/dsh-butler/presets` 从来没存在过**。客户端 `loadPresets()` 一直在请求它，桥里只有七条路由，于是每次启动 404、`catch` 回落空数组，封板键的预设下拉永远是空的。修法：`BRIDGE_PATHS` 加 `presets`（现**八条**），`presetsRoute({ runtime })` 走 `resolveService(host, 'agentPresets')`；没有服务时回 `{presets: [], unavailable: {code, message}}`（**不编默认预设**），宿主 `list()` 抛错回 500 带原因，逐行只转述 `id`（必填，空就丢）/`name`/`description`/`order`/`broken`。

**四、两张卡会互相压**。`placeCard` 只避让输入框、不避让其他卡，真机上审计卡与时钟卡重叠 47px。修法：`placeCard` **一行未动**，改成「先 `specs.map(computeCard)` 算全部 → `resolveCardCollisions(rects, viewport)` 按 spec 顺序给后来者依次试下方/上方/右侧/左侧 → 再一次性 `applyCardRect`」。单张算的时候看不见别人，算完再解才能同时避避输入区与彼此。

**测试**：`tests/suite-bridge.mjs` 152/152（+5 条 `/presets`）；`tests/suite-client-widgets.mjs` 77/77（+3 条：超时、锁寿命、解冲突；「零定时轮询」的 `setTimeout` 计数从恰 2 处改成恰 3 处，第三处是 8 秒请求中止器）；`scripts/verify/verify-real-context.mjs` 13/13（路由 7→8）；`check:all` 76 文件；`smoke` **617/617**；`acceptance` 18/18；`verify-layout-avoid` 22/22。

**真机复验**：工单卡显示「当前没有必须打断你的事 / 工单目录里没有单」；`/api/dsh-butler/presets` 200；封板键出现「预设：跟随会话」；`overlaps: []`（时钟被挪到 `[216,329]` 避开审计）。

### 骨架轨道按宿主数出来 + 修掉自己写出的死循环（2026-11-14，未发版）

**症状（用户 0.2.2-rc.3）**：「主页进去什么都没了。就看见右下角的小组件标识。整个界面做成了半模糊玻璃效果……除了右下角的几个按键其他什么都不剩了。」用户只能自己去 `cordis.patch.yml` 加 `disabled: true` 把插件停掉。

**根因一：轨道数写死**。`CHROME_HIDE` 里原本写 `['[class*="_frame"]','gridTemplateColumns','minmax(0,1fr) minmax(0,0px)']` —— **两条轨道**。而 0.2.2-rc.3 的 `AppFrame.tsx:295` 是 `${sidebar}px minmax(CENTER_MIN,1fr) minmax(0,rightbarMax)` —— **三条**，且 `.sidebarCol`/`.centerCol`/`.rightbarCol` 各自 `grid-column:1/2/3`（`AppFrame.module.css:60/:69/:265`）。三轨容器被压成两轨后，第 3 个子元素掉进隐式的第二行（该行 `auto` 高），中栏被挤成 0 高 —— 只剩跨列铺开的覆盖层残影，就是用户看到的「半透明玻璃、什么都没有」。

**根因二：0.2.0 与 0.2.2 的骨架排布方式不同**。0.2.0 的 CSS 里 `.centerCol`/`.rightbarCol` **没有 `grid-column`**，靠自动流排布。所以即使轨道数对了，把 `_sidebarCol` 设成 `display:none` 也会让它退出流、后续子元素整体左移一格，主栏照样被挤进 0 宽的第一轨（真机实测 `centerCol [0,0,0,763]`、`rightbarCol [0,0,1200,763]`）。改成 `visibility:hidden` 后它仍占位，两种版本都不会错位。

**根因三（我自己造的）**：`applyFrameColumns` 原本写 `if (frame.style.gridTemplateColumns !== target) frame.style.gridTemplateColumns = target`。浏览器把 `minmax(0,1fr)` 规范化成 `minmax(0px, 1fr)`，**读回值永远不等于写入值** → 每次都判定不一致 → 再写 → 写 style 触发 `MutationObserver(attributes:['style','class'])` → 再进 `applyChrome` → 再写。真机 renderer 顶到 **71.2% CPU**、整页假死，`browser_eval` 全部 15 秒超时。

**改动**
- 删掉 `CHROME_HIDE` 里的 `_frame` 那条；新增 `frameTrackCount(frame)`（从 `getComputedStyle(frame).gridTemplateColumns` 数轨道，只读一次并记进 `framePatches`，`Math.max(2, parsed || 3)` 兜底）、`frameColumnsFor(frame)`（首轨 `0px`、次轨 `minmax(0,1fr)`、其余 `0px`）、`applyFrameColumns(frame)`。
- `_sidebarCol` 的隐藏方式 `display:none` → `visibility:hidden`。
- 新增 `normalizeColumns(text)`（去空白 + `0px`→`0`），`applyFrameColumns` 只在**归一化后不相等**时才写 —— 既不会被浏览器规范化骗成死循环，也能发现宿主重渲染把我们的值抹掉（那时要补写）。
- `restoreChrome()` 的属性名映射从二分改成通用 camelCase→kebab-case（现在有 `gridTemplateColumns`/`display`/`visibility` 三种）。

**测试**：`suite-client-widgets` 54 → **57**（新增 3 条：轨道数按宿主计算值数出来、轨道数只读一次、写 style 前先归一化再比；三条都做过「改回旧写法必红」的牙齿演示）；`verify-layout-avoid` **22/22**；`smoke` **591/591**；`acceptance` **18/18**；`check:all` **76 文件**。

**真机复验（0.2.0-rc.2 的 rescue 宿主，1280×763）**：`computed = 0px 1200px 0px`、`centerCol` 宽 **1200**（= 视口宽）、`rightbarCol` 宽 0、`sidebarCol` `visibility:hidden` 宽 1、三卡 + 齿轮 + 四按钮 + 鲸鱼齐全、拖拽可用、新建会话后「探索未至之境 / 预览版 / 默认工作区 / 标准模式」全部仍为 `none`、renderer CPU 稳定在 3% 左右。

### 拆掉「管家界面」总闸 + 布局版本 3 → 4（2026-11-13，未发版）

**症状**：桌面端重启后界面完全没有 butler 痕迹（无卡片、无齿轮、无鲸鱼），而临时 profile 里一切正常。

**排查过程（绕了很多路，记下来防重蹈）**：先怀疑服务端 compose 出的是旧 bundle → 用 `framedHash("plugin-artifact", [mtimeMs, ctimeMs, size])` 复算 rev、直接 `curl` 单包与 64-id 全量 combo，**都是最新代码**（157549 字节 / 24.4MB，`dbutler-gear` 各 4 次）；再怀疑 `dsh.client.immediately`（对照插件都有）→ 读 `dsh-client-modules/lib/client.js` 的 `ClientEntries.start()`，发现 `desired.plugins.map(({id}) => this.create(loader, id))` 是**全量 create**，`immediately` 不决定挂载；再怀疑 Electron Code Cache → 里面确实只有 07:16 的旧 bundle，但那是结果不是原因。

**真根因**：桌面端 `Local Storage/leveldb` 里 `dsh.butler.client.v1` 的存档是 `{"layoutRev":3,"enabled":false,…}`。`render()` 第一行的 `if (!state.enabled) return` 与 `applyChrome()` 里的 `if (state.enabled !== true) restoreChrome()` 把整层界面关掉了。**而这个开关就长在界面里 —— 关掉之后设置面板也没了，用户永远开不回来。** 死锁。

**改动**
- `loadState()` 恒返回 `enabled: true`：旧存档里的 `false` 一律忽略。
- `persist()` 不再写 `enabled`（存盘后旧键自然消失）。
- 删掉三处 `if (!state.enabled)` 早退：`applyChrome()`、`render()`、`tickClock()`。
- 设置页删掉「打开管家界面」那一行。界面现在常驻，只在 `dispose()` 时 `restoreChrome()` 把宿主壳还回去。
- `LAYOUT_REV` **3 → 4**：侧边栏与 hero 改成常驻隐藏后，可用区从「三栏中的中栏」变成「整窗」，第 3 版存下的 `ox/oy` 是按中栏（x 从 280 起、宽 920）算的。真机复现用户那份存档时，看板被推到 `[540,332]` 并压住输入区。升版让几何一次性回默认，款式与便签模式仍保留。
- `measureComposer()` 改为优先量 `_composerStack`（可见输入框，实测 984px），`_composerSeat` 作退路 —— 后者是通栏容器（1721px），拿它避让会把输入框两侧大片空白也算成「禁止压住」。**`placeCard` 纯函数一行未动**（22 条断言仍全绿）。

**测试**：`suite-client-widgets` 50 → **54**（新增 4 条：旧档 `enabled:false` 不再关界面、代码里没有按 `enabled` 早退的分支、第 3 版中栏坐标作废、跨版款式保留）；`verify-layout-avoid` **22/22**；`smoke` **588/588**；`acceptance` **18/18**；`check:all` **76 文件**。

### Japlos 解包对照的落地取舍（2026-11-13，未发版）

解包 Japlos v1.1.70 本体（`docs/Japlos-解包对照-2026-11-13.md`，404 行）后，8 条可抄项只采纳 3 条：

**采纳**
- **灰阶从单一基色派生**：新增 `--dsh-ink`，`--dsh-bg-card` / `--dsh-bg-sunken` / `--dsh-border` / `--dsh-bg-hover` 四层改用 `color-mix(in srgb, var(--dsh-ink) N%, #fff)` 叠出来，宿主 `--dsw-*` 仍优先。改主题只改一个值。
- **状态语义分层**：新增 `statusTone(status)`（`draft`/`reported` → `waiting`，`confirmed`/`dispatched`/`running` → `active`，其余 → `ended`），看板圆点加 `data-tone` 三档样式。**11 个状态不各配一色**。已从 `factory` 导出供 node 侧断言。
- **能力发现纪律**：`src/core/guide.js` 正文重申「拿不到就说拿不到，不编工具名」。

**未采纳（附理由）**
- 列宽公式：DSH 骨架是 `_frame` 固定 grid，不是 Japlos 那条 `width − 56 − 2m` 公式，抄了会与 `placeCard` 的避让语义打架。
- 字阶收敛 15/13/11/10 + 28：现有字号与几何断言都钉着 11/12/13/20，要动得连断言一起改并重新真机量四张卡，留作下一轮。
- 三档动画 0.25/0.75/1.0s：断言钉死「transition 只有 .15s 与 .2s」，且 1.0s 对浮层偏重。
- 场景路由表 `scenes.json`：Butler 按六链路由，不按关键词正则，加一层会与 `dev_hub_route` 重复。
- 34 参数音色 schema：本版没有语音输出，写 schema 是空转。

**两条硬结论（不要当已实现）**
- 我们在用的灰青 `#171717`/`#1f1f1f`/`#76e1f2` 在 Japlos 二进制里 **0 命中**；它的 `V2Theme.accent` 是橙色 `#f5a664`，三套 Theme 是死代码。我们那套**来自截图取色**，文档里必须这么写。
- `Assets.car` 27 个资产全是 app 图标（`SunnyEgg` 彩蛋 1024²、`V2Badge` 矢量徽标），**没有任何界面图标**；`AlarmClock.usdz` 解开只有 **1 款**台钟（60 个 `Tick_*` + 12 个 `Numeral_*` + 7 组 PBR 材质），没有款式集 —— 所以「时钟三款式」是本插件自己的设计，不是抄来的。

**断言**：`tests/suite-client-widgets.mjs` 47 → **50**（灰阶派生四条正则、三档语义 10 组输入、三档样式落点）；基线 `smoke` 581 → **584**。

**顺带修掉一个真机才看得见的缺陷**：底部那排底板（左下齿轮、右下快捷按钮、「＋ 小组件」，都是 `bottom:16`、高 28）会盖住贴底的卡片。`layoutCard()` 现在把可用高度减去 `CHROME_FOOTPRINT = 40` 再交给 `placeCard()` —— **没有动 `placeCard` 本身**（它有 22 条断言钉着），贴底的卡自然上移到那排按钮之上。真机实测 `overlapsChrome: []`、`overlapsComposer: []`，工单看板从 `[904,556]` 上移到 `[904,2]`、审计流从 `[16,607]` 上移到 `[16,567]`。

### 界面 v4：只留鲸鱼、左下角管家面板、三卡、灯柱细条（2026-11-13，未发版）

用户看过 v3 真机截图后的原话：侧边栏直接消失、主页只留鲸鱼、「探索未至之境」「预览版」「默认工作区」「标准模式」都不留、设置按钮挪左下角、能切 Butler 默认模型、闹钟形制切换不了、模型路由与快捷操作两个小组件取消、灯柱不要做成小组件、默认权限就是完全权限。

**新增**

- **左下角齿轮 + 管家设置面板**（`client.js` 的 `buildGear()` / `buildPanel()`）：渠道 → 模型 → 思考强度三级联动（数据源 `POST /policy` 的 `available.providers`）、存盘按钮与当前状态行、灯柱开关、五种小组件逐个开关、重置布局、清空便签。
- **`POST /api/dsh-butler/settings`**（`src/web/routes.js` 的 `settingsRoute()`）：桥里**唯一会写盘**的端点，只写 `settings.json`；body 不带 `defaultModel` 就只读。
- **`src/core/settings.js`**：`readSettings` / `writeSettings` / `toAgentOptions`；设置文件与 `work_orders/` 同级，用户配了自定义 `workOrderRoot` 时跟着走。坏 JSON 当空设置读、不抛。
- **`src/session/launcher.js` 5.5 段**：派活时读设置并翻成宿主 `AgentOptions`（`provider` / `model` / `reasoningEffort`）。**只在调用方没有显式传 `agentOptions` 时才用** —— 显式传参是调用方对这一次的意图，不该被用户偏好悄悄覆盖。
- **灯柱改常驻细条**（`.dbutler-strip`，34px，贴底）：语音态 32 根柱，任务态柱高按窗口峰值归一，**一个 run 都没有时整条不显示**（空着的灯柱只会让人以为它坏了）。开关在设置面板里。
- **快捷操作改按钮行**（`.dbutler-tools`，右下四颗）：刷新 / 麦克风·停止拾音 / 重置布局 / 清空便签。
- **侧边栏与空白会话文案常驻隐藏**（`CHROME_HIDE` 八条）：`_frame` 三栏改两栏、`_sidebarCol`、`_handle`、`_titleGroup`、`_previewBadge`、`_heroWorkspaceRow`、`_headerBlank`、`_modes`（权限切换器）。关掉管家界面时逐条按记下的原始 inline 值还原，不靠删 className。
- **鲸鱼放大到 146px + 3.6s 呼吸动效**：146 = Japlos 语音球 218px / 窗口 1911px × 本机 1280（11.4%）；只动 `scale` 与 `opacity`，不动位置，所以不会推开旁边的字；`prefers-reduced-motion` 下关掉。
- `tests/suite-bridge.mjs` 补 9 条 `/settings` 断言；`tests/suite-client-widgets.mjs` 新增款式持久化断言。

**变更**

- 小组件从八种缩到**五种**：`board` / `dashboard` / `audit` / `clock` / `notes`。`policy`（模型路由）不再是卡片，结论并进工单卡底部「谁判断 / 谁执行」与设置面板；`quick` 改按钮行；`lampbar` 改细条。理由一致：三者都不是数据卡，做成可拖方块只占地方、还要跟真的卡片抢位置。
- 默认实例从四张减到**三张**（工单看板 / 审计流 / 时钟）。`DEFAULT_KEYS = ['board','audit','clock']`。
- `state.fullscreen` 与相关持久化键整体作废，换成 `state.lampbar`（灯柱开关）。

**修复**

- **`persist()` 漏写 `widgets[].style`** —— 真机上表现为「时钟选了指针，刷新一页又变回数字」。补写 `style`，`loadState()` 用 `stylesOf(spec).includes(item.style)` 校验后恢复（跨 `LAYOUT_REV` 也保留款式）。
- **时钟款式下拉点不动** —— `attachDrag()` 给整个卡头（含 `<select>`）绑了 `mousedown` 且 `preventDefault()`，点下拉时先被拖拽吃掉、`change` 不触发。新增 `isInteractiveTarget()`（`select,button,input,textarea,a,[contenteditable]`）在 `preventDefault()` 之前放行。
- **侧边栏只藏了一半、hero 文字还在** —— 宿主首屏的侧边栏与 hero 是分批挂载的，一次 `applyChrome()` 漏掉的元素之后没人补。`scheduleLayout()` 的 rAF 里补一次 `applyChrome(false)`（不重排，避免 rAF 自激）。
- **`addBuiltin()` 不查重**：同一类型能加出第二张。改成先判「已经在界面上」就播报不再加。
- **清空便签只刷默认那张**：三处调用点从 `renderNotesBody(); renderClockBody(new Date())` 改成 `renderAllOfType('notes')` / `renderAllOfType('clock')`。

**实测（2026-11-13）**

- 三条总基线：`check:all` **76 个文件**、`smoke` **588/588**（基线 202，+386）、`acceptance` **18/18**；`verify:layout` **22/22**、`verify-real-context` **13/13**、`suite-bridge` **146/146**、`suite-client-widgets` **54/54**、`suite-guide` **31/31**。
- 真机（临时 profile `rescue`，端口 18491，1280×813）：侧边栏 `display:none`、`_titleGroup`/`_previewBadge`/`_heroWorkspaceRow`/`_headerBlank`/`_modes` 全 `none`、`_frame` 计算值 `1280px 0px`、三卡就位、鲸鱼 `146×108`、灯柱细条 `hidden`、四颗快捷按钮、齿轮面板四段全渲染；`/settings` 写入后 `settings.json` 真落盘。

### 首次使用说明文件（2026-11-13，未发版）

计划书 §九：装完插件的人不会自己去翻 README，第一次装配成功时在桌面放一份说明，是唯一真被看见的办法。

**新增**

- `src/core/guide.js`：`ensureGuide()` 写 `~/Desktop/DSH-Butler-使用方式.md`，状态记在同级 `$DSH_HOME/butler/state.json` 的 `firstRunDone`；`guideDoctor()` 供 `/butler doctor` 读状态与 `--rewrite-guide` 重写。全部副作用（`desktopDir` / `open` / `now`）可注入，测试跑临时目录、不往真桌面扔文件。
- 说明正文七节：界面在哪里 / 八种小组件表 / 容易忽略的动作（时钟换款、灯柱两态、封板键不替你派单）/ 命令表 / 自己接入小组件的 `registerWidget` 示例 / **「现在还不行的（如实写）」** / 卸载。末节照实写四条未验事项，不写任何「已与 Japlos 打通」类表述。
- `/butler doctor` 子命令（`src/commands/butler.js` 的 `parseInvocation` + `renderDoctor`）：报桌面文件在不在、首次标记、说明版本，`--rewrite-guide` 重写并打开 Finder。
- `src/index.js`：装配全部成功后（命令 / 工具 / 服务都注册完）才调 `ensureGuide`，日志 `首次使用说明已写到桌面：<路径>`；写失败只 warn 不抛。放得早会在后面注册失败时留下一份指向不可用插件的说明。
- `tests/suite-guide.mjs`（31 条，已进 `tests/smoke.mjs` 的 SUITES）。

**关键行为（容易改错的地方）**

- **用户删了文件不补**：`firstRunDone === true` 且文件不存在时返回 `skipped / user-deleted`，不重建。一个自动长回来的文件，删它的人会觉得这软件不听我的。要重写只能显式 `/butler doctor --rewrite-guide`（`force: true`）。
- **状态文件跟着 `workOrderRoot` 走**（`join(dirname(workOrderRoot), 'state.json')`），比硬找 `$DSH_HOME` 可靠 —— 桌面端进程本来就不一定继承该环境变量（`E_DSH_HOME_MISSING` 那件事的同一个根因）。
- 坏 JSON / 非对象一律当空状态读，不抛；写不出来返回 `failed / write-failed` + warn，不阻断装配。

**实测（2026-11-13 00:19）**

- 真主机装配后桌面文件真的出现了：4215 字节，`state.json` 记 `firstRunDone: true` / `guideVersion: 1` / `guideWrittenAt: 2026-11-12T16:19:12.859Z`；文件内容与 `buildGuideText()` 逐字节相同（`identical: true`）。
- 当时：`npm run smoke` → 563/563（+31 来自 suite-guide）、`check:all` → 75 个文件、`acceptance` 18/18。（数字随界面 v4 涨到 584 / 76 / 18。）

### 界面 v3：八种小组件 + 灯柱 + 封板键 + 管家设置页（2026-11-13，未发版）

`version` 仍 `0.1.0`——本节描述的是尚未发到 npm 的工作树状态。`client.js` 从 1404 行长到 **2962 行**。

**新增**

- **八种小组件**：`board`（工单看板）/ `dashboard`（仪表盘）/ `policy`（模型路由）/ `audit`（审计流）/ `clock`（时钟）/ `lampbar`（灯柱）/ `notes`（便签）/ `quick`（快捷操作）。每种都是 `shell.overlay` 里可拖、可缩、可关的独立方块；`WIDGET_TYPES` 是唯一注册表。
- **× 关闭与「＋」画廊**：任意组件右上角 × 关掉，状态写进 localStorage、刷新后仍关着；右下角「＋ 小组件」展开八项画廊，已开的标亮、点一下关掉，没开的点一下加上。
- **时钟三款式**：数字（大字 + 日期）、指针（真画 12 格刻度 + 三根针，秒针走强调色）、电子（3×5 点阵七段数字），外加原有便签款。款式切换在标题栏，即改即画、存档。
- **仪表盘 / 审计流 两款式**：紧凑 / 详细。
- **灯柱双语义**：任务态深色、柱高 ∝ `POST /rate` 的 `tokensPerMinute`（90 秒滚动窗口、每列一 run、上限 24 列、标签 `任务 <runId 前 6 位>`、柱高按峰值归一、全零给 3px 细线不假装有流量）；语音态浅色、12 根柱随实时音量跳动（`getUserMedia` + `AnalyserNode`，**只有点麦克风键才申请权限**，三条回落路径都静默、不弹窗）。
- **封板键**（`conversation.input.right`，id `dsh-butler-seal`）：读宿主输入框草稿 → 复制到剪贴板 → `aria-live` 播报下一步；带三行草稿预览（派给谁 / 怎么派 / 派的是什么）与预设选择器（读 `POST /presets`，端点没有时整块不显示）。
- **占满窗口**：藏掉 `_sidebarCol` 与 `_handle`、`_frame` 改单列；关时按记下的原始 inline 值逐字还原。
- **管家界面设置页**（`settings.section`，id `dsh-butler-settings` order 140 label「管家界面」）：总开关 / 占满窗口 / 重置布局 / 清空便签 + 八个组件开关。**删掉了左上角浮层开关**（连同 `.dbutler-toggles` / `.dbutler-toggle` 两条 CSS）。
- **第三方接入**：`window.__DSH_BUTLER__ = { version, registerWidget, listWidgets, addWidget, removeWidget, unregisterWidget, snapshot }`，配 `docs/小组件接入.md`。第三方实例存档 `type: 'external'`，渲染抛错只影响自己一格。
- **`POST /api/dsh-butler/rate`** 第六个端点（`src/host/rate-tracker.js` 采样器 + `src/model/channels.js` 渠道枚举）；`/policy` 新增 `available.providers[]`（原有 `inputs` / `decision` / `rules` 八行一字未动）。

**修复（都是真机跑出来的，不是纸面推演）**

- `loadState()` 无存档时直接 `return base`，而 `base` 不带 `extra` / `hidden` 两个新键 → 首屏 `visibleSpecs()` 抛 `Cannot read properties of undefined (reading 'indexOf')`。改成返回前补空数组。
- `renderDashboard()` 按对象读 `metrics`，端点给的是**数组**（`{id, label, available, unit?, value?, reason?}`）→ 整张卡空转。改成按数组读。
- `renderPolicy()` 完全没渲染 `available.providers` → 补「可用渠道与思考档位」一节；档位照抄端点 id，空则写「无档位（该模型不支持选）」。
- `layoutAll()` 只遍历 `state.widgets`，用户加的小组件在 `state.extra` → 新卡拿不到位置尺寸、停在文档流起始位。改成遍历 `visibleSpecs()`。
- `ensureRoot()` 不复用旧层：反复整页重载后 `#dsh-butler-root` 叠出两三份。改成挂载前先摘同 id 残留。
- `renderBody(spec)` 把 spec 丢了（`renderBoard()` 无参调用）→ 同类型第二张卡永远画到默认卡上。四个分支都改成传 spec。
- 新增小组件从不拉数据（首屏刷新只覆盖挂载时已在界面上的组件）→ `addBuiltin()` 开头同步 `refreshSource(source)`。
- `refreshXxx()` 的重绘只画默认那张卡 → 新增 `renderAllOfType(type)`，五处刷新与 `stopVoice()` 全改走它。
- `startVoice()` / `pumpVoice()` 在 `state.widgets` 里找灯柱，而灯柱通常是用户加的那张（`state.extra`）→ 一直报「先添加灯柱小组件」。改成遍历 `visibleSpecs()`。
- **`.dbutler-close` 类名撞车**：「刷新」键与「× 关闭」键共用同一个类，`querySelector('.dbutler-close')` 命中的永远是刷新键，× 点了不生效。刷新键改 `.dbutler-act`，样式合并。
- **`navigator.clipboard.writeText` 挂死**：非真用户手势时既不 resolve 也不 reject，`await` 它把封板按钮钉死在「封板中」、后续页面脚本全部 timeout。改成同步 `execCommand('copy')`（临时 textarea 追加在 `#dsh-butler-root` 里、复制完立刻摘掉），`sealDraft()` 改回同步函数。
- **`nextSlot()` 落点算法四次重写**：v1 四角各试 8 步 → 六对重叠；v2 加网格扫 → 还剩两对；v3 发现判空用了推送前坐标 → 改先落定再判空；v4 改用活 DOM 量占用面积（`cards` 登记表拿到的是上一轮元素引用，没布局时回 0×0 被过滤，于是「看着哪儿都空」），并按 1 / 0.85 / 0.72 / 0.6 / 0.5 逐档缩小再找，**连最小都放不下就 `return null`、如实播报「放不下」，绝不叠着加**。理由：叠着加会盖住底下的卡，被盖住的卡既拖不动也点不到 ×，用户看到的是一块点不动的板。
- **封板键预览挡住草稿**：预览原开在工具行上方（`bottom:calc(100% + 7px)`），鼠标在输入条一带路过就弹出来，正好压住用户正在写的那行字。改成开在工具行**下方**（`top:calc(100% + 7px)`），并把触发器从整行 `.dbw-seal:hover` 收窄到按钮 `.dbw-seal-btn:hover ~ .dbw-seal-preview`。真机复测：预览 `[541,513,324,74]` 与输入框 `[421,411,708,52]` 不相交（`overlapsEditor: false`）。

**本节交付时实测（2026-11-13 00:10，本机实跑，全部 exit=0；数字已随界面 v4 变化，见文首那节）**

- `npm run smoke` → **563/563**（hub 78 + team 157 + t41 26 + wechat 19 + repair2 20 + bridge 137 + client-widgets 42 + guide 31 + 契约接缝 37 + 接线 16；本节交付时为 532，加上首次使用说明套件后为 563）
- `npm run acceptance` → **18/18**，失败 0
- `npm run check:all` → **75 个文件**，0 失败（walk 名单不含根 `client.js`）
- `npm run verify:layout` → **22/22**
- `npm pack --dry-run` → **68 个文件、241.6 kB**（unpacked 733.7 kB）

**真机验证（2026-11-13，临时 profile `rescue`，端口 18491，视口 1280×813）**

八种小组件全部渲染；× 关掉后刷新仍关着；三款式时钟即改即画、刷新后仍是选的款式；拖拽改 `ox/oy`、缩放改 `w/h`、刷新后原样恢复；占满窗口开 → `gridTemplateColumns: "1280px 0px"` + 侧栏与把手 `display:none`，关 → 逐字还原成 `"280px 1000px 0px"`；设置页 12 行渲染正常；第三方 `registerWidget` + `addWidget` 最小示例跑通并显示「第三方小组件活了」；封板键真鼠标点下去播报「草稿已复制到剪贴板」。

**仍未验**

- 灯柱语音态：本 headless 会话里 `getUserMedia` 既不 resolve 也不 reject（真浏览器带真麦克风不会这样），拾音跳动没眼见为实；三条回落路径有代码、无实测。
- 灯柱任务态有柱的样子：本机没有正在跑的多 agent 任务，`/rate` 恒返回空 `runs`。
- `/policy` 的 `available.providers` 有档位的渲染路径：本机所有渠道 `efforts` 都是空数组。
- 只验过 1280×813 一种视口；该宽度下确实加不满八种组件（穷举实测无 ≥200×120 空位），宽屏推算零重叠。

### 双入口：宿主桥 + 客户端界面（2026-11-11，未发版）

本包从「纯 host 插件」变成**双入口**：宿主侧仍是 `index.js` → `src/`，浏览器侧新增 `client.js`。`version` 不动，仍是 `0.1.0`——这一节描述的是尚未发到 npm 的工作树状态。

**新增**

- `client.js`（交付时 1065 行，现 1257 行）：Japlos 风格四张卡，`window.__ModuleLoader__.load({ id: 'dsh-butler', factory })`，与 `dsh-widget-shell` 同形。卡一工单看板、卡二模型路由（Router 谁判断 / Walker 谁执行 两分区）、卡三审计流（空态）、卡四时钟 / 便签。
- `src/web/`：`http.js`（守卫：来源 403 → 方法 405 → 体 400）、`routes.js`（`/board` `/dashboard` `/policy` `/audit` `/events` 五条 exact 路由）、`events.js`（SSE：首帧 `: connected`、`res.destroy()` 卸载）、`index.js`（装进 `host.inject(['webServer'], …)` 子 fiber 的 effect）。
- `docs/契约-客户端桥-2026-11-11.md`（538 行）：端点形状、守卫顺序、SSE 帧、四卡字段映射、Japlos token 表与四条取舍。

**`package.json`**

- 加 `exports["./client"]` → `./client.js`、`files` 加 `client.js`、`dsh.client = { inject: [], platform: "web" }`。
- `main` 仍 `index.js`，`dsh.bundle.patch` 仍 `./cordis.patch.yml`，两处没动。

**设计要点**

- **零定时轮询**：`src/` 与 `client.js` 里都没有 `setInterval`。数据只在五处拉：首屏、SSE `changed` 帧、手动刷新按钮、`visibilitychange` 回可见、页内下拉变更。`/events` 帧不带业务数据，只说哪张卡变了。
- **颜色全走 `var(--dsh-*, 兜底)`**，并在 `.dbutler-root` 补了一层 `--dsh-*` → `--dsw-alias-*` 映射——宿主从不定义 `--dsh-*`，只写 `var()` 会恒取兜底、根本不跟主题。
- **视觉纪律**：零 `box-shadow` / `backdrop-filter` / `@keyframes` / `animation`；圆角实测只用 `{5,6,9}`、字号只用 `{11,12,13,20}`（均在契约允许的集合内，`7/8/12` 与 `15` 只声明未落点）；动效仅 `background .15s` + 一条 reduced-motion 全关。

**本轮实测（2026-11-11 23:27 快照，本机实跑，全部 exit=0）**

> 读这份数时注意：`t7`（安装缺陷修复）与本轮写文档**并行在改 `src/`**，所以同一份工作树在不同分钟里读数会变。下面是 23:27 这一刻的连贯取值。

- `npm run smoke` → **353/353**（`suite-hub` 78 + `suite-team` 157 + `suite-t41` 26 + `suite-wechat` 19 + `suite-repair2` 20 + 契约接缝自检 37 + 接线自检 16；本次条数 353 / 基线 202 / 差额 +151）
- `npm run acceptance` → **16/16**，失败 0（比原先的 15 多一项「真 cordis Context 装配」，该项内部 10 条断言；`acceptance` 自身的 `node --check` 覆盖 67 个文件，比 `check:all` 多一个根 `client.js`）
- `npm run check:all` → **66 个文件**，0 失败（比 2026-11-10 的 61 多 5 个：`src/web/` 四文件 + `scripts/verify/verify-real-context.mjs`；`check:all` 的 walk 名单不含根 `client.js`）
- `npm pack --dry-run` → **64 个文件、182.4 kB**（unpacked 565.5 kB；顶层新增 `client.js`。这个数含文档字节，改 README / CHANGELOG 会小幅抖动）

**尚未验证**

- 卡片真机渲染：`client.js` 只过语法检查与静态审查，没在宿主三栏容器里看过实际排布。
- SSE 到桌面端的实际连接：只在本机 `http.Server` 上验过握手 / 首帧 / 卸载，没走真实 `dsh-host-webserver` 路由分发。另有一处空转：本轮**没有给 `emit()` 接事件源**，`/events` 现在的实际行为是「首帧 + 之后静默」（契约 §3.1 列为合法状态）——这条已单列任务（t8）跟进。
- desktop profile 启用步骤：`dsh.client` 只写进了清单，没装进 `~/.dsh/profiles/desktop` 验过。
- `/api` 桥**没有仓库内回归测试**：T2 自测的断言是临时脚本，没落进 `tests/`（已单列任务 t9）。

> 上面「尚未验证」四条是 2026-11-11 那一刻的状态，其中两条已闭环：**事件源已接上**（t8：`team-service` dispatch/pin/status、`core/audit:recordAudit`、`host/wake:handleTerminalReport` 三处经 `src/web/changed.js` 的 `emitChanged()` 发帧，`/events` 不再「首帧 + 之后静默」）；**`/api` 桥已有仓库内回归测试**（t9 起的 `tests/suite-bridge.mjs`，现 121 条）。仍未闭环的只剩：卡片真机渲染、真实 `dsh-host-webserver` 路由分发、desktop profile 启用。当前值见 `docs/交接-2026-11-11.md` §6。

Japlos 是封闭的原生 app，本轮与它的关系只有**视觉参考**一层：token 抄自 app 截图（深色 `#171717`，不是指南页的暖白 `#FFFDF7`）。没有 API 对接、没有数据互通。

### 收尾实测与文档终稿（2026-11-10，t11 —— 当时快照）

> 这是 2026-11-10 的读数，**不是当前值**。当前值见上一节。

`t8` / `t9` 两份独立审计与 `t10` 修复轮收口后的终稿实测（本机实跑，全部 exit=0，逐套失败数为 0）：

- `npm run smoke` → **349/349**（`suite-hub` 78 + `suite-team` 157 + `suite-t41` 26 + `suite-wechat` 19 + `suite-repair2` 20 + 契约接缝自检 37 + 接线自检 12；本次条数 349 / 基线 202 / 差额 +147）
- `npm run acceptance` → **15/15**，失败 0
- `npm run check:all` → **61 个文件**，0 失败（t17 新增 `tests/suite-repair2.mjs`）
- `npm pack --dry-run` → **59 个文件、151.8 kB**（unpacked 471.3 kB；含 README / CHANGELOG 字节，文档再改会小幅抖动）

相对 t7 记录的 325/325 与 148.9 kB：`suite-hub` 74→78 来自 t10 新增的 4 条能失败的断言（对应审计项 F-10/F-11/F-12/F-13 的回归网），`suite-team` 保持 157；包体 148.9 → 151.8 kB 含 t10 源码增量与本轮文档字节两部分。四项输出原文、八个关键文件的 sha256 与 mtime、以及「再改 src/ 或 tests/ 即失效」的条件，都记在 `docs/交付报告.md` 第 7 节。文档侧本轮只同步数字与状态，未改任何代码。

## 0.1.0

首个可运行版本：把原 `plugins/dev-hub` 与 `plugins/dsh-plugin-team` 两包合并成单包 `dsh-butler`（t35）。

### 合并

- 一个包、两个命令：`/dev-hub`（路由）与 `/dsh-plugin-team`（团队编排），共用一份 `ROUTES`、一份错误码表、一份任务书存储与 `pluginTeam` 服务
- 文件从 47 个（dev-hub 21 + dsh-plugin-team 26）收敛为单包结构；**合并冒烟当时是 164/164**（hub 52 + team 112）；后续叠加 t41 的 26 条、t13 的契约接缝自检 37 条与接线自检 12 条，2026-11-09 起分段扩到六段（新增 `suite-wechat`）；2026-11-10 收尾实测为 **329/329**（分段与输出原文见本文件顶部「收尾实测与文档终稿（2026-11-10，t11）」）
- `inject` 收空：单包后 `pluginTeam` 是包内服务，「另一个插件没装」状态不存在；新增 `E_SUBACTION_NOT_IMPLEMENTED` 承接「子动作未实现」，`E_CHAIN_NOT_INSTALLED` 仅保留给服务未注册的装配 bug
- 落盘根按任务书第 62 行改为 `$DSH_HOME/butler/work_orders`（原为 `dev-hub`）
- `repository` 指向 `git+https://github.com/hulibuld/dsh-butler.git`

### 能力

- 六条链路由（`checkup` / `publish` / `repo` / `team` / `constraint` / `sourcing`）+ 越界表，帮助文本由 `ROUTES` 单点渲染
- 任务书四动作 `plan` / `dispatch` / `status` / `report`；状态机 `draft → confirmed → dispatched → running → reported → closed` 及五条分支
- 派活幂等：状态守卫 + 先建任务后统一推进 + `recordDispatch` 去重合并 + `inFlight` 防并发；部分失败返回带 `created` 可对账、可重试
- 成员契约五键、三档编制、写面前缀互斥、阶段产物表、host-api 唯一适配层
- 七码「怎么办」指引（`GUIDANCE`），失败输出不甩裸错误码
- 不可逆动作默认只出草稿，草稿写清 `willChange` / `willRun` / 四步确认

### 打包

- `dependencies` 为空；`engines.dsh` 单源；`files` 白名单含入口、`src`、`cordis.patch.yml`、`README.md`、`LICENSE`、`CHANGELOG.md`
- **npm 包不含 `examples/` 与 `tests/`**：`npm run example` / `npm run smoke` 仅在克隆仓库内可用；npm 用户请用 `node -e "import('dsh-butler').then(m=>console.log(Object.keys(m).sort().join(',')))"` 确认导出面（期望 `apply,describeFailure,inject,name`）

### 命令层与打包（t4 收口）

- 确认卡落到 `src/surface/confirm.js`：字段**恰好三样**（一个具体样例 + 三条不做的事 + 一句风险人话），第四样一律拒；「三条」条数写死，2 条或 4 条都不合格
- 风险人话由 `external_side_effect` + `reversibility` 翻出（六格取值表），不写抽象代价
- 撤销路径可校验：`checkCancelPath()` 对 `/` 开头的命令去 `COMMANDS` 里查是否真注册过，对 `pnpm` / `npm` 放行，其余拒；两条默认撤销路径实测 `ok`
- 回报格式落到 `src/surface/report.js`：一句话 + ≤3 条要点 + 一个下一步；要点超 3 条直接拒，不静默截断
- 话术与结构分离：文案在 `src/prompts/confirm.md` 与 `src/prompts/report.md`，改话术不动代码、不发版
- README 目录笔误 `esrc/services/team-service.js` 改为 `src/services/team-service.js`，目录补 `src/surface/` 与 `src/prompts/`

### 修复轮（t10：代码质量与交付文档）

**冒烟条数（当时快照，t10 修复轮）**：246/246（`suite-hub` 52 + `suite-team` 119 + `suite-t41` 26 + 契约接缝自检 37 + 接线自检 12）。2026-11-09 分段扩到六段，当前条数见文末「P2 收口」（定稿前待复跑）。合并当时的基线是 164/164（只有前两套），其余各套是之后加的；`tests/smoke.mjs` 的 `BASELINE` 与 `scripts/verify/run-acceptance.mjs` 的 `SMOKE_BASELINE` 保持 **202**，作为「不许倒退」的下限，而不是当前实测值。

**关于「两条失败断言」**：t7 复核时 `suite-hub` 与 `suite-team` 各有一条失败（`effects 注册了 1 个`、`监听两事件`），根因不是断言写错，而是 `src/index.js` 在装配期就订阅终态事件、且在 `const startWake` 声明前引用它（TDZ），`apply()` 直接崩溃。修法是把订阅改成首次派活时惰性挂载（见 `DECISIONS.md` 的 t8 第 2/4 条），**没有删断言、没有跳套件、没有降低条数**。两处断言的**文案**仍写「1 个 / 两事件」而实际比的是 2，属命名过期，留待下次统一（不影响判定）。

- **代码质量**
  - 落盘与锁拆出 `src/services/store-io.js`；`work-order-store.js` 不再 import `node:fs` 的写面，只管状态编排
  - 等锁上限 2000ms → **120ms**（重试 5ms），并支持 `lockWaitMs: 0` 完全不阻塞；拿不到锁返回结构化失败 + 持有者 pid/时间 + `retryable: true`
  - `describeRoot` / `list()` 不再空 catch 吞 readdir 错误：ENOENT 当「还没建过单」，其他错误返回 `degradedListing` 并 `logger.warn`
  - 日志前缀三处统一为 `[dsh-butler]`（`src/lib/log.js`、`src/lib/version.js`、`src/lib/host-api.js`）
- **宿主层唯一真源**
  - `src/host/index.js` 是唯一对外入口；`src/lib/host-bridge.js` 降为**内部适配层**（只为 `suite-t41` 保留 `validatePublishStep` 等旧名字与 `E_PUBLISH_ACTION_REJECTED`），动作白名单与重试次数改为从 `src/host/publish-script.js` re-export
- **交付文档**
  - README：「装完怎么确认能用」改 202/202 + 四段构成；`workOrderRoot` 说明改为「派生不出来 = 装配期 `E_DSH_HOME_MISSING`，不静默退化为纯内存」；「验证」段补 `check:all` 与 `acceptance`；「目录」按「落盘与状态机 / 宿主接入 / 命令与话术 / 验收脚本与测试套件」分组重写；「未取证」删掉过时的「落盘默认退化为纯内存」
  - 新增 `npm run check:all`（全量 46 个 .js/.mjs 逐个 `node --check`）与 `npm run acceptance`（三层验收脚本）
  - `src/commands/dsh-plugin-team.js` 的 `nextStep` 不再教用户启用已不存在的 `dsh-plugin-team`，改为「确认 dsh-butler 已启用」

### t21 收口（2026-11-08）

- **F-01（high）**：`dispatchWorkOrder` 在 draft 态不再由工具通道自报 `by='user'`。模型经 `plugin_team` 工具（`initiatedBy='model'`）dispatch 一张未确认的单会被拒并提示先走 `confirm`；命令通道（用户亲手输入的斜杠命令）与测试直调保持原行为。
- **F-02（medium）**：`confirm` 动作与 `confirmId` / `evidence` 入参暴露到工具面（`plugin_team` 的 action 枚举与 parameters）与命令面（`--action=confirm` / `--confirm-id=` / `--evidence=`），确认卡与 dispatch 的 `confirmId` 对账在生产路径可达。
- **F-03（medium）**：`registerEffects` 第二条订阅失败时反序回收已成功订阅的 disposer，不再泄漏宿主监听器。
- **F-04（low）**：`src/index.js` 同模块两条 import 合并；`effects/index.js` 卸载循环的空 catch 补 `logger.debug`。
- **F-05（low）**：`src/host/index.js` 继续转出 `validatePublishStep` / `wake` / `formatHostMissingLegacy` 三个兼容符号并标注为兼容层；强行搬实现会打红 `suite-t41` 的 26 条断言，取舍记入 `DECISIONS.md` 的 t21 收口表。
- **验证（当时快照，t21 收口）**：`npm run smoke` 246/246、`npm run acceptance` 15/15、`npm run check:all` 56 文件 0 失败，全部 exit=0。

### /butler 一屏入口（2026-11-08）

- 新增 `/butler` 命令（`src/commands/butler.js`）：不带参数＝管家面板（复用 `service.listWorkOrders`，状态翻人话、钉住与「需要你动手」优先排序）；带一句话＝走自动动作（无工单号即 plan，有工单号按状态分流）；`show` / `pin` / `unpin` / `cleanup` 是四个高频动作的短写。
- 命令表与注册数从 2 变 3，`suite-hub` 与 `suite-team` 的命令数断言同步为 3。
- **验证（当时快照，/butler 一屏入口那一轮）**：`npm run smoke` 246/246、`npm run check:all` 56 文件 0 失败，全部 exit=0。

### P2 收口（2026-11-09）

- **停滞标记**：`listWorkOrders` 派生 `stalled`（24 小时阈值；整 24 小时判 false；时间缺失或非法一律 false 不抛错），排序新增 `rankOf`（钉住 > 卡住 > blocked > done > 其余）；16 字段契约与磁盘形状零改动，无定时器。
- **通知聚合**：新增 `src/services/attention-budget.js`，`budgetAttention()` 返回 `{ interrupt, queued, digest }`；纯函数、零 I/O、零定时器。**展示层接线已接入**（t13）：`src/services/team-service.js` 的 `listWorkOrders` 返回体新增派生字段 `attentionBudget`，`src/commands/butler.js` 首屏按 interrupt（最多一条）→ digest（一句）→ 工单列表的顺序渲染。
- **仪表盘**：新增 `src/services/dashboard.js`（纯函数聚合 + 注入式只读采集，无定时器、无写路径）与 `/butler dashboard` 子命令；宿主未落盘的首字延迟与失败率返回 `available:false` 并写明原因。
- **企业微信桥**：新增 `scripts/wechat-bridge.mjs`（零依赖 companion 脚本，默认 dry-run 可验证，不监听端口）与 `tests/suite-wechat.mjs`。
- **验证（2026-11-10 收尾实测，逐套失败数 0）**：`npm run smoke` **329/329**（hub 78 + team 157 + t41 26 + wechat 19 + 契约接缝自检 37 + 接线自检 12）、`npm run acceptance` **15/15**、`npm run check:all` **60 文件 0 失败**；`npm pack --dry-run` 的读数见本文件顶部「收尾实测与文档终稿（2026-11-10，t11）」——该数值含 README 与 CHANGELOG 的字节，此后任何文档改动都会让它小幅抖动，复核时以那一次输出为准。
