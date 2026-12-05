/**
 * 索引存储层：建表、灌数据、数片数、重建、记重建结果。
 *
 * 与 fts-route.js 的分工：
 *   fts-route  只回答"这个查询命中什么"（读路径，无状态、不写盘）
 *   index-store 管"库里有什么"（写路径 + 元数据）
 * 分开的理由：读路径要能被并发查，写路径要能被重建整体替换。
 * 混在一起的后果是"重建到一半时有人在查"会读到半成品。
 *
 * ── 重建为什么不就地 UPDATE ────────────────────────────────────────
 *
 * 重建 = 删光该域的表 + 重新灌。中间有一段时间该域是空的。
 * 若在同一个事务里做，读的人会被锁住；若不在事务里做，读的人会看到空库。
 *
 * 这里的取舍是**先建新表、再换名**做不到（fts5 的虚拟表 ALTER RENAME 有限制），
 * 所以采用更简单也更诚实的做法：重建在事务里删+插，失败整体回滚。
 * 代价是重建期间该域不可读；收益是**任何时刻读到的都是完整的一份**，
 * 不是半旧半新。对一个内部知识库，这个取舍是值的 —— 重建通常几百毫秒。
 *
 * 重建结果（耗时、片数、时间）落在一个普通表里，不落 fts5：
 * 它是元数据，不该被 MATCH 检索到。
 */

import { DatabaseSync } from 'node:sqlite'

import { ensureFtsTable, ftsTableFor, upsertFtsChunk, FTS_TABLE_PREFIX } from './fts-route.js'

/** 元数据表。普通表，不是 fts5 —— 它不该被搜到。 */
export const META_TABLE = 'kb_meta'

/** 重建记录的键前缀。 */
const REBUILD_KEY = 'last_rebuild:'

/**
 * 建元数据表。幂等。
 * @param {DatabaseSync} db
 * @returns {void}
 */
export function ensureMetaTable(db) {
  db.exec(
    `CREATE TABLE IF NOT EXISTS ${META_TABLE} (
       key TEXT PRIMARY KEY,
       value TEXT NOT NULL
     )`,
  )
}

/**
 * 开一个索引库（内存或文件）。
 * @param {string} [path] 省略则内存
 * @returns {DatabaseSync}
 */
export function openIndexDb(path) {
  const db = new DatabaseSync(typeof path === 'string' && path !== '' ? path : ':memory:')
  ensureMetaTable(db)
  return db
}

/**
 * 列出已建索引的域及其片数。
 *
 * "已建索引"的判据是**磁盘上真有这张 fts 表**，不是 org.json 里配了域 ——
 * 配了但一篇没灌，那张表还不存在（表在第一次 upsert 时才建）。
 * 这两种状态必须分清：前者是"配了没数据"，后者是"根本没配"。
 * @param {DatabaseSync} db
 * @param {string[]} [allowed] 域白名单；给了就只报白名单内的（管理面按岗位裁域）
 * @returns {Array<{ collection: string, chunks: number }>}
 */
export function listDomains(db, allowed) {
  if (!db || typeof db.prepare !== 'function') return []
  let names
  try {
    // 不能写 `LIKE 'kb_fts_%'`：`_` 在 LIKE 里是单字符通配符，
    // 而且 fts5 每建一张虚拟表会附带 5 张影子表（_data / _idx / _content /
    // _docsize / _config）。实测一个两项的库会列出 12 行，域数虚高 6 倍 ——
    // 更糟的是影子表名会被当成本域集合的一部分，管理面显示一堆不存在的域。
    //
    // 所以用 `substr` 精确匹配前缀，并且从 `sqlite_master` 里取 `sql` 判它是不是
    // 虚拟表（影子表是普通表，sql 里带 `CREATE TABLE 'kb_fts_x_data'`）。
    names = db
      .prepare(
        "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND substr(name, 1, ?) = ?",
      )
      .all(FTS_TABLE_PREFIX.length, FTS_TABLE_PREFIX)
  } catch {
    return []
  }

  const whitelist = Array.isArray(allowed) ? allowed.filter((item) => typeof item === 'string' && item !== '') : null
  const out = []
  for (const row of names) {
    // 只要真正的 fts5 虚拟表：影子表的建表语句是 CREATE TABLE，虚拟表是 CREATE VIRTUAL TABLE。
    if (typeof row.sql !== 'string' || !/CREATE\s+VIRTUAL\s+TABLE/i.test(row.sql)) continue
    const collection = String(row.name).slice(FTS_TABLE_PREFIX.length)
    // 白名单外的域**一条都不报** —— 连"存在"这个信息也不给。
    // 报了名字就等于告诉对方"你们域里有个叫 x 的知识库"，那是元数据泄露。
    if (whitelist !== null && !whitelist.includes(collection)) continue
    let chunks = 0
    try {
      const got = db.prepare(`SELECT count(*) AS n FROM ${ftsTableFor(collection)}`).get()
      chunks = Number(got?.n ?? 0)
    } catch {
      chunks = 0
    }
    out.push({ collection, chunks })
  }
  out.sort((a, b) => (a.collection < b.collection ? -1 : a.collection > b.collection ? 1 : 0))
  return out
}

/**
 * 单个域的重建结果。
 * @param {DatabaseSync} db
 * @param {string} collection
 * @returns {{ at: string, ms: number, chunks: number, docs: number } | null}
 */
export function readRebuildRecord(db, collection) {
  if (!db || typeof db.prepare !== 'function') return null
  let row
  try {
    row = db.prepare(`SELECT value FROM ${META_TABLE} WHERE key = ?`).get(REBUILD_KEY + collection)
  } catch {
    return null
  }
  if (!row || typeof row.value !== 'string') return null
  try {
    return JSON.parse(row.value)
  } catch {
    return null
  }
}

/**
 * 写重建结果。
 * @param {DatabaseSync} db
 * @param {string} collection
 * @param {{ at: string, ms: number, chunks: number, docs: number }} record
 * @returns {void}
 */
export function writeRebuildRecord(db, collection, record) {
  db.prepare(`INSERT INTO ${META_TABLE}(key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run(REBUILD_KEY + collection, JSON.stringify(record))
}

/**
 * 重建一个域。
 *
 * @param {DatabaseSync} db
 * @param {object} input
 * @param {string} input.collection
 * @param {Array<{ docId: string, title?: string, text: string, updatedAt?: string }>} input.docs
 *        该域的文档源。空数组是合法的（重建成一个空域）。
 * @param {() => number} [input.now] 注入时钟
 * @returns {{ ok: true, collection: string, docs: number, chunks: number, ms: number }
 *          | { ok: false, code: string, message: string }}
 */
export function rebuildDomain(db, input = {}) {
  const collection = typeof input?.collection === 'string' ? input.collection.trim() : ''
  const docs = Array.isArray(input?.docs) ? input.docs : []
  const now = typeof input?.now === 'function' ? input.now : () => Date.now()

  if (collection === '') {
    return { ok: false, code: 'E_KB_BAD_REQUEST', message: 'rebuild 要给 collection' }
  }

  let table
  try {
    table = ensureFtsTable(db, collection)
  } catch (error) {
    // collection 名不合规（要进表名）：直接拒，不拼表名。
    return { ok: false, code: 'E_KB_BAD_COLLECTION', message: error instanceof Error ? error.message : String(error) }
  }

  const startedAt = now()
  db.exec('BEGIN')
  try {
    db.exec(`DELETE FROM ${table}`)
    for (const doc of docs) {
      if (!doc || typeof doc.docId !== 'string' || doc.docId === '') continue
      upsertFtsChunk(db, {
        docId: doc.docId,
        collection,
        title: doc.title,
        text: typeof doc.text === 'string' ? doc.text : '',
        updatedAt: doc.updatedAt,
      })
    }
    const counted = db.prepare(`SELECT count(*) AS n FROM ${table}`).get()
    const chunks = Number(counted?.n ?? 0)
    const ms = Math.max(0, now() - startedAt)
    // 记录写在事务内：重建成功但元数据没写上，会让管理面永远显示"从没重建过"。
    writeRebuildRecord(db, collection, {
      at: new Date(startedAt).toISOString(),
      ms,
      chunks,
      docs: docs.length,
    })
    db.exec('COMMIT')
    return { ok: true, collection, docs: docs.length, chunks, ms }
  } catch (error) {
    // 整体回滚：不留"删了一半"的域。宁可回到重建前的完整状态。
    try {
      db.exec('ROLLBACK')
    } catch {
      // ROLLBACK 自己失败（比如事务已断）不该盖住原始错误
    }
    return {
      ok: false,
      code: 'E_KB_REBUILD_FAILED',
      message: '重建失败并已回滚：' + (error instanceof Error ? error.message : String(error)),
    }
  }
}
