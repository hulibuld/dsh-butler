/**
 * 调度与成本测试套件（t9）。
 *
 * 覆盖四件：无人值守三层裁决 / 按角色绑模型路由 / 三维成本账 / attention 角色权重。
 * 每件都先测纯函数，再测它真的接进了调用链（launcher、settings、gateFor）。
 *
 * 跑法：node tests/suite-scheduler.mjs
 * 退出码：0 = 全绿；1 = 有失败。
 *
 * 纪律：断言名写「期望什么」，不写「实现了什么」；失败时打出实际值，
 * 让人不用回头读源码就知道差在哪。
 */

import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  LAYERS,
  STATIC_RULES,
  judge,
  runStaticLayer,
  settleForAttendance,
  unattendedRejectReason,
  isGitForcePush,
  isRecursiveDelete,
  isRealPublish,
  isDraftRun,
} from '../src/host/adjudicate.js'

import {
  GATE_EVENT,
  GATE_MODES,
  SELF_TOOL_PREFIXES,
  shouldAdjudicate,
  toAdjudicateInput,
  toPreToolDecision,
  parseReviewAnswer,
  createAdjudicateGate,
} from '../src/effects/adjudicate-gate.js'

import {
  ROUTE_FIELDS,
  emptyRoute,
  normalizeRoute,
  normalizeRoutes,
  isInheritedRoute,
  routeCompleteness,
  resolveRoute,
  resolveForAgent,
  describeRoute,
  isUnattended,
} from '../src/model/routes.js'

import {
  COST_DIMENSIONS,
  aggregateCostByDimension,
  flattenLedger,
  renderCostReport,
} from '../src/services/cost-ledger.js'

import {
  ROLE_WEIGHTS,
  roleWeightOf,
  seesWholeCompany,
  ownedByRole,
  weightForViewer,
  budgetAttention,
  describeScope,
  viewerOf,
} from '../src/services/attention-budget.js'

import { createSession } from '../src/session/launcher.js'
import { readSettings, writeSettings, emptySettings } from '../src/core/settings.js'
import { ROLE_IDS } from '../src/org/matrix.js'

let failed = 0
const lines = []

function ok(name, condition, detail) {
  if (condition) {
    lines.push(`PASS  ${name}`)
    return
  }
  failed += 1
  lines.push(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
}

/** 造一个只够建会话的假宿主，把每次 create 的入参记下来。 */
function makeHost() {
  const calls = []
  return {
    calls,
    host: {
      get(name) {
        if (name === 'agents') {
          return {
            create: async (options) => {
              calls.push(options)
              return { dispose() {} }
            },
          }
        }
        return undefined
      },
    },
  }
}

/**
 * 造一个只够装闸门的假宿主：记下 effect / on / listeners，并能手动 emit。
 *
 * 为什么要自己造而不是复用 makeHost()：那个是给会话用的（只实现 get('agents')），
 * 这里要的是 effect / on / get 三件齐全且能触发 listener。
 */
function makeGateHost() {
  const listeners = []
  const handlers = new Map()
  const counts = { effect: 0, on: 0 }
  const host = {
    effect(fn) {
      counts.effect += 1
      const off = fn()
      return () => {
        if (typeof off === 'function') off()
      }
    },
    on(name, fn) {
      counts.on += 1
      listeners.push(name)
      handlers.set(name, fn)
      return () => {
        const index = listeners.indexOf(name)
        if (index >= 0) listeners.splice(index, 1)
        handlers.delete(name)
      }
    },
    get() {
      return undefined
    },
  }
  return {
    host,
    counts,
    listeners,
    emit: async (name, exec, next) => {
      const fn = handlers.get(name)
      if (typeof fn !== 'function') return undefined
      return fn(exec, next)
    },
  }
}

/** 静默 logger：测试里不想看闸门的 info/warn。 */
const quietLogger = { debug() {}, info() {}, warn() {}, error() {} }

/** 造一个临时工单落盘根。 */
function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), 'butler-sched-'))
  mkdirSync(join(root, 'work_orders'), { recursive: true })
  return join(root, 'work_orders')
}

async function main() {
  // ══════════════════════════════════════════════════════════════════
  // 一、三层裁决
  // ══════════════════════════════════════════════════════════════════

  ok('三层 id 恰三个且顺序是 静态 → 审查 → 人工',
    LAYERS.length === 3 && LAYERS[0] === 'static' && LAYERS[1] === 'review' && LAYERS[2] === 'human',
    JSON.stringify(LAYERS))

  // ── 第 1 层：静态规则 ────────────────────────────────────────────
  {
    const r = runStaticLayer('publish.execute', { command: 'git push origin +main' })
    ok('第 1 层：强制推送被静态规则拦下（refspec 写法 +refspec）',
      r.verdict === 'deny' && r.rule === 'force-push',
      JSON.stringify(r))

    const r2 = runStaticLayer('file.overwrite', { command: 'git push --force origin main' })
    ok('第 1 层：强制推送被静态规则拦下（--force 写法）',
      r2.verdict === 'deny' && r2.rule === 'force-push',
      JSON.stringify(r2))

    const r3 = runStaticLayer('file.delete', { command: 'rm -rf /tmp/build' })
    ok('第 1 层：递归删除被静态规则拦下（rm -rf）',
      r3.verdict === 'deny' && r3.rule === 'recursive-delete',
      JSON.stringify(r3))

    const r4 = runStaticLayer('file.delete', { command: 'rd /s /q C:\\build' })
    ok('第 1 层：递归删除被静态规则拦下（Windows rd /s）',
      r4.verdict === 'deny' && r4.rule === 'recursive-delete',
      JSON.stringify(r4))

    const r5 = runStaticLayer('publish.execute', { command: 'npm publish' })
    ok('第 1 层：publish 真执行被静态规则拦下',
      r5.verdict === 'deny' && r5.rule === 'publish-execute',
      JSON.stringify(r5))

    // 反例：这三条必须**不**被第 1 层拦，否则规则太宽会误伤日常操作。
    const n1 = runStaticLayer('file.delete', { command: 'rm ./tmp.txt' })
    ok('反例：单文件 rm 不被第 1 层拦（只删一个文件是常规清理）',
      n1.verdict === null, JSON.stringify(n1))

    const n2 = runStaticLayer('publish.execute', { command: 'npm publish --dry-run' })
    ok('反例：npm publish --dry-run 不被第 1 层拦（只干跑）',
      n2.verdict === null, JSON.stringify(n2))

    const n3 = runStaticLayer('publish.execute', { dryRun: true })
    ok('反例：dryRun:true 字段不被第 1 层拦（结构化字段优先于猜命令文本）',
      n3.verdict === null, JSON.stringify(n3))

    const n4 = runStaticLayer('kb.read', { command: 'git push origin main' })
    ok('反例：普通推送不带 force 不被拦',
      n4.verdict === null, JSON.stringify(n4))
  }

  // ── 第 2 层：模型审查 ──────────────────────────────────────────
  {
    // 审查函数说 allow 且上游说 allow → 放行，且 layer 记 review
    const allowAll = await judge({
      action: 'kb.read',
      baseDecision: 'allow',
      reviewer: () => ({ verdict: 'allow', reason: '只读' }),
    })
    ok('第 2 层：审查通过且上游 allow → allow，layer=review',
      allowAll.verdict === 'allow' && allowAll.layer === 'review',
      JSON.stringify(allowAll))

    // 审查函数说 deny → 拦，且 layer 记 review（不是 static）
    const denyBy = await judge({
      action: 'kb.read',
      baseDecision: 'allow',
      reviewer: () => ({ verdict: 'deny', reason: '这条命令会读到财务目录' }),
    })
    ok('第 2 层：审查否决 → deny，layer=review，理由透传',
      denyBy.verdict === 'deny' && denyBy.layer === 'review' && denyBy.reason === '这条命令会读到财务目录',
      JSON.stringify(denyBy))

    // 审查函数抛错 → 不当成通过，落到第 3 层
    const throws = await judge({
      action: 'kb.read',
      baseDecision: 'allow',
      attended: true,
      reviewer: () => { throw new Error('模型超时') },
    })
    ok('第 2 层：审查函数抛错时不当成通过，落到转人工（ask）',
      throws.verdict === 'ask' && throws.layer === 'human',
      JSON.stringify(throws))

    // 审查说 allow 但上游说 ask → 以上游为准（模型不是批准人）
    const override = await judge({
      action: 'kb.write',
      baseDecision: 'ask',
      attended: true,
      reviewer: () => ({ verdict: 'allow', reason: '看起来没问题' }),
    })
    ok('第 2 层：模型说 allow 不能推翻上游的 ask（模型不是批准人）',
      override.verdict === 'ask' && override.needsHuman === true,
      JSON.stringify(override))

    // 没给 reviewer → 不是跳过放行，而是落到第 3 层
    const noReviewer = await judge({ action: 'kb.write', baseDecision: 'ask', attended: true })
    ok('第 2 层：没提供审查函数时不当作「审过了」，落转人工',
      noReviewer.verdict === 'ask' && noReviewer.layers.some((l) => l.layer === 'review' && l.verdict === 'skipped'),
      JSON.stringify(noReviewer.layers))
  }

  // ── 第 3 层：转人工 ────────────────────────────────────────────
  {
    const ask = await judge({ action: 'kb.write', baseDecision: 'ask', attended: true })
    ok('第 3 层：有人值守时 needing-confirm 的动作 → ask',
      ask.verdict === 'ask' && ask.needsHuman === true && ask.downgraded === false,
      JSON.stringify(ask))

    const deny = await judge({ action: 'kb.write', baseDecision: 'ask', attended: false })
    ok('第 3 层：无人值守时 needing-confirm 的动作 → 默认拒绝',
      deny.verdict === 'deny' && deny.downgraded === true && deny.rule === 'unattended-default-deny',
      JSON.stringify(deny))

    ok('第 3 层：无人值守的拒绝理由是完整的人话（说清拦什么、为什么、怎么放行）',
      deny.reason.includes('写入知识库') && deny.reason.includes('没有人值守') && deny.reason.includes('要放行'),
      deny.reason)
  }

  // ── 三层顺序不可颠倒 ──────────────────────────────────────────
  {
    // 关键断言：第 1 层已拦的动作，绝不调用审查函数。
    let reviewerCalled = false
    const staticFirst = await judge({
      action: 'publish.execute',
      context: { command: 'git push --force' },
      reviewer: () => { reviewerCalled = true; return { verdict: 'allow', reason: '' } },
    })
    ok('顺序：第 1 层拦下后不再调用模型审查（静态规则不可被模型推翻）',
      staticFirst.verdict === 'deny' && staticFirst.layer === 'static' && reviewerCalled === false,
      `verdict=${staticFirst.verdict} layer=${staticFirst.layer} reviewerCalled=${reviewerCalled}`)

    // 第 1 层没命中 + 无人值守 → 落到第 3 层拒绝（跳过了没提供的审查）
    const skippedToHuman = await judge({ action: 'kb.write', baseDecision: 'ask', attended: false })
    ok('顺序：layers 数组里 static 在前、human 在后',
      skippedToHuman.layers[0].layer === 'static' && skippedToHuman.layers[skippedToHuman.layers.length - 1].layer === 'human',
      JSON.stringify(skippedToHuman.layers.map((l) => l.layer)))
  }

  // ── settleForAttendance 只改 ask ────────────────────────────────
  {
    ok('收敛：无人值守把 ask 压成 deny', settleForAttendance('ask', { attended: false }).verdict === 'deny')
    ok('收敛：无人值守不动 allow', settleForAttendance('allow', { attended: false }).verdict === 'allow')
    ok('收敛：无人值守不动 deny', settleForAttendance('deny', { attended: false }).verdict === 'deny')
    ok('收敛：有人值守时 ask 保持 ask', settleForAttendance('ask', { attended: true }).verdict === 'ask')
    ok('收敛：没传 attended 一律当有人（缺省往「能问就问」偏）',
      settleForAttendance('ask', {}).verdict === 'ask')
  }

  // ── 文档 §1.5.1 的接线映射：judge 的三个结论该怎么翻成宿主 kind ──
  //
  // 文档里写了这张表，这里用断言把它钉住，免得哪天代码改了文档没改
  // （或反过来：文档说得对、实现漂了）。四条一一对应。
  {
    const unattended = await judge({ action: 'kb.write', baseDecision: 'ask', attended: false })
    ok('接线映射：无人值守 → downgraded=true 且 needsHuman=false（该翻成 deny）',
      unattended.downgraded === true && unattended.needsHuman === false && unattended.verdict === 'deny',
      JSON.stringify({ d: unattended.downgraded, h: unattended.needsHuman, v: unattended.verdict }))

    const attended = await judge({ action: 'kb.write', baseDecision: 'ask', attended: true })
    ok('接线映射：有人值守 → needsHuman=true 且 downgraded=false（该翻成 ask）',
      attended.needsHuman === true && attended.downgraded === false && attended.verdict === 'ask',
      JSON.stringify({ d: attended.downgraded, h: attended.needsHuman, v: attended.verdict }))

    const allowed = await judge({ action: 'kb.read', baseDecision: 'allow', reviewer: () => ({ verdict: 'allow', reason: '' }) })
    ok('接线映射：放行时 needsHuman=false 且不是 deny（该转给 next 而不是直接 allow）',
      allowed.verdict === 'allow' && allowed.needsHuman === false && allowed.downgraded === false,
      JSON.stringify({ v: allowed.verdict, h: allowed.needsHuman }))

    ok('接线映射：两个布尔位互斥（不会同时为真，否则接线时不知道该翻 ask 还是 deny）',
      unattended.needsHuman === false || unattended.downgraded === false,
      JSON.stringify({ h: unattended.needsHuman, d: unattended.downgraded }))
  }

  // ══════════════════════════════════════════════════════════════════
  // 一·补：闸门接线（t21）—— judge() 到 tools/pre-execute 的那一段
  // ══════════════════════════════════════════════════════════════════
  //
  // 上面那组断言钉的是「judge 的结论长什么样」。这一组钉的是「结论怎么翻成
  // 宿主的四值 PreToolDecision，以及闸门真的订上了」。
  // 分开的理由：映射错了是纯逻辑 bug，订不上是装配 bug，两类故障的排查路径完全不同。
  {
    // ── 映射：allow 必须返回 null（交给 next），不能返回 {kind:'allow'} ──
    //
    // 直接返回 allow 会把宿主上排在后面的闸门全跳掉。这是设计文档点名的
    // 最容易写错的一处，所以用「返回 null」这个可断言的事实钉住。
    const allowedDecision = await judge({ action: 'kb.read', baseDecision: 'allow', reviewer: () => ({ verdict: 'allow' }) })
    ok('闸门映射：allow 不表态（返回 null，由调用方转 next，不直接给 kind=allow）',
      toPreToolDecision(allowedDecision) === null,
      JSON.stringify(toPreToolDecision(allowedDecision)))

    const askDecision = await judge({ action: 'kb.write', baseDecision: 'ask', attended: true })
    ok('闸门映射：有人值守的 ask → kind=ask',
      toPreToolDecision(askDecision)?.kind === 'ask',
      JSON.stringify(toPreToolDecision(askDecision)))

    const denyDecision = await judge({ action: 'kb.write', baseDecision: 'ask', attended: false })
    const denyMapped = toPreToolDecision(denyDecision)
    ok('闸门映射：无人值守被压成 deny → kind=deny（不是 ask，宿主没审批支持时 ask 会被转成拒）',
      denyMapped?.kind === 'deny',
      JSON.stringify(denyMapped))

    ok('闸门映射：deny 的 reason 原样透传（不在接线层再拼一次文案）',
      denyMapped?.reason === denyDecision.reason,
      JSON.stringify({ mapped: denyMapped?.reason, judge: denyDecision.reason }))

    // ── reviewer 抛错 → ask，不是 allow（本任务的核心断言）──
    //
    // 这条守的是最危险的一种失败：审查挂了却把动作放过去。
    const throwsDecision = await judge({
      action: 'kb.write',
      baseDecision: 'allow',
      attended: true,
      reviewer: () => { throw new Error('模型 502') },
    })
    const throwsMapped = toPreToolDecision(throwsDecision)
    ok('闸门映射：reviewer 抛错 → ask，绝不落 allow',
      throwsMapped?.kind === 'ask' && throwsMapped.kind !== 'allow',
      JSON.stringify(throwsMapped))

    // ── reviewer 返回无法解析的东西 → 也落 ask ──
    const garbage = parseReviewAnswer('我觉得这个还行吧，没什么大问题')
    ok('审查回答解析：认不出 allow/ask/deny 就是 unknown（不猜安全）',
      garbage.verdict === 'unknown',
      JSON.stringify(garbage))

    ok('审查回答解析：ALLOW 大小写不敏感也认',
      parseReviewAnswer('ALLOW').verdict === 'allow')
    ok('审查回答解析：同一段里出现多个词时取最严的',
      parseReviewAnswer('allow... 其实我倾向 deny').verdict === 'deny',
      JSON.stringify(parseReviewAnswer('allow... 其实我倾向 deny')))
    ok('审查回答解析：空回答是 unknown，不是 allow',
      parseReviewAnswer('').verdict === 'unknown')

    // ── 自查工具不进闸门（否则看板每次读取都跑一遍推理）──
    ok('闸门范围：本插件自己的工具跳过（butler_board 等），别人的工具照审',
      shouldAdjudicate({ name: 'butler_board' }) === false
        && shouldAdjudicate({ name: 'dev_hub_route' }) === false
        && shouldAdjudicate({ name: 'bash' }) === true,
      JSON.stringify(['butler_board', 'dev_hub_route', 'bash'].map((n) => [n, shouldAdjudicate({ name: n })])))

    // ── 闸门真的订上了：用假宿主跑一遍，验证 on/effect 成对 ──
    const fake = makeGateHost()
    const gate = createAdjudicateGate(fake.host, { logger: quietLogger, reviewer: () => ({ verdict: 'ask', reason: '看一眼' }) })
    ok('闸门装配：订上 tools/pre-execute 且给出模式',
      gate.ok === true && gate.mode === GATE_MODES.reviewed,
      JSON.stringify(gate))
    ok('闸门装配：订阅通过 ctx.effect 成对登记（不是裸 on）',
      fake.counts.effect === 1 && fake.listeners.includes('tools/pre-execute'),
      JSON.stringify({ effect: fake.counts.effect, listeners: fake.listeners }))

    // ── 端到端：跑一次拦截，看返回的 kind 与是否调了 next ──
    const nextCalls = { n: 0 }
    const next = async () => { nextCalls.n += 1; return { kind: 'allow' } }
    const askResult = await fake.emit('tools/pre-execute', { name: 'bash', arguments: { command: 'ls' }, signal: new AbortController().signal }, next)
    ok('闸门行为：审查说 ask → 返回 kind=ask 且不调 next（不让它继续派发）',
      askResult?.kind === 'ask' && nextCalls.n === 0,
      JSON.stringify({ result: askResult, next: nextCalls.n }))

    // ── allow 时转 next，而不是自己给 allow ──
    const fake2 = makeGateHost()
    // 必须显式 baseDecision:'allow'：默认是 'ask'，而「模型说 allow 不能推翻上游的 ask」
    // 是刻意的（模型不是批准人）。要测 allow 通路就得让上游先允许。
    createAdjudicateGate(fake2.host, { logger: quietLogger, baseDecision: 'allow', reviewer: () => ({ verdict: 'allow', reason: '' }) })
    let passed = 0
    const next2 = async () => { passed += 1; return { kind: 'allow' } }
    const allowResult = await fake2.emit('tools/pre-execute', { name: 'bash', arguments: { command: 'ls' }, signal: new AbortController().signal }, next2)
    ok('闸门行为：审查说 allow → 调 next 让它继续（不跳过后面的闸门）',
      passed === 1 && allowResult?.kind === 'allow',
      JSON.stringify({ next: passed, result: allowResult }))

    // ── 自查工具直接转 next ──
    const fake3 = makeGateHost()
    createAdjudicateGate(fake3.host, { logger: quietLogger, reviewer: () => ({ verdict: 'deny', reason: '不该' }) })
    let selfPassed = 0
    await fake3.emit('tools/pre-execute', { name: 'butler_board', arguments: {}, signal: new AbortController().signal }, async () => { selfPassed += 1; return { kind: 'allow' } })
    ok('闸门行为：自查工具直接放行（不跑审查，避免看板每次读取都推理）',
      selfPassed === 1, '实际 next 调用 ' + selfPassed)

    // ── 核心：exec.signal 被真的传给 reviewer ──
    //
    // 判据不是「代码里写了 signal」——那只证明写过，不证明传到了。
    // 这里起一个带 signal 的假 exec，断言 reviewer 收到的是**同一个** signal 对象，
    // 且中途 abort 后它确实变成 aborted。
    const fake4 = makeGateHost()
    const controller = new AbortController()
    let seenSignal = null
    let abortedWhenSeen = null
    createAdjudicateGate(fake4.host, {
      logger: quietLogger,
      reviewer: (seed) => {
        seenSignal = seed.signal
        abortedWhenSeen = seed.signal?.aborted === true
        return { verdict: 'ask', reason: '看一眼' }
      },
    })
    const execWithSignal = { name: 'bash', arguments: { command: 'ls' }, signal: controller.signal }
    await fake4.emit('tools/pre-execute', execWithSignal, async () => ({ kind: 'allow' }))
    ok('signal：reviewer 收到的是 exec.signal 同一个对象（不是 undefined、不是新建的）',
      seenSignal === controller.signal,
      JSON.stringify({ same: seenSignal === controller.signal, got: seenSignal === undefined ? 'undefined' : 'object' }))
    ok('signal：那一刻还没 abort（证明传的是活 signal，不是快照）',
      abortedWhenSeen === false,
      String(abortedWhenSeen))

    // 中途 abort：再跑一次，这次先 abort 再调用，reviewer 应当看到 aborted=true。
    const controller2 = new AbortController()
    let aborted2 = null
    const fake5 = makeGateHost()
    createAdjudicateGate(fake5.host, {
      logger: quietLogger,
      reviewer: (seed) => { aborted2 = seed.signal?.aborted === true; return { verdict: 'ask', reason: 'x' } },
    })
    controller2.abort()
    await fake5.emit('tools/pre-execute', { name: 'bash', arguments: {}, signal: controller2.signal }, async () => ({ kind: 'allow' }))
    ok('signal：exec.signal 已 abort 时 reviewer 能看到 aborted=true（不是死信号）',
      aborted2 === true, String(aborted2))

    // ── 没有 reviewer 时落第 3 层，不是放行 ──
    const fake6 = makeGateHost()
    createAdjudicateGate(fake6.host, { logger: quietLogger, reviewer: null })
    const noReview = await fake6.emit('tools/pre-execute', { name: 'bash', arguments: { command: 'ls' }, signal: new AbortController().signal }, async () => ({ kind: 'allow' }))
    ok('闸门行为：没注入 reviewer → 落转人工 kind=ask（不是放行）',
      noReview?.kind === 'ask',
      JSON.stringify(noReview))

    // ── judge 自己抛错时按转人工处理，不吞成放行 ──
    const fake7 = makeGateHost()
    createAdjudicateGate(fake7.host, {
      logger: quietLogger,
      reviewer: () => { throw new Error('boom') },
    })
    const boomResult = await fake7.emit('tools/pre-execute', { name: 'bash', arguments: {}, signal: new AbortController().signal }, async () => ({ kind: 'allow' }))
    ok('闸门行为：reviewer 抛错 → kind=ask（主控断言：不落 allow）',
      boomResult?.kind === 'ask' && boomResult.kind !== 'allow',
      JSON.stringify(boomResult))

    // ── 日志必须能区分「我们判的 deny」与「宿主可能转的 deny」──
    //
    // 宿主契约：missing approval support turns `ask` into denial。
    // 所以用户看到「被拒」有两个来源。不区分的话，排查时只能看到一句「拒绝」，
    // 分不清是静态规则拦的、模型拦的、还是宿主没有审批界面。
    {
      const lines = []
      const recording = { debug() {}, info: (m) => lines.push(m), warn: (m) => lines.push(m), error() {} }
      const fakeLog = makeGateHost()
      createAdjudicateGate(fakeLog.host, { logger: recording, reviewer: () => ({ verdict: 'ask', reason: '看一眼' }) })
      await fakeLog.emit('tools/pre-execute', { name: 'bash', arguments: { command: 'ls' }, signal: new AbortController().signal }, async () => ({ kind: 'allow' }))
      ok('日志可区分：转人工时标 ASK(host-may)（说明宿主可能转成拒绝）',
        lines.some((m) => m.includes('ASK(host-may)')),
        JSON.stringify(lines))

      const lines2 = []
      const recording2 = { debug() {}, info: (m) => lines2.push(m), warn: (m) => lines2.push(m), error() {} }
      const fakeDeny = makeGateHost()
      createAdjudicateGate(fakeDeny.host, { logger: recording2, attended: () => false, reviewer: () => ({ verdict: 'ask', reason: '看一眼' }) })
      await fakeDeny.emit('tools/pre-execute', { name: 'bash', arguments: { command: 'ls' }, signal: new AbortController().signal }, async () => ({ kind: 'allow' }))
      ok('日志可区分：我们判的拒绝标 DENY(self) 且写明来源层',
        lines2.some((m) => m.includes('DENY(self)') && m.includes('unattended-downgrade')),
        JSON.stringify(lines2))
    }

    // ── 第一层拦下的动作，闸门直接 deny，reviewer 一次都不调用 ──
    const fake8 = makeGateHost()
    let reviewTouched = false
    createAdjudicateGate(fake8.host, {
      logger: quietLogger,
      reviewer: () => { reviewTouched = true; return { verdict: 'allow', reason: '' } },
    })
    const forcePush = await fake8.emit('tools/pre-execute', { name: 'bash', arguments: { command: 'git push --force' }, signal: new AbortController().signal }, async () => ({ kind: 'allow' }))
    ok('闸门行为：静态规则命中（强推）→ kind=deny 且 reviewer 一次都不调用',
      forcePush?.kind === 'deny' && reviewTouched === false,
      JSON.stringify({ kind: forcePush?.kind, reviewTouched }))
  }

  // ── 静态规则的三个判据函数单独可测 ─────────────────────────────
  {
    ok('判据：isGitForcePush 认 --force', isGitForcePush({ command: 'git push --force' }) === true)
    ok('判据：isGitForcePush 不认普通 push', isGitForcePush({ command: 'git push origin main' }) === false)
    ok('判据：isRecursiveDelete 认 rm -rf', isRecursiveDelete({ command: 'rm -rf x' }) === true)
    ok('判据：isRecursiveDelete 不认 rm 单文件', isRecursiveDelete({ command: 'rm x' }) === false)
    ok('判据：isRealPublish 认 npm publish', isRealPublish('publish.execute', { command: 'npm publish' }) === true)
    ok('判据：isDraftRun 认 --dry-run', isDraftRun({ command: 'npm publish --dry-run' }) === true)
    ok('静态规则表每条都有 id / match / reason',
      STATIC_RULES.every((rule) => typeof rule.id === 'string' && typeof rule.match === 'function' && typeof rule.reason === 'function'),
      JSON.stringify(STATIC_RULES.map((r) => r.id)))
  }

  // ── 空动作名是装配错误，不是放行 ───────────────────────────────
  {
    const missing = await judge({ action: '' })
    ok('装配错误：动作名为空 → deny + 说清是调用方漏传',
      missing.verdict === 'deny' && missing.rule === 'missing-action' && missing.reason.includes('漏传'),
      JSON.stringify(missing))
  }

  // ══════════════════════════════════════════════════════════════════
  // 二、按角色绑模型路由
  // ══════════════════════════════════════════════════════════════════

  ok('路由字段恰三个且顺序固定', ROUTE_FIELDS.length === 3 && ROUTE_FIELDS.join(',') === 'provider,model,reasoningEffort',
    JSON.stringify(ROUTE_FIELDS))

  {
    ok('空路由三格全空', isInheritedRoute(emptyRoute()) === true)

    const half = { provider: 'p', model: '' }
    ok('只填 provider 不算完整（provider 与 model 必须成对）',
      routeCompleteness(half).complete === false && routeCompleteness(half).missing.includes('model'),
      JSON.stringify(routeCompleteness(half)))

    ok('只填一半时不拼、落回继承，并把缺的格子说出来',
      resolveRoute('staff', { roles: { staff: half } }, { fallback: { provider: 'f', model: 'g' } }).notice.includes('缺 model'),
      resolveRoute('staff', { roles: { staff: half } }, { fallback: { provider: 'f', model: 'g' } }).notice)

    const weird = normalizeRoute({ provider: ' p ', model: ' m ', reasoningEffort: 'MAX', extra: 'x' })
    ok('归一：trim + 档位小写 + 丢掉未知键',
      weird.provider === 'p' && weird.model === 'm' && weird.reasoningEffort === 'max' && weird.extra === undefined,
      JSON.stringify(weird))

    const badEffort = normalizeRoute({ provider: 'p', model: 'm', reasoningEffort: '野值' })
    ok('归一：不认识的档位名丢掉而不是留着（留着派活时会被静默丢弃）',
      badEffort.reasoningEffort === '', JSON.stringify(badEffort))
  }

  {
    const routes = { roles: { staff: { provider: 'prov-a', model: 'mod-a', reasoningEffort: 'low' } } }
    const resolved = resolveRoute('staff', routes)
    ok('解析：三格齐全时 used 角色路由，source=role',
      resolved.source === 'role' && resolved.agentOptions.provider === 'prov-a' && resolved.agentOptions.model === 'mod-a',
      JSON.stringify(resolved))

    const inherited = resolveRoute('staff', { roles: {} })
    ok('解析：角色没配 → 继承宿主，agentOptions 是空对象（不是猜一个默认）',
      inherited.source === 'inherited' && Object.keys(inherited.agentOptions).length === 0,
      JSON.stringify(inherited))

    const viaFallback = resolveRoute('staff', { roles: {} }, { fallback: { provider: 'fp', model: 'fm' } })
    ok('解析：角色没配但给了全局默认 → source=fallback',
      viaFallback.source === 'fallback' && viaFallback.agentOptions.provider === 'fp',
      JSON.stringify(viaFallback))
  }

  {
    // 主 Agent 不读角色表 —— 这是本组最要紧的一条隔离。
    const routes = { roles: { staff: { provider: 'prov-a', model: 'mod-a' } } }
    const main = resolveForAgent({ role: 'staff', routes, isMain: true })
    const sub = resolveForAgent({ role: 'staff', routes, isMain: false })
    ok('主 Agent 不按角色绑路由（agentOptions 空，不覆盖用户手选的模型）',
      main.isMain === true && Object.keys(main.agentOptions).length === 0 && main.source === 'inherited',
      JSON.stringify(main))
    ok('子 Agent 与主 Agent 拿到不同 model（这是「按角色绑」的可断言证据）',
      sub.agentOptions.model === 'mod-a' && main.agentOptions.model === undefined,
      `sub=${sub.agentOptions.model} main=${main.agentOptions.model}`)
  }

  {
    // 源码里不许出现写死的 provider 字面量。
    const source = readFileSync(new URL('../src/model/routes.js', import.meta.url), 'utf8')
    const hardcoded = ['deepseek', 'openai', 'anthropic', 'qwen', 'moonshot', 'zhipu', 'volcengine']
      .filter((word) => new RegExp(`['"\`]${word}`, 'i').test(source))
    ok('实现里没有写死任何 provider 字符串（全部来自配置）',
      hardcoded.length === 0, `命中：${hardcoded.join(',')}`)
  }

  {
    const described = describeRoute(resolveRoute('staff', { roles: { staff: { provider: 'prov-a', model: 'mod-a' } } }))
    ok('描述：说清落到了哪个角色、哪家渠道、哪档',
      described.includes('staff') && described.includes('prov-a') && described.includes('mod-a'),
      described)
  }

  // ── 接进 launcher：子 Agent 真的拿到不同 model ─────────────────
  {
    const root = makeRoot()
    await writeSettings(root, {
      routes: {
        roles: {
          staff: { provider: 'prov-staff', model: 'mod-staff', reasoningEffort: 'low' },
          manager: { provider: 'prov-mgr', model: 'mod-mgr' },
        },
      },
    })

    const staffRun = makeHost()
    const staffResult = await createSession({ sessionId: 's-staff', role: 'staff' }, { host: staffRun.host, workOrderRoot: root })
    ok('接线：子 Agent 绑 staff 后，宿主收到 prov-staff/mod-staff',
      staffResult.ok === true &&
        staffRun.calls[0].agentOptions.provider === 'prov-staff' &&
        staffRun.calls[0].agentOptions.model === 'mod-staff' &&
        staffRun.calls[0].agentOptions.reasoningEffort === 'low',
      JSON.stringify(staffRun.calls[0] && staffRun.calls[0].agentOptions))

    const mgrRun = makeHost()
    const mgrResult = await createSession({ sessionId: 's-mgr', role: 'manager' }, { host: mgrRun.host, workOrderRoot: root })
    ok('接线：不同角色拿到不同 model（staff vs manager）',
      mgrResult.ok === true &&
        mgrRun.calls[0].agentOptions.model === 'mod-mgr' &&
        mgrRun.calls[0].agentOptions.model !== staffRun.calls[0].agentOptions.model,
      `staff=${staffRun.calls[0].agentOptions.model} mgr=${mgrRun.calls[0].agentOptions.model}`)

    ok('接线：routeSource 如实标 role（能区分「配了」与「落回默认」）',
      staffResult.routeSource === 'role' && mgrResult.routeSource === 'role',
      `${staffResult.routeSource} / ${mgrResult.routeSource}`)

    const mainRun = makeHost()
    const mainResult = await createSession(
      { sessionId: 's-main', role: 'staff', isMain: true },
      { host: mainRun.host, workOrderRoot: root },
    )
    ok('接线：主 Agent 即使给了 role 也不套角色路由',
      mainResult.ok === true && mainRun.calls[0].agentOptions === undefined && mainResult.routeSource === 'inherited',
      JSON.stringify({ opts: mainRun.calls[0].agentOptions, src: mainResult.routeSource }))

    // 「不在册」要靠 roleExists 告诉它；不传时它只知道「没有配路由」。
    // 两条路径都要有一个说得过去的提示，不能静默落回默认。
    const ghostRun = makeHost()
    const ghostResult = await createSession(
      { sessionId: 's-ghost', role: '不存在的岗位', roleExists: () => false },
      { host: ghostRun.host, workOrderRoot: root },
    )
    ok('接线：角色不在册时不报错、落回继承，并说清「不在册」',
      ghostResult.ok === true && ghostRun.calls[0].agentOptions === undefined &&
        ghostResult.routeNotice.includes('不在册'),
      ghostResult.routeNotice)

    const noRoleRun = makeHost()
    const noRoleResult = await createSession({ sessionId: 's-norole' }, { host: noRoleRun.host, workOrderRoot: root })
    ok('接线：没给角色时落回继承，并提示「这次按全局默认走」',
      noRoleResult.ok === true && noRoleRun.calls[0].agentOptions === undefined &&
        noRoleResult.routeNotice.includes('没有给角色'),
      noRoleResult.routeNotice)

    const explicitRun = makeHost()
    await createSession(
      { sessionId: 's-exp', role: 'staff', agentOptions: { provider: 'prov-x', model: 'mod-x' } },
      { host: explicitRun.host, workOrderRoot: root },
    )
    ok('接线：调用方显式传 agentOptions 时不被角色路由覆盖',
      explicitRun.calls[0].agentOptions.provider === 'prov-x',
      JSON.stringify(explicitRun.calls[0].agentOptions))
  }

  // ── settings 层：空串继承 + unattended 只认严格 true ────────────
  {
    const empty = emptySettings()
    ok('设置：空设置的 routes 是「没有角色 + 有人值守」',
      JSON.stringify(empty.routes) === JSON.stringify({ roles: {}, unattended: false }),
      JSON.stringify(empty.routes))

    const root = makeRoot()
    await writeSettings(root, { routes: { roles: {}, unattended: true } })
    const back = await readSettings(root)
    ok('设置：unattended=true 能写进去再读回来',
      back.ok === true && isUnattended(back.settings.routes) === true,
      JSON.stringify(back.settings && back.settings.routes))

    ok('设置：unattended 只认布尔 true（字符串 "true" 当有人值守）',
      isUnattended({ unattended: 'true' }) === false)

    const readBack = normalizeRoutes({ roles: { staff: { provider: 'p', model: 'm' } } })
    ok('设置：normalizeRoutes 归一出角色表', readBack.roles.staff.provider === 'p', JSON.stringify(readBack))

    const dumped = JSON.stringify(normalizeRoutes({ roles: { a: { provider: 'p', model: 'm', extra: 1 } } }))
    ok('设置：未知键在归一后消失（不会写回一个没人读的键）', !dumped.includes('extra'), dumped)
  }

  // ══════════════════════════════════════════════════════════════════
  // 三、三维成本账
  // ══════════════════════════════════════════════════════════════════

  ok('三维度 id 恰三个且顺序是 角色 → 工单 → 天',
    COST_DIMENSIONS.length === 3 && COST_DIMENSIONS.join(',') === 'role,workOrder,day',
    JSON.stringify(COST_DIMENSIONS))

  {
    const ledger = {
      days: [
        { date: '2026-12-01', byProviderModel: {
          'p:m': { calls: 2, costCny: 1.5, input: 10, output: 5, role: 'staff', workOrderId: 'wo-1' },
        } },
        { date: '2026-12-02', byProviderModel: {
          'p:m': { calls: 1, costCny: 2.0, input: 8, output: 3, role: 'manager', workOrderId: 'wo-2' },
          'q:n': { calls: 3, costCny: 0.5, input: 4, output: 2, role: 'staff', workOrderId: 'wo-1' },
        } },
      ],
    }

    const result = aggregateCostByDimension(ledger)
    ok('成本：三维都可得（账本带 role 与 workOrderId 标签）',
      result.available === true && result.role.available === true && result.workOrder.available === true && result.day.available === true,
      JSON.stringify({ a: result.available, r: result.role.available, w: result.workOrder.available, d: result.day.available }))

    ok('成本：合计等于各天之和（6 次调用 / 4.0 元）',
      result.total.calls === 6 && Math.abs(result.total.cost - 4.0) < 1e-9,
      JSON.stringify(result.total))

    const staffRow = result.role.rows.find((row) => row.key === 'staff')
    ok('成本：按角色聚合把跨天跨模型的同一角色并成一行（staff = 5 次 / 2.0 元）',
      staffRow !== undefined && staffRow.calls === 5 && Math.abs(staffRow.cost - 2.0) < 1e-9,
      JSON.stringify(staffRow))

    const wo1 = result.workOrder.rows.find((row) => row.key === 'wo-1')
    ok('成本：按工单聚合把两个模型上的同一张单并成一行（wo-1 = 5 次）',
      wo1 !== undefined && wo1.calls === 5, JSON.stringify(wo1))

    ok('成本：按天每天一行（2 天 2 行）', result.day.rows.length === 2, JSON.stringify(result.day.rows.map((r) => r.key)))

    // staff 实际是 1.5 + 0.5 = 2.0，与 manager 的 2.0 恰好相等 —— 这组数据测不出「谁更贵」，
    // 只能测「相等时按 key 升序」这一条稳定性。要测降序得另给一组差距明显的数据。
    ok('成本：金额相同时按 key 升序（manager 在 staff 前，排序稳定不抖）',
      result.role.rows[0].cost === result.role.rows[1].cost &&
        result.role.rows[0].key === 'manager' && result.role.rows[1].key === 'staff',
      JSON.stringify(result.role.rows.map((r) => `${r.key}:${r.cost}`)))

    const skewed = aggregateCostByDimension({
      days: [{ date: 'd', byProviderModel: {
        'p:m': { calls: 1, costCny: 9, role: 'expensive', workOrderId: 'w1' },
        'p:n': { calls: 1, costCny: 1, role: 'cheap', workOrderId: 'w2' },
      } }],
    })
    ok('成本：花费不同时按降序（贵的排前）',
      skewed.role.rows[0].key === 'expensive' && skewed.role.rows[0].cost === 9,
      JSON.stringify(skewed.role.rows.map((r) => `${r.key}:${r.cost}`)))
  }

  {
    // 没有标签 → 前两维「不可得」，不是 0。
    const noLabels = { days: [{ date: '2026-12-01', byProviderModel: { 'p:m': { calls: 1, costCny: 1 } } }] }
    const result = aggregateCostByDimension(noLabels)
    ok('成本：账本没 role 标签时按角色「不可得」，不是 0',
      result.role.available === false && result.role.rows.length === 0 && result.role.reason.includes('role'),
      JSON.stringify(result.role))

    ok('成本：账本没标签时按天仍可得（天是账本自带的）',
      result.day.available === true && result.day.rows.length === 1,
      JSON.stringify(result.day.rows))

    ok('成本：缺标签时顶层 reason 说清「要给前两维记账得先带标签」',
      result.reason.includes('role') && result.reason.includes('workOrderId'), result.reason)
  }

  {
    const none = aggregateCostByDimension({ days: [] })
    ok('成本：没有账本时三维全不可得且原因可读',
      none.available === false && none.role.available === false && none.reason.length > 0,
      none.reason)

    const garbled = aggregateCostByDimension(null)
    ok('成本：账本形状不对时不抛，返回不可得', garbled.available === false, JSON.stringify(garbled.reason))

    const empty = aggregateCostByDimension({ days: [{ date: '2026-12-01', byProviderModel: {} }] })
    ok('成本：有日期分片但无桶时给「没有可聚合的日期分片」而不是崩溃',
      empty.available === false, empty.reason)
  }

  {
    const flat = flattenLedger({
      days: [{ date: 'd1', byProviderModel: {
        'p:m': { calls: 1, cost: 9, costCny: 3, role: 'staff', workOrderId: 'w1' },
      } }],
    })
    ok('成本：同一行同时有 cost 与 costCny 时取本币（口径与 dashboard 一致）',
      flat.rows[0].cost === 3, JSON.stringify(flat.rows[0]))

    ok('成本：flattenLedger 能报出标签是否存在',
      flat.hasRoleLabel === true && flat.hasWorkOrderLabel === true,
      JSON.stringify({ r: flat.hasRoleLabel, w: flat.hasWorkOrderLabel }))
  }

  {
    const linesOut = renderCostReport(aggregateCostByDimension({
      days: [{ date: 'd1', byProviderModel: { 'p:m': { calls: 1, costCny: 2, role: 'staff', workOrderId: 'w1' } } }],
    }))
    ok('成本：报告渲染出合计与三个维度标题',
      linesOut.some((line) => line.includes('成本账')) &&
        linesOut.some((line) => line.includes('按角色')) &&
        linesOut.some((line) => line.includes('按工单')) &&
        linesOut.some((line) => line.includes('按天')),
      linesOut.join(' | '))

    const unavailable = renderCostReport(aggregateCostByDimension(null))
    ok('成本：不可得时报告写原因而不是写 0',
      unavailable[0].includes('不可得') && !unavailable[0].includes('0.00'),
      unavailable.join(' | '))
  }

  {
    // 零定时器：本模块源码里不许出现定时器。
    const source = readFileSync(new URL('../src/services/cost-ledger.js', import.meta.url), 'utf8')
    const timers = ['setInterval', 'setTimeout', 'requestAnimationFrame', 'setImmediate']
      .filter((name) => source.includes(name))
    ok('成本：源码零定时器（懒采样，没调用就没有新数字）', timers.length === 0, `命中：${timers.join(',')}`)
  }

  {
    // 纯函数：同样的输入两次调用结果一致，且不改入参。
    const ledger = { days: [{ date: 'd1', byProviderModel: { 'p:m': { calls: 1, costCny: 2, role: 'staff', workOrderId: 'w' } } }] }
    const snapshot = JSON.stringify(ledger)
    const a = JSON.stringify(aggregateCostByDimension(ledger))
    const b = JSON.stringify(aggregateCostByDimension(ledger))
    ok('成本：纯函数（两次调用结果一致，且不改入参）',
      a === b && JSON.stringify(ledger) === snapshot, a === b ? '入参被改' : '两次结果不同')
  }

  // ══════════════════════════════════════════════════════════════════
  // 四、attention 角色权重
  // ══════════════════════════════════════════════════════════════════

  ok('权重：老板 3 > 经理 2 > 普通成员 1 > 外部协作 0',
    ROLE_WEIGHTS.owner > ROLE_WEIGHTS.manager &&
      ROLE_WEIGHTS.manager > ROLE_WEIGHTS.staff &&
      ROLE_WEIGHTS.staff > ROLE_WEIGHTS.guest,
    JSON.stringify(ROLE_WEIGHTS))

  ok('权重：每个在册岗位都有权重（不留 undefined 让排序抖动）',
    ROLE_IDS.every((id) => typeof roleWeightOf(id) === 'number'),
    ROLE_IDS.filter((id) => typeof roleWeightOf(id) !== 'number').join(','))

  ok('权重：不在册的角色按 1 处理，不落进 0（0 是「外部协作」的语义）',
    roleWeightOf('查无此岗') === 1, String(roleWeightOf('查无此岗')))

  ok('权重：经理看全公司，普通成员不看',
    seesWholeCompany('manager') === true && seesWholeCompany('staff') === false,
    JSON.stringify({ m: seesWholeCompany('manager'), s: seesWholeCompany('staff') }))

  {
    ok('归属：owner_role 命中即算自己的', ownedByRole({ owner_role: 'staff' }, 'staff') === true)
    ok('归属：字段对不上时不算（不猜「大概是我的」）', ownedByRole({ owner_role: 'staff' }, 'manager') === false)
    ok('归属：没给角色时不算', ownedByRole({ owner_role: 'staff' }, '') === false)

    ok('加权：自己名下的单权重远高于任何职位加成',
      weightForViewer({ owner_role: 'staff' }, { viewerRole: 'staff' }) >
        weightForViewer({ owner_role: 'manager' }, { viewerRole: 'owner' }),
      `${weightForViewer({ owner_role: 'staff' }, { viewerRole: 'staff' })} vs ${weightForViewer({ owner_role: 'manager' }, { viewerRole: 'owner' })}`)

    ok('加权：没给 viewerRole 时不加任何权重',
      weightForViewer({ owner_role: 'staff' }, {}) === 0, String(weightForViewer({ owner_role: 'staff' }, {})))
  }

  {
    const orders = [
      { id: 'staff-own', status: 'failed', goal: '员工自己的', owner_role: 'staff', reversibility: 'irreversible' },
      { id: 'mgr-own', status: 'failed', goal: '经理的', owner_role: 'manager', reversibility: 'irreversible' },
    ]

    const asStaff = budgetAttention({ workOrders: orders, viewerRole: 'staff' })
    const asManager = budgetAttention({ workOrders: orders, viewerRole: 'manager' })
    const asOwner = budgetAttention({ workOrders: orders, viewerRole: 'owner' })

    ok('排序：员工视角下自己的单排在最前',
      asStaff.interrupt !== null && asStaff.interrupt.id === 'staff-own',
      JSON.stringify(asStaff.interrupt && asStaff.interrupt.id))

    ok('排序：经理视角下经理的单排在前面（职位权重生效）',
      asManager.interrupt !== null && asManager.interrupt.id === 'mgr-own',
      JSON.stringify(asManager.interrupt && asManager.interrupt.id))

    ok('排序：老板视角下也是经理的单（经理权重 2 > 员工 1）',
      asOwner.interrupt !== null && asOwner.interrupt.id === 'mgr-own',
      JSON.stringify(asOwner.interrupt && asOwner.interrupt.id))

    const anonymous = budgetAttention({ workOrders: orders })
    ok('排序：没给 viewerRole 时退化成输入序（与加权重之前一致）',
      anonymous.interrupt !== null && anonymous.interrupt.id === 'staff-own',
      JSON.stringify(anonymous.interrupt && anonymous.interrupt.id))

    ok('排序：返回形状仍是三键（不因加权重而多出 viewerRole）',
      Object.keys(asStaff).sort().join(',') === 'digest,interrupt,queued',
      Object.keys(asStaff).join(','))

    ok('排序：viewerOf 归一空格，空串表示没按角色排',
      viewerOf(' staff ') === 'staff' && viewerOf(undefined) === '',
      `${JSON.stringify(viewerOf(' staff '))} / ${JSON.stringify(viewerOf(undefined))}`)
  }

  {
    // 跨 attention 档时，职位权重不该压过 attention。
    const orders = [
      { id: 'mgr-running', status: 'running', owner_role: 'manager', attention: 'running' },
      { id: 'staff-blocked', status: 'failed', owner_role: 'staff', attention: 'blocked', reversibility: 'irreversible' },
    ]
    const result = budgetAttention({ workOrders: orders, viewerRole: 'manager' })
    ok('排序：职位权重不跨 attention 档（running 的经理单不压过 blocked 的普通单）',
      result.interrupt !== null && result.interrupt.id === 'staff-blocked',
      JSON.stringify(result.interrupt && result.interrupt.id))
  }

  {
    ok('说明：给员工的一句话讲清「自己的单排最前」', describeScope('staff').includes('你自己'), describeScope('staff'))
    ok('说明：给经理的一句话讲清「部门范围优先」', describeScope('manager').includes('部门'), describeScope('manager'))
    ok('说明：给外部协作讲清「只把你被点名的排上来」', describeScope('guest').includes('点名'), describeScope('guest'))
    ok('说明：没给角色时不输出任何说明（不编造）', describeScope('') === '', describeScope(''))
  }

  // ══════════════════════════════════════════════════════════════════
  // 汇总
  // ══════════════════════════════════════════════════════════════════
  console.log(lines.join('\n'))
  console.log(`\n${lines.length - failed}/${lines.length} 通过${failed ? `，${failed} 条失败` : ''}`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error('SUITE CRASH:', error)
  process.exit(1)
})
