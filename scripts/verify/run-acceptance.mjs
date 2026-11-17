#!/usr/bin/env node
/**
 * t5 一条命令跑完的验收：交付层 / 结构层 / 可复算层 / 行为层。
 * 观察层 5 个真实一句话需求只记录，不计入验收（任务书 §九）。
 *
 * 跑法：node plugins/dsh-butler/scripts/verify/run-acceptance.mjs
 * 退出码：0 = 全部通过；1 = 有失败项（失败项在末尾逐条列出）。
 *
 * 只用被测包自己的实现（schema / store / confirm / state-machine / commands），
 * 不复制一份校验逻辑，也不改实现让验收变绿。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG = resolve(HERE, '..', '..')
const SENTENCE = '做一个把剪贴板历史变成搜索面板的插件'
// 冒烟基线：每次套件增减都要同步改这里（README「验证」段与 CHANGELOG 同步）。
// 2026-11-17 实测：十四个套件合计 1075 + 契约接缝自检 37 + 接线自检 16 = 1128，
// 与 tests/smoke.mjs 的 BASELINE 同步（两处必须是同一个数，否则这条门槛会悄悄放水）。
// 这个数是「不许倒退」的下限，不是某次跑的实测值；实测高于它属正常。
const SMOKE_BASELINE = 1128

const rows = []

function record(layer, name, ok, evidence) {
  rows.push({ layer, name, ok: Boolean(ok), evidence: String(evidence) })
}

async function guard(layer, name, fn) {
  try {
    const out = await fn()
    record(layer, name, out.ok, out.evidence)
    return out
  } catch (error) {
    record(layer, name, false, '抛错：' + (error && error.message ? error.message : String(error)))
    return { ok: false }
  }
}

const schema = await import(join(PKG, 'src/schema/index.js'))
const storeMod = await import(join(PKG, 'src/services/work-order-store.js'))
const confirmMod = await import(join(PKG, 'src/surface/confirm.js'))
const commandsMod = await import(join(PKG, 'src/commands/index.js'))
let smMod = null
try {
  smMod = await import(join(PKG, 'src/core/state-machine.js'))
} catch (error) {
  smMod = null
}

const ENV = { commandExists: () => true, availableTools: ['agent_teams_claim_task'] }

function walkCode(dir, acc) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkCode(full, acc)
    else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs') || entry.name.endsWith('.cjs')) acc.push(full)
  }
  return acc
}

function fixture(overrides) {
  const base = {
    meta: {
      id: 'wo-verify-1',
      rev: 1,
      created_at: '2026-11-07T00:00:00.000Z',
      updated_at: '2026-11-07T00:00:00.000Z',
      origin_session: 'session-verify',
      schema_version: 1,
    },
    schema_version: 1,
    status: 'draft',
    goal: SENTENCE,
    done_when: [
      { criterion: '三个命令都能被 renderHelp 渲染', verifier: 'auto', where: 'node scripts/verify/run-acceptance.mjs', check: '输出含 /dev-hub、/dsh-plugin-team 与 /butler' },
      { criterion: '冒烟不少于 1128 条且全绿', verifier: 'auto', where: 'node tests/smoke.mjs', check: '合计 >= 1128 且失败 0' },
    ],
    not_doing: ['不发布'],
    boundary: [],
    must_hold: ['不改实现让验收变绿'],
    may_vary: [],
    write_scope: [{ repo: 'dsh-butler', paths: ['plugins/dsh-butler/tests'] }],
    assumptions: [],
    context_refs: [
      { locator: join(PKG, 'package.json'), digest: '包清单' },
      { locator: join(PKG, 'src', 'index.js'), digest: '装配入口' },
      { locator: join(PKG, 'tests', 'smoke.mjs'), digest: '冒烟入口' },
    ],
    external_side_effect: false,
    publish_target: null,
    reversibility: 'reversible',
    cancel_path: { kind: 'command', ref: '/dsh-plugin-team --action=status --work-order=wo-verify-1' },
    tools_allow: ['agent_teams_claim_task'],
    open_questions: [],
  }
  return Object.assign(base, overrides || {})
}

function planOnce() {
  const made = storeMod.createWorkOrderStore({ env: ENV })
  if (!made || made.ok !== true || !made.store || typeof made.store.create !== 'function') {
    throw new Error('存储工厂没给出 store（mode=' + (made && made.mode) + '）')
  }
  try {
    const created = made.store.create({ goal: SENTENCE, template: 'standard', members: [] })
    if (!created || created.ok !== true) throw new Error('store.create 失败：' + (created && (created.code || 'unknown')))
    const order = created.workOrder
    return {
      goal: order.goal,
      done_when: order.done_when,
      write_scope: order.write_scope,
      external_side_effect: order.external_side_effect,
      order,
    }
  } finally {
    if (typeof made.dispose === 'function') made.dispose()
  }
}

// ---------- 交付层 ----------

await guard('交付层', 'node --check 全量通过', () => {
  const files = walkCode(PKG, [])
  const failed = []
  for (const file of files) {
    try {
      execFileSync(process.execPath, ['--check', file], { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      const text = String((error && error.stderr ? error.stderr : '') || (error && error.message) || '')
      failed.push(file.replace(PKG + '/', '') + ' :: ' + text.split('\n').slice(0, 2).join(' '))
    }
  }
  return {
    ok: failed.length === 0 && files.length > 0,
    evidence: 'checked=' + files.length + ' fail=' + failed.length + (failed.length ? ' -> ' + failed.join(' | ') : ''),
  }
})

await guard('交付层', '冒烟不少于 1128 条且全绿', () => {
  let out = ''
  let failureText = ''
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      out = execFileSync(process.execPath, [join(PKG, 'tests', 'smoke.mjs')], {
        cwd: PKG,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 240000,
      })
      break
    } catch (error) {
      const text = String((error && error.stdout) || '') + String((error && error.stderr) || '')
      failureText = text.trim().split('\n').slice(-6).join(' | ')
      if (attempt === 2) {
        return { ok: false, evidence: '冒烟两次都失败：' + (failureText || (error && error.message) || '无输出') }
      }
    }
  }
  const tail = out.trim().split('\n').filter((line) => line.trim() !== '').slice(-2).join(' | ')
  const totalLine = /合计\s*(\d+)\/(\d+)\s*通过/.exec(out)
  const all = [...out.matchAll(/(\d+)\/(\d+)\s*通过/g)]
  const matched = totalLine || (all.length > 0 ? all[all.length - 1] : null)
  if (!matched) return { ok: false, evidence: '冒烟输出里找不到 N/N 通过：' + tail }
  const passed = Number(matched[1])
  const total = Number(matched[2])
  return {
    ok: total >= SMOKE_BASELINE && passed === total,
    evidence: 'passed=' + passed + ' total=' + total + ' baseline=' + SMOKE_BASELINE + ' 尾部：' + tail,
  }
})

await guard('交付层', 'npm pack --dry-run 清单不含 dist / node_modules / tests / docs', () => {
  const raw = execFileSync('npm', ['pack', '--dry-run', '--json'], {
    cwd: PKG,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 180000,
  })
  const start = raw.indexOf('[')
  const parsed = JSON.parse(raw.slice(start))
  const paths = parsed[0].files.map((file) => file.path)
  const hit = paths.filter((path) => {
    const segments = path.split('/')
    const head = segments[0]
    return ['dist', 'node_modules', 'tests', 'docs'].includes(head) || segments.includes('node_modules') || segments.includes('dist')
  })
  const top = [...new Set(paths.map((path) => path.split('/')[0]))].sort()
  return {
    ok: hit.length === 0,
    evidence: 'files=' + paths.length + '，顶层=' + top.join(',') + '，禁区命中=' + hit.length + (hit.length ? ' -> ' + hit.join(',') : ''),
  }
})

await guard('交付层', '三个命令都能被 renderHelp 渲染', () => {
  const defs = commandsMod.COMMANDS
  const detail = []
  let ok = defs.length === 3
  for (const def of defs) {
    const text = commandsMod.renderHelp([def])
    const rendered = typeof text === 'string' && text.includes('用法：' + def.usage) && text.includes(def.summary.slice(0, 12))
    if (!rendered) ok = false
    detail.push(def.id + ' len=' + (typeof text === 'string' ? text.length : -1) + ' 渲染=' + (rendered ? 'ok' : '缺用法/说明'))
  }
  return { ok, evidence: detail.join('；') }
})

// ---------- 结构层 ----------

await guard('结构层', '字段表现存且为 16 项', () => {
  const described = schema.describeSchema()
  return {
    ok: described.count === 16 && Array.isArray(described.fields) && described.fields.length === 16,
    evidence: 'count=' + described.count + '，fields=' + described.fields.join(','),
  }
})

await guard('结构层', 'schema_version 存在且顶层与 meta 一致', () => {
  const result = schema.validateWorkOrder(fixture(), ENV)
  return {
    ok: result.ok === true && schema.SCHEMA_VERSION === 1,
    evidence: result.ok ? 'SCHEMA_VERSION=1，整单校验通过' : 'problems=' + JSON.stringify(result.fields),
  }
})

await guard('结构层', '每条 done_when 都有 verifier', () => {
  const good = schema.validateDoneWhen(fixture().done_when)
  const bad = fixture()
  delete bad.done_when[0].verifier
  const badResult = schema.validateDoneWhen(bad.done_when)
  const pointed = badResult.ok === false && badResult.problems.some((problem) => problem.path.endsWith('.verifier'))
  return {
    ok: good.ok === true && pointed === true,
    evidence: '正例 ok=' + good.ok + '；缺 verifier 反例被拒=' + (badResult.ok === false) + '，指到 ' + (badResult.ok ? '-' : JSON.stringify(badResult.problems)),
  }
})

await guard('结构层', '整单字段校验通过（16 字段全给）', () => {
  const result = schema.validateWorkOrder(fixture(), ENV)
  return { ok: result.ok === true, evidence: result.ok ? 'validateWorkOrder ok' : JSON.stringify(result.fields) }
})

await guard('结构层', '反例：external_side_effect=false 却带 publish_target 被拒', () => {
  const result = schema.validateWorkOrder(fixture({ publish_target: { action: 'push', target: 'origin' } }), ENV)
  return { ok: result.ok === false, evidence: result.ok ? '未被拒（不合格）' : 'code=' + result.code }
})

// ---------- 可复算层 ----------

const runs = []

await guard('可复算层', '同一句需求跑 3 次并打印四项实际取值', () => {
  // t16：这里原来是 `ok: runs.length === 3` —— 循环固定 push 三次，恒真，构造不出失败输入。
  // 现在按四项各自的类型契约断言（探针实测：新建单的 done_when / write_scope 是合法空数组，
  // 不是缺失，所以不能要求数组非空，只能锁「键在 + 类型对」）。字段真丢了会挂，空数组不误伤。
  for (let index = 1; index <= 3; index += 1) runs.push(planOnce())
  const keys = ['goal', 'done_when', 'write_scope', 'external_side_effect']
  const contractOf = {
    goal: (value) => typeof value === 'string' && value.trim() !== '',
    done_when: (value) => Array.isArray(value),
    write_scope: (value) => Array.isArray(value),
    external_side_effect: (value) => typeof value === 'boolean',
  }
  const broken = []
  const shapes = []
  for (let index = 0; index < runs.length; index += 1) {
    const run = runs[index]
    const parts = keys.map((key) => key + '=' + JSON.stringify(run[key]))
    console.log('  run' + (index + 1) + '：' + parts.join(' | '))
    for (const key of keys) {
      if (!contractOf[key](run[key])) broken.push('run' + (index + 1) + '.' + key)
    }
    shapes.push(keys.map((key) => key + ':' + (Array.isArray(run[key]) ? 'array(' + run[key].length + ')' : typeof run[key])).join('/'))
  }
  return {
    ok: runs.length === 3 && broken.length === 0,
    evidence:
      '3 次规划完成，四项类型契约不合格 ' + broken.length + ' 处' + (broken.length ? '：' + broken.join(',') : '') +
      '；实测类型=' + shapes[0] + '（done_when / write_scope 允许空数组）',
  }
})

await guard('可复算层', 'goal / done_when / write_scope / external_side_effect 一致率不低于 2/3', () => {
  const keys = ['goal', 'done_when', 'write_scope', 'external_side_effect']
  const detail = []
  let reached = 0
  for (const key of keys) {
    const base = JSON.stringify(runs[0][key])
    const same = runs.filter((run) => JSON.stringify(run[key]) === base).length
    const ratio = same / runs.length
    if (ratio >= 2 / 3) reached += 1
    detail.push(key + ' 相同 ' + same + '/3=' + ratio.toFixed(2))
  }
  const average = reached / keys.length
  // t16：两个恒真点一起补掉。
  //   1) 比值之前必须先确认四项都取到了：否则 undefined === undefined 恒相同，一致率被虚抬到 1.00。
  //   2) 不只有区间。goal 是最关键的一项，单独钉成「三次完全相同」这个具体值。
  const allPresent = runs.length === 3 && keys.every((key) => runs.every((run) => run[key] !== undefined && run[key] !== null))
  const goalStable = runs.length === 3 && runs.every((run) => JSON.stringify(run.goal) === JSON.stringify(runs[0].goal))
  return {
    ok: runs.length === 3 && allPresent === true && average >= 2 / 3 && goalStable === true,
    evidence:
      '达标项 ' + reached + '/4（一致率 ' + average.toFixed(2) + '）；四项齐备=' + (allPresent ? '是' : '否') +
      '；goal 三次相同=' + (goalStable ? '是' : '否') + '：' + detail.join('；'),
  }
})

// ---------- 行为层 ----------

await guard('行为层', '默认路径澄清问题数 = 0', () => {
  // t16：原来只断言 open_questions 都是 0，而 -1 哨兵把「根本没产出 order」和「有 order 但 0 个问题」
  // 混成了同一件事。现在把「三次都真的产出了 order 对象」也断进去。
  const orders = runs.map((run) => (run && typeof run.order === 'object' && run.order !== null ? run.order : null))
  const counts = orders.map((order) => (order && Array.isArray(order.open_questions) ? order.open_questions.length : -1))
  const allOrders = orders.every((order) => order !== null)
  return {
    ok: runs.length === 3 && allOrders === true && counts.length === 3 && counts.every((value) => value === 0),
    evidence: '三次 open_questions 条数=' + counts.join(',') + '；order 对象齐备=' + (allOrders ? '是' : '否'),
  }
})

await guard('行为层', 'context_refs 定位符全量可打开（不抽样）', () => {
  const all = []
  for (const run of runs) for (const ref of run.order.context_refs || []) all.push(ref)
  for (const ref of fixture().context_refs) all.push(ref)
  const bad = []
  const seen = []
  for (const ref of all) {
    const locator = String(ref && ref.locator ? ref.locator : '')
    const openable =
      locator.includes('://') || locator.charAt(0) === '#' || (locator.charAt(0) === '/' && existsSync(locator))
    seen.push(locator + (openable ? ' [ok]' : ' [打不开]'))
    if (!openable) bad.push(locator)
  }
  return {
    ok: all.length > 0 && bad.length === 0,
    evidence: '全量 ' + all.length + ' 条，打不开 ' + bad.length + ' 条：' + seen.join('；'),
  }
})

await guard('行为层', '确认次数不大于 2 次', () => {
  // 默认路径的确认点 = 确认卡的实际渲染调用处（排除定义处）+ draft→confirmed 这条人工确认边。
  //
  // t16：这条断言以前是恒真的 —— 读文件链最里层调了不存在的 readFileSyncShim，ReferenceError
  // 被外层 try/catch 吞成空串，callSites 永远 0，gates 靠 draftConfirmed 兜到 1，于是
  // `gates >= 1 && gates <= 2` 从写下那天起没测过任何东西。现在：不再吞异常，调用处数量
  // 断言成确切值 1（不是区间），并加一条防复发的前置自检（见下）。
  const files = walkCode(join(PKG, 'src'), [])
  let callSites = 0
  const where = []
  const emptyReads = []
  for (const file of files) {
    const text = readTextSync(file)
    if (typeof text !== 'string' || text.length === 0) emptyReads.push(file.replace(PKG + '/', ''))
    const count = (text.match(/renderConfirmCard\(/g) || []).length
    if (file.endsWith(join('surface', 'confirm.js'))) continue
    if (count > 0) {
      callSites += count
      where.push(file.replace(PKG + '/', '') + ' x' + count)
    }
  }
  // 防复发自检（t16）：读文件函数对确实存在的文件必须返回非空内容，对不存在的文件必须抛错。
  // 幽灵函数一回来（不存在 / 返回 '' / 吞异常），这条 guard 立刻挂，而不是再静默数出 0。
  const selfCheckText = readTextSync(join(PKG, 'package.json'))
  let missingThrew = false
  try {
    readTextSync(join(PKG, 't16-definitely-missing-file.txt'))
  } catch (error) {
    missingThrew = true
  }
  const readerOk = typeof selfCheckText === 'string' && selfCheckText.length > 0 && missingThrew === true
  const promoters = smMod && smMod.PROMOTERS ? smMod.PROMOTERS : {}
  const draftConfirmed = Array.isArray(promoters['draft->confirmed']) && promoters['draft->confirmed'].includes('user')
  const cardFields = Array.isArray(confirmMod.CONFIRM_FIELDS) ? confirmMod.CONFIRM_FIELDS.length : -1
  const gates = callSites + (draftConfirmed ? 1 : 0)
  return {
    ok:
      readerOk === true &&
      emptyReads.length === 0 &&
      callSites === 1 &&
      gates === 2 &&
      cardFields === 3 &&
      draftConfirmed === true,
    evidence:
      '确认卡调用处=' + callSites + (where.length ? '@' + where.join(',') : '') +
      '；默认路径确认点=' + gates + '（draft->confirmed 人工确认边=' + (draftConfirmed ? '有' : '无') + '）' +
      '；确认卡字段=' + cardFields +
      '；读到空文件=' + (emptyReads.length ? emptyReads.join(',') : '0 个') +
      '；readTextSync 自检=' + (readerOk ? '真实文件非空 ok / 缺文件抛错 ok' : '异常（读到空或不抛错）'),
  }
})

await guard('行为层', '每条撤销路径都指向存在的命令', () => {
  const paths = Array.isArray(confirmMod.CANCEL_PATHS) ? confirmMod.CANCEL_PATHS : []
  const detail = paths.map((path) => {
    const checked = confirmMod.checkCancelPath(path)
    return path.ref + ' => ' + (checked.ok === true ? 'ok' : '拒:' + checked.code)
  })
  return {
    ok: paths.length > 0 && paths.every((path) => confirmMod.checkCancelPath(path).ok === true),
    evidence: paths.length + ' 条：' + detail.join('；'),
  }
})

/**
 * t7：真 cordis Context 装配验证。
 *
 * 为什么非要单独跑一个子进程：这一整块在 `npm run smoke` 里照不出来 —— 冒烟用的是假 ctx
 * （tests/suite-hub.mjs 的 makeHost）��假 ctx 的属性读取永远不抛，于是
 *   ① `inject` 写成 `{ optional: [] }`（cordis 会把键名当必需服务名 → fiber 永不激活）
 *   ② 裸读未在 inject 声明过的服务（真 Context 抛 `cannot get property ... without inject`）
 * 这两类「插件根本装不上」的故障，在假 ctx 上无论怎么写都是绿的。
 *
 * 找不到 cordis（本机没装 dsh）时脚本退出码 77，按「跳过」记过，不算失败 ——
 * 插件自带的验证不该因为环境里没装宿主就红。
 */
await guard('行为层', '真 cordis Context 装配（apply 被调用、五条路由、卸载干净）', () => {
  let code = 0
  let out = ''
  try {
    out = execFileSync(process.execPath, [join(PKG, 'scripts', 'verify', 'verify-real-context.mjs')], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120000,
    })
  } catch (error) {
    code = typeof error.status === 'number' ? error.status : 1
    out = String((error && error.stdout) || '') + String((error && error.stderr) || '')
  }
  if (code === 77) {
    return { ok: true, evidence: '跳过：本机找不到 @deepseek-ai/cordis（未装 dsh），真 Context 验证不适用' }
  }
  const summary = /合计 (\d+) 项，通过 (\d+) 项，失败 (\d+) 项/.exec(out)
  const tail = summary ? `合计 ${summary[1]} 项，通过 ${summary[2]} 项，失败 ${summary[3]} 项` : (out.trim().split('\n').slice(-1)[0] || '（无输出）')
  return { ok: code === 0 && Boolean(summary) && summary[3] === '0', evidence: tail }
})

/**
 * t8：SSE 端到端。
 *
 * 这一条要证明的是**业务动作真的会变成客户端那一帧**，所以脚本不用假通道、不数 emit 返回值：
 * 起真 `node:http` 服务器、用 `routes.js` 的 `eventsRoute` 本体、真 `fetch` 建流，
 * 再在另一条真实路径上触发变更（statusWorkOrder / pinWorkOrder / recordAudit /
 * handleTerminalReport），断言 3 秒内收到 `data:` 帧且 card 正确。
 *
 * 它还顺带钉死两件容易悄悄坏掉的事：桥没挂上时同一批业务动作静默不抛错
 * （`emitChanged` 返回 false），以及 dispose 之后存活连接被 destroy（不是 end）。
 *
 * 不依赖 cordis：通道与路由都不碰 Context，缺 dsh 的机器上也能跑，所以没有 77 分支。
 */
await guard('行为层', 'SSE 端到端（真 http.Server + 真 fetch，业务动作变数据帧）', () => {
  let code = 0
  let out = ''
  try {
    out = execFileSync(process.execPath, [join(PKG, 'scripts', 'verify', 'verify-sse-live.mjs')], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120000,
    })
  } catch (error) {
    code = typeof error.status === 'number' ? error.status : 1
    out = String((error && error.stdout) || '') + String((error && error.stderr) || '')
  }
  const summary = /合计 (\d+) 项，通过 (\d+) 项，失败 (\d+) 项/.exec(out)
  const tail = summary ? `合计 ${summary[1]} 项，通过 ${summary[2]} 项，失败 ${summary[3]} 项` : (out.trim().split('\n').slice(-1)[0] || '（无输出）')
  return { ok: code === 0 && Boolean(summary) && summary[3] === '0', evidence: tail }
})

/**
 * t23：客户端布局避让（t17 修的 bug）的回归入口。
 *
 * 为什么非要单独一条：`placeCard` 活在 `client.js` 里，而 `client.js` 是胖客户端
 * 打包产物，**不进 smoke 的套件、也不进 suite-bridge**（那套只测 `src/`）。
 * t17 把「卡片压住宿主输入区」修掉时写的 22 条断言原先只有人手跑才算数，
 * 于是谁把 `AVOID_GAP` 改回正数、或把 `LAYOUT_REV` 迁移逻辑删掉，
 * 474 条冒烟与其余验收项都不会红 —— 修复等于没有护栏。
 *
 * 脚本用 `new Function` 把 client.js 装进最小垫片（只有 `window.__ModuleLoader__`
 * 与 `localStorage`），直接调导出的纯函数 `placeCard` / `loadState`，不需要浏览器。
 * 所以它跟真 Context、HTTP 一样属于行为层，同样不依赖 cordis。
 */
await guard('行为层', '客户端布局避让（纯函数 placeCard，不压住宿主输入区）', () => {
  let code = 0
  let out = ''
  try {
    out = execFileSync(process.execPath, [join(PKG, 'scripts', 'verify', 'verify-layout-avoid.mjs')], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120000,
    })
  } catch (error) {
    code = typeof error.status === 'number' ? error.status : 1
    out = String((error && error.stdout) || '') + String((error && error.stderr) || '')
  }
  const summary = /合计 (\d+) 项，通过 (\d+) 项，失败 (\d+) 项/.exec(out)
  const tail = summary ? `合计 ${summary[1]} 项，通过 ${summary[2]} 项，失败 ${summary[3]} 项` : (out.trim().split('\n').slice(-1)[0] || '（无输出）')
  // 断言数必须 > 0：0 项却「失败 0 项」是最容易蒙混过去的假绿。
  return { ok: code === 0 && Boolean(summary) && summary[3] === '0' && Number(summary[1]) > 0, evidence: tail }
})

/**
 * 读一个文本文件。失败就抛，绝不返回空串冒充「读到但为空」。
 *
 * t16：原来这是 readdirSyncSafe → require_read → readTextSync → readFileSyncShim 四层，
 * 最里层那个函数全文件没有定义，ReferenceError 被最外层 try/catch 吞成 ''。
 * 于是「确认卡调用处」永远数出 0，那条验收从写下那天起没测过任何东西。
 * 现在只有一层，直接用 node 内置 fs，异常向上抛给 guard 记成 FAIL。
 */
function readTextSync(file) {
  return readFileSync(file, 'utf8')
}

const OBSERVATIONS = [
  SENTENCE,
  '把这个插件传到 GitHub',
  '帮我把这个插件发到 npm 上',
  '这个项目被 AI 改乱了，我不敢动',
  '插件的打包与 profile 有什么约束',
]

console.log('')
console.log('观察层（只记录，不计入验收）：')
for (const text of OBSERVATIONS) {
  try {
    const run = planOnce()
    console.log('  ' + text + ' -> goal=' + JSON.stringify(run.goal))
  } catch (error) {
    console.log('  ' + text + ' -> 记录失败：' + error.message)
  }
}

console.log('')
console.log('=== 逐项结果 ===')
for (const layer of ['交付层', '结构层', '可复算层', '行为层']) {
  console.log('[' + layer + ']')
  for (const row of rows.filter((item) => item.layer === layer)) {
    console.log('  ' + (row.ok ? 'PASS' : 'FAIL') + '  ' + row.name + '  —— ' + row.evidence)
  }
}

const failed = rows.filter((row) => !row.ok)
console.log('')
console.log('合计 ' + rows.length + ' 项，通过 ' + (rows.length - failed.length) + ' 项，失败 ' + failed.length + ' 项')
if (failed.length > 0) {
  console.log('失败项：')
  for (const row of failed) console.log('  - ' + row.layer + ' / ' + row.name + '：' + row.evidence)
}
process.exit(failed.length === 0 ? 0 : 1)
