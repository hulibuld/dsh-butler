/**
 * 结构化路：不走 fts5，直接在已加载的 chunk 数组上做字段匹配。
 *
 * 为什么这一路不能砍：它是三路里**唯一确定会给出正确答案**的那一路。
 *   - FTS 路靠切分，切错了就查不到（中文尤其）
 *   - 向量路要 embedding 服务，最可能没装
 *   - 结构化路只依赖 `collection` / `title` / `tags` / `updatedAt` 这些**本来就是结构化**的字段
 *
 * 它答的不是"语义相关"，是"按条件筛"。用户问「handbook 里讲报销的那篇」时，
 * 结构化路能精确给到 title 命中的那一条，而 FTS 可能因为切分返回一堆噪声。
 *
 * 三种匹配，权重递减（都进 coverRatio 的分子，按 1.0 / 0.6 / 0.3 计）：
 *   title 包含   —— 最强信号
 *   tags 命中     —— 人工标过的，比正文可靠
 *   text 包含     —— 兜底，与 FTS 路重叠但切分方式不同（这里用原生 includes，不切）
 *
 * 用 `includes` 而不是切分匹配，是刻意的：这一路的价值就在于**与 FTS 路的失效方式不同**。
 * 两路都用 bigram 切分的话，切分一坏两路一起坏，融合就没有冗余可言了。
 */

export const STRUCTURED_ROUTE = 'structured'

/** 三个信号的权重。改这里会改变排序，不是纯重构。 */
export const STRUCTURED_WEIGHTS = Object.freeze({
  title: 1,
  tag: 0.6,
  text: 0.3,
})

/**
 * 一篇 chunk 的结构化得分。
 * @param {object} chunk
 * @param {string} query 原文，未切分
 * @returns {{ score: number, matched: string[] }}
 */
export function structuredScore(chunk, query) {
  const q = typeof query === 'string' ? query.trim().toLowerCase() : ''
  if (q === '') return { score: 0, matched: [] }

  const matched = []
  let score = 0

  const title = typeof chunk?.title === 'string' ? chunk.title.toLowerCase() : ''
  if (title !== '' && title.includes(q)) {
    score += STRUCTURED_WEIGHTS.title
    matched.push('title')
  }

  const tags = Array.isArray(chunk?.tags) ? chunk.tags : []
  if (tags.some((tag) => typeof tag === 'string' && tag.toLowerCase().includes(q))) {
    score += STRUCTURED_WEIGHTS.tag
    matched.push('tag')
  }

  const text = typeof chunk?.text === 'string' ? chunk.text.toLowerCase() : ''
  if (text !== '' && text.includes(q)) {
    score += STRUCTURED_WEIGHTS.text
    matched.push('text')
  }

  return { score, matched }
}

/**
 * 查这一路。
 *
 * `chunks` 是调用方已经按域取好的候选集 —— 与 FTS 路同理，
 * **这一路自己不裁域**，但仍然按 collections 过一遍：调用方给的候选集
 * 可能来自"全部 chunk 的缓存"，少了这一步就越权了。
 *
 * ── `skippedOutOfScope`：这一路自己按 collections 挡掉了几条 ──────────
 *
 * 与融合层报的 `droppedOutOfScope` 不是同一个数，也不能相加：
 *   这里数的 —— 候选集里本来就有、但域白名单不收的条目（在**进入排序之前**被挡掉）
 *   融合层数的 —— 各路吐出来的 hits 里、域白名单不收的条目（在**融合之后**被挡掉）
 * 两者都可能是 0，也可能一个大一个小。合成一个数会让「哪一层在挡」
 * 这个问题失去答案：上游挡得多说明调用方给的候选集太宽，
 * 融合层挡得多说明某一路没按 spec.collections 办事 —— 处置完全不同。
 * 所以分开报，字段名各自说明位置（upstream = 上游，fusion = 融合后）。
 * @param {object[]} chunks
 * @param {{ query: string, collections: string[], topK?: number }} spec
 * @returns {{ route: string, status: 'ran'|'ran_empty', hits: object[], skippedOutOfScope: number }}
 */
export function searchStructured(chunks, spec) {
  const query = typeof spec?.query === 'string' ? spec.query.trim() : ''
  const collections = Array.isArray(spec?.collections)
    ? spec.collections.filter((item) => typeof item === 'string' && item !== '')
    : []
  const topK = Number.isInteger(spec?.topK) && spec.topK > 0 ? spec.topK : 8
  const list = Array.isArray(chunks) ? chunks : []

  if (query === '' || collections.length === 0) {
    return { route: STRUCTURED_ROUTE, status: 'ran_empty', hits: [], skippedOutOfScope: 0 }
  }

  const scored = []
  let skippedOutOfScope = 0
  for (const chunk of list) {
    if (!chunk || typeof chunk !== 'object') continue
    if (typeof chunk.docId !== 'string' || chunk.docId === '') continue
    if (!collections.includes(chunk.collection)) {
      // 就近计数：这一条是被域白名单挡掉的，不是"没命中"。
      skippedOutOfScope += 1
      continue
    }
    const { score, matched } = structuredScore(chunk, query)
    if (score <= 0) continue
    scored.push({ chunk, score, matched })
  }

  // 分数降序；同分按 docId —— 同既定序纪律（fusion 那边也这么定）。
  scored.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score
    return a.chunk.docId < b.chunk.docId ? -1 : a.chunk.docId > b.chunk.docId ? 1 : 0
  })

  const hits = scored.slice(0, topK).map(({ chunk, score, matched }) => ({
    docId: chunk.docId,
    collection: chunk.collection,
    title: chunk.title,
    text: chunk.text,
    route: STRUCTURED_ROUTE,
    score,
    detail: { matched },
  }))

  return {
    route: STRUCTURED_ROUTE,
    status: hits.length === 0 ? 'ran_empty' : 'ran',
    hits,
    skippedOutOfScope,
  }
}
