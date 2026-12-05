#!/usr/bin/env node
/**
 * 验证「禁用插件后槽位里的东西真的消失」。
 *
 * 跑法：node plugins/dsh-butler/scripts/verify/verify-slot-cleanup.mjs
 * 退出码：0 = 全绿；1 = 有失败。
 *
 * ## 为什么需要这个脚本（一个用户报的真 bug）
 *
 * 用户原话：「禁用插件后，小组件等还是显示」。
 *
 * 根因：`dispose()` 只删了自己 `appendChild` 的 `root`，**完全没碰 slot 里的节点**
 * （实测：改动前 dispose 里对 slot / dbw-layer 的引用为 0）。而宿主给的 slot 注册面
 * **没有移除方法**（`ui-sidebar` 只有 entriesOfSlot/inject/register/resolveSlotLabel/subscribe，
 * `ui-layout` 只有 entries/provideRoot/register/subscribe）。所以插件侧没有任何 API
 * 能撤回一次 `slots.register()`。
 *
 * 唯一可行的修法：卸载时把自己渲染进 slot 的节点从 DOM 上清掉。
 *
 * ## 这个脚本守什么
 *
 *   ① 每个 slot 组件的根节点都带 `data-butler-slot="<slot 名>"`（首选判据）
 *   ② `dispose()` 真的调用了清理函数（不是只定义了没接）
 *   ③ 清理函数对「有标记」和「只有类名」两种节点都能清掉
 *   ④ 清理**不动别人的节点**（这个比③更重要：清错了比没清更糟）
 *
 * ## 反向插桩口径
 *
 * 把 `dispose()` 里那行 `clearMountedSlots()` 注释掉 → ② 必红。
 * 把 mount 层的 Tagged 包装去掉 → ① 必红。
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

const source = readFileSync(CLIENT, 'utf8')

// ── ① dispose 真的接了清理 ─────────────────────────────────────────────
//
// 判据是「dispose 函数体内出现了 clearMountedSlots() 调用」，不是「文件里有这个函数」。
// 两者的区别正是这次 bug 的形状：函数写好了但没人调。
{
  const disposeAt = source.indexOf('function dispose()')
  // dispose 的结束：下一个同级 `function ` 或 `\n    }` 形式的收尾
  const afterDispose = source.slice(disposeAt + 10)
  const endOffset = afterDispose.search(/\n    \}\n/)
  const body = endOffset >= 0 ? afterDispose.slice(0, endOffset) : afterDispose.slice(0, 4000)

  // **必须剔掉注释行再判。**
  //
  // 这条判据第一版写成 `/clearMountedSlots\(\)/.test(body)`，反向插桩时把调用
  // 注释成了 `// clearMountedSlots()  <- 插桩`，结果它**仍然全绿** ——
  // 因为正则匹配到了注释里那串字。这是「断言看着在守、实际空过」的又一例，
  // 而且正好发生在一个专门用来抓「没接线」的判据上。
  //
  // 剔注释的写法：按行过滤掉以 // 或 * 开头的行，再判。
  const codeOnly = body
    .split('\n')
    .filter((line) => {
      const t = line.trim()
      return t !== '' && !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*')
    })
    .join('\n')

  const wired = /clearMountedSlots\(\)/.test(codeOnly)
  check(
    '① dispose() 函数体内真的调了 clearMountedSlots()（剔掉注释后判，注释掉不算接线）',
    wired,
    wired ? '已接线' : '没接线（或只写在注释里）—— 这正是「禁用后小组件还在」的原因',
  )
}

// ── ② 清理函数存在且按 data-butler-slot 找 ─────────────────────────────
{
  const hasFn = /function clearMountedSlots\(\)/.test(source)
  check('② clearMountedSlots() 函数存在', hasFn, hasFn ? 'ok' : '缺失')

  const usesAttr = /querySelectorAll\('\[data-butler-slot="/.test(source)
  check(
    '② 清理按 [data-butler-slot="…"] 定位（首选判据，比类名准）',
    usesAttr,
    usesAttr ? 'ok' : '没按属性找 —— 只能靠类名兜底，容易漏',
  )

  const hasClassFallback = /record\.className/.test(source) && /querySelectorAll\('\.' \+ record\.className\)/.test(source)
  check(
    '② 类名兜底存在（热重载时上一版节点没有属性，只能按类名找）',
    hasClassFallback,
    hasClassFallback ? 'ok' : '缺兜底',
  )
}

// ── ③ mount 层统一给根节点打标 ─────────────────────────────────────────
//
// 判据：mount() 里有 Tagged 包装，且传进 slots.register 的是 Tagged 而不是 Component。
// 逐个组件手写五处必然漏一两处，所以这个包装必须在 mount 层。
{
  const taggedAt = source.indexOf('const Tagged = (props)')
  check('③ mount 层有 Tagged 包装（统一给根节点打标，不靠逐个组件手写）', taggedAt > 0, taggedAt > 0 ? 'ok' : '缺失')

  const tagProp = /'data-butler-slot': spec\.name/.test(source)
  check('③ Tagged 加的是 data-butler-slot={slot 名}', tagProp, tagProp ? 'ok' : '属性名或取值不对')

  const registers = source.match(/slots\.register\(spec,\s*(\w+)\)/)
  const regTarget = registers ? registers[1] : '(没找到 register 调用)'
  check(
    '③ 注册进 slot 的是 Tagged 而不是原始 Component',
    regTarget === 'Tagged',
    '实际注册的是 ' + regTarget,
  )
}

// ── ④ 用最小 DOM 桩真跑一遍清理（行为，不只是读源码）──────────────────
//
// 造一棵假 DOM：两个「自己的」节点（一个有属性、一个只有类名）+ 一个「别人的」节点。
// 断言：前两个被清掉、第三个原样留着。
{
  const makeNode = (attrs, classes) => ({
    parentNode: null,
    _removed: false,
    getAttribute: (name) => attrs[name] ?? null,
    classList: { contains: (c) => classes.includes(c) },
    matches(selector) {
      const attrMatch = selector.match(/^\[([\w-]+)="([^"]*)"\]$/)
      if (attrMatch) return attrs[attrMatch[1]] === attrMatch[2]
      const classMatch = selector.match(/^\.([\w-]+)$/)
      if (classMatch) return classes.includes(classMatch[1])
      return false
    },
  })

  // 从源码里抠出 clearMountedSlots + mountedSlots + SLOT_CLASS_OF_ID 求值。
  // 不整包加载 client.js：那需要 __ModuleLoader__ 与 React，太重且与本判据无关。
  const mountedSlotsDecl = 'const mountedSlots = []'
  const classOfDecl = source.match(/const SLOT_CLASS_OF_ID = \{[\s\S]*?\n    \}/)
  const fnDecl = source.match(/function clearMountedSlots\(\) \{[\s\S]*?\n    \}/)

  check('④ 能从源码里取到 SLOT_CLASS_OF_ID', Boolean(classOfDecl), classOfDecl ? 'ok' : '缺失')
  check('④ 能从源码里取到 clearMountedSlots', Boolean(fnDecl), fnDecl ? 'ok' : '缺失')

  if (classOfDecl && fnDecl) {
    const makeNode = (attrs, classes) => ({
      parentNode: null,
      _removed: false,
      matches(selector) {
        const attrMatch = selector.match(/^\[([\w-]+)="([^"]*)"\]$/)
        if (attrMatch) return attrs[attrMatch[1]] === attrMatch[2]
        const classMatch = selector.match(/^\.([\w-]+)$/)
        if (classMatch) return classes.includes(classMatch[1])
        return false
      },
    })

    // 三个节点：两个是本插件渲染出去的（一个带属性、一个只有类名），一个是宿主的。
    const mineByAttr = makeNode({ 'data-butler-slot': 'shell.overlay' }, ['dbw-layer'])
    const mineByClass = makeNode({}, ['dbw-whale'])
    const others = makeNode({ 'data-something': 'x' }, ['some-host-class'])

    const all = [mineByAttr, mineByClass, others]
    const fakeDocument = {
      querySelectorAll(selector) {
        return all.filter((n) => !n._removed && n.matches(selector))
      },
    }
    for (const n of all) n.parentNode = { removeChild(node) { node._removed = true } }

    // 求值时把 mountedSlots 做成可注入的：函数体里引用的是闭包变量，
    // 所以把它的声明一起拼进去，并在清空后再看长度。
    const program = [
      classOfDecl[0],
      "const mountedSlots = [",
      "  { name: 'shell.overlay', className: 'dbw-layer' },",
      "  { name: 'conversation.hero.brand.mark', className: 'dbw-whale' },",
      "]",
      fnDecl[0],
      'clearMountedSlots()',
      'return mountedSlots.length',
    ].join('\n')

    let leftover = -1
    let evalError = ''
    try {
      leftover = new Function('document', 'console', program)(fakeDocument, { warn() {} })
    } catch (error) {
      evalError = error && error.message ? error.message : String(error)
    }

    check('④ 清理函数能被独立求值（不依赖 React / 宿主）', evalError === '', evalError || 'ok')
    check(
      '④ 有属性的节点被清掉',
      mineByAttr._removed === true,
      'removed=' + mineByAttr._removed,
    )
    check(
      '④ 只有类名的节点也被清掉（热重载残留靠这条）',
      mineByClass._removed === true,
      'removed=' + mineByClass._removed,
    )
    check(
      '④ 不碰别人的节点（清错比没清更糟）',
      others._removed === false,
      'host node removed=' + others._removed + '（必须为 false）',
    )
    check('④ 清理后登记表清空（下次装配不重复清旧记录）', leftover === 0, 'leftover=' + leftover)
  }
}

// ── 汇总 ───────────────────────────────────────────────────────────────
const failed = rows.filter((r) => !r.ok)
for (const row of rows) {
  console.log((row.ok ? 'PASS  ' : 'FAIL  ') + row.name + '  —— ' + row.evidence)
}
console.log('')
// 这行格式与其它 verify 脚本统一：smoke 的 parseVerifySummary 只认
// 「合计 N 项，通过 M 项」，写成别的形状会被判成「没有总结行」。
console.log(`合计 ${rows.length} 项，通过 ${rows.length - failed.length} 项，失败 ${failed.length} 项`)
process.exit(failed.length === 0 ? 0 : 1)
