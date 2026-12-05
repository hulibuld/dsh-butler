/**
 * `GET /sessions` —— 会话索引与检索。
 *
 * ## 开关关着时回什么，为什么不回 501
 *
 * `sessions.index` 的默认值是 **false**（`src/config.js` 的 defaults）：开索引要建 sqlite、
 * 扫 566MB 压缩档案，默认就扫盘不是「保守」，是让人一装插件就吃一次 13 秒冷启动
 * 外加一个不明来历的库文件。所以默认关、显式开才建索引，这个设计不变。
 *
 * 但**状态码与 code 必须与占位位分开**：
 *
 *   - `not-implemented` / 501 → 这条端点的功能还没写。看到它该等版本更新。
 *   - `feature-disabled` / 409 → 功能写了，这个部署没打开。看到它该去改配置。
 *
 * 早先这里复用的是占位位的 `not-implemented`，理由是「与 W0 预留位同形，客户端无感」。
 * 那个理由站不住：同形意味着**运维拿不到能指导动作的信号** —— 两种故障、
 * 两种修法，给同一个码，只能靠人再去猜。占位位那套「501 而不是 200」的理由
 * （见 placeholder.js 文件头）说的是「未实现不许长得像已实现」，
 * 这里要的是「未启用不许长得像未实现」，方向相反，不能共用。
 *
 * 不用 403：403 是「你没权限」。这里不是权限问题，是能力被显式关掉，改配置即开。
 *
 * ## 为什么扫不到要报 ok:false
 *
 * `src/services/dashboard.js:49` 立过一条规矩：「插件不扫目录瞎数，这一项留空」。
 * 本端点既然要扫，就必须扫得准。**扫不到 ≠ 没有会话**：
 *   - 路径不存在 / 读不出 → `ok:false` + 原因（配置错，得去改配置）
 *   - 空目录              → `ok:true` + 0 条（真的还没开过会话）
 * 两者在 UI 上是两种文案，混成一个「暂无数据」就把故障伪装成了空状态。
 */

// 不 import '../routes.js'：routes.js 尾部又 re-export 本文件的 sessionsRoute，
// 反向 import 会成环。本文件不需要路由常量。
import { isBridgeRequestAllowed, writeJson } from '../http.js'
import {
  DEFAULT_LIMIT,
  MAX_LIMIT,
  assertIndexOutside,
  deriveIndexPath,
  querySessions,
} from '../../sessions/index.js'

/**
 * `sessions.index` 关闭时的稳定错误码。
 *
 * **不复用 `placeholder.js` 的 `not-implemented`。** 那是两件事：
 *   - `not-implemented` = 这条端点的功能还没写（占位位还在）
 *   - `feature-disabled` = 功能写了，但这个部署没打开它（配置值为 false）
 *
 * 共用一个码，运维看到 `not-implemented` 会去等一个版本更新；
 * 实际该做的事是改一个配置。两种完全不同的动作，不能给同一个信号。
 *
 * 状态码同样分开：`not-implemented` 用 501（RFC 7231 的 Not Implemented），
 * 这里用 409。不用 403 —— 403 是「你没权限」，而这里不是权限问题，
 * 是这个能力在当前部署里被显式关掉了，改配置即开。
 */
export const DISABLED_CODE = 'feature-disabled'

/** 允许的查询参数。多一个就拒，避免调用方以为它生效了。 */
export const SESSIONS_QUERY_KEYS = Object.freeze(['q', 'workspace', 'limit'])

/** @param {unknown} error */
function errText(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 造 handler。
 *
 * @param {{ config?: { sessions?: { index?: boolean, root?: string } }, env?: Record<string, string | undefined>,
 *   logger?: { warn: (m: string) => void } }} [deps]
 * @returns {(req: object, res: object) => Promise<void>}
 */
export function sessionsRoute(deps = {}) {
  const sessionsConfig = deps.config?.sessions ?? {}
  const indexEnabled = sessionsConfig.index === true
  const configuredRoot = typeof sessionsConfig.root === 'string' ? sessionsConfig.root : ''
  const env = deps.env ?? process.env
  const logger = deps.logger

  return async (req, res) => {
    if (!isBridgeRequestAllowed(req)) {
      writeJson(res, 403, { error: 'requests must come from the local host or a configured trusted host' })
      return
    }
    if (req.method !== 'GET') {
      writeJson(res, 405, { error: 'method not allowed: ' + (req.method ?? '') })
      return
    }

    // 开关关着。**这不是占位，是配置值**：功能已实现，这个部署没打开。
    // 所以状态码与 code 都与占位不同 —— 运维看到它该去改配置，不是等版本更新。
    if (!indexEnabled) {
      writeJson(res, 409, {
        ok: false,
        code: DISABLED_CODE,
        message: '会话索引（/sessions）在这个部署里没打开：sessions.index 是 false。打开它才会建索引并扫会话目录。',
        allowedMethods: ['GET'],
        hint: 'sessions.index = true 后本端点返回 { ok, kind, total, hits, stats }。',
      })
      return
    }

    const parsed = parseQuery(req.url)
    if (!parsed.ok) {
      writeJson(res, 400, { ok: false, code: parsed.code, message: parsed.message })
      return
    }

    const derived = deriveIndexPath({ configuredRoot, env })
    if (!derived.ok) {
      // 配置错 / 环境缺 $DSH_HOME：明说，别回空列表。
      writeJson(res, 200, { ok: false, code: derived.code, message: derived.message })
      return
    }

    const outside = assertIndexOutside(derived.path, derived.sessionsRoot)
    if (!outside.ok) {
      writeJson(res, 200, { ok: false, code: outside.code, message: outside.message })
      return
    }

    let result
    try {
      result = querySessions({
        sessionsRoot: derived.sessionsRoot,
        indexPath: derived.path,
        query: parsed.q,
        workspace: parsed.workspace,
        limit: parsed.limit,
        logger,
      })
    } catch (error) {
      writeJson(res, 200, { ok: false, code: 'E_SESSIONS_FAILED', message: `会话索引出错：${errText(error)}` })
      return
    }

    if (!result.ok) {
      // 200 + ok:false 而不是 5xx：这是「这次查不出来」的数据态，不是服务器坏了。
      // 5xx 会被客户端当成可重试，而路径配错重试一百次也一样。
      writeJson(res, 200, { ok: false, code: result.code, message: result.message })
      return
    }

    writeJson(res, 200, {
      ok: true,
      kind: result.kind,
      total: result.total,
      hits: result.hits,
      stats: result.stats,
      indexPath: derived.path,
      sessionsRoot: derived.sessionsRoot,
    })
  }
}

/**
 * 解析查询串。只认三个键，其余一律拒。
 *
 * 拒而不是忽略，理由与 `/session` 那条端点一致：静默忽略会让调用方以为参数生效了，
 * 事后对不上数据查不出原因。
 *
 * @param {string | undefined} url
 * @returns {{ ok: true, q: string, workspace: string, limit: number }
 *   | { ok: false, code: string, message: string }}
 */
export function parseQuery(url) {
  let search
  try {
    search = new URL(String(url ?? ''), 'http://127.0.0.1').searchParams
  } catch {
    return { ok: false, code: 'E_QUERY_INVALID', message: '查询串解析不了。' }
  }
  const unknown = [...new Set([...search.keys()])].filter((key) => !SESSIONS_QUERY_KEYS.includes(key))
  if (unknown.length > 0) {
    return {
      ok: false,
      code: 'E_QUERY_UNKNOWN_KEY',
      message: `/sessions 只认 ${SESSIONS_QUERY_KEYS.join(' / ')}，收到多余的：${unknown.join(', ')}`,
    }
  }
  const q = (search.get('q') ?? '').trim()
  const workspace = (search.get('workspace') ?? '').trim()
  const rawLimit = search.get('limit')
  if (rawLimit === null || rawLimit.trim() === '') {
    return { ok: true, q, workspace, limit: DEFAULT_LIMIT }
  }
  const limit = Number(rawLimit)
  if (!Number.isFinite(limit) || limit <= 0 || !Number.isInteger(limit)) {
    return { ok: false, code: 'E_QUERY_LIMIT_INVALID', message: `limit 必须是正整数，收到「${rawLimit}」。` }
  }
  if (limit > MAX_LIMIT) {
    return { ok: false, code: 'E_QUERY_LIMIT_TOO_LARGE', message: `limit 最多 ${MAX_LIMIT}，收到 ${limit}。` }
  }
  return { ok: true, q, workspace, limit }
}
