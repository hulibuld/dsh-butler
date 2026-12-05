/**
 * 三路编排：把 fts / structured / vector 三路并起来，喂给融合，再交给 ④ 裁域。
 *
 * 这一层的**唯一职责**是调度，它不做三件事：
 *   ① 不裁域 —— `collections` 由 `retrieve()` 的 ③ 给进来（来自 plan.collections），
 *      这里只往下传，不自己算。自己算就会有第二份白名单，两份迟早漂移。
 *   ② 不决定"未接入" —— 那是 ② 的事。这里管的是"三路各自跑了没有"。
 *   ③ 不吞掉失败 —— 三路挂任意一路都只影响那一路的三态，剩两路照常出结果。
 *      但**只要有一路 ran，整次检索就是 ok**，不该因为向量服务没配就让用户
 *      拿到 E_KB_RETRIEVER_FAILED。这种"部分可用"必须能从 routes 摘要读出来。
 *
 * ── 与 ④ 的接法 ──────────────────────────────────────────────────
 *
 * ④（`retrieve()` 里那道 `hits.filter`）仍然是**唯一**的域裁剪点。
 * 这一层内部 fuseRoutes 也做了域裁剪，那是融合的一部分（域是排序的前置条件：
 * 不该知情的文档不该参与 RRF 名次计算，否则它会挤掉域内文档的名次）。
 * 两处都裁，但**判据来源同一个** plan.collections。
 * `droppedOutOfScope` 由 fuseRoutes 报，这里原样往上带，不重算、不按路取 max。
 */

import { fuseRoutes } from './fusion.js'
import { searchFts, FTS_ROUTE } from './fts-route.js'
import { searchStructured, STRUCTURED_ROUTE } from './structured-route.js'
import { searchVector, VECTOR_ROUTE } from './vector-route.js'

/** 三路名字的再导出，调用方不必逐个文件 import。 */
export { FTS_ROUTE, STRUCTURED_ROUTE, VECTOR_ROUTE }

/** 本层的码。与 src/knowledge/index.js 的 KB_CODES 同族，但这两个属于"多个检索器"这一层。 */
export const ROUTE_CODES = Object.freeze({
  noRoute: 'E_KB_NO_ROUTE',
  allDisabled: 'E_KB_ALL_ROUTES_DISABLED',
})

/**
 * 跑三路并融合。
 *
 * @param {object} input
 * @param {string} input.query
 * @param {string[]} input.collections 白名单（**调用方从 plan.collections 传下来**）
 * @param {number} [input.topK]
 * @param {{ fts?: boolean, structured?: boolean, semantic?: boolean }} [input.enabled]
 *        三路各自的开关（来自 `config.kb.routes`）。省略 = 全开。
 *        关掉的一路报 `not_available` + 明确 reason，**不是 ran_empty** ——
 *        「配置里关了」与「跑了没命中」要能分辨，否则运维查不出为什么少一路。
 * @param {number} [input.rrfK] 来自 `config.kb.routes.rrfK`
 * @param {object|null} [input.db] fts5 库；没有就 FTS 路报 not_available
 * @param {object[]} [input.chunks] 结构化路与向量路共用的候选集
 * @param {object} [input.embedder]
 * @param {(spec: object) => Promise<object>} [input.runRetrieval]
 *        宿主注入的**外部**检索器（老路径）。给了它就只跑这一路。
 * @returns {Promise<object>}
 */
export async function searchAllRoutes(input = {}) {
  const query = typeof input.query === 'string' ? input.query.trim() : ''
  const collections = Array.isArray(input.collections)
    ? input.collections.filter((item) => typeof item === 'string' && item !== '')
    : []
  const topK = Number.isInteger(input.topK) && input.topK > 0 ? input.topK : 8
  const enabled = input.enabled && typeof input.enabled === 'object' ? input.enabled : {}
  const rrfK = Number.isInteger(input.rrfK) && input.rrfK > 0 ? input.rrfK : undefined

  // 开关的默认值是 true（与 config 默认一致）。显式 false 才关。
  const isOn = (name) => enabled[name] !== false

  const spec = { query, collections, topK }

  // ── 老路径：宿主注入了外部检索器 ──────────────────────────────────
  //
  // 此时**不跑本地三路**。理由：那个检索器是"整个知识库"的实现（向量库、
  // rerank 服务之类），它已经替我们做完了三路该做的事。再叠一层本地 FTS
  // 只会让结果集混进两套不相容的排序，而且它的 hits 未必带 docId/collection
  // 这些三路契约要求的字段。
  //
  // 它是"跑了"而不是 not_available：不跑等于告诉运维"没有检索器"，
  // 而事实是有一个外部检索器在干活。
  if (typeof input.runRetrieval === 'function') {
    let raw
    try {
      raw = await input.runRetrieval(spec)
    } catch (error) {
      return {
        ok: false,
        code: 'E_KB_RETRIEVER_FAILED',
        message: '检索器自己抛错了：' + (error instanceof Error ? error.message : String(error)),
        routes: [{ route: 'external', status: 'not_available', hits: 0, contributed: false, reason: '抛错' }],
        droppedOutOfScope: 0,
        hits: [],
      }
    }
    const hits = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.hits) ? raw.hits : [])
    return {
      ok: true,
      hits,
      routes: [
        {
          route: 'external',
          status: hits.length === 0 ? 'ran_empty' : 'ran',
          hits: hits.length,
          contributed: hits.length > 0,
        },
      ],
      // 外部检索器回的结果还没经过域裁剪，droppedOutOfScope 交给 ④ 之后算；
      // 这里报 0 并明说原因，避免"0"被读成"一条都没裁掉"。
      droppedOutOfScope: 0,
      // 外部检索器自己完成取数，我们手里没有它的候选集，所以"上游挡了几条"无从得知。
      // 报 0 而不是 null：下游做算术时不至于炸；但这个 0 的含义是「不知道」，
      // 与三路模式下的 0（真的一条都没挡）不同 —— 两者靠 scopeAppliedByCaller 区分。
      droppedUpstream: 0,
      scopeAppliedByCaller: true,
      totalBeforeScope: hits.length,
    }
  }

  // ── 本地三路 ────────────────────────────────────────────────────
  //
  // 三路全关：**必须明确报"没有可用检索路"**，不许回 ok + 空 hits。
  // 空 hits 的意思是「查了，没有这份资料」；三路全关的意思是「一条路都没开」。
  // 这两件事让用户做的事完全不同（去别处找资料 vs 去开配置）。
  const offRoutes = [FTS_ROUTE, STRUCTURED_ROUTE, VECTOR_ROUTE].filter((name) => !isOn(name))
  if (offRoutes.length === 3) {
    return {
      ok: false,
      code: ROUTE_CODES.allDisabled,
      message: '三路检索全被配置关掉了：没有可用的检索路。这不是「没有查到的资料」——是压根没开。',
      disabled: offRoutes,
      hits: [],
      routes: offRoutes.map((route) => ({ route, status: 'not_available', hits: 0, contributed: false, reason: '配置里关掉了' })),
      droppedOutOfScope: 0,
      droppedUpstream: 0,
      totalBeforeScope: 0,
      allUnavailable: true,
    }
  }

  // 并行发。三路互不依赖，串行等于把三份延迟相加。
  // 单路抛错在这里被各自模块吞成三态（fts 吞 MATCH 错、vector 吞 embedder 错），
  // 所以 Promise.all 不会 reject —— 但结构化路是纯函数，理论上不抛；
  // 真抛了说明代码有 bug，让它冒出去，别用 catch 掩埋。
  const [ftsResult, structuredResult, vectorResult] = await Promise.all([
    isOn(FTS_ROUTE) === false
      ? Promise.resolve({ route: FTS_ROUTE, status: 'not_available', hits: [], reason: '配置里关掉了（kb.routes.fts=false）' })
      : (input.db
        ? Promise.resolve(safeFts(input.db, spec))
        : Promise.resolve({ route: FTS_ROUTE, status: 'not_available', hits: [], reason: '没有打开 fts5 库' })),
    isOn(STRUCTURED_ROUTE) === false
      ? Promise.resolve({ route: STRUCTURED_ROUTE, status: 'not_available', hits: [], reason: '配置里关掉了（kb.routes.structured=false）' })
      : Promise.resolve(searchStructured(input.chunks, spec)),
    isOn(VECTOR_ROUTE) === false
      ? Promise.resolve({ route: VECTOR_ROUTE, status: 'not_available', hits: [], reason: '配置里关掉了（kb.routes.semantic=false）' })
      : searchVector({ embedder: input.embedder, chunks: input.chunks, spec }),
  ])

  const fused = fuseRoutes({
    routes: {
      [FTS_ROUTE]: ftsResult,
      [STRUCTURED_ROUTE]: structuredResult,
      [VECTOR_ROUTE]: vectorResult,
    },
    collections,
    topK,
    ...(rrfK === undefined ? {} : { k: rrfK }),
  })

  // 把每路的 reason 挂回摘要：三态只说"没跑"，reason 说"为什么没跑"。
  const reasons = new Map()
  for (const result of [ftsResult, structuredResult, vectorResult]) {
    if (result && typeof result.reason === 'string' && result.reason !== '') reasons.set(result.route, result.reason)
  }
  const routes = fused.routes.map((row) => (reasons.has(row.route) ? { ...row, reason: reasons.get(row.route) } : row))

  // ── 两个 dropped 分开报，不相加 ──────────────────────────────────
  //
  //   droppedUpstream —— 各路在**排序之前**按 collections 挡掉了几条
  //                      （结构化/语义路的候选集里本来就混着域外条目）
  //   droppedOutOfScope —— 融合**之后**统一裁掉了几条
  //                      （某一路没按 spec.collections 办事时，这里是唯一能发现它的数）
  //
  // 合成一个数会让「哪一层在挡」失去答案，而两层挡住的含义完全不同：
  //   上游挡得多 → 调用方给的候选集太宽（该去收窄取数范围）
  //   融合后挡得多 → 某一路实现有问题（该去查那一路）
  // 前者是调用姿势，后者是缺陷。同一个数字，两种处置。
  const droppedUpstream = [ftsResult, structuredResult, vectorResult]
    .reduce((sum, result) => sum + (Number.isInteger(result?.skippedOutOfScope) ? result.skippedOutOfScope : 0), 0)

  const anyRan = routes.some((row) => row.status === 'ran' || row.status === 'ran_empty')

  return {
    ok: true,
    hits: fused.hits,
    routes,
    droppedOutOfScope: fused.droppedOutOfScope,
    droppedUpstream,
    totalBeforeScope: fused.totalBeforeScope,
    // `allUnavailable` 回答的是「有没有任何一路真的执行了检索」。
    //
    // 判 `status` 而不是判 hits 长度，是因为这两件事不同形：
    //   三路都 ran_empty     → 真查了，库里确实没有 → 应回 ok + 空结果
    //   三路都 not_available → 压根没后端       → 应回 E_KB_NOT_INSTALLED
    // 但结构化路是纯函数、永远 ran（它不需要后端），所以「三路全 not_available」
    // 在本地三路模式下不可能出现。这一位因此主要服务**外部检索器缺席**那条路径，
    // 以及将来结构化路也改成需要后端时的形状。
    allUnavailable: anyRan !== true,
  }
}

/** fts 路包一层：它自己也吞错，但包一层防它将来改成抛。 */
function safeFts(db, spec) {
  try {
    return searchFts(db, spec)
  } catch (error) {
    return {
      route: FTS_ROUTE,
      status: 'not_available',
      hits: [],
      reason: 'fts 路抛错：' + (error instanceof Error ? error.message : String(error)),
    }
  }
}
