/**
 * 工具调用门禁的规则表 —— 纯函数层。
 *
 * 这一层只回答一个问题：**这一次调用，规则表怎么说。**
 * 它不回答「该不该放行」（那是 `src/host/adjudicate.js` 的三层裁决），也不回答
 * 「配额还剩多少」（那是 `./quota.js` 的调用侧闭包）。
 *
 * 为什么必须单独一层、且必须是纯的：
 *   `match()` 会被一次 `tools/pre-execute` 调用在**模型审查之前**同步跑一遍。
 *   它一旦读盘 / 读时钟 / 发请求，规则表就继承了那些东西的全部失效方式 ——
 *   网络抖一下、时钟跳一下、配置文件读坏了，硬闸就变成一道随机闸。
 *   静态规则的价值本来就是「不因环境而变」，这一点和 `adjudicate.js` 的
 *   STATIC_RULES 是同一个理由，不是抄的，是同一个约束。
 *
 * 三层优先级（`PRIORITY`）：deny > ask > allow。
 *   「同层按数组顺序先命中者生效」这条要单独说：它不是「数组里第一条命中的规则生效」，
 *   而是**先按最严的档聚，再在该档里取数组里最靠前的那条**。
 *   两种读法在 `[ask, deny]` 这种输入上结论不同：
 *   前者给 ask（数组顺序第一），后者给 deny（最严）。必须是后者 ——
 *   否则往表尾追加一条 deny 也拦不住前面那条 ask，运维会以为规则没生效。
 */

/** 规则可产出的三档动作。顺序即「从宽到严」，别重排。 */
export const RULE_ACTIONS = Object.freeze(['allow', 'ask', 'deny'])

/** 数值越大越严。聚合时取最大。 */
export const PRIORITY = Object.freeze({ allow: 0, ask: 1, deny: 2 })

/** 一条规则允许出现的键。多出来的键是拼错（比如 `actionn`），必须报出来。 */
export const RULE_KEYS = Object.freeze(['id', 'tool', 'when', 'action', 'note'])

/**
 * 通配符转正则。
 *
 * 只认 `*`（任意长度）与 `?`（任意单字符）。其余字符一律字面量 ——
 * 包括正则自己的元字符。这一步不做的话，一条 `tool: 'a.b'` 会匹配 `axb`，
 * 而运维写的是字面点号，他会在真的出事后才发现规则比他想得宽。
 *
 * @param {string} pattern
 * @returns {RegExp}
 */
export function compileToolPattern(pattern) {
  const source = String(pattern)
  let out = ''
  for (const char of source) {
    if (char === '*') out += '.*'
    else if (char === '?') out += '.'
    else out += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${out}$`)
}

/**
 * 工具名是否命中一条规则的 `tool` 模式。
 * `tool` 可以是字符串，也可以是字符串数组（任一命中即可）。
 * @param {unknown} pattern
 * @param {string} name
 * @returns {boolean}
 */
export function matchTool(pattern, name) {
  const tool = typeof name === 'string' ? name : ''
  if (tool === '') return false
  if (Array.isArray(pattern)) {
    return pattern.some((item) => matchTool(item, tool))
  }
  if (typeof pattern !== 'string' || pattern.trim() === '') return false
  return compileToolPattern(pattern.trim()).test(tool)
}

/**
 * 从调用参数里取一处值去比对，支持 `a.b` 这种一层路径。
 *
 * 为什么只支持一层：两层以上就会有人写 `a.b.c[*].d`，然后这一层就有了自己的
 * 路径语法、自己的转义规则、自己的 bug。参数条件要表达的是「这个键里有这个子串」，
 * 不是查询语言。
 *
 * @param {unknown} args
 * @param {string} path
 * @returns {unknown}
 */
export function pickArg(args, path) {
  if (args === null || typeof args !== 'object') return undefined
  if (!String(path).includes('.')) return args[String(path)]
  const [head, ...rest] = String(path).split('.')
  return pickArg(args[head], rest.join('.'))
}

/**
 * 把参数摊成一段可搜索的文本。数组按空格拼，对象按值再摊（不保留键名）。
 *
 * 为什么对象**不**走 JSON.stringify：这条判据是「子串匹配」，而运维写的是
 * 真实命令行。`{command: ['git','push','--force']}` 走 JSON 会摊成
 * `{"command":["git","push","--force"]}` —— 里面夹着引号和方括号，
 * `push --force` 这个子串就匹配不上了。摊成 `git push --force` 才和人在终端里
 * 打的那句话一致。
 *
 * 代价是键名信息丢了：`{a:'x', b:'y'}` 摊出来是 `x y`。这个代价可接受 ——
 * 需要精确到某个键的判据用 `when: {'a': 'x'}` 的路径形式，那一条走 `pickArg`，
 * 不走摊平。
 * @param {unknown} value
 * @returns {string}
 */
export function flattenArgs(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return value.map(flattenArgs).filter((item) => item !== '').join(' ')
  if (typeof value === 'object') {
    return Object.values(value).map(flattenArgs).filter((item) => item !== '').join(' ')
  }
  return String(value)
}

/**
 * 参数条件是否满足。
 *
 * `when` 的形状：`{ 键路径: 期望值 }`。
 *   期望值是字符串 → 参数里那一处**摊平后的文本包含它**
 *   期望值是数组   → 任一命中即可（OR）
 *   期望值是 `{ not: ... }` → 取反。加这个是因为「除了 rm 以外的 bash」这类规则
 *     用正向表达写不出来，而写不出来时人会用一条更宽的 allow 去凑，那更危险。
 *
 * @param {unknown} when
 * @param {unknown} args
 * @returns {boolean}
 */
export function matchWhen(when, args) {
  if (when === null || when === undefined) return true
  if (typeof when !== 'object' || Array.isArray(when)) return false
  for (const [path, expected] of Object.entries(when)) {
    const actual = flattenArgs(pickArg(args, path))
    if (!matchesExpected(actual, expected)) return false
  }
  return true
}

/** @param {string} actual @param {unknown} expected @returns {boolean} */
function matchesExpected(actual, expected) {
  if (expected === null || expected === undefined) return true
  if (Array.isArray(expected)) {
    return expected.some((item) => matchesExpected(actual, item))
  }
  if (typeof expected === 'object') {
    if (Object.prototype.hasOwnProperty.call(expected, 'not')) {
      return !matchesExpected(actual, expected.not)
    }
    return false
  }
  const needle = String(expected)
  if (needle === '') return true
  return actual.includes(needle)
}

/**
 * 一条规则对一次调用的结论。
 *
 * 返回三值之一，或 `null`（这条规则不适用）。
 * **不返回 boolean**：`false` 在这条链上会被读成「命中了、结论是否」，而规则只有
 * 「命中」与「不适用」两种状态，结论已经在 `rule.action` 里了。
 *
 * @param {unknown} rule
 * @param {{ name?: string, arguments?: unknown }} call
 * @returns {'allow'|'ask'|'deny'|null}
 */
export function match(rule, call) {
  if (!rule || typeof rule !== 'object') return null
  if (!RULE_ACTIONS.includes(rule.action)) return null
  const name = call && typeof call.name === 'string' ? call.name.trim() : ''
  if (!matchTool(rule.tool, name)) return null
  const args = call ? call.arguments : undefined
  if (!matchWhen(rule.when, args)) return null
  return rule.action
}

/**
 * 规则表对一次调用的结论 —— 聚合层。
 *
 * 两级排序，缺一不可：
 *   ① 档位：deny > ask > allow
 *   ② 同档：规则数组里最靠前的那条（先命中者生效）
 *
 * 只判「命中的规则」，未命中返回 `null`，让调用方把它和「规则说 allow」区分开。
 * 这两个结论在行为上必须不同：`allow` 表示「规则表看过并且允许」，
 * `null` 表示「规则表没有意见」—— 后者要落到三层裁决，前者不用。
 *
 * @param {unknown[]} rules
 * @param {{ name?: string, arguments?: unknown }} call
 * @returns {{ action: 'allow'|'ask'|'deny', ruleId: string, reason: string } | null}
 */
export function decide(rules, call) {
  const list = Array.isArray(rules) ? rules : []
  const hits = []
  for (const rule of list) {
    const action = match(rule, call)
    if (action === null) continue
    hits.push({ action, rule })
  }
  if (hits.length === 0) return null
  // 从最严往最宽找，第一个找到的档就是结论档；hits 保持数组序，所以同档取第一条。
  for (const action of [...RULE_ACTIONS].reverse()) {
    const found = hits.find((item) => item.action === action)
    if (found) {
      return { action, ruleId: ruleIdOf(found.rule), reason: reasonOf(found.rule, call) }
    }
  }
  return null
}

/** 规则缺 id 时给一个稳定的替代名：审计里必须能指回「是哪条拦的」。 */
function ruleIdOf(rule) {
  const id = rule && typeof rule.id === 'string' ? rule.id.trim() : ''
  return id !== '' ? id : '<unnamed>'
}

/**
 * 规则的人话理由。
 * `note` 是运维写的；没写就按档位给一句能读懂的话，**不给空串** ——
 * 空理由会让「被拒」变成「没有任何解释地被拒」。
 * @param {object} rule
 * @param {{ name?: string }} [call]
 * @returns {string}
 */
export function reasonOf(rule, call) {
  const note = rule && typeof rule.note === 'string' ? rule.note.trim() : ''
  if (note !== '') return note
  const tool = call && typeof call.name === 'string' && call.name.trim() !== '' ? call.name.trim() : '这个工具'
  const action = rule && rule.action
  if (action === 'deny') return `规则 ${ruleIdOf(rule)} 禁止调用「${tool}」，这一步没有自动执行。`
  if (action === 'ask') return `规则 ${ruleIdOf(rule)} 要求调用「${tool}」前先让人看一眼。`
  return `规则 ${ruleIdOf(rule)} 允许调用「${tool}」。`
}

/**
 * 校验规则表 —— 配置错误必须在装的时候就说出来，不许静默按其一跑。
 *
 * 三类：
 *   ① 白名单与黑名单出现同一个工具（`allowTools` ∩ `denyTools`）。
 *      这是**配置矛盾**：写了「一律允许」又写了「一律禁止」。黑名单优先是个常识结论，
 *      但静默执行它的后果是运维改了白名单以为生效了，实际一条都没生效。
 *   ② 规则自身形状不对（缺 id / action 不在三值 / tool 为空 / 多余键）。
 *      多余的键尤其要报：`actionn: 'deny'` 这种拼错会让一条「禁止」变成一条
 *      「action 非法、永不命中」的规则 —— 它安静地什么都不做。
 *   ③ 同 id 的规则出现两次。后一条会被前一条挡住（先命中者生效），
 *      人会以为自己改了规则其实没改。
 *
 * @param {{
 *   rules?: unknown[],
 *   allowTools?: unknown[],
 *   denyTools?: unknown[],
 *   autoApprove?: unknown[],
 * }} [config]
 * @returns {{ ok: boolean, problems: Array<{ path: string, problem: string }> }}
 */
export function validateRules(config = {}) {
  const source = config && typeof config === 'object' ? config : {}
  const rules = Array.isArray(source.rules) ? source.rules : []
  const allowTools = stringList(source.allowTools)
  const denyTools = stringList(source.denyTools)
  const autoApprove = stringList(source.autoApprove)
  const problems = []

  // ① 白黑名单互斥
  const both = allowTools.filter((name) => denyTools.includes(name))
  if (both.length > 0) {
    problems.push({
      path: 'allowTools',
      problem: `${both.join('、')} 同时出现在 allowTools 与 denyTools 里；这是配置矛盾，黑名单优先，请二选一。`,
    })
  }

  // ①' 自动审批与黑名单：黑名单里的工具不该出现在 autoApprove
  const autoDenied = autoApprove.filter((name) => denyTools.includes(name))
  if (autoDenied.length > 0) {
    problems.push({
      path: 'autoApprove',
      problem: `${autoDenied.join('、')} 既在 denyTools 里又在 autoApprove 里；自动批准不能绕过黑名单，请把黑名单里的工具从 autoApprove 移除。`,
    })
  }

  // ② 规则自身形状
  const seen = new Set()
  rules.forEach((rule, index) => {
    const at = `rules[${index}]`
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
      problems.push({ path: at, problem: '这一项不是对象，规则必须是 {id, tool, action} 形状。' })
      return
    }
    const extra = Object.keys(rule).filter((key) => !RULE_KEYS.includes(key))
    if (extra.length > 0) {
      problems.push({ path: at, problem: `多出未知键：${extra.join('、')}；规则只认 ${RULE_KEYS.join(' / ')}。` })
    }
    const id = typeof rule.id === 'string' ? rule.id.trim() : ''
    if (id === '') {
      problems.push({ path: at, problem: '缺 id：审计里要能指回是哪条规则拦的，没有 id 就只能记 <unnamed>。' })
    } else if (seen.has(id)) {
      problems.push({ path: at, problem: `id「${id}」重复；先命中者生效，后一条永远不会被用到。` })
    } else {
      seen.add(id)
    }
    if (!RULE_ACTIONS.includes(rule.action)) {
      problems.push({ path: at, problem: `action 必须是 ${RULE_ACTIONS.join(' / ')} 之一，收到「${String(rule.action)}」。` })
    }
    const toolEmpty = Array.isArray(rule.tool)
      ? rule.tool.length === 0 || rule.tool.every((item) => typeof item !== 'string' || item.trim() === '')
      : typeof rule.tool !== 'string' || rule.tool.trim() === ''
    if (toolEmpty) {
      problems.push({ path: at, problem: 'tool 为空：一条匹配不到任何工具的规则不拦也允许，留在表里只会误导读表的人。' })
    }
    if (rule.when !== undefined && rule.when !== null) {
      if (typeof rule.when !== 'object' || Array.isArray(rule.when)) {
        problems.push({ path: at, problem: 'when 必须是 {键路径: 期望值} 对象。' })
      }
    }
  })

  return { ok: problems.length === 0, problems }
}

/** 只留非空字符串，其余静默丢弃 —— 配置里的空串是「没写」，不是「匹配空名」。 */
function stringList(value) {
  if (!Array.isArray(value)) return []
  return value.filter((item) => typeof item === 'string' && item.trim() !== '').map((item) => item.trim())
}

/**
 * 由三张名单造出「名单型」规则，拼到规则表前面。
 *
 * 顺序很要紧，写在注释里：名单是**运维后写的、更具体的**意图，
 * 而规则表是早先积累的。`denyTools` 必须排在规则表前面吗？
 * 不必 —— 聚合是按档位算的，deny 一定赢过 allow/ask，与位置无关。
 * 但**同档**时按数组序：所以让名单排在前面，让「后写的名单」在同档内优先。
 *
 * @param {{ allowTools?: unknown[], denyTools?: unknown[], autoApprove?: unknown[], rules?: unknown[] }} [config]
 * @returns {object[]}
 */
export function composeRules(config = {}) {
  const source = config && typeof config === 'object' ? config : {}
  const out = []
  for (const tool of stringList(source.denyTools)) {
    out.push({ id: `denyTools:${tool}`, tool, action: 'deny', note: `「${tool}」在 denyTools 里，规则表直接拒绝。` })
  }
  for (const tool of stringList(source.allowTools)) {
    // 白名单的作用是「连模型都不用问」，所以它是 allow，不是「跳过」。
    out.push({ id: `allowTools:${tool}`, tool, action: 'allow', note: `「${tool}」在 allowTools 里，规则表直接允许。` })
  }
  for (const rule of Array.isArray(source.rules) ? source.rules : []) out.push(rule)
  return out
}
