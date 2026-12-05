/**
 * `GET|POST /gate/rules` —— 裁决规则表的读与写。
 *
 * 三种状态，必须两两不同形（这是本仓库反复踩的那一类缺陷）：
 *
 *   ① **闸门没装配** → 501 + `code: 'gate-not-mounted'`
 *      规则表根本不存在。这个状态绝不能回一张空表 —— 回 `{"rules":[]}` 会让运维
 *      得出「规则表是空的」这个结论，而真相是「规则表根本不存在」。
 *      两者的排查方向相反：前者去加规则，后者去查为什么没挂上。
 *      码用 501 而不是 503：501 在本仓库的既定语义就是「这条端点现在给不出真实结果」
 *      （占位端点用的也是它），而 503 会被读成「服务暂时不可用、等会儿再试」——
 *      规则表没挂上不是等一会儿就会好的东西，它要人去装配。
 *
 *   ② **装配了、规则为空** → 200 + `rules: []` + `assembled: true`
 *      这是合法状态：装配成功但没有配任何规则。
 *
 *   ③ **写进去了但校验不过** → 200 + `validation.ok === false` + 逐条 problem
 *      写成功和校验通过是两件事。合并成一个布尔的话，「配了一条永远不命中的规则」
 *      会看起来和「配好了」一样。
 *
 * 为什么是零参（拿不到 runtime / config）：
 *   `src/web/index.js:122` 就是 `gateRulesRoute()` 零参注册，而 web/index.js 与
 *   routes.js 都在本任务写面之外。所以这里只能读 `src/gate/store.js` 的模块级单例 ——
 *   **只有闸门真被挂上时才读得到东西**，这正好与状态 ① 是同一件事，不是巧合。
 *
 * 方法自己判、不走 `guard()`：`guard()` 硬编码 `req.method !== 'POST'` 才放行，
 * 用它包会先把 GET 打成 405。这里照 `routes.js:1335` 的写法：来源先判，再判方法。
 * 来源围栏照旧，不因为是新端点就放松。
 */

import { readJsonBody, isBridgeRequestAllowed, writeJson } from '../http.js'
import { getActiveGateTable } from '../../gate/store.js'
import { composeRules, decide, validateRules } from '../../gate/rules.js'

/** 允许的方法。GET 读，POST 写或试算。 */
export const GATE_RULES_METHODS = Object.freeze(['GET', 'POST'])

/** 闸门没装配时的稳定错误码。客户端按它判「这块不可用」，不按文案猜。 */
export const GATE_NOT_MOUNTED = 'gate-not-mounted'

/** 装配了但写不进去（没有落盘根）。 */
export const GATE_READONLY = 'gate-readonly'

/** 请求体里认的键。别的一律忽略 —— 客户端可能带 `_` 前缀的本地状态键。 */
const BODY_KEYS = Object.freeze(['rules', 'allowTools', 'denyTools', 'autoApprove', 'dryRun', 'call'])

/**
 * @returns {(req: object, res: object) => Promise<void>}
 */
export function gateRulesRoute() {
  return async (req, res) => {
    if (!isBridgeRequestAllowed(req)) {
      writeJson(res, 403, { error: 'requests must come from the local host or a configured trusted host' })
      return
    }
    if (!GATE_RULES_METHODS.includes(req.method)) {
      writeJson(res, 405, { error: 'method not allowed: ' + (req.method ?? ''), allowedMethods: [...GATE_RULES_METHODS] })
      return
    }

    const table = getActiveGateTable()
    if (table === null) {
      // 状态 ①。501 而不是 200/503：200 会让「没接上」与「接上了」同形；
      // 503 的意思是「暂时不可用、待会儿再试」，而闸门没挂上要人去装配。
      writeJson(res, 501, {
        ok: false,
        code: GATE_NOT_MOUNTED,
        assembled: false,
        message: '门禁规则表没装配：无人值守裁决闸门没有挂上，规则表没有持有者。先去查闸门为什么没挂（装配日志里有「裁决闸门未挂上」那一行），不是来这里加规则。',
      })
      return
    }

    if (req.method === 'GET') {
      writeJson(res, 200, { ok: true, data: table.snapshot() })
      return
    }

    // ── POST ────────────────────────────────────────────────────────────
    const read = await readJsonBody(req)
    if (!read.ok) {
      writeJson(res, 400, { ok: false, code: read.code ?? 'bridge-bad-request', message: read.message ?? '请求体不是合法 JSON' })
      return
    }
    const body = read.value !== null && typeof read.value === 'object' && !Array.isArray(read.value) ? read.value : {}

    // 试算：给一个动作名（与可选参数），回它的裁决结论。不落盘。
    //
    // 为什么试算也算 POST：它带 body、它不幂等（同一份规则表下，带 autoApprove 时
    // 每次试算都会消耗配额），所以它不能是 GET。
    if (body.call !== undefined) {
      const call = normalizeCall(body.call)
      if (call === null) {
        writeJson(res, 400, { ok: false, code: 'bridge-bad-request', message: 'call 必须是 {name, arguments?} 形状，name 不能为空。' })
        return
      }
      const verdict = table.check(call)
      writeJson(res, 200, {
        ok: true,
        data: {
          // null 表示「本层不表态」，调用方要落到三层裁决。它与 allow 不是同一件事。
          verdict: verdict === null ? null : { action: verdict.action, ruleId: verdict.ruleId, reason: verdict.reason },
          fellThroughToJudge: verdict === null,
          rules: table.snapshot().rules,
        },
      })
      return
    }

    const patch = {}
    for (const key of BODY_KEYS) {
      if (body[key] !== undefined) patch[key] = body[key]
    }
    if (Object.keys(patch).length === 0) {
      writeJson(res, 400, { ok: false, code: 'bridge-bad-request', message: `请求体里没有可写的键：只认 ${BODY_KEYS.join(' / ')}。` })
      return
    }

    const dryRun = patch.dryRun === true
    const nextConfig = {
      rules: patch.rules !== undefined ? patch.rules : table.snapshot().config.rules,
      allowTools: patch.allowTools !== undefined ? patch.allowTools : table.snapshot().config.allowTools,
      denyTools: patch.denyTools !== undefined ? patch.denyTools : table.snapshot().config.denyTools,
      autoApprove: patch.autoApprove !== undefined ? patch.autoApprove : table.snapshot().config.autoApprove,
    }
    const preview = validateRules(nextConfig)

    if (dryRun) {
      writeJson(res, 200, { ok: true, data: { dryRun: true, written: false, validation: preview, config: nextConfig } })
      return
    }

    // 校验不过也允许写么？**不。** 白黑名单冲突这类是配置矛盾，
    // 写进去之后下一次调用就会按黑名单跑，而运维以为自己加了白名单。
    // 拒绝写入并逐条报出，比「写了但警告一下」更安全。
    if (!preview.ok) {
      writeJson(res, 400, {
        ok: false,
        code: 'gate-rules-invalid',
        written: false,
        validation: preview,
        message: `规则表没写进去：有 ${preview.problems.length} 处配置问题，先改完再提交。`,
      })
      return
    }

    const saved = table.save(nextConfig)
    if (saved.ok !== true) {
      writeJson(res, 503, {
        ok: false,
        code: GATE_READONLY,
        written: false,
        message: `规则表没写进去：${saved.message ?? '没有落盘根'}`,
      })
      return
    }
    writeJson(res, 200, { ok: true, data: { written: true, path: saved.path, validation: saved.validation, config: nextConfig } })
  }
}

/**
 * 把 `call` 收敛成闸门认识的形状。
 * 名字为空直接判非法 —— 空名字会让规则表全部不命中，那等于「试算永远返回不表态」，
 * 而调用方会把那个 null 读成「没有规则拦它」。这是假阴性。
 * @param {unknown} value
 * @returns {{ name: string, arguments: unknown } | null}
 */
function normalizeCall(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const name = typeof value.name === 'string' ? value.name.trim() : ''
  if (name === '') return null
  return { name, arguments: value.arguments }
}

/**
 * 试算用的辅助：给定一份规则集与一次调用，直接出结论（不经过单例）。
 * 端点与测试都用它，保证「试算」与「真判」走同一个 `decide()`。
 * @param {object} config
 * @param {{ name: string, arguments?: unknown }} call
 */
export function previewDecision(config, call) {
  return decide(composeRules(config), call)
}
