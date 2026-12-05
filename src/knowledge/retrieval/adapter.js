/**
 * 把三路包装成 `retrieve()` 认得出的检索器。
 *
 * ── 为什么需要这一层 ──────────────────────────────────────────────
 *
 * `src/knowledge/index.js` 的 `retrieve()` 只认一种形状：调用
 * `retriever.search|retrieve|query(spec)`，拿返回值里的 `hits`。
 * 而本轮契约明写 `src/knowledge/index.js` 不许改（两道防线的注释在那里，
 * ③ 管「不该给的不给」、④ 管「给了也不用」，改它等于动防线本身）。
 *
 * 所以三路不塞进 retrieve()，而是**在它下面**做成一个检索器实现：
 * `retrieve()` 照旧算白名单、照旧 ③ 传 spec、照旧 ④ 裁域；
 * 这一层只是那个被调用的 `search`。
 *
 * 这样三路天然满足两条硬约束：
 *   - 三路只能拿到 `spec.collections`（③ 已经裁过），拿不到全集
 *   - 三路的结果还要过 ④ 的 `hits.filter`，所以即使某一路实现有 bug 吐了域外的，
 *     也不会到用户手里
 *
 * ── routes 摘要怎么出去 ───────────────────────────────────────────
 *
 * 契约要求返回体带 `fusion.routes`（实际参与的三路、三态、contributed）。
 * 但 `retrieve()` 只取 `raw.hits`，其余字段全丢 —— 而我们不改它。
 *
 * 处置：摘要挂在检索器实例上（`lastRoutes` / `lastDropped`），由调用方在
 * `retrieve()` 返回后自取。这是**有意的显式副作用**，不是隐藏状态：
 * 属性名带 `last` 前缀就是在说"这是上一次调用的结果，不是配置"。
 *
 * 为什么不塞进 hits：hits 里每一项都要有 `collection`（④ 按它裁域），
 * 把摘要伪装成一条 hit 会让它参与排序、参与裁剪，数字会全错。
 *
 * 一个已知限制，记在这里免得下一个人以为是 bug：
 * 并发调用同一个检索器实例时，`lastRoutes` 会被后来者覆盖。
 * 需要严格隔离的场景应当每次请求建一个实例（`createKnowledgeRetriever` 很便宜，
 * 它只持有一份引用，不建库）。
 */

import { ROUTE_CODES, searchAllRoutes } from './index.js'

/**
 * 带业务错误码的 Error。
 *
 * 为什么需要它：`retrieve()` 的 catch 分支目前硬编码 `code: E_KB_RETRIEVER_FAILED`，
 * 把「三路全被配置关掉」与「检索器运行期崩了」压成同一个码。
 * 前者要人去改配置，后者要人去看日志 —— 两种处置，一个码。
 *
 * 本模块给 Error 挂上 `code`，让 `retrieve()` 一旦开始读 `error.code` 就能原样透传。
 * **但只挂不够**：retrieve 不读它，返回值就不会变（实测全关时仍回
 * E_KB_RETRIEVER_FAILED）。所以这条修法需要两边一起改，而 retrieve 那一侧
 * 不在本任务的写面内 —— 已作为阻塞项上报，不在适配器里假装修好了。
 *
 * 挂 code 的写法与 Node 内置错误一致（err.code 是字符串），
 * 不新造一个 `err.kbCode` 之类的新字段名：读的人第一眼就知道是什么。
 * @param {string} message
 * @param {string} code
 * @returns {Error}
 */
function codedError(message, code) {
  const error = new Error(message)
  error.code = code
  return error
}

/**
 * 造一个 `retrieve()` 认得出的检索器。
 *
 * @param {object} deps
 * @param {object} [deps.db] fts5 索引库（`openIndexDb()` 的返回值）
 * @param {object[]} [deps.chunks] 结构化路与语义路共用的候选集
 * @param {object} [deps.embedder] 有 `embed()` 的实例；不给则 semantic 路报 not_available
 * @param {{ fts?: boolean, structured?: boolean, semantic?: boolean }} [deps.enabled]
 *        三路开关（`config.kb.routes`）
 * @param {number} [deps.rrfK] RRF 的 k（`config.kb.routes.rrfK`）
 * @returns {{
 *   search: (spec: object) => Promise<object[]>,
 *   lastRoutes: object[]|null,
 *   lastDropped: number,
 *   lastTotal: number,
 * }}
 */
export function createKnowledgeRetriever(deps = {}) {
  const retriever = {
    // probeRetriever 认 search / retrieve / query 任意一个。这里用 search。
    async search(spec) {
      const result = await searchAllRoutes({
        query: spec?.query,
        collections: spec?.collections,
        topK: spec?.topK,
        db: deps.db,
        chunks: deps.chunks,
        embedder: deps.embedder,
        enabled: deps.enabled,
        rrfK: deps.rrfK,
      })

      // 三路全关 / 三路全不可用：直接抛。
      // 抛错会让 retrieve() 回 E_KB_RETRIEVER_FAILED（500），而这是**对的**：
      // 三路都没跑起来等于"查不了"，不该伪装成 ok + 空结果。
      // 若这里 return []，用户会看到「没查到资料」，而真相是没有任何一路可用。
      //
      // 两种"不可用"挂不同的 code，因为要人做的动作不同：
      //   全被配置关掉（E_KB_ALL_ROUTES_DISABLED）→ 去改配置
      //   全都没后端（E_KB_RETRIEVER_FAILED 的同义）→ 去看部署/日志
      // 这个 code 现在只会出现在 message 里；要让它在返回值的 code 字段上生效，
      // 还需要 retrieve() 的 catch 读 error.code —— 那一侧不在本任务写面内，已上报。
      if (result.ok === false || result.allUnavailable === true) {
        const reasons = (result.routes || [])
          .filter((row) => row.reason)
          .map((row) => row.route + '：' + row.reason)
          .join('；')
        throw codedError(
          result.ok === false
            ? result.message
            : '三路检索全都不可用（' + (reasons || '没有给出原因') + '）',
          result.ok === false && result.code === ROUTE_CODES.allDisabled
            ? 'E_KB_ALL_ROUTES_DISABLED'
            : 'E_KB_RETRIEVER_FAILED',
        )
      }

      retriever.lastRoutes = result.routes
      retriever.lastDropped = result.droppedOutOfScope
      // 上游挡掉的条数（各路候选集里按 collections 挡在排序之前的）。
      // 与 lastDropped（融合之后挡的）分开暴露，两者不可相加 —— 见 index.js 的注释。
      retriever.lastDroppedUpstream = result.droppedUpstream
      retriever.lastTotal = result.totalBeforeScope

      // 只回 hits：retrieve() 会再裁一次域（④）。
      // 这一层也已经在 fuseRoutes 里裁过，两处判据同源（都是 plan.collections）。
      return result.hits
    },
    lastRoutes: null,
    lastDropped: 0,
    lastDroppedUpstream: 0,
    lastTotal: 0,
  }
  return retriever
}
