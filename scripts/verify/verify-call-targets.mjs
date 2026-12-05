#!/usr/bin/env node
/**
 * 接线审计：找出「调用点存在、但对象不存在或不生效」的代码。
 *
 * 为什么需要这个：本仓库反复出现同一类问题 —— 产出物可测、可复算、全绿，
 * 但它不接在真实路径上。已经踩过五次：
 *
 *   1. `gateFor()` 有定义有测试，全仓库零调用点（三档权限从来没生效）
 *   2. `describeMode()` 同样零调用点
 *   3. `renderAllOfType('policy')` 有调用点，但 `policy` 不在 `WIDGET_TYPES` 里
 *      → `typeOfSpec` 永不返回它 → 每次都空转，`drawn` 恒 0
 *   4. `butler.permission.mode` 配置项可写，改了没有任何行为差异
 *   5. 灯柱只订 `session/event` 捞 token，从不订 `agent/status` → 状态栏永远「没有在跑的任务」
 *
 * 前两种（零调用点）靠人看代码能发现；第三种最阴 —— grep 得到调用点，
 * 看起来一切正常，只有顺着 `typeOfSpec` 读下去才知道对象根本不存在。
 *
 * 本脚本把可机械判定的部分钉住。它不追求覆盖全部接线问题，
 * 只保证「已知踩过的这几类」不会再回来。
 *
 * 跑法：node scripts/verify/verify-call-targets.mjs
 * 退出码：0 = 无问题；1 = 有问题（逐条打印）
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG = resolve(HERE, '..', '..')

/** 去掉注释与字符串字面量里的内容，避免注释中的示例被当成真调用。 */
function stripCommentsAndStrings(text) {
  // 块注释 → 空
  let out = text.replace(/\/\*[\s\S]*?\*\//g, '')
  // 行注释 → 空（不处理 URL 里的 //，本仓库没有裸 URL 出现在代码行的情况）
  out = out.split('\n').map((line) => {
    const idx = line.indexOf('//')
    if (idx < 0) return line
    // 只在 // 前面不是 : 时当注释（避免切到 https://）
    if (line[idx - 1] === ':') return line
    return line.slice(0, idx)
  }).join('\n')
  // 模板串与单双引号串 → ''（保留结构，不保留内容）
  out = out.replace(/`(?:[^`\\]|\\.)*`/g, "''")
  out = out.replace(/'(?:[^'\\]|\\.)*'/g, "''")
  out = out.replace(/"(?:[^"\\]|\\.)*"/g, "''")
  return out
}

const rows = []
const check = (name, ok, evidence) => rows.push({ name, ok, evidence })

// ── ① renderAllOfType 的实参必须在 WIDGET_TYPES 里 ─────────────
const client = readFileSync(join(PKG, 'client.js'), 'utf8')
const clientCode = stripCommentsAndStrings(client)

const widgetBlock = /const WIDGET_TYPES = \{([\s\S]*?)\n\s{4}\}/.exec(clientCode)
const widgetKeys = widgetBlock
  ? [...widgetBlock[1].matchAll(/^\s{6}(\w+):\s*\{/gm)].map((m) => m[1])
  : []

// 实参本身是字符串，被 strip 成了 ''，所以这一项要用原文本查，但只查「非注释行」
const callArgs = new Set()
for (const raw of client.split('\n')) {
  const line = raw.trim()
  if (line.startsWith('//') || line.startsWith('*')) continue
  for (const m of raw.matchAll(/renderAllOfType\('(\w+)'\)/g)) callArgs.add(m[1])
}
const orphanCalls = [...callArgs].filter((arg) => !widgetKeys.includes(arg))

check('① renderAllOfType 的实参都在 WIDGET_TYPES 里（指向不存在组件的调用 = 空转）',
  orphanCalls.length === 0,
  orphanCalls.length === 0
    ? `组件 ${widgetKeys.length} 种，实参 ${callArgs.size} 种，全部命中`
    : `指向不存在组件：${orphanCalls.join(' / ')}（组件只有 ${widgetKeys.join(' / ')}）`)

// ── ② 关键纯函数必须有真实调用点（不只在测试里）─────────────
const srcFiles = []
;(function walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '.git') continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) walk(full)
    else if (full.endsWith('.js')) srcFiles.push(full)
  }
})(join(PKG, 'src'))

const productionText = srcFiles.map((file) => stripCommentsAndStrings(readFileSync(file, 'utf8'))).join('\n')
const countUses = (name) => (productionText.match(new RegExp(`\\b${name}\\s*\\(`, 'g')) || []).length

for (const fn of ['gateFor']) {
  const uses = countUses(fn)
  check(`② ${fn}() 有至少一个真实调用点（定义处不算）`, uses > 0,
    uses > 0 ? `命中 ${uses} 处调用` : '零调用点 —— 它的测试全绿但线上从不经过它')
}

// ── ③ 灯柱必须订运行态事件，不能只订 token 样本 ──────────────
// 用未剥字符串的原文查：要断言的就是那个字符串字面量本身，
// 剥了它就一定查不到（本脚本第一版就栽在这，误报成「没订」）。
const trackerRaw = readFileSync(join(PKG, 'src', 'host', 'rate-tracker.js'), 'utf8')
const trackerCode = stripCommentsAndStrings(trackerRaw)
// 去掉注释后再找常量名的「使用」，避免只在注释里提过就算。
const subscribesStatus = trackerCode.includes('STATUS_EVENT') && trackerRaw.includes("'agent/status'")
check('③ 灯柱订了运行态事件 agent/status（只订 session/event 会让状态栏永远不动）',
  subscribesStatus,
  subscribesStatus
    ? '已订 agent/status，运行态与 token 样本两条通道都在'
    : '只订了 session/event，团队成员的运行看不见')

// ── ④ mousemove 路径上不许出现 getBoundingClientRect（强制同步布局）──
const dragBlock = /function attachDrag\([\s\S]*?\n    \}/.exec(clientCode)
const dragText = dragBlock ? dragBlock[0] : ''
// 允许 measureComposer 在冻结快照里被间接调用；不许在 move 处理函数体里直接量
const moveBody = /const move = [\s\S]*?\n        \}/.exec(dragText)
const directMeasure = moveBody ? /getBoundingClientRect/.test(moveBody[0]) : false
check('④ 拖动 move 处理函数里没有 getBoundingClientRect（有就是每帧强制同步布局）',
  !directMeasure,
  directMeasure ? 'move 里直接量了布局，拖动会卡' : '未直接量，测量走冷冻快照')

// ── ⑤ 注释里提到的文件必须真的存在 ─────────────────────────
//
// 已经清过四轮：docs/架构.md、docs/审查清单.md、docs/修复记录.md（三份都不存在）、
// src/services/startup-scan.js（实现其实在 core/state-machine.js）、
// scripts/verify/verify-bridge-e2e.mjs（实际叫 verify-sse-live.mjs）。
// 这类死引用不报错、不影响运行，但会让后来人去找一个永远找不到的文件。

import { existsSync } from 'node:fs'
const deadRefs = []
;(function scanRefs() {
  const targets = []
  ;(function collect(dir) {
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry === '.git') continue
      const full = join(dir, entry)
      if (statSync(full).isDirectory()) collect(full)
      else if (full.endsWith('.js') || full.endsWith('.mjs')) targets.push(full)
    }
  })(PKG)
  for (const file of targets) {
    const lines = readFileSync(file, 'utf8').split('\n')
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim()
      if (!trimmed.startsWith('//') && !trimmed.startsWith('*')) continue
      for (const m of lines[i].matchAll(/`((?:src|scripts|tests|docs)\/[\w/\-]+\.(?:js|mjs|md))`/g)) {
        if (!existsSync(join(PKG, m[1]))) deadRefs.push(file.replace(PKG + '/', '') + ':' + (i + 1) + ' -> ' + m[1])
      }
    }
  }
})()

check('⑤ 注释里提到的文件都存在（死引用会让人去找一个永远找不到的文件）',
  deadRefs.length === 0,
  deadRefs.length === 0 ? '无死引用' : deadRefs.slice(0, 4).join(' | '))

// ── ⑥ 文档里声称「已接线 / 零调用方」必须与代码一致 ──────────────
//
// `docs/调度与成本.md` §1.5.1 明写「第 2 层还没有接线，judge() 零调用方」。
// 这条一旦接线了，文档就变成假话；反过来，文档说接了而代码没接更糟。
// 所以把它做成双向判据：文档的说法与 grep 的实际结果必须相符。

const schedDocPath = join(PKG, 'docs', '调度与成本.md')
const hasJudgeZeroClaim = existsSync(schedDocPath)
  && /judge\(\)\s*(目前)?零调用方/.test(readFileSync(schedDocPath, 'utf8'))
const judgeSrc = []
;(function collectJudge(dir) {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules') continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) collectJudge(full)
    else if (full.endsWith('.js')) judgeSrc.push(full)
  }
})(join(PKG, 'src'))
// 只数「真调用」，排除定义行与注释
let judgeCalls = 0
for (const file of judgeSrc) {
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const s = line.trim()
    if (s.startsWith('//') || s.startsWith('*')) continue
    if (/function\s+judge\s*\(/.test(s)) continue
    if (/\bjudge\s*\(/.test(s)) judgeCalls += 1
  }
}
check('⑥ 文档声称「judge() 零调用方」与代码实际一致（接线后要同步改文档，不许留假话）',
  hasJudgeZeroClaim === (judgeCalls === 0),
  hasJudgeZeroClaim
    ? (judgeCalls === 0 ? '文档说零调用方，实测确实 0 处' : `文档说零调用方但实测 ${judgeCalls} 处 —— 文档过时了`)
    : (judgeCalls === 0 ? '文档没写这条结论，但实际是 0 处（建议写清）' : `已接线 ${judgeCalls} 处，文档没提`))

// ── ⑦ 每条注册的路由都要有真实调用断言 ────────────────────────────
//
// 事故（2026-12-04，maker-ui 复现）：`/kb/search` 的 handler 调 `readOrgState`
// 时抛 `not defined` → 500。而 `smoke` 当时全绿 1303/1303 —— 因为冒烟根本不经过
// 这条路由。
//
// 主控当时只看「export 在不在」，maker-ui 看「handler 跑不跑得起来」。
// 两个判据都对，但都不够。这条把「有没有人真的调过它」钉成判据。

const indexPath = join(PKG, 'src', 'web', 'index.js')
const indexSrc2 = readFileSync(indexPath, 'utf8')
const registered = [...indexSrc2.matchAll(/BRIDGE_PATHS\.(\w+)/g)].map((m) => m[1])
const uniqueRegistered = [...new Set(registered)]

// 在 tests/ 里找「真的发请求 / 真的调 handler」的痕迹
const testCorpus = (() => {
  const out = []
  ;(function collect(dir) {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry)
      if (statSync(full).isDirectory()) collect(full)
      else if (full.endsWith('.mjs')) out.push(readFileSync(full, 'utf8'))
    }
  })(join(PKG, 'tests'))
  return out.join('\n')
})()

// 判据：测试里出现该路径的字符串、或出现对应 handler 名，都算被覆盖
const uncovered = uniqueRegistered.filter((name) => {
  const pathFragment = name.replace(/([A-Z])/g, (m) => m.toLowerCase())
  const handlerName = name.endsWith('Search') ? 'kbSearchRoute'
    : name.endsWith('Inbound') ? 'imInboundRoute'
    : name + 'Route'
  return !testCorpus.includes(handlerName) && !new RegExp(name, 'i').test(testCorpus)
})

check('⑦ 每条注册的路由都在测试里被真实调用过（smoke 绿 ≠ 路由活着）',
  uncovered.length === 0,
  uncovered.length === 0
    ? `${uniqueRegistered.length} 条路由都有测试痕迹`
    : '无测试痕迹：' + uncovered.join(' / '))

// ── ⑧ 装配期监听的断言要列集合，不能只写数字 ──────────────────────
//
// 事故：加 t21 的 `tools/pre-execute` 闸门后，`suite-team` 的
// 「监听两事件」`listeners.length === 2` 红了。
//
// 这条断言的意图是「装配期挂的就这几个，不许偷偷多挂」，不是「恰好两个」。
// 只写数字的话，每加一个监听都要猜「多的那个是什么」，而且猜错也能改绿。
// 正确写法是显式列出集合。

const teamTest = readFileSync(join(PKG, 'tests', 'suite-team.mjs'), 'utf8')
const bareCountAssertion = /listeners\.length\s*===\s*\d+/.test(teamTest)
const hasSetAssertion = /tools\/pre-execute/.test(teamTest) && /commands\/change/.test(teamTest)
check('⑧ 监听的断言验集合而不是裸数字（数字变了还得猜多的那个是什么）',
  !bareCountAssertion || hasSetAssertion,
  bareCountAssertion && hasSetAssertion
    ? '同时有数字与集合断言（可接受）'
    : bareCountAssertion
      ? '只有裸数字断言 —— 加一个监听就得改数字，且猜不出多的是什么'
      : '用集合断言，加监听时能看出多了哪个')

// ── 输出 ────────────────────────────────────────────────────
let failed = 0
for (const row of rows) {
  console.log(`  ${row.ok ? 'ok  ' : 'FAIL'}  ${row.name}`)
  console.log(`        实测：${row.evidence}`)
  if (!row.ok) failed += 1
}
console.log('')
console.log(`合计 ${rows.length} 条：ok ${rows.length - failed} / fail ${failed}`)
process.exit(failed === 0 ? 0 : 1)
