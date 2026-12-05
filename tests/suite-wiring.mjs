/**
 * 接线与运行时行为的回归套件。
 *
 * 本文件专门守「看起来做了、实际没接上」这一族问题 —— 本仓库反复踩的那一类。
 * 每个小节对应一次真实事故，注释里写明当时是怎么坏的。
 *
 * 跑法：node tests/suite-wiring.mjs
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRateTracker, runStateFromStatusEvent } from '../src/host/rate-tracker.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG = join(HERE, '..')
const CLIENT = readFileSync(join(PKG, 'client.js'), 'utf8')

let pass = 0
let fail = 0
const check = (name, ok, note = '') => {
  if (ok) { pass += 1; console.log('PASS  ' + name + (note ? '  —— ' + note : '')) }
  else { fail += 1; console.log('FAIL  ' + name + (note ? '  —— ' + note : '')) }
}

// ── ① 灯柱运行态：状态栏「现在没有在跑的任务」永远不动的那次事故 ──────────
//
// 当时只订 session/event 捞 assistant/message 的 outputTokens，而团队成员的运行
// 发生在子代理里，不产生当前会话的消息 → 四个成员在跑，灯柱照旧一片空。

check('agent/status 能解析出 running',
  runStateFromStatusEvent({ agent: { id: 'a1' }, status: 'running' })?.running === true)
check('agent/status 能解析出 idle',
  runStateFromStatusEvent({ agent: { id: 'a1' }, status: 'idle' })?.running === false)
check('未知状态不猜（不是 running 也不是 idle 就返回 null）',
  runStateFromStatusEvent({ agent: { id: 'a1' }, status: 'compacting' }) === null)
check('载荷缺 agent 也能拿到 runId（退回顶层）',
  runStateFromStatusEvent({ id: 'top-level', status: 'running' })?.runId === 'top-level')

const t1 = createRateTracker({})
t1.recordState({ runId: 'agent-x', running: true })
const snap1 = t1.snapshot()
check('只有运行态、零 token 样本，也必须出柱', snap1.runs.length === 1, '实测 ' + snap1.runs.length + ' 根')
check('无样本时柱高是 0 而不是 undefined',
  snap1.runs[0]?.columns[0]?.tokensPerMinute === 0)

const t2 = createRateTracker({})
for (const id of ['m1', 'm2', 'm3', 'm4']) t2.recordState({ runId: id, running: true })
check('四个成员同时在跑 → 四根柱', t2.snapshot().runs.length === 4, '实测 ' + t2.snapshot().runs.length)

const t3 = createRateTracker({})
t3.recordState({ runId: 'gone', running: false })
check('idle 后不出柱', t3.snapshot().runs.length === 0)

const t4 = createRateTracker({})
t4.recordState({ runId: 'both', running: true })
t4.record({ runId: 'both', tokens: 60, at: Date.now() })
t4.record({ runId: 'both', tokens: 60, at: Date.now() })
const snap4 = t4.snapshot()
check('运行态与 token 样本同时存在时同一个 run 不重复出柱', snap4.runs.length === 1, '实测 ' + snap4.runs.length)
check('样本仍然贡献柱高', (snap4.runs[0]?.columns[0]?.tokensPerMinute ?? 0) > 0)

const t5 = createRateTracker({})
t5.record({ runId: 'n1', tokens: 30, at: Date.now() })
t5.record({ runId: 'n1', tokens: 30, at: Date.now() })
check('事件漏收时 token 样本仍能单独兜底出柱', t5.snapshot().runs.length === 1)

// ── ② 死路径：renderAllOfType 指向不存在的组件 ────────────────────────
//
// 当时 renderAllOfType('policy') 有两处调用，但 policy 不在 WIDGET_TYPES 里，
// typeOfSpec 永远不返回它 → 每次都空转，drawn 恒 0。grep 得到调用点，看不出是空的。

const widgetBlock = /const WIDGET_TYPES = \{([\s\S]*?)\n\s{4}\}/.exec(CLIENT)
const widgetKeys = widgetBlock ? [...widgetBlock[1].matchAll(/^\s{6}(\w+):\s*\{/gm)].map((m) => m[1]) : []
const callArgs = new Set()
for (const raw of CLIENT.split('\n')) {
  const trimmed = raw.trim()
  if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue
  for (const m of raw.matchAll(/renderAllOfType\('(\w+)'\)/g)) callArgs.add(m[1])
}
const orphan = [...callArgs].filter((arg) => !widgetKeys.includes(arg))
check('renderAllOfType 的实参都在 WIDGET_TYPES 里', orphan.length === 0,
  orphan.length === 0 ? '实参 ' + [...callArgs].join('/') + ' 全部命中' : '空转：' + orphan.join('/'))
// 这条原来写「恰五种」。它真正要守的不是数量，而是**内部态不许被注册成可拖的卡**。
// 只把 5 改成 7 会把它退化成一次计数：将来有人把 policy 或 lampbar 塞进表里，
// 数字只要还是 7 就照样绿 —— 守的东西就丢了。
// 所以拆成两条：一条管基线（表变了要有人确认），一条管意图（那三个名字永远不许在）。
check('注册表共七种小组件（基线：表变了必须有人来改这个数）',
  widgetKeys.length === 7,
  '实测 ' + widgetKeys.length + ' 种：' + widgetKeys.join('/'))
check('注册表里没有 policy/quick/lampbar（内部态不许当卡片注册）',
  ['policy', 'quick', 'lampbar'].every((key) => !widgetKeys.includes(key)),
  '实测 ' + widgetKeys.join('/'))

// ── ③ 拖拽性能：mousemove 路径上不许有强制同步布局 ────────────────────
//
// 当时 move 里调 layoutCard → measureComposer → composerRect，
// 每个 mousemove 触发 4~6 次 getBoundingClientRect，且写完样式又读布局。
// 用户原话「拖拽明显卡顿」。

const dragFn = /function attachDrag\([\s\S]*?\n    \}/.exec(CLIENT)
const moveFn = dragFn ? /const move = [\s\S]*?\n        \}/.exec(dragFn[0]) : null
check('拖动 move 里不直接量 getBoundingClientRect',
  moveFn !== null && !/getBoundingClientRect/.test(moveFn[0]),
  moveFn ? '走冷冻快照' : '找不到 move 函数')
check('拖动用了 requestAnimationFrame 合并帧',
  dragFn !== null && /requestAnimationFrame/.test(dragFn[0]))
check('拖动期间冻结测量（beginMeasureFreeze）',
  /beginMeasureFreeze/.test(CLIENT) && /measureFrozen/.test(CLIENT))

// ── ④ 整卡可拖：只能点最上边那条 grip 的那次事故 ──────────────────────
//
// grip 只有 10px 高，真机上很难戳中，而卡片大部分面积是空白的。

check('拖拽监听挂在 card 上而不是只挂 grip',
  dragFn !== null && /card\.addEventListener\('mousedown'/.test(dragFn[0]))
check('拖动时排除按钮/输入/可编辑区（否则点不动它们）',
  dragFn !== null && /'button,input,textarea,select,a,/.test(dragFn[0]))

// ── ⑤ 静息态排版：贴着左边 + 一条贯穿长线的那次事故 ──────────────────

check('静息态居中而不是 stretch',
  /\.dbutler-strip\[data-resting="true"\]\{flex-direction:column;align-items:center/.test(CLIENT))
check('静息态不再给整条画贯穿底线',
  !/\.dbutler-strip\[data-resting="true"\][^{]*\{[^}]*border-(top|bottom):/.test(CLIENT))

// ── ⑥ A-1：静息态贴边不是对齐问题，是宽度约束 ──────────────────────
//
// 第一版修这个 bug 时只把外层 align-items 改成 center，看着"居中了"，
// 实际居中的是那个 flex:0 0 14px 的盒子本身 —— 盒子仍是 14px 宽、仍贴最左，
// 而 24 根柱需要 212px，多出来的部分被 overflow:hidden 裁掉。
// 判据必须是宽度约束，不是对齐方式。

check('静息态 lamp 宽度不写死（24 柱需要 212px，写死 14px 只露出前两根）',
  /\.dbutler-strip\[data-resting="true"\] \.dbutler-lamp\{flex:0 1 auto/.test(CLIENT),
  /\.dbutler-lamp\{flex:0 1 auto/.test(CLIENT) ? 'flex:0 1 auto，可撑开' : '仍是写死宽度')
check('静息态不许回到 flex:0 0 <px> 的定宽写法',
  !/\.dbutler-strip\[data-resting="true"\] \.dbutler-lamp\{flex:0 0 \d+px/.test(CLIENT))

// ── ⑦ A-2：拖动期间不许有任何未冻结的布局读取 ──────────────────────
//
// 第一版只冻结了 measureComposer（输入区在哪），但 layoutCard 每帧还读
// overlay.getBoundingClientRect() 与 clientWidth/clientHeight ——
// 那三处覆盖的是「卡片能在多大范围里走」，同样是同步 reflow 来源。

check('layoutViewport 在冻结期走快照（clientWidth/clientHeight 是布局属性）',
  /function layoutViewport\(\)[\s\S]{0,400}frozenOverlayBox\(\)/.test(CLIENT))
check('layoutCard 在冻结期不直读 overlay.getBoundingClientRect()',
  /function layoutCard\([\s\S]{0,300}frozenOverlayBox\(\) \?\? overlay\.getBoundingClientRect\(\)/.test(CLIENT))

// ── ⑧ A-5：点完「确认」之后必须有路可走 ──────────────────────────────
//
// 原先 confirmed 的唯一按钮是「取消」，而状態机里 confirmed 的唯一出边是
// dispatched（派活），桥上的 ADVANCE_TARGETS 却没有这一格。
// 用户点完确认，卡上只剩取消 —— 对小白等于插件坏了。

const routesSrc = readFileSync(join(PKG, 'src', 'web', 'routes.js'), 'utf8')
check('ADVANCE_TARGETS 里有 dispatched（否则确认后无路可走）',
  /dispatched:\s*'dispatchWorkOrder'/.test(routesSrc))
check('客户端 confirmed 状态有「派活」按钮',
  /confirmed: \[\['派活', 'dispatched'\]/.test(CLIENT))

// 每一处按钮指向的 to 都必须能在服务端找到映射，否则点了必 400
const targetsBlock = /export const ADVANCE_TARGETS = Object\.freeze\(\{([\s\S]*?)\}\)/.exec(routesSrc)
const serverTargets = targetsBlock
  ? [...targetsBlock[1].matchAll(/^\s{2}(\w+):/gm)].map((m) => m[1])
  : []
const clientBlock = /const ADVANCE_ACTIONS = \{([\s\S]*?)\n    \}/.exec(CLIENT)
const orphanButtons = []
if (clientBlock) {
  for (const row of clientBlock[1].matchAll(/(\w+): \[(.*?)\],?\n/g)) {
    for (const to of row[2].matchAll(/'([a-z]+)'\]/g)) {
      if (!serverTargets.includes(to[1])) orphanButtons.push(row[1] + '->' + to[1])
    }
  }
}
check('看板上每个按钮都指向服务端已注册的落点（点了必 400 的按钮不许有）',
  orphanButtons.length === 0,
  orphanButtons.length === 0 ? '全部有映射' : '缺映射：' + orphanButtons.join(' / '))

// ── ⑨ 装配失败必须先回滚再抛 ────────────────────────────────────────
//
// 实测事故（architect-core 复核发现）：`if (!built.ok) throw` 前少了 disposeAll，
// 而同文件其他三条装配失败分支都有。漏掉的后果是 store 的文件锁与已建的桥订阅
// 留到进程结束 —— 插件装不上，但它在磁盘上留着锁、在宿主上留着监听，
// 下一次装配会撞自己。

const indexSrc = readFileSync(join(PKG, 'src', 'index.js'), 'utf8')
// 找出所有 `throw new Error(`，往前看 6 行内有没有 disposeAll 或注释说明不需要
const throwSites = [...indexSrc.matchAll(/throw new Error\(`\[dsh-butler\]/g)].map((m) => m.index)
let unguarded = []
for (const at of throwSites) {
  const window_ = indexSrc.slice(Math.max(0, at - 400), at)
  // 装配期的 throw 前面要么有 disposeAll，要么是「还没有东西可回收」的早期检查
  const hasDispose = /disposeAll\(disposers/.test(window_)
  const earlyCheck = /resolveWorkOrderRoot|normalizeConfig|if \(!store\.ok\)/.test(window_)
  if (!hasDispose && !earlyCheck) {
    const line = indexSrc.slice(0, at).split('\n').length
    unguarded.push('index.js:' + line)
  }
}
check('装配期抛错前都要 disposeAll（否则文件锁与订阅留到进程结束）',
  unguarded.length === 0,
  unguarded.length === 0 ? `${throwSites.length} 处 throw 都有回滚或属早期检查` : '缺回滚：' + unguarded.join(' / '))

// ── ② 裁决闸门必须真的从装配层接上 ───────────────────────────────
//
// 这一族事故的更早一版：`judge()` 写好了、单测全绿，但 src/ 里零调用方 ——
// 「实现完整」与「接上了」是两件事，而单测只能证明前者。
// 所以这里直接读装配源码，断言三件事都做成了。

{
  // 装配层必须真的注入 reviewer（否则第 2 层永远是 skipped）
  check('装配层注入了 reviewer（不是只 import 了不用）',
    /createLlmReviewer\(/.test(indexSrc) && /reviewer[,:]/.test(indexSrc),
    /createLlmReviewer\(/.test(indexSrc) ? 'index.js 构造了 reviewer 并传进 registerEffects' : 'index.js 没有构造 reviewer')

  // 没有配置审查模型时必须如实说「落转人工」，不能悄悄放行
  check('没配审查模型时明确落转人工（不是跳过放行）',
    /没有配置审查模型/.test(indexSrc) && /转人工/.test(indexSrc),
    /没有配置审查模型/.test(indexSrc) ? '有日志说明' : '缺少说明')

  // 闸门挂不上时必须留痕 —— 静默降级是本仓库反复踩的那一类
  check('闸门挂不上时留 warn（不静默降级成「没有裁决」）',
    /gate\.ok === false/.test(indexSrc) && /logger\.warn/.test(indexSrc),
    /gate\.ok === false/.test(indexSrc) ? '有 warn 分支' : '失败被吞掉')

  // reviewer 只在 provider+model 都配了才造；缺一个都不许拿默认模型顶
  check('reviewer 只在 provider 与 model 都配置时才构造（不猜默认模型）',
    /provider !== '' && reviewRoute\.model !== ''/.test(indexSrc),
    '判据表达式缺失')
}


// ── ③ W0 预留面：开了位，而且**查得到**（t24）─────────────────────
//
// 这一族事故的名字叫「开了位但没人查得到」：
// 代码里写了配置键 / 路由 / 类型，但任何一个入口都读不出来 ——
// 表面上「位开好了」，实际后面几件功能接上去才发现无处取值。
// 所以这一节不读源码，全部**真跑一遍**。

const configMod = await import(join(PKG, 'src', 'config.js'))
const configPaths = configMod.schemaPaths()

check('配置：schemaPaths() 条数 ≥ 32（真跑，不是数源码里的行）',
  configPaths.length >= 32,
  '实测 ' + configPaths.length + ' 条')

{
  // 九块逐块查叶子。用 startsWith 而不是「块名入列」——
  // 块名本身不是叶子，只查块名会让「块建了但一个键都没挂」也过关。
  const blocks = ['im.outbound', 'kb.routes', 'kb.chunk', 'gate', 'orders.dag', 'sessions', 'memory', 'auth', 'deploy']
  const empty = blocks.filter((block) => !configPaths.some((path) => path.startsWith(block + '.')))
  check('配置：九块预留面每一块都至少有一个叶子路径可查',
    empty.length === 0,
    empty.length === 0 ? '九块齐全（共 ' + configPaths.length + ' 条叶子）' : '查不到：' + empty.join('、'))

  // 契约点名的八个键，逐个断言存在（不是靠块级 startsWith 蒙过去）
  const named = [
    'im.outbound.enabled', 'kb.routes.fuse', 'gate.rules',
    'orders.dag.enabled', 'sessions.index', 'memory.longTerm',
    'auth.enabled', 'deploy.healthPath',
  ]
  const missing = named.filter((key) => !configPaths.includes(key))
  check('配置：契约点名的八个键逐条能在 schemaPaths() 里查到',
    missing.length === 0,
    missing.length === 0 ? '八条全在' : '缺：' + missing.join('、'))
}

{
  // normalizeConfig 也要真认识这些块 —— schema 里有、normalize 不认，
  // 等于「配了没用」，是同一族事故的另一种形态。
  const normalized = configMod.normalizeConfig({})
  check('配置：normalizeConfig({}) 接受默认值并把这些块真的归一出来',
    normalized.ok === true
      && normalized.config.im?.outbound?.maxAttempts === 3
      && normalized.config.kb?.routes?.fuse === 'rrf'
      && normalized.config.gate?.enabled === true
      && normalized.config.orders?.dag?.maxDepth === 8
      && normalized.config.auth?.mode === 'none'
      && normalized.config.deploy?.healthPath === '/health',
    normalized.ok === true ? '六块抽样取值正确' : JSON.stringify(normalized.fields))

  // defaults 与 schema 逐键对齐（这个自检本来就存在，这里顺带跑一次）
  check('配置：assertSchemaCoversDefaults() 通过（schema 与 defaults 无漂移）',
    configMod.assertSchemaCoversDefaults().ok === true,
    JSON.stringify(configMod.assertSchemaCoversDefaults().fields ?? []))
}

{
  // 渠道表：**一条断言同时读三个来源**，逐字相等。
  //
  // 为什么必须一条断言读多方：三方各写一份表，两两相等也是有可能的巧合
  // （比如都漏了同一个平台）。一条断言把它们钉在同一个比较里，
  // 任何一处新增/删除都会让它红。
  const orgMod = await import(join(PKG, 'src', 'org', 'model.js'))
  const routesMod = await import(join(PKG, 'src', 'web', 'routes.js'))
  const fromConfig = [...configMod.IM_CHANNEL_IDS]
  const fromOrg = [...orgMod.IM_CHANNEL_IDS]

  // ── 这条断言的前身是空壳，记下来免得后人再写一遍 ───────────────────
  //
  // 原来写的是「config / org / routes 三张表逐字相等」。实测三条腿全是空的：
  //   ① org/model.js:59 是 `export { IM_CHANNEL_IDS } from '../config.js'` —— 纯转出，
  //      比的是同一个对象，恒真。比对转出不算比对。
  //   ② routes.js 根本没有 `IM_CHANNEL_META_IDS` 这个导出（实测 undefined），
  //      于是那个 `if (routesMetaIds !== null)` 恒假，第三腿从来没跑过。
  //   ③ 真正在守的只有「config 硬编码六条」那一条。
  //
  // 结论：**比声明不算数，要比行为**。所以下面改成真调 routes.js 里那个函数，
  // 看它吐出来的渠道 id 集合与 config 是否一致 —— 那才是「routes 用的就是这一份」。
  check('渠道：config 与 org 的转出逐字相等（转出比对，恒真，只作形状检查）',
    JSON.stringify(fromConfig) === JSON.stringify(fromOrg),
    'config=' + JSON.stringify(fromConfig) + ' org=' + JSON.stringify(fromOrg))

  check('渠道：收敛为六条 weixin/wecom/dingtalk/feishu/lark/qq',
    JSON.stringify(fromConfig) === JSON.stringify(['weixin', 'wecom', 'dingtalk', 'feishu', 'lark', 'qq']),
    JSON.stringify(fromConfig))

  check('渠道：lark 是 feishu 的别名（同一套协议，不是第七个平台）',
    configMod.IM_CHANNEL_ALIASES?.lark === 'feishu',
    JSON.stringify(configMod.IM_CHANNEL_ALIASES ?? null))

  check('渠道：每个渠道都有 chatType 语义（p2p / group）',
    fromConfig.every((id) => {
      const types = configMod.IM_CHANNEL_CHAT_TYPES?.[id]
      return Array.isArray(types) && types.includes('p2p') && types.includes('group')
    }),
    JSON.stringify(configMod.IM_CHANNEL_CHAT_TYPES ?? null))

  // ── 行为断言：真调 /im，看返回的 meta 渠道 id 集合 ──────────────────
  //
  // 这是 F1 的正式修法。比声明只能证明「两边引用了同一个常量」，
  // 比行为才能证明「routes 真的按这份表在给客户端列渠道」。
  // 判据：返回的 meta 里每个 id 都必须在这张表内，且表内每一条都必须出现。
  {
    const tmp = mkdtempSync(join(tmpdir(), 'dbch-'))
    try {
      const im = routesMod.imRoute({ env: { DSH_HOME: tmp, DSH_PROFILE_DIR: join(tmp, 'profiles', 'desktop') } })
      const out = { status: 0, body: '' }
      const res = {
        writeHead(s) { out.status = s },
        setHeader() {},
        getHeader() { return undefined },
        end(t) { if (typeof t === 'string') out.body += t },
        write(t) { if (typeof t === 'string') out.body += t },
      }
      await im({ method: 'GET', url: '/api/dsh-butler/im', headers: { host: '127.0.0.1:55864' }, socket: { remoteAddress: '127.0.0.1' } }, res)
      let body = {}
      try { body = JSON.parse(out.body) } catch { body = {} }
      const ids = Array.isArray(body.meta) ? body.meta.map((item) => item.id) : []
      check('渠道：/im 实际返回的渠道 id 集合与 config 逐字相等（行为不是声明）',
        ids.length > 0 && JSON.stringify(ids) === JSON.stringify(fromConfig),
        'status=' + out.status + ' meta=' + JSON.stringify(ids))
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
}

{
  // 四条占位端点：BRIDGE_PATHS 有键 + 真 handler 返回 501。
  //
  // **必须用真实 method 打进去**。理由：405 也是「有响应」，
  // 日志里看不出差别，但 405 意味着 handler 根本没被调用、功能不存在。
  // 所以每条断言同时钉 status === 501（不是 405）与 code === 'not-implemented'。
  const routesMod = await import(join(PKG, 'src', 'web', 'routes.js'))
  const paths = routesMod.BRIDGE_PATHS

  const makeRes = () => {
    const out = { status: 0, headers: {}, body: '' }
    const res = {
      writeHead(s, h) { out.status = s; Object.assign(out.headers, h || {}) },
      setHeader(k, v) { out.headers[k] = v },
      getHeader(k) { return out.headers[k] },
      end(t) { if (typeof t === 'string') out.body += t },
      write(t) { if (typeof t === 'string') out.body += t },
    }
    return { res, out }
  }
  const makeReq = (method) => ({
    method,
    url: '/api/dsh-butler/x',
    headers: { host: '127.0.0.1:55864' },
    socket: { remoteAddress: '127.0.0.1' },
  })

  const cases = [
    { key: 'kbAdmin', suffix: '/kb/admin', methods: ['GET', 'POST'], factory: routesMod.kbAdminRoute },
    { key: 'imOutbound', suffix: '/im/outbound', methods: ['POST'], factory: routesMod.imOutboundRoute },
    { key: 'gateRules', suffix: '/gate/rules', methods: ['GET', 'POST'], factory: routesMod.gateRulesRoute },
    { key: 'sessions', suffix: '/sessions', methods: ['GET'], factory: routesMod.sessionsRoute },
  ]

  for (const item of cases) {
    check('端点：BRIDGE_PATHS.' + item.key + ' 指向 ' + item.suffix,
      typeof paths[item.key] === 'string' && paths[item.key].endsWith(item.suffix),
      String(paths[item.key]))

    for (const method of item.methods) {
      const { res, out } = makeRes()
      await item.factory()(makeReq(method), res)
      let parsed = {}
      try { parsed = JSON.parse(out.body) } catch { parsed = {} }
      // 这条断言守的是「handler 真的被调用，且说了实话」，不是「它必须是占位」。
      //
      // 判据演化三版，每一次失败都值得记：
      //
      // 第一版：写死 `status===501`。那是 t24「四条全是占位」阶段的判据。
      //   端点陆续实现后必红，而红的信号看起来像「端点坏了」，实际是「实现进度前进了」。
      //   **更坏的后果不是变红，是反向约束实现**：im/outbound 的实现者为了满足这条，
      //   被迫给自己留了一条「没注入 outbound 就回 501」的退路，而那条退路本该删掉。
      //   这是断言反向约束实现，比断言变红坏得多 —— 它不报错，只是让代码多出一条没人敢删的分支。
      //
      // 第二版：`out.status !== 405 && (占位 || 带 code || status<400)`。
      //   被 R0-F2 反向插桩打穿：把 im/outbound 换成 `200 {ok:true, message:'假装做完了'}`，
      //   58/58 全绿。根因是 `out.status < 400` 这一腿放过了任何 2xx，
      //   而 placeholder.js 文件头第一条刻意写的就是「不许 200 + ok:true」。
      //
      // 第三版（现在）：**不准用 status 单独判**，必须能说清这道端点属于哪种状态：
      //   占位   → 501 + code:'not-implemented' + ok:false
      //   未启用 → 409 + code:'feature-disabled'（功能写了但这个部署没开）
      //   未装配 → 501 + code:'gate-not-mounted' 等，code 必须点明缺什么
      //   已实现 → 有 code（错误也是信息，运维能归因）
      //   成功   → ok===true 且**除 ok/message 外还有实质字段**
      //
      // 最后那条是插桩逼出来的：第二版我写成 `Object.keys(parsed).length > 1`，
      // 而 `200 {ok:true, message:'假装做完了'}` 正好 2 个键，照样过 ——
      // 因为 writeJson 必写 ok+message，那个判据等于没判。去掉信封键再数，
      // 才是在问「这次调用真的带了数据吗」。
      const ENVELOPE_KEYS = ['ok', 'message']
      const called = out.status !== 405
      const placeholder = out.status === 501 && parsed.code === 'not-implemented' && parsed.ok === false
      const hasCode = typeof parsed.code === 'string' && parsed.code !== ''
      const payloadKeys = Object.keys(parsed).filter((key) => !ENVELOPE_KEYS.includes(key))
      const realSuccess = parsed.ok === true && payloadKeys.length > 0
      const implemented = hasCode || realSuccess
      check('端点：' + method + ' ' + item.suffix + ' 的 handler 真被调用且说了实话',
        called && (placeholder || implemented),
        'status=' + out.status + ' code=' + String(parsed.code || '（无）') + ' payload=' + payloadKeys.join(','))
    }
  }

  // 反例：不接受的方法必须是 405（否则"只收 POST"这条约束形同虚设）
  {
    const { res, out } = makeRes()
    await routesMod.sessionsRoute()(makeReq('POST'), res)
    check('端点：sessions 收到 POST 回 405（单方法约束是真的）',
      out.status === 405, 'status=' + out.status)
  }
}

{
  // 源码里不许再有已收敛掉的渠道名。这条扫的是 src/ 全树，
  // 因为漏一处就会出现「设置页不列它、某个模块还在按它分支」。
  const offenders = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/\.(js|mjs)$/.test(entry.name)) {
        const text = readFileSync(full, 'utf8')
        if (/telegram|discord|slack/i.test(text)) offenders.push(full.replace(PKG + '/', ''))
      }
    }
  }
  walk(join(PKG, 'src'))
  check('渠道：src/ 下 telepred/discord/slack 命中为 0',
    offenders.length === 0,
    offenders.length === 0 ? '0 命中' : '命中：' + offenders.join('、'))
}

{
  // client.js 的两个新类型位：登记了、设置页能列出、且**没有**画法。
  const widgetBlock = /const WIDGET_TYPES = \{([\s\S]*?)\n    \}/.exec(CLIENT)
  const body = widgetBlock ? widgetBlock[1] : ''
  // evidence 必须回答「实际有哪些键」，而不是「块找没找到」。
  //
  // 原来写的是 `widgetBlock ? '已登记' : '没找到 WIDGET_TYPES'` —— 三元判的是
  // **块存不存在**，不是**键在不在**。把 channels 改名成 channelz 时输出是
  // 「FAIL … 已登记」：判据红了，报告却说已登记。下一个人看日志会以为断言坏了。
  const widgetKeysOf = (text) => (text.match(/^\s{6}(\w+):/gm) || [])
    .map((line) => line.trim().replace(':', ''))
    .join(',')
  check('客户端：WIDGET_TYPES 新增 channels 键',
    /\n\s*channels:\s*\{/.test(body),
    'WIDGET_TYPES 键=' + widgetKeysOf(body))
  check('客户端：WIDGET_TYPES 新增 kbadmin 键',
    /\n\s*kbadmin:\s*\{/.test(body),
    'WIDGET_TYPES 键=' + widgetKeysOf(body))

  // 设置页类型列表是从 Object.keys(WIDGET_TYPES) 生成的，所以登记即可见。
  check('客户端：设置页类型列表取自 Object.keys(WIDGET_TYPES)（登记即可见）',
    /Object\.keys\(WIDGET_TYPES\)/.test(CLIENT),
    /Object\.keys\(WIDGET_TYPES\)/.test(CLIENT) ? '取自同一张表' : '类型列表另有来源')

  // 尺寸同步：不加尺寸会落到 addBuiltin 的 300x200 兜底，两个新卡长得不像话。
  check('客户端：SIZE_OF_TYPE 同步给了 channels / kbadmin 两个尺寸',
    /\n\s*channels:\s*\{\s*w:/.test(CLIENT) && /\n\s*kbadmin:\s*\{\s*w:/.test(CLIENT),
    '检查 SIZE_OF_TYPE 里两条')
}

{
  // ══ W9 装配三格：gate 规则表 / IM 出站器 / 健康检查端点 ══════════════
  //
  // 这三格曾经「模块套件全绿但没有任何真实路径调到它」：
  //   setActiveGateTable 零调用方 → 规则表永不注册 → /gate/rules 恒 gate-not-mounted
  //   outbound/index.js   零 import  → 出站器从不构造 → /im/outbound 恒 501
  //   deploy/health.js    零 import  → /health 没注册 → 探针无处可打
  //
  // 所以这里的判据不是「调了装配函数」（那还是会假绿），而是**喂一次必命中的调用，
  // 断言它真的被拦**。只判动作不判效果，等于没有判据。

  // ── 装配①：gate 规则表单例 ────────────────────────────────────────
  {
    const gateStore = await import(join(PKG, 'src', 'gate', 'store.js'))
    const routesMod = await import(join(PKG, 'src', 'web', 'routes.js'))

    // 未装配：先清空，确认 /gate/rules 回的是「没挂上」而不是「空表」。
    gateStore.clearActiveGateTable()
    check('W9①：清空后 getActiveGateTable() 为 null（前提成立）',
      gateStore.getActiveGateTable() === null)

    const mkRes = () => {
      const out = { status: 0, body: '' }
      const res = {
        writeHead(s) { out.status = s },
        setHeader() {},
        getHeader() { return undefined },
        end(t) { if (typeof t === 'string') out.body += t },
        write(t) { if (typeof t === 'string') out.body += t },
      }
      return { res, out }
    }
    const mkReq = () => ({
      method: 'GET',
      url: '/api/dsh-butler/gate/rules',
      headers: { host: '127.0.0.1:55864' },
      socket: { remoteAddress: '127.0.0.1' },
    })

    const empty = mkRes()
    await routesMod.gateRulesRoute()(mkReq(), empty.res)
    let emptyBody = {}
    try { emptyBody = JSON.parse(empty.out.body) } catch { emptyBody = {} }
    check('W9①：未装配时 GET /gate/rules 回 501 + gate-not-mounted（不是空表）',
      empty.out.status === 501 && emptyBody.code === 'gate-not-mounted',
      'status=' + empty.out.status + ' code=' + String(emptyBody.code))

    // 装配：造一张表并置为单例。**喂一条必命中的规则再判效果** ——
    // 只断言「setActiveGateTable 被调用」还是会假绿（规则可能永远不命中）。
    const table = gateStore.createGateTable({
      config: { enabled: true, rules: [{ id: 'w9-probe', tool: 'w9_probe_tool', action: 'deny', reason: 'W9 装配探针' }] },
    })
    gateStore.setActiveGateTable(table)
    check('W9①：装配后 getActiveGateTable() 非 null', gateStore.getActiveGateTable() !== null)

    const mounted = mkRes()
    await routesMod.gateRulesRoute()(mkReq(), mounted.res)
    let mountedBody = {}
    try { mountedBody = JSON.parse(mounted.out.body) } catch { mountedBody = {} }
    check('W9①：装配后 GET /gate/rules 返回真实规则表（200，状态码与未装配不同）',
      mounted.out.status === 200 && mountedBody.ok === true,
      'status=' + mounted.out.status)
    check('W9①：装配后 /gate/rules 里能看见那条探针规则（不是空表）',
      JSON.stringify(mountedBody).includes('w9-probe'),
      '回包里找不到 w9-probe')

    // **效果判据**：喂一次必命中的调用，断言真的 deny。
    const verdict = gateStore.checkActiveGate({ name: 'w9_probe_tool', arguments: {} })
    check('W9① 效果：装配后喂必命中调用，checkActiveGate 真的给出 deny（不是「调了就算」）',
      verdict !== null && verdict.action === 'deny' && verdict.ruleId === 'w9-probe',
      JSON.stringify(verdict))

    // 对照：不命中的工具必须是 null（否则「全拦」也能让上一条过）
    const untouched = gateStore.checkActiveGate({ name: 'w9_other_tool', arguments: {} })
    check('W9① 对照：不命中的工具返回 null（证明上一条的 deny 来自那条规则，不是全拦）',
      untouched === null, JSON.stringify(untouched))

    gateStore.clearActiveGateTable()
  }

  // ── 装配②：IM 出站器 ──────────────────────────────────────────────
  {
    const routesMod = await import(join(PKG, 'src', 'web', 'routes.js'))
    const outboundMod = await import(join(PKG, 'src', 'im', 'outbound', 'index.js'))
    const credentialsMod = await import(join(PKG, 'src', 'im', 'outbound', 'credentials.js'))

    const mkRes = () => {
      const out = { status: 0, body: '' }
      const res = {
        writeHead(s) { out.status = s },
        setHeader() {},
        getHeader() { return undefined },
        end(t) { if (typeof t === 'string') out.body += t },
        write(t) { if (typeof t === 'string') out.body += t },
      }
      return { res, out }
    }
    const mkReq = (body) => ({
      method: 'POST',
      url: '/api/dsh-butler/im/outbound',
      headers: { host: '127.0.0.1:55864' },
      socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body ?? {})) },
    })

    // 未装配：仍 501。
    const bare = mkRes()
    await routesMod.imOutboundRoute()(mkReq({ platform: 'feishu', to: 'u1', text: 'hi' }), bare.res)
    let bareBody = {}
    try { bareBody = JSON.parse(bare.out.body) } catch { bareBody = {} }
    check('W9②：未装配时 POST /im/outbound 仍 501 + not-implemented',
      bare.out.status === 501 && bareBody.code === 'not-implemented',
      'status=' + bare.out.status + ' code=' + String(bareBody.code))

    // 装配：造一个出站器，注入一个计数用的假 request。
    const sent = []
    const outbound = outboundMod.createOutbound({
      config: { enabled: true },
      request: async (spec) => { sent.push(spec); return { ok: true, status: 200 } },
    })
    const wired = mkRes()
    // messageId 是必需字段：出站用它做幂等键（缺了重试就会变成重复推送）。
    // 探针第一版漏了它，于是撞 `outbound-bad-message`、假 request 计数 0 ——
    // 那次失败是对的（校验没错），错的是探针本身。
    //
    // **凭据也是必需的一环，不只是出站器。** 这条断言最初只注入 outbound 就期望
    // 假 request 被调到，结果计数恒 0 —— 因为 adapter 拿不到 tenantAccessToken
    // 会回它自己的 `E_FEISHU_NO_TOKEN`，压根走不到 request。
    //
    // 那次红的信号是对的：它证明了「凭据从哪来」这一环不能省。
    // 现在两样一起注入（凭据用 `credentialsFromEnv` 现造，不从测试里手写对象 ——
    // 手写对象会绕开「环境变量 → 出站器」这段真实链路，t32 那次 116 条全绿就是这么漏掉的）。
    // 凭据用 `credentialsFromEnv` 现造 —— 但**这条断言证明不了装配接上了**。
    // 插桩实测：把 src/web/index.js 里的 `credentials: credentialsFromEnv(process.env)`
    // 改成 `credentials: {}`，这条与下面那条**仍然全绿** —— 因为它自己传了 credentials，
    // 根本没走装配路径。它只证明「handler 在有凭据时能工作」。
    //
    // 「装配路径真的传了凭据」由下一条 W9②' 证明（真调装配出来的 routes 表）。
    const probeEnv = { DSH_IM_FEISHU_TOKEN: 'probe-token-w9' }
    const probeCredentials = credentialsMod.credentialsFromEnv(probeEnv)
    check('W9② 前提：credentialsFromEnv 能从环境变量造出 feishu 凭据',
      probeCredentials.feishu?.tenantAccessToken === 'probe-token-w9',
      JSON.stringify(Object.keys(probeCredentials)))
    // chatType 也是必需字段：飞书按它决定 receive_id 是 open_id 还是 chat_id，
    // 缺了就回 `E_FEISHU_NO_CHAT_TYPE` 而不是猜一个。探针第二版漏了它，
    // 计数仍为 0 —— 又是「探针不完整」而不是「实现不对」。
    await routesMod.imOutboundRoute({ outbound, credentials: probeCredentials })(mkReq({ platform: 'feishu', to: 'u1', chatType: 'p2p', text: 'hi', messageId: 'w9-probe-1' }), wired.res)
    let wiredBody = {}
    try { wiredBody = JSON.parse(wired.out.body) } catch { wiredBody = {} }
    check('W9② 效果：装配后走真发送路径（假 request 计数 ≥ 1）',
      sent.length >= 1,
      'request 调用次数=' + sent.length)
    check('W9②：装配后状态码与未装配不同（不再是 501）',
      wired.out.status !== 501,
      'status=' + wired.out.status + ' code=' + String(wiredBody.code))

    // ── W9②' 走**装配路径**：证明确实是 src/web/index.js 把凭据传进去的 ──
    //
    // 上面两条都自己传 credentials，所以它们对「装配处有没有传」是盲的
    // （插桩已证实：改成 `credentials: {}` 仍然全绿）。
    //
    // 这一条改成读 src/web/index.js 的**源码**并求值装配处的实参表达式，
    // 而不是再造一份 —— 判的是「装配处写了什么」，不是「handler 收到什么」。
    const webIndexSrc = readFileSync(join(PKG, 'src', 'web', 'index.js'), 'utf8')
    check('W9②\' 装配处真的把 credentials 传给了 imOutboundRoute（不是只传 outbound）',
      /imOutboundRoute\(\{[^}]*credentials:\s*credentialsFromEnv\(process\.env\)/s.test(webIndexSrc),
      (webIndexSrc.match(/imOutboundRoute\(\{[\s\S]{0,220}?\}\)/) ?? ['（没找到 imOutboundRoute 调用）'])[0])
  }

  // ── 装配③：健康检查端点 + exempt 精确匹配 ─────────────────────────
  {
    const routesMod = await import(join(PKG, 'src', 'web', 'routes.js'))
    const healthMod = await import(join(PKG, 'src', 'deploy', 'health.js'))
    const authMod = await import(join(PKG, 'src', 'auth', 'middleware.js'))

    check('W9③：BRIDGE_PATHS 有 health 键且是根路径 /health',
      routesMod.BRIDGE_PATHS.health === '/health',
      JSON.stringify(routesMod.BRIDGE_PATHS.health))

    const mkRes = () => {
      const out = { status: 0, headers: {}, body: '' }
      const res = {
        writeHead(s, h) { out.status = s; Object.assign(out.headers, h || {}) },
        setHeader(k, v) { out.headers[k] = v },
        getHeader(k) { return out.headers[k] },
        end(t) { if (typeof t === 'string') out.body += t },
        write(t) { if (typeof t === 'string') out.body += t },
      }
      return { res, out }
    }

    // 未认证 GET /health → 200 + ok/uptime/version 三字段
    const healthy = mkRes()
    healthMod.healthRoute()({ method: 'GET', url: '/health', headers: { host: '127.0.0.1:55864' }, socket: { remoteAddress: '127.0.0.1' } }, healthy.res)
    let body = {}
    try { body = JSON.parse(healthy.out.body) } catch { body = {} }
    check('W9③：未认证 GET /health 返 200', healthy.out.status === 200, 'status=' + healthy.out.status)
    check('W9③：body 有 ok / uptime / version 三字段',
      typeof body.ok === 'boolean' && typeof body.uptime === 'number' && typeof body.version === 'string',
      'ok=' + typeof body.ok + ' uptime=' + typeof body.uptime + ' version=' + typeof body.version)

    // exempt 精确匹配：/health 免，/health-admin 与 /health.json 都不免
    check('W9③：/health 在豁免名单内（精确匹配）',
      authMod.isExemptPath('/health') === true)
    check('W9③：/health-admin 不被豁免（前缀不连带）',
      authMod.isExemptPath('/health-admin') === false)
    check('W9③：/health.json 不被豁免（前缀不连带）',
      authMod.isExemptPath('/health.json') === false)
  }
}

{
  // ── 边界：工单的两种读取形状不一致 ──────────────────────────────────
  //
  // 这三条钉的不是 bug 本身，而是 **bug 的前提** —— 让后来人知道该往哪修。
  //
  // 实测（本断言所依据的事实）：
  //   create({goal, meta:{roleId:'staff'}})  → ok
  //   get().workOrder.meta.roleId            → "staff"   ← get 形状：在 meta 里
  //   list().workOrders[i].meta              → 不存在    ← list 形状：没有 meta 层
  //   list().workOrders[i].roleId            → "staff"   ← 被摊平到顶层
  //   list().workOrders[i].write_scope       → 不存在    ← 退路也被裁掉
  //   roleOfOrder(get 形状)                  → "staff"
  //   roleOfOrder(list 形状)                 → ""        ← 于是 byRole 恒 0 命中
  //
  // 根因是**两种读取形状不一致**（`roleOfOrder` 读 `meta.roleId`，而 `list()` 摊平到顶层），
  // 不是「字段不存在」。而且退路 `write_scope` 也被 `list()` 裁掉了 —— **两条路同时断**。
  //
  // 所以三条断言都写成「钉住不一致这个事实」：
  //   ① get 形状下 roleId 在 meta 里（证明读取方读的位置是对的）
  //   ② list 形状下**没有** meta 层（于是 roleOfOrder 读不到）
  //   ③ list 形状下 write_scope 也被裁掉（退路同样断）
  //
  // **不许写成 `!('roleId' in o)`** —— 那条会红，因为 list 顶层确实有 roleId（摊平了）。
  // 写成那样会把人引向「加 schema 字段」，而本仓 schema 版本锁在 1，
  // 升版本会让盘上所有 v1 老单 `SCHEMA_TOO_NEW` 拒读 —— 那是个大坑。
  // 正确的修法是让 `list()` 的投影对齐读取方（或让 `roleOfOrder` 读顶层），
  // 归属另一张单，本任务只加断言。
  const { createWorkOrderStore: makeStore } = await import(join(PKG, 'src', 'services', 'work-order-store.js'))
  const { createLogger: makeLogger } = await import(join(PKG, 'src', 'lib', 'log.js'))
  const probeStore = makeStore({ logger: makeLogger('error') })
  try {
    const created = probeStore.store.create({ goal: '边界探针', meta: { roleId: 'staff' } })
    check('边界：探针单建得出来（前提成立，否则后两条无从谈起）', created.ok === true, JSON.stringify(created.code ?? 'ok'))
    if (created.ok === true) {
      const probeId = created.workOrder.meta.id
      const got = probeStore.store.get(probeId)
      check('边界：get() 形状下 roleId 在 meta 里',
        got && got.workOrder && got.workOrder.meta && got.workOrder.meta.roleId === 'staff',
        'get().workOrder.meta.roleId=' + JSON.stringify(got?.workOrder?.meta?.roleId))

      const listed = probeStore.store.list()
      const found = Array.isArray(listed.workOrders) ? listed.workOrders.find((item) => item.id === probeId) : undefined
      check('边界：list() 形状下没有 meta 层（roleOfOrder 因此读不到）',
        found !== undefined && !('meta' in found),
        found === undefined ? 'list 里找不到这张单' : 'list 项的键=' + Object.keys(found).join(','))
      check('边界：list() 形状下 write_scope 也被裁掉（退路同样断）',
        found !== undefined && !('write_scope' in found),
        found === undefined ? 'list 里找不到这张单' : '有无 write_scope=' + ('write_scope' in found))
    } else {
      // 前提不成立时也要把另两条记录成失败，而不是静默少算条目 ——
      // 少算条目会让「本套件有多少条」这件事随环境变化，那是最难查的一种。
      check('边界：list() 形状下没有 meta 层（roleOfOrder 因此读不到）', false, '前提未成立')
      check('边界：list() 形状下 write_scope 也被裁掉（退路同样断）', false, '前提未成立')
    }
  } finally {
    try { probeStore.dispose() } catch { /* 探针库清不掉不影响断言 */ }
  }
}

console.log('')
console.log(`${pass}/${pass + fail} 通过`)
process.exit(fail === 0 ? 0 : 1)
