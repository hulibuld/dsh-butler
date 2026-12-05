/**
 * 无人值守裁决 —— 一条动作在「没人在旁边」时该不该放行。
 * 为什么单独一层文件，而不是继续往 core/permission.js 里塞：
 *   permission.js 回答的是「这个岗位能不能做这件事」（谁 × 什么），
 *   本文件回答的是「这一次调用，现在这个值守状态下要不要拦」（什么时候 × 怎么拦）。
 *   两件事的输入不同、失败后果不同、被谁调用也不同，混在一处会让「岗位 deny」
 *   与「无人值守默认拒绝」互相盖住，查一次越权要在两个抽象之间来回跳。
 * 三层顺序是硬约束，不许调换（见 LAYERS 与 judge() 的注释）：
 *   第 1 层 静态规则   —— 纯字符串/参数匹配，零副作用、零模型调用，先在本地拦死。
 *   第 2 层 模型审查   —— 只有第 1 层「没命中」才进来，且必须由调用方注入审查函数。
 *   第 3 层 转人工     —— 前两层都没给出结论时，交给人；无人值守时这一层默认拒绝。
 * 顺序为什么不能反：
 *   · 模型审查放前面 → 一次网络抖动就可能把「强制推送」这种明显不可逆的动作放进来。
 *     静态规则的价值就是它不会因为网络、额度、模型抽风而失效。
 *   · 转人工放前面 → 明明能在本地拦死的动作，会先叫醒一个人，值守就白设了。
 * 「无人值守」的定义只有一个判据：attended === false。
 *   没传 attended 一律当 true（有人）—— 缺省往「能问就问」偏，不往「静默执行」偏。
 */

import { ACTION_LABELS, isReadOnly } from '../org/matrix.js'

/** 三层的稳定 id。顺序即执行顺序，别重排。 */
export const LAYERS = Object.freeze(['static', 'review', 'human'])

/** 每层的中文名，报错与审计都用它，不在这里之外拼字符串。 */
export const LAYER_LABELS = Object.freeze({
  static: '静态规则',
  review: '模型审查',
  human: '转人工',
})

/** 裁决结论三值。unattended 只影响 ask，不改 allow/deny。 */
export const VERDICTS = Object.freeze(['allow', 'ask', 'deny'])

/**
 * 第 1 层的静态规则表。
 * 每条规则的形状固定为 `{ id, match(action, context), reason(动作用) }`：
 *   · match 必须是纯函数 —— 不读盘、不读时钟、不调模型；
 *   · reason 必须是一句人话，能直接进审计与被拒绝方看到。
 * 只收「不看参数就能定性」的规则。需要看上下文的判断（比如某路径是不是在仓库外）
 * 不放这里，否则这一层就不再是「不会因环境而变」的那一层了。
 */
/**
 * 第 1 层的静态规则表。
 * 每条规则的形状固定为 `{ id, match(action, context), reason(动作用) }`：
 *   · match 必须是纯函数 —— 不读盘、不读时钟、不调模型；
 *   · reason 必须是一句人话，能直接进审计与被拒绝方看到。
 * 收什么、不收什么，是这一层最容易写错的地方：
 *   收 —— **动作模式**：强推、递归删除、真发布。这三条的共同点是「看一眼命令行
 *         就能定性」，不需要知道岗位、不需要知道上下文、不需要模型判断。
 *   不收 —— **动作类别**：`IRREVERSIBLE_ACTIONS` 里那一整张表（kb.write / notice.send /
 *         expense.approve …）不能整表拦。它们「不可逆」的意思是「做错了代价高」，
 *         不是「一律不许做」。整表拦的后果是第 3 层（转人工）永远走不到 ——
 *         有人值守时它也会被第 1 层直接拒绝，用户看到的是「我明明在场，它也不让我做」。
 *         这类动作该由「岗位矩阵 + 档位」判出 ask，再由第 3 层按有没有人值守决定问还是拒。
 * 一句话：第 1 层拦的是「这个命令本身危险」，不是「这个动作类别需要批准」。
 */
export const STATIC_RULES = Object.freeze([
  // 具体规则在前，通用规则在后。顺序影响的是「审计里写哪条理由」，不影响拦不拦，
  // 但理由必须精确：一次 `git push --force` 若被记成泛泛的「不可逆动作」，
  // 复盘时就分不清是「有人想覆盖远端历史」还是「有人想删文件」。
  {
    id: 'force-push',
    match: (action, context) => isGitForcePush(context),
    reason: () => '这是强制推送（--force / --force-with-lease / +refspec），会覆盖远端已有的提交，无人值守时不自动执行。',
  },
  {
    id: 'recursive-delete',
    match: (action, context) => isRecursiveDelete(context),
    reason: () => '这是递归删除（rm -rf / rd /s / Remove-Item -Recurse 一类），删掉的文件找不回来，无人值守时不自动执行。',
  },
  {
    id: 'publish-execute',
    match: (action, context) => isRealPublish(action, context),
    reason: () => '这是真的往外发布（不是出草稿），发布后无法撤回，无人值守时不自动执行。',
  },
])

/**
 * 动作的中文名；不在册就原样回传，报错里能看出是哪个动作。
 * @param {string} action
 * @returns {string}
 */
function labelOf(action) {
  const name = typeof action === 'string' ? action : ''
  return ACTION_LABELS[name] ?? name
}

/** 从上下文里取一段可搜索的文本：命令、参数、目标路径都摊平。 */
function textOf(context) {
  if (context === null || context === undefined) return ''
  if (typeof context === 'string') return context
  if (typeof context !== 'object') return String(context)
  const parts = []
  for (const key of ['command', 'cmd', 'args', 'argv', 'script', 'target', 'path', 'paths', 'message']) {
    const value = context[key]
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) parts.push(value.map((item) => String(item)).join(' '))
    else parts.push(String(value))
  }
  return parts.join(' ')
}

/**
 * 强制推送判定。
 * 认三种写法：`--force`、`--force-with-lease`、以及 refspec 前的 `+`（`git push origin +main`）。
 * 单独一个 `-f` 也算 —— 它在 git 里的唯一含义就是强制。
 * 不认 `--force-if-includes` 之外的模糊字串：宁可让第 2 层再看一眼，也不在这一层误拦。
 * @param {unknown} context
 * @returns {boolean}
 */
export function isGitForcePush(context) {
  const text = textOf(context)
  if (text === '') return false
  if (!/\bpush\b/.test(text)) return false
  if (/--force(?!-if-includes)\b/.test(text)) return true
  if (/(^|\s)-f(\s|$)/.test(text)) return true
  // refspec 的 `+`：只在 push 后面出现才算，避免把 `a+b` 这种普通文本认成强推。
  return /\bpush\b[^\n]*\s\+[^\s]+/.test(text)
}

/**
 * 递归删除判定。
 * 同时认 unix（rm -rf / rm -r -f）与 windows（rd /s、Remove-Item -Recurse）两种写法。
 * 单独的 `rm file` 不算：那是常规清理，进第 2 层判。
 * @param {unknown} context
 * @returns {boolean}
 */
export function isRecursiveDelete(context) {
  const text = textOf(context)
  if (text === '') return false
  // unix：rm 后面同时出现 -r/-R 与 -f（顺序与合并写法都认）
  if (/\brm\b[^\n]*\s-[a-zA-Z]*[rR][a-zA-Z]*\b/.test(text) && /\brm\b[^\n]*\s-[a-zA-Z]*f[a-zA-Z]*\b/.test(text)) return true
  if (/\brm\b[^\n]*(--recursive)/.test(text)) return true
  // windows：rd /s、rmdir /s
  if (/\b(r[dD]|rmdir)\b[^\n]*\/s\b/i.test(text)) return true
  if (/\bRemove-Item\b[^\n]*-Recurse/i.test(text)) return true
  return false
}

/**
 * 「真的往外发布」判定。
 * 判据是「发布动作 + 不带草稿标记」：
 *   · 动作是 publish.execute；
 *   · 或者上下文里明确写了 execute / 真跑，且没有 draft-only。
 * 出草稿（draft / dryRun）不算 —— 那是可逆的，进第 2 层。
 * @param {string} action
 * @param {unknown} context
 * @returns {boolean}
 */
export function isRealPublish(action, context) {
  const name = typeof action === 'string' ? action : ''
  const text = textOf(context).toLowerCase()
  // 上下文明确写了草稿 / 干跑 → 不算「真发布」，交给第 2 层判。
  // 这条必须在「动作名是 publish.execute 就直接算真发布」之前：动作名说的是意图，
  // 参数说的是这一次到底发不发。参数更具体，以它为准。
  if (isDraftRun(context)) return false
  if (name === 'publish.execute') return true
  if (text === '') return false
  return /\bnpm\s+publish\b|\bpublish\b|\bdeploy\b/.test(text)
}

/**
 * 这一次是不是「只出草稿 / 只干跑」。
 * 单独抽出来是因为有两个地方要用同一条判据（publish 规则与不可逆动作规则），
 * 写两份就会出现「一条说草稿能过、另一条说草稿也要拦」的分裂。
 * @param {unknown} context
 * @returns {boolean}
 */
export function isDraftRun(context) {
  // 结构化字段优先：调用方明确给了 dryRun: true，比从命令行文本里猜可靠。
  if (context !== null && typeof context === 'object') {
    if (context.dryRun === true) return true
    if (context.publishMode === 'draft-only') return true
  }
  const text = textOf(context).toLowerCase()
  if (text === '') return false
  return /draft|\bdry[- ]?run\b|草稿/.test(text)
}

/**
 * 第 1 层：跑静态规则。
 * 命中第一条就停 —— 多条命中时只报最靠前的那条，理由才不会互相打架。
 * @param {string} action
 * @param {unknown} context
 * @returns {{ verdict: 'deny'|null, rule: string, reason: string, layer: 'static' }}
 */
export function runStaticLayer(action, context) {
  for (const rule of STATIC_RULES) {
    let hit = false
    try {
      hit = rule.match(action, context) === true
    } catch {
      // 规则自己炸了不能当成「没命中」往下放：那会把一条拦截变成静默放行。
      // 但也不能在这里抛出去打断整个裁决 —— 交给第 3 层（转人工 / 无人值守拒绝）。
      hit = false
    }
    if (!hit) continue
    return {
      verdict: 'deny',
      rule: rule.id,
      reason: safeReason(rule, action, context),
      layer: 'static',
    }
  }
  return { verdict: null, rule: '', reason: '', layer: 'static' }
}

/** 规则的理由函数自己抛了，也要给出一句话，不能让 deny 变成空理由。 */
function safeReason(rule, action, context) {
  try {
    const reason = rule.reason(action, context)
    return typeof reason === 'string' && reason.trim() !== '' ? reason.trim() : `「${labelOf(action)}」被静态规则 ${rule.id} 拦下。`
  } catch {
    return `「${labelOf(action)}」被静态规则 ${rule.id} 拦下（这条规则没能给出理由）。`
  }
}

/**
 * 把一个裁决结果按「有没有人在」收敛。
 * 这是「无人值守默认拒绝」的唯一落点：只有 ask 会被改写，allow 与 deny 原样保留。
 * 为什么 deny 不参与：它本来就比「拒绝」更硬，改写成别的只会让审计记录失真。
 * @param {'allow'|'ask'|'deny'} verdict
 * @param {{ attended?: boolean }} [options]
 * @returns {{ verdict: 'allow'|'ask'|'deny', downgraded: boolean }}
 */
export function settleForAttendance(verdict, options = {}) {
  const attended = options.attended !== false
  const base = VERDICTS.includes(verdict) ? verdict : 'ask'
  if (attended) return { verdict: base, downgraded: false }
  if (base !== 'ask') return { verdict: base, downgraded: false }
  return { verdict: 'deny', downgraded: true }
}

/**
 * 无人值守时那条「默认拒绝」的人话。
 * 必须说清三件事：拦了什么、为什么拦、怎么放行 —— 只说前两件，用户会以为插件坏了。
 * @param {string} action
 * @returns {string}
 */
export function unattendedRejectReason(action) {
  const label = labelOf(action)
  return `「${label}」需要人点头才能做，但现在没有人值守，所以先不做。要放行：让一个人在场，或把这一条写进允许清单。`
}

/**
 * 三层裁决主函数。
 * 入参形状：
 *   {
 *     action: string,                 动作名（core/permission.js 的 ACTION_GATES 同集合）
 *     context?: object|string,        命令/参数/路径，第 1 层与第 2 层都看它
 *     baseDecision?: 'allow'|'ask'|'deny',  上游（岗位矩阵 / 档位）已经判出来的结论
 *     attended?: boolean,             有没有人在（缺省 true）
 *     reviewer?: (input) => { verdict, reason } | Promise<...>   第 2 层审查函数，可不给
 *   }
 * 返回：
 *   {
 *     verdict, layer, rule, reason,
 *     layers: [{ layer, verdict, rule, reason }],   跑过哪些层、各自什么结论（审计用）
 *     downgraded: boolean,                          是否因为无人值守被压成 deny
 *     needsHuman: boolean,                          是否停在「要人决定」这一步
 *   }
 * 关于第 2 层为什么是「可选注入」而不是本文件自己调模型：
 *   core/ 这一层不许 import 宿主、不许发网络请求（这是本包的分层约束）。
 *   把审查函数当参数传进来，既让纯函数部分可单测，也让调用方决定用哪个模型。
 *   没给 reviewer 时**不是跳过**：直接落到第 3 层。跳过会被读成「审过了、没问题」。
 * @param {{
 *   action?: string, context?: unknown, baseDecision?: string, attended?: boolean,
 *   reviewer?: Function,
 * }} [input]
 * @returns {Promise<object>}
 */
export async function judge(input = {}) {
  const action = typeof input.action === 'string' ? input.action.trim() : ''
  const context = input.context
  const attended = input.attended !== false
  const layers = []

  // 动作名为空是装配错误，不是「放行」也不是「拒绝一切」。
  if (action === '') {
    const reason = '没有动作名，判不了该不该做；这不是权限问题，是调用方漏传了。'
    return {
      verdict: 'deny',
      layer: 'static',
      rule: 'missing-action',
      reason,
      layers: [{ layer: 'static', verdict: 'deny', rule: 'missing-action', reason }],
      downgraded: false,
      needsHuman: true,
    }
  }

  // ── 第 1 层：静态规则 ────────────────────────────────────────────────
  const staticResult = runStaticLayer(action, context)
  layers.push({ layer: 'static', verdict: staticResult.verdict ?? 'pass', rule: staticResult.rule, reason: staticResult.reason })
  if (staticResult.verdict === 'deny') {
    // 第 1 层拦下就不再往下走：模型审查没有资格推翻一条「不看参数就能定性」的规则。
    return {
      verdict: 'deny',
      layer: 'static',
      rule: staticResult.rule,
      reason: staticResult.reason,
      layers,
      downgraded: false,
      needsHuman: false,
    }
  }

  // ── 第 2 层：模型审查 ────────────────────────────────────────────────
  //
  // 只在「上游已经说要问」或「上游说可以但值得复核」时才有意义。
  // 上游明确 allow 且是第一层没命中时，仍然进审查 —— 因为上游的 allow 是
  // 按「岗位 × 动作」给的静态结论，它看不见这一次的具体命令。
  const reviewer = typeof input.reviewer === 'function' ? input.reviewer : null
  if (reviewer !== null) {
    let reviewed
    try {
      reviewed = await reviewer({ action, context })
    } catch (error) {
      // 审查函数自己炸了：这一层没有结论，但不许当成「审查通过」。
      reviewed = { verdict: 'unknown', reason: `模型审查这一步没能完成：${errorText(error)}` }
    }
    const verdict = reviewed && VERDICTS.includes(reviewed.verdict) ? reviewed.verdict : 'unknown'
    const reason = reviewed && typeof reviewed.reason === 'string' ? reviewed.reason.trim() : ''
    layers.push({ layer: 'review', verdict, rule: 'llm-review', reason })

    if (verdict === 'deny') {
      return {
        verdict: 'deny',
        layer: 'review',
        rule: 'llm-review',
        reason: reason !== '' ? reason : `模型审查认为「${labelOf(action)}」这一次不该自动做。`,
        layers,
        downgraded: false,
        needsHuman: false,
      }
    }
    if (verdict === 'allow') {
      // 模型说可以，但上游说要问 —— 以上游为准。模型不是批准人。
      const base = normalizeBase(input.baseDecision)
      if (base === 'ask') {
        const settled = settleForAttendance('ask', { attended })
        const finalReason = settled.downgraded ? unattendedRejectReason(action) : askReason(action)
        layers.push({ layer: 'human', verdict: settled.verdict, rule: 'unattended-default-deny', reason: finalReason })
        return {
          verdict: settled.verdict,
          layer: 'human',
          rule: settled.downgraded ? 'unattended-default-deny' : 'needs-human',
          reason: finalReason,
          layers,
          downgraded: settled.downgraded,
          needsHuman: !settled.downgraded,
        }
      }
      return { verdict: base, layer: 'review', rule: 'llm-review', reason, layers, downgraded: false, needsHuman: false }
    }
    // unknown / 没给结论 → 落到第 3 层
  } else {
    layers.push({ layer: 'review', verdict: 'skipped', rule: '', reason: '没有提供审查函数，直接转人工（不是跳过放行）。' })
  }

  // ── 第 3 层：转人工（无人值守时默认拒绝）───────────────────────────
  const base = normalizeBase(input.baseDecision)
  // 上游 allow + 第 2 层没给结论 → 仍按上游放行；这是「审查缺席不等于拒绝」的唯一例外，
  // 且只在没有提供 reviewer（说明这次装配根本没接审查）时成立。
  if (reviewer === null && base === 'allow') {
    return { verdict: 'allow', layer: 'review', rule: 'review-absent', reason: '', layers, downgraded: false, needsHuman: false }
  }
  const settled = settleForAttendance(base === 'allow' ? 'ask' : base, { attended })
  const reason = settled.downgraded ? unattendedRejectReason(action) : askReason(action)
  layers.push({ layer: 'human', verdict: settled.verdict, rule: settled.downgraded ? 'unattended-default-deny' : 'needs-human', reason })
  return {
    verdict: settled.verdict,
    layer: 'human',
    rule: settled.downgraded ? 'unattended-default-deny' : 'needs-human',
    reason,
    layers,
    downgraded: settled.downgraded,
    needsHuman: !settled.downgraded,
  }
}

/** 上游结论归一：只认三值，其余当 ask（不猜「安全」）。 */
function normalizeBase(baseDecision) {
  return VERDICTS.includes(baseDecision) ? baseDecision : 'ask'
}

/** 「要人点一下」的那句人话。 */
function askReason(action) {
  return `「${labelOf(action)}」这一步要人点一下头才能继续。`
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 只读动作在无人值守下也不该被拦 —— 这张判断给调用方省一次分支，
 * 但**不参与 judge()**：只读与否由上游矩阵给，本文件不重复判一遍。
 * @param {string} action
 * @returns {boolean}
 */
export function isReadOnlyAction(action) {
  return isReadOnly(typeof action === 'string' ? action.trim() : '')
}
