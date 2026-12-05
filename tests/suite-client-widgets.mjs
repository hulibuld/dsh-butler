/**
 * 客户端小组件层的回归网兜（界面 v3 / t3）。
 *
 * 覆盖范围只有「能在 node 里断言的部分」：接口形状、组件注册表、存档迁移、
 * 第三方接入接口、视觉纪律的静态约束。真机渲染（拖拽、避让、SSE、麦克风）
 * 不在这里，必须在浏览器里看 —— 这一层不假装验过。
 *
 * 装载方式与 scripts/verify/verify-layout-avoid.mjs 一致：用 `new Function` 只喂
 * `window.__ModuleLoader__` 与 `localStorage`，然后 `factory()` 无参调用。
 * 因此本文件顺带钉住「模块顶层不许碰 document」这条约束。
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const CLIENT = join(here, '..', 'client.js')
const SOURCE = readFileSync(CLIENT, 'utf8')

let passed = 0
let failed = 0
const failures = []

function check(name, ok, evidence) {
  if (ok) {
    passed += 1
    console.log(`PASS  ${name}${evidence ? '  —— ' + evidence : ''}`)
    return
  }
  failed += 1
  failures.push(name)
  console.log(`FAIL  ${name}${evidence ? '  —— ' + evidence : ''}`)
}

/** 每次装载都拿一份全新的模块实例与全新的 localStorage，断言之间不串味。 */
function load(seed) {
  let captured = null
  const fakeWindow = { __ModuleLoader__: { load: (spec) => { captured = spec } } }
  const store = Object.assign({}, seed)
  const fakeStorage = {
    getItem: (key) => (store[key] === undefined ? null : store[key]),
    setItem: (key, value) => { store[key] = String(value) },
    removeItem: (key) => { delete store[key] },
  }
  new Function('window', 'localStorage', SOURCE)(fakeWindow, fakeStorage)
  const plugin = captured && typeof captured.factory === 'function' ? captured.factory() : null
  return { plugin, store, captured }
}

// ── 1. factory 的无参契约（verify 脚本与真宿主的共同前提）──────────────────

const first = load(null)
check('factory() 无参可调，不抛', first.plugin !== null, first.plugin ? 'ok' : '返回了 null')
check('factory() 交出五个键', first.plugin !== null
  && ['apply', 'dispose', 'inject', 'placeCard', 'loadState'].every((key) => key in first.plugin),
  first.plugin ? Object.keys(first.plugin).join(',') : '')
check('inject 声明了 slots', first.plugin !== null
  && Array.isArray(first.plugin.inject) && first.plugin.inject.includes('slots'),
  first.plugin ? JSON.stringify(first.plugin.inject) : '')

// ── 2. 存档：首屏无档时的形状（曾因缺 extra/hidden 在首屏抛错）──────────────

const fresh = first.plugin ? first.plugin.loadState() : null
check('无存档时 extra / hidden 也在（首屏不许抛）',
  fresh !== null && Array.isArray(fresh.extra) && Array.isArray(fresh.hidden),
  fresh ? `extra=${Array.isArray(fresh.extra)} hidden=${Array.isArray(fresh.hidden)}` : '')
check('默认三案例 key 恰为 board/audit/clock',
  fresh !== null && fresh.widgets.map((spec) => spec.key).join(',') === 'board,audit,clock',
  fresh ? fresh.widgets.map((spec) => spec.key).join(',') : '')
check('默认几何未被本轮改动（360×256 / 320×190 / 240×190）',
  fresh !== null && fresh.widgets.map((spec) => spec.w + 'x' + spec.h).join(' ') === '360x256 320x190 240x190',
  fresh ? fresh.widgets.map((spec) => spec.w + 'x' + spec.h).join(' ') : '')
// 第 5 批改了默认值：灯柱默认打开，空态画静息态（低亮度空柱 + 一句 muted），
// 用户一进界面就知道这条是什么；开关仍在设置里，关掉就是彻底不占底边。
check('默认灯柱开着（空态画静息态，不再是「没有任务就整条消失」）',
  fresh !== null && fresh.lampbar === true,
  fresh ? String(fresh.lampbar) : '')

// ── 3. 存档迁移：旧档 / extra / hidden / 第三方 ───────────────────────────

const KEY = 'dsh.butler.client.v1'
const legacy = load({
  [KEY]: JSON.stringify({
    enabled: true,
    lampbar: true,
    policy: { taskType: 'team', size: '中' },
    widgets: [{ key: 'board', anchor: 'tl', ox: 40, oy: 90, w: 300, h: 200 }, { key: 'clock', mode: 'notes' }],
  }),
}).plugin.loadState()
check('旧档（无 layoutRev）几何回默认、偏好保留',
  legacy.widgets[0].anchor === 'tr' && legacy.widgets[0].ox === 16 && legacy.widgets[0].w === 360
  && legacy.policy.taskType === 'team' && legacy.lampbar === true,
  `board ${legacy.widgets[0].anchor}/${legacy.widgets[0].ox}/${legacy.widgets[0].w}、taskType=${legacy.policy.taskType}、lampbar=${legacy.lampbar}`)
check('旧档里的「时钟 / 便签」合体卡迁成独立的 notes 卡（时钟自己回到时间卡）',
  legacy.extra.length === 1 && legacy.extra[0].type === 'notes'
  && legacy.widgets.every((spec) => spec.type !== 'notes' && spec.mode === undefined),
  `extra=${JSON.stringify(legacy.extra.map((spec) => spec.type))}、widgets 还有 notes 吗 ${legacy.widgets.some((spec) => spec.type === 'notes')}`)
const legacySameRev = load({
  [KEY]: JSON.stringify({
    layoutRev: 5,
    lampbar: false,
    widgets: [{ key: 'clock', anchor: 'bl', ox: 40, oy: 60, w: 280, h: 220, mode: 'notes' }],
  }),
}).plugin.loadState()
check('同一版布局内迁档保留原来的几何（用户看见的还是原地那块）',
  legacySameRev.extra.length === 1 && legacySameRev.extra[0].anchor === 'bl'
  && legacySameRev.extra[0].ox === 40 && legacySameRev.extra[0].oy === 60
  && legacySameRev.extra[0].w === 280 && legacySameRev.extra[0].h === 220,
  JSON.stringify(legacySameRev.extra))

// 侧边栏改成常驻隐藏后，可用区从「三栏中的中栏」变成「整窗」，第 3 版的 ox/oy 是按中栏算的。
// 真机复现：把用户机器上那份 layoutRev:3 存档灌回去，看板被推到 [540,332] 并压住输入区。
// 所以 3 → 4 必须让几何作废，偏好（款式/便签模式）照旧保留。
const fromRev3 = load({
  [KEY]: JSON.stringify({
    layoutRev: 3,
    policy: { taskType: '', size: '' },
    widgets: [
      { key: 'board', anchor: 'tr', ox: 828, oy: 332, w: 360, h: 256, mode: 'clock' },
      { key: 'policy', anchor: 'br', ox: 772, oy: 511, w: 360, h: 236, mode: 'clock' },
      { key: 'audit', anchor: 'bl', ox: 476, oy: 559, w: 320, h: 190, mode: 'clock' },
      { key: 'clock', anchor: 'tl', ox: 0, oy: 98, w: 240, h: 190, mode: 'clock', style: 'analog' }
    ]
  }),
}).plugin.loadState()
const rev3Board = fromRev3.widgets.find((spec) => spec.key === 'board')
const rev3Clock = fromRev3.widgets.find((spec) => spec.key === 'clock')
check('第 3 版存档的中栏坐标不再生效（否则卡片漂到屏幕中间）',
  rev3Board.anchor === 'tr' && rev3Board.ox === 16 && rev3Board.oy === 16 && rev3Board.w === 360 && rev3Board.h === 256,
  `board ${rev3Board.anchor} ${rev3Board.ox},${rev3Board.oy} ${rev3Board.w}×${rev3Board.h}`)
check('第 3 版升级到第 4 版时款式偏好仍保留',
  rev3Clock.style === 'analog',
  `clock.style=${rev3Clock.style || '-'}`)

// 真机上出现过「重启后整层界面消失」：存档里留着 `enabled:false`，而设置面板长在界面里，
// 一关就再也点不回来。总闸已拆，任何旧档的 false 都必须被忽略，界面常驻。
const trappedOff = load({
  [KEY]: JSON.stringify({ layoutRev: 3, enabled: false, widgets: [{ key: 'board', anchor: 'tl', ox: 40, oy: 90, w: 300, h: 200 }] }),
}).plugin.loadState()
check('旧存档里的 enabled:false 不再关掉界面',
  trappedOff.enabled === true,
  `enabled=${trappedOff.enabled}`)
// 注释里会引用旧代码的样子，所以先把注释行剔掉再查。
const CODE_ONLY = SOURCE.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n')
check('总闸拆干净了：代码里没有按 enabled 提前返回的分支',
  !/if \(!state\.enabled\)/.test(CODE_ONLY) && !/state\.enabled !== true/.test(CODE_ONLY)
  && !/enabled: state\.enabled/.test(CODE_ONLY) && !/parsed\.enabled !== false/.test(CODE_ONLY)
  && !/toggle\(state\.enabled/.test(CODE_ONLY),
  '仍残留按 enabled 提前返回的判据')

const withExtra = load({
  [KEY]: JSON.stringify({
    layoutRev: 4,
    extra: [
      { key: 'dashboard-1', type: 'dashboard', anchor: 'tl', ox: 20, oy: 20, w: 320, h: 220, style: 'compact' },
      { key: 'bogus', type: 'nope' },
    ],
    hidden: ['dashboard-1', ''],
  }),
}).plugin.loadState()
check('extra 里已注册的类型保留、未注册的丢弃',
  withExtra.extra.length === 1 && withExtra.extra[0].type === 'dashboard',
  `extra=${withExtra.extra.length} 项`)
check('extra 的款式只在注册表声明内接受', withExtra.extra[0].style === 'compact')
check('hidden 只收非空字符串', withExtra.hidden.join(',') === 'dashboard-1', JSON.stringify(withExtra.hidden))

// 自愈：默认三键即使被写进 hidden 也不许生效，否则一张默认卡都不建、界面只剩灯柱。
// 真机上撞见过（存档 hidden 含默认键，applied 信标照样报 registered:5，排查被带偏）。
const healedHidden = load({
  [KEY]: JSON.stringify({
    layoutRev: 4,
    hidden: ['board', 'audit', 'clock', 'dashboard-1', ''],
  }),
}).plugin.loadState()
check('默认三键被 hidden 时自愈：不隐藏它们',
  healedHidden.hidden.indexOf('board') === -1
  && healedHidden.hidden.indexOf('audit') === -1
  && healedHidden.hidden.indexOf('clock') === -1,
  JSON.stringify(healedHidden.hidden))
check('自愈只清默认三键，用户自己关的动态组件照旧隐藏',
  healedHidden.hidden.join(',') === 'dashboard-1',
  JSON.stringify(healedHidden.hidden))

const withExternal = load({
  [KEY]: JSON.stringify({
    layoutRev: 4,
    extra: [{ key: 'ext-myhello', type: 'external', anchor: 'br', ox: 24, oy: 24, w: 280, h: 180 }],
  }),
}).plugin.loadState()
check('第三方组件（type=external）能过存档恢复',
  withExternal.extra.length === 1 && withExternal.extra[0].key === 'ext-myhello',
  JSON.stringify(withExternal.extra.map((spec) => spec.key)))
check('第三方组件的几何被夹到下限之上',
  withExternal.extra[0].w >= 200 && withExternal.extra[0].h >= 120)

// ── 4. 组件注册表：八种 + 时钟三款式 ─────────────────────────────────────

// 收窄到五种：模型路由并进工单卡底部那行，快捷操作的四颗按钮已拆（能力进设置页），
// 灯柱改底部细条 —— 三者都不是可拖方块，留在注册表里只会多三样点了没用或占地方的东西。
const types = ['board', 'dashboard', 'audit', 'clock', 'notes']
check('注册表恰五种小组件', types.every((type) => SOURCE.includes(`\n      ${type}: {`)),
  types.filter((type) => !SOURCE.includes(`\n      ${type}: {`)).join(',') || '五种齐全')
check('模型路由 / 快捷操作 / 灯柱都不再是小组件',
  !SOURCE.includes('\n      policy: {') && !SOURCE.includes('\n      quick: {') && !SOURCE.includes('\n      lampbar: {'))
// 款式是用户偏好，必须进存档：真机上出现过「选了指针，刷新又回数字」——
// persist() 只写 mode 没写 style，loadState() 也就没得恢复。
const styled = load({
  [KEY]: JSON.stringify({
    layoutRev: 4,
    enabled: true,
    widgets: [{ key: 'clock', anchor: 'tl', ox: 16, oy: 52, w: 240, h: 190, mode: 'clock', style: 'analog' }],
  }),
}).plugin.loadState()
check('存档里的款式能恢复回来（选了指针，刷新还是指针）',
  styled.widgets.some((spec) => spec.key === 'clock' && spec.style === 'analog'),
  JSON.stringify(styled.widgets.map((spec) => spec.key + ':' + (spec.style || '-'))))
check('persist() 会写出 widgets[].style',
  /widgets: state\.widgets\.map\(\(spec\) => \(\{[\s\S]{0,400}style:/.test(SOURCE))

check('时钟声明了三款式 digital/analog/electronic',
  /clock: \{[^}]*styles: \['digital', 'analog', 'electronic'\]/.test(SOURCE))
check('时钟三款各有渲染落点（digital/analog/electronic），便签是独立的卡',
  SOURCE.includes("if (style === 'analog') return analogFace()")
  && SOURCE.includes("if (style === 'electronic') return electronicFace()")
  && SOURCE.includes('return digitalFace()'))
check('clock 里不再有便签分支（便签只走 notes 卡）',
  !SOURCE.includes("style === 'notes'") && !/spec\.mode/.test(SOURCE)
  && SOURCE.includes('function renderNotesBody(spec)') && SOURCE.includes("body.dataset.notes = '1'"),
  '一个组件只干一件事：时钟画时间，便签记字')
check('指针款真画三根针（不是转图片）',
  SOURCE.includes("handLine('dbw-hand-hour'")
  && SOURCE.includes("handLine('dbw-hand-min'")
  && SOURCE.includes("handLine('dbw-hand-sec'")
  && !SOURCE.includes('<img'))
// 苹果世界时钟是圆盘：盘面与那圈 1px 边线都是真 <circle>，坐标抵满 viewBox、不靠 border-radius。
// 超椭圆那套（squirclePath 逐点采样）已经整段删掉，所以这里同时钉住「它不在了」。
check('指针款表盘是真圆（circle r=50 + 内缩半像素的边线），不是超椭圆也不是 border-radius',
  /const dial = svgEl\('circle', 'dbw-dial'\)/.test(SOURCE)
  && /dial\.setAttribute\('r', String\(DIAL_RADIUS\)\)/.test(SOURCE)
  && /const rim = svgEl\('circle', 'dbw-rim'\)/.test(SOURCE)
  && SOURCE.includes("rim.setAttribute('r', '49.5')")
  && SOURCE.includes('const DIAL_RADIUS = DIAL_SIZE / 2')
  && !SOURCE.includes('squirclePath')
  && !SOURCE.includes('SQUIRCLE_N'))
check('指针款刻度是 60 个位置（12 根整点更长更亮）',
  /for \(let tick = 0; tick < 60; tick \+= 1\)/.test(SOURCE)
  && SOURCE.includes('const major = tick % 5 === 0')
  && SOURCE.includes("major ? 'dbw-tick-major' : 'dbw-tick-minor'")
  // 内外端是 usdz 对照模型的实测值换算：major 48.24/42.57、minor 47.59/45.38。
  && SOURCE.includes('major ? 48.24 : 47.59') && SOURCE.includes('major ? 42.57 : 45.38'))
check('三根针的尾部长度统一（usdz 实测 0.1 → 5.41），线宽在 CSS 里',
  SOURCE.includes("handLine('dbw-hand-hour', 5.41, 24.86)")
  && SOURCE.includes("handLine('dbw-hand-min', 5.41, 35.14)")
  && SOURCE.includes("handLine('dbw-hand-sec', 5.41, 39.46)")
  && /stroke-width:3\.51/.test(SOURCE) && /stroke-width:2\.32/.test(SOURCE) && /stroke-width:\.97/.test(SOURCE))
check('指针款秒针连续扫（getMilliseconds 补亚秒）',
  SOURCE.includes('now.getSeconds() + now.getMilliseconds() / 1000')
  && SOURCE.includes('updateClockHands(now)'))
// 第 5 批把指针款拉回平面语义：不画表面渐变、不画高光边，盘面就是一块平色 + 1px 边线。
// 之前那套 linearGradient 每张卡还要拼一个唯一 id，两张卡同时挂载时容易互相改色；
// 现在一条 rim 就走完，颜色只由 CSS 决定。
check('指针款不做假 3D：没有渐变栈、没有 url(#… 引用',
  !CODE_ONLY.includes('linearGradient') && !/url\(#/.test(CODE_ONLY)
  && !CODE_ONLY.includes('dbw-shade') && !CODE_ONLY.includes('clockSeq'))
check('指针款边线颜色走 CSS 变量（SVG 默认 stroke:none，不给就看不见）',
  /\.dbw-rim\{fill:none;stroke:var\(--dsh-line-strong\)/.test(SOURCE))
check('三针各带一个圆尾点，且秒针的尾点跟随强调色',
  (CODE_ONLY.match(/svgEl\('circle', 'dbw-hand-tail'\)/g) || []).length === 1
  && /handLine = \(className, back, tip\)[\s\S]{0,700}dbw-hand-tail/.test(CODE_ONLY)
  && SOURCE.includes('.dbw-hand-sec .dbw-hand-tail{fill:var(--dbw-clock-accent);}'))
check('刻度两档粗细差在 CSS 里定，整点更亮',
  /\.dbw-tick-major\{stroke:var\(--dsh-text\);stroke-width:1\.5/.test(SOURCE)
  && /\.dbw-tick-minor\{stroke:var\(--dsh-text-muted\);stroke-width:\.6/.test(SOURCE))
check('表盘只留 3cqmin 边距，盘面吃满卡片',
  SOURCE.includes('--dbw-pad:3cqmin') && !SOURCE.includes('--dbw-pad:6.5cqmin'))
check('电子款是七段真多边形（不再用点阵）',
  /const SEG_KEYS = \['A', 'B', 'C', 'D', 'E', 'F', 'G'\]/.test(SOURCE)
  && ['ABCDEF', 'ABGED', 'ABCDEFG', 'ABCDFG'].every((glyph) => SOURCE.includes(`'${glyph}'`))
  && SOURCE.includes('segPolyH(') && SOURCE.includes('segPolyV(')
  && SOURCE.includes("createElementNS") && SOURCE.includes("'polygon'")
  && !SOURCE.includes('const SEGMENTS = {'))
check('电子款七个段多边形几何：端头斜切 + 端缩 0.15 + 笔画 0.152',
  SOURCE.includes('const SEG_THICK = 0.152') && SOURCE.includes('const SEG_INSET = 0.15')
  && SOURCE.includes('const SEG_ASPECT = 1.72') && SOURCE.includes('const SEG_SMALL = 0.55')
  && /const inset = thick \* SEG_INSET/.test(SOURCE))
check('电子款熄灭段留 .09 的底',
  SOURCE.includes('.dbw-seg-off{fill:var(--dsh-text-muted);opacity:.09;}'))
// 三款都吃容器尺寸：数字款的大字与小秒改成 min(cqmin, cqw) 双向约束，
// 窄高卡按宽收敛、宽扁卡按高收敛 —— 单写 cqmin 会在宽卡里显得小一号。
check('三款都吃容器尺寸（cqmin/cqw + container-type:size）',
  SOURCE.includes('container-type:size')
  && SOURCE.includes('font-size:min(41cqmin,27cqw)') && SOURCE.includes('font-size:min(13cqmin,8.6cqw)')
  && SOURCE.includes('--dbw-dial:min(calc(100cqw - 2*var(--dbw-pad))'))
check('便签是铺满的 textarea + 字数提示（聚焦 1px 内描边，不用外框）',
  SOURCE.includes("node('textarea', 'dbutler-notes')")
  && SOURCE.includes('.dbw-note:focus-within::after{border-color:var(--dbw-notes-accent);}')
  && SOURCE.includes('class="dbw-count"') === false
  && SOURCE.includes("node('span', 'dbw-count')"))

// ── 5. 第三方接入接口 ───────────────────────────────────────────────────

check('导出 window.__DSH_BUTLER__', SOURCE.includes('window.__DSH_BUTLER__ = api'))
check('接口带 registerWidget / listWidgets / unregisterWidget / addWidget / removeWidget',
  ['registerWidget', 'listWidgets', 'unregisterWidget', 'addWidget', 'removeWidget']
    .every((name) => SOURCE.includes(name + '(') || SOURCE.includes(name + ':')))
check('接口带 version', /version: '1\.0\.0'/.test(SOURCE))
check('registerWidget 对坏输入返回 false 而不抛',
  SOURCE.includes('if (!isPlainObject(spec)) return false')
  && SOURCE.includes("if (typeof spec.render !== 'function') return false"))
check('第三方渲染抛错只影响自己这一格',
  SOURCE.includes('小组件渲染失败：'))

// ── 6. 视觉纪律（静态）────────────────────────────────────────────────

check('零 box-shadow', !SOURCE.includes('box-shadow'))
check('零 backdrop-filter / blur', !SOURCE.includes('backdrop-filter') && !SOURCE.includes('blur('))
// 鲸鱼呼吸是唯一允许的动效：那颗语音球本身是活的，静态图标看着像加载失败。
// 约束从「零 animation」改成「只有这一条，且必须能被 reduced-motion 关掉」。
const animations = [...SOURCE.matchAll(/@keyframes\s+([a-z-]+)/g)].map((match) => match[1])
check('动效只有鲸鱼呼吸一条，且名字唯一',
  animations.length === 1 && animations[0] === 'dbw-breathe',
  animations.join(','))
// 只有两条 animation 声明：正向的挂在 .dbw-whale 上，另一条是 reduced-motion 里的 none。
check('呼吸动效挂在 .dbw-whale 上，不是全站 animation',
  (SOURCE.match(/animation:/g) || []).length === 2
  && /\.dbw-whale\{animation:dbw-breathe/.test(SOURCE)
  && /\.dbw-whale\{animation:none !important/.test(SOURCE))
check('reduced-motion 会关掉呼吸',
  /prefers-reduced-motion[\s\S]{0,300}dbw-whale\{animation:none !important/.test(SOURCE))
const transitions = [...SOURCE.matchAll(/transition:\s*([a-z-]+)\s+([0-9.]+m?s)/g)].map((match) => match[2])
check('过渡只有 .15s 与 .2s 两档',
  transitions.every((value) => value === '.15s' || value === '.2s'),
  [...new Set(transitions)].join(' / '))
check('有 prefers-reduced-motion 收口', SOURCE.includes('prefers-reduced-motion'))
const bareHex = [...SOURCE.matchAll(/(?:color|background|border-color|stroke|fill):\s*(#[0-9a-fA-F]{3,8})/g)]
check('颜色不裸写十六进制（全部走 var(--dsw-*/--dsh-* 兜底）', bareHex.length === 0,
  bareHex.length ? bareHex.slice(0, 3).map((match) => match[0]).join('; ') : '0 处')

// 灰阶从单一基色派生（靠叠白/叠黑分层，不用一百个常量）。
// 这条钉住「改主题只改一个值」：四个层面必须是 --dsh-ink 的 color-mix，不能再各自写死 hex 兜底。
check('灰阶从 --dsh-ink 派生，不再各自写死颜色',
  SOURCE.includes("'--dsh-ink:var(--dsw-alias-bg-base,")
  && /--dsh-bg-card:\s*var\(--dsw-alias-bg-layer-1,color-mix\(in srgb,var\(--dsh-ink\)/.test(SOURCE)
  && /--dsh-bg-sunken:\s*var\(--dsw-alias-bg-layer-2,color-mix\(in srgb,var\(--dsh-ink\)/.test(SOURCE)
  && /--dsh-bg-hover:\s*var\(--dsw-alias-interactive-bg-hover,color-mix\(in srgb,var\(--dsh-ink\)/.test(SOURCE))

// 状态分层：11 个状态只归三档语义，不各配一色。
check('工单状态归三档语义（等你 / 在跑 / 结束）', (() => {
  const tone = load({}).plugin?.statusTone
  if (typeof tone !== 'function') return false
  return tone('draft') === 'waiting'
    && tone('reported') === 'waiting'
    && tone('running') === 'active'
    && tone('confirmed') === 'active'
    && tone('dispatched') === 'active'
    && tone('closed') === 'ended'
    && tone('failed') === 'ended'
    && tone('interrupted') === 'ended'
    && tone('') === ''
    && tone(undefined) === ''
})())
check('三档语义都有落点样式', /dbutler-dot\[data-tone="waiting"\]/.test(SOURCE)
  && /dbutler-dot\[data-tone="active"\]/.test(SOURCE)
  && /dbutler-dot\[data-tone="ended"\]/.test(SOURCE))

// ── 7. 数据口径：不填 0、不编工单号 ─────────────────────────────────────

check('拿不到数据写「数据源未接入」', SOURCE.includes("'数据源未接入：'"))
check('灯柱标签来自端点原文，不自己拼工单号',
  SOURCE.includes('textOf(item.label)') && !SOURCE.includes("'任务 ' + runId"))
check('仪表盘不可得时写「不可得」+ 原因进 title',
  SOURCE.includes("cell.textContent = '不可得'") && SOURCE.includes('cell.title = textOf(metric.reason)'))
check('思维档位照抄端点给的 id，不硬编码 light/balanced/deep',
  !SOURCE.includes("'balanced'") && !SOURCE.includes("'deep'"))

// ── 8. 生命周期：卸载要能还原 ───────────────────────────────────────────

check('dispose 会停掉语音拾取', /function dispose\(\)[\s\S]{0,300}stopVoice\(\)/.test(SOURCE))
check('dispose 会还原宿主骨架与文字', /function dispose\(\)[\s\S]{0,900}restoreChrome\(\)/.test(SOURCE))

// 骨架轨道归宿主所有，插件一行都不写 —— 这是真机事故的防回退钉子。
// 2026-11-14：宿主 0.2.2-rc.3 的 AppFrame 是三条轨道（sidebarCol 占 1、centerCol 占 2、
// rightbarCol 占 3），而我们当时写死两轨 `minmax(0,1fr) minmax(0,0px)`。三轨容器被压成
// 两轨后，第 3 个子元素掉进隐式第二行（那行是 auto 高），中栏被挤成 0 高，整页只剩覆盖层
// 残影 —— 用户看到的是「除了右下角几个按钮，界面全空」。后来改成「数宿主轨道数再归零首轨」，
// 仍是在替宿主决定布局：首轨归零就是侧栏消失，工作区切换与原生设置入口一起没了。
// 现在的唯一正确做法是**不碰**：只改挡路元素的 display / visibility。
check('骨架轨道不许再被插件改写（列定义交还宿主）',
  !/gridTemplateColumns\s*=/.test(CODE_ONLY) && !/frameColumnsFor/.test(CODE_ONLY),
  '插件写一次列定义就把宿主的三轨压成自己想象的两轨：首轨归零 = 侧栏没了')
check('卡片互压有解冲突（placeCard 只避让输入区，两张卡贴底会互相压）',
  /function resolveCardCollisions\(rects, viewport, composer\)/.test(CODE_ONLY)
    && /function intersects\(a, b\)/.test(CODE_ONLY)
    && /resolveCardCollisions\(rects, viewport, composer\)/.test(CODE_ONLY),
  '真机上审计卡与时钟卡曾重叠 47px：单张算的时候看不见别人，必须算完全部再统一解')
check('解互压时每个候选落点都要重新避开输入区（否则会把 placeCard 的避让抵消掉）',
  /const hitsComposer = \(rect\) => Boolean\(zone\) && intersects\(rect, zone\)/.test(CODE_ONLY)
    && /if \(hitsComposer\(probe\)\) return true/.test(CODE_ONLY),
  '真机踩过：时钟被 placeCard 推到输入区下方，解互压时为躲审计卡又上移回输入区，避让白做')
check('自造浮层与右下四按钮已经拆干净（能力搬进原生设置页）',
  !/buildGear|buildPanel|buildGallery|buildAddButton|renderToolRow/.test(CODE_ONLY)
    && !/dbutler-gear|dbutler-tools|dbutler-panel|dbutler-gallery/.test(SOURCE)
    && !/onFloatingKeyDown|onFloatingPointerDown|panelOpen|galleryOpen/.test(CODE_ONLY),
  '同一批设置建了两遍、右下还挂着四颗按钮，用户要的是只有一套')

check('输入区量的是输入框本体，不是包住它的容器',
  /function composerRect\(\)/.test(CODE_ONLY)
    && /document\.querySelector\('\[contenteditable="true"\]\[role="textbox"\]'\)/.test(CODE_ONLY)
    && /candidate\.height <= base\.height \* 3/.test(CODE_ONLY),
  'hero 态的 _composerStack 把上方标题行也包进去，看板在右上角挡不着却被判成压住、整块被推走')

check('输入区矩形要先换成同口径再相交（composer 是 top/bottom/left/right，intersects 要 w/h）',
  /const zone = composer/.test(CODE_ONLY)
    && /w: composer\.right - composer\.left/.test(CODE_ONLY)
    && /h: composer\.bottom - composer\.top/.test(CODE_ONLY),
  '形状不一致时 b.w/b.h 是 undefined，NaN 比较一律返回相交，所有候选落点都被判成压住输入区')

check('桥请求带超时（没有它一次卡住的请求会把 loading 锁永久占住）',
  /const BRIDGE_TIMEOUT_MS = \d+/.test(CODE_ONLY)
    && /new AbortController\(\)/.test(CODE_ONLY)
    && /controller\.abort\(\)/.test(CODE_ONLY)
    && /signal: controller\.signal/.test(CODE_ONLY),
  '真机上工单卡永远停在「读取中…」就是这么来的：fetch 没超时，phase 停在 loading，后续刷新全被互斥锁挡掉')

check('loading 锁有寿命，过期就当作没占（宁可多发一次也不能永久卡住）',
  /function isLoading\(state\)/.test(CODE_ONLY)
    && /function markLoading\(state\)/.test(CODE_ONLY)
    && /Date\.now\(\) - \(state\.at \|\| 0\) < LOADING_LOCK_MS/.test(CODE_ONLY)
    && !/if \(boardState\.phase === 'loading'\) return/.test(CODE_ONLY),
  '只看相位不看时刻，一次没回来的请求会让界面永远卡在「读取中…」')

// 2026-11-16 用户投诉「顶栏没了，底栏也没了」之后，遮罩清单从 11 条收到 2 条。
// 上一版为了「主页只留鲸鱼」，把宿主壳整组藏了：首页标题组、预览版角标、空会话标题行、
// 权限切换器、输入卡下方状态行（上下文占用 / 速度 / 缓存命中 / token 累计）、正文态标题行
// （面包屑 + 右侧动作：预设选择、子代理数、智能体团队入口）、info 横幅、视图标签行。
// 代价是这个界面**唯一能读运行状态的地方**被一起藏了 —— 那不是「壳」，是状态与入口。
// 这组断言现在反过来钉：那批壳**不许再被藏**，清单里只准留下两条透明拖拽命中带；
// 同时钉住三条**永远不能碰**的：`_header` 是 darwin 唯一的窗口拖动区、
// `_overlayLayer` 承载全站弹窗、`_centerCol` 用来定位 root。
// 用 SOURCE 而不是 CODE_ONLY 抓这一段：CODE_ONLY 会整行滤掉注释，
// 而「为什么必须藏」恰恰写在注释里 —— 下面那条断言要数注释里的理由句。
const chromeBlock = (SOURCE.match(/const CHROME_HIDE = \[([\s\S]*?)\n    \]/) || [])[1] || ''
const chromeSelectors = [...chromeBlock.matchAll(/'\[class\*="(_[A-Za-z]+)"\]'/g)].map((m) => m[1])
for (const suffix of ['_dock', '_titleCluster', '_headerUtilities', '_notice', '_modes', '_tabs', '_headerBlank', '_titleGroup', '_previewBadge']) {
  check(`宿主顶栏底栏不许再被藏：${suffix}`, !chromeSelectors.includes(suffix),
    '这些不是挡卡片的壳，是读状态与进功能的入口（上下文占用 / 预设 / 子代理数 / 团队入口 / 视图标签 / 权限）')
}
check('遮罩清单只剩两条透明拖拽命中带（_handle 与 _widthHandle）',
  chromeSelectors.length === 2 && chromeSelectors.includes('_handle') && chromeSelectors.includes('_widthHandle'),
  '清单一旦重新变长，就意味着又有内容型的宿主壳被当成「壳」藏掉了')
check('遮罩清单每一条都写了「为什么必须藏」',
  chromeSelectors.length > 0 && (chromeBlock.match(/为什么必须藏/g) || []).length >= chromeSelectors.length,
  '没写清压住了哪块像素的条目，就是下一次「顶栏没了」的来源')
for (const suffix of ['_header', '_overlayLayer', '_centerCol']) {
  check(`不许隐藏 ${suffix}`, !chromeSelectors.includes(suffix),
    '_header 是窗口拖动区、_overlayLayer 承载全站弹窗、_centerCol 用来定位 root')
}
// 侧栏曾经用 visibility:hidden 占位 + 首轨归零补救，代价是把宿主的工作区切换与
// 原生设置入口一起藏了 —— 而「管家界面」这一节设置正是挂在原生设置页里的，
// 等于插件把自己的设置页藏了。工作区行（_heroWorkspaceRow）同理：那是切工作区的唯一入口。
check('侧栏与工作区行都不许再被藏（侧栏是工作区切换与原生设置入口）',
  !chromeSelectors.includes('_sidebarCol') && !chromeSelectors.includes('_heroWorkspaceRow'),
  '_sidebarCol 一藏，工作区切不了、插件自己的「管家界面」设置页也点不开')
// 写 style + MutationObserver(attributes) 的组合里，**只在值真的不同时才写**：
// 无条件写会「写 style → 触发观察者 → 再进 applyChrome → 再写」，2026-11-14 00:25
// 真机就是这样把 renderer 顶到 71% CPU、整页假死的。现在剩下的只有 display/visibility
// 这类字面值，比较前先核对当前值即可（不再需要 normalizeColumns 那套归一化）。
check('写 style 前先核对当前值（不做无条件写，否则观察者会把自己写成死循环）',
  /if \(element\.style\[prop\] !== value\) element\.style\[prop\] = value/.test(CODE_ONLY),
  '无条件写 style 会经 MutationObserver 回到 applyChrome，再写一次 —— 死循环')
check('dispose 会删掉 window.__DSH_BUTLER__', /function dispose\(\)[\s\S]{0,1200}delete window\.__DSH_BUTLER__/.test(SOURCE))
// 三处 setTimeout：一处是便签输入的 300ms debounce，另两处是桥请求的 8 秒中止器
// （callBridge 走 data 信封、callBridgeFlat 走扁平响应，两条读法各自的单次中止）。
// **都不是轮询**：定时轮询指的是「按固定周期反复触发」，这里三处都是「用户动作触发的单次延时」。
const delays = [...SOURCE.matchAll(/setTimeout\(/g)]
// 便签 debounce 从两处并成一处：时钟卡的便签模式与便签卡现在共用同一个 noteFace()，
// 同一份 300ms 落盘只该有一处代码。断言数量随之从 3 收到 2，但纪律没放松 ——
// 仍然是「唯一一处 debounce 必须是 300ms、唯一一处定时器必须是 8s 请求中止器」。
check('零定时轮询：setInterval 为 0，setTimeout 只有一处便签 debounce + 两处请求中止器',
  !SOURCE.includes('setInterval') && delays.length === 3
  && (SOURCE.match(/\}, 300\)/g) || []).length === 1
  && (SOURCE.match(/setTimeout\(\(\) => \{ controller\.abort\(\) \}, BRIDGE_TIMEOUT_MS\)/g) || []).length === 2,
  `setTimeout=${delays.length} 处：一处 300ms 便签 debounce + 两处 8s 请求中止器（data 信封与扁平响应各一）`)

// ── 8.5 灯柱语音态：跟随官方语音插件，不再自己申请麦克风 ─────────────────
//
// 上一版灯柱自己 getUserMedia + AudioContext，和宿主官方语音输入插件抢同一个麦克风；
// 系统只弹一次权限框，第二个请求可能拿到静音流 → 灯亮着但柱子对说话没反应。
// 这组断言钉住「不许回退成自备麦克风」以及反推公式本身。
check('灯柱只读官方容器的阶段，不自建 AnalyserNode',
  CODE_ONLY.includes("const OFFICIAL_VOICE_SELECTOR = '[data-voice-activity]'")
  && CODE_ONLY.includes("const OFFICIAL_RECORDING_PHASES = ['recording']")
  && /function officialVoiceNode\(\)[\s\S]{0,160}querySelector\(OFFICIAL_VOICE_SELECTOR\)/.test(CODE_ONLY),
  'README 里写过：两处同时申请，第二次可能拿到静音流')
check('自己申请麦克风那条路只留在 startVoiceOwn，且没有调用点',
  /function startVoiceOwn\(/.test(CODE_ONLY)
  && (CODE_ONLY.match(/getUserMedia\(\{ audio: true \}\)/g) || []).length === 1
  && !/startVoiceOwn\(\)/.test(CODE_ONLY.replace(/function startVoiceOwn\(\)/, ''))
  && /宿主没有官方语音插件/.test(SOURCE),
  '删了不好恢复，但当前一个调用点都不许有')
check('startVoice 走观察模式，不直接 getUserMedia',
  /async function startVoice\(\)[\s\S]{0,900}voice\.observer = true/.test(CODE_ONLY)
  && !/async function startVoice\(\)[\s\S]{0,900}getUserMedia/.test(CODE_ONLY))
// 官方把 level 映射成 lines 的半高（height = 1 + min(1, level*5)*17，y1 = 20 - height），
// 我们反着解。断言这条几何映射的三个端点值，防手滑改系数。
const voiceLevel = (() => {
  const match = SOURCE.match(/function officialVoiceLevel\(node\)[\s\S]*?\n    \}/)
  if (!match) return null
  try {
    // 原样把函数声明搬进沙箱，再显式 return 调用的结果（直接 return 函数表达式会拿到函数本身）
    return new Function('node', `${match[0]}\nreturn officialVoiceLevel(node)`)
  } catch (error) { return null }
})()
const fakeWave = (y1s) => ({ querySelectorAll: () => y1s.map((y1) => ({ getAttribute: (name) => (name === 'y1' ? String(y1) : null) })) })
check('从官方 y1 反推 level：静音 0、中点 0.1、顶点 0.2',
  typeof voiceLevel === 'function'
  && voiceLevel(fakeWave([19])) === 0
  && Math.abs(voiceLevel(fakeWave([10.5])) - 0.1) < 1e-9
  && Math.abs(voiceLevel(fakeWave([2])) - 0.2) < 1e-9
  && voiceLevel(fakeWave([])) === 0,
  'height = 20 - y1，level = (height - 1) / 17 / 5')
check('观察循环有 1200 帧收工上限，不无限空转',
  /voice\.observedFrames >= OFFICIAL_WAIT_FRAMES/.test(CODE_ONLY)
  && /没等到官方语音输入的录音状态，灯柱留在任务态/.test(SOURCE)
  && /const OFFICIAL_WAIT_FRAMES = 1200/.test(CODE_ONLY))
check('只有量化台阶或语音态变了才重画（不每帧重建 32 个节点）',
  /Math\.round\(voice\.level \* 32\)/.test(CODE_ONLY)
  && /if \(step === voicePaintedStep && !activeChanged\) return/.test(CODE_ONLY))
check('停止跟随会清掉 observer 与等待计数',
  /voice\.observer = false/.test(CODE_ONLY) && /voice\.observedFrames = 0/.test(CODE_ONLY))

// 灯柱静息态：没有任务跑的时候不许把整条细条藏掉。
// 藏掉等于这条不存在 —— 用户既不知道它是什么，也不知道它在等任务；
// 早先 lampbar 默认还关着，两条叠在一起等于永远看不见这盏灯。
// 柱高原先钉的是 3px。真机上 3px 在 2 倍屏只有 6 个物理像素，再乘 opacity .22
// 与深底几乎同色（实测亮度差 <5 级）—— 「灯柱显示不出来」就是这么来的：画了，看不见。
// 现在钉的是「≥6px」。断言写成数值解析而不是字面量，改高度时不必再改测试，
// 但下限是硬的：谁把它调回 3px 一定红。
const restingBarHeight = (SOURCE.match(/const RESTING_BAR_HEIGHT = '(\d+)px'/) || [])[1]
check('没有任务时画静息态（低亮度空柱 + 一句说明），不是整条 return',
  !/if \(runs\.length === 0\) return/.test(CODE_ONLY)
  && /const drawResting = \(caption\) => \{[\s\S]{0,400}strip\.dataset\.resting = 'true'/.test(CODE_ONLY)
  && /if \(runs\.length === 0\) \{\s*drawResting\('现在没有在跑的任务'\)/.test(CODE_ONLY)
  && CODE_ONLY.includes('bar.style.height = RESTING_BAR_HEIGHT'),
  '静息态与任务态列宽位置一致，只有亮度和高度不同')
check('静息态柱高 ≥6px（3px 在 2 倍屏上等于没画：实测与背景亮度差 <5 级）',
  Number(restingBarHeight) >= 6,
  'RESTING_BAR_HEIGHT=' + String(restingBarHeight) + 'px')
check('静息态亮度 ≥.35（只有高度不够，还得有形）',
  /\.dbutler-strip\[data-resting="true"\] \.dbutler-lamp-bar\{background:var\(--dsh-text-muted\);opacity:\.(3[5-9]|[4-9]\d)/.test(SOURCE),
  '低亮度不等于看不见：柱子要有高度和不透明度')
// 原先这里还断言「有一條 bottom 底线」，那条底线满宽贯穿整条细条，
// 真机上就是用户说的「贴着边，且有一条明显的线」。设计改了，断言跟着改：
// 现在要求静息态居中，且不再给整条画贯穿底线。
check('静息态居中，不再给整条画贯穿底线',
  /\.dbutler-strip\[data-resting="true"\]\{flex-direction:column;align-items:center/.test(SOURCE)
  && !/\.dbutler-strip\[data-resting="true"\][^{]*\{[^}]*border-(top|bottom):/.test(SOURCE),
  '静息态内容居中；贯穿底线上屏是一条贴着边的长线')
check('还没拿到速率时也画静息态（细条不会先空一下再冒出来）',
  /if \(rateState\.phase !== 'ready'\) \{\s*drawResting\('正在看有没有任务在跑…'\)/.test(CODE_ONLY))
check('静息态每次重画先清掉标记（切回任务态不残留）',
  /strip\.textContent = ''[\s\S]{0,80}delete strip\.dataset\.resting/.test(CODE_ONLY))

// 灯柱落位（第 7 批）：早先靠 CSS 的 bottom:12px 硬贴容器底，容器底就是会话框那一行，
// 所以它压在输入框与会话框上。现在挂到「量出来的输入区顶边」之上，关掉开关时整条不出现。
// 这两条钉的是「位置来自测量、开关来自 state.lampbar」—— 改回硬贴底或改回只看界面里有没有卡就红。
check('灯柱挂输入区上沿（不再是 CSS 贴底），且用 top 定位后清掉 bottom',
  /function placeLampStrip\(composer\)/.test(CODE_ONLY)
  && /composer\.top - LAMP_GAP - LAMP_HEIGHT/.test(CODE_ONLY)
  && /strip\.style\.bottom = 'auto'/.test(CODE_ONLY),
  '位置来自 measureComposer 的实测值；残留 bottom:12px 会把元素拉成上下都贴')
check('灯柱开关只看 state.lampbar：关掉时整条不出现（不是「界面上有没有这张卡」）',
  /strip\.hidden = state\.lampbar !== true/.test(CODE_ONLY)
  && /if \(!strip \|\| strip\.hidden\) return/.test(CODE_ONLY),
  '开开关在设置里；判据不能跟着 widgets 列表走')
check('layoutAll 里先量输入区再摆灯柱（顺序反了就用的是上一帧的旧矩形）',
  /const composer = measureComposer\(overlay\.getBoundingClientRect\(\)\)[\s\S]{0,400}placeLampStrip\(composer\)/.test(CODE_ONLY),
  '宿主重排时跟着重排靠的就是这条链')

// ── 8.6 骨架实测信标：一条能分开「没建」与「建了看不见」 ─────────────────
//
// 背景：apply 末尾原来只有一条 `phase:'applied'`，而它发在骨架段之前 ——
// 它只证明「apply 进了 mountSlots、槽注册上了」，界面一张卡都没有时它照样报
// registered:5，真机排查被它带偏过很久（真因是 render() 里未声明的 eventState）。
// 现在骨架段跑完之后必须再发一条，带实测字段；下面钉住字段名，动了就红。
// 它是箭头函数，bodyOf() 只认 `function name(` 声明，这里单独切一段。
const SNAPSHOT_HEAD = SOURCE.indexOf('const skeletonSnapshot = () => {')
const SNAPSHOT = SNAPSHOT_HEAD < 0 ? '' : SOURCE.slice(SNAPSHOT_HEAD, SNAPSHOT_HEAD + 3000)
check('骨架实测快照存在（箭头函数，便于挂在 apply 末尾）', SNAPSHOT !== '')
for (const field of ['rootInDom', 'rootChildren', 'cards', 'cardsInDoc', 'hiddenJoined', 'stripHidden', 'stages', 'failed']) {
  check(`骨架信标带 ${field} 实测字段`, SNAPSHOT.includes(field + ':'), '缺了就无法区分「没建」与「建了看不见」')
}
check('骨架信标发在全部 step 之后（applied 那条在骨架之前，不能当渲染凭据）',
  /step\('挂小组件 API'[\s\S]{0,400}beacon\(\{ phase: 'applied'[\s\S]{0,120}extra: skeletonSnapshot\(\)/.test(SOURCE),
  '顺序反了就等于回到「注册成功 = 渲染成功」的老误判')
check('骨架信标自己不许抛（快照挂了比没快照更糟）',
  /const skeletonSnapshot = \(\) => \{\s*try \{/.test(SOURCE))

// ── 9. 挂槽：四条都要有，且都包了 guard ─────────────────────────────────

for (const slot of ['shell.overlay', 'conversation.hero.brand.mark', 'conversation.input.right', 'settings.section']) {
  check(`挂了 ${slot}`, SOURCE.includes(`name: '${slot}'`))
}
check('挂槽失败只 warn 不抛（一个挂件失败不连累插件）', SOURCE.includes("console.warn('[dsh-butler] '"))

// ── 10. 卡片骨架：无头 + 顶部 grip + 右键菜单 ───────────────────────────
//
// 卡头那一行是旧版唯一的调整入口（款式下拉 / 刷新 / 关闭），它同时把时钟和便签
// 挤在一行字下面：时钟卡里的表盘因此永远差一截才铺满。现在整块头拆掉，调整动作
// 全搬进右键菜单，卡片只剩 body，时钟与便签直接吃满整张卡。

const CARD = bodyOf('buildCard')
const MENU = bodyOf('openMenu')
check('卡片没有头：整批卡头类名在源码里不再出现',
  !/dbutler-head|dbutler-title|dbutler-grow|dbutler-actions|dbutler-close|dbutler-act\b|dbutler-select/.test(CODE_ONLY),
  '卡头、款式下拉、右上动作区三件套一并拆掉，不留死 CSS')
check('buildCard 只装 body / 角标 / grip / 缩放角',
  CARD !== '' && !CARD.includes('dbutler-head') && CARD.includes("'dbutler-grip'")
    && CARD.includes("'dbutler-resize'") && /attachDrag\(card, grip, spec\)/.test(CARD)
    && /attachResize\(card, handle, spec\)/.test(CARD),
  '拖拽把手从卡头那条换成贴顶 12px 的透明抓取条')
check('右键菜单从卡上开，且是 root 里的单例（不在卡里，才不会被 overflow 裁掉）',
  /card\.addEventListener\('contextmenu'/.test(CARD) && /openMenu\(event, spec\)/.test(CARD)
    && /menu\.setAttribute\('role', 'menu'\)/.test(MENU) && /overlay\.appendChild\(menu\)/.test(MENU)
    && MENU.includes('dbutler-menu'),
  '六组动作：款式 / 放到 / 大小 / 刷新 / 置顶 / 移除')
// 第 6 版把卡片改成自由拖动（ox/oy 是绝对坐标），「放到」四角与「置顶」两组的语义
// 都随之下线：位置由拖拽决定，层级由 z-index 顺序决定，菜单里留着一个「挪到某个角」
// 只会把用户刚拖好的卡弹回去。所以这条从「六组」改成「四组」，并补反向断言钉住
// 那两个动作不许被改回来 —— 删功能不钉反向，下次谁写回来都没人知道。
check('菜单四组都在：款式 · 大小三档 · 刷新 · 移除',
  MENU.includes("menuLabel('款式')") && MENU.includes("menuLabel('大小')")
    && MENU.includes("menuItem('刷新'") && MENU.includes("menuItem('移除'")
    && !MENU.includes("menuLabel('放到')") && !MENU.includes("menuItem('置顶'"),
  '刷新只在有数据源时出现；移除标 danger、排在最后')
// 注意别用 includes('moveWidget')：removeWidget 里含这三个字母组合，会误判成还在。
// 只钉「有没有这个函数声明」。
check('「放到四角」与「置顶」都已下线，不许改回来',
  !CODE_ONLY.includes('ANCHOR_LABELS')
    && !/function moveWidget\(/.test(CODE_ONLY) && !/function raiseWidget\(/.test(CODE_ONLY)
    && !/\['tl', 'tr', 'bl', 'br'\]/.test(MENU)
    && !MENU.includes("'放到'") && !MENU.includes("'置顶'"),
  '位置只由拖拽决定，层级只由 DOM 顺序决定；两组动作连同实现一起删净，不留死代码')
check('大小三档：小 = 0.72 倍、中 = 出厂尺寸、大 = 1.45 倍，都夹在下限之上',
  /Math\.round\(factory\.w \* 0\.72\)/.test(MENU) && /Math\.round\(factory\.w \* 1\.45\)/.test(MENU)
    && /SIZE_OF_TYPE\[typeOfSpec\(spec\)\]/.test(MENU)
    && /spec\.w = Math\.max\(MIN_W, w\)/.test(MENU) && /spec\.h = Math\.max\(MIN_H, h\)/.test(MENU),
  '「中」就是注册表里的出厂尺寸，不是另一套魔法数')
// 「置顶 = 挪到集合末尾」这条断言随功能一起删掉了（不是改成能过）：raiseWidget 已经
// 删净，它的墓碑是上面那条反向断言里的 !CODE_ONLY.includes('raiseWidget')。
check('菜单能键盘走：打开聚焦首项，上下移动，Escape 关并把焦点还给卡',
  /items\[0\]\.focus\(\)/.test(MENU) && /menuEvent\.key === 'ArrowDown'/.test(MENU)
    && /menuEvent\.key === 'ArrowUp'/.test(MENU) && /menuEvent\.key === 'Escape'/.test(MENU)
    && /cards\.get\(spec\.key\)[\s\S]{0,80}card\.focus\(\)/.test(MENU),
  '右键菜单没有 Tab 序列，键盘必须能进出')
check('点外面 / 滚动 / 改窗口大小都会关菜单',
  /document\.addEventListener\('mousedown', onMenuOutside, true\)/.test(MENU)
    && /window\.addEventListener\('resize', closeMenu\)/.test(MENU)
    && /window\.addEventListener\('scroll', closeMenu, true\)/.test(MENU),
  '捕获段注册、closeMenu 里逐个摘掉；render() 开头也会先收')
check('菜单越界翻方向，不出屏',
  /if \(left \+ menuBox\.width > box\.width\) left = Math\.max\(0, left - menuBox\.width\)/.test(MENU)
    && /if \(top \+ menuBox\.height > box\.height\) top = Math\.max\(0, top - menuBox\.height\)/.test(MENU),
  '右下角右键时菜单向左上翻')
check('事件通道断线改走圆点的 dataset.down，不再往卡头写一句话',
  !/textContent/.test(bodyOf('updateEventBadge'))
    && /badge\.dataset\.down = 'true'/.test(bodyOf('updateEventBadge'))
    && /badge\.removeAttribute\('data-down'\)/.test(bodyOf('updateEventBadge'))
    && CARD.includes("badge.dataset.eventBadge = '1'"),
  '卡头没了，那句「事件通道断开，改用手动刷新」没有落点 —— 改成右上角 8px 圆点')
check('缩放角与菜单的样式都落在同一张表里，且不常驻',
  /\.dbutler-resize\{position:absolute/.test(SOURCE)
    && /opacity:0;transition:opacity \.15s;\}/.test(SOURCE)
    && /\.dbutler-card:hover \.dbutler-resize/.test(SOURCE)
    && /\.dbutler-card:focus-within \.dbutler-resize/.test(SOURCE)
    && /\.dbutler-menu\{/.test(SOURCE) && /\.dbutler-menu-item\{/.test(SOURCE)
    && /\.dbutler-menu-sep\{/.test(SOURCE) && /\.dbutler-menu-label\{/.test(SOURCE),
  '悬停/聚焦才浮出缩放角；菜单 9px 圆角、30px 行高、180px 起宽')

// ── 11. 管家设置页（settings.section，本插件唯一的设置真源）─────────────
//
// 自造的齿轮浮层与「＋」画廊已经拆掉：同一批设置只在宿主设置页里建一套。
// 组件开关、加第二个同类型、灯柱、重置布局、清空便签、麦克风都必须在那一页上。

/** 从源码里切出一个顶层函数的花括号区间：取第一层的深度归零处，不做贪心匹配。 */
function bodyOf(name) {
  const head = SOURCE.indexOf('function ' + name + '(')
  if (head < 0) return ''
  const open = SOURCE.indexOf('{', head)
  let depth = 0
  for (let index = open; index < SOURCE.length; index += 1) {
    if (SOURCE[index] === '{') depth += 1
    else if (SOURCE[index] === '}') {
      depth -= 1
      if (depth === 0) return SOURCE.slice(open, index + 1)
    }
  }
  return ''
}

const SETTINGS = bodyOf('SettingsPage')

check('设置页：分段标题在（管家界面 / 小组件）',
  SETTINGS.includes('dbw-set-title') && SETTINGS.includes("'管家界面'")
    && SETTINGS.includes('dbw-set-section') && SETTINGS.includes("'小组件'")
    && SETTINGS.includes('dbw-set-row') && SETTINGS.includes('dbw-set-k'),
  '标题、分段、行三件套都挂在宿主 settings.section 里')
check('设置页：每个小组件行都有开关与「＋」（同一类型可开多个）',
  /Object\.keys\(WIDGET_TYPES\)\.map/.test(SETTINGS)
    && /toggle\(on, \(next\) =>/.test(SETTINGS) && SETTINGS.includes("h('button', {")
    && SETTINGS.includes('＋') && /addBuiltin\(type\)/.test(SETTINGS)
    && /removeWidget\(spec\.key\)/.test(SETTINGS),
  '开关只管有没有开着，右边的＋再要一张')
check('设置页：灯柱开关 / 重置布局 / 清空便签 / 麦克风都在',
  SETTINGS.includes("row('灯柱'") && SETTINGS.includes("row('布局'") && SETTINGS.includes("row('便签'")
    && SETTINGS.includes("row('麦克风'") && /startVoice\(\)/.test(SETTINGS)
    && /resetLayout\(\)/.test(SETTINGS) && /saveNotes\(''\)/.test(SETTINGS),
  '这四件事原来分散在浮层面板与右下按钮里，现在只在这一页')
check('设置页：清空便签不再去刷时钟卡（时钟已没有便签）',
  !/renderAllOfType\('clock'\)/.test(SETTINGS) && /renderAllOfType\('notes'\)/.test(SETTINGS),
  '便签只剩独立的 notes 卡')
check('设置页：没有危险动作就不做二次确认（原生设置页不做批量破坏）',
  !/window\.confirm/.test(SOURCE) && !/\bconfirm\('["`]/.test(SOURCE),
  '原生弹窗打断键盘流，也跟不上宿主主题')

check('焦点环统一 2px 描边 + offset 2px，没有残留 3px/4px',
  (SOURCE.match(/outline:2px solid var\(--dsh-focus\);outline-offset:2px;/g) || []).length >= 2
    && !/outline:3px/.test(SOURCE) && !/outline-offset:4px/.test(SOURCE),
  '两处：全局 :focus-visible 与宿主 slot 里的 .dbw-switch')
check('间距档只有 --dsh-sp-1..4，字号档只有 11/12/13/15/17/20',
  [...SOURCE.matchAll(/--dsh-sp-([0-9]):/g)].every((m) => Number(m[1]) >= 1 && Number(m[1]) <= 4)
    && /--dsh-sp-1:8px;--dsh-sp-2:12px;--dsh-sp-3:16px;--dsh-sp-4:20px;/.test(SOURCE)
    && [...SOURCE.matchAll(/--dsh-font-([0-9]+):/g)]
      .every((m) => [11, 12, 13, 15, 17, 20].includes(Number(m[1]))),
  '间距 8/12/16/20，字号 11/12/13/15/17/20（都是调色板里先声明、按需取用的档）')
// ── 12. 派活默认（渠道 / 模型 / 思考档位）：写的是宿主 settings.json ───────
//
// 这三个值真正要它的是 launcher 建子会话那一刻，那时代码在宿主进程里 —— 所以只认
// /settings 那条桥，不碰 localStorage；也只有端回 saved:true 才算存下。

check('派活默认：读走 /settings 的 settings.defaultModel',
  /callBridge\('settings', \{\}\)/.test(bodyOf('refreshSettings'))
    && /data\.settings\.defaultModel/.test(bodyOf('refreshSettings')),
  '读的是宿主设置里那一份，不是界面状态')
check('派活默认：写走 callBridge(\'settings\', { defaultModel })，且只认 saved === true',
  /callBridge\('settings', \{ defaultModel: sent \}\)/.test(bodyOf('saveSettingsPick'))
    && /data\.saved === true/.test(bodyOf('saveSettingsPick'))
    && /没存下来/.test(bodyOf('saveSettingsPick')),
  '端没说存成功就如实报失败，不假装写进去了')
check('派活默认：换渠道清模型与档位，换模型清档位',
  /settingsPick = \{ provider: value, model: '', reasoningEffort: '' \}/.test(SETTINGS)
    && /reasoningEffort: ''/.test(SETTINGS)
    && /modelsMissing/.test(SETTINGS),
  '旧渠道的模型 id 在新渠道里没意义；档位是模型自己的表')
check('派活默认：渠道枚举失败如实画 unavailable，不写「可选 0 个渠道」',
  SETTINGS.includes('available.unavailable') && SETTINGS.includes("'重新加载'")
    && /refreshPolicy\(\)/.test(SETTINGS) && !SOURCE.includes('可选 0 个渠道')
    && !/可选 0/.test(SOURCE),
  '没配上渠道是一种状态，不是「0 个可选」这种数字')
check('派活默认：三行下拉 + 保存条 + 状态行都在设置页',
  SETTINGS.includes("row('渠道'") && SETTINGS.includes("row('模型'")
    && SETTINGS.includes("row('思考档位'") && SETTINGS.includes('dbw-set-select')
    && /saveSettingsPick\(\)/.test(SETTINGS) && SETTINGS.includes('dbw-set-status'),
  '选择落在下拉里，结果落在状态行上')

// ── 12b. 按这份默认开一个会话：那三条下拉总得真的被用一次 ────────────────
//
// 存默认解决的是「派活那一刻没人能点下拉」，但设置页上如果只有存没有用，用户仍
// 不知道这份默认到底会建出什么样的会话。这个按钮就是把同一份默认送进 /session 的那一步。
// 档位一律原样递：空串照带（端 EFFORT_TO_HOST 第一条就是 ''，语义同继承宿主），
// 客户端不许自己补一个 default —— 否则面板写「跟随宿主」、建出来的却是别的档。

const OPEN_SESSION = bodyOf('openButlerSession')

check('开会话：走 callBridge(\'session\', …)，档位原地取自 settingsPick.reasoningEffort',
  /callBridge\('session', body\)/.test(OPEN_SESSION)
    && /effort: settingsPick\.reasoningEffort/.test(OPEN_SESSION),
  '空串照带，不在客户端补档位')
check('开会话：客户端不另立档位词汇表（换算只在 src/session/launcher.js）',
  OPEN_SESSION !== '' && !/'(medium|high|low|max|minimal|inherited)'/.test(OPEN_SESSION)
    && !/\bmedium\b/.test(OPEN_SESSION),
  '同一份默认不许有两种说法')
check('开会话：空串照带，不拿 || / ?? 兜一个默认档',
  /const body = \{ effort: settingsPick\.reasoningEffort \}/.test(OPEN_SESSION)
    && !/reasoningEffort \|\|/.test(OPEN_SESSION) && !/reasoningEffort \?\?/.test(OPEN_SESSION),
  '空串就是「继承宿主」，补一个默认档会和面板上写的那句对不上')
check('开会话：有档位时原样带出（不 trim、不改大小写、不顺手改设置里的值）',
  !/settingsPick\s*=\s*\{/.test(OPEN_SESSION) && !/\.trim\(\)/.test(OPEN_SESSION)
    && !/toLowerCase\(\)|toUpperCase\(\)/.test(OPEN_SESSION)
    && /\{ effort: settingsPick\.reasoningEffort \}/.test(OPEN_SESSION),
  '客户端只搬运，不解释这个字符串')
check('开会话：失败有可见反馈、不 throw（不拖垮存默认 / 重读设置）',
  /saveNotice = notice/.test(OPEN_SESSION) && /ok: false/.test(OPEN_SESSION)
    && /catch \(error\)/.test(OPEN_SESSION) && /没开成会话/.test(OPEN_SESSION)
    && !/\bthrow\b/.test(OPEN_SESSION),
  '写进 dispatch-status 那一行，不 alert')
check('开会话：单飞，连点不建两个会话',
  /if \(openingSession\) return null/.test(OPEN_SESSION)
    && /openingSession = false/.test(OPEN_SESSION),
  '同一趟只放行一个')
check('开会话：成功文案带上是哪一个会话（端的 sessionId，不在这里编）',
  /const which = textOf\(data\.sessionId\)/.test(OPEN_SESSION)
    && /'：' \+ which/.test(OPEN_SESSION),
  '点了按钮总得知道建出来的是哪一个')
check('设置页：有按钮真的调用它（否则那三条下拉没有使用口）',
  SETTINGS.includes("row('开一个会话'") && /openButlerSession\(\)/.test(SETTINGS),
  '按钮挂在「派活默认」下一行，结果落同一行状态位')

// ── 13. 启动时收起一次宿主侧栏（第6批C）────────────────────────────────
//
// 这条路径的价值全在「只做一次」与「先看状态再动手」两件事上：
// 每次重挂客户端插件都切一次 = 用户按 ⌘B 打开又给收回去，那不是「默认收起」而是「不许打开」；
// 不看状态就 toggle = 侧栏本来就收着时反而把它打开，正好是反效果。
const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'))
const declaredInject = (pkg.dsh && pkg.dsh.client && pkg.dsh.client.inject) || []
check('cordis export inject 只声明 slots（写别的会让 fiber 停在等待激活，apply 永不执行）',
  first.plugin !== null && Array.isArray(first.plugin.inject)
    && first.plugin.inject.length === 1 && first.plugin.inject[0] === 'slots',
  'inject=' + (first.plugin ? JSON.stringify(first.plugin.inject) : '') + '；包清单 ' + declaredInject.length + ' 条')

const sidebarOnce = bodyOf('ensureSidebarCollapsedOnce')
check('侧栏只收一次：先读 data-sidebar-collapsed 再调 toggleSidebar，一次性标记落 sessionStorage',
  sidebarOnce !== ''
    && sidebarOnce.includes('SIDEBAR_ONCE_KEY')
    && sidebarOnce.indexOf("store.getItem(SIDEBAR_ONCE_KEY) === '1'") > 0
    && sidebarOnce.indexOf('sidebarCollapsedNow()') >= 0
    && sidebarOnce.indexOf('sidebarCollapsedNow()') < sidebarOnce.indexOf('toggleSidebar()')
    && /store\.setItem\(SIDEBAR_ONCE_KEY, '1'\)/.test(sidebarOnce),
  '已收起就只置标记、不 toggle；状态判完才动宿主服务')

check('侧栏不许再被藏：没有任何对 _sidebarCol 写 visibility/display 的代码',
  !/_sidebarCol[\s\S]{0,80}style\.(visibility|display)/.test(SOURCE)
    && !/style\.(visibility|display)[\s\S]{0,80}_sidebarCol/.test(SOURCE),
  '收起是宿主的事，插件只调一次服务；写样式会跟宿主抢同一份布局')

// 侧栏收起是插件施加给宿主的唯一一个**不由 framePatches 管**的副作用，restoreChrome() 覆盖不到，
// 所以必须自己记账、自己还原：热卸 / 停用插件之后侧栏不能永远停在我们收起的那一格。
const sidebarRestore = bodyOf('restoreSidebarCollapsedByUs')
check('侧栏收起要记账：只有 toggleSidebar() 真的调成功了才置位',
  sidebarOnce.indexOf('layout.toggleSidebar()') >= 0
    && sidebarOnce.indexOf('sidebarCollapsedByUs = true') > sidebarOnce.indexOf('layout.toggleSidebar()'),
  '置位写在 toggle 之后；toggle 抛错就进 catch，不会留下假标记')

check('宿主本来就收着的那条分支不许置位（那是用户的收，不是我们的）',
  (() => {
    const head = sidebarOnce.indexOf('if (sidebarCollapsedNow()) {')
    const tail = sidebarOnce.indexOf("const layout = serviceOf('layout')")
    if (head < 0 || tail <= head) return false
    return sidebarOnce.slice(head, tail).indexOf('sidebarCollapsedByUs') === -1
  })(),
  '已收起分支只写 sessionStorage 一次性标记就 return')

check('dispose 会把我们收起的侧栏展开回去',
  bodyOf('dispose').indexOf('restoreSidebarCollapsedByUs()') >= 0
    && /function dispose\(\)[\s\S]{0,1200}restoreSidebarCollapsedByUs\(\)/.test(SOURCE),
  '卸载还原两件事：framePatches 走 restoreChrome()，侧栏走这条')

check('侧栏还原排在 hostCtx 清空之前（layout 服务是从 hostCtx 上取的）',
  (() => {
    const body = bodyOf('dispose')
    const restore = body.indexOf('restoreSidebarCollapsedByUs()')
    const clear = body.indexOf('hostCtx = null')
    return restore >= 0 && clear >= 0 && restore < clear
  })(),
  '排在后面就只剩一句「宿主没有 layout 服务」的 warn，等于没还原')

check('展开只在「我们收的 + 现在还收着」时做一次，不加重试也不加定时器',
  sidebarRestore !== ''
    && sidebarRestore.indexOf('if (sidebarCollapsedByUs !== true) return') >= 0
    && sidebarRestore.indexOf('sidebarCollapsedNow()') >= 0
    && sidebarRestore.indexOf('toggleSidebar()') >= 0
    && sidebarRestore.indexOf('sidebarCollapsedNow()') < sidebarRestore.indexOf("serviceOf('layout')")
    && !/setTimeout|setInterval|MutationObserver|requestAnimationFrame/.test(sidebarRestore),
  '用户自己已按 ⌘B 打开时不碰；服务缺失或抛错只 warn 一次')

// ── 14. 语音朗读（浏览器侧）──────────────────────────────────────────────
//
// 这一层只断言三件事：合成怎么要、声音怎么放、兜底怎么走。
// 真机出声（浏览器自动播放策略、蓝牙输出、系统语音有没有装中文嗓子）不在这里。

const ref = bodyOf('refreshSpeech')
const say = bodyOf('sayText')
const play = bodyOf('playNextSpeech')
const stop = bodyOf('stopSpeech')
const local = bodyOf('speakLocal')
const autoStart = bodyOf('startAutoRead')
const autoStop = bodyOf('stopAutoRead')
const latest = bodyOf('maybeReadLatest')
const saveSpeechBody = bodyOf('saveSpeech')

check('语音：能力快照走 callBridge，合成自己带 45 秒超时、不走桥',
  ref.includes("callBridge('speech-capabilities'") && ref.includes("speechState.phase = 'ready'")
    && say.includes('AbortSignal.timeout(SPEECH_TIMEOUT_MS)')
    && !say.includes("callBridge('speech")
    && /const SPEECH_TIMEOUT_MS = 45000/.test(SOURCE),
  '桥那 8 秒是为只读快照定的，一段长文合成常常十几秒，用桥等于每次判超时')

check('语音：一段音频一个对象地址，创建与释放各一处',
  (SOURCE.match(/URL\.createObjectURL\(/g) || []).length === 1
    && (SOURCE.match(/URL\.revokeObjectURL\(/g) || []).length === 1
    && play.includes('releaseSpeechUrl(url)') && stop.includes('releaseSpeechUrl(audio.src)')
    && (play.match(/releaseSpeechUrl\(/g) || []).length === 1,
  '三个出口（播完 / 出错 / 起不来）都汇到同一个 done()，掐断时自己那一份当场放掉')

check('语音：云端没出声就退回系统语音，不留哑火',
  say.includes('speakLocal(spoken)') && say.includes('!speechConfigured()')
    && say.includes('res.ok') && say.includes('res.blob()')
    && local.includes('window.speechSynthesis') && local.includes('window.SpeechSynthesisUtterance')
    && local.includes("'zh-CN'")
    && local.includes('announce('),
  '没配密钥、超时、回包非 2xx、blob 读不出，四条路都落到同一句系统语音')

check('语音：自动朗读盯 [data-chat-running] 消失，判完就拆观察器',
  autoStart.includes("attributeFilter: ['data-chat-running']")
    && autoStart.includes('queueMicrotask(') && autoStart.includes('autoReadObserver = new MutationObserver')
    && autoStop.includes('autoReadObserver.disconnect()') && autoStop.includes('autoReadObserver = null')
    && latest.includes("document.querySelector('[data-chat-running]')")
    && latest.includes('speechArmed = true')
    && latest.includes('[data-chat-flow-kind="assistant"]'),
  '「有新文字」在流式输出时每帧都成立，会把一段话念成几十段；判据只能是那一轮跑完')

check('语音：本文件没有新增任何定时器',
  (SOURCE.match(/setInterval\(/g) || []).length === 0
    && (SOURCE.match(/setTimeout\(/g) || []).length === 3
    && !/window\.setTimeout/.test(SOURCE),
  '队列靠 onended/onerror 推进，自动朗读靠 MutationObserver，防重靠时间戳比较；三处 setTimeout 全是便签 debounce 与桥中止器')

check('语音：设置页有语音朗读 / 自动朗读 / 音色 / 试听四行',
  SETTINGS.includes("row('语音朗读'") && SETTINGS.includes("row('自动朗读'")
    && SETTINGS.includes("row('音色'") && SETTINGS.includes("row('试听'")
    && SETTINGS.includes("row('语速'") && SETTINGS.includes("row('音量'")
    && SETTINGS.includes("row('朗读风格'") && SETTINGS.includes("row('小米密钥'")
    && SETTINGS.includes("'语音朗读'"),
  '这八行都在「管家界面」里，用的是现成的 row / toggle / selectBox')

check('语音：密钥框是 password 且界面永不回显已存的密钥',
  SETTINGS.includes("type: 'password'") && SETTINGS.includes("'小米密钥'")
    && /saveSpeech\(\{ apiKey: key \}\)/.test(SETTINGS)
    && /saveSpeech\(\{ clearApiKey: true \}\)/.test(SETTINGS)
    && !/speechSettings\.apiKey/.test(SOURCE)
    && !/value: .*apiKey/.test(SOURCE),
  '端上只有 hasApiKey 布尔；输入框的 value 是本地草稿，存下就抹掉')

check('语音：写设置只认 saved === true，失败如实报',
  saveSpeechBody.includes("data.saved !== true") && saveSpeechBody.includes('speechNotice = { ok: false')
    && saveSpeechBody.includes("callBridge('settings', { speech: patch })"),
  '界面先跳、盘没写上是用户最难受的一种失败；这里端不说存成功就当没存')

// ── 15. 看板「取消」的行内二次确认 ───────────────────────────────────────
//
// 说明书（src/core/guide.js 与 docs/使用说明.md）对用户承诺「会停掉活的那颗要点
// 两次」。这条承诺曾经是假的：ADVANCE_ACTIONS 里「取消」和「确认」一样一点就走。
// 手滑停掉一个正在跑的任务代价太大，所以这里既有实现也有断言，两头都不许单飞。
const BOARD_ITEM = bodyOf('boardItem')

check('看板「取消」要点两次：先换成「确定？」并标记 armed，再点才真执行',
  BOARD_ITEM.includes("to === 'cancelled' && armedBtn !== btn")
    && BOARD_ITEM.includes("btn.textContent = '确定？'")
    && BOARD_ITEM.includes("btn.dataset.armed = 'true'"),
  '说明书对用户承诺过这条；一点就停掉正在跑的任务是真实的踩坑路径')

check('只有「取消」被武装，「确认 / 收工 / 接着干」仍是一次点到底',
  /if \(to !== 'cancelled'\) btn\.dataset\.tone = 'accent'/.test(BOARD_ITEM)
    && (BOARD_ITEM.match(/to === 'cancelled' && armedBtn !== btn/g) || []).length === 1,
  '把推进也改成两次确认会让每次派活都多点一下，那是拿主路径给边缘风险买单')

check('武装状态会被清掉：推进时、展开详情时都不留一颗半举着的「确定？」',
  /function disarm\(\)/.test(BOARD_ITEM)
    && /async function advance\(to, label\) \{\s*if \(key === ''\) return\s*disarm\(\)/.test(BOARD_ITEM)
    && /function flip\(\) \{\s*if \(key === ''\) return\s*disarm\(\)/.test(BOARD_ITEM),
  '不在两个出口复位，按钮会永远显示「确定？」，第二次点击的语义就不确定了')

check('原文案存在 dataset.label 里（换字之后还得能换回来）',
  BOARD_ITEM.includes('btn.dataset.label = label')
    && /armedBtn\.textContent = textOf\(armedBtn\.dataset\.label\)/.test(BOARD_ITEM),
  '只存「上一次点过」而不存原文案，复位时就只能硬编码一串字符串，改文案必忘')

check('武装态有样式（看板按钮不吃 .dbw-btn 的那条规则）',
  CODE_ONLY.includes('.dbutler-btn[data-armed="true"]'),
  '看板按钮用的是 .dbutler-btn，只加 data-armed 而没有对应 CSS 就是点了没有任何视觉反馈')

// ── 16. 看板卡底「下一张」：一次点击就把工单推进到下一状态 ───────────────
//
// 闭环的最后一公里曾经断在这里：卡底只有一行只读的「谁判断 / 谁执行」，
// 要推进得先在下面几十行里找到那一张、再展开、再点。而 attentionBudget.interrupt
// 在真机上几乎恒为 null（工单没有工具白名单就够不上「值得打断」），所以卡底不能
// 只认 interrupt —— 它必须能退到第一张还推得动的活单，否则这块在最常见的情形下是空的。
const NEXT_ORDER = bodyOf('boardNextOrder')
const NEXT_FOOT = bodyOf('boardNextFoot')
const CAN_ADVANCE = bodyOf('canAdvance')
const RENDER_BOARD = bodyOf('renderBoard')

check('卡底挑「下一张」：interrupt 优先，其次退到第一张还推得动的活单',
  NEXT_ORDER.includes('attentionBudget') && NEXT_ORDER.includes('interrupt')
    && NEXT_ORDER.includes('canAdvance(interrupt)')
    && NEXT_ORDER.includes('workOrders') && NEXT_ORDER.includes('canAdvance(item)')
    && NEXT_ORDER.includes("textOf(item.attention) === 'blocked'")
    && /return live\.length > 0 \? live\[0\] : null/.test(NEXT_ORDER),
  '真机上 interrupt 恒为 null；只认 interrupt 的话卡底动作区就没有可点的东西')

check('「推得动」的判据就是 ADVANCE_ACTIONS 有边：不另造一套状态白名单',
  CAN_ADVANCE.includes('ADVANCE_ACTIONS[textOf(item.status)]')
    && CAN_ADVANCE.includes("textOf(item.id) === ''")
    && !/\['draft'|'reported'|'confirmed'/.test(CAN_ADVANCE.replace(/ADVANCE_ACTIONS\[textOf\(item\.status\)\]/g, '')),
  '服务端只认 ADVANCE_TARGETS 那四个 to，客户端再写一份状态表就是第二套真源，迟早对不上')

check('卡底动作区复用行内那套按钮：同一份 ADVANCE_ACTIONS、同一个 /advance 端点',
  NEXT_FOOT.includes('ADVANCE_ACTIONS[textOf(order.status)]')
    && NEXT_FOOT.includes("callBridge('advance', { workOrderId: key, to })")
    && (NEXT_FOOT.match(/callBridge\(/g) || []).length === 1
    && !/BRIDGE_PATHS|\/api\/dsh-butler/.test(NEXT_FOOT),
  '不新增桥端点、不新增服务端字段：验收要求「复用 ADVANCE_ACTIONS」')

check('卡底推进成功后整块重读看板（下一张自己顶到首行）',
  /await callBridge\('advance', \{ workOrderId: key, to \}\)[\s\S]*await refreshBoard\(true\)/.test(NEXT_FOOT),
  '只改本地状态就画不出服务端排序后的「下一张」；重读一次才是真源')

check('卡底不替用户切会话：动作区里没有 openSession',
  !NEXT_FOOT.includes('openSession') && !NEXT_ORDER.includes('openSession'),
  '推进是一件事、切会话是另一件事；自动切会和宿主的会话选择记忆打架')

check('卡底「取消」同样要点两次（和行内同一颗手滑）',
  NEXT_FOOT.includes("to === 'cancelled' && armed !== btn")
    && NEXT_FOOT.includes("btn.textContent = '确定？'")
    && NEXT_FOOT.includes("btn.dataset.armed = 'true'")
    && NEXT_FOOT.includes('function unarm()'),
  '同一颗手滑，落在卡底和落在行上后果一样大，不能只在行上设防')

check('卡底动作区接进了 renderBoard，且排在「谁判断 / 谁执行」之前',
  RENDER_BOARD.includes('const nextFoot = boardNextFoot(data)')
    && RENDER_BOARD.indexOf('boardNextFoot(data)') < RENDER_BOARD.indexOf("谁判断：")
    && RENDER_BOARD.includes('if (nextFoot) body.appendChild(nextFoot)'),
  '挑单失败（没有可推的单 / 没有 id）时这块整段不出现，不留一个空壳占高')

check('卡底动作区有样式（上下分开工单列表）',
  CODE_ONLY.includes('.dbutler-foot{'),
  '只加结构不加上边线，动作区会和上面最后一行糊在一起')

// 「会话框回新会话态」= 推进/封板之后把输入框复位，**不是**切宿主会话。
// clearDraft() 曾经全仓库零调用点：定义写好了，但没人调 —— 于是封完板、推完单，
// 输入框里上一轮的话还在，同一段草稿会被再封一遍，而人以为它已经交出去了。
const SEAL = bodyOf('SealButton')

check('clearDraft 真的有调用点（从 0 处到至少 2 处：卡底/行内推进 + 封板）',
  (SOURCE.match(/clearDraft\(\)/g) || []).length >= 3,
  '只有定义没有调用点等于没实现：封完板输入框里那段话还在，会被再封一遍')

check('推进成功路径里复位输入框（卡底 runNext 与行内 advance 各一处）',
  /await callBridge\('advance', \{ workOrderId: key, to \}\)[\s\S]*clearDraft\(\)[\s\S]*await refreshBoard\(true\)/.test(NEXT_FOOT)
    && /await callBridge\('advance', \{ workOrderId: key, to \}\)[\s\S]*clearDraft\(\)[\s\S]*await refreshBoard\(true\)/.test(BOARD_ITEM),
  '推进是一件事、复位输入框是同一件事的收尾；漏了的话「回到新会话态」这一半没落地')

check('封板成功路径里复位输入框（预览与输入框一起清空）',
  SEAL.includes("setPreview('')") && SEAL.includes('clearDraft()')
    && SEAL.indexOf("setPreview('')") < SEAL.indexOf('clearDraft()'),
  '只清预览不清输入框，人看着空预览、输入框里却还留着同一段草稿')

check('clearDraft 返回 false 不被当失败（没有可见输入框是正常情形）',
  !/if \(!clearDraft\(\)\)/.test(CODE_ONLY)
    && !/clearDraft\(\) === false/.test(CODE_ONLY)
    && !/clearDraft\(\)\) \{/.test(CODE_ONLY)
    && !/clearDraft\(\).*errorSlot/.test(CODE_ONLY),
  '人不在会话页时本来就没有输入框；把它当失败会对着空气报错、还会占掉错误槽')

// ── 17. 进 Butler 工作区的幂等：重复调用不建第二份 ───────────────────────
//
// 曾经的问题：快捷键（⌘⇧B）与按钮挨着按下时，两个调用都读到「还没有主会话」，
// 然后各建一个工作区、各连一个主会话 —— 用户看见两份 Butler 会话，设置里只记下
// 后一个，前一个从此成了飘着的孤儿。
const ENTER = bodyOf('enterButler')
const ENTER_ONCE = bodyOf('enterButlerOnce')

check('enterButler 单飞：同一趟只有一个在跑，第二个搭第一个的车',
  ENTER.includes('if (enteringButler !== null) return enteringButler')
    && /enteringButler = enterButlerOnce\(ui, workspaces\)/.test(ENTER)
    && ENTER.includes('finally') && ENTER.includes('enteringButler = null'),
  '不单飞就会并发建出两个 workspace + 两个主会话，设置文件只记得住后一个')

check('单飞不许把「缺服务」那条降级路径吞掉（先判缺服务，再排队）',
  ENTER.indexOf('missingServicesText') < ENTER.indexOf('enteringButler !== null')
    && ENTER.includes("console.warn('[dsh-butler] ' + missing)")
    && /return null/.test(ENTER),
  '缺服务时排队会把一个必然为 null 的结果发给后面所有调用方，错误还被 Promise 链吃掉')

check('建出来过的会话记在内存里：设置文件写失败也不重建第二份',
  ENTER_ONCE.includes("if (builtButlerSession !== '' && sessionKnown(ui, builtButlerSession) !== false)")
    && ENTER_ONCE.includes('await saveButlerSessionId(builtButlerSession)')
    && ENTER_ONCE.includes('builtButlerSession = sessionId'),
  '写盘失败时用户再点一次，旧代码会重建一个；补记账比让会话飘着更省事')

check('幂等不靠定时器：这一段没有任何 setTimeout / setInterval',
  !ENTER.includes('setTimeout') && !ENTER.includes('setInterval')
    && !ENTER_ONCE.includes('setTimeout') && !ENTER_ONCE.includes('setInterval')
    && /const enteringButler = null|let enteringButler = null/.test(SOURCE)
    && /let builtButlerSession = ''/.test(SOURCE),
  '拿 setTimeout 当「防抖」会让第二次点击静默失效，那是更坏的失败')

// ── 18. 宿主壳（CHROME_HIDE）的还原：卸载之后不许被再藏回去 ─────────────
//
// 曾经的真机故障：停用/热卸插件后，_handle 与 _widthHandle 这两条拖拽命中带
// 永远停在 display:none，只有整页重载才回来。时序是这样的：restoreChrome() 末尾
// 排了一帧（rAF），而 dispose() 的 cancelAnimationFrame 排在 restoreChrome **之前** ——
// 那一帧没人取消，于是活到卸载之后：回调里先 applyChrome(false)，那时 root 已是 null
// 但宿主节点还挂在页面上，刚还原成空串的两条带子被写回 none，还以「原值 = 空串」
// 重新记进 framePatches，下一次挂载就把 none 当成原值。可逆性靠「先记原值再改」，
// 这一帧等于把记原值这件事毁掉。
//
// 所以这一节不只查源码长相（挪个位置还能骗过去），而是把 CHROME_HIDE 那一段连同
// applyChrome / restoreChrome / scheduleLayout 真的切出来，喂假 document 与假 rAF
// 跑一遍「装 → 卸 → 补跑残留帧」，看两条带子的 style.display 到底成了什么。

/** 从源码里按起止锚点切出一段，供真跑用。 */
function sliceBetween(text, from, to) {
  const start = text.indexOf(from)
  const end = text.indexOf(to, start)
  return start < 0 || end < 0 ? '' : text.slice(start, end)
}

/** 同 bodyOf，但在「已滤注释」的文本上切：数组字面量不会被行尾注释吃掉收尾括号。 */
function bodyIn(text, name) {
  const head = text.indexOf('function ' + name + '(')
  if (head < 0) return ''
  const open = text.indexOf('{', head)
  let depth = 0
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === '{') depth += 1
    else if (text[index] === '}') {
      depth -= 1
      if (depth === 0) return text.slice(open, index + 1)
    }
  }
  return ''
}

/**
 * 把宿主壳那一段装成一台可跑的小机器。
 * 依赖只有 document.querySelector(All) 与 requestAnimationFrame/cancelAnimationFrame；
 * 其它顶层函数（layoutAll 等）给空实现 —— 这一节验的是「谁的 style 被写成什么」，不是布局算法。
 */
function chromeHarness(source) {
  const body = [
    'function layoutAll() {}',
    'let root = null',
    'let frame = 0',
    sliceBetween(source, 'const framePatches = new Map()', 'function announce('),
    'function scheduleLayout() ' + bodyIn(source, 'scheduleLayout'),
    'return { applyChrome, restoreChrome, patches: framePatches,'
      + ' setRoot: (next) => { root = next },'
      + ' getFrame: () => frame, setFrame: (next) => { frame = next } }',
  ].join('\n')
  return new Function('document', 'requestAnimationFrame', 'cancelAnimationFrame', body)
}

/** 假的宿主命中带：只实现 style.display / style.visibility 与 removeProperty，够还原逻辑用。 */
function band() {
  const style = {
    display: '',
    visibility: '',
    removeProperty(name) { style[name === 'display' ? 'display' : 'visibility'] = '' },
  }
  return { style, isConnected: true }
}

/**
 * 装一次、卸一次，再把残留帧补跑一遍。
 * 卸载顺序严格照 dispose：取消帧 → 清 frame → restoreChrome → 清 root → **之后**迟到帧才轮到跑。
 */
function chromeRoundTrip(source, options) {
  const handle = band()
  const widthHandle = band()
  const frameElement = {}
  const documentStub = {
    querySelector: (selector) => (selector === '[class*="_frame"]' ? frameElement : null),
    querySelectorAll: (selector) => {
      if (selector === '[class*="_handle"]') return [handle]
      if (selector === '[class*="_widthHandle"]') return [widthHandle]
      return []
    },
  }
  const queue = []
  const requestAnimationFrameStub = (callback) => { queue.push(callback); return queue.length }
  const cancelAnimationFrameStub = (id) => { queue[id - 1] = null }
  const api = chromeHarness(source)(documentStub, requestAnimationFrameStub, cancelAnimationFrameStub)

  api.setRoot({})
  api.applyChrome(true)
  // 装完就把读数抄下来：卸载之后 style 会被还原，回头再读就看不见「装上了」这件事了。
  const installedHandle = handle.style.display
  const installedWidth = widthHandle.style.display
  const installed = installedHandle === 'none' && installedWidth === 'none'

  const pending = api.getFrame()
  if (pending) { cancelAnimationFrameStub(pending); api.setFrame(0) }
  api.restoreChrome()
  if (options.cancelAfterRestore && api.getFrame()) { cancelAnimationFrameStub(api.getFrame()); api.setFrame(0) }
  api.setRoot(null)
  for (const callback of queue) if (typeof callback === 'function') callback()

  return {
    installed,
    installedHandle,
    installedWidth,
    restored: handle.style.display === '' && widthHandle.style.display === '',
    handleDisplay: handle.style.display,
    widthDisplay: widthHandle.style.display,
    patches: api.patches.size,
  }
}

// 「修复前」的形状由当前源码现场造出来，不另存一份老文件：
// ① restoreChrome 末尾排一帧；② applyChrome 没有 root 守卫。
// 两条缺一都不成立（只缺根守卫时，那一帧仍会被 dispose 之后那次 cancel 拦住），
// 所以两条一起造，才是真机上那一版。
function regressedSource(source) {
  let out = source.replace(
    /framePatches\.clear\(\)\n(?:      \/\/[^\n]*\n)+/,
    'framePatches.clear()\n      scheduleLayout()\n',
  )
  const head = out.indexOf('function applyChrome(')
  const guard = out.indexOf('if (!root) return', head)
  return guard < 0 ? out : out.slice(0, guard) + out.slice(guard + 'if (!root) return\n'.length)
}

const REGRESSED = regressedSource(SOURCE)
check('回归夹具自己先成立：造出来的「修复前」源码确实排帧且没有 root 守卫',
  REGRESSED !== SOURCE
    && /framePatches\.clear\(\)\n\s*scheduleLayout\(\)/.test(REGRESSED)
    && !/if \(!root\) return/.test(REGRESSED.slice(
      REGRESSED.indexOf('function applyChrome('), REGRESSED.indexOf('function announce('))),
  '夹具不成立的话，下面那条闸门就是空的')

const live = chromeRoundTrip(SOURCE, { cancelAfterRestore: true })
check('装上后两条命中带确实被写成 display:none（先证明这一节真动了它们）',
  live.installed,
  `_handle=${JSON.stringify(live.installedHandle)} _widthHandle=${JSON.stringify(live.installedWidth)}`)
check('卸载后两条命中带回到空串（可逆性）',
  live.restored,
  `_handle=${JSON.stringify(live.handleDisplay)} _widthHandle=${JSON.stringify(live.widthDisplay)}`)
check('卸载后再补跑残留帧，两条命中带仍是空串 —— 不许被再藏回去',
  live.restored && live.handleDisplay === '' && live.widthDisplay === '' && live.patches === 0,
  `_handle=${JSON.stringify(live.handleDisplay)} 记账=${live.patches} 项`)

const dead = chromeRoundTrip(REGRESSED, { cancelAfterRestore: false })
check('同一台夹具喂「修复前」的源码必须判红（否则这条闸门验不出东西）',
  dead.installed && !dead.restored && dead.handleDisplay === 'none',
  `修复前装上时 _handle=${JSON.stringify(dead.installedHandle)}、卸载后 _handle=${JSON.stringify(dead.handleDisplay)}、记账=${dead.patches} 项`)

const RESTORE_BODY = bodyIn(CODE_ONLY, 'restoreChrome')
const APPLY_BODY = bodyIn(CODE_ONLY, 'applyChrome')
check('restoreChrome 里不再排帧（排出的帧会活到 dispose 之后）',
  RESTORE_BODY !== '' && !RESTORE_BODY.includes('scheduleLayout')
    && !RESTORE_BODY.includes('requestAnimationFrame'),
  '还原只需按原值写回：藏两条 position:absolute 的带子本来就不需要重排')
check('applyChrome 有 root 守卫，且排在骨架守卫之前（卸载后到达的帧一律空转）',
  /^\{\s*if \(!root\) return/.test(APPLY_BODY)
    && APPLY_BODY.indexOf('if (!root) return') < APPLY_BODY.indexOf('_frame'),
  '这是「卸载后又被藏回去」的正门防线')
check('dispose 在 restoreChrome 之后还取消了一次帧',
  /if \(framePatches\.size > 0\) restoreChrome\(\)[^]*?if \(frame\) \{ cancelAnimationFrame\(frame\); frame = 0 \}/.test(CODE_ONLY),
  '前面那次 cancel 排在 restoreChrome 之前，覆盖不到 restoreChrome 期间排出的帧')

// ── 主界面面板（ButlerHome）：t7 报的 F2 断言真空就补在这一节 ─────────────
//
// 面板是本轮 client.js 里最大的一块（四栏 + 几何 + 开合），但它是 React 树的一部分，
// node 里画不出来。所以这里只钉三件事：结构（定义次数 / 四栏文案 / 关闭按钮）、
// 存档护栏（开关不进 localStorage）、几何（把函数体切出来喂假 document 真跑一遍）。
// 几何必须真跑：「回落 260/96」写成断言字符串很容易，函数改坏了照样绿。
const HOME_FN = bodyIn(CODE_ONLY, 'ButlerHome')
const HOME_GEO = bodyIn(CODE_ONLY, 'homeGeometry')
const HOME_OVERLAY = bodyIn(CODE_ONLY, 'OverlayLayer')
const countOf = (text, needle) => text.split(needle).length - 1

check('ButlerHome 与 homeGeometry 各只定义一次（重复定义会静默盖掉前一个）',
  countOf(CODE_ONLY, 'function ButlerHome(') === 1 && countOf(CODE_ONLY, 'function homeGeometry(') === 1,
  'ButlerHome=' + countOf(CODE_ONLY, 'function ButlerHome(')
  + ' homeGeometry=' + countOf(CODE_ONLY, 'function homeGeometry('))

check('homeGeometry 回两个数：有 Math.round，没有 px（拼好的 style 字符串没法断言数值）',
  HOME_GEO !== '' && HOME_GEO.includes('Math.round') && !HOME_GEO.includes('px'),
  HOME_GEO === '' ? '切不出函数体' : '长度 ' + HOME_GEO.length + '，px 命中 ' + countOf(HOME_GEO, 'px'))

// 面板开合是运行期开关，不是用户偏好：写进存档就会变成「上次开着，这次一进来就盖住会话」。
// 三个函数各查一次 —— 只查 persist 会漏掉 loadState 里「读回来就开」的那条路。
for (const name of ['defaults', 'loadState', 'persist']) {
  const body = bodyIn(CODE_ONLY, name)
  check(name + '() 里不碰 state.butlerHome（开合不入档）',
    body !== '' && !body.includes('butlerHome'),
    body === '' ? '切不出函数体' : '长度 ' + body.length)
}

// 四栏标题是纯文本节点，这里钉的是字面本身。用带引号的字面量比，避免
// 「别处注释里提过一句」也算命中；「主会话」在代码里另有出现，不加次数约束。
for (const title of ['主会话', '工单队列', '今日动态', '快捷配置']) {
  check('四栏标题之一字面存在：' + title, CODE_ONLY.includes("'" + title + "'"),
    '命中 ' + countOf(CODE_ONLY, "'" + title + "'") + ' 处')
}

check('面板骨架与四栏网格的类都在（.dbw-home / .dbw-home-grid）',
  SOURCE.includes('.dbw-home{') && SOURCE.includes('.dbw-home-grid{'),
  'dbw-home=' + countOf(SOURCE, '.dbw-home{') + ' dbw-home-grid=' + countOf(SOURCE, '.dbw-home-grid{'))

// 面板整段不许出现毛玻璃：这一层的底色是叠在会话上的实色，加 blur 会让底下的
// 正文变形，而它盖住的是用户正在读的东西。
const HOME_CSS = sliceBetween(SOURCE, '.dbw-home{', '.dbw-home-x:focus-visible')
check('面板样式段不含 backdrop-filter / blur（底下的会话文字不许被糊掉）',
  HOME_CSS !== '' && !HOME_CSS.includes('backdrop-filter') && !HOME_CSS.includes('blur('),
  '样式段长度 ' + HOME_CSS.length)

// Esc 是宿主的键：面板开着才吃，关着必须原样漏下去 —— 抢了它等于抢宿主的退出键。
const ESC_BODY = bodyIn(CODE_ONLY, 'onGlobalKeyDown')
check('Esc 只在面板开着时才被吃掉（state.butlerHome === true 是前置条件）',
  ESC_BODY.includes("event.key === 'Escape'") && ESC_BODY.includes('state.butlerHome === true'),
  ESC_BODY.includes("event.key === 'Escape'") ? '有 Escape 分支' : '缺 Escape 分支')

check('OverlayLayer 里挂着 ButlerHome',
  HOME_OVERLAY.includes('h(ButlerHome'),
  'OverlayLayer 体长度 ' + HOME_OVERLAY.length)

// 入口与面板分属两个 slot、两棵 React 树：改 state 之后只有 overlay 那层能逼重画。
// 所以 bump 必须是模块级的 let，并在 OverlayLayer 的 effect 里被赋值、卸载时清空。
check('homeBump 是模块级 let，且在 OverlayLayer 的 useEffect 里赋值并在清理时置空',
  /^\s*let homeBump = null/m.test(CODE_ONLY)
  && HOME_OVERLAY.includes('homeBump = () => setTick')
  && HOME_OVERLAY.includes('homeBump = null')
  && HOME_OVERLAY.includes('React.useEffect'),
  '模块级 let + effect 赋值 + 清理')

check('关闭按钮是真的（.dbw-home-x）且点它就是 state.butlerHome = false',
  HOME_FN.includes("className: 'dbw-home-x'") && HOME_FN.includes('state.butlerHome = false'),
  '关闭按钮与置 false 在同一函数体里')

// 面板不新开端点：它读的是已经拉过的 boardState / auditState / dashboardState。
// 出现 callBridge 就说明它自己又去拉了一遍，那是第二套数据入口。
check('ButlerHome 自己不调任何桥（面板是同一批数据的另一种摆法）',
  HOME_FN !== '' && !HOME_FN.includes('callBridge'),
  'callBridge 命中 ' + countOf(HOME_FN, 'callBridge'))

// §18：没有第二套调度。面板里出现定时器就是轮询，哪怕只有一处。
check('ButlerHome 里没有 setInterval / setTimeout（不做第二套调度）',
  HOME_FN !== '' && !HOME_FN.includes('setInterval') && !HOME_FN.includes('setTimeout'),
  '定时器命中 0')

check('四栏各建一次（column() 恰好四次调用）',
  countOf(HOME_FN, 'column(') === 4,
  'column( 命中 ' + countOf(HOME_FN, 'column('))

check('「进入」走现成的 enterButler()，不自己拼 ui.openSession',
  HOME_FN.includes('enterButler()') && !HOME_FN.includes('ui.openSession'),
  'enterButler 命中 ' + countOf(HOME_FN, 'enterButler()'))

check('工单队列点摘要滚到已画好的看板卡（cards.get），不新开卡片',
  HOME_FN.includes("cards.get('board')") && HOME_FN.includes('scrollIntoView'),
  'cards.get + scrollIntoView')

check('今日动态没有数据时写字面「没有」，不编内容',
  HOME_FN.includes("'没有'"),
  '「没有」字面在栏内')

check('快捷配置里那句「静默只停后台动作，入口与设置页保留」在面板上照写',
  HOME_FN.includes('静默只停后台动作，入口与设置页保留'),
  '与设置页同一句口径')

// 几何真跑：切出函数体，喂一台假 document。
const geoRun = new Function('document', [
  'const HOME_FALLBACK_LEFT = 260',
  'const HOME_FALLBACK_BOTTOM = 96',
  'function homeGeometry() ' + HOME_GEO,
  'return homeGeometry',
].join('\n'))
const geoBox = (width, height) => ({ getBoundingClientRect: () => ({ width, height }) })
const geoDoc = (map) => ({ querySelector: (selector) => (selector in map ? map[selector] : null) })
const geoEmpty = geoRun(geoDoc({}))()
check('几何取不到侧栏与输入区时回落 260 / 96（宿主换版式也不许压住导航与输入框）',
  geoEmpty.left === 260 && geoEmpty.bottom === 96,
  'left=' + geoEmpty.left + ' bottom=' + geoEmpty.bottom)

const geoWide = geoRun(geoDoc({
  '[class*="_sidebarCol"]': geoBox(300, 800),
  '[class*="_composer"]': geoBox(900, 64),
}))()
check('侧栏量得到时用真实宽度（300 → left 300）',
  geoWide.left === 300 && geoWide.bottom === 64,
  'left=' + geoWide.left + ' bottom=' + geoWide.bottom)

const geoCollapsed = geoRun(geoDoc({
  '[class*="_sidebarCol"]': geoBox(0, 800),
  '[class*="_composer"]': geoBox(900, 64),
}))()
check('侧栏收起（宽度 0）时回落 260，不跟着塌到 0',
  geoCollapsed.left === 260,
  'left=' + geoCollapsed.left)

// 真机上 _inputRow 常常就嵌在 _composer 里，同一个节点同时命中两个选择器。
// 两个选择器量到同一个元素时必须只算一次 —— 加两遍会把面板顶到屏幕中间去。
// 这里刻意传同一个对象（元素身份相同），而不是两个各 64 的盒子。
const sharedComposer = geoBox(900, 64)
const geoSameEl = geoRun(geoDoc({
  '[class*="_composer"]': sharedComposer,
  '[class*="_inputRow"]': sharedComposer,
}))()
check('同一个输入区元素被两个选择器同时命中时只算一次高度（64，不是 128）',
  geoSameEl.bottom === 64,
  'bottom=' + geoSameEl.bottom)

const geoInnerOnly = geoRun(geoDoc({ '[class*="_inputRow"]': geoBox(900, 44) }))()
check('只量到 _inputRow 时用它（44），不为凑 96 而硬加一段空白',
  geoInnerOnly.bottom === 44,
  'bottom=' + geoInnerOnly.bottom)

console.log('')
// 末行必须是 `N/N 通过`：tests/smoke.mjs 靠这个正则汇总各套件的通过数。
console.log(`${passed}/${passed + failed} 通过`)
if (failed > 0) {
  console.log('失败项：')
  for (const name of failures) console.log('  - ' + name)
  process.exit(1)
}
