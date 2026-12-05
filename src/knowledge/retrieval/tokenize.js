/**
 * 中文切分：FTS 路能不能用，全押在这一份上。
 *
 * 为什么必须自己切：node:sqlite 的 fts5 默认 unicode61 把一整串连续中文当成
 * **一个 token**。实测（node v26.10.0）：
 *
 *   INSERT '地质灾害监测' → MATCH '地质'        → []
 *   INSERT '地质灾害监测' → MATCH '地质灾害监测' → 命中
 *   INSERT '地质灾害监测' → MATCH '地质*'       → 命中（只有前缀）
 *   unicode61 的 fts5vocab 词条表               → [ { term: '地质灾害监测', cnt: 1 } ]
 *   trigram 分词 → MATCH '地质' 空，MATCH '灾害监' 命中（要 ≥3 个字才切三元组）
 *
 * 也就是说，裸中文喂给 MATCH 只有"整串相同"或"前缀"两条路能中。
 * 用户查「地质」查不到「地质灾害监测」——而这个空结果会被读成"库里没这份资料"，
 * 与「知识库未接入」是同一类误诊（见 docs/知识库分域.md §4）。
 *
 * 所以：写入侧切、查询侧也切，两边用同一份函数，任何一边单独改动都会让检索静默失效。
 * 索引里同时放 unigram 与 bigram：
 *   - unigram 保住单字查询（「灾」），否则一个字没法切 bigram
 *   - bigram 保住词级精度（「地质」不会命中含「地」不含「质」的文档）
 *
 * 召回走 OR，精度**不靠 AND 也不靠阈值**，靠 coverRatio 排序（见 fts-route.js）。
 * 这一条是被实测打出来的：纯 bm25 在中文 bigram 下会把短文档顶到前面。
 */

/**
 * 按码点切字。用 `[...s]` 而不是 `s.split('')`：
 * 后者会把代理对（emoji、部分生僻字）拆成两个半个字符，切出来的 bigram 是坏数据。
 * @param {string} text
 * @returns {string[]}
 */
export function chars(text) {
  return [...(typeof text === 'string' ? text : '')]
}

/**
 * 双字切分。`地质灾害` → `地质 质灾 灾害`。
 * 不足两个字返回空数组 —— 单字没有 bigram，交给 unigram 那条路。
 * @param {string} text
 * @returns {string[]}
 */
export function bigrams(text) {
  const list = chars(text)
  if (list.length < 2) return []
  const out = []
  for (let i = 0; i < list.length - 1; i += 1) out.push(list[i] + list[i + 1])
  return out
}

/**
 * 索引侧：一篇文档切成什么样写进 fts5 的 body 列。
 *
 * 去重是因为 fts5 会对重复 token 累计词频，而这里重复并不是"这个词更重要"，
 * 只是同一个 bigram 在处理过程中出现两次（`地质` 与 unigram 里的字不重，但
 * 用户可能把同一段文本传两遍）。去重后 tf 只反映真实出现，bm25 才可比。
 * @param {string} text
 * @returns {string} 空格分隔的 token 串
 */
export function indexText(text) {
  const seen = new Set()
  for (const ch of chars(text)) seen.add(ch)
  for (const bg of bigrams(text)) seen.add(bg)
  return [...seen].join(' ')
}

/**
 * 查询侧：用户那句话切成哪些 token 去 MATCH。
 *
 * 两字以上用 bigram、**不用 unigram**：带上 unigram 会让「地质」同时 MATCH 到
 * 只含「地」的文档，两字输入本来精度就低，再放大召回没有收益。
 * 单字就只能用 unigram —— 这是唯一的可用形态，不是降级。
 * @param {string} text
 * @returns {string[]}
 */
export function queryTokens(text) {
  const list = chars(text)
  if (list.length === 0) return []
  if (list.length === 1) return list
  return [...new Set(bigrams(text))]
}

/**
 * 把 token 列表拼成 fts5 的 MATCH 表达式。
 *
 * 每个 token 用双引号包起来：bigram 里可能出现 fts5 的语法字符（`"` 本身、
 * `*`、`(`），裸拼会让 MATCH 抛 `fts5: syntax error`，而那个异常会一路冒到
 * retrieve() 变成 E_KB_RETRIEVER_FAILED —— 用户看到的是"检索器坏了"，
 * 真实原因是他查了一个带引号的词。
 *
 * 双引号内的 `"` 要按 fts5 的规则写成 `""`。
 * @param {string[]} tokens
 * @returns {string} 空数组时返回空串（调用方据此判"无可查 token"）
 */
export function matchExpression(tokens) {
  const list = Array.isArray(tokens) ? tokens.filter((t) => typeof t === 'string' && t !== '') : []
  if (list.length === 0) return ''
  return list.map((token) => '"' + token.replaceAll('"', '""') + '"').join(' OR ')
}

/**
 * 覆盖率：查询 token 里有几个在这篇文档的 token 集合里。
 *
 * 排序的第一键。整数比，不引入浮点 —— RRF 那边为了 ulp 已经够麻烦了，
 * 这里不再添一个不可复算的量。
 * @param {string[]} queryTokenList 查询被切成的 token
 * @param {Set<string>} docTokens 文档的 token 集合
 * @returns {number} 0..1
 */
export function coverRatio(queryTokenList, docTokens) {
  const list = Array.isArray(queryTokenList) ? queryTokenList : []
  if (list.length === 0) return 0
  let hit = 0
  for (const token of list) if (docTokens.has(token)) hit += 1
  return hit / list.length
}

/**
 * 文档 token 集合的反解：把 indexText 的输出拆回 Set。
 * 只在需要算 coverRatio 时用（fts 路回包时不带原文，得从索引列读回来）。
 * @param {string} indexed
 * @returns {Set<string>}
 */
export function tokenSetOf(indexed) {
  const text = typeof indexed === 'string' ? indexed : ''
  return new Set(text.split(' ').filter((item) => item !== ''))
}
