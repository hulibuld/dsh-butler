/**
 * 知识库分域 —— 「这个人能查哪些域」在**检索之前**就裁掉。
 *   1. 越权内容已经进了检索器的内存（向量库、rerank 候选集、缓存），
 *   2. 排序会变。先在全集里取 top-10 再过滤掉 8 条，用户拿到 2 条；
 *   3. 检索器本身可能是一个插件。把全集交给它，等于把"不该给它看的东西"
 */

import { collectionsFor, scopeAccessFor } from '../org/model.js'

/** 本层的错误码。与 src/lib/errors.js 同族，但不塞进那张表（它们不是任务书错误）。 */
export const KB_CODES = Object.freeze({
  notInstalled: 'E_KB_NOT_INSTALLED',
  noRole: 'E_KB_NO_ROLE',
  roleUnknown: 'E_KB_ROLE_UNKNOWN',
  noScope: 'E_KB_NO_SCOPE',
  badQuery: 'E_KB_BAD_QUERY',
  retrieverFailed: 'E_KB_RETRIEVER_FAILED',
  // 三路检索全被配置关掉。与 retrieverFailed 必须分开：那一个要人去看日志
  // （检索器本身坏了），这一个要人去改配置（一条路都没开）。同一个码会让
  // 运维查错方向 —— 去翻错误日志，而真相是他自己关了开关。
  allRoutesDisabled: 'E_KB_ALL_ROUTES_DISABLED',
})

/**
 * 检索器的探针：这个东西像不像一个检索器。
 * 认三个名字而不是一个，是因为宿主侧的实现可能叫 search / retrieve / query 中任意一个。
 * 三个都不在就当没装 —— **不去猜第四个名字**，猜错会让"未接入"变成"运行期抛错"。
 * @param {unknown} candidate
 * @returns {{ ok: true, method: string } | { ok: false, reason: string }}
 */
export function probeRetriever(candidate) {
  if (!candidate || typeof candidate !== 'object') {
    return { ok: false, reason: '没有检索器实例（宿主没提供 knowledge / kb 服务）' }
  }
  for (const method of ['search', 'retrieve', 'query']) {
    if (typeof candidate[method] === 'function') return { ok: true, method }
  }
  return { ok: false, reason: '检索器实例上没有 search / retrieve / query 任一方法' }
}

/**
 * 从岗位推出可查的 collection 白名单。
 * 三种失败各有各的码，因为它们要人去做的动作不同：
 *   noRole      → 这台机器没绑岗位（配置问题）
 *   roleUnknown → 绑了但不在册（配置写错）
 *   noScope     → 岗位在册但没绑任何知识域（组织数据没配）
 * @param {{ roleId: string, roles: object[], kbScopes: object[] }} input
 * @returns {{ ok: true, roleId: string, collections: string[], readable: string[], writable: string[] }
 *          | { ok: false, code: string, reason: string }}
 */
export function scopePlanFor({ roleId, roles, kbScopes }) {
  const id = typeof roleId === 'string' ? roleId.trim() : ''
  if (id === '') {
    return { ok: false, code: KB_CODES.noRole, reason: '这台机器没有绑定岗位：知识库按岗位分域，没有岗位就没有可查的域' }
  }
  const list = Array.isArray(roles) ? roles : []
  const role = list.find((item) => item && item.id === id)
  if (!role) {
    return { ok: false, code: KB_CODES.roleUnknown, reason: `岗位「${id}」不在组织表里，查不了` }
  }

  const scopes = Array.isArray(kbScopes) ? kbScopes : []
  const collections = collectionsFor(role, scopes)
  if (collections.length === 0) {
    return {
      ok: false,
      code: KB_CODES.noScope,
      reason: `岗位「${id}」没有绑定任何知识域：要么这一步还没配，要么他本来就该查不到资料`,
    }
  }

  const readable = []
  const writable = []
  for (const scope of scopes) {
    if (!scope || typeof scope.collection !== 'string' || !collections.includes(scope.collection)) continue
    const access = scopeAccessFor(scope, id)
    if (access.read && !readable.includes(scope.collection)) readable.push(scope.collection)
    if (access.write && !writable.includes(scope.collection)) writable.push(scope.collection)
  }

  return { ok: true, roleId: id, collections, readable, writable }
}

/**
 * 检索。**白名单在这里被算出来并塞进参数**，调用方拿不到改它的机会。
 * @param {object} input
 * @param {string} input.query 用户问的那句话
 * @param {number} [input.topK]
 * @param {string} input.roleId 服务端认出来的岗位（**不接受客户端自报**）
 * @param {object[]} input.roles 岗位表
 * @param {object[]} input.kbScopes 知识域表
 * @param {object} [input.retriever] 检索器实例；不给就当「没装」
 * @param {(spec: object) => Promise<object>} [input.runRetrieval] 直接注入一个检索函数（测试用）
 * @returns {Promise<object>}
 */
export async function retrieve(input = {}) {
  const query = typeof input.query === 'string' ? input.query.trim() : ''
  if (query === '') {
    return { ok: false, code: KB_CODES.badQuery, message: '查什么：query 不能为空' }
  }

  // ① 先算白名单。这一步在任何检索动作之前完成，且不读任何客户端给的域。
  const plan = scopePlanFor({ roleId: input.roleId, roles: input.roles, kbScopes: input.kbScopes })
  if (plan.ok !== true) {
    return { ok: false, code: plan.code, message: plan.reason, notInstalled: false }
  }

  // ② 再确认有没有检索器。没装就回「未接入」，不回空结果。
  let call = typeof input.runRetrieval === 'function' ? input.runRetrieval : null
  let retriever = null
  if (call === null) {
    const probe = probeRetriever(input.retriever)
    if (probe.ok !== true) {
      return {
        ok: false,
        code: KB_CODES.notInstalled,
        notInstalled: true,
        message: '知识库未接入：' + probe.reason + '。这不是「没有查到的资料」——是压根查不了。',
        roleId: plan.roleId,
        collections: plan.collections,
      }
    }
    retriever = input.retriever
    call = async (spec) => {
      const fn = retriever[probe.method]
      return fn.call(retriever, spec)
    }
  }

  const topK = Number.isInteger(input.topK) && input.topK > 0 ? Math.min(input.topK, 50) : 8

  // ③ 检索器拿到的 spec 里只有**裁过的那几个域**。
  //    这里刻意把 collections 放在 spec 的第一层：检索器实现一目了然，
  //    而它没有任何字段能让它"顺带查一下别的域"。
  const spec = {
    query,
    collections: plan.collections,
    topK,
    roleId: plan.roleId,
  }

  let raw
  try {
    raw = await call(spec)
  } catch (error) {
    // 检索器**自己**给了业务错误码时原样透传，读不到才落到 retrieverFailed。
    //
    // 为什么要这一行：适配器能区分「三路全被配置关掉」与「检索器运行期崩了」，
    // 但错误对象穿过 catch 之后只剩 message —— 调用方看不到 code，只能看到
    // 一个笼统的 retrieverFailed。而这两种情况要人做的事完全不同：
    // 前者去改配置（一条路都没开），后者去查日志（检索器坏了）。
    //
    // 只认 KB_CODES 里登记过的码，其余一律落到 retrieverFailed ——
    // 不能让检索器随便抛个 err.code='ENOENT' 就把这一层变成 pass-through：
    // 那样调用方会开始依赖第三方错误码，而这一层的码表就不再是封闭集合。
    const passthrough = typeof error?.code === 'string' && Object.values(KB_CODES).includes(error.code)
    return {
      ok: false,
      code: passthrough ? error.code : KB_CODES.retrieverFailed,
      message: '检索器自己抛错了：' + (error instanceof Error ? error.message : String(error)),
      roleId: plan.roleId,
      collections: plan.collections,
    }
  }

  const hits = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.hits) ? raw.hits : [])
  // ④ 检索器有可能不听话（返回了越权域的结果）。这里再裁一次 ——
  //    不是替代 ③，是给"检索器实现有 bug"留一道硬拦。
  //    两道都有才叫纵深：③ 管"不该给它的不给它"，④ 管"它给了不该给的也不用"。
  const inScope = hits.filter((hit) => {
    if (!hit || typeof hit !== 'object') return false
    const collection = typeof hit.collection === 'string' ? hit.collection : ''
    if (collection === '') return false
    return plan.collections.includes(collection)
  })

  return {
    ok: true,
    query,
    roleId: plan.roleId,
    // 回包里带上这次用的白名单：运维要能一眼看出"他查的是哪几个域"，
    // 否则"结果很少"这个现象无从归因。
    collections: plan.collections,
    topK,
    hits: inScope,
    droppedOutOfScope: hits.length - inScope.length,
  }
}
