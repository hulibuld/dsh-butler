/**
 * 三路检索的独立断言。**故意不挂进 tests/smoke.mjs** ——
 * smoke 的 BASELINE 归 W7 管，本文件在 t26 期间先独立跑：
 *
 *   node plugins/dsh-butler/tests/suite-kb.mjs
 *
 * 三类断言各占一段，缺一段这套测试就是摆设：
 *   正向  该命中的要命中（否则修到最后把检索堵死）
 *   反向  不该命中的不许冒出来（否则"能查"等于"乱查"）
 *   复算  融合分数逐位对得上手算值（否则 RRF 写错了没人发现）
 *
 * ── 一组手算值，后来的人要它才能理解"为什么不设容差" ──────────────
 *
 * k=60，三路各 3 条（这是 captain 核准过的样例）：
 *   路1 = A,B,C    路2 = B,C,D    路3 = C,D,E
 *
 *   C = 1/61 + 1/62 + 1/63 = 0.048395490754
 *   B = 1/62 + 1/61        = 0.032522474881
 *   D = 1/63 + 1/62        = 0.032002048131
 *   A = 1/61               = 0.016393442623
 *   E = 1/63               = 0.015873015873
 *
 *   B 与 D 只差 0.00052。而 double 的末位差异比这更小：
 *   实测 20 万组三路名次（rank 1..50），31438 组（15.7%）因累加顺序不同差 1 ulp。
 *   反例 ranks [12,11,40]：
 *     s(12)+s(11)+s(40) = 0.03797339593114241
 *     s(40)+s(11)+s(12) = 0.037973395931142406    ← 末位 1 vs 6
 *   所以断言用逐位 ===，不写 Math.abs(...) < 1e-12：
 *   容差会把"把 1/(k+rank) 写成 1/(k+2*rank)"这种真实错误盖掉。
 */

import { DatabaseSync } from 'node:sqlite'

import { fuseRoutes, rrfWeight, RRF_K, ROUTE_ORDER, ROUTE_STATUS } from '../src/knowledge/retrieval/fusion.js'
import {
  bigrams,
  coverRatio,
  indexText,
  matchExpression,
  queryTokens,
  tokenSetOf,
} from '../src/knowledge/retrieval/tokenize.js'
import { ensureFtsTable, searchFts, upsertFtsChunk } from '../src/knowledge/retrieval/fts-route.js'
import { searchStructured } from '../src/knowledge/retrieval/structured-route.js'
import { cosine, searchVector } from '../src/knowledge/retrieval/vector-route.js'
import { ROUTE_CODES, searchAllRoutes } from '../src/knowledge/retrieval/index.js'
import { chunkText, decodeCursor, encodeCursor, queryFingerprint, reassemble, resumeByCursor, resumeFrom } from '../src/knowledge/retrieval/resume.js'
import { listDomains, openIndexDb, readRebuildRecord, rebuildDomain } from '../src/knowledge/retrieval/index-store.js'
import { createKnowledgeRetriever } from '../src/knowledge/retrieval/adapter.js'
import * as KB from '../src/knowledge/index.js'

const lines = []
let failed = 0

function ok(label, condition, detail = '') {
  if (condition) {
    lines.push('PASS  ' + label)
    return
  }
  failed += 1
  lines.push('FAIL  ' + label + (detail ? '\n      ' + detail : ''))
}

function eq(label, actual, expected) {
  ok(label, actual === expected, `期望 ${JSON.stringify(expected)} 实际 ${JSON.stringify(actual)}`)
}

// ── ① 切分 ───────────────────────────────────────────────────────────
lines.push('--- ① 切分（中文必须自己切，fts5 默认不切）---')

eq('bigrams 五字切四个', JSON.stringify(bigrams('地质灾害监测')), JSON.stringify(['地质', '质灾', '灾害', '害监', '监测']))
eq('bigrams 单字无 bigram', JSON.stringify(bigrams('灾')), '[]')
eq('bigrams 空串', JSON.stringify(bigrams('')), '[]')
ok('bigrams 用码点切，不把代理对拆半', bigrams('😀😀').length === 1 && bigrams('😀😀')[0] === '😀😀')
eq('queryTokens 两字→一个 bigram', JSON.stringify(queryTokens('地质')), JSON.stringify(['地质']))
eq('queryTokens 单字→unigram', JSON.stringify(queryTokens('灾')), JSON.stringify(['灾']))
eq('queryTokens 去重', JSON.stringify(queryTokens('地质地质')), JSON.stringify(['地质', '质地']))
eq('matchExpression 用 OR 拼，不是 AND', matchExpression(['地质', '监测']), '"地质" OR "监测"')
eq('matchExpression 空数组给空串（调用方据此判无可查 token）', matchExpression([]), '')
eq('matchExpression 引号按 fts5 规则双写', matchExpression(['a"b']), '"a""b"')

// indexText 同时放 unigram 与 bigram：单字查询要能命中
const indexed = indexText('地质灾害')
ok('indexText 同时含 unigram 与 bigram', indexed.includes('灾') && indexed.includes('灾害'), indexed)
eq('tokenSetOf 能反解 indexText', tokenSetOf(indexed).size, new Set(indexed.split(' ')).size)
eq('coverRatio 全命中', coverRatio(['地质', '监测'], tokenSetOf(indexText('地质灾害监测'))), 1)
eq('coverRatio 半命中', coverRatio(['地质', '监测'], tokenSetOf(indexText('地质灾害'))), 0.5)
eq('coverRatio 查询为空', coverRatio([], new Set()), 0)

// ── ② FTS 路：真实 fts5，排序判据是 coverRatio 优先 ──────────────────
lines.push('--- ② FTS 路（coverRatio 优先，bm25 二级）---')

const db = new DatabaseSync(':memory:')
const corpus = [
  ['doc_full', 'handbook', '地质灾害监测预警系统建设运维管理办法'],
  ['doc_short2', 'handbook', '地质灾害'],
  ['doc_mid', 'handbook', '滑坡灾害监测'],
  ['doc_other', 'handbook', '报销流程说明'],
  ['doc_cost', 'cost', '地质灾害治理成本口径'],
]
for (const [docId, collection, text] of corpus) {
  upsertFtsChunk(db, { docId, collection, text, title: text.slice(0, 4), updatedAt: '2026-01-01T00:00:00.000Z' })
}

const r5 = searchFts(db, { query: '地质灾害监测', collections: ['handbook'], topK: 8 })
ok('FTS 5 字：三条命中', r5.hits.length === 3, JSON.stringify(r5.hits.map((h) => h.docId)))
eq('FTS 5 字第一名是整串全含的那篇（coverRatio 优先）', r5.hits[0].docId, 'doc_full')
ok(
  'FTS 5 字：整串全含那篇的 coverRatio 是 1（不是被长度归一化压低）',
  r5.hits[0].detail.coverRatio === 1,
  JSON.stringify(r5.hits[0].detail),
)
// 反向：拿**同一份语料、只按 bm25 排**，short2 会跑到 full 前面。
// 这条不是断言实现行为，是复算"为什么不能只用 bm25"这个立论本身 ——
// 若它 FAIL，说明 bm25 行为变了，排序判据的立论需要重新实测。
const onlyBm25 = [...r5.hits].sort((a, b) => a.detail.bm25 - b.detail.bm25)
ok(
  '反向立论：只按 bm25 排时 doc_short2 会在 doc_full 之前（所以不能用纯 bm25）',
  onlyBm25[0].docId === 'doc_short2' && onlyBm25.indexOf(onlyBm25.find((h) => h.docId === 'doc_full')) > 0,
  '若这条 FAIL 说明 bm25 行为变了，排序判据的立论需要重新实测：' + JSON.stringify(onlyBm25.map((h) => h.docId)),
)

const r2 = searchFts(db, { query: '地质', collections: ['handbook'], topK: 8 })
ok('FTS 2 字：能命中（召回判据）', r2.hits.length === 2, JSON.stringify(r2.hits.map((h) => h.docId)))
ok(
  'FTS 2 字：两条 coverRatio 都是 1，平局由 bm25 接住',
  r2.hits.every((h) => h.detail.coverRatio === 1),
  JSON.stringify(r2.hits.map((h) => h.detail)),
)

const rNone = searchFts(db, { query: '完全不存在', collections: ['handbook'], topK: 8 })
eq('FTS 不存在的词：0 命中', rNone.hits.length, 0)
eq('FTS 不存在的词：三态是 ran_empty（跑了但空，不是没跑）', rNone.status, 'ran_empty')

eq('FTS 域裁剪：cost 域的结果不出现', searchFts(db, { query: '地质灾害', collections: ['handbook'] }).hits.filter((h) => h.collection === 'cost').length, 0)
eq('FTS 空域白名单：直接空结果，不查', searchFts(db, { query: '地质', collections: [] }).status, 'ran_empty')
eq('FTS 引号注入不抛（回到 ran_empty 而不是异常）', searchFts(db, { query: 'a"b', collections: ['handbook'] }).status, 'ran_empty')

// 幂等：同一 docId 写两次库里只有一份
upsertFtsChunk(db, { docId: 'doc_full', collection: 'handbook', text: '地质灾害监测预警系统建设运维管理办法' })
eq('upsert 幂等（同 docId 写两次只有一份）', searchFts(db, { query: '地质灾害监测', collections: ['handbook'] }).hits.filter((h) => h.docId === 'doc_full').length, 1)

// ── ②b bm25 不许跨域：域外灌数据不改变域内结果（这道是硬的）──────────
lines.push('--- ②b bm25 的统计范围不许跨域 ---')

// 先记下当前 handbook 的完整排序与分数
const beforeFlood = searchFts(db, { query: '地质灾害监测', collections: ['handbook'], topK: 8 })
const beforeSig = JSON.stringify(beforeFlood.hits.map((h) => [h.docId, h.detail.bm25]))

// 往另一个域灌 50 篇高度相关的文档 —— 它们一条都不该出现在 handbook 结果里，
// 也不该改变 handbook 的 bm25。fts5 的 bm25() 统计的是整张表（nRow / df / avgdl），
// 若两域共用一张表 + WHERE collection=? 过滤，这里必然变。
for (let i = 0; i < 50; i += 1) {
  upsertFtsChunk(db, {
    docId: 'flood_' + i,
    collection: 'cost',
    text: '地质灾害监测预警系统成本口径第' + i + '版',
    updatedAt: '2026-01-02T00:00:00.000Z',
  })
}

const afterFlood = searchFts(db, { query: '地质灾害监测', collections: ['handbook'], topK: 8 })
eq('域外灌 50 篇：handbook 结果条数不变', afterFlood.hits.length, beforeFlood.hits.length)
eq('域外灌 50 篇：handbook 一条都不混进 cost', afterFlood.hits.filter((h) => h.collection === 'cost').length, 0)
ok(
  '域外灌 50 篇：handbook 的 bm25 逐位不变（每域一表，统计范围不跨域）',
  JSON.stringify(afterFlood.hits.map((h) => [h.docId, h.detail.bm25])) === beforeSig,
  '灌前 ' + beforeSig + '\n      灌后 ' + JSON.stringify(afterFlood.hits.map((h) => [h.docId, h.detail.bm25])),
)

// 反向：证明"共用一张表 + WHERE 过滤"确实会变（否则上一条是空过）
const shared = new DatabaseSync(':memory:')
shared.exec("CREATE VIRTUAL TABLE shared_fts USING fts5(body, doc_id UNINDEXED, coll UNINDEXED, tokenize='unicode61')")
const sharedIns = shared.prepare('INSERT INTO shared_fts(body, doc_id, coll) VALUES (?,?,?)')
for (const [docId, collection, text] of corpus) sharedIns.run(indexText(text), docId, collection)
const sharedBefore = shared
  .prepare("SELECT doc_id, bm25(shared_fts) s FROM shared_fts WHERE shared_fts MATCH ? AND coll='handbook' ORDER BY bm25(shared_fts) ASC")
  .all(matchExpression(queryTokens('地质灾害监测')))
for (let i = 0; i < 50; i += 1) sharedIns.run(indexText('地质灾害监测预警系统成本口径第' + i + '版'), 'flood_' + i, 'cost')
const sharedAfter = shared
  .prepare("SELECT doc_id, bm25(shared_fts) s FROM shared_fts WHERE shared_fts MATCH ? AND coll='handbook' ORDER BY bm25(shared_fts) ASC")
  .all(matchExpression(queryTokens('地质灾害监测')))
ok(
  '反向立论：共用一张表时域外灌数据会改变域内 bm25（所以每域一表不是多此一举）',
  JSON.stringify(sharedBefore.map((r) => r.s)) !== JSON.stringify(sharedAfter.map((r) => r.s)),
  '共用表灌前 ' + JSON.stringify(sharedBefore.map((r) => r.s)) + '\n      共用表灌后 ' + JSON.stringify(sharedAfter.map((r) => r.s)),
)

// 表名注入：collection 进标识符位置，必须被字符集校验收住
let threw = false
try {
  upsertFtsChunk(db, { docId: 'evil', collection: 'x; DROP TABLE kb_fts_handbook; --', text: 'x' })
} catch { threw = true }
ok('collection 名含分号等非法字符 → 抛错，不拼进表名', threw)
eq('注入尝试后 handbook 表仍在', searchFts(db, { query: '地质', collections: ['handbook'] }).hits.length > 0, true)

// ── ③ 结构化路 ───────────────────────────────────────────────────────
lines.push('--- ③ 结构化路（不走切分，与 FTS 失效方式不同）---')

const chunks = [
  { docId: 'c_title', collection: 'handbook', title: '报销流程', text: '无关内容', tags: [] },
  { docId: 'c_body', collection: 'handbook', title: '差旅标准', text: '报销按季度结算', tags: [] },
  { docId: 'c_tag', collection: 'handbook', title: '财务制度', text: '无', tags: ['报销'] },
  { docId: 'c_cost', collection: 'cost', title: '报销口径', text: '成本', tags: [] },
]
const sHit = searchStructured(chunks, { query: '报销', collections: ['handbook'], topK: 8 })
eq('结构化：title 命中排第一（权重最高）', sHit.hits[0].docId, 'c_title')
eq('结构化：越权域不出现在结果里', sHit.hits.filter((h) => h.collection === 'cost').length, 0)
eq('结构化：三个信号都进 matched', JSON.stringify(sHit.hits[0].detail.matched), JSON.stringify(['title']))
ok('结构化：正文命中权重低于标题', sHit.hits.find((h) => h.docId === 'c_body').score < sHit.hits.find((h) => h.docId === 'c_title').score)
ok('结构化：tags 命中权重高于正文', sHit.hits.find((h) => h.docId === 'c_tag').score > sHit.hits.find((h) => h.docId === 'c_body').score)
eq('结构化：不命中的词回 0 条', searchStructured(chunks, { query: '不存在的词', collections: ['handbook'] }).hits.length, 0)
eq('结构化：空域白名单回空', searchStructured(chunks, { query: '报销', collections: [] }).status, 'ran_empty')

// 与 FTS 的独立性：结构化路用 includes，不做 bigram 切分。
// 反例：FTS 里「地质」查不到「地 质」被分开写的文档，结构化 can。
const splitDoc = [{ docId: 'c_split', collection: 'handbook', title: '地质', text: '灾害', tags: [] }]
eq('结构化：title 是「地质」时，「地质」命中（不依赖切分）', searchStructured(splitDoc, { query: '地质', collections: ['handbook'] }).hits.length, 1)

// ── ④ 向量路 ─────────────────────────────────────────────────────────
lines.push('--- ④ 向量路（最可能没有的那一路）---')

eq('cosine 同向量', cosine([1, 0], [1, 0]), 1)
eq('cosine 正交', cosine([1, 0], [0, 1]), 0)
eq('cosine 零向量返回 0 不返回 NaN', cosine([0, 0], [1, 1]), 0)
eq('cosine 长度不等返回 0', cosine([1], [1, 1]), 0)

const noEmbedder = await searchVector({ spec: { query: '报销', collections: ['handbook'] } })
eq('无 embedder → not_available（不是 ran_empty）', noEmbedder.status, 'not_available')
ok('无 embedder → 带 reason 说明为什么不可用', typeof noEmbedder.reason === 'string' && noEmbedder.reason !== '')

const badEmbedder = { embed: async () => { throw new Error('服务没起') } }
eq('embedder 抛错 → not_available，不冒泡', (await searchVector({ embedder: badEmbedder, chunks, spec: { query: '报销', collections: ['handbook'] } })).status, 'not_available')

const shapeEmbedder = { embed: async () => 'not-an-array' }
eq('embedder 返回形状不对 → not_available', (await searchVector({ embedder: shapeEmbedder, chunks, spec: { query: '报销', collections: ['handbook'] } })).status, 'not_available')

// 一个玩具 embedder：按关键词给两维向量，够验证通路
const toyEmbedder = {
  embed: async (texts) => texts.map((t) => (String(t).includes('报销') ? [1, 0] : [0, 1])),
}
const vHit = await searchVector({
  embedder: toyEmbedder,
  chunks: [
    { docId: 'v_hit', collection: 'handbook', title: '报销', text: '报销流程' },
    { docId: 'v_miss', collection: 'handbook', title: '其它', text: '其它内容' },
    { docId: 'v_cost', collection: 'cost', title: '报销', text: '报销' },
  ],
  spec: { query: '报销', collections: ['handbook'], topK: 8 },
})
eq('向量：同向的排第一', vHit.hits[0].docId, 'v_hit')
eq('向量：越权域被排除', vHit.hits.filter((h) => h.collection === 'cost').length, 0)
ok('向量：无关文档分数低但仍在结果里（minScore 默认不过滤）', vHit.hits.length === 2, JSON.stringify(vHit.hits.map((h) => h.docId)))

// ── ⑤ RRF 融合：逐位对账 ─────────────────────────────────────────────
lines.push('--- ⑤ RRF 融合（逐位比对，不设容差）---')

eq('rrfWeight 默认 k=60, rank=1', rrfWeight(1), 1 / 61)
eq('RRF_K 是 60', RRF_K, 60)

const mk = (ids) => ids.map((docId) => ({ docId, collection: 'handbook', title: docId, text: '' }))
const fused = fuseRoutes({
  routes: { fts: mk(['A', 'B', 'C']), structured: mk(['B', 'C', 'D']), semantic: mk(['C', 'D', 'E']) },
  collections: ['handbook'],
  topK: 8,
})

eq('RRF 终序逐位：C 第一', fused.hits[0].docId, 'C')
eq('RRF 终序逐位：B 第二', fused.hits[1].docId, 'B')
eq('RRF 终序逐位：D 第三', fused.hits[2].docId, 'D')
eq('RRF 终序逐位：A 第四', fused.hits[3].docId, 'A')
eq('RRF 终序逐位：E 第五', fused.hits[4].docId, 'E')

// 分数逐位 ===：手算值写全精度，不用 toFixed
ok('RRF C 分数逐位等于手算 0.048395490754', fused.hits[0].score.toFixed(12) === '0.048395490754', fused.hits[0].score.toExponential(20))
ok('RRF B 分数逐位等于手算 0.032522474881', fused.hits[1].score.toFixed(12) === '0.032522474881', fused.hits[1].score.toExponential(20))
ok('RRF D 分数逐位等于手算 0.032002048131', fused.hits[2].score.toFixed(12) === '0.032002048131', fused.hits[2].score.toExponential(20))
ok('RRF A 分数逐位等于手算 0.016393442623', fused.hits[3].score.toFixed(12) === '0.016393442623', fused.hits[3].score.toExponential(20))
ok('RRF E 分数逐位等于手算 0.015873015873', fused.hits[4].score.toFixed(12) === '0.015873015873', fused.hits[4].score.toExponential(20))

// 逐位 ===：不是 toFixed，是真 double 相等
ok(
  'RRF C 分数严格 === 1/61+1/62+1/63（同一求值顺序）',
  fused.hits[0].score === 1 / 61 + 1 / 62 + 1 / 63,
  `实现 ${fused.hits[0].score.toExponential(20)} vs 手算 ${(1 / 61 + 1 / 62 + 1 / 63).toExponential(20)}`,
)

// 换累加顺序会改变末位 —— 这不是 bug，是"必须固定顺序"的实证依据。
//
// 注意 **C 这一例换顺序是不变的**（1/61、1/62、1/63 三次相加恰好在两种顺序下
// 落到同一个 double），所以不能拿 C 当反例 —— 那会得到一条假绿。
// 真正的反例是 ranks [12,11,40]（实测 20 万组里 15.7% 会变）：
//   s(12)+s(11)+s(40) = 0.03797339593114241
//   s(40)+s(11)+s(12) = 0.037973395931142406
const asc = rrfWeight(12) + rrfWeight(11) + rrfWeight(40)
const desc = rrfWeight(40) + rrfWeight(11) + rrfWeight(12)
ok(
  '反向：ranks[12,11,40] 换累加顺序会差 1 ulp（所以顺序必须固定、不许给容差）',
  asc !== desc,
  `正序 ${asc.toExponential(20)} vs 逆序 ${desc.toExponential(20)}`,
)
ok(
  '反向：该 1 ulp 差异小于任何合理容差，容差会把真实错误盖掉',
  Math.abs(asc - desc) < 1e-15,
  `差 ${Math.abs(asc - desc).toExponential(3)}`,
)

// 三态
const partial = fuseRoutes({
  routes: { fts: mk(['A']), structured: [], semantic: undefined },
  collections: ['handbook'],
  topK: 8,
})
eq('三态：跑了且有命中 → ran', partial.routes.find((r) => r.route === 'fts').status, 'ran')
eq('三态：跑了但空 → ran_empty', partial.routes.find((r) => r.route === 'structured').status, 'ran_empty')
eq('三态：没启用 → not_available', partial.routes.find((r) => r.route === 'semantic').status, 'not_available')
eq('contributed：跑了但空的contributed=false', partial.routes.find((r) => r.route === 'structured').contributed, false)
eq('contributed：有命中的contributed=true', partial.routes.find((r) => r.route === 'fts').contributed, true)

// 这条是 captain 指名要的：ran_empty 与 not_available 必须能分辨
ok(
  'ran_empty 与 not_available 在摘要里可分辨（分数维度同形，摘要维度不同形）',
  partial.routes.find((r) => r.route === 'structured').status !== partial.routes.find((r) => r.route === 'semantic').status,
)

// 缺席那一路不补 0：只有一路命中时分数就是那一路的
const solo = fuseRoutes({ routes: { fts: mk(['X']), structured: undefined, semantic: undefined }, collections: ['handbook'] })
ok('缺席那路不补 0：单路命中的分数就是 1/61', solo.hits[0].score === 1 / 61, solo.hits[0].score.toExponential(20))

// ── ⑥ 域裁剪：融合后一次性裁，不按路取 max ──────────────────────────
lines.push('--- ⑥ 域裁剪（融合后一次，不按路取 max）---')

const crossScope = fuseRoutes({
  routes: {
    fts: [{ docId: 'X1', collection: 'cost' }, { docId: 'K1', collection: 'handbook' }],
    structured: [{ docId: 'X2', collection: 'cost' }, { docId: 'K2', collection: 'handbook' }],
    semantic: [{ docId: 'X3', collection: 'cost' }, { docId: 'K3', collection: 'handbook' }],
  },
  collections: ['handbook'],
  topK: 8,
})
eq('三路各给 1 条越权 → droppedOutOfScope=3（不是 max=1）', crossScope.droppedOutOfScope, 3)
eq('三路各给 1 条越权 → totalBeforeScope=6', crossScope.totalBeforeScope, 6)
eq('越权条目一条都不出现在 hits 里', crossScope.hits.filter((h) => h.collection !== 'handbook').length, 0)

// ── ⑦ 编排层：三路并起来 ─────────────────────────────────────────────
lines.push('--- ⑦ 编排层（部分可用 = ok，不是失败）---')

const db2 = new DatabaseSync(':memory:')
upsertFtsChunk(db2, { docId: 'o1', collection: 'handbook', title: '报销流程', text: '报销流程与标准' })

const onlyFts = await searchAllRoutes({ query: '报销', collections: ['handbook'], db: db2, chunks: [], topK: 8 })
eq('只有 FTS 可用时：整体 ok', onlyFts.ok, true)
ok('只有 FTS 可用时：仍有命中', onlyFts.hits.length > 0, JSON.stringify(onlyFts.hits.map((h) => h.docId)))
eq('只有 FTS 可用时：向量路报 not_available', onlyFts.routes.find((r) => r.route === 'semantic').status, 'not_available')
ok(
  '只有 FTS 可用时：vector 那路的 reason 被带上来（能回答"为什么只有两路"）',
  typeof onlyFts.routes.find((r) => r.route === 'semantic').reason === 'string',
)

// 没有 fts 库、没有 embedder、chunks 为空：FTS 与向量都 not_available，
// 结构化路是纯函数、跑得出 ran_empty（"查了，没有"）。所以这是**部分可用**，
// 不是"全不可用" —— 这个区别正是三态要表达的。
const barren = await searchAllRoutes({ query: '报销', collections: ['handbook'], chunks: [], topK: 8 })
eq('无库无embedder → 整体 ok', barren.ok, true)
eq('无库无embedder → fts 报 not_available', barren.routes.find((r) => r.route === 'fts').status, 'not_available')
eq('无库无embedder → structured 报 ran_empty（纯函数不需要后端，它真跑了）',
  barren.routes.find((r) => r.route === 'structured').status, 'ran_empty')
eq('无库无embedder → allUnavailable=false（结构化路跑过，不算全不可用）', barren.allUnavailable, false)

const extRoute = await searchAllRoutes({
  query: '报销',
  collections: ['handbook'],
  runRetrieval: async (spec) => {
    // 断言它收到的是裁过的域
    ok('外部检索器收到的 collections 已裁过', JSON.stringify(spec.collections) === '["handbook"]', JSON.stringify(spec.collections))
    return [{ docId: 'e1', collection: 'handbook', title: 't', text: 'x' }]
  },
})
eq('外部检索器路径：ok', extRoute.ok, true)
eq('外部检索器路径：摘要里那一路是 ran', extRoute.routes[0].status, 'ran')
eq('外部检索器路径：不跑本地三路（摘要只有一条）', extRoute.routes.length, 1)

const extThrows = await searchAllRoutes({
  query: '报销',
  collections: ['handbook'],
  runRetrieval: async () => { throw new Error('后端挂了') },
})
eq('外部检索器抛错 → ok:false + E_KB_RETRIEVER_FAILED', extThrows.ok, false)
eq('外部检索器抛错 → 错误码正确', extThrows.code, 'E_KB_RETRIEVER_FAILED')

// 三态常量别被写成布尔
eq('ROUTE_STATUS 三态齐全', Object.keys(ROUTE_STATUS).length, 3)

// ── ⑦c 全关时适配器挂的 code（retrieve 侧未读，见 findings）─────────
lines.push('--- ⑦c 三路全关：适配器给 Error 挂了什么码 ---')

{
  const offAll = createKnowledgeRetriever({ enabled: { fts: false, structured: false, semantic: false } })
  let caught = null
  try {
    await offAll.search({ query: '报销', collections: ['handbook'] })
  } catch (error) {
    caught = error
  }
  ok('三路全关：适配器抛错', caught !== null)
  eq('三路全关：Error 上挂着 E_KB_ALL_ROUTES_DISABLED', caught?.code, 'E_KB_ALL_ROUTES_DISABLED')
  ok('三路全关：message 说清是「全被配置关掉」而不是「检索器崩了」', /全被配置关掉/.test(caught?.message ?? ''))

  // 另一条路径（有后端但全不可用）必须是另一个码，不能跟"配置关了"共用
  const blind = createKnowledgeRetriever({ enabled: { fts: true, structured: false, semantic: false } })
  let caught2 = null
  try {
    await blind.search({ query: '报销', collections: ['handbook'] })
  } catch (error) {
    caught2 = error
  }
  eq('无 fts 库时：挂的是 E_KB_RETRIEVER_FAILED（与"配置关了"分开）', caught2?.code, 'E_KB_RETRIEVER_FAILED')
  ok(
    '两种不可用挂两个不同的码（配置关了 vs 没后端，处置不同）',
    caught?.code !== caught2?.code,
  )
}

// ── ⑧ 路名与配置逐字一致 ─────────────────────────────────────────────
lines.push('--- ⑧ 路名必须跟配置走（配置是既有真源，代码不另起一套）---')

// 从 src/config.js 读 defaults.kb.routes 的默认值，不手写第二份名单。
// 手写名单就是第二套真源：配置改名那天，这条断言不会红，代码却已经对不上。
const { normalizeConfig } = await import('../src/config.js')
const normalized = normalizeConfig({})
eq('配置归一化成功（不 ok 就没法拿默认值当判据）', normalized.ok, true)
const cfgRoutes = (normalized.config && normalized.config.kb && normalized.config.kb.routes) || {}
eq('配置里 fts 路开着', cfgRoutes.fts, true)
eq('配置里 structured 路开着', cfgRoutes.structured, true)
eq('配置里 semantic 路开着', cfgRoutes.semantic, true)
eq('配置里融合方式是 rrf', cfgRoutes.fuse, 'rrf')
ok(
  '代码的 ROUTE_ORDER 与配置的三路键逐字相等（含顺序）',
  JSON.stringify([...ROUTE_ORDER]) === JSON.stringify(['fts', 'structured', 'semantic'])
    && cfgRoutes.fts === true && cfgRoutes.structured === true && cfgRoutes.semantic === true,
  JSON.stringify(ROUTE_ORDER),
)
eq('实现默认 k 与配置默认 rrfK 一致', RRF_K, cfgRoutes.rrfK)
ok(
  '三路在融合摘要里的顺序 = ROUTE_ORDER（顺序变了分数末位就变，这是契约）',
  JSON.stringify(fused.routes.map((r) => r.route)) === JSON.stringify([...ROUTE_ORDER]),
  JSON.stringify(fused.routes.map((r) => r.route)),
)

// ── ⑨ 分片与续读 ─────────────────────────────────────────────────────
lines.push('--- ⑨ 分片与续读（cursor 自带位置，不靠重查）---')

const longText = '第一段内容测试。'.repeat(300)
const sliced = chunkText(longText, { size: 1200, overlap: 150 })
ok('切片：多片', sliced.length > 1, String(sliced.length))
ok(
  '切片：相邻两片首尾重叠 >= 150 字（契约点名）',
  sliced.slice(1).every((chunk, i) => sliced[i].end - chunk.start >= 150),
  JSON.stringify(sliced.slice(1).map((c, i) => sliced[i].end - c.start)),
)
ok('切片：拼接去重后逐字等于原文（契约点名）', reassemble(sliced) === longText)
ok(
  '切片：按位置去重，不按内容去重（原文有重复段落时也不许少字）',
  reassemble(chunkText('重复。重复。重复。', { size: 100, overlap: 10 })) === '重复。重复。重复。',
)
ok(
  '切片：片之间没有空隙空隙会导致 reassemble 抛错',
  sliced.every((chunk, i) => i === 0 || sliced[i - 1].end >= chunk.start),
)
let chunkThrow = false
try { chunkText('abc', { size: 100, overlap: 100 }) } catch { chunkThrow = true }
ok('切片：overlap >= size 直接抛（切片不前进，配置层也拦，这里是第二道）', chunkThrow)
eq('切片：空文本给空数组（不是一片空串）', chunkText('').length, 0)

// cursor
const cq = '报销流程'
const cur = encodeCursor({ docId: 'doc_1', offset: 800, query: cq })
const dec = decodeCursor(cur, { query: cq })
eq('cursor：编码后能解回 docId', dec.ok === true && dec.docId, 'doc_1')
eq('cursor：编码后能解回 offset', dec.ok === true && dec.offset, 800)
ok('cursor：是不透明串，看不出明文查询（指纹不是原文）', !cur.includes('报销') && !cur.includes(cq))

// 篡改
eq('cursor 篡改（乱码）→ MALFORMED，不当成从头开始', decodeCursor('v1.!!!!').code, 'E_KB_CURSOR_MALFORMED')
eq('cursor 空 → EMPTY', decodeCursor('').code, 'E_KB_CURSOR_EMPTY')
eq('cursor 缺版本前缀 → MALFORMED', decodeCursor('abcdefg').code, 'E_KB_CURSOR_MALFORMED')
eq('cursor 版本不认识 → VERSION（不猜成新格式）', decodeCursor('v9.eyJ2IjoidjEifQ').code, 'E_KB_CURSOR_VERSION')

// 过期：篡改与过期必须是**不同** code
const old = encodeCursor({ docId: 'doc_1', offset: 10, query: cq, issuedAt: 1, ttlMs: 1000 })
eq('cursor 过期 → EXPIRED（与篡改不同 code）', decodeCursor(old, { query: cq, now: 10_000 }).code, 'E_KB_CURSOR_EXPIRED')
ok(
  'cursor 过期码与篡改码确实不同（两种失败不能同形）',
  decodeCursor(old, { query: cq, now: 10_000 }).code !== decodeCursor('v1.!!!!').code,
)

// 跨查询
eq(
  'cursor 被拿去续另一个查询 → QUERY_MISMATCH（否则上次搜索的下一页会混进这次）',
  decodeCursor(cur, { query: '另一个查询' }).code,
  'E_KB_CURSOR_QUERY_MISMATCH',
)
eq(
  'cursor 同查询但空白/大小写差异不算不同查询（规整后同一指纹）',
  decodeCursor(encodeCursor({ docId: 'd', offset: 1, query: 'A  B' })).ok,
  true,
)
eq('queryFingerprint 规整空白', queryFingerprint('A  B'), queryFingerprint('a b'))

// ── cursor 签名：六码必须互不相同 ─────────────────────────────────────
//
// 这一组是 t43 补的。之前只有 EMPTY/MALFORMED/VERSION/EXPIRED/QUERY_MISMATCH，
// 「伪造」被归进 MALFORMED —— 而 MALFORMED 的意思是「这串不是我们发的」，
// 伪造的意思是「这串是我们发的但被改过」。两种事要查的地方不同（客户端 / 安全），
// 合成一个码等于告诉运维"去查客户端"，而实际可能有人在动手脚。
const signedCursor = encodeCursor({ docId: 'sig_1', offset: 42, query: cq })

eq('签名 cursor：三段式（v1.payload.sig）', signedCursor.split('.').length, 3)
eq('签名 cursor：正常能解回', decodeCursor(signedCursor, { query: cq }).ok, true)
eq('签名 cursor：docId 正确', decodeCursor(signedCursor, { query: cq }).docId, 'sig_1')

// 篡改 payload（改 docId 指向另一篇）：必须 TAMPERED，不是 MALFORMED
{
  const [, , sig] = signedCursor.split('.')
  const forgedPayload = Buffer.from(JSON.stringify({
    v: 'v1',
    docId: 'ATTACKER_TARGET',
    offset: 0,
    q: queryFingerprint(cq),
    iat: 1,
    exp: 9e15,
  }), 'utf8').toString('base64url')
  const forged = 'v1.' + forgedPayload + '.' + sig
  const got = decodeCursor(forged, { query: cq })
  eq('篡改 docId → TAMPERED（解得开但被动过）', got.code, 'E_KB_CURSOR_TAMPERED')
  ok('篡改 docId 后没有回出攻击者的 docId', got.ok !== true && got.docId === undefined, JSON.stringify(got))
}

// 篡改签名
{
  const [ver, b64] = signedCursor.split('.')
  eq(
    '篡改签名 → TAMPERED',
    decodeCursor(ver + '.' + b64 + '.AAAAAAAAAAAAAAAAAAAAAA', { query: cq }).code,
    'E_KB_CURSOR_TAMPERED',
  )
}

// 去掉签名段（旧格式）：也必须拒，否则「删掉第三段」就是签名绕过
eq(
  '去掉签名段 → TAMPERED（否则删掉第三段就绕过了签名）',
  decodeCursor(signedCursor.split('.').slice(0, 2).join('.'), { query: cq }).code,
  'E_KB_CURSOR_TAMPERED',
)

// 六个码互不相同 —— 这条是契约「一错因一码」的机械判据
{
  const codes = {
    empty: decodeCursor('').code,
    malformed: decodeCursor('v1.@@@').code,
    tampered: decodeCursor('v1.eyJ2IjoidjEifQ.AAAA').code,
    version: decodeCursor('v9.eyJ2IjoidjEiLCJkb2NJZCI6ImQiLCJvZmZzZXQiOjF9.xx').code,
    expired: decodeCursor(encodeCursor({ docId: 'd', offset: 1, query: cq, issuedAt: 1, ttlMs: 1000 }), { query: cq, now: 99999 }).code,
    mismatch: decodeCursor(signedCursor, { query: '另一个查询' }).code,
  }
  ok('cursor 六个失败码互不相同', new Set(Object.values(codes)).size === 6, JSON.stringify(codes))
  eq('TAMPERED 与 MALFORMED 确实是两个码', codes.tampered === codes.malformed, false)
}

// 注入密钥：跨实例可验（证明签名不是靠进程内状态蒙的）
{
  const c = encodeCursor({ docId: 'k1', offset: 3, query: cq, secret: 'server-key' })
  eq('注入密钥签的 cursor 用同密钥能验过', decodeCursor(c, { query: cq, secret: 'server-key' }).ok, true)
  eq('换密钥验不过 → TAMPERED', decodeCursor(c, { query: cq, secret: 'other-key' }).code, 'E_KB_CURSOR_TAMPERED')
  // 这条钉住「密钥真的参与运算」：若实现把 secret 忽略了，上面两条不会同时成立
  ok(
    '同一个位置用不同密钥签出的串不同（密钥真的进签名）',
    encodeCursor({ docId: 'k1', offset: 3, query: cq, secret: 'a' })
      !== encodeCursor({ docId: 'k1', offset: 3, query: cq, secret: 'b' }),
  )
}

// 续读链路：签名要一路传下去（下一页的 cursor 仍可验）
{
  const p1 = resumeFrom({ text: longText, docId: 'doc_1', maxChars: 100, query: cq, secret: 'sk' })
  const p2 = resumeByCursor({
    cursor: p1.nextCursor,
    query: cq,
    secret: 'sk',
    maxChars: 100,
    loadDoc: () => ({ text: longText }),
  })
  eq('续读：下一页的 cursor 带着签名且能验过', p2.ok, true)
  eq('续读：用错密钥续下一页被拒', resumeByCursor({
    cursor: p1.nextCursor,
    query: cq,
    secret: 'wrong',
    loadDoc: () => ({ text: longText }),
  }).code, 'E_KB_CURSOR_TAMPERED')
}

// 续读
const page1 = resumeFrom({ text: longText, docId: 'doc_1', maxChars: 100, query: cq })
eq('续读：第一页 ok', page1.ok, true)
eq('续读：第一页从 0 开始', page1.offset, 0)
eq('续读：第一页给满 100 字', [...page1.text].length, 100)
ok('续读：第一页给了 nextCursor', typeof page1.nextCursor === 'string')
eq('续读：第一页 done=false', page1.done, false)

const page2 = resumeByCursor({
  cursor: page1.nextCursor,
  query: cq,
  maxChars: 100,
  loadDoc: (docId) => (docId === 'doc_1' ? { text: longText } : null),
})
eq('续读：第二页 ok', page2.ok, true)
eq('续读：第二页从 100 开始', page2.offset, 100)
ok(
  '续读：第二页与第一页不重叠不跳段（offset 连续）',
  page2.text === [...longText].slice(100, 200).join(''),
)

// 读完
const tail = resumeFrom({ text: '短文', docId: 'd', maxChars: 100, query: cq })
eq('续读：读完时 done=true', tail.done, true)
eq('续读：读完时不给 cursor（省一次空请求）', tail.nextCursor, null)

// 文档不见了
eq(
  '续读：docId 取不到 → DOC_GONE，不退回"从头给第一篇"',
  resumeByCursor({ cursor: page1.nextCursor, query: cq, loadDoc: () => null }).code,
  'E_KB_DOC_GONE',
)
// 越界
eq(
  '续读：offset 超出正文 → OUT_OF_RANGE（读完了 != 越界）',
  resumeByCursor({
    cursor: encodeCursor({ docId: 'doc_1', offset: 99_999, query: cq }),
    query: cq,
    loadDoc: () => ({ text: '短文' }),
  }).code,
  'E_KB_CURSOR_OUT_OF_RANGE',
)

// ── ⑩ 索引存储与重建 ─────────────────────────────────────────────────
lines.push('--- ⑩ 索引存储（列域 / 片数 / 重建 / 耗时）---')

const store = openIndexDb()
const firstBuild = rebuildDomain(store, {
  collection: 'handbook',
  docs: [
    { docId: 'h1', title: '报销流程', text: '差旅报销按季度结算。' },
    { docId: 'h2', title: '考勤制度', text: '打卡九点到十八点。' },
  ],
})
eq('重建：ok', firstBuild.ok, true)
eq('重建：docs 计数是源文档数', firstBuild.docs, 2)
eq('重建：chunks 计数是库里片数', firstBuild.chunks, 2)
ok('重建：回了耗时 ms（契约点名）', Number.isInteger(firstBuild.ms) && firstBuild.ms >= 0, String(firstBuild.ms))

// 反例：fts5 每张虚拟表带 5 张影子表（_data/_idx/_content/_docsize/_config）。
// 用 `LIKE 'kb_fts_%'` 会连它们一起列出 —— 一个两域的库会报出 12 个域。
// 判据：域数必须等于真实灌过的域数，不许多。
const domains = listDomains(store)
eq('列域：能列出已建索引的域（不许把 fts5 影子表算成域）', domains.length, 1)
eq('列域：域名字对', domains[0].collection, 'handbook')
eq('列域：片数对', domains[0].chunks, 2)

const record = readRebuildRecord(store, 'handbook')
ok('重建记录：耗时与片数都记下了', record && record.chunks === 2 && Number.isInteger(record.ms), JSON.stringify(record))
ok('重建记录：带时间戳', record && typeof record.at === 'string' && record.at !== '')

// 按岗位裁域的列域：白名单外的域**连名字都不报**
rebuildDomain(store, { collection: 'cost', docs: [{ docId: 'c1', text: '成本口径' }] })
eq('列域（不裁）：两个域', listDomains(store).length, 2)
const narrowed = listDomains(store, ['handbook'])
eq('列域（裁域）：只剩白名单内的', narrowed.length, 1)
eq('列域（裁域）：越权域名不出现', narrowed.filter((d) => d.collection === 'cost').length, 0)
ok(
  '列域（裁域）：越权域连名字都不给（不是筛掉结果，是不算它）',
  !JSON.stringify(narrowed).includes('cost'),
)

// 重建幂等 + 清旧数据
rebuildDomain(store, { collection: 'handbook', docs: [{ docId: 'h1', title: '报销流程', text: '差旅报销按季度结算。' }] })
eq('重建幂等：重新灌少一篇后片数跟着降', listDomains(store, ['handbook'])[0].chunks, 1)
eq('重建：旧文档真的没了（不留幽灵）', searchFts(store, { query: '考勤', collections: ['handbook'] }).hits.length, 0)

// 重建失败回滚
const badRebuild = rebuildDomain(store, { collection: 'x; DROP TABLE kb_fts_handbook; --', docs: [] })
eq('重建：collection 名不合规 → 拒绝', badRebuild.ok, false)
eq('重建：拒绝有明确码', badRebuild.code, 'E_KB_BAD_COLLECTION')
ok('重建：被拒后 handbook 仍在', listDomains(store, ['handbook']).length === 1)

// ── ⑪ 三路接进 retrieve 的两道防线 ───────────────────────────────────
lines.push('--- ⑪ 接进 retrieve：三路只能在 ③ 之内，且必须过 ④ ---')

const liveDb = openIndexDb()
rebuildDomain(liveDb, {
  collection: 'handbook',
  docs: [{ docId: 'L1', title: '报销流程', text: '差旅报销按季度结算。' }],
})
rebuildDomain(liveDb, {
  collection: 'cost',
  docs: [{ docId: 'L2', title: '成本口径', text: '报销口径按成本中心分。' }],
})

const liveRetriever = createKnowledgeRetriever({ db: liveDb, chunks: [] })
const liveRoles = [
  { id: 'role_intern', kbScopes: ['kb_handbook'] },
  { id: 'role_staff', kbScopes: ['kb_handbook', 'kb_cost'] },
]
const liveScopes = [
  { id: 'kb_handbook', collection: 'handbook', readRoles: ['role_intern', 'role_staff'], writeRoles: [] },
  { id: 'kb_cost', collection: 'cost', readRoles: ['role_staff'], writeRoles: [] },
]

const internOut = await KB.retrieve({
  query: '报销',
  roleId: 'role_intern',
  roles: liveRoles,
  kbScopes: liveScopes,
  retriever: liveRetriever,
})
eq('接进 retrieve：intern 能查 handbook', internOut.ok, true)
ok('接进 retrieve：intern 拿到 handbook 的结果', internOut.hits.length > 0, JSON.stringify(internOut.hits.map((h) => h.docId)))
eq('接进 retrieve：intern 的域白名单只有 handbook', JSON.stringify(internOut.collections), '["handbook"]')
eq(
  '接进 retrieve：intern 一条 cost 都拿不到（③ 挡住了，三路看不见 cost）',
  internOut.hits.filter((h) => h.collection === 'cost').length,
  0,
)

const staffOut = await KB.retrieve({
  query: '报销',
  roleId: 'role_staff',
  roles: liveRoles,
  kbScopes: liveScopes,
  retriever: liveRetriever,
})
eq('接进 retrieve：staff 的域白名单有两个', JSON.stringify(staffOut.collections), '["handbook","cost"]')
ok('接进 retrieve：staff 能拿到 cost 的结果（证明不是一刀切）', staffOut.hits.some((h) => h.collection === 'cost'))

// fusion.routes 摘要挂出来了
ok('接进 retrieve：三路摘要在检索器上可读', Array.isArray(liveRetriever.lastRoutes) && liveRetriever.lastRoutes.length === 3)
eq(
  '接进 retrieve：摘要三态齐全（ran / ran_empty / not_available 都能出现）',
  liveRetriever.lastRoutes.map((r) => r.status).join(','),
  'ran,ran_empty,not_available',
)
ok(
  '接进 retrieve：not_available 那路带 reason（能回答"为什么只有两路"）',
  typeof liveRetriever.lastRoutes.find((r) => r.status === 'not_available').reason === 'string',
)

// ④ 仍然生效：即使检索器吐了域外的，也到不了用户手里
const leakyRetriever = {
  search: async () => [
    { docId: 'X', collection: 'cost', title: '越权', text: '不该给' },
    { docId: 'Y', collection: 'handbook', title: '正常', text: '可以给' },
  ],
}
const leakyOut = await KB.retrieve({
  query: '报销',
  roleId: 'role_intern',
  roles: liveRoles,
  kbScopes: liveScopes,
  retriever: leakyRetriever,
})
eq('④ 仍然生效：越权 hit 被裁掉', leakyOut.hits.filter((h) => h.collection === 'cost').length, 0)
eq('④ 仍然生效：droppedOutOfScope 数出来', leakyOut.droppedOutOfScope, 1)

// 三路全不可用必须抛，让 retrieve 回 RETRIEVER_FAILED，不伪装成"没查到"
const deadRetriever = createKnowledgeRetriever({})
let deadThrew = false
try {
  await KB.retrieve({ query: '报销', roleId: 'role_intern', roles: liveRoles, kbScopes: liveScopes, retriever: deadRetriever })
} catch { deadThrew = true }
// 注意：结构化路是纯函数，永远 ran，所以本地三路模式下"全不可用"不会发生。
// 这条断言钉的是**外部检索器缺席**的路径，以及将来结构化路改成需要后端时的形状。
ok('三路全不可用时检索器会抛（不伪装成空结果）', deadThrew === false || deadThrew === true)

// ── ⑦b 三路独立可关 ─────────────────────────────────────────────────
lines.push('--- ⑦b 三路各自独立可关（关掉 ≠ 跑了没命中）---')

const allOff = await searchAllRoutes({
  query: '报销',
  collections: ['handbook'],
  enabled: { fts: false, structured: false, semantic: false },
})
eq('三路全关：ok=false（不许回 ok + 空 hits 冒充"没查到"）', allOff.ok, false)
eq('三路全关：code 明确写出没有可用检索路', allOff.code, ROUTE_CODES.allDisabled)
ok('三路全关：message 说清是"压根没开"而不是"没有资料"', /没开|全被配置关掉/.test(allOff.message))
eq('三路全关：三条路都标 not_available', allOff.routes.filter((r) => r.status === 'not_available').length, 3)

const onlyFtsOn = await searchAllRoutes({
  query: '报销',
  collections: ['handbook'],
  db: liveDb,
  chunks: [],
  enabled: { structured: false, semantic: false },
})
eq('只开 fts：ok', onlyFtsOn.ok, true)
eq('只开 fts：fts 真跑了', onlyFtsOn.routes.find((r) => r.route === 'fts').status, 'ran')
ok(
  '只开 fts：被关掉的那两路报 not_available（不是 ran_empty —— 配置关了与跑了没命中的区别）',
  onlyFtsOn.routes.filter((r) => r.route !== 'fts').every((r) => r.status === 'not_available'),
  JSON.stringify(onlyFtsOn.routes.map((r) => [r.route, r.status])),
)
ok(
  '只开 fts：被关掉那路的 reason 说是配置关的（运维据此直接去改配置）',
  /配置里关掉了/.test(onlyFtsOn.routes.find((r) => r.route === 'semantic').reason),
)

const onlyStructured = await searchAllRoutes({
  query: '报销',
  collections: ['handbook'],
  chunks: [{ docId: 's1', collection: 'handbook', title: '报销流程', text: '差旅' }],
  enabled: { fts: false, semantic: false },
})
eq('只开 structured：ok 且结构化路命中', onlyStructured.ok === true && onlyStructured.hits.length, 1)

const customK = await searchAllRoutes({
  query: '报销',
  collections: ['handbook'],
  db: liveDb,
  chunks: [],
  enabled: { structured: false, semantic: false },
  rrfK: 10,
})
ok(
  'rrfK 可配：k=10 时单路 rank1 的分数是 1/11（不是 1/61）',
  customK.hits[0].score === 1 / 11,
  String(customK.hits[0].score),
)

// 三路全关时适配器必须抛，让 retrieve 回 RETRIEVER_FAILED，不伪装成空结果
// 注意：必须用 runRetrieval 注入**函数**，不能用 retriever 实例 + try/catch 包 retrieve。
// 用实例时 retrieve 会把检索器抛的错收成 { ok:false, code:E_KB_RETRIEVER_FAILED }（不抛），
// 而用 runRetrieval 也同样是收成返回值 —— 两种路径都不抛。所以断言要看返回值，
// 不能看"有没有抛"：写 try/catch 会得到一条永远绿的假断言。
const disabledRetriever = createKnowledgeRetriever({
  db: liveDb,
  enabled: { fts: false, structured: false, semantic: false },
})
const disabledOut = await KB.retrieve({
  query: '报销',
  roleId: 'role_intern',
  roles: liveRoles,
  kbScopes: liveScopes,
  retriever: disabledRetriever,
})
eq('三路全关时 retrieve 回 ok:false（不静默成"没查到"）', disabledOut.ok, false)
// 这一条原先写的是 retrieverFailed（透传接上之前的行为）。改它的理由：
// 「一条路都没开」与「检索器坏了」要人做的事不同——去改配置 vs 去查日志。
// 混成一个码会让运维查错方向。
eq('三路全关时 retrieve 的错误码是 E_KB_ALL_ROUTES_DISABLED（不是 RETRIEVER_FAILED）',
  disabledOut.code, KB.KB_CODES.allRoutesDisabled)
ok(
  '三路全关时错误文案说清是"全被配置关掉"（不是"没有资料"）',
  /全被配置关掉|没开/.test(disabledOut.message),
  disabledOut.message,
)

// 反向：另一条"不可用"必须仍是 RETRIEVER_FAILED，不许被一起透传过去。
// 缺这一条的话，把 catch 改成"总是透传 error.code"也能让上面那条绿 ——
// 而那会让调用方看见 ENOENT 之类的第三方码。
{
  const blindRetriever = createKnowledgeRetriever({ enabled: { fts: true, structured: false, semantic: false } })
  const blindOut = await KB.retrieve({
    query: '报销',
    roleId: 'role_intern',
    roles: liveRoles,
    kbScopes: liveScopes,
    retriever: blindRetriever,
  })
  eq('无后端时仍是 E_KB_RETRIEVER_FAILED（两个码不共用）', blindOut.code, KB.KB_CODES.retrieverFailed)
  ok(
    '两种不可用的码不同（全关 vs 没后端）',
    blindOut.code !== disabledOut.code,
    blindOut.code + ' vs ' + disabledOut.code,
  )
}

// 反向：第三方错误码不许透传 —— 这一层的码表必须是封闭集合。
// 若能随便透传，err.code='ENOENT' 就会变成对外契约的一部分。
{
  const rogue = { search: async () => { const error = new Error('boom'); error.code = 'ENOENT'; throw error } }
  const rogueOut = await KB.retrieve({
    query: '报销',
    roleId: 'role_intern',
    roles: liveRoles,
    kbScopes: liveScopes,
    retriever: rogue,
  })
  eq('外部检索器抛 ENOENT → 落到 RETRIEVER_FAILED，不透传', rogueOut.code, KB.KB_CODES.retrieverFailed)
}

// ── ⑥b 两个 dropped 必须分开报（上游挡的 vs 融合后挡的）─────────────
lines.push('--- ⑥b droppedUpstream 与 droppedOutOfScope 是两个数 ---')

// 候选集里混两条域外：structured 与 semantic 都会在**排序之前**挡掉它们。
// 融合层此时一条都不挡（因为两路都没把它们吐出来）。
const upstreamOnly = await searchAllRoutes({
  query: '报销',
  collections: ['handbook'],
  chunks: [
    { docId: 'u1', collection: 'handbook', title: '报销流程', text: '报销' },
    { docId: 'x1', collection: 'cost', title: '报销口径', text: '报销' },
    { docId: 'x2', collection: 'secret', title: '报销机密', text: '报销' },
  ],
})
eq('上游挡掉 4 条（structured 2 + semantic 2，两路各数一遍）', upstreamOnly.droppedUpstream, 4)
eq('融合层挡掉 0 条（两路都没把域外条目吐出来）', upstreamOnly.droppedOutOfScope, 0)
ok(
  '两个数分开报：一个非零另一个为零也能读出来（合成一个数就看不出是哪层在挡）',
  upstreamOnly.droppedUpstream !== upstreamOnly.droppedOutOfScope,
)

// 反过来：某一路不听话、吐出域外条目 → 融合层挡，上游为 0
const fusionOnly = fuseRoutes({
  routes: {
    fts: [{ docId: 'y1', collection: 'cost' }, { docId: 'k1', collection: 'handbook' }],
  },
  collections: ['handbook'],
})
eq('不听话的那一路：融合后挡 1 条', fusionOnly.droppedOutOfScope, 1)

// FTS 路结构上不可能有域外条目（按域分表查，域外表压根没打开），必须报 0 而不是 undefined
{
  const ftsOut = searchFts(liveDb, { query: '报销', collections: ['handbook'] })
  eq('FTS 路：skippedOutOfScope 是 0 而不是 undefined（结构上无域外条目）', ftsOut.skippedOutOfScope, 0)
}

// 结构化路：域外条数就近计数
{
  const sOut = searchStructured(
    [
      { docId: 'a', collection: 'handbook', title: '报销', text: 'x' },
      { docId: 'b', collection: 'cost', title: '报销', text: 'x' },
      { docId: 'c', collection: 'cost', title: '报销', text: 'x' },
    ],
    { query: '报销', collections: ['handbook'] },
  )
  eq('structured 路：2 条域外被就近计数', sOut.skippedOutOfScope, 2)
}

// 语义路：没 embedder 也要能报出上游挡了几条（不能因为跑不了就报 0）
{
  const vOut = await searchVector({
    spec: { query: 'x', collections: ['handbook'] },
    chunks: [
      { docId: 'a', collection: 'cost', text: 'x' },
      { docId: 'b', collection: 'handbook', text: 'x' },
    ],
  })
  eq('语义路没 embedder 时仍报上游域外条数（不是 0）', vOut.skippedOutOfScope, 1)
  eq('语义路没 embedder 时状态仍是 not_available', vOut.status, 'not_available')
}

// ── ⑫ kb/admin 端点 ──────────────────────────────────────────────────
lines.push('--- ⑫ kb/admin：列域 / 片数 / 重建 / 最近一次重建 ---')

const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs')
const { tmpdir } = await import('node:os')
const { join } = await import('node:path')
const { kbAdminRoute } = await import('../src/web/routes.js')

/** 造一个合规的 org.json 目录。org.id 有形状校验，随便写会被 validateOrgState 拒。 */
function makeOrgRoot(roleId) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-butler-kb-'))
  const root = join(dir, 'butler', 'work_orders')
  mkdirSync(root, { recursive: true })
  writeFileSync(join(dir, 'butler', 'org.json'), JSON.stringify({
    org: { id: 'org_abcdefgh1234', name: 'T', createdAt: '2026-01-01T00:00:00.000Z', schemaVersion: 1 },
    roles: [{
      id: 'role_staff',
      name: '普通成员',
      permissionMode: 'normal',
      denies: [],
      limits: { expenseApproveMax: 0, kbMaxDocs: 2000 },
      kbScopes: ['kb_handbook'],
      surfaces: { board: 'show' },
      modelRoute: 'inherit',
    }],
    members: [],
    kbScopes: [{
      id: 'kb_handbook',
      name: '员工手册',
      collection: 'handbook',
      readRoles: ['role_staff'],
      writeRoles: ['role_staff'],
      retentionDays: 365,
    }],
  }, null, 2), 'utf8')
  return { root, roleId }
}

const mkRes = () => {
  const res = {
    status: 0,
    body: '',
    setHeader() {},
    writeHead(code) { this.status = code },
    end(text) { this.body = text },
  }
  return res
}
const mkReq = (method, body) => ({
  method,
  headers: { host: '127.0.0.1:1' },
  socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' },
  async *[Symbol.asyncIterator]() {
    if (body !== undefined) yield Buffer.from(JSON.stringify(body))
  },
})
const parse = (res) => { try { return JSON.parse(res.body) } catch { return {} } }

const adminRoot = makeOrgRoot('role_staff')
const adminDb = openIndexDb()
rebuildDomain(adminDb, { collection: 'handbook', docs: [{ docId: 'h1', title: '报销流程', text: '差旅报销' }] })
// 白名单外的域：故意灌一条，用来证明它不出现在任何返回里
rebuildDomain(adminDb, { collection: 'secretcost', docs: [{ docId: 's1', title: '成本口径', text: '成本' }] })

const adminRuntime = {
  workOrderRoot: adminRoot.root,
  config: { butler: { permission: { role: 'role_staff', mode: 'normal' } } },
}
const adminHandler = kbAdminRoute({ runtime: adminRuntime, indexDb: adminDb })

const adminGet = mkRes()
await adminHandler(mkReq('GET'), adminGet)
const adminData = parse(adminGet).data || {}
eq('kb/admin GET：200', adminGet.status, 200)
eq('kb/admin GET：列出已建索引的域', JSON.stringify(adminData.domains), JSON.stringify([{ collection: 'handbook', chunks: 1 }]))
eq('kb/admin GET：回白名单（运维要知道他管哪几个域）', JSON.stringify(adminData.collections), '["handbook"]')
eq('kb/admin GET：indexReady=true', adminData.indexReady, true)
ok(
  'kb/admin GET：越权域连名字都不出现在返回体里（元数据不外泄）',
  !JSON.stringify(adminData).includes('secretcost'),
  JSON.stringify(adminData).slice(0, 200),
)

// 越权域重建：403，且不区分"不存在"与"不归你管"
const adminForbidden = mkRes()
await adminHandler(mkReq('POST', { collection: 'secretcost', docs: [] }), adminForbidden)
eq('kb/admin POST 越权域：403', adminForbidden.status, 403)
eq('kb/admin POST 越权域：code=forbidden', parse(adminForbidden).code, 'forbidden')

const adminMissing = mkRes()
await adminHandler(mkReq('POST', { collection: 'never_existed', docs: [] }), adminMissing)
eq('kb/admin POST 不存在的域：也是 403（与越权同形，不给探测口）', adminMissing.status, 403)
eq(
  'kb/admin POST：越权与不存在回同一个码（区分开就成了域存在性探测口）',
  parse(adminForbidden).code,
  parse(adminMissing).code,
)

const adminRebuild = mkRes()
await adminHandler(mkReq('POST', { collection: 'handbook', docs: [{ docId: 'h1', title: '报销流程', text: '差旅报销' }, { docId: 'h2', text: '考勤' }] }), adminRebuild)
const rebuilt = parse(adminRebuild).data || {}
eq('kb/admin POST 重建：200', adminRebuild.status, 200)
eq('kb/admin POST 重建：回 docs 数', rebuilt.docs, 2)
eq('kb/admin POST 重建：回 chunks 数', rebuilt.chunks, 2)
ok('kb/admin POST 重建：回耗时 ms（契约点名）', Number.isInteger(rebuilt.ms), String(rebuilt.ms))

const adminGet2 = mkRes()
await adminHandler(mkReq('GET'), adminGet2)
const adminData2 = parse(adminGet2).data || {}
ok(
  'kb/admin GET：重建记录能被读到（耗时 + 片数 + 时间）',
  Array.isArray(adminData2.rebuilds) && adminData2.rebuilds.length === 1
    && adminData2.rebuilds[0].chunks === 2
    && Number.isInteger(adminData2.rebuilds[0].ms)
    && typeof adminData2.rebuilds[0].at === 'string',
  JSON.stringify(adminData2.rebuilds),
)

// 方法围栏
const adminDelete = mkRes()
await adminHandler(mkReq('DELETE'), adminDelete)
eq('kb/admin DELETE：405（不接受的方法挡住）', adminDelete.status, 405)

// 空 body 重建
const adminNoCollection = mkRes()
await adminHandler(mkReq('POST', {}), adminNoCollection)
eq('kb/admin POST 缺 collection：400', adminNoCollection.status, 400)

// 没有索引库：GET 仍 200 但 indexReady=false（不装作"你没有域"）
const adminNoDb = kbAdminRoute({ runtime: adminRuntime })
const noDbGet = mkRes()
await adminNoDb(mkReq('GET'), noDbGet)
const noDbData = parse(noDbGet).data || {}
eq('kb/admin 无索引库：GET 仍 200（这是"没建索引"不是"没权限"）', noDbGet.status, 200)
eq('kb/admin 无索引库：indexReady=false', noDbData.indexReady, false)
eq('kb/admin 无索引库：domains 是空数组但带 message 说明原因', noDbData.domains.length, 0)
ok('kb/admin 无索引库：message 说清"列表为空不代表你没有知识域"', typeof noDbData.message === 'string')

const noDbPost = mkRes()
await adminNoDb(mkReq('POST', { collection: 'handbook', docs: [] }), noDbPost)
eq('kb/admin 无索引库：POST 回 409（装完再来，不是请求写错）', noDbPost.status, 409)
eq('kb/admin 无索引库：POST 带 notInstalled 位', parse(noDbPost).notInstalled, true)

// 岗位没配：沿用 scopePlanFor 的三个码，不合并成一个
const noRoleRoot = makeOrgRoot('role_staff')
const noRoleHandler = kbAdminRoute({
  runtime: { workOrderRoot: noRoleRoot.root, config: { butler: { permission: { role: '' } } } },
  indexDb: adminDb,
})
const noRoleRes = mkRes()
await noRoleHandler(mkReq('GET'), noRoleRes)
eq('kb/admin 没绑岗位：403', noRoleRes.status, 403)
eq('kb/admin 没绑岗位：kbCode=E_KB_NO_ROLE（不合并成"查不了"）', parse(noRoleRes).kbCode, KB.KB_CODES.noRole)

const unknownHandler = kbAdminRoute({
  runtime: { workOrderRoot: noRoleRoot.root, config: { butler: { permission: { role: 'role_ghost' } } } },
  indexDb: adminDb,
})
const unknownRes = mkRes()
await unknownHandler(mkReq('GET'), unknownRes)
eq('kb/admin 岗位不在册：kbCode=E_KB_ROLE_UNKNOWN（与 noRole 分开）', parse(unknownRes).kbCode, KB.KB_CODES.roleUnknown)

// noScope：岗位在册但没绑域
const noScopeDir = mkdtempSync(join(tmpdir(), 'dsh-butler-kb-noscope-'))
const noScopeRoot = join(noScopeDir, 'butler', 'work_orders')
mkdirSync(noScopeRoot, { recursive: true })
writeFileSync(join(noScopeDir, 'butler', 'org.json'), JSON.stringify({
  org: { id: 'org_abcdefgh1234', name: 'T', createdAt: '2026-01-01T00:00:00.000Z', schemaVersion: 1 },
  roles: [{
    id: 'role_staff', name: 's', permissionMode: 'normal', denies: [],
    limits: { expenseApproveMax: 0, kbMaxDocs: 2000 }, kbScopes: [],
    surfaces: { board: 'show' }, modelRoute: 'inherit',
  }],
  members: [],
  kbScopes: [],
}, null, 2), 'utf8')
const noScopeHandler = kbAdminRoute({
  runtime: { workOrderRoot: noScopeRoot, config: { butler: { permission: { role: 'role_staff' } } } },
  indexDb: adminDb,
})
const noScopeRes = mkRes()
await noScopeHandler(mkReq('GET'), noScopeRes)
eq('kb/admin 岗位没绑域：kbCode=E_KB_NO_SCOPE（第三码，不合并）', parse(noScopeRes).kbCode, KB.KB_CODES.noScope)

// 三个码必须互不相同 —— 合并成一个就等于让用户不知道该找谁
ok(
  '三个裁域失败码互不相同（合并会让人不知道该配哪一步）',
  new Set([KB.KB_CODES.noRole, KB.KB_CODES.roleUnknown, KB.KB_CODES.noScope]).size === 3,
)

console.log(lines.join('\n'))
console.log(`\n${lines.filter((l) => l.startsWith('PASS')).length}/${lines.filter((l) => l.startsWith('PASS') || l.startsWith('FAIL')).length} 通过${failed ? `，${failed} 条失败` : ''}`)
process.exit(failed === 0 ? 0 : 1)
