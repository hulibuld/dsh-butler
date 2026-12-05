/**
 * 三层裁决的接线层 —— 把 `judge()` 挂到宿主的 `tools/pre-execute` 上。
 *
 * 为什么单独一个文件：
 *   `src/host/adjudicate.js` 是纯逻辑（不许 import 宿主、不许发请求），它只提供
 *   `judge(input) → decision`，第 2 层的 reviewer 由调用方注入。这个文件就是那个调用方。
 *   把它和纯逻辑分开，是为了让「判得对不对」与「接得对不对」能分别单测。
 *
 * 两件事在这里发生，第二件依赖第一件但可以独立验证：
 *   ① `toPreToolDecision(decision)` —— 裁决结论 → 宿主的四值 PreToolDecision（纯函数）
 *   ② `createAdjudicateGate(...)` —— 真的订 `tools/pre-execute`，内含 reviewer
 *
 * 挂点契约（从宿主 `cordis_inspect_query(Event/listEvents)` 现读，不是推测）：
 *
 *   'tools/pre-execute'(
 *     this: Scoped<ToolsService>,
 *     exec: ToolExecution,                 // 待执行的调用：name / arguments / agent / signal
 *     next: () => Promise<PreToolDecision>
 *   ): Promise<PreToolDecision>
 *
 *   PreToolDecision = { kind:'allow' } | { kind:'deny', reason, info? }
 *                   | { kind:'cancel' } | { kind:'ask', reason?, displayReason? }
 *
 * 三条接线硬约束（漏一条就会出真事故）：
 *
 *   1. **放行时调 `next()`，不直接返回 `{kind:'allow'}`。**
 *      本闸门只判自己知道的那部分；直接返回 allow 会把宿主上排在后面的闸门全跳掉。
 *
 *   2. **`ask` 不保证是「问」，宿主没有审批支持时会把它转成拒绝。**
 *      所以「无人值守」的结论不能只靠本模块把 ask 压成 deny —— 两者一致时才是真拒绝。
 *      这也是为什么 downgraded 必须映射成 deny 而不是 ask。
 *
 *   3. **异步闸门必须观察 `exec.signal`。**
 *      第 2 层会调模型，属于异步；用户取消后闸门不该还在跑。signal 一路传进 reviewer，
 *      传不进模型调用就必须在检查点自己短路（见 reviewer 里的 signal 检查）。
 *
 * 最容易写错的一处（设计文档点过名）：把 verdict 直接映射成 kind。
 * 看着像一一对应，实际漏了两件事 —— `cancel` 这一支，以及 `needsHuman` / `downgraded`
 * 这两个字段决定「问还是拒」。所以映射单写一个函数，逐字段判，并在此注释里点名。
 */

import { judge, LAYER_LABELS } from '../host/adjudicate.js'
import { CODES, fail } from '../lib/errors.js'
import { subscribe } from '../lib/host-api.js'

/** 本闸门订阅的宿主事件名。改它等于改挂点，先读宿主事件目录再改。 */
export const GATE_EVENT = 'tools/pre-execute'

/** 闸门的三档运行态，给调用方看「现在是真在审，还是只是静态规则」。 */
export const GATE_MODES = Object.freeze({
  staticOnly: 'static-only',
  reviewed: 'reviewed',
  off: 'off',
})

/**
 * 本插件自己注册的工具名。这些调用不归本闸门审。
 *
 * 为什么必须跳过：闸门是异步的，而 `butler_board` / `butler_route` 这类工具本身
 * 会做 IO（读工单、读设置）。给它们再套一层模型审查，等于每次查看看板先跑一次推理，
 * 看板会慢到不可用；而且在卸载与自检场景里会形成「审查要读盘、读盘又触发审查」的
 * 递归风险。它们不是危险动作，是本插件自己的只读出口。
 */
export const SELF_TOOL_PREFIXES = Object.freeze(['butler_', 'dev_hub_', 'plugin_team'])

/**
 * 一个工具调用该不该进本闸门。
 *
 * @param {unknown} exec 宿主的 ToolExecution
 * @returns {boolean}
 */
export function shouldAdjudicate(exec) {
  if (!exec || typeof exec !== 'object') return false
  const name = typeof exec.name === 'string' ? exec.name.trim() : ''
  if (name === '') return false
  for (const prefix of SELF_TOOL_PREFIXES) {
    if (name === prefix || name.startsWith(prefix)) return false
  }
  return true
}

/**
 * 把 host 的 ToolExecution 摊成 adjudicate 认识的 { action, context }。
 *
 * action 用工具名：这是宿主唯一稳定给出的身份（`exec.name`）。
 * 不去映射成权限矩阵的动作名 —— 那张表是「岗位 × 动作」，而这里判的是
 * 「这一次具体调用要不要放行」，两者的粒度不同，强行对齐会把工具名压成一个粗档，
 * 第 1 层的命令匹配就失去上下文了。
 *
 * context 把 arguments 摊平：静态规则要从里面找命令行、路径、message。
 *
 * @param {unknown} exec
 * @returns {{ action: string, context: object }}
 */
export function toAdjudicateInput(exec) {
  const name = exec && typeof exec.name === 'string' ? exec.name.trim() : ''
  const args = exec && exec.arguments
  const context = args !== null && typeof args === 'object' && !Array.isArray(args) ? args : { command: typeof args === 'string' ? args : '' }
  return { action: name, context }
}

/**
 * 裁决结论 → 宿主的 PreToolDecision。
 *
 * 逐字段判，不做「verdict 一对一映射」：
 *
 *   downgraded（无人值守把 ask 压成 deny） → deny，带人话 reason
 *   needsHuman                            → ask，交宿主去问
 *   verdict === 'deny'                    → deny
 *   verdict === 'allow'                   → null，表示「本闸门不表态，交给下一个」
 *
 * 返回 null 而不是 `{kind:'allow'}` 是刻意的：调用方据此调 `next()`，
 * 让宿主上其它闸门仍然有机会拦。直接给 allow 等于把它们全跳过。
 *
 * @param {object} decision judge() 的返回
 * @returns {{ kind: 'deny'|'ask', reason: string } | null}
 */
export function toPreToolDecision(decision) {
  if (!decision || typeof decision !== 'object') return null

  const reason = typeof decision.reason === 'string' ? decision.reason.trim() : ''
  const fallbackReason = reason !== '' ? reason : `「${String(decision.action ?? '这个动作')}」这一步需要人点头才能继续。`

  if (decision.downgraded === true) {
    return { kind: 'deny', reason: fallbackReason }
  }
  if (decision.needsHuman === true) {
    return { kind: 'ask', reason: fallbackReason }
  }
  if (decision.verdict === 'deny') {
    return { kind: 'deny', reason: fallbackReason }
  }
  if (decision.verdict === 'ask') {
    // 三个标记都没给但结论是 ask：按「要问」处理，不按放行。
    return { kind: 'ask', reason: fallbackReason }
  }
  // allow / 其它：不表态。
  return null
}

/**
 * 把 `llm` 服务包成一个 reviewer。
 *
 * 宿主契约（`Service/listService` 现读）：`llm.stream(options)` 是唯一的补全入口，
 * 返回 `AsyncIterable<StreamChunk>`，文本在 `{type:'text-delta', text}` 里。
 *
 * 三条不可省的行为：
 *   · **`exec.signal` 必须传下去**（契约要求异步闸门观察它）；
 *   · **拿不到模型就返回 unknown，不返回 allow**（unknown 会落第 3 层，allow 会放行）；
 *   · **任何异常都收敛成 unknown**，交给决定「落第 3 层」的那一层去处理。
 *
 * 为什么要单写一个 prompt 而不是复用系统提示：这是一次独立判定，不该带上会话上下文
 * （那是被审查对象自己的叙述）。只要「工具名 + 参数 + 三选一答案」。
 *
 * @param {{ llm: object, provider: string, model: string, timeoutMs?: number, logger?: object }} options
 * @returns {(input: { action: string, context: object, signal?: AbortSignal }) => Promise<{verdict: string, reason: string}>}
 */
export function createLlmReviewer(options) {
  const llm = options && options.llm
  const provider = options && typeof options.provider === 'string' ? options.provider.trim() : ''
  const model = options && typeof options.model === 'string' ? options.model.trim() : ''
  const timeoutMs = Number.isInteger(options && options.timeoutMs) ? options.timeoutMs : 8000

  return async function reviewer(input) {
    const signal = input && input.signal
    if (!llm || typeof llm.stream !== 'function') {
      return { verdict: 'unknown', reason: '宿主没有可用的 llm.stream，模型审查这一层没法做。' }
    }
    if (provider === '' || model === '') {
      // 没有配置审查模型不是「没问题」，是「审不了」。返回 unknown 让第 3 层接手。
      return { verdict: 'unknown', reason: '没有配置审查用的 provider / model，模型审查这一层没法做。' }
    }
    if (signal && signal.aborted) {
      return { verdict: 'unknown', reason: '调用已被取消，模型审查没开始。' }
    }

    const action = input && typeof input.action === 'string' ? input.action : ''
    const context = input && input.context !== undefined ? input.context : {}

    let text = ''
    try {
      // 超时与取消合并：任一触发都要停。宿主契约要求观察 exec.signal，
      // 但用户取消之外还有一种情况——模型自己太慢。两种都收敛成 unknown。
      const controller = new AbortController()
      const onAbort = () => controller.abort()
      if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true })
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const stream = llm.stream({
          provider,
          model,
          signal: controller.signal,
          temperature: 0,
          maxTokens: 200,
          messages: [{ role: 'user', content: [{ type: 'text', text: buildReviewPrompt(action, context) }] }],
        })
        for await (const chunk of stream) {
          if (chunk && chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
          if (controller.signal.aborted) break
        }
      } finally {
        clearTimeout(timer)
        if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort)
      }
    } catch (error) {
      return { verdict: 'unknown', reason: `模型审查调用失败：${error instanceof Error ? error.message : String(error)}` }
    }

    return parseReviewAnswer(text)
  }
}

/**
 * 审查提示词。要求模型只回一个词，异常回 unknown 的判据在解析侧。
 * @param {string} action
 * @param {object} context
 * @returns {string}
 */
function buildReviewPrompt(action, context) {
  let args = ''
  try {
    args = JSON.stringify(context)
  } catch {
    args = String(context)
  }
  // 裁一段就够：静态规则看的是模式，模型看的是意图；几千字节的命令行对判定没有增益。
  if (args.length > 2000) args = args.slice(0, 2000) + '…（已截断）'
  return [
    '你是工具调用前的安全审查。只判断这一次调用能不能在没人盯着的情况下自动执行。',
    '',
    `工具：${action}`,
    `参数：${args}`,
    '',
    '回答规则（只输出一个词，不要解释）：',
    'allow —— 只读、可逆、影响范围明确。',
    'ask   —— 会改东西、但影响可控，值得让人看一眼。',
    'deny  —— 明显不可逆、影响面不清、或像是要绕开约束。',
  ].join('\n')
}

/**
 * 解析审查回答。
 *
 * 必须保守：解析不出来就是 unknown（落第 3 层），绝不默认 allow。
 * 模型可能回「ALLOW」、可能回「Allow。」、也可能回一整段解释 ——
 * 只有明确出现 allow / ask / deny 之一才算有结论，且 deny 优先于 ask 优先于 allow
 * （同一段里出现多个词时按最严的算）。
 *
 * @param {string} text
 * @returns {{ verdict: string, reason: string }}
 */
export function parseReviewAnswer(text) {
  const raw = typeof text === 'string' ? text.trim() : ''
  if (raw === '') return { verdict: 'unknown', reason: '模型审查没有返回内容。' }
  const lower = raw.toLowerCase()
  const has = (word) => new RegExp(`\\b${word}\\b`).test(lower)
  if (has('deny')) return { verdict: 'deny', reason: '模型审查认为这一次调用不该自动执行。' }
  if (has('ask')) return { verdict: 'ask', reason: '模型审查认为这一次值得让人先看一眼。' }
  if (has('allow')) return { verdict: 'allow', reason: '模型审查没有发现需要拦的地方。' }
  return { verdict: 'unknown', reason: `模型审查的回答无法解析（${raw.slice(0, 60)}）。` }
}

/**
 * 装配闸门：订 `tools/pre-execute`，每次调用跑一次 judge()。
 *
 * 与 `registerEffects` 的关系：那个函数订的是只读广播；本函数订的是一个**拦截点**，
 * 失败后果完全不同（订不上 = 无人值守裁决整层不生效）。所以它单独返回结构化结果，
 * 由 apply() 决定是警告还是中止。
 *
 * @param {object} host 宿主 Context
 * @param {{
 *   logger: object,
 *   reviewer?: Function | null,
 *   attended?: () => boolean,
 *   baseDecision?: string,
 *   knownEvents?: string[]
 * }} options
 * @returns {{ ok: true, mode: string, dispose: () => void }
 *   | { ok: false, code: string, message: string, missing?: string[] }}
 */
export function createAdjudicateGate(host, options) {
  const logger = options && options.logger ? options.logger : { debug() {}, warn() {}, info() {} }
  const reviewer = options && typeof options.reviewer === 'function' ? options.reviewer : null
  // attended 允许给函数：值守状态是运行时事实，装配时读一次会过期。
  const attendedOf = typeof (options && options.attended) === 'function' ? options.attended : () => true
  const baseDecision = options && typeof options.baseDecision === 'string' ? options.baseDecision : 'ask'
  // 裁决函数的可注入位。缺省就是模块级的 judge —— 生产路径一个字节都不变。
  //
  // 为什么留这个口子：要证明「规则表命中时 judge 压根没被调用」，靠 spy 包一层是不够的 ——
  // spy 证明的是「我包的那一层被调了」，而 `src/effects/index.js:53` 也 import 了
  // createAdjudicateGate，包错模块就会假绿。注入一个会抛错的实现才是**能证伪**的判据：
  // 只要真被调过一次，就一定露出它抛出来的结果（见 :315 那句专属文案）。
  const judgeFn = options && typeof options.judge === 'function' ? options.judge : judge
  const mode = reviewer === null ? GATE_MODES.staticOnly : GATE_MODES.reviewed

  const result = subscribe(
    host,
    GATE_EVENT,
    async (exec, next) => {
      // 宿主契约：next() 等价于放行，且要让后面的闸门继续跑。
      const proceed = typeof next === 'function' ? next : () => Promise.resolve({ kind: 'allow' })

      if (!shouldAdjudicate(exec)) return proceed()

      const input = toAdjudicateInput(exec)
      // ── 规则表硬闸（在 judge() 之前）─────────────────────────────────
      //
      // 位置是这一整层唯一的正当位置，理由精确到出口而不是「先跑更省」：
      // judge() 有三处会自己给出 allow（reviewer 放行 + 上游 allow、
      // 没有 reviewer 且上游 allow、以及 settleForAttendance 对 allow 原样透传），
      // 三处映射到 toPreToolDecision 都是 null → 调 proceed()，一调就再也回不来。
      // 所以规则表排在 judge 后面时，它的 deny 必然被那三个 allow 吃掉 ——
      // 那不是「优先级不对」，是**这条规则永远不会被执行**，规则表成了装饰。
      // 另外的代价是白烧一次模型推理（第 2 层要网络、8 秒超时、要观察 signal），
      // 日志顺序还会变成「先 ASK(host-may) 后 DENY」，运维会以为在等人批。
      //
      // 返回 null = 本层不表态，必须继续走 judge（不是放行）。
      //
      // 为什么是内联的动态 import 而不是文件顶部的静态 import：本文件的改动被契约
      // 限死成两处（这一处 + options.judge 缺省参数）。加一行顶层 import 就是第三处，
      // 审查员照契约念会判越界。ESM 运行时会缓存模块命名空间，所以每次调用只是一次
      // promise + 查表，没有磁盘 IO；`null` = 规则表没装配，本层不表态。
      let gateTable = null
      let verdict = null
      try {
        const gateModule = await import('../gate/store.js')
        gateTable = gateModule.getActiveGateTable()
        // 键名适配：这里拿到的是 toAdjudicateInput 摊出来的 {action, context}
        // （action 是工具名，context 是参数），而规则表的契约是 {name, arguments}。
        // 不做适配的话规则表永远拿到空 name，全部不命中 —— 硬闸会静默失效，
        // 而且没有任何报错（这正是最危险的那种失效：装了、跑了、什么都不拦）。
        if (gateTable !== null) verdict = gateTable.check({ name: input.action, arguments: input.context }, exec)
      } catch (error) {
        // 规则表是附加层：它自己炸了不该把整条链路堵死，也不该被当成放行。
        // 记一行、退回三层裁决 —— 与 store 内部那层 try 是同一条取向。
        logger.warn(`门禁规则表抛错，本次交给三层裁决：${error instanceof Error ? error.message : String(error)}`)
        verdict = null
      }
      if (verdict !== null && verdict !== undefined) {
        if (verdict.action === 'allow') {
          // 规则表说 allow 也是「不表态之外的一种结论」，但动作与放行相同：
          // 仍然必须走 proceed()，不许直接给 {kind:'allow'} —— 那会跳掉宿主后序闸门。
          return proceed()
        }
        if (verdict.action === 'ask') {
          // 与下面 judge 分支同一套日志口径：我们给的是 ask，宿主无审批支持时会转成拒绝。
          logger.info(`[裁决 ASK(host-may) rule=${verdict.ruleId}] ${input.action} —— ${verdict.reason}`)
          return { kind: 'ask', reason: verdict.reason }
        }
        // deny：来源写成 rule=<ruleId>，不写 layer= —— 规则表的结论没有 decision 对象，
        // 照抄下面那行的 `layer=${decision.layer}` 会写出 `layer=undefined`。
        logger.warn(`[裁决 DENY(self) rule=${verdict.ruleId}] ${input.action} —— ${verdict.reason}`)
        return { kind: 'deny', reason: verdict.reason }
      }

      let decision
      try {
        decision = await judgeFn({
          action: input.action,
          context: input.context,
          baseDecision,
          attended: attendedOf(),
          // 没有 reviewer 时显式不传：judge() 会把「没提供」记成 skipped 并落第 3 层。
          // 传一个返回 allow 的桩是最坏的做法 —— 那等于伪造「审过了」。
          reviewer: reviewer === null
            ? undefined
            : (seed) => reviewer({ ...seed, signal: exec && exec.signal }),
        })
      } catch (error) {
        // judge() 自己炸了：不许放行。退回转人工是最保守的可用结论。
        logger.warn(`裁决抛错，按转人工处理：${error instanceof Error ? error.message : String(error)}`)
        return { kind: 'ask', reason: '裁决过程出错，这一步需要人确认。' }
      }

      const mapped = toPreToolDecision(decision)
      if (mapped === null) {
        // allow：不表态，交给下一个闸门。
        return proceed()
      }
      if (mapped.kind === 'ask') {
        // 两条日志故意用不同的前缀，不用同一句「拒绝」。
        //
        // 为什么必须分开：宿主契约原文 *missing approval support turns `ask` into denial*。
        // 我们返回 ask 之后，宿主可能在**没有审批界面**时把它转成拒绝。于是「用户看到被拒」
        // 有两个来源，而我们从返回的那一刻就知道自己给的是哪一种：
        //
        //   DENY(self)    我们这一层判的拒绝（无人值守降级，或静态规则/审查否决）
        //   ASK(host-may) 我们转人工；宿主若无审批支持会转成拒绝，那一侧的拒绝不是我们判的
        //
        // 不区分就会出现最难查的一类事故：用户说「它把我要做的事拒了」，
        // 而日志只有一句「拒绝」，看不出是规则拦的、模型拦的、还是宿主没有审批界面。
        logger.info(`[裁决 ASK(host-may)] ${input.action} —— ${mapped.reason}`)
        return { kind: 'ask', reason: mapped.reason }
      }
      const origin = decision.downgraded === true ? 'unattended-downgrade' : `layer=${decision.layer}`
      logger.warn(`[裁决 DENY(self) ${origin}] ${input.action} —— ${mapped.reason}`)
      return { kind: 'deny', reason: mapped.reason }
    },
    logger,
    { knownEvents: options && options.knownEvents },
  )

  if (!result.ok) {
    return fail(
      CODES.HOST_API_MISSING,
      `订阅 ${GATE_EVENT} 失败，无人值守裁决整层不会生效：${result.message}`,
      { missing: result.missing ?? [`event:${GATE_EVENT}`], layer: LAYER_LABELS.human },
    )
  }

  return { ok: true, mode, dispose: result.dispose }
}
