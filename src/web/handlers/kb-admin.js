/**
 * `GET|POST /kb/admin` —— 知识库管理面。
 *
 * 四件事（契约点名）：
 *   ① 列出已建索引的域
 *   ② 列出每域片数
 *   ③ 触发重建
 *   ④ 返回最近一次重建的耗时与片数
 *
 * ── 按岗位裁域：复用 scopePlanFor，不另算白名单 ──────────────────────
 *
 * `scopePlanFor` 有三个失败码（noRole / roleUnknown / noScope），
 * 管理面**原样沿用**，不合并成一个"查不了"。理由与检索侧同（docs §3）：
 * 三种失败要人做的动作不同（配岗位 / 改岗位 id / 给岗位绑域），
 * 合并会让人不知道该去找谁。另外 noScope 还可能是正确答案 ——
 * 外部协作岗位本来就该查不到资料，文案不假装它一定是故障。
 *
 * 裁域这件事在这里有一处**比检索侧更严**的地方：
 * 白名单外的域连"存在"都不报。`listDomains` 收 allowed 参数并按它过滤，
 * 不是"查全部再筛" —— 那两种写法在返回体上看起来一样，但前者连
 * "某个域有几片"都不会被算出来。见 index-store.js 的注释。
 *
 * ── 为什么 GET 与 POST 的职责分开 ──────────────────────────────────
 *
 *   GET  → 只读：列域、列片数、最近一次重建记录
 *   POST → 写：触发重建，body 必须指明 `collection` 与 `docs`
 *
 * 重建是幂等但昂贵的动作，用 POST 且要求显式 body，不做"GET 带个 query 就重建"——
 * 那种形状会被浏览器预取、被爬虫、被 <img src> 触发。
 *
 * ── 为什么不走 guard() ────────────────────────────────────────────
 *
 * `http.js:137` 的 `guard()` 硬编码了 `req.method !== 'POST'` → 405。
 * 本端点声明了 GET，走 guard 会让 GET 被 405 顶掉 —— 看起来"有响应"，
 * 但 handler 根本没被调用。所以来源与方法分开判：来源调 `isBridgeRequestAllowed`
 * （与占位端点同一条规则，不因为换成真实实现就放松），方法自己判。
 * 这是 t24 定的形状，保持。
 */

import { isBridgeRequestAllowed, writeJson } from '../http.js'
import { BRIDGE_CODES, statusForFailure } from '../routes.js'

import { KB_CODES, scopePlanFor } from '../../knowledge/index.js'
import { readOrgState } from '../../knowledge/org-source.js'
import { listDomains, readRebuildRecord, rebuildDomain } from '../../knowledge/retrieval/index-store.js'

/** 本端点接受的方法。与 bridge 注册处声明的一致。 */
const ALLOWED_METHODS = Object.freeze(['GET', 'POST'])

/**
 * 读 body 成一个 JSON 对象。空 body 当 `{}`。
 *
 * 不复用 routes.js 的 `readObjectBody`（它没导出）。这里只需要"对象或空"这一种归一，
 * 不值得为它改 routes.js 的导出面 —— 那条导出面被十几条断言钉着。
 * @param {object} req
 * @returns {Promise<{ ok: true, body: object } | { ok: false, message: string }>}
 */
async function readBody(req) {
  const chunks = []
  let size = 0
  try {
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buffer.length
      // 与 http.js 的 MAX_JSON_BODY_BYTES 同量级：重建可能带一批 docs，给到 1MB。
      if (size > 1024 * 1024) return { ok: false, message: 'body 太大（超过 1MB）' }
      chunks.push(buffer)
    }
  } catch (error) {
    return { ok: false, message: '读 body 失败：' + (error instanceof Error ? error.message : String(error)) }
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (raw === '') return { ok: true, body: {} }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, message: 'body 不是合法 JSON' }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, message: 'body 必须是 JSON 对象' }
  }
  return { ok: true, body: parsed }
}

/**
 * 按岗位算这一台机器能管哪些域。
 *
 * 与 `kbSearchRoute` 同一套取数：岗位只从服务端配置取，**不读 body.role**。
 * 读了就得校验，而校验一个不会采信的字段只会让人以为"这里可以指定"。
 * @param {object} runtime
 * @returns {Promise<{ ok: true, plan: object } | { ok: false, code: string, message: string, status: number }>}
 */
async function resolveScope(runtime) {
  const configured = runtime && runtime.config && runtime.config.butler && runtime.config.butler.permission
    ? runtime.config.butler.permission.role
    : ''
  const roleId = typeof configured === 'string' ? configured.trim() : ''

  const org = await readOrgState(runtime?.workOrderRoot)
  if (org.ok !== true) {
    // 组织数据读坏了：500 并说清是数据问题。**不能**降级成"空域"——
    // 空域的意思是"你没有知识库"，真相是"我们不知道你是谁"。
    return {
      ok: false,
      code: BRIDGE_CODES.failed,
      status: 500,
      message: '组织数据读不到，管不了知识库：' + org.message,
    }
  }

  const plan = scopePlanFor({ roleId, roles: org.state.roles, kbScopes: org.state.kbScopes })
  if (plan.ok !== true) {
    // 三个码逐个映射到 403，并把 kbCode 单独带出来（与 /kb/search 同一形状）。
    // 客户端据此显示"去配岗位"还是"去绑域"，而不是笼统的"没权限"。
    return {
      ok: false,
      code: BRIDGE_CODES.forbidden,
      status: 403,
      kbCode: plan.code,
      message: plan.reason,
    }
  }
  return { ok: true, plan }
}

/**
 * @param {{ runtime?: object, indexDb?: object }} [deps]
 *   `indexDb` 是已打开的 node:sqlite 实例（`openIndexDb()` 的返回值）。
 *   不给就当"索引未建"——GET 回空列表 + `indexReady:false`，
 *   POST 回 409。**不返回 200 + 空域**：那会让"还没建索引"读成"你没有域"。
 * @returns {(req: object, res: object) => Promise<void>}
 */
export function kbAdminRoute({ runtime, indexDb } = {}) {
  return async (req, res) => {
    // 来源围栏：与占位端点、与所有既有端点同一条规则。
    if (!isBridgeRequestAllowed(req)) {
      writeJson(res, 403, { error: 'requests must come from the local host or a configured trusted host' })
      return
    }
    if (!ALLOWED_METHODS.includes(req.method)) {
      writeJson(res, 405, { error: 'method not allowed: ' + (req.method ?? '') })
      return
    }

    const scoped = await resolveScope(runtime)
    if (scoped.ok !== true) {
      writeJson(res, scoped.status, {
        ok: false,
        code: scoped.code,
        message: scoped.message,
        ...(typeof scoped.kbCode === 'string' ? { kbCode: scoped.kbCode } : {}),
      })
      return
    }

    const { plan } = scoped
    const db = indexDb ?? null
    const indexReady = Boolean(db) && typeof db.prepare === 'function'

    // ── GET：只读 ──────────────────────────────────────────────────
    if (req.method === 'GET') {
      const domains = indexReady ? listDomains(db, plan.collections) : []
      // 「配了域但索引里没有」与「根本没配域」要分开：
      // 前者是还没灌数据，后者是组织数据没绑。plan.collections 有、domains 里没有 → 前者。
      const unindexed = plan.collections.filter((collection) => !domains.some((d) => d.collection === collection))
      const rebuilds = indexReady
        ? domains
          .map((d) => {
            const record = readRebuildRecord(db, d.collection)
            return record ? { collection: d.collection, ...record } : null
          })
          .filter(Boolean)
        : []
      writeJson(res, 200, {
        ok: true,
        data: {
          roleId: plan.roleId,
          // 白名单原样回：运维要能一眼看出"他管的是哪几个域"。
          collections: plan.collections,
          indexReady,
          domains,
          // 配了但索引里还没有片数的域。空数组是正常状态（都灌过了）。
          unindexed,
          rebuilds,
          ...(indexReady ? {} : {
            message: '索引库还没打开：列表为空不代表你没有知识域，只代表索引没建。',
          }),
        },
      })
      return
    }

    // ── POST：触发重建 ────────────────────────────────────────────
    const read = await readBody(req)
    if (read.ok !== true) {
      writeJson(res, 400, { ok: false, code: BRIDGE_CODES.badRequest, message: read.message })
      return
    }

    const collection = typeof read.body.collection === 'string' ? read.body.collection.trim() : ''
    if (collection === '') {
      writeJson(res, 400, { ok: false, code: BRIDGE_CODES.badRequest, message: '重建哪一域：body.collection 不能为空' })
      return
    }

    // 越权域：**不区分"不存在"与"不归你管"**，统一回 403 + 同一个文案。
    // 区分开来等于提供了一个"哪些域存在"的探测口 —— 而这正是本端点要守的东西。
    if (!plan.collections.includes(collection)) {
      writeJson(res, 403, {
        ok: false,
        code: BRIDGE_CODES.forbidden,
        message: `「${collection}」不在这个岗位的知识域里。`,
        roleId: plan.roleId,
      })
      return
    }

    if (!indexReady) {
      // 409：装完索引再来，不是请求写错。与 /kb/search 的 E_KB_NOT_INSTALLED 同一条纪律。
      writeJson(res, 409, {
        ok: false,
        code: KB_CODES.notInstalled,
        notInstalled: true,
        message: '索引库还没打开：重建需要一个已打开的索引库。这不是「重建失败」——是压根没建。',
      })
      return
    }

    const docs = Array.isArray(read.body.docs) ? read.body.docs : []
    const result = rebuildDomain(db, { collection, docs })
    if (result.ok !== true) {
      writeJson(res, statusForFailure({ code: result.code }), {
        ok: false,
        code: result.code,
        message: result.message,
      })
      return
    }
    writeJson(res, 200, { ok: true, data: result })
  }
}
