/**
 * 组织模型四实体：org / role / member / kbScope 的**纯函数**校验。
 *   1. 不存凭据。任何实体出现 token / secret / password / webhook / appSecret
 *   2. 引用完整性。roleId / kbScopes / readRoles / writeRoles 必须指向存在的 id，
 *   3. 空数组语义显式。`readRoles: []` 是「无人可读」，不是「所有人可读」。
 */

import { fail } from '../lib/errors.js'

export const E_ORG_CONTRACT_INVALID = 'E_ORG_CONTRACT_INVALID'
export const E_ORG_DANGLING_REF = 'E_ORG_DANGLING_REF'

/** 四个实体的键白名单。顺序即文档表格顺序。 */
export const ORG_KEYS = Object.freeze(['id', 'name', 'createdAt', 'schemaVersion'])

export const ROLE_KEYS = Object.freeze([
  'id',
  'name',
  'permissionMode',
  'denies',
  'surfaces',
  'kbScopes',
  'limits',
  'modelRoute',
])

export const MEMBER_KEYS = Object.freeze(['id', 'name', 'roleId', 'imAccounts', 'status', 'joinedAt'])

export const KB_SCOPE_KEYS = Object.freeze([
  'id',
  'name',
  'collection',
  'readRoles',
  'writeRoles',
  'retentionDays',
])

/** 四张键表合成一张，供「未知键」的机械检查用。 */
export const ENTITY_KEYS = Object.freeze({
  org: ORG_KEYS,
  role: ROLE_KEYS,
  member: MEMBER_KEYS,
  kbScope: KB_SCOPE_KEYS,
})

/** 现有 schema 版本。读到更大值只读，不猜新格式。 */
export const ORG_SCHEMA_VERSION = 1

/** 成员状态三值。 */
export const MEMBER_STATUS = Object.freeze(['active', 'suspended', 'left'])

/**
 * IM 渠道 —— 从 `src/config.js` 转出，**本文件不再自己写一份**。
 *
 * 收敛前这里是九条、`src/web/routes.js` 也是九条，两处一字不差靠人记。
 * 现在只有一处真源（config.js 的 IM_CHANNEL_IDS），这里只做转出：
 * 两处各写一份就是两套真源，而漂移的表现是「设置页能配的渠道，org 这边拒收」。
 */
export { IM_CHANNEL_IDS } from '../config.js'

/** 权限三档（与 src/core/permission.js 的 PERMISSION_MODES 同集合）。 */
export const PERMISSION_MODES = Object.freeze(['full', 'normal', 'readonly'])

/**
 * 凭据类字段名。命中即拒。
 * 用子串匹配而不是枚举：真实世界里凭据字段叫 imToken / appSecret / webhookUrl /
 * apiKey / botPassword，枚举永远漏一个。
 */
const CREDENTIAL_PATTERN = /token|secret|password|passwd|webhook|credential|apikey|api_key|privatekey/i

/** 上限对象的键封闭为两个：0 = 无该能力（不是无限）。 */
export const LIMIT_KEYS = Object.freeze(['expenseApproveMax', 'kbMaxDocs'])

/**
 * 找出对象里所有契约外键，以及凭据类键。
 * @param {object} value
 * @param {readonly string[]} allowed
 * @returns {Array<{path: string, problem: string}>}
 */
function keyProblems(value, allowed) {
  const problems = []
  for (const key of Object.keys(value)) {
    if (CREDENTIAL_PATTERN.test(key)) {
      problems.push({ path: key, problem: '不得存凭据：凭据只活在 IM 入站配置里，不进实体' })
      continue
    }
    if (!allowed.includes(key)) {
      problems.push({ path: key, problem: `契约外字段（只认 ${allowed.join(' / ')}）` })
    }
  }
  return problems
}

/**
 * 校验一个 id 的形状。
 * @param {unknown} value
 * @param {RegExp} pattern
 * @param {string} path
 * @param {Array<{path: string, problem: string}>} problems
 * @param {string} shape 给报错看的人话
 */
function checkId(value, pattern, path, problems, shape) {
  if (typeof value !== 'string' || !pattern.test(value)) {
    problems.push({ path, problem: `必须是 ${shape} 形状的字符串` })
  }
}

/**
 * 非空字符串 + 长度上限。
 * @param {unknown} value
 * @param {number} max
 * @param {string} path
 * @param {Array<{path: string, problem: string}>} problems
 */
function checkName(value, max, path, problems) {
  if (typeof value !== 'string' || value.trim() === '') {
    problems.push({ path, problem: '必须是非空字符串' })
    return
  }
  if (value.trim().length > max) {
    problems.push({ path, problem: `trim 后不得超过 ${max} 字符（现在 ${value.trim().length}）` })
  }
}

/**
 * 字符串数组：每项非空、不得重复。
 * @param {unknown} value
 * @param {string} path
 * @param {Array<{path: string, problem: string}>} problems
 * @returns {string[]|null} 合规时返回原数组
 */
function checkStringArray(value, path, problems) {
  if (!Array.isArray(value)) {
    problems.push({ path, problem: '必须是数组（空数组合法，语义是「无人」，不是「所有人」）' })
    return null
  }
  const seen = new Set()
  value.forEach((item, index) => {
    if (typeof item !== 'string' || item.trim() === '') {
      problems.push({ path: `${path}[${index}]`, problem: '必须是非空字符串' })
      return
    }
    if (seen.has(item)) problems.push({ path: `${path}[${index}]`, problem: `重复项：${item}` })
    seen.add(item)
  })
  return value
}

/**
 * 校验 org（单例）。
 * @param {unknown} org
 * @returns {{ ok: true, org: object } | { ok: false, code: string, message: string, fields: object[] }}
 */
export function validateOrg(org) {
  if (!org || typeof org !== 'object' || Array.isArray(org)) {
    return fail(E_ORG_CONTRACT_INVALID, '公司必须是对象。', { fields: [{ path: 'org', problem: '不是对象' }] })
  }

  const problems = keyProblems(org, ORG_KEYS)

  checkId(org.id, /^org_[a-z0-9]{8,32}$/, 'id', problems, 'org_ 加 8–32 位小写字母数字')
  checkName(org.name, 40, 'name', problems)

  if (typeof org.createdAt !== 'string' || Number.isNaN(Date.parse(org.createdAt))) {
    problems.push({ path: 'createdAt', problem: '必须是能被 Date.parse 解析的 ISO 字符串' })
  }

  if (typeof org.schemaVersion !== 'number' || !Number.isInteger(org.schemaVersion)) {
    problems.push({ path: 'schemaVersion', problem: '必须是整数' })
  } else if (org.schemaVersion > ORG_SCHEMA_VERSION) {
    // 与 work-order-schema 同一条规矩：版本比本实现新就只读，不猜新格式。
    return fail('E_SCHEMA_TOO_NEW', `组织存档版本 ${org.schemaVersion} 比本实现能读的 ${ORG_SCHEMA_VERSION} 新。`, {
      fields: [{ path: 'schemaVersion', problem: '版本过新' }],
      readable: ORG_SCHEMA_VERSION,
    })
  } else if (org.schemaVersion !== ORG_SCHEMA_VERSION) {
    problems.push({ path: 'schemaVersion', problem: `本实现只写 ${ORG_SCHEMA_VERSION}` })
  }

  if (problems.length > 0) {
    return fail(E_ORG_CONTRACT_INVALID, `公司「${org.name ?? '?'}」不合约。`, { fields: problems })
  }
  return { ok: true, org: { ...org } }
}

/**
 * 校验 role。
 * `surfaces` 的键集合由 src/org/surface.js 提供——不在这里再抄一份面表，
 * 抄了就会漂（面表要加「新增候选」时，两处必须同时改，而人一定会漏一处）。
 * @param {unknown} role
 * @param {{surfaceIds?: readonly string[]}} [env] 已知面 id 集合；不传则不校验面 id 是否存在
 */
export function validateRole(role, env = {}) {
  if (!role || typeof role !== 'object' || Array.isArray(role)) {
    return fail(E_ORG_CONTRACT_INVALID, '岗位必须是对象。', { fields: [{ path: 'role', problem: '不是对象' }] })
  }

  const problems = keyProblems(role, ROLE_KEYS)

  checkId(role.id, /^role_[a-z0-9-]{2,32}$/, 'id', problems, 'role_ 加 2–32 位小写字母数字或连字符')
  checkName(role.name, 24, 'name', problems)

  if (!PERMISSION_MODES.includes(role.permissionMode)) {
    problems.push({ path: 'permissionMode', problem: `只能是 ${PERMISSION_MODES.join(' / ')}` })
  }

  checkStringArray(role.denies, 'denies', problems)
  checkStringArray(role.kbScopes, 'kbScopes', problems)

  if (role.surfaces === null || typeof role.surfaces !== 'object' || Array.isArray(role.surfaces)) {
    problems.push({ path: 'surfaces', problem: '必须是对象（必填，不提供「全空 = 全显示」这种默认）' })
  } else {
    const known = Array.isArray(env.surfaceIds) ? env.surfaceIds : null
    for (const [surfaceId, state] of Object.entries(role.surfaces)) {
      if (state !== 'show' && state !== 'deny' && state !== 'hide') {
        problems.push({ path: `surfaces.${surfaceId}`, problem: '只能是 show / deny / hide' })
      }
      if (known && !known.includes(surfaceId)) {
        problems.push({ path: `surfaces.${surfaceId}`, problem: '不在面表里（面表见 src/org/surface.js）' })
      }
    }
  }

  if (role.limits === null || typeof role.limits !== 'object' || Array.isArray(role.limits)) {
    problems.push({ path: 'limits', problem: '必须是对象' })
  } else {
    for (const key of Object.keys(role.limits)) {
      if (!LIMIT_KEYS.includes(key)) {
        problems.push({ path: `limits.${key}`, problem: `契约外键（只认 ${LIMIT_KEYS.join(' / ')}）` })
        continue
      }
      const value = role.limits[key]
      if (!Number.isInteger(value) || value < 0 || value > 1e9) {
        problems.push({ path: `limits.${key}`, problem: '必须是 0..1e9 的整数；0 表示无该能力，不是无限' })
      }
    }
    for (const key of LIMIT_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(role.limits, key)) {
        problems.push({ path: `limits.${key}`, problem: '必须显式写（0 就是 0，不靠缺省）' })
      }
    }
  }

  if (typeof role.modelRoute !== 'string' || role.modelRoute.trim() === '') {
    problems.push({ path: 'modelRoute', problem: "必须是非空字符串（'inherit' 表示继承运行时）" })
  }

  if (problems.length > 0) {
    return fail(E_ORG_CONTRACT_INVALID, `岗位「${role.name ?? '?'}」不合约。`, { fields: problems })
  }
  return { ok: true, role: { ...role } }
}

/**
 * 校验 member（公司人，不是团队编制成员）。
 * 与 src/members.js 的 crew 不同：crew 生命周期只到一张工单结束，member 跨工单常驻。
 * 两者在代码里同名会在三个月内变成一个 bug，所以这里叫 member，那边仍叫成员编制。
 * @param {unknown} member
 */
export function validateMember(member) {
  if (!member || typeof member !== 'object' || Array.isArray(member)) {
    return fail(E_ORG_CONTRACT_INVALID, '成员必须是对象。', { fields: [{ path: 'member', problem: '不是对象' }] })
  }

  const problems = keyProblems(member, MEMBER_KEYS)

  checkId(member.id, /^mem_[a-z0-9]{6,32}$/, 'id', problems, 'mem_ 加 6–32 位小写字母数字')
  checkName(member.name, 32, 'name', problems)

  if (typeof member.roleId !== 'string' || member.roleId.trim() === '') {
    problems.push({ path: 'roleId', problem: '必须是非空字符串（一个人一个主岗位，不做多岗）' })
  }

  if (member.imAccounts === null || typeof member.imAccounts !== 'object' || Array.isArray(member.imAccounts)) {
    problems.push({ path: 'imAccounts', problem: '必须是对象' })
  } else {
    for (const [channel, account] of Object.entries(member.imAccounts)) {
      if (!IM_CHANNEL_IDS.includes(channel)) {
        problems.push({ path: `imAccounts.${channel}`, problem: `不在九条渠道内（${IM_CHANNEL_IDS.join(' / ')}）` })
      }
      if (typeof account !== 'string' || account.trim() === '') {
        problems.push({ path: `imAccounts.${channel}`, problem: '必须是非空字符串（账号，不是凭据）' })
      }
    }
  }

  if (!MEMBER_STATUS.includes(member.status)) {
    problems.push({ path: 'status', problem: `只能是 ${MEMBER_STATUS.join(' / ')}` })
  }

  if (typeof member.joinedAt !== 'string' || Number.isNaN(Date.parse(member.joinedAt))) {
    problems.push({ path: 'joinedAt', problem: '必须是能被 Date.parse 解析的 ISO 字符串' })
  }

  if (problems.length > 0) {
    return fail(E_ORG_CONTRACT_INVALID, `成员「${member.name ?? '?'}」不合约。`, { fields: problems })
  }
  return { ok: true, member: { ...member } }
}

/**
 * 校验 kbScope（知识域）。
 * `collection` 是隔离单位，不是文件路径：路径能被 `..`、软链、大小写、
 * Unicode 归一化绕过（macOS 上 HFS+ 大小写不敏感，Finance 与 finance 是同一个目录）。
 * 一个受正则约束的标识符才是可枚举、可判等的命名空间。
 * @param {unknown} scope
 */
export function validateKbScope(scope) {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) {
    return fail(E_ORG_CONTRACT_INVALID, '知识域必须是对象。', { fields: [{ path: 'kbScope', problem: '不是对象' }] })
  }

  const problems = keyProblems(scope, KB_SCOPE_KEYS)

  checkId(scope.id, /^kb_[a-z0-9-]{2,32}$/, 'id', problems, 'kb_ 加 2–32 位小写字母数字或连字符')
  checkName(scope.name, 32, 'name', problems)

  if (typeof scope.collection !== 'string' || !/^[a-z][a-z0-9_]{2,31}$/.test(scope.collection)) {
    problems.push({
      path: 'collection',
      problem: '必须是 3–32 位、以小写字母开头的标识符（只用小写字母/数字/下划线）：路径能被大小写与 .. 绕过，标识符不能',
    })
  }

  checkStringArray(scope.readRoles, 'readRoles', problems)
  checkStringArray(scope.writeRoles, 'writeRoles', problems)

  if (!Number.isInteger(scope.retentionDays) || scope.retentionDays < 0 || scope.retentionDays > 3650) {
    problems.push({ path: 'retentionDays', problem: '必须是 0（永久）或 1..3650 的整数' })
  }

  if (problems.length > 0) {
    return fail(E_ORG_CONTRACT_INVALID, `知识域「${scope.name ?? '?'}」不合约。`, { fields: problems })
  }
  return { ok: true, kbScope: { ...scope } }
}

/**
 * 校验整份组织存档：四实体逐个校验 → 唯一性 → 引用完整性。
 * 引用顺序固定：先验形状（各自不合约就先报形状），再验引用（形状对了才谈指向）。
 * 反过来会让「字段类型写错」被报成「引用的 id 不存在」，查错方向被带偏。
 * @param {{org?: unknown, roles?: unknown, members?: unknown, kbScopes?: unknown}} state
 * @param {{surfaceIds?: readonly string[]}} [env]
 */
export function validateOrgState(state, env = {}) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    return fail(E_ORG_CONTRACT_INVALID, '组织存档必须是对象。', {
      fields: [{ path: 'state', problem: '不是对象' }],
    })
  }

  const problems = []
  const extra = Object.keys(state).filter((key) => !['org', 'roles', 'members', 'kbScopes'].includes(key))
  if (extra.length > 0) {
    problems.push({ path: 'state', problem: `契约外字段：${extra.join('、')}（只认 org / roles / members / kbScopes）` })
  }

  // org：单例，允许缺失（还没建公司），给了就必须合规。
  let org = null
  if (state.org !== undefined && state.org !== null) {
    const checked = validateOrg(state.org)
    if (!checked.ok) return checked
    org = checked.org
  }

  // 三个集合：必须是数组；缺失按空数组处理（空公司是合法起点）。
  const collect = (key, checker) => {
    const raw = state[key]
    if (raw === undefined || raw === null) return []
    if (!Array.isArray(raw)) {
      problems.push({ path: key, problem: '必须是数组' })
      return []
    }
    const out = []
    raw.forEach((item, index) => {
      const checked = checker(item)
      if (checked.ok) out.push(checked.role ?? checked.member ?? checked.kbScope)
      else problems.push(...(checked.fields ?? [{ path: `${key}[${index}]`, problem: checked.message }]).map((field) => ({
        path: `${key}[${index}].${field.path}`,
        problem: field.problem,
      })))
    })
    return out
  }

  const roles = collect('roles', (item) => validateRole(item, env))
  const members = collect('members', validateMember)
  const kbScopes = collect('kbScopes', validateKbScope)

  if (problems.length > 0) {
    return fail(E_ORG_CONTRACT_INVALID, '组织存档里有不合约的条目。', { fields: problems })
  }

  // 唯一性：id 与 collection 各查一遍。
  const duplicateOf = (list, key) => {
    const seen = new Set()
    const dups = []
    for (const item of list) {
      if (seen.has(item[key])) dups.push(item[key])
      seen.add(item[key])
    }
    return dups
  }
  const dupRoleIds = duplicateOf(roles, 'id')
  const dupMemberIds = duplicateOf(members, 'id')
  const dupCollections = duplicateOf(kbScopes, 'collection')
  const dupScopeIds = duplicateOf(kbScopes, 'id')
  if (dupRoleIds.length + dupMemberIds.length + dupCollections.length + dupScopeIds.length > 0) {
    return fail(E_ORG_CONTRACT_INVALID, '存档里有重复 id / collection。', {
      fields: [
        ...dupRoleIds.map((id) => ({ path: 'roles', problem: `重复 role.id：${id}` })),
        ...dupMemberIds.map((id) => ({ path: 'members', problem: `重复 member.id：${id}` })),
        ...dupScopeIds.map((id) => ({ path: 'kbScopes', problem: `重复 kbScope.id：${id}` })),
        ...dupCollections.map((name) => ({ path: 'kbScopes', problem: `重复 collection：${name}` })),
      ],
    })
  }

  // 引用完整性：四处，逐条查，一次报全（不要查到一个就返回，会让人来回跑四趟）。
  const roleIds = new Set(roles.map((role) => role.id))
  const scopeIds = new Set(kbScopes.map((scope) => scope.id))
  const dangling = []

  for (const member of members) {
    if (!roleIds.has(member.roleId)) {
      dangling.push({ path: `members.${member.id}.roleId`, problem: `指向不存在的岗位：${member.roleId}` })
    }
  }
  for (const role of roles) {
    for (const scopeId of role.kbScopes) {
      if (!scopeIds.has(scopeId)) {
        dangling.push({ path: `roles.${role.id}.kbScopes`, problem: `指向不存在的知识域：${scopeId}` })
      }
    }
  }
  for (const scope of kbScopes) {
    for (const roleId of scope.readRoles) {
      if (!roleIds.has(roleId)) {
        dangling.push({ path: `kbScopes.${scope.id}.readRoles`, problem: `指向不存在的岗位：${roleId}` })
      }
    }
    for (const roleId of scope.writeRoles) {
      if (!roleIds.has(roleId)) {
        dangling.push({ path: `kbScopes.${scope.id}.writeRoles`, problem: `指向不存在的岗位：${roleId}` })
      }
    }
  }

  if (dangling.length > 0) {
    return fail(E_ORG_DANGLING_REF, `有 ${dangling.length} 处引用指向不存在的实体。`, { fields: dangling })
  }

  return { ok: true, state: { org, roles, members, kbScopes } }
}

/**
 * 一条知识域对某个岗位是否可读 / 可写。
 * @param {{readRoles?: string[], writeRoles?: string[]}} scope
 * @param {string} roleId
 * @returns {{ read: boolean, write: boolean }}
 */
export function scopeAccessFor(scope, roleId) {
  const readRoles = Array.isArray(scope?.readRoles) ? scope.readRoles : []
  const writeRoles = Array.isArray(scope?.writeRoles) ? scope.writeRoles : []
  return { read: readRoles.includes(roleId), write: writeRoles.includes(roleId) }
}

/**
 * 一个岗位允许触达的 collection 集合 —— 这是「绑定即上限」里那个上限。
 * @param {{kbScopes?: string[]}} role
 * @param {Array<{id: string, collection: string}>} kbScopes
 * @returns {string[]}
 */
export function collectionsFor(role, kbScopes) {
  const bound = new Set(Array.isArray(role?.kbScopes) ? role.kbScopes : [])
  const out = []
  for (const scope of Array.isArray(kbScopes) ? kbScopes : []) {
    if (bound.has(scope.id) && typeof scope.collection === 'string' && !out.includes(scope.collection)) {
      out.push(scope.collection)
    }
  }
  return out
}
