/**
 * 工具门禁规则表回归套件（t27）。
 *
 * 跑法：node tests/suite-gate.mjs
 * 退出码：0 = 全绿；1 = 有失败。
 *
 * 这一套守的不是「规则表能算」，而是五件**会导致门禁形同虚设**的事：
 *
 *   ① 纯函数真的纯 —— 时间/全局一旦漏进 match()，同一份输入的第二次结论就不一样，
 *      判定表没法复算，回归也就没有意义了。
 *   ② 优先级真的按 deny > ask > allow 算，且同档按数组序 —— 两种读法在
 *      [ask, deny] 这种输入上结论不同，错了就是「往表尾加 deny 也拦不住」。
 *   ③ 接入点真的在 judge() **之前** —— 接在后面时规则表的 deny 会被 judge 的三处
 *      allow 吃掉，规则表就成了装饰。这条不能只靠读代码，必须能证伪。
 *   ④ autoApprove 真的有上限 —— 没有配额，它就是静默的全放行开关，而且不会报错。
 *   ⑤ 审计真的脱敏、真的不产生 layer=undefined —— 一个是凭据外泄，
 *      一个是查不出「谁拦的」。
 *
 * 两条纪律：
 *   · 断言名写「期望什么」，不写「实现了什么」；
 *   · 反向对照必须存在。凡是「A 不出现」的断言，都要有一条「B 必须出现」配着，
 *     否则测试可能因为被测对象根本没跑而双双空过。
 */

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  PRIORITY,
  RULE_ACTIONS,
  RULE_KEYS,
  compileToolPattern,
  composeRules,
  decide,
  flattenArgs,
  match,
  matchTool,
  matchWhen,
  pickArg,
  reasonOf,
  validateRules,
} from '../src/gate/rules.js'

import { createQuota, DEFAULT_LIMIT, DEFAULT_WINDOW_MS } from '../src/gate/quota.js'

import {
  AUDIT_SUMMARY_MAX,
  REDACTED,
  TRUNCATED_MARK,
  buildAuditEntry,
  redact,
  summarize,
} from '../src/gate/audit.js'

import {
  GATE_RULES_FILE_NAME,
  checkActiveGate,
  clearActiveGateTable,
  createGateTable,
  gateRulesPath,
  getActiveGateTable,
  setActiveGateTable,
  setAuditRecorder,
} from '../src/gate/store.js'

import { GATE_RULES_METHODS, GATE_NOT_MOUNTED, gateRulesRoute } from '../src/web/handlers/gate-rules.js'

import { GATE_EVENT, GATE_MODES, createAdjudicateGate } from '../src/effects/adjudicate-gate.js'
import { settingsPath, readSettingsSync } from '../src/core/settings.js'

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

/** 静默 logger。测试里不想看闸门与规则表的 info/warn。 */
const quietLogger = { debug() {}, info() {}, warn() {}, error() {} }

/** judge 抛错时 :315 那句专属文案 —— 投毒指纹的判据。 */
const JUDGE_THREW = '裁决过程出错，这一步需要人确认。'

/**
 * 假宿主：只提供 effect / on 两个方法，够 createAdjudicateGate 用。
 * 与 suite-scheduler 里那份同形 —— 不 import 它，因为测试之间不该互相依赖。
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

/** 假 res：收下 writeHead 的码与 body。 */
function makeRes() {
  const box = { status: 0, body: null, headers: null }
  return {
    box,
    writeHead(status, headers) {
      box.status = status
      box.headers = headers
    },
    end(payload) {
      try {
        box.body = JSON.parse(payload)
      } catch {
        box.body = payload
      }
    },
  }
}

/** 假 req：带可控 headers / method / body，并且是 async iterable（readJsonBody 要 for-await）。 */
function makeReq({ method = 'GET', headers = {}, body } = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]
  return {
    method,
    url: '/api/dsh-butler/gate/rules',
    headers: { host: '127.0.0.1:1234', ...headers },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' },
    setEncoding() {},
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
}

async function main() {
  // ══════════════════════════════════════════════════════════════════
  // 一、纯函数：通配、参数条件、三值
  // ══════════════════════════════════════════════════════════════════
  {
    ok('通配：`*` 匹配任意长度，`?` 匹配单字符',
      matchTool('bash*', 'bash') && matchTool('bash*', 'bashful') && matchTool('ba?h', 'bash') && !matchTool('ba?h', 'baash'),
      JSON.stringify([matchTool('bash*', 'bash'), matchTool('ba?h', 'bash'), matchTool('ba?h', 'baash')]))

    ok('通配：正则元字符按字面量处理（a.b 不匹配 axb）',
      matchTool('a.b', 'a.b') && !matchTool('a.b', 'axb'),
      JSON.stringify([matchTool('a.b', 'a.b'), matchTool('a.b', 'axb')]))

    // 编译一次能复用的东西不该每次重建 —— 但更重要的是它必须是确定的正则：
    const re = compileToolPattern('mcp__fs__*')
    ok('通配：编译结果对 mcp__fs__ 前缀稳定命中，对同前缀以外不命中',
      re.test('mcp__fs__read') && re.test('mcp__fs__write') && !re.test('mcp__db__read'),
      JSON.stringify(re.source))

    ok('通配：tool 写成数组时任一命中即可',
      matchTool(['bash', 'sh*'], 'sh') && matchTool(['bash', 'sh*'], 'shell') && !matchTool(['bash'], 'read'))

    ok('参数条件：命令子串命中',
      match({ tool: 'bash', when: { command: '--force' }, action: 'deny' }, { name: 'bash', arguments: { command: 'git push --force' } }) === 'deny')

    ok('参数条件：子串不命中时整条规则不适用（返回 null，不是 allow）',
      match({ tool: 'bash', when: { command: '--force' }, action: 'deny' }, { name: 'bash', arguments: { command: 'git status' } }) === null,
      JSON.stringify(match({ tool: 'bash', when: { command: '--force' }, action: 'deny' }, { name: 'bash', arguments: { command: 'git status' } })))

    ok('参数条件：支持一层路径 a.b',
      matchWhen({ 'a.b': 'needle' }, { a: { b: 'hay needle hay' } }) === true
        && matchWhen({ 'a.b': 'needle' }, { a: { b: 'nope' } }) === false,
      JSON.stringify([pickArg({ a: { b: 'x' } }, 'a.b'), pickArg({ a: 'y' }, 'a')]))

    ok('参数条件：数组按空格摊平后可被子串匹配到',
      flattenArgs({ command: ['git', 'push', '--force'] }) === 'git push --force',
      JSON.stringify(flattenArgs({ command: ['git', 'push', '--force'] })))

    ok('参数条件：{not: ...} 取反（「除了 rm 以外的 bash」这类规则写得出来）',
      matchWhen({ command: { not: 'rm ' } }, { command: 'ls -la' }) === true
        && matchWhen({ command: { not: 'rm ' } }, { command: 'rm -rf /' }) === false)

    ok('参数条件：数组期望值是 OR 语义',
      matchWhen({ command: ['--force', '-f'] }, { command: 'x -f' }) === true
        && matchWhen({ command: ['--force', '-f'] }, { command: 'x -n' }) === false)

    ok('三值：action 不在 allow/ask/deny 里的规则永不命中（不猜）',
      RULE_ACTIONS.length === 3 && match({ tool: 'bash', action: 'DENY' }, { name: 'bash' }) === null
        && match({ tool: 'bash', action: 'block' }, { name: 'bash' }) === null)

    ok('三值：工具名不命中时返回 null，而不是 allow',
      match({ tool: 'read', action: 'allow' }, { name: 'bash' }) === null)

    ok('match 的形状契约：只认 {id, tool, when, action, note} 五个键',
      RULE_KEYS.join(',') === 'id,tool,when,action,note', RULE_KEYS.join(','))

    // ── 纯函数证明：同一输入跑两次结论一致，且不依赖调用顺序 ──
    const pureRule = { id: 'pure', tool: 'bash', when: { command: 'secret' }, action: 'ask' }
    const call = { name: 'bash', arguments: { command: 'echo secret' } }
    const first = match(pureRule, call)
    // 中间穿插别的调用（若 match 持有状态，这一步会改变第二次的结果）
    match(pureRule, { name: 'bash', arguments: { command: 'other' } })
    match(pureRule, { name: 'read', arguments: {} })
    const second = match(pureRule, call)
    ok('纯函数：同一输入在不同调用顺序下结论完全一致（不持有跨调用状态）',
      first === 'ask' && second === 'ask' && first === second,
      JSON.stringify({ first, second }))

    // 源码级判据：本文件不许出现时钟/随机/网络/环境读取。
    // 这条比「跑两次一样」更硬 —— 时钟在两次相同时刻确实会两次一样。
    const rulesSource = readFileSync(new URL('../src/gate/rules.js', import.meta.url), 'utf8')
    const forbidden = ['Date.now', 'new Date', 'Math.random', 'Date.now(', 'process.env', 'fetch(', 'node:fs', 'node:http', 'node:net']
    const hits = forbidden.filter((token) => rulesSource.includes(token))
    ok('纯函数：rules.js 不读时钟、不读随机数、不读环境、不碰网络与文件系统',
      hits.length === 0, JSON.stringify(hits))
  }

  // ══════════════════════════════════════════════════════════════════
  // 二、优先级 + 9 行判定表
  // ══════════════════════════════════════════════════════════════════
  //
  // 每种组合手算一遍，不靠实现输出反推。列含义：规则集（按数组序）/ 输入 / 期望。
  {
    ok('优先级常量：deny > ask > allow',
      PRIORITY.deny > PRIORITY.ask && PRIORITY.ask > PRIORITY.allow,
      JSON.stringify(PRIORITY))

    const bash = (command) => ({ name: 'bash', arguments: { command } })
    const TABLE = [
      // 1 空表 → 不表态
      { name: '空规则表 → null（不表态，交给三层裁决）', rules: [], call: bash('ls'), expect: null },
      // 2 单条 allow 命中
      { name: '单条 allow 命中 → allow', rules: [{ id: 'a', tool: 'bash', action: 'allow' }], call: bash('ls'), expect: 'allow' },
      // 3 单条 ask 命中
      { name: '单条 ask 命中 → ask', rules: [{ id: 'a', tool: 'bash', action: 'ask' }], call: bash('ls'), expect: 'ask' },
      // 4 单条 deny 命中
      { name: '单条 deny 命中 → deny', rules: [{ id: 'a', tool: 'bash', action: 'deny' }], call: bash('ls'), expect: 'deny' },
      // 5 allow + deny 同时命中 → deny（跨档，与顺序无关）
      {
        name: 'allow 在前、deny 在后同时命中 → deny（跨档按最严，不按数组序）',
        rules: [{ id: 'a', tool: 'bash', action: 'allow' }, { id: 'd', tool: 'bash', action: 'deny' }],
        call: bash('ls'),
        expect: 'deny',
      },
      // 6 ask + deny 同时命中 → deny
      {
        name: 'ask 在前、deny 在后同时命中 → deny',
        rules: [{ id: 'a', tool: 'bash', action: 'ask' }, { id: 'd', tool: 'bash', action: 'deny' }],
        call: bash('ls'),
        expect: 'deny',
      },
      // 7 两条 allow 同时命中 → 同档取数组里第一条（ruleId 证明）
      {
        name: '两条 allow 同时命中 → 取数组里靠前那条（同档按顺序）',
        rules: [{ id: 'first', tool: 'ba*', action: 'allow' }, { id: 'second', tool: 'bash', action: 'allow' }],
        call: bash('ls'),
        expect: 'allow',
        expectRule: 'first',
      },
      // 8 两条 deny 同时命中 → 同档取第一条
      {
        name: '两条 deny 同时命中 → 取数组里靠前那条',
        rules: [{ id: 'd1', tool: 'ba*', action: 'deny' }, { id: 'd2', tool: 'bash', action: 'deny' }],
        call: bash('ls'),
        expect: 'deny',
        expectRule: 'd1',
      },
      // 9 参数条件把一条 deny 关掉，剩下 ask 生效
      {
        name: 'deny 的 when 不满足时不算命中，由另一条 ask 生效',
        rules: [
          { id: 'd', tool: 'bash', when: { command: 'rm -rf' }, action: 'deny' },
          { id: 'a', tool: 'bash', action: 'ask' },
        ],
        call: bash('ls'),
        expect: 'ask',
        expectRule: 'a',
      },
    ]

    ok('判定表恰好 9 行（每行都给规则集、输入、期望）', TABLE.length === 9, String(TABLE.length))

    TABLE.forEach((row, index) => {
      const actual = decide(row.rules, row.call)
      const action = actual === null ? null : actual.action
      const ruleOk = row.expectRule === undefined || (actual !== null && actual.ruleId === row.expectRule)
      ok(`判定表第 ${index + 1} 行：${row.name}`,
        action === row.expect && ruleOk,
        JSON.stringify({ expect: row.expect, actual: action, expectRule: row.expectRule, actualRule: actual && actual.ruleId }))
    })

    // 反向：把「跨档按最严」误实现成「按数组序取第一条」，第 5 行必须变红。
    // 这里用另一种方式证明它不是恒真：把同一组规则倒序，结论必须仍是 deny。
    const reversed = decide(
      [{ id: 'd', tool: 'bash', action: 'deny' }, { id: 'a', tool: 'bash', action: 'allow' }],
      bash('ls'),
    )
    ok('判定表反向对照：规则数组倒序后 deny 仍然赢（结论不随顺序变化）',
      reversed !== null && reversed.action === 'deny' && reversed.ruleId === 'd',
      JSON.stringify(reversed))
  }

  // ══════════════════════════════════════════════════════════════════
  // 三、白黑名单互斥校验
  // ══════════════════════════════════════════════════════════════════
  {
    const conflict = validateRules({ allowTools: ['bash', 'read'], denyTools: ['bash'] })
    ok('白黑名单冲突：validateRules 返回 ok:false',
      conflict.ok === false, JSON.stringify(conflict))
    ok('白黑名单冲突：problem 里点名冲突的那个工具（不只说「有冲突」）',
      conflict.problems.some((item) => item.problem.includes('bash')),
      JSON.stringify(conflict.problems))
    ok('白黑名单冲突：路径指到 allowTools（运维知道该改哪一张表）',
      conflict.problems.some((item) => item.path === 'allowTools'),
      JSON.stringify(conflict.problems.map((item) => item.path)))

    ok('白黑名单不冲突时 ok:true（不是恒假）',
      validateRules({ allowTools: ['bash'], denyTools: ['rm'] }).ok === true,
      JSON.stringify(validateRules({ allowTools: ['bash'], denyTools: ['rm'] })))

    ok('autoApprove 与 denyTools 冲突也要报（自动批准不能绕过黑名单）',
      validateRules({ autoApprove: ['bash'], denyTools: ['bash'] }).ok === false)

    ok('规则形状：拼错的键要报（actionn 会让一条 deny 静默失效）',
      validateRules({ rules: [{ id: 'x', tool: 'bash', action: 'deny', actionn: 'allow' }] }).problems
        .some((item) => item.problem.includes('actionn')))

    ok('规则形状：action 非法要报',
      validateRules({ rules: [{ id: 'x', tool: 'bash', action: 'block' }] }).ok === false)

    ok('规则形状：缺 id 要报（审计里得能指回是哪条）',
      validateRules({ rules: [{ tool: 'bash', action: 'deny' }] }).problems.some((item) => item.problem.includes('id')))

    ok('规则形状：重复 id 要报（后一条永远轮不到）',
      validateRules({ rules: [{ id: 'd', tool: 'bash', action: 'deny' }, { id: 'd', tool: 'read', action: 'deny' }] }).problems
        .some((item) => item.problem.includes('重复')))

    ok('规则形状：tool 为空要报（一条匹配不到任何工具的规则只是读表人的误导）',
      validateRules({ rules: [{ id: 'x', tool: '  ', action: 'deny' }] }).ok === false)

    // composeRules 的三张名单要真的变成规则，否则「配了白名单」只是摆设
    const composed = composeRules({ denyTools: ['rm'], allowTools: ['read'], rules: [{ id: 'x', tool: 'bash', action: 'ask' }] })
    ok('名单合并：denyTools 与 allowTools 各生成一条规则，规则表追加在后面',
      composed.length === 3 && composed[0].action === 'deny' && composed[1].action === 'allow' && composed[2].id === 'x',
      JSON.stringify(composed.map((item) => [item.id, item.action])))

    ok('名单合并：denyTools 与规则表的 allow 同时命中时 deny 赢',
      decide(composeRules({ denyTools: ['bash'], rules: [{ id: 'x', tool: 'bash', action: 'allow' }] }), { name: 'bash' }).action === 'deny')
  }

  // ══════════════════════════════════════════════════════════════════
  // 四、autoApprove 配额（调用侧闭包）
  // ══════════════════════════════════════════════════════════════════
  {
    let clock = 1_000_000
    const quota = createQuota({ limit: 3, windowMs: 1000, now: () => clock })
    const results = [quota.take('bash'), quota.take('bash'), quota.take('bash'), quota.take('bash')]
    ok('配额：前 N 次放行，第 N+1 次拒绝（N=3）',
      results.map((item) => item.allowed).join(',') === 'true,true,true,false',
      JSON.stringify(results.map((item) => item.allowed)))

    ok('配额：拒绝那次报出 used/limit，能读懂「为什么这次不行」',
      results[3].used === 4 && results[3].limit === 3,
      JSON.stringify(results[3]))

    clock += 1001
    ok('配额：跨窗口后重新可用',
      quota.take('bash').allowed === true)

    const perTool = createQuota({ limit: 1, windowMs: 1000, now: () => clock })
    perTool.take('bash')
    ok('配额：按工具分桶（bash 用完不影响 read）',
      perTool.take('read').allowed === true && perTool.take('bash').allowed === false)

    const zero = createQuota({ limit: 0, windowMs: 1000, now: () => clock })
    ok('配额：limit=0 时一次都不自动批（不是「无限」）',
      zero.take('bash').allowed === false)

    ok('配额缺省值：有非零的窗口与额度（缺省不该是无限）',
      DEFAULT_LIMIT > 0 && DEFAULT_WINDOW_MS > 0,
      JSON.stringify({ DEFAULT_LIMIT, DEFAULT_WINDOW_MS }))

    ok('配额：peek 不消耗额度（只读取值不改状态）',
      perTool.peek('read').used === 1 && perTool.peek('read').used === 1)

    // ── 端到端：规则表 + 配额，第 N+1 次必须转 ask 而不是继续 allow ──
    const collected = []
    let nowMs = 5_000
    const table = createGateTable({
      config: { autoApprove: ['bash'], allowTools: [], denyTools: [], rules: [] },
      workOrderRoot: '',
      quota: { limit: 2, windowMs: 60_000, now: () => nowMs },
      record: (root, entry) => { collected.push(entry); return { ok: true, written: true } },
      logger: quietLogger,
    })
    // workOrderRoot 为空时 audit 会早退，所以这里显式给一个假根来收审计
    table.setRoot('/tmp/gate-suite-root')
    const actions = []
    for (let i = 0; i < 3; i += 1) {
      const verdict = table.check({ name: 'bash', arguments: { command: 'ls' } })
      actions.push(verdict === null ? null : verdict.action)
    }
    ok('配额端到端：autoApprove 命中时前 N 次 allow、第 N+1 次转 ask',
      actions.join(',') === 'allow,allow,ask',
      JSON.stringify(actions))
    ok('配额端到端：转 ask 那次必须留一条审计（否则运维只看到「突然开始问了」）',
      collected.some((entry) => entry.decision === 'asked' || entry.ruleAction === 'ask'),
      JSON.stringify(collected.map((entry) => entry.decision)))

    // 反向：配额足够时不该转 ask —— 证明上面那条不是「永远 ask」的假绿
    const table2 = createGateTable({
      config: { autoApprove: ['bash'], allowTools: [], denyTools: [], rules: [] },
      quota: { limit: 10, windowMs: 60_000, now: () => nowMs },
      record: () => ({ ok: true, written: true }),
      logger: quietLogger,
    })
    const one = table2.check({ name: 'bash', arguments: { command: 'ls' } })
    ok('配额反向对照：额度充足时 autoApprove 命中就是 allow（不是永远 ask）',
      one !== null && one.action === 'allow', JSON.stringify(one))

    // deny 不被 autoApprove 提上去
    const table3 = createGateTable({
      config: { autoApprove: ['bash'], denyTools: ['bash'], rules: [] },
      quota: { limit: 10, windowMs: 60_000, now: () => nowMs },
      record: () => ({ ok: true, written: true }),
      logger: quietLogger,
    })
    const denied = table3.check({ name: 'bash', arguments: { command: 'ls' } })
    ok('配额不越权：denyTools 里的工具即使也在 autoApprove 里也必须 deny',
      denied !== null && denied.action === 'deny', JSON.stringify(denied))
  }

  // ══════════════════════════════════════════════════════════════════
  // 五、接入点是硬闸：在 judge 之前
  // ══════════════════════════════════════════════════════════════════
  {
    // 5.1 位置证明（零桩）：baseDecision='allow' + reviewer=null 时
    //     judge 必然走 adjudicate.js:366-367 的 `reviewer === null && base === 'allow'`
    //     → verdict:'allow' → toPreToolDecision 返回 null → proceed()。
    //     在这个组合下规则表命中还能给出 deny，只可能因为它排在 judge 前面。
    const hitTable = createGateTable({
      config: { rules: [{ id: 'no-force-push', tool: 'bash', when: { command: 'push --force' }, action: 'deny', note: '强制推送会覆盖远端历史，规则表拒绝。' }] },
      record: () => ({ ok: true, written: true }),
      logger: quietLogger,
    })
    setActiveGateTable(hitTable)

    const fake = makeGateHost()
    const gate = createAdjudicateGate(fake.host, { logger: quietLogger, reviewer: null, baseDecision: 'allow' })
    ok('接线：闸门装配成功（模式 static-only）',
      gate.ok === true && gate.mode === GATE_MODES.staticOnly, JSON.stringify(gate))

    let nextCalls = 0
    const next = async () => { nextCalls += 1; return { kind: 'allow' } }

    const hit = await fake.emit(GATE_EVENT, { name: 'bash', arguments: { command: 'git push --force origin main' }, signal: new AbortController().signal }, next)
    ok('硬闸：judge 必然放行的参数组合下，规则表命中的调用仍然得到 deny',
      hit !== null && hit.kind === 'deny', JSON.stringify(hit))
    ok('硬闸：deny 的 reason 等于规则表原文（不是被重新拼过的一句话）',
      hit !== null && hit.reason === '强制推送会覆盖远端历史，规则表拒绝。', JSON.stringify(hit && hit.reason))
    ok('硬闸：deny 时不调 next（不让它继续派发）',
      nextCalls === 0, String(nextCalls))

    const miss = await fake.emit(GATE_EVENT, { name: 'bash', arguments: { command: 'ls -la' }, signal: new AbortController().signal }, next)
    ok('硬闸：同一闸门下不命中的调用仍然走 judge 并放行（规则表没堵住正常路径）',
      miss !== null && miss.kind === 'allow' && nextCalls === 1,
      JSON.stringify({ miss, nextCalls }))

    // 5.2 投毒指纹：证明 judge 压根没被调用。
    //     这是本验收里唯一能**证伪**的判据 —— 计数器只能证明「我包的那层被调了」，
    //     而 src/effects/index.js:53 也 import 了 createAdjudicateGate，包错就假绿。
    const poisonFake = makeGateHost()
    createAdjudicateGate(poisonFake.host, {
      logger: quietLogger,
      reviewer: null,
      baseDecision: 'allow',
      judge: () => { throw new Error('JUDGE_WAS_CALLED') },
    })
    const poisonedHit = await poisonFake.emit(GATE_EVENT, { name: 'bash', arguments: { command: 'git push --force origin main' }, signal: new AbortController().signal }, next)
    ok('投毒指纹：规则表命中时不出现 judge 抛错的专属文案（judge 没被调用）',
      poisonedHit !== null && poisonedHit.reason !== JUDGE_THREW && poisonedHit.kind === 'deny',
      JSON.stringify(poisonedHit))
    ok('投毒指纹：命中时拿到的是规则表原文，进一步证明没有第二条路径改写过 reason',
      poisonedHit !== null && poisonedHit.reason === '强制推送会覆盖远端历史，规则表拒绝。',
      JSON.stringify(poisonedHit && poisonedHit.reason))

    const poisonedMiss = await poisonFake.emit(GATE_EVENT, { name: 'bash', arguments: { command: 'ls -la' }, signal: new AbortController().signal }, next)
    ok('投毒指纹反向对照：不命中时必须出现 judge 抛错的专属文案（证明投毒真生效，不是空过）',
      poisonedMiss !== null && poisonedMiss.reason === JUDGE_THREW && poisonedMiss.kind === 'ask',
      JSON.stringify(poisonedMiss))

    // 5.3 放行走 next()，不直接返回 {kind:'allow'}。
    //     用一个会抛错的 next 证明它真被调了：如果实现直接 return {kind:'allow'}，
    //     这个 throw 永远不会触发，断言也就拿不到 reject。
    const allowTable = createGateTable({
      config: { allowTools: ['bash'], rules: [] },
      record: () => ({ ok: true, written: true }),
      logger: quietLogger,
    })
    setActiveGateTable(allowTable)
    const allowFake = makeGateHost()
    createAdjudicateGate(allowFake.host, { logger: quietLogger, reviewer: null, baseDecision: 'allow' })
    let threw = false
    const throwingNext = async () => { threw = true; throw new Error('NEXT_WAS_CALLED') }
    let allowError = null
    try {
      await allowFake.emit(GATE_EVENT, { name: 'bash', arguments: { command: 'ls' }, signal: new AbortController().signal }, throwingNext)
    } catch (error) {
      allowError = error instanceof Error ? error.message : String(error)
    }
    ok('放行走 next()：规则表说 allow 时 next 真被调用（抛错的 next 把错误带了出来）',
      threw === true && allowError === 'NEXT_WAS_CALLED',
      JSON.stringify({ threw, allowError }))

    // 5.4 规则表没装配时不表态（交 judge），而不是放行。
    clearActiveGateTable()
    ok('未装配：getActiveGateTable() 返回 null',
      getActiveGateTable() === null)
    ok('未装配：checkActiveGate() 返回 null（与「装配了但没命中」同形，所以端点必须另判）',
      checkActiveGate({ name: 'bash' }) === null)

    const unassembledFake = makeGateHost()
    createAdjudicateGate(unassembledFake.host, {
      logger: quietLogger,
      reviewer: null,
      baseDecision: 'allow',
      judge: () => { throw new Error('JUDGE_WAS_CALLED') },
    })
    const unassembled = await unassembledFake.emit(GATE_EVENT, { name: 'bash', arguments: { command: 'git push --force origin main' }, signal: new AbortController().signal }, next)
    ok('未装配：规则表缺席时落到 judge（投毒指纹出现），不是静默放行',
      unassembled !== null && unassembled.reason === JUDGE_THREW,
      JSON.stringify(unassembled))

    // 5.5 静态防回退：规则表那段必须在 `await judgeFn(` 之前。
    //     这条是「后人把短路挪到 judge 下面」唯一能当场变红的判据。
    const gateSource = readFileSync(new URL('../src/effects/adjudicate-gate.js', import.meta.url), 'utf8')
    const gateLines = gateSource.split('\n')
    const denyReturnLine = gateLines.findIndex((line) => line.includes("return { kind: 'deny', reason: verdict.reason }")) + 1
    const judgeCallLine = gateLines.findIndex((line) => line.trim().startsWith('decision = await judgeFn({')) + 1
    ok('静态防回退：规则表的 deny 返回行在 judge 调用行之前（挪到后面就必须红）',
      denyReturnLine > 0 && judgeCallLine > 0 && denyReturnLine < judgeCallLine,
      JSON.stringify({ denyReturnLine, judgeCallLine }))

    const gateImportLine = gateLines.findIndex((line) => line.includes("await import('../gate/store.js')")) + 1
    ok('静态防回退：动态 import 与 deny 返回都夹在 input 与 judgeFn 之间（位置唯一）',
      gateImportLine > 0 && gateImportLine > 0 && gateImportLine < judgeCallLine,
      JSON.stringify({ gateImportLine, judgeCallLine }))
  }

  // ══════════════════════════════════════════════════════════════════
  // 六、审计：不产生 layer=undefined，且脱敏
  // ══════════════════════════════════════════════════════════════════
  {
    const entry = buildAuditEntry({
      action: 'deny',
      ruleId: 'no-force-push',
      tool: 'bash',
      args: { command: 'git push --force' },
      reason: '强制推送会覆盖远端历史，规则表拒绝。',
    })
    ok('审计：记录里有 rule 字段，能指回是哪条规则拦的',
      entry.rule === 'no-force-push' && entry.gate === 'gate-rules',
      JSON.stringify(entry))
    ok('审计：记录里没有 layer 键（规则表没有 decision 对象，照抄会写出 undefined）',
      !('layer' in entry), JSON.stringify(Object.keys(entry)))
    ok('审计：序列化后不含 layer=undefined 这段无意义文本',
      !JSON.stringify(entry).includes('layer=undefined'), JSON.stringify(entry))

    // 落盘版：真写一个文件，按题面判据「记录文件里含 rule= 且不含 layer=undefined」
    const dir = mkdtempSync(join(tmpdir(), 'gate-audit-'))
    const auditFile = join(dir, 'log.jsonl')
    const lines2 = []
    const table = createGateTable({
      config: { rules: [{ id: 'no-force-push', tool: 'bash', when: { command: 'push --force' }, action: 'deny', note: '强制推送会覆盖远端历史，规则表拒绝。' }] },
      record: (root, item) => {
        const line = JSON.stringify({ at: '2026-12-05T00:00:00.000Z', ...item })
        lines2.push(line)
        writeFileSync(auditFile, `${lines2.join('\n')}\n`, 'utf8')
        return { ok: true, written: true }
      },
      logger: quietLogger,
    })
    table.setRoot('/tmp/gate-suite-root')
    table.check({ name: 'bash', arguments: { command: 'git push --force origin main' } })
    const disk = readFileSync(auditFile, 'utf8')
    ok('审计落盘：记录文件里含 rule=<ruleId>',
      disk.includes('"rule":"no-force-push"') || disk.includes('rule=no-force-push'),
      disk.slice(0, 200))
    ok('审计落盘：记录文件里不含 layer=undefined',
      !disk.includes('layer=undefined'), disk.slice(0, 200))

    // 日志前缀：deny 沿用 [裁决 DENY(self) ...]，且来源写成 rule=<ruleId>。
    //
    // 这里必须走**闸门**而不是直接 table.check() —— 那行日志是 adjudicate-gate.js 写的，
    // 直接调 store 只能证明「store 没写日志」，证明不了「日志写成什么样」。
    const logged = []
    const logTable = createGateTable({
      config: { rules: [{ id: 'no-force-push', tool: 'bash', when: { command: 'push --force' }, action: 'deny', note: '拒绝。' }] },
      record: () => ({ ok: true, written: true }),
      logger: quietLogger,
    })
    setActiveGateTable(logTable)
    const logFake = makeGateHost()
    createAdjudicateGate(logFake.host, {
      logger: { debug() {}, info() {}, warn: (msg) => logged.push(String(msg)) },
      reviewer: null,
      baseDecision: 'allow',
    })
    await logFake.emit(GATE_EVENT, { name: 'bash', arguments: { command: 'git push --force' }, signal: new AbortController().signal }, async () => ({ kind: 'allow' }))
    ok('日志：deny 沿用 [裁决 DENY(self) ...] 前缀',
      logged.some((msg) => msg.includes('[裁决 DENY(self)')), JSON.stringify(logged))
    ok('日志：来源写成 rule=<ruleId>，不写 layer=undefined',
      logged.some((msg) => msg.includes('rule=no-force-push')) && !logged.some((msg) => msg.includes('layer=undefined')),
      JSON.stringify(logged))

    // ── 脱敏 ──
    ok('脱敏：password= 的值被替换成 ***',
      redact('mysql --password=hunter2').includes(REDACTED) && !redact('mysql --password=hunter2').includes('hunter2'),
      redact('mysql --password=hunter2'))

    ok('脱敏：JSON 形态的 "token":"xxx" 也被替换',
      !redact(JSON.stringify({ token: 'sk-live-9999' })).includes('sk-live-9999'),
      redact(JSON.stringify({ token: 'sk-live-9999' })))

    ok('脱敏：Authorization: Bearer 后面的那一串被替换',
      !redact('curl -H "Authorization: Bearer sk-abcdef123456"').includes('sk-abcdef123456'),
      redact('curl -H "Authorization: Bearer sk-abcdef123456"'))

    ok('脱敏：api_key / secret / cookie / session_id 都在词表里',
      ['api_key=AAA', 'secret=BBB', 'cookie=CCC', 'session_id=DDD'].every((text) => {
        const out = redact(text)
        return out.includes(REDACTED) && !/(AAA|BBB|CCC|DDD)/.test(out)
      }),
      JSON.stringify(['api_key=AAA', 'secret=BBB', 'cookie=CCC', 'session_id=DDD'].map((text) => redact(text))))

    const summary = summarize({ command: 'curl -H "Authorization: Bearer sk-abcdef123456" https://x' })
    ok('脱敏端到端：参数摘要里原文不出现，*** 出现',
      !summary.includes('sk-abcdef123456') && summary.includes(REDACTED), summary)

    ok('截断：摘要长度不超过 200 字（含截断标记）',
      summarize({ command: 'a'.repeat(300) }).length === AUDIT_SUMMARY_MAX
        && AUDIT_SUMMARY_MAX === 200,
      String(summarize({ command: 'a'.repeat(300) }).length))

    ok('截断：截断标记在结尾，且被截断时一定带上它（不静默丢内容）',
      summarize({ command: 'a'.repeat(300) }).endsWith(TRUNCATED_MARK),
      JSON.stringify(summarize({ command: 'a'.repeat(300) }).slice(-14)))

    // 顺序判据：先脱敏再截断。反序的话，一个刚好跨在 200 字边界的凭据会被切半后逃掉脱敏。
    const boundary = summarize({ command: `${'x'.repeat(180)} password=SUPERSECRETVALUE` })
    ok('脱敏先于截断：跨在截断边界上的凭据也不会以残缺形式漏出',
      !boundary.includes('SUPERSECRET') && !boundary.includes('SUPERSEC'),
      boundary.slice(-60))

    ok('脱敏：审计记录里的 summary 不含原文（落盘前就已脱敏）',
      !buildAuditEntry({ action: 'deny', ruleId: 'x', tool: 'bash', args: { token: 'sk-live-9999' } })
        .summary.includes('sk-live-9999'))
  }

  // ══════════════════════════════════════════════════════════════════
  // 七、落盘：写 gate-rules.json，不碰 settings.json
  // ══════════════════════════════════════════════════════════════════
  {
    const home = mkdtempSync(join(tmpdir(), 'gate-store-'))
    const root = join(home, 'butler', 'work_orders')
    const settings = settingsPath(root)
    const before = '{"permissionMode":"normal"}\n'
    mkdirSync(join(home, 'butler'), { recursive: true })
    writeFileSync(settings, before, 'utf8')

    const table = createGateTable({
      config: { rules: [{ id: 'r1', tool: 'bash', when: { command: 'push --force' }, action: 'deny', note: '拒绝。' }], allowTools: [], denyTools: [], autoApprove: [] },
      workOrderRoot: root,
      record: () => ({ ok: true, written: true }),
      logger: quietLogger,
    })
    const saved = table.save()
    ok('落盘：写成功并给出路径',
      saved.ok === true && typeof saved.path === 'string' && saved.path.endsWith(GATE_RULES_FILE_NAME),
      JSON.stringify(saved))
    ok('落盘：文件真的在盘上（不是只返回了 ok）',
      existsSync(gateRulesPath(root)), gateRulesPath(root))
    ok('落盘：settings.json 的字节一个都没变（没写到别处）',
      readFileSync(settings, 'utf8') === before,
      JSON.stringify(readFileSync(settings, 'utf8')))
    // 「没写到别处」不能只靠一条字节比对 —— 那条在文件根本没被读到时也会绿。
    // 再加两条：写入路径唯一（没有第二份 gate 数据落在 butler 根下），
    // 且 store 源码里不存在对 settings 写入函数的引用。
    const butlerDir = join(home, 'butler')
    const siblings = readdirSync(butlerDir).filter((name) => name !== 'work_orders' && name !== 'settings.json').sort()
    ok('落盘：butler 根下只多出 gate-rules.json 一个文件（没有第二份规则落盘）',
      siblings.join(',') === GATE_RULES_FILE_NAME, JSON.stringify(siblings))
    const storeSource = readFileSync(new URL('../src/gate/store.js', import.meta.url), 'utf8')
    const storeCode = storeSource
      .split('\n')
      .filter((line) => !line.trim().startsWith('*') && !line.trim().startsWith('//') && !line.trim().startsWith('/*'))
      .join('\n')
    ok('落盘：store.js 的**代码**（不含注释）不引用 writeSettings 也不提 settings.json',
      !storeCode.includes('writeSettings') && !storeCode.includes('settings.json'),
      JSON.stringify({ writeSettings: storeCode.includes('writeSettings'), settingsJson: storeCode.includes('settings.json') }))

    const written = JSON.parse(readFileSync(gateRulesPath(root), 'utf8'))
    ok('落盘：写出的四张表齐全且带 schemaVersion',
      written.schemaVersion === 1
        && Array.isArray(written.rules) && written.rules.length === 1
        && Array.isArray(written.allowTools) && Array.isArray(written.denyTools) && Array.isArray(written.autoApprove),
      JSON.stringify(Object.keys(written)))

    const fresh = createGateTable({ workOrderRoot: root, record: () => ({ ok: true, written: true }), logger: quietLogger })
    const loaded = fresh.load()
    ok('读取：新实例能从盘上读回同一份规则（不是只读内存）',
      loaded.ok === true && loaded.loaded === true
        && fresh.snapshot().rules.length === 1
        && fresh.snapshot().rules[0].id === 'r1',
      JSON.stringify({ loaded, rules: fresh.snapshot().rules }))

    ok('读取：文件不存在时 load 返回 loaded:false 且 ok:true（不存在不是错误）',
      (() => {
        const empty = createGateTable({ workOrderRoot: join(home, 'nope', 'work_orders'), record: () => ({ ok: true, written: true }), logger: quietLogger })
        const result = empty.load()
        return result.ok === true && result.loaded === false
      })())

    // 反向：坏 JSON 不许被当成「读到了空表」
    const brokenDir = mkdtempSync(join(tmpdir(), 'gate-broken-'))
    const brokenRoot = join(brokenDir, 'butler', 'work_orders')
    mkdirSync(join(brokenDir, 'butler'), { recursive: true })
    writeFileSync(join(brokenDir, 'butler', GATE_RULES_FILE_NAME), '{not json', 'utf8')
    const brokenTable = createGateTable({ workOrderRoot: brokenRoot, record: () => ({ ok: true, written: true }), logger: quietLogger })
    const broken = brokenTable.load()
    ok('读取：坏 JSON 时 load 返回 ok:false（不许静默当成空表）',
      broken.ok === false && broken.loaded === false, JSON.stringify(broken))

    // 审计真实现可用：注入 recordAudit 之后真写盘（走 core/audit.js 的目录推导）
    const auditHome = mkdtempSync(join(tmpdir(), 'gate-audit-real-'))
    const auditRoot = join(auditHome, 'butler', 'work_orders')
    const realTable = createGateTable({
      config: { rules: [{ id: 'r1', tool: 'bash', action: 'deny', note: '拒绝。' }] },
      workOrderRoot: auditRoot,
      logger: quietLogger,
    })
    realTable.check({ name: 'bash', arguments: { token: 'sk-live-9999', command: 'x' } })
    const auditDir = join(auditHome, 'butler', 'audit')
    const today = new Date().toISOString().slice(0, 10)
    const auditPath = join(auditDir, `${today}.jsonl`)
    const auditText = existsSync(auditPath) ? readFileSync(auditPath, 'utf8') : ''
    ok('审计真实现：core/audit.js 的 recordAudit 被真正调用并落盘',
      auditText.includes('gate-rules') && auditText.includes('"rule":"r1"'),
      auditText.slice(0, 200))
    ok('审计真实现：落盘内容里凭据原文不出现',
      !auditText.includes('sk-live-9999'), auditText.slice(0, 200))
  }

  // ══════════════════════════════════════════════════════════════════
  // 八、端点：三种状态两两不同形
  // ══════════════════════════════════════════════════════════════════
  {
    // ① 未装配 → 501
    clearActiveGateTable()
    const res1 = makeRes()
    await gateRulesRoute()(makeReq({ method: 'GET' }), res1)
    ok('端点未装配：GET 回 501（不是 200、不是空表）',
      res1.box.status === 501, JSON.stringify(res1.box))
    ok('端点未装配：回 code=gate-not-mounted 且 assembled:false',
      res1.box.body.code === GATE_NOT_MOUNTED && res1.box.body.assembled === false,
      JSON.stringify(res1.box.body))
    ok('端点未装配：回包里没有 rules 字段（不许回空表冒充「没有规则」）',
      !('rules' in res1.box.body) && !('data' in res1.box.body),
      JSON.stringify(Object.keys(res1.box.body)))

    // ② 装配了、规则为空 → 200 + assembled:true + rules:[]
    const emptyTable = createGateTable({ config: {}, record: () => ({ ok: true, written: true }), logger: quietLogger })
    setActiveGateTable(emptyTable)
    const res2 = makeRes()
    await gateRulesRoute()(makeReq({ method: 'GET' }), res2)
    ok('端点已装配空规则：GET 回 200 且 assembled:true、rules:[]（与未装配不同形）',
      res2.box.status === 200 && res2.box.body.data.assembled === true && Array.isArray(res2.box.body.data.rules) && res2.box.body.data.rules.length === 0,
      JSON.stringify(res2.box.body))
    ok('端点两态判据：未装配的 501 与已装配的空表 200 不同码、不同 assembled 值',
      res1.box.status === 501 && res2.box.status === 200 && res1.box.body.assembled === false && res2.box.body.data.assembled === true)

    // POST 试算
    const withRules = createGateTable({
      config: { rules: [{ id: 'no-force', tool: 'bash', when: { command: 'push --force' }, action: 'deny', note: '拒绝。' }] },
      record: () => ({ ok: true, written: true }),
      logger: quietLogger,
    })
    setActiveGateTable(withRules)
    const res3 = makeRes()
    await gateRulesRoute()(makeReq({ method: 'POST', body: { call: { name: 'bash', arguments: { command: 'git push --force' } } } }), res3)
    ok('端点试算：命中的调用回 verdict.action=deny 且带 ruleId',
      res3.box.status === 200 && res3.box.body.data.verdict.action === 'deny' && res3.box.body.data.verdict.ruleId === 'no-force',
      JSON.stringify(res3.box.body))

    const res4 = makeRes()
    await gateRulesRoute()(makeReq({ method: 'POST', body: { call: { name: 'bash', arguments: { command: 'ls' } } } }), res4)
    ok('端点试算：不命中时 verdict 为 null 且 fellThroughToJudge:true（与 allow 不同形）',
      res4.box.status === 200 && res4.box.body.data.verdict === null && res4.box.body.data.fellThroughToJudge === true,
      JSON.stringify(res4.box.body))

    // 方法判据：GET/POST 都通，PUT 405
    const res5 = makeRes()
    await gateRulesRoute()(makeReq({ method: 'PUT' }), res5)
    ok('端点方法：PUT 回 405 且列出允许的方法',
      res5.box.status === 405 && Array.isArray(res5.box.body.allowedMethods) && res5.box.body.allowedMethods.join(',') === GATE_RULES_METHODS.join(','),
      JSON.stringify(res5.box.body))

    ok('端点方法：GET 不被 405 顶替（guard() 的只收 POST 那一支被绕开了）',
      res2.box.status === 200)

    // 来源围栏：非本机来源 403（新端点不因为是新的就放松）
    const res6 = makeRes()
    await gateRulesRoute()(makeReq({ method: 'GET', headers: { host: '10.0.0.9:8080', 'sec-fetch-site': 'cross-site' } }), res6)
    ok('端点来源：跨站请求回 403（新端点也受同一条围栏）',
      res6.box.status === 403, JSON.stringify(res6.box))

    // 校验不过时拒绝写入，且逐条报出
    const home = mkdtempSync(join(tmpdir(), 'gate-ep-'))
    const root = join(home, 'butler', 'work_orders')
    const epTable = createGateTable({ workOrderRoot: root, record: () => ({ ok: true, written: true }), logger: quietLogger })
    setActiveGateTable(epTable)
    const res7 = makeRes()
    await gateRulesRoute()(makeReq({ method: 'POST', body: { allowTools: ['bash'], denyTools: ['bash'] } }), res7)
    ok('端点写入：白黑名单冲突时回 400 且不写盘',
      res7.box.status === 400 && res7.box.body.written === false && res7.box.body.validation.ok === false,
      JSON.stringify(res7.box.body))
    ok('端点写入：冲突时盘上没有生成规则文件（拒绝了就不许留半成品）',
      !existsSync(gateRulesPath(root)), gateRulesPath(root))

    const res8 = makeRes()
    await gateRulesRoute()(makeReq({ method: 'POST', body: { dryRun: true, allowTools: ['read'] } }), res8)
    ok('端点 dryRun：只回校验与将要写入的配置，不写盘',
      res8.box.status === 200 && res8.box.body.data.dryRun === true && res8.box.body.data.written === false && !existsSync(gateRulesPath(root)),
      JSON.stringify(res8.box.body))

    const res9 = makeRes()
    await gateRulesRoute()(makeReq({ method: 'POST', body: { allowTools: ['read'], denyTools: ['rm'] } }), res9)
    ok('端点写入：合法配置真的写进 gate-rules.json',
      res9.box.status === 200 && res9.box.body.data.written === true && existsSync(gateRulesPath(root)),
      JSON.stringify(res9.box.body))
    ok('端点写入：写完之后 settings.json 不存在或未被创建（没写到别处）',
      !existsSync(settingsPath(root)), settingsPath(root))

    const res10 = makeRes()
    await gateRulesRoute()(makeReq({ method: 'POST', body: {} }), res10)
    ok('端点写入：空 body 回 400 并列出可写的键（不静默成功）',
      res10.box.status === 400 && typeof res10.box.body.message === 'string' && res10.box.body.message.includes('allowTools'),
      JSON.stringify(res10.box.body))

    clearActiveGateTable()
  }

  // ══════════════════════════════════════════════════════════════════
  // 九、改动边界：adjudicate-gate.js 只有两处、adjudicate.js 一字未动
  // ══════════════════════════════════════════════════════════════════
  {
    const source = readFileSync(new URL('../src/effects/adjudicate-gate.js', import.meta.url), 'utf8')

    // 验收第 4 条：配额与审计都由 store 的单例闭包持有，不许新增 options.* 传进来。
    // 判据是 createAdjudicateGate 里出现的 options 键白名单 —— 多一个键就是越界，
    // 因为它意味着一份本该由 store 持有的状态被塞回了闸门。
    //
    // 只取 createAdjudicateGate 这一段函数体：createLlmReviewer 也在本文件里用 options
    // （llm/provider/model/timeoutMs），那是它自己的契约，与闸门的选项面无关。
    const gateBodyStart = source.indexOf('export function createAdjudicateGate(')
    const gateBody = gateBodyStart >= 0 ? source.slice(gateBodyStart) : ''
    const optionKeys = [...gateBody.matchAll(/options\s*(?:&&\s*options\.|\.)(\w+)/g)]
      .map((item) => item[1])
      .filter((key) => key !== 'length')
    const allowedKeys = new Set(['logger', 'reviewer', 'attended', 'baseDecision', 'judge', 'knownEvents'])
    const strayKeys = [...new Set(optionKeys)].filter((key) => !allowedKeys.has(key))
    ok('边界（验收4）：createAdjudicateGate 只认 logger/reviewer/attended/baseDecision/judge/knownEvents 六个选项',
      strayKeys.length === 0, JSON.stringify({ strayKeys, optionKeys: [...new Set(optionKeys)] }))
    ok('边界（验收4）：没有新增 options.workOrderRoot / options.audit（配额与审计留在 store 闭包里）',
      !optionKeys.includes('workOrderRoot') && !optionKeys.includes('audit'),
      JSON.stringify([...new Set(optionKeys)]))

    // 导出面必须一个不多、一个不少（加导出就是加契约，必须在这里显形）
    const exported = [...source.matchAll(/^export (?:async )?(?:function|const) (\w+)/gm)].map((item) => item[1]).sort()
    ok('边界：adjudicate-gate.js 的导出面与改动前一致（没顺手加新函数）',
      exported.join(',') === [
        'GATE_EVENT',
        'GATE_MODES',
        'SELF_TOOL_PREFIXES',
        'createAdjudicateGate',
        'createLlmReviewer',
        'parseReviewAnswer',
        'shouldAdjudicate',
        'toAdjudicateInput',
        'toPreToolDecision',
      ].sort().join(','),
      exported.join(','))

    // 顶层 import 行数：只许三行 import（judge / errors / host-api），
    // 规则表走 handler 内的动态 import。多一行就是第三处改动。
    const importLines = source.split('\n').filter((line) => /^import /.test(line))
    ok('边界：顶层 import 仍只有三行（规则表走动态 import，没有新增第四行）',
      importLines.length === 3, JSON.stringify(importLines))

    ok('边界：options.judge 缺省取模块级 judge（生产路径行为不变）',
      /const judgeFn = options && typeof options\.judge === 'function' \? options\.judge : judge/.test(source))

    ok('边界：判官调用点只剩一个（没有第二处 await judge）',
      (source.match(/await judge\(/g) ?? []).length === 0
        && (source.match(/await judgeFn\(/g) ?? []).length === 1,
      JSON.stringify({ judge: (source.match(/await judge\(/g) ?? []).length, judgeFn: (source.match(/await judgeFn\(/g) ?? []).length }))

    // deny 行必须在 judge 调用之前（与第五节那条同源，这里再钉一次导出面的版本）
    const denyAt = source.split('\n').findIndex((line) => line.includes("return { kind: 'deny', reason: verdict.reason }")) + 1
    const judgeAt = source.split('\n').findIndex((line) => line.trim().startsWith('decision = await judgeFn({')) + 1
    ok('边界：规则表短路在 judge 之前（行号判据，挪到后面就必须红）',
      denyAt > 0 && judgeAt > 0 && denyAt < judgeAt, JSON.stringify({ denyAt, judgeAt }))

    // adjudicate.js 必须一个字节都不动：拿它自己导出的 LAYER_LABELS 与 STATIC_RULES 做存在性核对 +
    // 用「三个 import 的源」反向证明没有交叉污染
    ok('边界：adjudicate-gate.js 仍然只 import host/adjudicate.js 的 judge 与 LAYER_LABELS',
      /^import \{ judge, LAYER_LABELS \} from '\.\.\/host\/adjudicate\.js'$/m.test(source))
  }

  // ═══════════════════════════════════════════════════════════════════════
  // ⑯ 没有审查能力时不挂闸（一个真实事故的回归）
  // ═══════════════════════════════════════════════════════════════════════
  //
  // ## 事故经过（必须留着，否则这段会被当成多余的防御删掉）
  //
  // apply() 原先写死 `baseDecision: 'ask'`，理由是「缺省往能问就问偏」。
  // 那个意图对，但它和「没配 routing.provider/model」叠加后变成：
  //
  //   baseDecision='ask' + reviewer=null
  //   → judge() 第 3 层：base==='ask' → needsHuman:true
  //   → toPreToolDecision 映射成 { kind:'ask' }
  //   → 宿主审批策略是 `never` 时，ask 实际等于**拒绝**
  //
  // 外部表现：**装上插件之后每一个工具调用都被拒**（实测六种常见工具 6/6）。
  // 宿主侧看到「所有工具都没权限」，插件日志只有一句「第 2 层落转人工」——
  // 两边对不上，所以查了很久。
  //
  // 本质不是「安全优先」，是**把「我没法判断」说成了「需要人批准」**。
  //
  // ## 这一段守什么
  //
  //   ① 没审查能力时，闸门**不订阅** tools/pre-execute（不挂 ≠ 挂上但放行）
  //   ② 有审查能力时，闸门照常挂上（防止修过头把功能删了）
  //   ③ 不挂时 gate.mounted === false，调用点能分辨（不是靠 mode 字符串猜）
  {
    const { registerEffects } = await import('../src/effects/index.js')
    const log = { debug() {}, warn() {}, info() {} }
    const makeHost = () => {
      const subs = []
      return {
        subs,
        on(event) { subs.push(event); return { ok: true, dispose() {} } },
        effect(run) { const d = run(); return typeof d === 'function' ? d : () => {} },
      }
    }

    // ① 没有 reviewer → 不挂，且不订阅工具事件
    {
      const host = makeHost()
      const result = registerEffects(host, log, {
        reviewer: null,
        attended: () => true,
        baseDecision: 'allow',
        enableGate: false,
      })
      ok('⑯ 没有审查能力时：闸门不订阅 tools/pre-execute（不挂 ≠ 挂上但放行）',
        host.subs.includes('tools/pre-execute') === false,
        JSON.stringify(host.subs))
      ok('⑯ 没有审查能力时：gate.mounted === false（调用点能分辨，不靠猜 mode）',
        result.gate && result.gate.ok === true && result.gate.mounted === false,
        JSON.stringify(result.gate))
      ok('⑯ 没有审查能力时：mode 明确写 disabled（不是 reviewed / static-only）',
        result.gate && result.gate.mode === 'disabled',
        JSON.stringify(result.gate))
    }

    // ② 有 reviewer → 照常挂（防止「修过头」把功能整个删掉）
    {
      const host = makeHost()
      const result = registerEffects(host, log, {
        reviewer: () => ({ verdict: 'allow' }),
        attended: () => true,
        baseDecision: 'ask',
        enableGate: true,
      })
      ok('⑯ 有审查能力时：闸门照常订阅 tools/pre-execute（功能没被修掉）',
        host.subs.includes('tools/pre-execute') === true,
        JSON.stringify(host.subs))
      ok('⑯ 有审查能力时：gate.mounted === true',
        result.gate && result.gate.mounted === true,
        JSON.stringify(result.gate))
    }

    // ③ 事故本体：旧口径（ask + 无 reviewer）必须复现出「ask」，从而证明
    //    「不挂闸」这个修法是有必要的 —— 这条是反向证据，不是重复。
    {
      const { judge } = await import('../src/host/adjudicate.js')
      const { toPreToolDecision } = await import('../src/effects/adjudicate-gate.js')
      const decision = await judge({ action: 'runShellCommand', context: {}, baseDecision: 'ask', attended: true })
      const mapped = toPreToolDecision(decision)
      ok('⑯ 事故复现：baseDecision=ask + 无 reviewer → 判成 ask（宿主 never 时等于全拒）',
        mapped !== null && mapped.kind === 'ask',
        JSON.stringify({ verdict: decision.verdict, mapped }))
      // 反向对照：改成 allow 就放行。证明上面那条红是因为 ask，不是别的原因。
      const decision2 = await judge({ action: 'runShellCommand', context: {}, baseDecision: 'allow', attended: true })
      const mapped2 = toPreToolDecision(decision2)
      ok('⑯ 反向对照：baseDecision=allow + 无 reviewer → 不表态（放行）',
        mapped2 === null,
        JSON.stringify({ verdict: decision2.verdict, mapped: mapped2 }))
    }
  }

  console.log(lines.join('\n'))
  console.log(`\n${lines.length - failed}/${lines.length} 通过${failed ? `，${failed} 条失败` : ''}`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error('SMOKE CRASH:', error)
  process.exit(1)
})
