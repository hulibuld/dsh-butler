# inject 根因报告（dsh-butler 客户端为什么卡在「inject」）

> 取证环境：本机（macOS）。宿主源码取自 npm 全局那份
> `/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/`（dsh 0.2.0-rc.2）。
>
> **一处与任务书不符、必须先说清**：任务书给的是
> `.../dsh/node_modules/cordis/lib/index.js`，该路径**不存在**；cordis 实际在
> `.../dsh/node_modules/@deepseek-ai/cordis/lib/index.js`（1829 行），本报告的行号全部指这份。
> 另外 `/Applications/DeepSeek.app/Contents/Resources/app.asar` 在本机不可直接解包读取
> （app 内置那份是同一段代码的另一份拷贝，但本次无法逐行引用），故只用 npm 全局这份取证。
>
> 涉及文件（下文简写）：
>
> - `CM/client.js` = `@deepseek-ai/dsh-client-modules/lib/client.js`（883 行）
> - `CM/index.js` = `@deepseek-ai/dsh-client-modules/lib/index.js`（981 行）
> - `cordis` = `@deepseek-ai/cordis/lib/index.js`（1829 行）
> - `FE/dist` = `@deepseek-ai/dsh-web-frontend/dist/assets/index-5SrrfWpU.js`

---

## 一、结论一句话

**plugin 的 `package.json → dsh.client.inject` 和 client bundle 里的 `exports.inject` 是两套毫不相干的
inject：前者只是「模块到达顺序」提示，写进不存在的包名会被静默跳过、不报错也不影响任何东西；
后者才是 cordis 的服务依赖，任何一个服务没注册（或提供它的 fiber 不在 ACTIVE 态），插件 fiber 就永远停在
INACTIVE，控制台只会吐一句 `... is waiting for activation` —— dsh-butler 卡住的真凶在后一套，
即 `client.js` 导出的 `inject: ['slots','uiWorkspace','workspaces','layout']`，不在 package.json 那五项里。
而 `ctx.reflect.provide` 与 `ctx.provide` 是同一段实现，所以「layout 用的是 reflect.provide」不构成嫌疑。**

---

## 二、三问逐条（行号 + 原文）

### 问 ①：`row.inject` 里的包名在 `graphRows` 里找不到对应行时，是跳过还是报错？

**答：静默跳过（skip），不报错、不进 failures、不影响加载。**

`CM/client.js:643-659` 原文：

```js
643: /** Register each injected package and unresolved dynamic request before its consumer. */
644: async arriveGraphRow(row, open = [], visited = /* @__PURE__ */ new Set()) {
645:   const cycleStart = open.indexOf(row.id);
646:   if (cycleStart !== -1) throw new Error(`client-modules: module arrival cycle ...`);
647:   if (visited.has(row.id)) return;
648:   visited.add(row.id);
649:   const next = [...open, row.id];
650:   for (const request of row.external) {
651:     const id = stripClientSuffix(request);
652:     if (this.seed.has(request) || this.loadCache.has(id)) continue;
653:     const dependency = this.graphRows.get(id);
654:     if (dependency !== void 0) await this.arriveDependency(row.id, dependency, next, visited);
655:   }
656:   for (const packageName of row.inject) {
657:     const dependency = this.graphRows.get(packageName);
658:     if (dependency !== void 0) await this.arriveDependency(row.id, dependency, [], visited);
659:   }
660:   await this.arrive(row);
661: }
```

关键就是 `657-658` 这两行：`graphRows.get()` 返回 `undefined` 时**没有 else 分支**，
不 `throw`、不 `failures.push`。与 `external` 分支（`653-654`）的守卫写法完全一致，
说明这是有意为之：inject 只是「到得早一点」的顺序提示，缺了不算错。

唯一会包出错误的是 `arriveDependency`，而它只在**依赖行存在、但自己加载失败**时才触发
（`CM/client.js:662-669`）：

```js
663: async arriveDependency(consumerId, dependency, open, visited) {
664:   try {
665:     await this.arriveGraphRow(dependency, open, visited);
666:   } catch (error) {
667:     throw new Error(`client-modules: "${consumerId}" not loaded because dependency "${dependency.id}" failed: ${describeError(error)}`, { cause: error });
668:   }
669: }
```

服务端构图同样是「只跟随存在的行」，而且**只看 external，根本不看 inject**
（`CM/index.js:415-437`）：

```js
415: function orderByModuleGraph(entries) {
...
421:   const visit = (entry) => {
...
426:     for (const name of entry.external ?? []) {
427:       const dependency = rowsById.get(name) ?? rowsById.get(stripClientSuffix(name));
428:       if (dependency === entry) throw new Error(`client-modules: "${entry.id}" requests module "${name}" that it answers itself ...`);
429:       if (dependency !== void 0) visit(dependency);
430:     }
...
437: }
```

补充证据（`dsh.client.inject` 是怎么进图的）：

- 解析声明：`CM/index.js:66` `const inject = optionalStringArray(pkgName, "dsh.client.inject", decl.inject);`
- 存进包元信息：`CM/index.js:724` `...decl.inject !== void 0 ? { inject: decl.inject } : {},`
- 生成图行：`CM/index.js:400` `...fields.inject !== void 0 ? { inject: fields.inject } : {},`
- 客户端解析 manifest：`CM/client.js:125` `const inject = optionalStringArray(subject, "inject", row.inject);`
  → `132`/`137` 归一化成 `inject: inject === void 0 ? [] : [...inject]`（**缺失即空数组，绝不抛**）
- 保留/裁剪也不报错：`CM/client.js:809-813` 只是把 `row?.inject` 一起纳入 `visit()` 做引用保留。

`graphRows` 里装的是什么：`CM/client.js:548-550`

```js
548: this.seed = new Map(Object.entries(options.staticModules));
549: this.loadBundle = options.loadBundle ?? defaultLoadBundle;
550: for (const row of options.manifest.modules) this.graphRows.set(row.id, row);
```

即 `graphRows` 只有「宿主 manifest 里的行」= 走 `/plugins` 路由装下来的插件包
（`CM/index.js:201` `const PLUGIN_ROUTE = "/plugins";`）；
`seed` 则是 shell 侧静态种表，只在 `external` 分支被查（`652`），`inject` 分支压根不查。

**顺带一个实证**：前端 shell 的静态种表里确实有 slots，但没有 renderer/layout/workspace/controller
—— `FE/dist` 里那张表的原文是：

```js
function rM(){return{react:Ef,"react/jsx-runtime":If,"react-dom":Rf,"react-dom/client":Df,
"@deepseek-ai/cordis":sf,"@deepseek-ai/dsh-client-store":lh,"@deepseek-ai/dsh-client-ui-slots":hh,
"@deepseek-ai/dsh-client-ui-primitives":sE,"@deepseek-ai/dsh-client-ui-dockkit":XS}}
```

---

### 问 ②：cordis 层 export 的 inject 服务名，必须 `ctx.provide()` 注册，还是 `ctx.reflect.provide()` 也算「已提供」？

**答：两者是同一段实现，完全等价。`ctx.provide` 只是 `ctx.reflect.provide` 的转发马甲。
所以 `dsh-client-ui-layout/lib/client.js:600` 用 `ctx.reflect.provide("layout", …)` 注册出的
layout 服务，和 theme 用 `ctx.provide("theme", …)`（`dsh-client-ui-theme/lib/client.js:1582`）
注册出来的强度一模一样 —— **layout 不是本次卡住的元凶**。**

(1) `provide` 是 `reflect` 的 mixin，不是独立方法 —— `cordis:736-742`：

```js
736: this.mixin("reflect", [
737:   "get",
738:   "set",
739:   "provide",
740:   "accessor",
741:   "mixin"
742: ]);
```

mixin 生成的 accessor 会把调用转回源对象 —— `cordis:879-902`：

```js
883: const getTarget = (ctx, error) => {
884:   return ctx[source];          // source === "reflect"
885: };
886: for (const [key, value] of entries) yield self.accessor(value, {
887:   get(receiver, error) {
888:     const service = getTarget(this, error);
889:     if (isNullable(service)) return service;
890:     const mixin = receiver ? withProps(receiver, service) : service;
891:     const value = Reflect.get(service, key, mixin);
892:     if (typeof value !== "function") return value;
893:     return value.bind(mixin ?? service);
894:   },
```

即 `ctx.provide(...)` → `ctx.reflect.provide(...)`，`this` 绑到 ReflectService。

(2) 注册只有一个实现 —— `cordis:800-824`：

```js
800: provide(name, value, check) {
801:   return this.ctx.fiber.effect(() => {
802:     if (!this.props[name]) this.props[name] ??= { type: "service" };
803:     else if (this.props[name].type !== "service") throw new Error(`property "${name}" is already declared as ${this.props[name].type}`);
804:     this.props[name] = { type: "service" };
805:     this.ctx.root[symbols.isolate][name] ??= Symbol(name);
806:     const key = this.ctx[symbols.isolate][name];
807:     const impl = { name, value, fiber: this.ctx.fiber, check };
813:     if (this.store[key]) throw new Error(`service "${name}" has been registered at <${this.store[key].fiber.name}>`);
814:     this.store[key] = impl;
815:     this.ctx.fiber.store[name] = impl;
816:     if (this.ctx.fiber.state === 2) this.notify([name]);
823:   }, `ctx.provide(${JSON.stringify(name)})`);
824: }
```

(3) 读取只认这一个 `store` —— `cordis:766-772`：

```js
766: _getImpl(name, strict = true) {
767:   const key = this.ctx[symbols.isolate][name];
768:   const impl = key && this.store[key];
769:   if (!impl) return;
770:   if (strict && impl.fiber.state !== 2) return;
771:   return impl;
772: }
```

(4) Service 基类走的也是同一条路 —— `cordis:1760-1784`：

```js
1763:  * Calls `ctx.reflect.provide(name, this, this[Service.check])`, so the
1764:  * service is unregistered automatically when the owning fiber unloads.
...
1782:   self.ctx.reflect.provide(name, self, this[symbols.check]);
```

(5) 缺服务时会怎样（这才是「卡住」的机制）—— `cordis:1317-1329`：

```js
1317: _refresh() {
1318:   let epoch = false;
1319:   epoch = "";
1320:   for (const name of Object.keys(this.inject)) {
1321:     const impl = this._store[name];
1322:     if (!impl) {
1323:       epoch = INACTIVE;
1324:       break;
1325:     }
1326:     epoch += ":" + impl.fiber.uid;
1327:   }
1328:   this._setEpoch(epoch);
1329: }
```

任一 inject 服务不在 `_store` 里 → `epoch = INACTIVE` → 见 `cordis:1330-1343`：

```js
1330: _setEpoch(epoch) {
...
1335:   this._updateState(() => {
1336:     if (epoch !== INACTIVE && oldEpoch === INACTIVE) {
1337:       this.inertia = this._reload();
1338:       return 1;
1339:     } else {
1340:       this.inertia = this._unload();
1341:       return 5;
1342:     }
1343:   });
```

说明两件事：**① 服务缺失 = fiber 不激活（`_unload`）；② 它会在服务补齐后自动 `_reload`**
—— 所以「永远卡住」等价于「某个服务从头到尾没被提供过」，而不是「顺序晚了」。
配套报错文案 `cordis:687-689`：

```js
687: if (prop in fiber.inject) {
688:   error.message = `cannot get required service "${prop}" in inactive context`;
689:   throw error;
690: }
```

(6) cordis **没有** optional inject 语法：`cordis:1596` 文档原文
`@param inject — required services, as an array or a name → config map.`；
`cordis:1485-1497` `Inject.resolve` 把数组/对象一律收成「名字 → config」的映射，
没有 `required: false` 这种开关。（要「可选」只能不进 inject，改用 `ctx.reflect.get(name, false)` 宽松取。）

(7) bundle 里的 `exports.inject` 正是这样变成 fiber 依赖的 —— `cordis:1635`：

```js
1635: const fiber = new Fiber(this.ctx, config, Inject.resolve(plugin.inject), runtime, getOuterStack);
```

---

### 问 ③：uiWorkspace / workspaces / layout 三个服务各自是怎么注册的？

| 服务 | 文件:行 | 原文 | 注册方式 |
| --- | --- | --- | --- |
| `layout` | `dsh-client-ui-layout/lib/client.js:600` | `const disposeService = ctx.reflect.provide("layout", layout);` | **reflect.provide**（显式） |
| `uiWorkspace` | `dsh-client-ui-workspace/lib/client.js:772` | `super(ctx, "uiWorkspace");` | **Service 基类 → reflect.provide**（`cordis:1782`） |
| `workspaces` | `dsh-api-workspace-controller/lib/client.js:389` | `super(ctx, "workspaces");` | **Service 基类 → reflect.provide**（`cordis:1782`） |
| （对照）`slots` | `dsh-client-ui-renderer/lib/client.js:1323` | `super(ctx, "slots");` | Service 基类 → reflect.provide |
| （对照）`theme` | `dsh-client-ui-theme/lib/client.js:1582` | `ctx.provide("theme", theme);` | ctx.provide（同一实现） |

逐条原文：

**layout** —— `dsh-client-ui-layout/lib/client.js:595-600`：

```js
595: const layout = new LayoutController(instance.actions, (id) => ctx.slots.entries("main").some((entry) => entry.options.key === id), {
596:   getSnapshot: () => instance.getSnapshot().panelInfo,
597:   subscribe: (listener) => instance.subscribe(listener)
598: });
599: const disposePanelInfo = ctx.slots.provideRoot({ hooks: { panelInfo: layout.panelInfo } });
600: const disposeService = ctx.reflect.provide("layout", layout);
```

**uiWorkspace** —— `dsh-client-ui-workspace/lib/client.js:753`（类声明）与 `:772`（构造）：

```js
753: var UiWorkspaceService = class extends _deepseek_ai_cordis.Service {
...
771: constructor(ctx, directoryPicker, workspaces, sessions, view, notify) {
772:   super(ctx, "uiWorkspace");
```

**workspaces** —— `dsh-api-workspace-controller/lib/client.js:381` 与 `:389`：

```js
381: var WorkspaceController = class extends _deepseek_ai_cordis.Service {
...
388: constructor(ctx, model) {
389:   super(ctx, "workspaces");
```

**（对照）slots** —— `dsh-client-ui-renderer/lib/client.js:1322-1323`：

```js
1322: constructor(ctx) {
1323:   super(ctx, "slots");
```

**（对照）theme** —— `dsh-client-ui-theme/lib/client.js:1579-1582`：

```js
1579: function apply(ctx) {
1580:   installThemeStyles(ctx);
1581:   const theme = new ThemeRuntime(ctx, ctx.configForms.get(THEME_SETTINGS_NAMESPACE));
1582:   ctx.provide("theme", theme);
```

**结论：三个服务全部按同一种机制注册（reflect.provide），没有谁是「只声明没注册」。
所以按注册方式找元凶，layout 洗清；真正的判据是「提供它的 fiber 当时是否 ACTIVE」
（`cordis:770` `if (strict && impl.fiber.state !== 2) return;`）。**

附带事实（同一台机器实测的宿主 `dsh.client` 声明，说明依赖链有多长）：

```json
ui-layout               inject: ["dsh-client-locale","dsh-client-ui-renderer","dsh-client-ui-session","dsh-client-ui-theme","dsh-client-shortcuts"]
ui-workspace            inject: ["dsh-api-remotes","dsh-api-session-controller","dsh-api-workspace-controller","dsh-client-connection","dsh-client-locale","dsh-client-shortcuts","dsh-client-ui-conversation","dsh-client-ui-layout","dsh-client-ui-renderer","dsh-client-ui-session","dsh-client-ui-sidebar"]
api-workspace-controller external: ["dsh-api-gateway/client"]  inject: ["dsh-api-gateway","dsh-client-connection"]
ui-theme                inject: ["dsh-client-connection","dsh-client-locale","dsh-client-ui-renderer","dsh-client-ui-settings","dsh-api-remotes"]  immediately: true
ui-renderer             { platform: web, immediately: true }
ui-slots                （没有 dsh.client 字段）
```

而 `~/.dsh/profiles/desktop/node_modules` 里**一个都没有**这五个包
（`ls … | grep -E "dsh-client-ui-(slots|renderer|workspace|layout)|dsh-api-workspace-controller"` → 空），
它们只在 app 内置那份里。也就是说：**dsh-butler 声明的 `uiWorkspace`/`workspaces`/`layout`
是否可达，完全取决于桌面 shell 有没有把那几个插件目录装起来并且装成 ACTIVE —— 这是本插件无法保证的外部条件。**

---

## 三、对 dsh-butler 的影响与已做的对策

### 3.1 已改（本任务 B1）

`plugins/dsh-butler/package.json` 的 `dsh.client.inject` 从五项收敛为一项：

```diff
- "inject": [
-   "@deepseek-ai/dsh-client-ui-renderer",
-   "@deepseek-ai/dsh-client-ui-slots",
-   "@deepseek-ai/dsh-client-ui-workspace",
-   "@deepseek-ai/dsh-client-ui-layout",
-   "@deepseek-ai/dsh-api-workspace-controller"
- ],
+ "inject": [
+   "@deepseek-ai/dsh-client-ui-slots"
+ ],
  "platform": "web"
```

依据两条：

1. **真机能跑的同类插件就只声明 slots** ——
   `~/.dsh/profiles/desktop/node_modules/dsh-hover-dict/package.json` 原文：
   `{"manifestVersion":1,"bundle":{"patch":"./cordis.patch.yml"},"client":{"platform":"web","inject":["@deepseek-ai/dsh-client-ui-slots"]},...}`
2. **问①已证明多写的名字是零成本、零作用的噪音**：不是 `/plugins` 行 → 静默跳过（`CM/client.js:656-658`）；
   而 `dsh-client-ui-renderer` / `ui-workspace` / `ui-layout` / `api-workspace-controller`
   在本机 profile 里都不是插件包（都只在 app 内置份里），`api-workspace-controller`
   更不是本插件必需。

> 注意措辞：这一改是**声明收敛 / 去噪音**，不是修 bug 的开关。它不改变「插件能不能激活」。

### 3.2 真凶：bundle 里的 cordis inject（本次未改，属 ui 的写面）

`plugins/dsh-butler/client.js:5173`：

```js
5173: return { apply, dispose, inject: ['slots', 'uiWorkspace', 'workspaces', 'layout'], placeCard, loadState, statusTone }
```

按 `cordis:1635` + `cordis:1317-1329`，这四个名字是**硬依赖**：任何一个没被提供，
整个插件 fiber 停在 INACTIVE；宿主只会给出 `CM/client.js:426` 那句
`client-modules: <id> is waiting for activation`，看起来就像「inject 卡住」。
而 `CM/client.js:418-427` 的审计逻辑刚好把这种未 ACTIVE 的 entry 记成 waiting：

```js
420: if (entry.fiber?.state === ACTIVE) continue;
...
423:   await entry.fiber.await();
424:   failures.push({
425:     id,
426:     message: `client-modules: ${id} is waiting for activation`
427:   });
```

**但插件代码自己已经按「可选」写好了**，只是声明还写着「必需」，这是不对称的地方：

- `client.js:3934-3951` `serviceOf(name)`：先 `hostCtx.reflect.get(name, false)` 宽松取，
  再退回直接读属性，取不到返回 `null` 由调用方降级 —— 注释原文（`3932-3933`）：
  「服务必须是「可选」地取：直接 ctx.uiWorkspace 在未注入时会抛（cordis 的 proxy trap）」。
- `client.js:4953-4954`：`slots` 才是真必需（`if (!ctx || !ctx.slots || typeof ctx.slots.register !== 'function') return`）。
- `client.js:5172` 自己写明：`'layout' 只为一件事：启动时收起一次侧栏（ensureSidebarCollapsedOnce）`，
  而 `client.js:3963` 注释：`拿不到 layout 服务、拿不到 sessionStorage、骨架 2 秒还没挂上：一律静默退出。`

**所以正确的下一步（留给 ui，属 client.js 写面）**：把 `exports.inject` 收敛成 `['slots']`，
`uiWorkspace` / `workspaces` / `layout` 一律走已有的 `serviceOf()` 宽松取 + 降级。
这样即使桌面 shell 没装 `ui-workspace`/`api-workspace-controller`、或者它们自己的
11 个 inject 没凑齐（`api-workspace-controller` 还依赖 `dsh-api-gateway`），
dsh-butler 也照常激活，只是少了「新建工作区」「启动收起侧栏」两个增强。

### 3.3 顺带澄清两个容易误判的点

1. **`layout` 用 `ctx.reflect.provide` 不是缺陷**（问②已证同一实现），别去改宿主。
2. **package.json 里多写的包名不会让任何东西崩**（问①已证静默跳过），
   所以「改 package.json 之后还是卡」是预期结果 —— 病根在 3.2，不在 3.1。

### 3.4 本次验收输出（原始）

```console
$ node -e "console.log(JSON.stringify(require('./package.json').dsh.client))"
{"inject":["@deepseek-ai/dsh-client-ui-slots"],"platform":"web"}

$ npm run check:all
node --check 全部通过：85 个文件
```
