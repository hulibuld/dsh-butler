/**
 * FTS 路：本地 fts5，一跳就能查，不依赖任何外部后端。
 *
 * 三路里只有这一路是"肯定在的"——它只需要 node:sqlite（Node 22.19+ 自带）。
 * 结构化路要 org 数据，向量路要 embedding 服务；这一路没有额外依赖，
 * 所以 `probe` 那层要把它当基线：FTS 都起不来，才谈得上"知识库未接入"。
 *
 * ── 排序判据（契约里钉死的形状，不许改回纯 bm25）────────────────────
 *
 *   sort by (coverRatio DESC, bm25 ASC)
 *
 * 纯 bm25 在中文 bigram 下是错的。实测反例（语料 4 篇，node v26.10.0）：
 *
 *   输入「地质灾害监测」= 5 个 bigram（地质 质灾 灾害 害监 监测）
 *     short2  body='地质灾害'                 cov=3/5=0.60  bm25=-0.000003897
 *     mid     body='滑坡灾害监测'             cov=3/5=0.60  bm25=-0.000003440
 *     full    body='地质灾害监测预警系统建设…' cov=5/5=1.00  bm25=-0.000003365
 *
 *   纯 bm25 升序 → short2 > mid > full。**整串都含的那篇排最后。**
 *
 * 根因是 bm25 的文档长度归一化：英文一个 token 是一个词，中文一个 bigram 只有两个字，
 * 短文档里它占 100%（'地质灾害' 4 字 = 2 个 bigram），长文档里占 5/60。
 * 归一化后短文档的 tf 优势压过了覆盖率差异。调 b/k1 只会换一个反例，
 * 所以这里不调参，改排序键。
 *
 * ── 每域一张表（不是为了好看，是为了 bm25 不越权）──────────────────
 *
 * fts5 的 bm25() 统计的是**整张表**：`nRow`、每个 token 的 `df`、`avgdl` 全都按
 * 全表算，`WHERE collection = ?` 只把返回行筛掉，**不缩小统计范围**。
 * 实测（同一份 handbook 三篇，MATCH 同一表达式、同一 ORDER BY）：
 *
 *   只有 handbook 3 篇             → short2=-0.000003984  full=-0.000003568  mid=-0.000003548
 *   cost 域再加 1 篇               → short2=-0.000003993  full=-0.000003590  mid=-0.000003559
 *   cost 域再加到 51 篇            → mid=-5.548697745  full=-3.194451098  short2=-0.000003833
 *
 * 两件事都不该发生：
 *   ① 域内文档一个字节没变，域内排序却变了 —— 用户在 handbook 里的搜索结果
 *      会因为别人往 cost 域灌数据而变化。这是"结果不可复现"，不是小毛病。
 *   ② 域外文档数直接反映在分数里 —— 域外规模成了可观测信息。
 *      知识域隔离的整个立论是「不该给它的不给它」，而这里泄露了域外的**规模与词频**。
 *
 * 所以按 collection 分表。验证过（同语料，cost 表加到 51 篇）：
 *   handbook 表三篇的 bm25 与加数据前**逐位相同**。
 * 分表还顺带把「白名单外的域」变成物理上不存在的表 —— ③ 那道防线的力度从
 * "SQL 里带个 WHERE"升级成"那张表根本没打开"。
 *
 * 表名里放进 collection 就必须防注入：collection 来自 org.json，是配置不是用户输入，
 * 但它进的是标识符位置（不能参数化）。所以这里做白名单字符校验，
 * 不合格直接抛 —— 宁可这条 chunk 写不进去，也不拼一个来路不明的表名进去。
 */

import { DatabaseSync } from 'node:sqlite'

import {
  coverRatio,
  indexText,
  matchExpression,
  queryTokens,
  tokenSetOf,
} from './tokenize.js'

/** 这一路的稳定名字。融合层的 routes[].route 用它，别在别处硬写字符串。 */
export const FTS_ROUTE = 'fts'

/** 表名前缀。最终表名 = `kb_fts_<规范化后的 collection>`。 */
export const FTS_TABLE_PREFIX = 'kb_fts_'

/** collection 进标识符位置前必须满足这个形状。 */
const COLLECTION_SAFE = /^[a-z][a-z0-9_]{0,47}$/

/**
 * collection → 表名。不合格直接抛。
 *
 * 为什么不用 encodeURIComponent 之类"转义"：标识符位置没有通用转义，
 * 只能约束字符集。而约束字符集本身就是一条该有的契约 ——
 * collection 名是小写标识符，这是 org 数据的既有形状（见 docs §6 的示例）。
 * @param {string} collection
 * @returns {string}
 */
export function ftsTableFor(collection) {
  const name = typeof collection === 'string' ? collection.trim().toLowerCase() : ''
  if (!COLLECTION_SAFE.test(name)) {
    throw new Error(
      `collection 名不合规（要求 /^[a-z][a-z0-9_]{0,47}$/）：${JSON.stringify(collection)}。` +
        '它要进 fts5 的表名，拼错表名比查不到更糟。',
    )
  }
  return FTS_TABLE_PREFIX + name
}

/**
 * 建一张域表。幂等。
 *
 * 列的选择：
 *   body        切好的 token 串（indexText 的输出），MATCH 打在这一列
 *   doc_id      原文 id，回包要给调用方
 *   title       标题原文（不切，用于展示）
 *   text        正文原文（不切，用于展示与续读）
 *   updated_at  排序兜底键：coverRatio 与 bm25 都相同时按它定序，
 *               否则同一批文档的顺序取决于 fts5 内部行序，测试会抖
 *
 * **没有 collection 列** —— 表名就是域。留一列只会让「表名与列值不一致」
 * 变成一种可能的状态，而那种状态没有任何正确处置方式。
 * @param {DatabaseSync} db
 * @param {string} collection
 * @returns {string} 建好的表名
 */
export function ensureFtsTable(db, collection) {
  const table = ftsTableFor(collection)
  db.exec(
    `CREATE VIRTUAL TABLE IF NOT EXISTS ${table} USING fts5(
       body,
       doc_id UNINDEXED,
       title UNINDEXED,
       text UNINDEXED,
       updated_at UNINDEXED,
       tokenize='unicode61'
     )`,
  )
  return table
}

/**
 * 写入 / 覆盖一篇文档。
 *
 * 先按 doc_id 删再插，保证幂等：同一 doc_id 连写两次，库里只有一份。
 * 删是按 doc_id 的普通 DELETE，fts5 表支持（只有 external content 表才需要
 * 特殊处理，这里不是）。
 * @param {DatabaseSync} db
 * @param {{ docId: string, collection: string, title?: string, text: string, updatedAt?: string }} chunk
 * @returns {string} 写入的表名
 */
export function upsertFtsChunk(db, chunk) {
  const docId = typeof chunk?.docId === 'string' ? chunk.docId : ''
  const collection = typeof chunk?.collection === 'string' ? chunk.collection : ''
  const text = typeof chunk?.text === 'string' ? chunk.text : ''
  if (docId === '' || collection === '') {
    throw new Error('upsertFtsChunk：docId 与 collection 都不能为空')
  }
  const table = ensureFtsTable(db, collection)
  db.prepare(`DELETE FROM ${table} WHERE doc_id = ?`).run(docId)
  db.prepare(
    `INSERT INTO ${table}(body, doc_id, title, text, updated_at) VALUES (?,?,?,?,?)`,
  ).run(
    indexText(text),
    docId,
    typeof chunk?.title === 'string' ? chunk.title : '',
    text,
    typeof chunk?.updatedAt === 'string' ? chunk.updatedAt : '',
  )
  return table
}

/**
 * 查这一路。
 *
 * `collections` 由调用方（retrieve 的 ③）给进来，**这一路自己不裁域**。
 * 但它按 collections 逐表查 —— 白名单外的域压根不会被打开，
 * 这是 ③ 那道防线在存储层的样子。
 *
 * 每张表各取 topK，然后合并再截 topK：因为融合只看名次、不看分数，
 * 单表内名次是本域内的真实名次，不会被别域的行挤掉。
 * @param {DatabaseSync} db
 * @param {{ query: string, collections: string[], topK?: number }} spec
 * @returns {{ route: string, status: 'ran'|'ran_empty'|'not_available', hits: object[], reason?: string, skippedOutOfScope: number }}
 *
 * ── 为什么这一路的 skippedOutOfScope 恒为 0 ─────────────────────────
 *
 * 它不是"没统计"，是**结构上不可能有**：本路按 collections 逐表查，
 * 白名单外的域那张表压根没被打开（见 ftsTableFor 的注释）。
 * 域外条目从来没进入本路的视野，所以没有"被挡掉"这回事。
 *
 * 另两路（structured / vector）不一样：它们的候选集是调用方一并给的数组，
 * 里面本来就混着域外条目，必须在循环里挡 —— 那种挡是真发生了，要计数。
 * 三条路都报 0 会掩盖这个差别，所以这里在返回值里明写，不留给读者猜。
 */
export function searchFts(db, spec) {
  const query = typeof spec?.query === 'string' ? spec.query.trim() : ''
  const collections = Array.isArray(spec?.collections)
    ? spec.collections.filter((item) => typeof item === 'string' && item !== '')
    : []
  const topK = Number.isInteger(spec?.topK) && spec.topK > 0 ? spec.topK : 8

  // 三条早退分支都带 skippedOutOfScope: 0 —— 语义见上方 JSDoc（结构上无域外条目）。
  if (!db || typeof db.prepare !== 'function') {
    return {
      route: FTS_ROUTE,
      status: 'not_available',
      hits: [],
      skippedOutOfScope: 0,
      reason: '没有打开 fts5 库',
    }
  }

  const tokens = queryTokens(query)
  const expression = matchExpression(tokens)
  if (expression === '' || collections.length === 0) {
    return { route: FTS_ROUTE, status: 'ran_empty', hits: [], skippedOutOfScope: 0 }
  }

  const collected = []
  let opened = 0
  for (const collection of collections) {
    let table
    try {
      table = ftsTableFor(collection)
    } catch {
      // collection 名不合规：跳过这一域，不把整次检索打死。
      continue
    }
    let rows
    try {
      rows = db.prepare(
        `SELECT doc_id, title, text, body, updated_at, bm25(${table}) AS bm25_score
           FROM ${table}
          WHERE ${table} MATCH ?`,
      ).all(expression)
    } catch {
      // 表还不存在（该域一篇都没写过）或 MATCH 语法错：这一域跳过。
      // 表不存在是**正常状态**，不是故障 —— 域建好了但还没灌数据。
      continue
    }
    opened += 1
    for (const row of rows) {
      collected.push({
        docId: row.doc_id,
        collection,
        title: row.title,
        text: row.text,
        bm25: row.bm25_score,
        cover: coverRatio(tokens, tokenSetOf(row.body)),
        updatedAt: row.updated_at,
      })
    }
  }

  if (opened === 0) {
    return { route: FTS_ROUTE, status: 'ran_empty', hits: [], skippedOutOfScope: 0 }
  }

  // 双键：覆盖率优先，bm25 二级，updated_at 兜底，docId 收尾。
  // 后两键不是为了业务，是为了**定序可复现** —— 前两键都并列时若不定序，
  // 顺序取决于 fts5 内部行序，同一份数据两次跑可能不同，测试会随机红。
  collected.sort((a, b) => {
    if (b.cover !== a.cover) return b.cover - a.cover
    if (a.bm25 !== b.bm25) return a.bm25 - b.bm25
    if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1
    return a.docId < b.docId ? -1 : a.docId > b.docId ? 1 : 0
  })

  const hits = collected.slice(0, topK).map((item) => ({
    docId: item.docId,
    collection: item.collection,
    title: item.title,
    text: item.text,
    route: FTS_ROUTE,
    score: item.cover,
    detail: { coverRatio: item.cover, bm25: item.bm25 },
  }))

  return {
    route: FTS_ROUTE,
    status: hits.length === 0 ? 'ran_empty' : 'ran',
    hits,
    skippedOutOfScope: 0,
  }
}

/**
 * 开一个内存库。
 * 域表按需建（第一次 upsert 时），这里不预建 —— 预建要先知道有哪些域，
 * 而"有哪些域"是 org 数据的事，不该由存储层猜。
 * @returns {DatabaseSync}
 */
export function openMemoryFts() {
  return new DatabaseSync(':memory:')
}

/**
 * 删一篇。续读/重建索引要用。
 * @param {DatabaseSync} db
 * @param {string} collection
 * @param {string} docId
 * @returns {number} 删掉几行（0 或 1）
 */
export function deleteFtsChunk(db, collection, docId) {
  const table = ftsTableFor(collection)
  const result = db.prepare(`DELETE FROM ${table} WHERE doc_id = ?`).run(docId)
  return Number(result?.changes ?? 0)
}
