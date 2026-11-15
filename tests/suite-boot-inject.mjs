/**
 * 启动链路的回归网兜 —— 钉住「客户端到底有没有真的跑起来」这件事。
 *
 * 为什么单独一套：
 *   真机上出现过「模块被 prefetch 了 123 次、工厂函数单独跑也不抛，但 apply 一次都没执行」，
 *   而界面看起来只是「什么都没有」。根因是 cordis 层 export inject 写了宿主没提供的服务：
 *   inject 是硬要求，缺一个 fiber 就停在「等待激活」，apply 永不调用。
 *   这条链路上任何一处回退，界面都只会静默消失，所以必须有能在 node 里跑的断言。
 *
 * 覆盖：
 *   ① 工厂契约：export inject 恰好等于 ['slots']
 *   ② 源码里不再有「多服务 inject」字面量（本次回退的正是它）
 *   ③ apply 体内确实发启动信标，body 只带服务端白名单里的键
 *   ④ apply 是分段降级的：每段各自 step() 包裹，整段另有兜底 catch，且不吞掉已渲染内容
 *   ⑤ 服务一律可选地取（serviceOf），没有 ctx.layout / ctx.workspaces 这类直接读
 *   ⑥ 缺工作区服务时入口降级而不是抛
 *
 * 装载方式与 tests/suite-client-widgets.mjs 一致：new Function 只喂 window.__ModuleLoader__
 * 与 localStorage，然后无参 factory()。真机渲染（槽到底挂上没有）不在这里，必须看信标。
 *
 * 跑法：node plugins/dsh-butler/tests/suite-boot-inject.mjs
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const CLIENT = join(here, '..', 'client.js')
const SOURCE = readFileSync(CLIENT, 'utf8')

let passed = 0
let failed = 0

function check(name, ok, evidence) {
  if (ok) {
    passed += 1
    console.log(`PASS  ${name}${evidence ? '  —— ' + evidence : ''}`)
    return
  }
  failed += 1
  console.log(`FAIL  ${name}${evidence ? '  —— ' + evidence : ''}`)
}

/** 从源码里切出一个顶层函数的花括号区间：第一层深度归零即止，不做贪心匹配。 */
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

function load() {
  let captured = null
  const fakeWindow = { __ModuleLoader__: { load: (spec) => { captured = spec } } }
  const store = {}
  const fakeStorage = {
    getItem: (key) => (store[key] === undefined ? null : store[key]),
    setItem: (key, value) => { store[key] = String(value) },
    removeItem: (key) => { delete store[key] },
  }
  new Function('window', 'localStorage', SOURCE)(fakeWindow, fakeStorage)
  const plugin = captured && typeof captured.factory === 'function' ? captured.factory() : null
  return { plugin }
}

// ── 一、工厂契约：inject 只留 slots ─────────────────────────────────────
//
// 这是本套最重要的一条：inject 里每多一个宿主没有的服务，apply 就一次都不会执行。
const { plugin } = load()
const inject = plugin && Array.isArray(plugin.inject) ? plugin.inject : null

check('factory() 无参可调，不抛', plugin !== null, plugin ? 'ok' : '返回了 null')
check('export inject 是数组', inject !== null, inject ? JSON.stringify(inject) : '不是数组')
check("export inject 恰好只有一个元素 'slots'",
  inject !== null && inject.length === 1 && inject[0] === 'slots',
  inject ? 'inject=' + JSON.stringify(inject) : '')
check('export inject 里没有 uiWorkspace / workspaces / layout',
  inject !== null && !inject.some((name) => ['uiWorkspace', 'workspaces', 'layout'].includes(name)),
  inject ? JSON.stringify(inject) : '')
check('factory 仍然交出 apply / dispose（收敛 inject 不许顺手删导出）',
  plugin !== null && typeof plugin.apply === 'function' && typeof plugin.dispose === 'function',
  plugin ? Object.keys(plugin).join(',') : '')

// ── 二、源码里不许再出现多服务 inject 字面量 ─────────────────────────────
//
// 直接断言字面量，是因为它一旦回来，node 侧和单测侧全都看不出问题 —— 只有真机静默失效。
const multiInject = SOURCE.match(/inject:\s*\[[^\]]*\]/g) || []
const offending = multiInject.filter((text) => /uiWorkspace|workspaces|'layout'|"layout"/.test(text))

check('文件里不再有多服务 inject 字面量',
  offending.length === 0,
  offending.length ? offending.join(' | ') : '共 ' + multiInject.length + ' 处，全部只有 slots')
check("不再出现 \"inject: ['slots', 'uiWorkspace'\" 这类写法",
  !/inject:\s*\[\s*'slots'\s*,\s*'uiWorkspace'/.test(SOURCE),
  '')
check("inject 字面量就是 ['slots']",
  multiInject.length > 0 && multiInject.every((text) => /^inject:\s*\[\s*'slots'\s*\]$/.test(text.trim())),
  multiInject.join(' | '))

// ── 三、apply 体内发启动信标 ────────────────────────────────────────────
//
// 信标是唯一能区分「apply 压根没跑」与「apply 跑了一半挂了」的证据。
const applyBody = bodyOf('apply')

check('apply 是顶层具名函数（信标/分段断言有地方落）', applyBody !== '', applyBody ? applyBody.length + ' 字符' : '没找到')
check('apply 体内出现 /api/dsh-butler/beacon', applyBody.includes('api/dsh-butler/beacon'), '')
check("apply 体内有 phase: 'applied'",
  /phase:\s*'applied'/.test(applyBody), '')
check("apply 体内有 phase: 'apply-error'",
  /phase:\s*'apply-error'/.test(applyBody), '')
check('信标 body 带 pluginVersion / hasBootRow / slots.registered',
  applyBody.includes('pluginVersion') && applyBody.includes('hasBootRow')
    && /slots:\s*\{\s*registered\s*\}/.test(applyBody),
  '')
check('信标失败被吞掉（fetch 有 .catch，且整段在 try 里）',
  /fetch\(/.test(applyBody) && /\.catch\(\(\)\s*=>\s*\{\}\)/.test(applyBody)
    && applyBody.indexOf('try {') >= 0,
  '')

// 服务端 beacon 路由只认这些键：多加一个会被拒，信标就白发了。
const ALLOWED_KEYS = ['phase', 'pluginVersion', 'bootId', 'hasBootRow', 'slots', 'error', 'stack', 'extra']
const beaconCalls = applyBody.match(/beacon\(\{[^}]*\}/g) || []
const beaconKeys = []
for (const call of beaconCalls) {
  const inner = call.slice(call.indexOf('{') + 1)
  for (const match of inner.matchAll(/([A-Za-z_$][\w$]*)\s*:/g)) beaconKeys.push(match[1])
}
check('信标只发服务端白名单里的键',
  beaconKeys.length > 0 && beaconKeys.every((key) => ALLOWED_KEYS.includes(key)),
  beaconKeys.join(',') || '没解析到键')

// ── 四、apply 是分段降级的 ──────────────────────────────────────────────
//
// 要求：每段各自 step() 包裹，整段另有兜底 catch；任一段挂掉只 warn，不回滚已渲染内容。
check('apply 有分段工具 step(what, run)（各自 try/catch + console.warn）',
  /const step = \(what, run\) =>/.test(applyBody)
    && applyBody.includes("console.warn('[dsh-butler] '"),
  '')
check('apply 整段有兜底 catch',
  /\}\s*catch \(error\) \{[\s\S]*?apply 中断/.test(applyBody),
  '')
check('关键段都在 step() 里：样式 / 渲染 / 排版',
  ['注入样式', '建根节点', '渲染卡片', '排版'].every((label) => applyBody.includes(`step('${label}'`)),
  '')
check('可缺段也在 step() 里：四个刷新 / 事件 / 监听',
  ['刷新看板', '刷新策略', '刷新审计', '刷新语音', '连事件流', '挂 visibilitychange', '挂 keydown', '挂 resize']
    .every((label) => applyBody.includes(`step('${label}'`)),
  '')
check('兜底 catch 报 apply-error 且 error/stack 各截 2000 字',
  /slice\(0, 2000\)/.test(applyBody) && (applyBody.match(/slice\(0, 2000\)/g) || []).length >= 2,
  '')
check('apply 仍然返回 dispose 句柄',
  /return \(\) => \{ dispose\(\) \}/.test(applyBody), '')

// ── 五、服务一律可选地取 ────────────────────────────────────────────────
//
// cordis 的 ctx 在未注入时是 proxy trap：直接 ctx.layout 会抛。所以只能走 serviceOf。
// 注释里会拿 ctx.uiWorkspace 当反例讲解，所以先把行注释剥掉再断代码。
const CODE = SOURCE.replace(/\/\/[^\n]*/g, '')

check('没有直接读 ctx.layout / ctx.workspaces / ctx.uiWorkspace（注释里的反例不算）',
  !/\bctx\.(layout|workspaces|uiWorkspace)\b/.test(CODE),
  '')
check('没有直接读 hostCtx.layout / hostCtx.workspaces / hostCtx.uiWorkspace',
  !/\bhostCtx\.(layout|workspaces|uiWorkspace)\b/.test(SOURCE),
  '')
check('serviceOf 仍在，且取不到返回 null',
  /function serviceOf\(name\)/.test(SOURCE) && /return null/.test(bodyOf('serviceOf')),
  '')
check('layout 走 serviceOf 且缺失时降级（不抛）',
  bodyOf('ensureSidebarCollapsedOnce').includes("serviceOf('layout')")
    && /return/.test(bodyOf('ensureSidebarCollapsedOnce')),
  '')

// ── 六、缺工作区服务时入口降级而不是抛 ──────────────────────────────────
const enterButler = bodyOf('enterButler')
check('enterButler 缺服务时 console.warn + return null（不 throw）',
  enterButler.includes('missingServicesText')
    && /console\.warn\('\[dsh-butler\] ' \+ missing\)/.test(enterButler)
    && /return null/.test(enterButler)
    && !/throw new Error\(missing\)/.test(enterButler),
  '')
check('buildButlerWorkspace 开头判空早退',
  /function buildButlerWorkspace[\s\S]{0,400}?return null/.test(SOURCE),
  '')
check('ButlerEntry 仍然用 missingServicesText 做 disabled 判据',
  bodyOf('ButlerEntry').includes('missingServicesText'),
  '')

console.log('')
console.log((passed + failed) + '/' + (passed + failed) + ' 项，通过 ' + passed + ' 项，失败 ' + failed + ' 项')
console.log(passed + '/' + (passed + failed) + ' 通过' + (failed ? '，' + failed + ' 条失败' : ''))
process.exit(failed === 0 ? 0 : 1)
