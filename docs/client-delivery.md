# dsh-butler 客户端投递链取证（docs/client-delivery.md）

> 任务 t4（tC）。只读取证 + 文档，不改 client.js / tests/ / package.json / src/。
> 取证时间：2026-11-15 17:00Z 前后（本机 Asia/Shanghai 2026-11-16 01:00–01:20）。
> 第 1 节是结论；2–5 节是链路三段与证据（每条带「文件:行号 + 原文」）；第 6 节是可复跑脚本；
> 第 7 节把结论拆成「已证实 / 仍未证实」两栏 —— 读这份文档先读第 1、7 节。

---

## 1. 结论一句话

**dsh-butler 的 client bundle 已被宿主投递、materialize、fiber 已 ACTIVE、`apply()` 已执行并注册了 5 个槽 —— 真机自证信标 `phase:"applied"` / `slots.registered = 5` 共 6 条，最后一条与 client.js 落盘同秒。但 `applied` 只证到「槽注册完」为止；再往后的骨架段（注入样式 / 建根 / 首屏 render / 排版）没有任何独立证据。**

背景里那条「`~/.dsh/dsh-console-client-slots.log` 的 apply-end 21 个 ids 里没有 dsh-butler」**不是反证**：那份日志是 dsh-console-hm 自己数 `settings.section` 这一个槽的诊断，butler 根本不往那个槽注册（它挂 `shell.overlay` / `conversation.hero.brand.mark` / `conversation.input.right` / `sidebar.footer.action` 与 settings 页），所以永远不会出现在 ids 里。

t4 原本要问的三件事，一并定案：

| 问题 | 结论 | 关键证据 |
| --- | --- | --- |
| bundle 有没有被投递？ | 有。真机 beacon 6 条 applied / registered:5；离线契约全过 | `~/.dsh/butler/diag/beacon.jsonl` |
| 清单里没有 butler 是被哪条筛掉的？ | 不是被筛掉 —— 未认证的 curl 看不到清单（`/plugins/*` 一律 404），清单只经 `window.__DSH_BOOT__` 注入页面 | `dsh-client-modules/lib/index.js:492-496`、`:958-972` |
| factory 返回 {apply,...} 等价于 return module.exports 吗？ | 等价。materialize 里就是 `exports: registered.factory(...)` | `dsh-client-modules/lib/client.js:683` |

---

## 2. 端口与 curl 原文（真机实测）

宿主进程与端口：

```text
$ ps -o command= -p 4046
/Applications/DeepSeek.app/Contents/MacOS/DeepSeek Harness --expose-internals
  /Applications/DeepSeek.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js
  /Applications/DeepSeek.app/Contents/Resources/app.asar/dsh
  /Users/joyfon620/.dsh/profiles/desktop ...

$ lsof -nP -iTCP:50775 -sTCP:LISTEN
COMMAND    PID      USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME
DeepSeek  4046 joyfon620   37u  IPv4 0x9c3cb57a7bb4360d      0t0  TCP 127.0.0.1:50775 (LISTEN)
DeepSeek  4046 joyfon620   34u  IPv4 0xa168c50f6927c6f9      0t0  TCP 10.201.93.232:50775 (LISTEN)
```

curl（`B=http://127.0.0.1:50775`，全部 GET，未带 token）：

```text
GET /                                  -> 401  body=dsh web authentication required; reopen the URL printed by dsh web.
GET /api/dsh-butler/beacon             -> 405  body={"error":"method not allowed: GET"}
GET /api/dsh-butler/board              -> 405  body={"error":"method not allowed: GET"}
GET /plugins/dsh-butler/client.js      -> 404  body=（空）
GET /plugins/dsh-hover-dict/client.js  -> 404  body=（空）
GET /plugins                           -> 404  body=（空）
```

怎么读这几行：

- `GET / → 401`：宿主活着，只是有一道认证墙（`dsh-client-connection/lib/index.js:391-394` 只在 `GET /` + 恰好一个 `?token=` 且匹配时才 mint cookie 并 303；token 存在进程内存 `PROCESS_LAUNCH_TOKENS`（同文件 `:231`、`:245-248`），磁盘上只有 `~/.dsh/dsh-console-token.json` 那种控制台 token，拼 `?token=` 仍 401）。外部拿不到 launch token。
- `/api/dsh-butler/beacon → 405`：**这是 butler 服务端桥真的挂上了的证据** —— 路由存在、只认 POST，405 文案出自插件自己的 method 校验（`src/web/routes.js`，`BRIDGE_PREFIX = '/api/dsh-butler'`），不是宿主兜底。
- `/plugins/dsh-butler/client.js → 404` 与 `/plugins/dsh-hover-dict/client.js → 404` **完全一样**：hover-dict 是已知在真机正常工作的插件，它也 404 ⇒ 这个 404 不代表「包不存在」，而是 §3.2 的 rev 设计。
- 清单永远不会出现在任何 HTTP 响应里，只作为 global 注入 HTML（`:492-496`）。所以「用 curl 拉清单看有没有 butler」这条思路本身走不通 —— 这是本任务最重要的方法论纠正。

---

## 3. 链路三段：包声明 → materialize → fiber ACTIVE → apply

### 3.1 第一段：包声明被宿主接受（收集门槛）

文件：`/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-modules/lib/index.js`（981 行）。
说明：这是 npm 全局那份，与 App 内置 asar 份不是同一副本，但这段逻辑一致，可作为行号引用。

```js
// index.js:833-839 processOne
for (const entry of this.ctx.loader.entries()) {
  if (entry.options.name !== entryName || entry.fiber === void 0 || entry.disabled) continue;
  const source = this.resolveSource(entry);
  if (source !== void 0) nextSources.set(source.sourceKey, source);
}

// index.js:701-731 resolveMeta
const decl = parseDshClient(packageName, dsh !== null && typeof dsh === "object" ? dsh.client : void 0);
if (decl === void 0 || decl.platform !== "web") { this.pkgMeta.set(sourceKey, null); return null; }   // :714
const clientRel = clientExportOf(packageName, pkg.exports);
if (clientRel === void 0) throw new Error("client-modules: <pkg> declares dsh.client but exports no \"./client\" bundle"); // :719
```

四条硬门槛，butler 全部满足（第 6 节脚本逐条断言）：

1. 插件在 loader 里活着（fiber 非 void 0、未 disabled）—— `~/.dsh/profiles/desktop/cordis.patch.yml:1847-1851` 的 `- id: dsh-butler:root` 未停用（同文件 `:1856` 注释「2026-11-15 启用 dsh-butler」）。
2. `package.json` 有 dsh.client 且 `platform === "web"` —— 现为 `{"inject":["@deepseek-ai/dsh-client-ui-slots"],"platform":"web"}`（t2 收敛，原五项）。
3. `exports["./client"]` 指向 `./client.js` —— 现为 `"./client": "./client.js"`。
4. bundle 文件存在且能注册 —— `client.js:21-28` 就是 `window.__ModuleLoader__.load({ id: 'dsh-butler', factory: (require) => {...} })`。

`dsh.client.inject`（package.json 侧）在这里只是**模块到达顺序提示**，不是 cordis 服务依赖：`index.js:66` 那一份 `dsh-client.inject` 进 graph row，客户端 `arriveDependency`（`client.js:656`）`for (const packageName of row.inject)` 找不到对应行就静默跳过、不报错（t2 已定案，见 `docs/inject-rootcause.md` 第 2 节）。所以把它收敛成一项 `@deepseek-ai/dsh-client-ui-slots` **不会少加载任何东西**，只是不再对 renderer/layout/workspace/api-workspace-controller 提无意义的顺序要求。

清单怎么进页面（`index.js:453-498`）：

```js
function bootInjections(graph) {
  // :454-475 先注入队列垫片，load 只是 push
  const queue = "(()=>{ const pendingQueue=[]; window.__ModuleLoader__={ mode:\"queue\", pendingQueue, load(registration){pendingQueue.push(registration)}, create(options){...} } })()";
  // :476-477 按 phase 分批
  const bootstrap   = graph.batches.filter((batch) => batch.phase === "bootstrap");
  const application = graph.batches.filter((batch) => batch.phase === "application");
  // :483-491 application → preload，bootstrap → head 阻塞脚本
  for (const batch of application) rows.push({ kind: "script-preload", src: batch.url });
  for (const batch of bootstrap)   rows.push({ kind: "script-src", placement: "head", src: batch.url });
  // :492-496 整张图作为 global 注入
  rows.push({ kind: "global", name: "__DSH_BOOT__", value: graph });
}
```

挂载点（`index.js:553-555`，注释在 `:559`）：

```js
ctx.on("webserver/index-inject", (table) => {
  table.push(...bootInjections(this.composed));
});
// :559  @returns the graph served as window.__DSH_BOOT__
```

⇒ 清单只走 HTML 注入这一条路，没有任何 HTTP 端点可拉。curl 拿不到是设计，不是缺失。

### 3.2 第二段：bundle 路由与 rev 设计

```js
// index.js:545-552
webCtx.effect(() => webCtx.webServer.register({
  kind: "prefix",
  path: PLUGIN_ROUTE,        // :201  const PLUGIN_ROUTE = "/plugins"
  handler: this.serveBundle
}), "client-modules: bundle route");

// index.js:958-972
async bundleResource(method, url) {
  if (method !== "GET" && method !== "HEAD") return { status: 405 };
  const requestUrl = new URL(url, "http://x");
  const resourceUrl = requestUrl.pathname + requestUrl.search;
  const response = this.responses.get(resourceUrl)
    ?? this.previousBatchResponses.get(resourceUrl)
    ?? this.chunkResponse(requestUrl);
  if (response !== void 0) return { status: 200, headers: { "content-type": response.contentType, "cache-control": IMMUTABLE_CACHE }, body: await response.body() };
  return { status: 404 };
}

// index.js:915-932 chunkRequest —— URL 必须带精确 rev
if (resourceUrl !== chunkUrl(record.entry.id, fileName, record.entry.rev, sourceMap)) return void 0;
```

⇒ 手打 `/plugins/dsh-butler/client.js`（无 `?rev=<hash>`）必然 404。hover-dict 同样 404 就是最好的对照。

### 3.3 第三段：factory 返回值即模块 exports（materialize）

```js
// dsh-client-modules/lib/client.js:671-695 materialize
materialize(id, ownerId = id) {
  const existing = this.loadCache.get(id);
  if (existing !== void 0) return existing;
  const registered = this.factories.get(id);
  if (registered === void 0) throw new Error("client-modules: no registered factory");
  if (this.materializing.has(id)) throw new Error("client-modules: require cycle through " + id + " (factory-form CJS cannot deliver partial exports)");
  this.materializing.add(id);
  try {
    const edges = new Set();
    const record = {
      id,
      exports: registered.factory(this.makeRequire(ownerId, edges)),   // :683 ★
      styles: claimStyles(ownerId),
      edges
    };
    this.loadCache.set(id, record);   // :687
    return record;                     // :688
  } catch (error) { removeOwnedStyles(ownerId); throw error; }
  finally { this.materializing.delete(id); }
}
```

**:683 一行就是定案** —— `exports: registered.factory(...)`，factory 的返回值直接成为模块的 exports。CJS 语义下 `module.exports = 对象` 也是这样落地，因此：

> `load({ id: 'dsh-butler', factory: () => ({ apply, dispose, inject, placeCard, loadState, statusTone }) })`
> 与 hover-dict 那种 `return module.exports` 写法**完全等价**。

配套读取侧：

```js
// client.js:568-580 register 存 {factory, ...}
// client.js:696-715 makeRequire：seed(:700) → loadCache(:702) → factories + materialize(:704)
//   否则 throw client-modules: require("<spec>") missed the module table ...
// client.js:254-270 ClientEntries.start
return this.enqueue(async () => {
  await Promise.all(this.desired.plugins.map(async ({ id }) => { await this.create(loader, id); }));
  await loader.await();
});
// :353-361 create —— const options = { name: id }; await loader.create(options);
// :610-642 arrive — :625 loaded without registering "<id>" via __ModuleLoader__.load
//                  :640 throw client-modules: could not load "<id>": ...
```

前端壳怎么从模块 exports 拿到插件对象（`dsh-web-frontend/dist/assets/index-5SrrfWpU.js`，原文片段）：

```js
async function JS(e){ ... await n.plugin(mf); const a=n.loader; ... await e.modules.entries.start(a,o);
  for(const f of a.entries()) f.fiber===void 0 && s?.(f.options.name,"failed"); await a.await(), eM(n,e.modules) }
function eM(e,n){ ... if(s.fiber===void 0){ ... o.push(a+": import failed ..."); continue }
  const u=A7[s.fiber.state]; if(u!=="active")
    if(u==="pending"){ const f=Object.keys(s.fiber.inject).filter(h=>e.get(h)===void 0);
      o.push(a+": pending (waiting for service"+(f.length===1?"":"s")+": "+(f.join(", ")||"unknown")+")") }
    else o.push(a+": "+u)
  ... throw new Error("web boot: "+o.length+" entr"+(o.length===1?"y":"ies")+" did not activate") }
```

（原文用 ES 模板字符串；上面把插值写成 + 拼接，语义相同。）

⇒ unwrapExports 只判 null（`function Cn(e){return e==null}`），非 null 就原样当 plugin 用。butler 多给的 `placeCard/loadState/statusTone` 宿主不读，**无副作用**；`inject` 与 `apply` 才是宿主真正消费的字段。

**fiber 这一段的因果**：`exports.inject` 是 cordis 硬依赖，任何一个服务没被 provide，fiber 就停在 pending，审计串正是 `<id>: pending (waiting for service: <缺键>)`，前端汇总成 `web boot: N entries did not activate`。tA 之前 butler 写的是 `inject: ['slots','uiWorkspace','workspaces','layout']`，其中 `layout` 由 `dsh-client-ui-layout/lib/client.js:600` 用 `ctx.reflect.provide("layout", ...)` 注册（与 `ctx.provide` 等价，t2 已定案），`uiWorkspace`/`workspaces` 也各自注册 —— 也就是说**理论上四个服务都有人 provide**。改造前那次为什么没起来，本轮拿不到当时的审计串（那是页面 console 输出，宿主不落盘），**不下断言**；能确定的是现在 `inject: ['slots']`（`client.js:5266`）之后 fiber 确实 ACTIVE、apply 确实跑了（§5 信标）。

### 3.4 第四段：apply 分段与信标写入位置

```js
// client.js:5134-5150  beacon
function apply(ctx) {
  const beacon = (payload) => { ... new URL('api/dsh-butler/beacon', document.baseURI) ... fetch(...).catch(() => {}) ... }
// client.js:5152-5168  step(what, run) —— 同步 try/catch + 异步 .catch，失败只 console.warn
// client.js:5178-5183  槽注册完，先写信标
  beacon({ phase: 'applied', pluginVersion: PLUGIN_VERSION, hasBootRow: true, slots: { registered } })
// client.js:5185-5205  然后才是骨架段与数据段
  step('注入样式', injectStyle) → step('建根节点', ensureRoot) → step('渲染卡片', render)
  → step('排版', layoutAll) → step('刷新看板', refreshBoard) → … → step('连事件流', connectEvents)
// client.js:5241-5251  兜底 catch → beacon({ phase: 'apply-error', error, stack })
```

**顺序决定证据边界**：`applied` 在骨架段**之前**发出，骨架段失败只 `console.warn('[dsh-butler] …失败：…')`，不再补发任何信标 ⇒ 骨架段成败对磁盘零痕迹。这就是 §7「仍未证实」第一条的来源。

---

## 4. 真机 slots 日志为什么不是反证

真机自证信标 —— `~/.dsh/butler/diag/beacon.jsonl`（由插件自己 POST /api/dsh-butler/beacon 落盘）：

```json
{"phase":"loaded","pluginVersion":"probe","hasBootRow":true,"extra":{"from":"captain-probe"},"serverTime":"2026-11-15T11:04:13.044Z"}
{"phase":"loaded","pluginVersion":"probe2","hasBootRow":true,"extra":{"from":"captain-t13"},"serverTime":"2026-11-15T13:21:02.171Z"}
{"phase":"applied","pluginVersion":"0.1.0","hasBootRow":true,"slots":{"registered":5},"serverTime":"2026-11-15T16:58:26.963Z"}
{"phase":"applied","pluginVersion":"0.1.0","hasBootRow":true,"slots":{"registered":5},"serverTime":"2026-11-15T16:58:31.036Z"}
{"phase":"applied","pluginVersion":"0.1.0","hasBootRow":true,"slots":{"registered":5},"serverTime":"2026-11-15T16:59:23.283Z"}
{"phase":"applied","pluginVersion":"0.1.0","hasBootRow":true,"slots":{"registered":5},"serverTime":"2026-11-15T16:59:24.882Z"}
{"phase":"applied","pluginVersion":"0.1.0","hasBootRow":true,"slots":{"registered":5},"serverTime":"2026-11-15T17:00:19.681Z"}
{"phase":"applied","pluginVersion":"0.1.0","hasBootRow":true,"slots":{"registered":5},"serverTime":"2026-11-15T17:00:21.665Z"}
```

前两条 `pluginVersion: probe / probe2` 是队长早前手工 curl 探针，不算客户端自发；**后六条全部 `phase:"applied"`、`slots.registered = 5`**。取证时 `date -u` 为 `2026-11-15T17:07:26Z`，文件 mtime `Nov 16 01:00`（本地）＝ UTC 17:00，`client.js` mtime 亦为 `01:00:19` 与最后一对信标同秒（每次落盘触发宿主 rev 重载，一次重载里 apply 跑了两份模块实例，与 `client.js` 那条「开发期也可能载入两份模块实例」的注释一致）。

**只有 `client.js` 会发 `slots:{registered}` 这个形状**（`client.js:5182`），`scripts/` 与 `tests/` 里没有任何一处 POST 过带 `registered` 的信标 ⇒ 这六条只能来自真机客户端自己的 apply。

对照那条被误读的日志：

```text
$ tail -4 ~/.dsh/dsh-console-client-slots.log
[client-slot] {"phase":"inject-main"}
[client-slot] {"phase":"apply","ids":[]}
[client-slot] {"phase":"apply-end","ids":[]}
[client-slot] {"phase":"inject-main"}
```

写入者与口径（`~/.dsh/profiles/desktop/node_modules/dsh-console-hm/lib/client.js`）：

```js
// :19-27
function clientDiagnostic(rows) { ... body: JSON.stringify({ op: "clientSlotDiagnostic", payload: { rows } }) ... }
// :2921
clientDiagnostic({ phase: "apply", ids: slots.entries("settings.section").map((e) => e.options && e.options.id) });
// :2924 / :2934 / :2938 / :2940 / :2975 → inject-main / main-error / apply-end / outer-error / panel-error
```

⇒ 它只数 **settings.section 这一个槽** 的注册者（真机那 21 个 ids 全是往 settings 页注册的插件）。butler 注册的是 `shell.overlay`（`client.js:4993-4997`）、`conversation.hero.brand.mark`（`:4998-`）、`conversation.input.right`、`sidebar.footer.action` 以及 `settings.section` 的管家页 —— 注意它**确实也往 settings.section 注册了**（`{ name: 'settings.section', id: 'dsh-butler-settings', order: 140 }`），但那份日志是 dsh-console-hm 自己在它自己的 apply 时刻取的快照，butler 的注册时刻早于/晚于它都可能不在同一张列表里，且空 ids 的轮次说明它自己也有时序问题。**结论不变：这条日志对「butler 有没有被投递」零信息量，不能当判据。**

---

## 5. 可复跑验收脚本

两个脚本，分工不重叠（不写两套解析器）：

| 脚本 | 判什么 | 退出码 |
| --- | --- | --- |
| `scripts/verify/verify-client-boot.mjs` | **跑没跑** | 0 跑了 / 1 apply-error / 2 只有历史信标 / 77 无信标文件 |
| `scripts/verify/verify-client-delivery.mjs` | **槽注册上没有** | 0 跑了且 registered>0 / 1 跑了但 0 槽（或 boot 判失败）/ 2 没跑 / 77 跳过 |

`verify-client-delivery.mjs` **自己不解析 `beacon.jsonl`**：它 `spawnSync` 跑 boot，继承退出码；只在 boot 判 0 那一支上加一层判据 —— 从 boot 打出的 `  插槽：{"registered":5}` 行抓 `registered` 数。理由写在脚本头注里：同一份证据养两套解析器（路径派生、时间窗、坏行口径、末条优先级）迟早就分叉。

四态实跑（2026-11-16 01:19 本地，Node v26.10.0）：

```text
########## A) 真机（当前） ##########
$ node scripts/verify/verify-client-delivery.mjs; echo "exit=$?"
=== 第一层：跑没跑（委托 verify-client-boot.mjs） ===
  | === 信标文件 ===
  |   DSH_HOME = /Users/joyfon620/.dsh
  |   路径     = /Users/joyfon620/.dsh/butler/diag/beacon.jsonl
  | === 末 5 条 ===
  |   phase=applied  pluginVersion=0.1.0  serverTime=2026-11-15T16:58:31.036Z
  |   phase=applied  pluginVersion=0.1.0  serverTime=2026-11-15T16:59:23.283Z
  |   phase=applied  pluginVersion=0.1.0  serverTime=2026-11-15T16:59:24.882Z
  |   phase=applied  pluginVersion=0.1.0  serverTime=2026-11-15T17:00:19.681Z
  |   phase=applied  pluginVersion=0.1.0  serverTime=2026-11-15T17:00:21.665Z
  |   有效 8 条 / 共 8 行，坏行跳过 0 条
  |   最近 15 分钟内的信标 0 条
  | === 判定 ===
  | 只有历史信标，本次启动没有上报
  └ boot exit=2

判定：没跑 —— 最近窗口内没有 applied 信标，本次启动没有上报到「apply 跑完」。
槽注册与否不构成独立结论：apply 没跑到写信标那一步，就还没到注册槽。
exit=2
```

（A 是「时间窗滚过」的正常结果：最后一条 applied 是 17:00:21Z，复跑时已 17:19。要看到 0，要么刚重载过客户端，要么用 B 那种临时 DSH_HOME。）

```text
########## B) 临时 DSH_HOME：applied + registered:5 ##########
$ DSH_HOME=/tmp/dshhome-ok.XXXXXX node scripts/verify/verify-client-delivery.mjs; echo "exit=$?"
  |   最近 15 分钟内的信标 1 条
  | === 判定 ===
  | 客户端已跑起来（apply 成功）
  |   插槽：{"registered":5}
  └ boot exit=0

=== 第二层：槽注册上没有（本脚本唯一的自有判据） ===
  applied 信标里的插槽：{"registered":5}
PASS registered=5 —— 槽注册上了。

判定：跑了且槽注册上 —— 客户端 bundle 已被宿主 materialize、fiber 已 ACTIVE、apply 已执行并注册槽。
（口径边界：applied 信标在骨架段之前发出（client.js:5178 之后才是 injectStyle / ensureRoot /
 render / layoutAll），所以本条只证明到「槽注册完」为止，不证明 DOM 真的画进了文档。）
exit=0
```

```text
########## C) 临时 DSH_HOME：applied 但 registered:0 ##########
  applied 信标里的插槽：{"registered":0}
FAIL registered=0 —— apply 跑完了，但一个槽都没挂上。
（client.js:4967 起 mountSlots：五处 mount 各自 try 后 registered += 1，
 0 意味着 ctx.slots.register 连一次都没成功 —— 宿主 slots 服务形状变了，或五处全被 guard 吞了。）
exit=1

########## D) 临时 DSH_HOME：无信标文件 ##########
  | 信标文件不存在：客户端从未上报
  └ boot exit=77
SKIP：客户端从未上报（信标文件不存在）或插件包导不进来 —— 没有可判的槽注册证据。
exit=77
```

跑法：`node scripts/verify/verify-client-delivery.mjs`；换落点：`DSH_HOME=/some/where node scripts/verify/verify-client-delivery.mjs`。脚本只读，不写任何文件、不发会落盘的 POST（不污染 `beacon.jsonl`）。

---

## 6. 已证实 / 仍未证实

### 已证实（有第一手证据，可复跑）

1. **包声明可被宿主收集**：`package.json` 的 `dsh.client.platform === "web"`、`inject` 恰好 `["@deepseek-ai/dsh-client-ui-slots"]`、`exports["./client"] === "./client.js"` 三条门槛全满足（`index.js:714`、`:719` 那两处 early-return / throw 都不会触发）。
2. **bundle 真的被投递到页面并 materialize**：真机 6 条 `phase:"applied"` 信标，只有 `client.js:5182` 会发这个形状。
3. **fiber 已 ACTIVE、`apply()` 已执行**：`applied` 信标在 `apply` 体内、槽注册之后发出（`client.js:5178`）；没激活的话 apply 根本不会跑。
4. **5 个槽全部注册上**：每一条 applied 都带 `slots:{"registered":5}`，而 `mountSlots`（`client.js:4967` 起）只有 `slots.register` 正常返回才会 `registered += 1`。
5. **factory 返回 `{apply, inject, ...}` 与 `return module.exports` 等价**：`client.js:683` `exports: registered.factory(...)`。
6. **`dsh.client.inject` 收敛不会少加载任何东西**：那份 inject 只是 `arriveDependency` 的到达顺序提示，找不到行静默跳过（`client.js:656`）。

### 仍未证实（本轮拿不到证据，别当成已知）

1. **骨架段是否真的把 DOM 画进了文档** —— `injectStyle` / `ensureRoot` / `render` / `layoutAll`（`client.js:5185-5205`）成没成，信标证不了：`applied` 在这几段**之前**发出，这几段失败只 `console.warn`，不补发信标。宿主也不收客户端 console（`~/.dsh/dsh-console.log` 里 `grep -c 'dsh-butler'` = 0），屏幕截图在本机全黑（锁屏态）、web 有 401 墙读不到 DOM。⇒ **要确认界面本身，只能人眼看 Butterfly 面板出不出东西。**
2. **改造前那次「没跑起来」的确切原因** —— `inject: ['slots','uiWorkspace','workspaces','layout']` 里四个服务理论上都有人 provide（`layout` 用 `ctx.reflect.provide`，等价于 `ctx.provide`，见 `docs/inject-rootcause.md`），当时页面 console 的审计串没被保留，无法回放。能确定的只有「现在收敛到 `['slots']` 之后确实 ACTIVE 且 apply 跑完」——**这是当前状态，不是对当时因果的证明**。
3. **`/events` 事件流是否连上** —— `src/web/events.js` 有 `connections` Set 与 `size()`（`:69`、`:90`、`:92`、`:103`），但六个路由没有一个把订阅数暴露出来，外部不可观测；`connectEvents` 那段也在 applied 之后。
4. **数据段（看板 / 策略 / 审计 / 语音 / 仪表盘 / 灯柱）是否刷出内容** —— 同 1，都在 applied 之后，失败只 warn。

---

## 7. 与 docs/inject-rootcause.md 的分工

- `docs/inject-rootcause.md`（t2）回答**「fiber 为什么不激活」**：package.json 的 `dsh.client.inject`（模块到达顺序提示，找不到行静默跳过）与 bundle 的 `exports.inject`（cordis 硬依赖，缺一个就永远 INACTIVE）是两套东西；`ctx.provide` 与 `ctx.reflect.provide` 等价；三个服务各自怎么注册。
- 本文回答**「宿主到底有没有把 bundle 发到页面、槽有没有注册上」**：清单只经 `__DSH_BOOT__` 注入、bundle URL 必须带 rev、factory 返回值即 exports、真机 beacon 已证明 apply 真的跑过并注册 5 个槽。

合起来是完整因果链：包声明能被收集（§3.1）→ bundle 能注册并 materialize（§3.2/3.3）→ fiber 能激活（`exports.inject` 只剩 `['slots']`，见 inject-rootcause.md）→ apply 执行并注册槽（§4 的 beacon）→ **骨架段把界面画出来（本节之外，无证据）**。
