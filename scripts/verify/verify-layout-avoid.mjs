#!/usr/bin/env node
/**
 * t17 静态验证：卡片避让宿主输入区的几何逻辑（不启浏览器）。
 *
 * 为什么能不起浏览器：`client.js` 把定位算成纯函数 `placeCard(viewport, composer, spec)`，
 * 只吃数字、只吐 {left, top}，不读 DOM、不改 spec、不写 style。这里直接调它。
 *
 * 跑法：node plugins/dsh-butler/scripts/verify/verify-layout-avoid.mjs
 * 退出码：0 = 全部通过；1 = 有失败项。
 *
 * 原则：
 *   - 旧算法（锚点 + 固定偏移）在本文件里按定义重写成 `legacy()` 当基准 —— 它不是复制的实现，
 *     而是「不相交时必须逐值一致」这条验收所对照的规格。
 *   - 用例里的坐标全取真机量到的数（视口 1280×813、_centerCol 1000×813、输入区 y308–546）。
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG = resolve(HERE, '..', '..')
const CLIENT = join(PKG, 'client.js')

const rows = []
function check(name, ok, evidence) {
  rows.push({ name, ok: Boolean(ok), evidence: String(evidence) })
}

// —— 把 client.js 装进一个只有 window.__ModuleLoader__ + localStorage 的最小环境 ——
const source = readFileSync(CLIENT, 'utf8')
let captured = null
const fakeWindow = { __ModuleLoader__: { load: (spec) => { captured = spec } } }
const fakeStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} }
new Function('window', 'localStorage', source)(fakeWindow, fakeStorage)

const plugin = captured && typeof captured.factory === 'function' ? captured.factory() : null
const placeCard = plugin && plugin.placeCard
const loadState = plugin && plugin.loadState
check(
  'client.js 通过 window.__ModuleLoader__ 交出 placeCard 纯函数',
  typeof placeCard === 'function',
  typeof placeCard === 'function' ? 'exported as plugin.placeCard' : '没拿到 placeCard，后面全部无从谈起'
)
if (typeof placeCard !== 'function') {
  console.log(rows.map((r) => '  FAIL  ' + r.name + '  —— ' + r.evidence).join('\n'))
  console.log('\n0/1 通过，1 条失败')
  process.exit(1)
}

// —— 第 4/5 版的旧算法：锚点四角 + 边距。现在只用来解释「老存档怎么被换算」。 ——
// 第 6 版起卡片自由拖动，ox/oy 改成「距 overlay 左上角的绝对偏移」，四角镜像那一层没了；
// 老存档不整批作废，而是由 settleAnchors 拿这套算法换算一次（client.js 的 anchorToAbsolute）。
function legacy(viewport, spec) {
  let left = spec.ox
  let top = spec.oy
  if (spec.anchor === 'tr' || spec.anchor === 'br') left = viewport.w - spec.ox - spec.w
  if (spec.anchor === 'bl' || spec.anchor === 'br') top = viewport.h - spec.oy - spec.h
  return { left, top }
}

// —— 第 6 版的规格：ox/oy 就是左上角偏移，anchor 只是「待换算」的标记。 ——
// 与 legacy() 同一个理由：这里不复制实现，而是把「应该算出什么」写成几行可读的话。
function absOf(viewport, spec) {
  const fit = (value, max) => Math.min(Math.max(0, value), Math.max(0, max))
  return { left: fit(spec.ox, viewport.w - spec.w), top: fit(spec.oy, viewport.h - spec.h) }
}

// 模拟 layoutAll 里「先 settleAnchors、再 placeCard」那一步：带老锚点的卡先换算成
// 绝对坐标并清掉 anchor，之后才轮到 placeCard。默认位与老存档都走这条路。
function settle(viewport, spec) {
  const converted = { ...spec }
  if (['tl', 'tr', 'bl', 'br'].includes(converted.anchor)) {
    const box = legacy(viewport, converted)
    converted.ox = Math.round(box.left)
    converted.oy = Math.round(box.top)
    converted.anchor = ''
  }
  return converted
}

function hits(left, top, spec, rect) {
  if (!rect) return false
  return !(
    left + spec.w <= rect.left ||
    left >= rect.right ||
    top + spec.h <= rect.top ||
    top >= rect.bottom
  )
}

const GAP = 12 // 与 client.js 的 AVOID_GAP 同值；下面第 1 条用例会反推它确实是 12

// —— 用例 1：相交，且下方放得下 → 落到输入区下方（并反推出 gap 确实是 12） ——
{
  const viewport = { w: 1280, h: 813 }
  const composer = { left: 0, right: 1000, top: 300, bottom: 500 }
  const spec = { anchor: 'tl', ox: 600, oy: 400, w: 300, h: 200 }
  const before = legacy(viewport, spec)
  const got = placeCard(viewport, composer, spec)
  check('用例①相交时旧算法确实会压住输入区（前提成立）', hits(before.left, before.top, spec, composer), `旧位置 ${before.left},${before.top} 与 ${composer.top}–${composer.bottom} 相交`)
  check('用例①相交且下方放得下 → top 落到 composer.bottom + gap', got.left === 600 && got.top === composer.bottom + GAP, `实际 ${got.left},${got.top}，期望 600,${composer.bottom + GAP}`)
  check('用例①落点与输入区不再相交', !hits(got.left, got.top, spec, composer), `新位置 ${got.left},${got.top} h=${spec.h}`)
}

// —— 用例 2：下方放不下，但上方放得下 → 落到输入区上方 ——
{
  const viewport = { w: 1280, h: 800 }
  const composer = { left: 0, right: 1000, top: 500, bottom: 600 }
  const spec = { anchor: 'tl', ox: 600, oy: 520, w: 300, h: 300 }
  const got = placeCard(viewport, composer, spec)
  const expected = composer.top - GAP - spec.h
  check('用例②下方放不下（过底边）时改落上方', got.top === expected, `下方需 ${composer.bottom + GAP + spec.h} > 视口 ${viewport.h}，上移到 ${got.top}（期望 ${expected}）`)
  check('用例②上移后完整落在输入区上方', got.top + spec.h <= composer.top && got.top >= 0, `底边 ${got.top + spec.h} ≤ ${composer.top}，顶边 ${got.top} ≥ 0`)
}

// —— 用例 3：上下都放不下 → 保持原位（宁可压住，也不挪到视口外） ——
{
  const viewport = { w: 1280, h: 400 }
  const composer = { left: 0, right: 1000, top: 100, bottom: 300 }
  const spec = { anchor: 'tl', ox: 600, oy: 150, w: 300, h: 250 }
  const before = legacy(viewport, spec)
  const got = placeCard(viewport, composer, spec)
  check('用例③上下都放不下 → 保持原位', got.left === before.left && got.top === before.top, `下方需 ${composer.bottom + GAP + spec.h} > ${viewport.h}、上方需 ${composer.top - GAP - spec.h} < 0，故不动：${got.left},${got.top}`)
  check('用例③仍然没被推出视口', got.left >= 0 && got.top >= 0 && got.top + spec.h <= viewport.h, `顶边 ${got.top}、底边 ${got.top + spec.h} 都在 0–${viewport.h} 内`)
}

// —— 用例 4：不相交的卡一律原地不动（第 6 版语义：ox/oy 就是最终位置） ——
// 第 6 版之前这条对照的是「旧算法」；现在旧算法只剩「老存档怎么换算」一个用途，
// 换算完的落点就是 ox/oy，所以规格变成更硬的一条：不相交 ⇒ placeCard 不许改任何一个轴。
{
  const viewport = { w: 1280, h: 813 }
  const composer = { left: 0, right: 1000, top: 308, bottom: 546 }
  // 有的组合天然落进输入区（如 bl + h=280 → top=517 < 546），那种属于「相交」，归用例①②③。
  const anchors = ['tl', 'tr', 'bl', 'br']
  const specs = [
    { ox: 16, oy: 16, w: 360, h: 280 },
    { ox: 16, oy: 52, w: 240, h: 190 },
    { ox: 16, oy: 16, w: 320, h: 190 },
    { ox: 40, oy: 90, w: 200, h: 120 },
    { ox: 0, oy: 0, w: 300, h: 200 },
    { ox: 16, oy: 560, w: 240, h: 190 }
  ]
  let same = 0
  let total = 0
  let firstDiff = ''
  for (const anchor of anchors) {
    for (const base of specs) {
      const spec = settle(viewport, { anchor, ...base })
      const want = absOf(viewport, spec)
      if (hits(want.left, want.top, spec, composer)) continue // 相交的留给用例①②③
      const got = placeCard(viewport, composer, spec)
      total += 1
      if (want.left === got.left && want.top === got.top) same += 1
      else if (!firstDiff) firstDiff = `${anchor} ${JSON.stringify(base)}：应 ${want.left},${want.top} 实 ${got.left},${got.top}`
    }
  }
  check(
    '用例④不相交的卡原地不动（换算后的 ox/oy 就是最终位置）',
    total >= 12 && same === total,
    firstDiff || `不相交组合 ${total} 组，${same}/${total} 逐值一致`
  )
}

// —— 用例 5：composer 拿不到（null）→ 完全按 ox/oy 落位，不做任何避让 ——
// 注意先 settle：量不到输入区的时候卡片一定已经过 settleAnchors 了（layoutAll 里
// 换算排在测量之后、建卡之前），带着 anchor 直接进 placeCard 是第 5 版的走法。
{
  const viewport = { w: 1280, h: 813 }
  const spec = settle(viewport, { anchor: 'br', ox: 16, oy: 16, w: 360, h: 236 })
  const want = absOf(viewport, spec)
  const got = placeCard(viewport, null, spec)
  check('用例⑤量不到输入区（null）时不做避让', got.left === want.left && got.top === want.top, `应 ${want.left},${want.top} 实 ${got.left},${got.top}（换算后 ox/oy=${spec.ox},${spec.oy}）`)
}

// —— 用例 6：宽高比视口还大时也不出负坐标 ——
{
  const viewport = { w: 300, h: 200 }
  const spec = { anchor: 'br', ox: 16, oy: 16, w: 400, h: 300 }
  const got = placeCard(viewport, null, spec)
  check('用例⑥卡片大于视口时 left/top 收到 0，不出负值', got.left === 0 && got.top === 0, `实际 ${got.left},${got.top}`)
}

// —— 用例 7：避让不改 spec.ox/oy（冻结传入对象，写一下就会抛） ——
{
  const viewport = { w: 1280, h: 813 }
  const composer = { left: 0, right: 1000, top: 300, bottom: 500 }
  const spec = Object.freeze({ anchor: 'tl', ox: 600, oy: 400, w: 300, h: 200 })
  let threw = ''
  let got = null
  try {
    got = placeCard(viewport, composer, spec)
  } catch (error) {
    threw = error && error.message ? error.message : String(error)
  }
  check('用例⑦冻结 spec 后仍能算出位置（说明没写回 ox/oy）', !threw && got && got.top !== spec.oy, threw ? `抛错：${threw}` : `ox=${spec.ox} oy=${spec.oy} 原样，落点 top=${got.top}`)
}

// —— 用例 8：拖动后再重排（等价于重启）结果不变，位置不漂移 ——
{
  const viewport = { w: 1280, h: 813 }
  const composer = { left: 0, right: 1000, top: 308, bottom: 546 }
  const spec = { anchor: 'bl', ox: 16, oy: 16, w: 320, h: 400 }
  const first = placeCard(viewport, composer, spec)
  const second = placeCard(viewport, composer, spec)
  check(
    '用例⑧同一 spec 反复重排结果恒定（避让不写回 ox/oy，重启不漂移）',
    first.left === second.left && first.top === second.top && spec.ox === 16 && spec.oy === 16,
    `两次 ${first.left},${first.top} / ${second.left},${second.top}；spec 仍是 ox=16 oy=16`
  )
}

// —— 用例 9：真机 1280×813 —— 三张默认卡都不相交，审计卡满足验收要求的 y ——
// 输入区顶边实测会在 288 与 308 之间浮动（首屏引导块有无），两档都验一遍：默认布局必须
// 在「最紧的那一档」也不碰输入区，否则同一份代码在不同用户那里时好时坏。
{
  // _centerCol 在 x280 y0 w1000 h813；overlay 铺在它上面，故这里用 overlay 内坐标。
  const viewport = { w: 1000, h: 813 }
  // 与 client.js 的 defaults() 同值（改了默认值这里要跟着改，用例 9 就是它的守门人）。
  // 默认位仍按「角落 + 边距」写：出厂值就这么描述，settleAnchors 在第一次 layoutAll
  // 换算成绝对坐标。这里用 settle() 走同一条路，算出来的数才和真机一致。
  // 模型路由卡在 2026-11-13 收进了工单卡底部那一行（不再是一张卡），默认三张。
  const defaults = [
    { key: 'board', anchor: 'tr', ox: 16, oy: 16, w: 360, h: 256 },
    { key: 'audit', anchor: 'bl', ox: 16, oy: 16, w: 320, h: 190 },
    { key: 'clock', anchor: 'tl', ox: 16, oy: 52, w: 240, h: 190 }
  ]
  const problems = []
  const placed = {}
  for (const composerTop of [288, 308]) {
    const composer = { left: 0, right: 993, top: composerTop, bottom: composerTop + 238 }
    for (const raw of defaults) {
      const spec = settle(viewport, raw)
      const got = placeCard(viewport, composer, spec)
      placed[spec.key] = got
      const want = absOf(viewport, spec)
      const tag = `${spec.key}@${composerTop}`
      if (hits(got.left, got.top, spec, composer)) problems.push(`${tag} 仍压住输入区（${got.left},${got.top} w=${spec.w} h=${spec.h}）`)
      if (got.left < 0 || got.top < 0 || got.left + spec.w > viewport.w || got.top + spec.h > viewport.h) problems.push(`${tag} 出视口（${got.left},${got.top}）`)
      if (got.left !== want.left || got.top !== want.top) problems.push(`${tag} 默认位置被避让挪动（应 ${want.left},${want.top} 实 ${got.left},${got.top}）—— 默认值应自己就不相交`)
    }
  }
  check('用例⑨1280×813 下三张默认卡都不压输入区、不出视口、且无需避让（输入区顶边 288 与 308 两档）', problems.length === 0, problems.length ? problems.join('；') : `board ${placed.board.left},${placed.board.top} / audit ${placed.audit.left},${placed.audit.top} / clock ${placed.clock.left},${placed.clock.top}`)

  // 「贴在上边缘还是下边缘」这条规矩原先是给模型路由卡立的（它当年被压住过）。
  // 现在离输入区最近的是审计卡，同一个规矩照样适用，所以挪给它守。
  const audit = placed.audit
  const auditH = 190
  const composer = { top: 308, bottom: 546 }
  const belowOk = audit.top >= composer.bottom + GAP
  const aboveOk = audit.top <= composer.top - GAP - auditH
  check(
    '用例⑨审计卡 y 满足「y ≥ 546+gap 或 y ≤ 308-gap-h」',
    belowOk || aboveOk,
    `y=${audit.top}；下方线 ${composer.bottom + GAP}，上方线 ${composer.top - GAP - auditH}（取 ${belowOk ? '下方' : aboveOk ? '上方' : '都不满足'}）`
  )
}

// —— 用例 10：随机扫一遍，避让永远不把卡片推出视口 ——
{
  let bad = ''
  let count = 0
  for (const viewport of [{ w: 1000, h: 813 }, { w: 640, h: 480 }, { w: 1600, h: 900 }]) {
    for (const h of [150, 236, 300, 420]) {
      for (const anchor of ['tl', 'tr', 'bl', 'br']) {
        for (const top of [80, 200, 308, 420]) {
          for (const bottom of [top + 120, top + 238]) {
            const composer = { left: 0, right: viewport.w - 7, top, bottom }
            // settle 一下再扫：不换算的话 anchor 就是个被忽略的字段，四角扫出来
            // 全是同一个 (16,16)，这条用例的覆盖面会悄悄蒸发。
            const spec = settle(viewport, { anchor, ox: 16, oy: 16, w: Math.min(360, viewport.w), h })
            const got = placeCard(viewport, composer, spec)
            count += 1
            if (got.left < 0 || got.top < 0) bad = bad || `负坐标 ${got.left},${got.top}`
            if (got.left + spec.w > viewport.w) bad = bad || `${anchor}/h${h} 右出界 ${got.left + spec.w} > ${viewport.w}`
            if (got.top + spec.h > viewport.h) bad = bad || `${anchor}/h${h}/t${top} 下出界 ${got.top + spec.h} > ${viewport.h}`
          }
        }
      }
    }
  }
  check('用例⑩穷举 384 组组合，left/top ≥ 0 且右/下边从不超出视口', bad === '' && count === 384, bad || `${count} 组全部在界内`)
}

// —— 用例 11：宿主类名只按语义后缀匹配，源码里没有写死的 CSS Module 哈希前缀 ——
{
  const selectors = [...source.matchAll(/class\*="([^"]+)"/g)].map((m) => m[1])
  const bad = selectors.filter((sel) => !/^_[a-z][a-zA-Z]*$/.test(sel))
  check(
    '用例⑪class* 选择器只按语义后缀匹配，无写死的哈希前缀',
    selectors.length >= 3 && bad.length === 0,
    bad.length ? `可疑：${bad.join(', ')}` : `${selectors.length} 个：${selectors.join(', ')}`
  )
}

// —— 用例 12：避让只改 top，不改 left（卡片横向不跳） ——
// 四个角落换算出来的绝对坐标各不相同，但每一个都必须在避让前后保持 left 不变。
{
  const viewport = { w: 1280, h: 813 }
  const composer = { left: 0, right: 1000, top: 308, bottom: 546 }
  let drift = ''
  const seen = []
  for (const anchor of ['tl', 'tr', 'bl', 'br']) {
    const spec = settle(viewport, { anchor, ox: 16, oy: 16, w: 360, h: 300 })
    const want = absOf(viewport, spec)
    const got = placeCard(viewport, composer, spec)
    seen.push(`${anchor}→left ${spec.ox}`)
    if (got.left !== want.left) drift = `${anchor}: 换算后 left ${want.left} 避让后 ${got.left}`
  }
  check('用例⑫避让不改横向位置（left 恒等于换算后的 ox）', drift === '', drift || `4 个锚点 left 全部不变：${seen.join('，')}`)
}

// —— 用例 13：老客户端存下的旧几何必须被迁移掉 ——
// 实测过的真 bug：浏览器里存着 board h=340 / policy h=300，新默认值被旧的盖掉，避让两头都
// 放不下只能保持原位，卡片继续压在输入区上，看起来像「根本没修」。故布局换版本时几何必须重置。
{
  const legacySaved = JSON.stringify({
    // 注意：没有 layoutRev —— 这正是老版本写下的样子
    enabled: true,
    policy: { taskType: 'team', size: '中' },
    widgets: [
      { key: 'board', anchor: 'tr', ox: 16, oy: 16, w: 360, h: 340 },
      { key: 'audit', anchor: 'bl', ox: 16, oy: 16, w: 320, h: 190 },
      { key: 'clock', anchor: 'tl', ox: 16, oy: 52, w: 240, h: 190, mode: 'notes' }
    ]
  })
  const store = new Map([['dsh.butler.client.v1', legacySaved]])
  // 换一个能返回旧值的 localStorage，再装一遍 client.js，取它迁移后的状态。
  let reread = null
  const win2 = { __ModuleLoader__: { load: (spec) => { reread = spec } } }
  const storage2 = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, v),
    removeItem: (k) => store.delete(k)
  }
  new Function('window', 'localStorage', source)(win2, storage2)
  const plugin2 = reread && typeof reread.factory === 'function' ? reread.factory() : null
  const migrated = plugin2 && typeof plugin2.loadState === 'function' ? plugin2.loadState() : null
  const byKey = {}
  if (migrated) for (const spec of migrated.widgets) byKey[spec.key] = spec
  check(
    '用例⑬旧版本存下的几何被迁移：board 回 256',
    migrated && byKey.board.h === 256,
    migrated ? `board h=${byKey.board.h}（旧存 340）` : '没拿到迁移后的状态'
  )
  // 便签在 layoutRev 5 里从 clock 卡的 mode 拆成独立卡：旧档 clock+mode:'notes' 的条目
  // 必须真的变成一张 notes 卡（在 extra 通道里，key 以 notes 开头），clock 自己不再带 mode。
  const notesCards = migrated
    ? [...migrated.widgets, ...(Array.isArray(migrated.extra) ? migrated.extra : [])].filter((spec) => /^notes/.test(spec.key))
    : []
  check(
    '用例⑬迁移保留用户偏好（开关、任务类型、尺寸、便签拆成独立卡）',
    Boolean(migrated) &&
      migrated.enabled === true &&
      migrated.policy.taskType === 'team' &&
      migrated.policy.size === '中' &&
      byKey.clock.mode === undefined &&
      notesCards.length === 1 &&
      notesCards[0].type === 'notes',
    migrated
      ? `enabled=${migrated.enabled} taskType=${migrated.policy.taskType} size=${migrated.policy.size} clock.mode=${byKey.clock.mode} notes 卡=${
          notesCards.length ? notesCards.map((spec) => `${spec.key}/${spec.type} ${spec.anchor} ${spec.ox},${spec.oy} ${spec.w}×${spec.h}`).join(', ') : '没有'
        }`
      : '没有状态'
  )
  // 迁移后的四张卡在真机上必须自己就不相交 —— 这才是「修好了」的最终判据。
  const viewport = { w: 1000, h: 813 }
  const composer = { left: 0, right: 993, top: 308, bottom: 546 }
  const bad = []
  if (migrated) {
    for (const spec of migrated.widgets) {
      const got = placeCard(viewport, composer, spec)
      if (hits(got.left, got.top, spec, composer)) bad.push(`${spec.key} 仍压输入区`)
    }
  }
  check('用例⑬迁移后三张卡在 1280×813 下都不压输入区', migrated && bad.length === 0, bad.length ? bad.join('；') : '全部避开')
}

// —— 用例 14：同版本内的用户拖动必须保留（不能为了修 bug 把用户布局也清了） ——
// 旧存档里的 `enabled:false` 不再生效：那个总闸已经拆了，界面常驻。
{
  // 布局版本必须跟着 client.js 走 —— 写死数字会在下次改 LAYOUT_REV 时把这条用例变成假绿/假红。
  const revMatch = source.match(/\bLAYOUT_REV\s*=\s*(\d+)/)
  const layoutRev = revMatch ? Number(revMatch[1]) : NaN
  const saved = JSON.stringify({
    layoutRev,
    policy: { taskType: '', size: '' },
    widgets: [
      { key: 'board', anchor: 'tl', ox: 40, oy: 90, w: 300, h: 200, mode: 'clock' },
      { key: 'audit', anchor: 'bl', ox: 16, oy: 16, w: 320, h: 190, mode: 'clock' },
      { key: 'clock', anchor: 'tl', ox: 16, oy: 52, w: 240, h: 190, mode: 'clock' }
    ]
  })
  let reread = null
  const win3 = { __ModuleLoader__: { load: (spec) => { reread = spec } } }
  const storage3 = { getItem: () => saved, setItem: () => {}, removeItem: () => {} }
  new Function('window', 'localStorage', source)(win3, storage3)
  const plugin3 = reread && typeof reread.factory === 'function' ? reread.factory() : null
  const kept = plugin3 && typeof plugin3.loadState === 'function' ? plugin3.loadState() : null
  const board = kept ? kept.widgets.find((w) => w.key === 'board') : null
  check(
    '用例⑭同一布局版本内用户的拖动保留，且界面不再有总闸',
    Number.isFinite(layoutRev) &&
      board &&
      board.anchor === 'tl' &&
      board.ox === 40 &&
      board.oy === 90 &&
      board.w === 300 &&
      board.h === 200 &&
      kept.enabled === true,
    Number.isFinite(layoutRev)
      ? board
        ? `layoutRev=${layoutRev}（从 client.js 解析）board ${board.anchor} ${board.ox},${board.oy} ${board.w}×${board.h}，enabled=${kept.enabled}`
        : '没有状态'
      : '没能从 client.js 解析出 LAYOUT_REV'
  )
}

// —— 用例 15：灯柱与输入区、卡片的几何关系（第 7 批：灯柱移出输入框底栏） ——
// 灯柱早先靠 CSS 的 bottom:12px 贴窗口底边，真机上正好压在输入框那一行。现在它挂在
// 「输入区顶边 - LAMP_GAP」上，所以这里直接从源码解析三个常量，把不等式钉住：
//   · 正常态：strip 底边 = composer.top - LAMP_GAP < composer.top ⇒ 与输入区不相交；
//   · 兜底态：量不到输入区时退回 CSS 的 bottom:12px，strip 占 [H-12-34, H-12]，
//     而卡片可用高度已扣掉 CHROME_FOOTPRINT ⇒ 卡片最低边 H-58，两者差 12px 不重叠。
// 改灯柱高度或落位必须同步 CHROME_FOOTPRINT，这条用例就是那个「必须」的守门人。
{
  const num = (name) => {
    const match = source.match(new RegExp('\\b' + name + '\\s*=\\s*(\\d+)'))
    return match ? Number(match[1]) : NaN
  }
  const lampHeight = num('LAMP_HEIGHT')
  const lampGap = num('LAMP_GAP')
  const footprint = num('CHROME_FOOTPRINT')
  const viewportH = 813
  const composerTop = 308
  const stripTop = composerTop - lampGap - lampHeight
  const stripBottom = composerTop - lampGap
  const cssFallbackBottom = viewportH - 12
  const cssFallbackTop = cssFallbackBottom - lampHeight
  const cardFloor = viewportH - footprint
  const ok =
    Number.isFinite(lampHeight) &&
    Number.isFinite(lampGap) &&
    Number.isFinite(footprint) &&
    lampHeight > 0 &&
    stripTop >= 0 &&
    stripBottom <= composerTop &&
    footprint >= lampHeight + 12 + GAP &&
    cardFloor <= cssFallbackTop
  check(
    '用例⑮灯柱不压输入区，且兜底贴底时也不压卡片',
    ok,
    Number.isFinite(lampHeight) && Number.isFinite(lampGap) && Number.isFinite(footprint)
      ? `LAMP_HEIGHT=${lampHeight} LAMP_GAP=${lampGap} CHROME_FOOTPRINT=${footprint}；正常态 strip 占 ${stripTop}–${stripBottom}，输入区顶边 ${composerTop}（差 ${lampGap}px）；兜底态 strip 占 ${cssFallbackTop}–${cssFallbackBottom}，卡片最低边 ${cardFloor}（差 ${cssFallbackTop - cardFloor}px）`
      : `解析不到常量：LAMP_HEIGHT=${lampHeight} LAMP_GAP=${lampGap} CHROME_FOOTPRINT=${footprint}`
  )
  // 灯柱高度必须与 CSS 的 .dbutler-strip{height:34px} 一致：一边是排版、一边是几何，
  // 两边不同步时 strip 会从算出来的位置溢出或留空，肉眼就是「灯柱飘在输入框上」。
  // CSS 是一行一条字符串拼起来的，.dbutler-strip 那条还没走到「}」就断在引号上了，
  // 所以这里一直读到行尾（到 ' 或 " 或 } 为止），不能只匹配到「}」。
  const cssMatch = source.match(/\.dbutler-strip\{[^'}"]*height:(\d+)px/)
  check(
    '用例⑮灯柱几何高度与 CSS 高度一致（34 那边排版、这边几何）',
    Boolean(cssMatch) && Number(cssMatch[1]) === lampHeight,
    cssMatch ? `CSS height=${cssMatch[1]}px，LAMP_HEIGHT=${lampHeight}` : '没在 client.js 里找到 .dbutler-strip 的高度'
  )
}

// —— 用例 16：矮窗口下的退路（placeLampStrip 的三段落位） ——
// 正常态 strip 挂「输入区顶边 - LAMP_GAP - LAMP_HEIGHT」，一旦窗口矮到 thatTop < 0，
// 就改挂输入区下面，下面也塞不下才钉 0。这里把这三段写成可读的规格，逐档对账：
// 任何一档都不许与输入区相交；能放进容器就绝不溢出容器。
{
  const lampHeight = 34
  const lampGap = 10
  const spec = (overlayH, composerTop) => {
    const above = Math.round(composerTop - lampGap - lampHeight)
    if (above >= 0) return above
    const below = Math.round(composerTop + 238 + lampGap)
    const limit = Math.round(overlayH - lampHeight)
    return below <= limit ? below : 0
  }
  const cases = []
  for (const overlayH of [200, 320, 420, 600, 813, 1200]) {
    for (const composerTop of [0, 40, 80, 200, 308, 500, 700]) {
      if (composerTop + 238 > overlayH) continue
      cases.push({ overlayH, composerTop, stripTop: spec(overlayH, composerTop) })
    }
  }
  const composerBottomOf = (composerTop) => composerTop + 238
  const hitsComposer = (c) => {
    const stripBottom = c.stripTop + lampHeight
    return stripBottom > c.composerTop && c.stripTop < composerBottomOf(c.composerTop)
  }
  const overflowing = cases.filter((c) => c.stripTop < 0 || c.stripTop + lampHeight > c.overlayH)
  const overlapping = cases.filter(hitsComposer)
  check(
    '用例⑯矮窗口下灯柱也不压输入区、不溢出容器',
    cases.length > 0 && overlapping.length === 0 && overflowing.length === 0,
    overlapping.length === 0 && overflowing.length === 0
      ? cases.length + ' 档组合全部满足：无相交、无溢出（含输入区顶边 0 / 容器 200 高这种极端档）'
      : '相交 ' + overlapping.length + ' 档、溢出 ' + overflowing.length + ' 档；首个：' + JSON.stringify(overlapping[0] || overflowing[0])
  )
  // 极端档必须落到「钉 0」这条退路上，并且肉眼仍可见（不是被塞到容器外）。
  const extreme = spec(120, 0)
  check(
    '用例⑯容器矮到两头都放不下时钉在 0，不消失',
    extreme === 0,
    'overlayH=120 composerTop=0 → stripTop=' + extreme + '（期望 0）'
  )
  // 规格对账之外，再钉一条「代码里真有这三段」：上面那个 spec() 是照着规格重写的，
  // 一旦 client.js 的 placeLampStrip 被改回「只挂上沿、放不下就算了」，规格用例还是绿的。
  const lampBody = (() => {
    const at = source.indexOf('function placeLampStrip(')
    if (at === -1) return ''
    const next = source.indexOf('\n    function ', at + 10)
    return source.slice(at, next === -1 ? at + 1600 : next)
  })()
  check(
    '用例⑯placeLampStrip 里真有「下面」与「钉 0」两段退路',
    lampBody.includes('composer.bottom + LAMP_GAP') && /\?\s*below\s*:\s*0/.test(lampBody),
    lampBody === '' ? '没找到 function placeLampStrip(' : '上沿 → 输入区下方 → 0 三段都在'
  )
}

// —— 汇总 ——
console.log('=== 逐项结果 ===')
for (const row of rows) console.log('  ' + (row.ok ? 'PASS' : 'FAIL') + '  ' + row.name + '  —— ' + row.evidence)
const failed = rows.filter((row) => !row.ok)
console.log('')
console.log('合计 ' + rows.length + ' 项，通过 ' + (rows.length - failed.length) + ' 项，失败 ' + failed.length + ' 项')
if (failed.length > 0) {
  console.log('失败项：')
  for (const row of failed) console.log('  - ' + row.name + '：' + row.evidence)
}
process.exit(failed.length === 0 ? 0 : 1)
