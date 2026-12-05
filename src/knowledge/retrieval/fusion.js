/**
 * 三路融合：RRF（Reciprocal Rank Fusion）。
 *
 *   score(d) = Σ_i  1 / (k + rank_i(d))      k = 60
 *
 * 为什么用 RRF 而不是加权分数：三路的 score 量纲根本不同 ——
 * FTS 给的是 coverRatio（0..1 的整数比）、结构化给的是字段命中数、向量给的是余弦距离。
 * 把它们归一化后加权，权重是拍出来的；而 RRF **只看名次**，天然免疫量纲差异，
 * 而且名次是可复算的整数，出问题时能逐位对账。
 *
 * ── 三条必须守住的实现约束（都不是风格问题）────────────────────────
 *
 * ① **不设容差。** 分数是 double，累加顺序会改变末位。实测 20 万组三路名次
 *    （rank 1..50）：其中 31438 组（15.7%）因累加顺序不同而差 1 ulp，
 *    21408 组（10.7%）在"按名次排序后累加"下也不同。反例 ranks [12,11,40]：
 *      s(12)+s(11)+s(40) = 0.03797339593114241
 *      s(40)+s(11)+s(12) = 0.037973395931142406   ← 末位 1 vs 6
 *    所以实现固定：**按路序（routes 数组顺序）累加**，测试也用同一个函数、
 *    不自己复写公式，逐位 `===` 比对。给容差会把真实算法错误（比如把
 *    1/(k+rank) 写成 1/(k+2*rank)）盖掉 —— 那种错在 1e-12 容差内看不出来。
 *
 * ② **缺席那一路不贡献项、也不补 0。** 求和里少一项就是少一项，
 *    不需要特殊分支。某一路没启用时，那个文档的其他路名次照常累积。
 *
 * ③ **三态必须分开：`ran` / `ran_empty` / `not_available`。**
 *    "跑了但 0 命中"与"压根没跑"在**融合分数这一个维度上**同形 ——
 *    两者对每个文档的贡献都是 0。分数维度上确实无法区分，但这不等于无解：
 *    在 routes 摘要里加 `contributed` 字段就分开了。运维要能回答
 *    "为什么这次只有两路的结果"，而这件事只能从摘要读，不能从分数读。
 */

/** RRF 的 k。60 是文献里的常用默认值，不是调出来的。 */
export const RRF_K = 60

/**
 * 三路的名字。融合层按这个顺序累加，顺序一变分数末位就变。
 *
 * 这三个名字**必须与 src/config.js 的 `kb.routes` 逐字一致**
 * （fts / structured / semantic）。第三路在配置里叫 semantic 不叫 vector ——
 * 配置是 t24 定的既有形状，命名跟着配置走，不另起一套。
 * 判据：tests/suite-kb-retrieval.mjs 里有一条从 config 读 default 逐字比对。
 */
export const ROUTE_ORDER = Object.freeze(['fts', 'structured', 'semantic'])

/** 三态。别用布尔代替 —— 布尔合不出第三态。 */
export const ROUTE_STATUS = Object.freeze({
  ran: 'ran',
  ranEmpty: 'ran_empty',
  notAvailable: 'not_available',
})

/**
 * 单路对某名次的贡献。
 * 单独抽出来是为了让测试能直接对这一个函数取位，而不是对着整段累加猜。
 * @param {number} rank 1 起
 * @param {number} [k]
 * @returns {number}
 */
export function rrfWeight(rank, k = RRF_K) {
  return 1 / (k + rank)
}

/**
 * 把一路的结果规整成 `{ status, hits }`。
 *
 * 调用方传什么都得接住：路没启用传 undefined、路挂了传 null、路正常传数组。
 * 这里只做归一，**不抛** —— 三路里挂一路不该让整次检索失败，
 * 另两路的结果仍然有用（与 fts-route 里 MATCH 报错的处理同一条纪律）。
 * @param {unknown} value
 * @returns {{ status: string, hits: object[] }}
 */
export function normalizeRouteResult(value) {
  if (value === undefined || value === null) {
    return { status: ROUTE_STATUS.notAvailable, hits: [] }
  }
  if (value && typeof value === 'object' && value.notAvailable === true) {
    return { status: ROUTE_STATUS.notAvailable, hits: [] }
  }
  // 路自己报了 not_available（向量路没 embedder、fts 没开库）：
  // **必须原样采信**。不能因为"它给了个空 hits 数组"就降级成 ran_empty ——
  // 那正是这条契约要防的同形：ran_empty 是"查了没有"，not_available 是"查不了"。
  const declaresUnavailable =
    value && typeof value === 'object' && value.status === ROUTE_STATUS.notAvailable
  const hits = Array.isArray(value)
    ? value
    : (value && Array.isArray(value.hits) ? value.hits : [])
  const clean = hits.filter((hit) => hit && typeof hit === 'object' && typeof hit.docId === 'string' && hit.docId !== '')
  if (declaresUnavailable) {
    return { status: ROUTE_STATUS.notAvailable, hits: [] }
  }
  return { status: clean.length === 0 ? ROUTE_STATUS.ranEmpty : ROUTE_STATUS.ran, hits: clean }
}

/**
 * 融合。
 *
 * @param {object} input
 * @param {Record<string, unknown>} input.routes 形如 `{ fts: [...], structured: [...], vector: undefined }`
 * @param {string[]} input.collections 域白名单（**来自 plan.collections**，不另算）
 * @param {number} [input.topK]
 * @param {number} [input.k]
 * @returns {{ hits: object[], routes: object[], droppedOutOfScope: number, totalBeforeScope: number }}
 */
export function fuseRoutes(input = {}) {
  const routes = input.routes && typeof input.routes === 'object' ? input.routes : {}
  const collections = Array.isArray(input.collections)
    ? input.collections.filter((item) => typeof item === 'string' && item !== '')
    : []
  const topK = Number.isInteger(input.topK) && input.topK > 0 ? input.topK : 8
  const k = Number.isInteger(input.k) && input.k > 0 ? input.k : RRF_K

  // ── 第一步：逐路归一 + 记录摘要。摘要要在裁剪之前算，它回答的是"每一路给了什么"。
  const summaries = []
  const routeHits = []
  for (const routeName of ROUTE_ORDER) {
    const normalized = normalizeRouteResult(routes[routeName])
    routeHits.push({ routeName, ...normalized })
    summaries.push({
      route: routeName,
      status: normalized.status,
      hits: normalized.hits.length,
      contributed: false, // 下面算完分数再回填
    })
  }
  // 路由表里出现了 ROUTE_ORDER 之外的键：不静默丢弃，进摘要标记出来。
  for (const key of Object.keys(routes)) {
    if (ROUTE_ORDER.includes(key)) continue
    summaries.push({ route: key, status: ROUTE_STATUS.notAvailable, hits: 0, contributed: false, unknown: true })
  }

  // ── 第二步：累加。**按 ROUTE_ORDER 顺序，不按命中多少、不按分数高低。**
  //    这个是 ulp 的唯一来源控制点：换顺序就会差末位，测试会红。
  const acc = new Map()
  for (const { routeName, hits } of routeHits) {
    for (let i = 0; i < hits.length; i += 1) {
      const hit = hits[i]
      const rank = i + 1
      let entry = acc.get(hit.docId)
      if (!entry) {
        entry = { docId: hit.docId, score: 0, perRoute: [], best: hit }
        acc.set(hit.docId, entry)
      }
      // 同一个 docId 在同一路里出现两次：按先出现的名次算，不重复累加。
      if (entry.perRoute.some((item) => item.route === routeName)) continue
      entry.score += rrfWeight(rank, k)
      entry.perRoute.push({ route: routeName, rank })
      // 展示字段取"第一次给它的那一路"的，避免不同路给出不同标题时来回跳。
      if (entry.best === hit) continue
    }
  }

  // 回填 contributed：这一路到底有没有让任何文档的分数变大。
  for (const summary of summaries) {
    if (summary.status !== ROUTE_STATUS.ran) continue
    summary.contributed = [...acc.values()].some((entry) =>
      entry.perRoute.some((item) => item.route === summary.route),
    )
  }

  // ── 第三步：定序。分数降序；分数完全相同则按 docId 字典序 ——
  //    不靠 fts5 行序、不靠插入顺序，否则同一份数据两次跑可能不同序。
  const ordered = [...acc.values()].sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score
    return a.docId < b.docId ? -1 : a.docId > b.docId ? 1 : 0
  })

  // ── 第四步：域裁剪。**融合之后一次性做，不按路做、不按路取 max。**
  //    按路裁会让 droppedOutOfScope 少算：三路都不听话时，每路各裁掉 1 条，
  //    按路统计再取 max 得 1，而真相是 3。fusion 后统一裁才数得对。
  const totalBeforeScope = ordered.length
  const inScope = ordered.filter((entry) => collections.includes(entry.best?.collection))
  const droppedOutOfScope = totalBeforeScope - inScope.length

  const hits = inScope.slice(0, topK).map((entry) => ({
    docId: entry.docId,
    collection: entry.best.collection,
    title: entry.best.title,
    text: entry.best.text,
    score: entry.score,
    perRoute: entry.perRoute,
    detail: entry.best.detail,
  }))

  return { hits, routes: summaries, droppedOutOfScope, totalBeforeScope }
}
