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
check('默认灯柱关着（它在设置里，不是默认就占一条底边）', fresh !== null && fresh.lampbar === false)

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
  && legacy.policy.taskType === 'team' && legacy.widgets[2].mode === 'notes' && legacy.lampbar === true,
  `board ${legacy.widgets[0].anchor}/${legacy.widgets[0].ox}/${legacy.widgets[0].w}、taskType=${legacy.policy.taskType}、clock.mode=${legacy.widgets[2].mode}、lampbar=${legacy.lampbar}`)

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
    hidden: ['audit', ''],
  }),
}).plugin.loadState()
check('extra 里已注册的类型保留、未注册的丢弃',
  withExtra.extra.length === 1 && withExtra.extra[0].type === 'dashboard',
  `extra=${withExtra.extra.length} 项`)
check('extra 的款式只在注册表声明内接受', withExtra.extra[0].style === 'compact')
check('hidden 只收非空字符串', withExtra.hidden.join(',') === 'audit', JSON.stringify(withExtra.hidden))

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

// 收窄到五种：模型路由并进工单卡底部那行，快捷操作改按钮行，灯柱改底部细条 ——
// 三者都不是可拖方块，留在注册表里只会让「＋」画廊里多三样点了没用或占地方的东西。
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
check('时钟四款各有渲染落点（digital/analog/electronic/notes）',
  SOURCE.includes("if (style === 'notes') return noteFace()")
  && SOURCE.includes("if (style === 'analog') return analogFace()")
  && SOURCE.includes("if (style === 'electronic') return electronicFace()")
  && SOURCE.includes('return digitalFace()'))
check('指针款真画三根针（不是转图片）',
  SOURCE.includes("handLine('dbw-hand-hour'")
  && SOURCE.includes("handLine('dbw-hand-min'")
  && SOURCE.includes("handLine('dbw-hand-sec'")
  && !SOURCE.includes('<img'))
check('指针款表盘是超椭圆逐点采样，不是 border-radius',
  /function squirclePath\(w, h, r, n, steps\)/.test(SOURCE)
  && SOURCE.includes('Math.pow(Math.abs(cos), power)')
  && SOURCE.includes('const SQUIRCLE_N = 2.7')
  && SOURCE.includes('squirclePath(DIAL_SIZE, DIAL_SIZE, DIAL_RADIUS, SQUIRCLE_N, SQUIRCLE_STEPS)'))
check('指针款刻度是 60 个位置（12 根整点更长更亮）',
  /for \(let tick = 0; tick < 60; tick \+= 1\)/.test(SOURCE)
  && SOURCE.includes('const major = tick % 5 === 0')
  && SOURCE.includes("major ? 'dbw-tick-major' : 'dbw-tick-minor'")
  && SOURCE.includes('major ? 47.2 : 47.9') && SOURCE.includes('major ? 43.8 : 46.4'))
check('指针款秒针连续扫（getMilliseconds 补亚秒）',
  SOURCE.includes('now.getSeconds() + now.getMilliseconds() / 1000')
  && SOURCE.includes('updateClockHands(now)'))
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
check('电子款熄灭段留 .075 的底',
  SOURCE.includes('.dbw-seg-off{fill:var(--dsh-text-muted);opacity:.075;}'))
check('四款都吃容器尺寸（cqmin/cqw + container-type:size）',
  SOURCE.includes('container-type:size')
  && SOURCE.includes('font-size:33.5cqmin') && SOURCE.includes('font-size:11.6cqmin')
  && SOURCE.includes('--dbw-dial:min(calc(100cqw - 2*var(--dbw-pad))'))
check('便签是铺满的 textarea + 字数提示（聚焦 1px 内描边，不用外框）',
  SOURCE.includes("node('textarea', 'dbutler-notes')")
  && SOURCE.includes('.dbw-note:focus-within::after{border-color:var(--dsh-focus);}')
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
// 鲸鱼呼吸是唯一允许的动效：Japlos 里那颗语音球本身是活的，静态图标看着像加载失败。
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

// 灰阶从单一基色派生（照 Japlos：整份二进制只有 15 个 RGB 字面量、靠叠白/叠黑分层）。
// 这条钉住「改主题只改一个值」：四个层面必须是 --dsh-ink 的 color-mix，不能再各自写死 hex 兜底。
check('灰阶从 --dsh-ink 派生，不再各自写死颜色',
  SOURCE.includes("'--dsh-ink:var(--dsw-alias-bg-base,")
  && /--dsh-bg-card:\s*var\(--dsw-alias-bg-layer-1,color-mix\(in srgb,var\(--dsh-ink\)/.test(SOURCE)
  && /--dsh-bg-sunken:\s*var\(--dsw-alias-bg-layer-2,color-mix\(in srgb,var\(--dsh-ink\)/.test(SOURCE)
  && /--dsh-bg-hover:\s*var\(--dsw-alias-interactive-bg-hover,color-mix\(in srgb,var\(--dsh-ink\)/.test(SOURCE))

// 状态分层：11 个状态只归三档语义，不各配一色（Japlos 第 17 章的判例）。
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

// 骨架轨道的条数必须跟着宿主走，不能写死 —— 这是真机事故的防回退钉子。
// 2026-11-14：宿主 0.2.2-rc.3 的 AppFrame 是三条轨道（sidebarCol 占 1、centerCol 占 2、
// rightbarCol 占 3），而我们当时写死两轨 `minmax(0,1fr) minmax(0,0px)`。三轨容器被压成
// 两轨后，第 3 个子元素掉进隐式第二行（那行是 auto 高），中栏被挤成 0 高，整页只剩覆盖层
// 残影 —— 用户看到的是「除了右下角几个按钮，界面全空」。
check('骨架轨道不写死条数（按宿主计算值数出来）',
  /function frameTrackCount\(frame\)/.test(CODE_ONLY)
    && /getComputedStyle\(frame\)\.gridTemplateColumns/.test(CODE_ONLY)
    && !/'minmax\(0,1fr\) minmax\(0,0px\)'/.test(CODE_ONLY),
  '写死两轨会让三轨宿主的第 3 列掉进隐式第二行，中栏塌成 0 高')
check('卡片互压有解冲突（placeCard 只避让输入区，两张卡贴底会互相压）',
  /function resolveCardCollisions\(rects, viewport, composer\)/.test(CODE_ONLY)
    && /function intersects\(a, b\)/.test(CODE_ONLY)
    && /resolveCardCollisions\(rects, viewport, composer\)/.test(CODE_ONLY),
  '真机上审计卡与时钟卡曾重叠 47px：单张算的时候看不见别人，必须算完全部再统一解')
check('解互压时每个候选落点都要重新避开输入区（否则会把 placeCard 的避让抵消掉）',
  /const hitsComposer = \(rect\) => Boolean\(zone\) && intersects\(rect, zone\)/.test(CODE_ONLY)
    && /if \(hitsComposer\(probe\)\) return true/.test(CODE_ONLY),
  '真机踩过：时钟被 placeCard 推到输入区下方，解互压时为躲审计卡又上移回输入区，避让白做')
check('设置面板高度按可用区算，不用 vh（vh 在矮窗口里会把标题顶出屏幕）',
  /max-height:calc\(100% - 80px\)/.test(CODE_ONLY)
    && !/max-height:min\(94vh/.test(CODE_ONLY),
  '763 高窗口里 min(94vh,780px) 算出 717px，加 bottom:64px 顶到 -18px，面板标题被切掉')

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

check('骨架轨道只读一次宿主计算值（否则读到的是自己被改过的形状）',
  /if \(saved && saved\.tracks > 0\) return saved\.tracks/.test(CODE_ONLY),
  '每次重读计算值等于读自己的回声，轨道数会越数越少')
// 壳元素清单只覆盖空会话态是不够的：有正文之后宿主会换成另一套标题行与输入卡，
// 「上下文 23% / 缓存命中 98%」那条状态行、面包屑、视图标签、宽度拖拽条都还在。
// 这组断言钉住「正文态的壳也要清」，并且钉住三条**不能碰**的：
// `_header` 是 darwin 唯一的窗口拖动区、`_overlayLayer` 承载全站弹窗、`_centerCol` 用来定位 root。
const chromeBlock = (CODE_ONLY.match(/const CHROME_HIDE = \[([\s\S]*?)\n    \]/) || [])[1] || ''
const chromeSelectors = [...chromeBlock.matchAll(/'\[class\*="(_[A-Za-z]+)"\]'/g)].map((m) => m[1])
for (const suffix of ['_dock', '_titleCluster', '_headerUtilities', '_notice', '_widthHandle', '_tabs']) {
  check(`正文态的壳也隐藏：${suffix}`, chromeSelectors.includes(suffix),
    '空会话态与正文态是两套壳，只清前者会在有内容时露出来')
}
for (const suffix of ['_header', '_overlayLayer', '_centerCol']) {
  check(`不许隐藏 ${suffix}`, !chromeSelectors.includes(suffix),
    '_header 是窗口拖动区、_overlayLayer 承载全站弹窗、_centerCol 用来定位 root')
}
check('侧边栏只隐藏可见性，不退出网格流',
  /'\[class\*="_sidebarCol"\]', 'visibility', 'hidden'/.test(chromeBlock),
  '0.2.0 的 CSS 靠自动流，display:none 会让后面的列整体左移一格')
// 写 style + MutationObserver(attributes) 的组合里，比较基准不能是读回值：
// 浏览器会把 `minmax(0,1fr)` 规范化成 `minmax(0px, 1fr)`，字符串永不相等 → 判定不一致 →
// 再写 → 再触发观察者 → 再写。2026-11-14 00:25 真机就是这样把 renderer 顶到 71% CPU、整页假死的。
check('写 style 前先归一化再比（不做裸字符串比较，否则规范化会骗出死循环）',
  /function normalizeColumns\(/.test(CODE_ONLY)
    && /normalizeColumns\(frame\.style\.gridTemplateColumns\) === normalizeColumns\(target\)/.test(CODE_ONLY)
    && !/frame\.style\.gridTemplateColumns !== target/.test(CODE_ONLY),
  '裸比较 minmax(0,1fr) 与 minmax(0px, 1fr) 永远不相等，会写进死循环')
check('dispose 会删掉 window.__DSH_BUTLER__', /function dispose\(\)[\s\S]{0,1200}delete window\.__DSH_BUTLER__/.test(SOURCE))
// 三处 setTimeout：两处是便签输入的 300ms debounce（时钟卡的便签模式 + 独立便签组件各一份），
// 一处是桥请求的 8 秒中止器（单次、在 finally 里 clearTimeout）。**都不是轮询**：
// 定时轮询指的是「按固定周期反复触发」，这里三处都是「用户动作触发的单次延时」。
const delays = [...SOURCE.matchAll(/setTimeout\(/g)]
// 便签 debounce 从两处并成一处：时钟卡的便签模式与便签卡现在共用同一个 noteFace()，
// 同一份 300ms 落盘只该有一处代码。断言数量随之从 3 收到 2，但纪律没放松 ——
// 仍然是「唯一一处 debounce 必须是 300ms、唯一一处定时器必须是 8s 请求中止器」。
check('零定时轮询：setInterval 为 0，setTimeout 只有一处便签 debounce + 一处请求中止器',
  !SOURCE.includes('setInterval') && delays.length === 2
  && (SOURCE.match(/\}, 300\)/g) || []).length === 1
  && /setTimeout\(\(\) => \{ controller\.abort\(\) \}, BRIDGE_TIMEOUT_MS\)/.test(SOURCE),
  `setTimeout=${delays.length} 处：一处 300ms 便签 debounce（两种便签共用）+ 一处 8s 请求中止器`)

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


// ── 9. 挂槽：四条都要有，且都包了 guard ─────────────────────────────────

for (const slot of ['shell.overlay', 'conversation.hero.brand.mark', 'conversation.input.right', 'settings.section']) {
  check(`挂了 ${slot}`, SOURCE.includes(`name: '${slot}'`))
}
check('挂槽失败只 warn 不抛（一个挂件失败不连累插件）', SOURCE.includes("console.warn('[dsh-butler] '"))

// ── 10. 小组件画廊（gallery.html 移植）──────────────────────────────────
//
// 这一组钉的是「结构还在、状态是画出来的」：搜索、胶囊、已添加/移除的互换、
// 空态、全加时的说明、底部渐隐、Esc 与点外关闭。真机观感（间距视觉、渐隐颜色）
// 仍必须在浏览器里看，这里只保证形态不会在下次改动里悄悄消失。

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

const GALLERY = bodyOf('buildGallery')

check('画廊：搜索框输入即过滤，词存在状态里而不是 DOM 里',
  /addEventListener\('input'/.test(GALLERY) && /galleryQuery = input\.value/.test(GALLERY)
    && /galleryMatches\(/.test(GALLERY) && /let galleryQuery = ''/.test(SOURCE),
  'render() 整层重建，词放 DOM 里会跟着一起没')
check('画廊：清空 × 只在有词时出现',
  /if \(galleryQuery !== ''\)[\s\S]{0,400}dbutler-gal-clear/.test(GALLERY),
  '空着的时候多一个没东西可清的键')
check('画廊：每行有图标 + 名称 + 说明',
  GALLERY.includes('dbutler-row-ico') && GALLERY.includes('dbutler-row-name')
    && GALLERY.includes('dbutler-row-desc') && SOURCE.includes('const WIDGET_DESC'),
  '说明文案与搜索匹配共用同一份 WIDGET_DESC')
check('画廊：款式胶囊用 STYLE_LABELS，点一下轮换',
  GALLERY.includes('dbutler-stylechip') && /STYLE_LABELS\[selected\]/.test(GALLERY)
    && /rotateStyle\(type\)/.test(GALLERY) && /function rotateStyle\(type\)/.test(SOURCE),
  '胶囊文案不许另写一套中文')
check('画廊：已添加是灰态「已添加」，移除键平时藏着',
  GALLERY.includes('已添加') && GALLERY.includes('dbutler-added')
    && GALLERY.includes('dbutler-remove')
    && /\.dbutler-added[\s\S]{0,400}opacity:0/.test(SOURCE)
    && /\.dbutler-row:hover \.dbutler-remove/.test(SOURCE),
  '悬停或键盘聚焦才淡出露出「移除」，所以 focus-within 也要在内')
check('画廊：五种全在画布上时列表底部有一句说明',
  GALLERY.includes('dbutler-alladded') && /added >= total/.test(GALLERY),
  '不然用户会以为是加载失败')
check('画廊：搜索无结果走专门空态，不留空列表',
  GALLERY.includes('dbutler-empty') && /visible\.length === 0/.test(GALLERY)
    && GALLERY.includes('没有匹配的小组件'))
check('画廊：底部 20px 渐隐，滚到底消失',
  /fadeRefresh\(list\)|fadeAll\(\)/.test(GALLERY === '' ? SOURCE : GALLERY + SOURCE)
    && /function fadeRefresh\(/.test(SOURCE) && /data-fade/.test(SOURCE)
    && /dbutler-gal-list\[data-fade="1"\]::after\{opacity:1/.test(SOURCE),
  '只在「下面还有内容」时显形')

// ── 11. 管家设置面板（settings.html 移植）───────────────────────────────

const PANEL = bodyOf('buildPanel')

check('面板：三段齐全（默认模型 / 灯柱 / 小组件）',
  PANEL.includes("'默认模型'") && PANEL.includes("'灯柱'") && PANEL.includes("'小组件'")
    && PANEL.includes('dbutler-panel-sectiontitle'),
  '标题用 sectiontitle，不再拿 section 当标题条')
check('面板：三连下拉仍是原生 select（键盘/输入法交给系统）',
  /function panelSelect\(/.test(SOURCE) && PANEL.includes('panelSelect(')
    && PANEL.includes("panelSelect('渠道'") && PANEL.includes("panelSelect('模型'")
    && PANEL.includes("panelSelect('思考强度'"),
  '自造下拉要自己实现方向键、长列表滚动、输入法，不值得')
check('面板：改过才可点「存下来」，状态行标「未保存」',
  /const dirty = !picksEqual\(settingsPick, savedPick\)/.test(PANEL)
    && /if \(!dirty \|\| blocked\) save\.disabled = true/.test(PANEL)
    && PANEL.includes('未保存：') && PANEL.includes('当前：'),
  '草稿与已存逐字段比对，没有 dirty 标志位就先命中')
check('面板：存盘成功后把草稿记成「已存」的那份',
  /savedPick = \{[\s\S]{0,200}reasoningEffort: settingsPick\.reasoningEffort/.test(SOURCE),
  '不记的话存完还显示未保存')
check('面板：四种异常态各有专门画法',
  PANEL.includes('没有可用的渠道') && PANEL.includes('这家渠道没有返回任何模型')
    && /channelWarning\(/.test(PANEL) && PANEL.includes('这个模型没有可选的思考档位')
    && PANEL.includes('读不到渠道清单'),
  '无渠道 / 渠道零模型 / 模型列表加载失败 / 无思考档位')
check('面板：加载失败那条带「重新加载」，零模型与无档位不带假动作',
  /hintLine\([\s\S]{0,200}'重新加载', retryPolicyFromPanel/.test(PANEL),
  '只在真能重试的异常上给键')
check('面板：两个危险动作都走内联二次确认，不弹原生 confirm',
  /askConfirm\('reset'\)/.test(PANEL) && /askConfirm\('clear'\)/.test(PANEL)
    && PANEL.includes('dbutler-confirm') && PANEL.includes('dbutler-btn-danger')
    && !/window\.confirm/.test(SOURCE) && !/\bconfirm\(['"`]/.test(SOURCE),
  '原生弹窗打断键盘流，也跟不上宿主主题')
check('面板：Escape 撤确认、把焦点还给触发它的键',
  /function onFloatingKeyDown\(/.test(SOURCE)
    && /if \(panelConfirm\)[\s\S]{0,300}pendingFocus = back/.test(SOURCE)
    && /function closeConfirm\(/.test(SOURCE),
  '撤了确认却把焦点丢到 body 上，键盘用户就不知道自己在哪')
check('面板：改档位只改草稿，不偷偷写盘',
  /settingsPick\.reasoningEffort = value[\s\S]{0,80}render\(\)/.test(PANEL)
    && !/reasoningEffort = value[\s\S]{0,40}saveSettingsPick\(\)/.test(PANEL),
  '旧实现选完档位直接存，和面板其它控件的行为不一致')

// ── 12. 两块浮层的公共纪律 ──────────────────────────────────────────────

check('Esc 与点外面关掉都挂了 document 级监听，dispose 里成对摘掉',
  /document\.addEventListener\('keydown', onFloatingKeyDown\)/.test(SOURCE)
    && /document\.addEventListener\('pointerdown', onFloatingPointerDown, true\)/.test(SOURCE)
    && /document\.removeEventListener\('keydown', onFloatingKeyDown\)/.test(SOURCE)
    && /document\.removeEventListener\('pointerdown', onFloatingPointerDown, true\)/.test(SOURCE),
  '挂上不摘，卸载后每次按键都还在跑旧闭包')
check('关闭后焦点回到触发它的键（两块浮层各自回落到自己的键）',
  /function closePanel\(\)[\s\S]{0,200}focusTarget\('panel-gear'\)/.test(SOURCE)
    && /function closeGallery\(\)[\s\S]{0,200}focusTarget\('gallery-add'\)/.test(SOURCE),
  '不还回去，Tab 就从页面顶部重新开始')
check('焦点环统一 2px 描边 + offset 2px，没有残留 3px/4px',
  (SOURCE.match(/outline:2px solid var\(--dsh-focus\);outline-offset:2px;/g) || []).length >= 2
    && !/outline:3px/.test(SOURCE) && !/outline-offset:4px/.test(SOURCE),
  '两处：全局 :focus-visible 与宿主 slot 里的 .dbw-switch')
check('间距档只有 --dsh-sp-1..4，字号档只有 11/12/13/15/17/20',
  [...SOURCE.matchAll(/--dsh-sp-([0-9]):/g)].every((m) => Number(m[1]) >= 1 && Number(m[1]) <= 4)
    && /--dsh-sp-1:8px;--dsh-sp-2:12px;--dsh-sp-3:16px;--dsh-sp-4:20px;/.test(SOURCE)
    && [...SOURCE.matchAll(/--dsh-font-([0-9]+):/g)]
      .every((m) => [11, 12, 13, 15, 17, 20].includes(Number(m[1]))),
  '间距 8/12/16/20，字号 11/12/13/15/17/20（17 只给两块浮层的大标题）')
check('画廊与面板共用同一套头部与渐隐类名，不各写一份',
  /\.dbutler-gal-head,\.dbutler-panel-head\{/.test(SOURCE)
    && /\.dbutler-gal-list::after[\s\S]{0,200}\.dbutler-panel-body::after|\.dbutler-panel-body::after/.test(SOURCE),
  '两处各写一份，改一处就漏一处')

console.log('')
// 末行必须是 `N/N 通过`：tests/smoke.mjs 靠这个正则汇总各套件的通过数。
console.log(`${passed}/${passed + failed} 通过`)
if (failed > 0) {
  console.log('失败项：')
  for (const name of failures) console.log('  - ' + name)
  process.exit(1)
}
