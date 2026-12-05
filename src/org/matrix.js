/**
 * role × action 权限矩阵 —— 岗位这一层「能不能做」的纯数据与纯函数。
 *   1. 纯数据 + 纯函数：不读盘、不读环境变量、不 import 带副作用的模块。
 *   2. 未知岗位返回 null，不是 deny 也不是 allow：调用方必须能区分
 *      「这个岗位不许」与「压根没有这个岗位」。前者给业务原因，后者是装配错误。
 *   3. 矩阵里没写的动作返回 undefined，不猜 deny。猜 deny 会让「以后新增动作」
 *   岗位 allow 的，仍要过一遍档位（readonly 会把可逆动作压成 ask、不可逆动作压成 deny）。
 */

/** 动作全集：现有 13 + 公司场景 9 = 22。顺序固定，界面与报错都按它排。 */
export const ACTIONS = Object.freeze([
  // 现有（与 src/core/permission.js 的 ACTION_GATES 逐键相同）
  'work-order.status',
  'work-order.list',
  'work-order.plan',
  'work-order.confirm',
  'work-order.pin',
  'work-order.cleanup',
  'work-order.dispatch',
  'work-order.report',
  'session.create',
  'plugin.install',
  'publish.execute',
  'file.delete',
  'file.overwrite',
  // 公司场景新增
  'kb.read',
  'kb.write',
  'kb.admin',
  'notice.send',
  'expense.submit',
  'expense.approve',
  'cost.view',
  'member.manage',
  'im.reply',
])

/** 公司场景新增的九个动作（`ACTIONS` 去掉前 13 项）。 */
export const COMPANY_ACTIONS = Object.freeze(ACTIONS.slice(13))

/**
 * 不可逆动作：删掉找不回、发出去收不回、装上去要卸。
 * 这张表是 `readonly` 档能改成 `deny` 的唯一依据——没有它，「仅可查看」
 * 就只能对删文件说「问一下就行」，档位名与行为自相矛盾。
 */
export const IRREVERSIBLE_ACTIONS = Object.freeze([
  'file.delete',
  'file.overwrite',
  'publish.execute',
  'plugin.install',
  'work-order.cleanup',
  'kb.write',
  'kb.admin',
  'notice.send',
  'expense.approve',
  'member.manage',
  'im.reply',
])

/**
 * 只读动作：仅看数据、不改任何东西。
 * 与 IRREVERSIBLE_ACTIONS 是一对，必须放在同一层、只此一份。
 * 本文件的判定序第 5 序之前（不收紧）。两处必须引用同一份——
 */
export const READ_ONLY_ACTIONS = Object.freeze([
  'work-order.status',
  'work-order.list',
  'work-order.report',
  'kb.read',
  'cost.view',
])

/** 这个动作是不是只读。 */
export function isReadOnly(action) {
  return typeof action === 'string' && READ_ONLY_ACTIONS.includes(action)
}

/** 三档取值，顺序即严格程度递增。 */
export const TIERS = Object.freeze(['allow', 'ask', 'deny'])

/** 七个岗位。初创公司 5–8 人规模；岗位再多，矩阵每一列都要重推一遍，误配概率线性上升。 */
export const ROLE_IDS = Object.freeze(['owner', 'manager', 'staff', 'finance', 'hr', 'intern', 'guest'])

/**
 * 岗位默认档位与硬禁。
 * `denies` 是 deny 的唯一载体：矩阵格里的每个 deny 都必须出现在这里。
 * 原因是判定序——`full` 档会短路掉「格子」这一层，碰不到 `denies`。
 * 把 deny 只写成格子值，等于「这个岗位在 normal 下不许」，换到 full 就放开了，
 * 「老板也不行」这句话就不成立。
 */
export const ROLE_DEFAULTS = Object.freeze({
  owner: {
    name: '老板',
    note: '全都能做，但破坏性动作仍要问一次',
    permissionMode: 'normal',
    denies: [],
    limits: { expenseApproveMax: 100000, kbMaxDocs: 10000 },
  },
  manager: {
    name: '部门经理',
    note: '管人管活的边界；花钱要批，改权限不行',
    permissionMode: 'normal',
    denies: ['plugin.install', 'publish.execute', 'kb.admin', 'member.manage'],
    limits: { expenseApproveMax: 5000, kbMaxDocs: 5000 },
  },
  staff: {
    name: '普通成员',
    note: '干活为主；碰不可逆动作一律问',
    permissionMode: 'normal',
    denies: [
      'work-order.cleanup',
      'plugin.install',
      'publish.execute',
      'kb.admin',
      'notice.send',
      'expense.approve',
      'cost.view',
      'member.manage',
    ],
    limits: { expenseApproveMax: 0, kbMaxDocs: 2000 },
  },
  finance: {
    name: '财务',
    note: '成本与报销的家；工单面收窄',
    permissionMode: 'normal',
    denies: [
      'work-order.dispatch',
      'work-order.cleanup',
      'file.delete',
      'plugin.install',
      'publish.execute',
      'kb.admin',
      'notice.send',
      'member.manage',
    ],
    limits: { expenseApproveMax: 50000, kbMaxDocs: 8000 },
  },
  hr: {
    name: '人事',
    note: '人、公告、审计；业务数据不碰',
    permissionMode: 'normal',
    denies: [
      'work-order.dispatch',
      'work-order.cleanup',
      'file.delete',
      'plugin.install',
      'publish.execute',
      'kb.admin',
      'expense.approve',
      'cost.view',
    ],
    limits: { expenseApproveMax: 0, kbMaxDocs: 5000 },
  },
  intern: {
    name: '实习生',
    note: '能看能提，不能推进、不能改',
    permissionMode: 'readonly',
    denies: [
      'work-order.pin',
      'work-order.confirm',
      'work-order.dispatch',
      'work-order.cleanup',
      'file.overwrite',
      'file.delete',
      'plugin.install',
      'publish.execute',
      'kb.write',
      'kb.admin',
      'notice.send',
      'expense.approve',
      'cost.view',
      'member.manage',
      'im.reply',
    ],
    limits: { expenseApproveMax: 0, kbMaxDocs: 500 },
  },
  guest: {
    name: '外部协作',
    note: '只看被指派的单，其余不存在',
    permissionMode: 'readonly',
    denies: [
      'work-order.plan',
      'work-order.pin',
      'work-order.confirm',
      'work-order.dispatch',
      'work-order.cleanup',
      'session.create',
      'file.overwrite',
      'file.delete',
      'plugin.install',
      'publish.execute',
      'kb.read',
      'kb.write',
      'kb.admin',
      'notice.send',
      'expense.submit',
      'expense.approve',
      'cost.view',
      'member.manage',
      'im.reply',
    ],
    limits: { expenseApproveMax: 0, kbMaxDocs: 0 },
  },
})

/**
 * 矩阵本体：role → action → 该岗位在 baseline 档位下的结果。
 * 每行写满 22 个动作，不留空：漏写一格与刻意不写，在代码里长得一样。
 * 这里是「编制假设」的常量，不是某个 role 存档；`role.cells` 可以覆盖它。
 */
export const MATRIX = Object.freeze({
  owner: Object.freeze({
    'work-order.status': 'allow',
    'work-order.list': 'allow',
    'work-order.plan': 'allow',
    'work-order.confirm': 'allow',
    'work-order.pin': 'allow',
    'work-order.cleanup': 'allow',
    'work-order.dispatch': 'allow',
    'work-order.report': 'allow',
    'session.create': 'allow',
    'plugin.install': 'ask',
    'publish.execute': 'ask',
    'file.delete': 'allow',
    'file.overwrite': 'allow',
    'kb.read': 'allow',
    'kb.write': 'allow',
    'kb.admin': 'ask',
    'notice.send': 'allow',
    'expense.submit': 'allow',
    'expense.approve': 'ask',
    'cost.view': 'allow',
    'member.manage': 'ask',
    'im.reply': 'allow',
  }),
  manager: Object.freeze({
    'work-order.status': 'allow',
    'work-order.list': 'allow',
    'work-order.plan': 'allow',
    'work-order.confirm': 'allow',
    'work-order.pin': 'allow',
    'work-order.cleanup': 'ask',
    'work-order.dispatch': 'allow',
    'work-order.report': 'allow',
    'session.create': 'allow',
    'plugin.install': 'deny',
    'publish.execute': 'deny',
    'file.delete': 'ask',
    'file.overwrite': 'allow',
    'kb.read': 'allow',
    'kb.write': 'allow',
    'kb.admin': 'deny',
    'notice.send': 'ask',
    'expense.submit': 'allow',
    'expense.approve': 'ask',
    'cost.view': 'ask',
    'member.manage': 'deny',
    'im.reply': 'allow',
  }),
  staff: Object.freeze({
    'work-order.status': 'allow',
    'work-order.list': 'allow',
    'work-order.plan': 'allow',
    'work-order.confirm': 'ask',
    'work-order.pin': 'ask',
    'work-order.cleanup': 'deny',
    'work-order.dispatch': 'ask',
    'work-order.report': 'allow',
    'session.create': 'allow',
    'plugin.install': 'deny',
    'publish.execute': 'deny',
    'file.delete': 'ask',
    'file.overwrite': 'ask',
    'kb.read': 'allow',
    'kb.write': 'ask',
    'kb.admin': 'deny',
    'notice.send': 'deny',
    'expense.submit': 'allow',
    'expense.approve': 'deny',
    'cost.view': 'deny',
    'member.manage': 'deny',
    'im.reply': 'allow',
  }),
  finance: Object.freeze({
    'work-order.status': 'allow',
    'work-order.list': 'allow',
    'work-order.plan': 'ask',
    'work-order.confirm': 'ask',
    'work-order.pin': 'ask',
    'work-order.cleanup': 'deny',
    'work-order.dispatch': 'deny',
    'work-order.report': 'allow',
    'session.create': 'allow',
    'plugin.install': 'deny',
    'publish.execute': 'deny',
    'file.delete': 'deny',
    'file.overwrite': 'ask',
    'kb.read': 'allow',
    'kb.write': 'ask',
    'kb.admin': 'deny',
    'notice.send': 'deny',
    'expense.submit': 'allow',
    'expense.approve': 'allow',
    'cost.view': 'allow',
    'member.manage': 'deny',
    'im.reply': 'ask',
  }),
  hr: Object.freeze({
    'work-order.status': 'allow',
    'work-order.list': 'allow',
    'work-order.plan': 'ask',
    'work-order.confirm': 'ask',
    'work-order.pin': 'ask',
    'work-order.cleanup': 'deny',
    'work-order.dispatch': 'deny',
    'work-order.report': 'allow',
    'session.create': 'allow',
    'plugin.install': 'deny',
    'publish.execute': 'deny',
    'file.delete': 'deny',
    'file.overwrite': 'ask',
    'kb.read': 'allow',
    'kb.write': 'ask',
    'kb.admin': 'deny',
    'notice.send': 'ask',
    'expense.submit': 'allow',
    'expense.approve': 'deny',
    'cost.view': 'deny',
    'member.manage': 'ask',
    'im.reply': 'ask',
  }),
  intern: Object.freeze({
    'work-order.status': 'allow',
    'work-order.list': 'allow',
    'work-order.plan': 'ask',
    'work-order.confirm': 'deny',
    'work-order.pin': 'deny',
    'work-order.cleanup': 'deny',
    'work-order.dispatch': 'deny',
    'work-order.report': 'allow',
    'session.create': 'allow',
    'plugin.install': 'deny',
    'publish.execute': 'deny',
    'file.delete': 'deny',
    'file.overwrite': 'deny',
    'kb.read': 'allow',
    'kb.write': 'deny',
    'kb.admin': 'deny',
    'notice.send': 'deny',
    'expense.submit': 'allow',
    'expense.approve': 'deny',
    'cost.view': 'deny',
    'member.manage': 'deny',
    'im.reply': 'deny',
  }),
  guest: Object.freeze({
    'work-order.status': 'allow',
    'work-order.list': 'allow',
    'work-order.plan': 'deny',
    'work-order.confirm': 'deny',
    'work-order.pin': 'deny',
    'work-order.cleanup': 'deny',
    'work-order.dispatch': 'deny',
    'work-order.report': 'allow',
    'session.create': 'deny',
    'plugin.install': 'deny',
    'publish.execute': 'deny',
    'file.delete': 'deny',
    'file.overwrite': 'deny',
    'kb.read': 'deny',
    'kb.write': 'deny',
    'kb.admin': 'deny',
    'notice.send': 'deny',
    'expense.submit': 'deny',
    'expense.approve': 'deny',
    'cost.view': 'deny',
    'member.manage': 'deny',
    'im.reply': 'deny',
  }),
})

/** 动作的中文名：报错与界面文案都从这里取，不在各处拼字符串。 */
export const ACTION_LABELS = Object.freeze({
  'work-order.status': '查看工单状态',
  'work-order.list': '列出工单',
  'work-order.plan': '建工单草案',
  'work-order.confirm': '确认工单',
  'work-order.pin': '固定工单',
  'work-order.cleanup': '清理工单',
  'work-order.dispatch': '派出工单',
  'work-order.report': '回报结果',
  'session.create': '新建会话',
  'plugin.install': '安装插件',
  'publish.execute': '执行发布',
  'file.delete': '删除文件',
  'file.overwrite': '覆盖文件',
  'kb.read': '查知识库',
  'kb.write': '写入知识库',
  'kb.admin': '管理知识域',
  'notice.send': '发全公司公告',
  'expense.submit': '提报销',
  'expense.approve': '批报销',
  'cost.view': '看成本账',
  'member.manage': '管人（建 / 停 / 改岗位）',
  'im.reply': '以公司身份回 IM',
})

/** 这个岗位在册吗。 */
export function hasRole(role) {
  return typeof role === 'string' && Object.prototype.hasOwnProperty.call(MATRIX, role)
}

/** 岗位中文名；不在册时原样回传，报错里能说清是哪个字符串。 */
export function roleNameOf(role) {
  const entry = hasRole(role) ? ROLE_DEFAULTS[role] : null
  return entry ? entry.name : String(role ?? '')
}

/** 这个动作在册吗。 */
export function hasAction(action) {
  return typeof action === 'string' && ACTIONS.includes(action)
}

/**
 * 取一个岗位对一个动作的矩阵格。
 * @param {string} role
 * @param {string} action
 * @returns {'allow'|'ask'|'deny'|undefined|null}
 *   null      = 岗位不在册（调用方当成装配错误，不要当成「无权」）
 *   undefined = 岗位在册、动作没写进矩阵（交给档位判，不猜）
 */
export function roleTierFor(role, action) {
  if (!hasRole(role)) return null
  const row = MATRIX[role]
  const name = typeof action === 'string' ? action : ''
  return Object.prototype.hasOwnProperty.call(row, name) ? row[name] : undefined
}

/** 一个岗位的整行（拷贝，防止调用方改到常量表）。 */
export function rowFor(role) {
  return hasRole(role) ? { ...MATRIX[role] } : null
}

/** 一个岗位的默认档位、硬禁与上限（拷贝）。 */
export function defaultsFor(role) {
  if (!hasRole(role)) return null
  const entry = ROLE_DEFAULTS[role]
  return {
    ...entry,
    denies: [...entry.denies],
    limits: { ...entry.limits },
    cells: { ...MATRIX[role] },
  }
}

/**
 * 组装一个可判定的 role 记录：把默认值、覆盖项合成一份纯数据。
 * @param {string} roleId
 * @param {{permissionMode?: string, denies?: string[], limits?: object, cells?: object}} [override]
 * @returns {{ ok: true, role: object } | { ok: false, code: string, message: string, fields: Array<{path: string, problem: string}> }}
 */
export function composeRole(roleId, override = {}) {
  if (!hasRole(roleId)) {
    return {
      ok: false,
      code: 'E_OUT_OF_SCOPE',
      message: `岗位「${String(roleId ?? '')}」不在册，只有 ${ROLE_IDS.join(' / ')}。`,
      fields: [{ path: 'role', problem: '不在册' }],
    }
  }

  const base = defaultsFor(roleId)
  const allowed = ['permissionMode', 'denies', 'limits', 'cells']
  const extra = Object.keys(override ?? {}).filter((key) => !allowed.includes(key))
  if (extra.length > 0) {
    return {
      ok: false,
      code: 'E_ORG_CONTRACT_INVALID',
      message: `岗位覆盖项出现契约外字段：${extra.join('、')}（只认 ${allowed.join(' / ')}）。`,
      fields: extra.map((key) => ({ path: key, problem: '契约外字段' })),
    }
  }

  const merged = {
    id: roleId,
    name: base.name,
    permissionMode: override.permissionMode ?? base.permissionMode,
    denies: override.denies ? [...override.denies] : base.denies,
    limits: { ...base.limits, ...(override.limits ?? {}) },
    cells: { ...base.cells, ...(override.cells ?? {}) },
  }
  return { ok: true, role: merged }
}

/**
 * 判一格：岗位这一层的最终结论（含档位合成与上限压制）。
 *   1.  role.denies 含该动作        → deny   岗位硬禁，任何档位不放宽
 *   2.  动作不在 ACTIONS 内          → ask    不猜「安全」
 *   3.  声明了上限且上限为 0         → deny   「矩阵写 allow 但上限为 0」不许静默放行
 *   4.  档位 readonly 且不可逆       → deny   档位名与行为对齐
 *   5.  只读动作 + 矩阵格 deny       → deny   岗位说不许就是不许（F4）
 *   6.  只读动作 + 矩阵格 ask        → ask    岗位要求批准
 *   7.  只读动作（矩阵无值/allow）   → allow  只读豁免只针对档位，不针对岗位
 *   8.  档位 full                    → allow  完全权限（denies 已在第 1 序挡过）
 *   9.  档位 readonly 且矩阵写 allow → ask    档位只收紧、不下放
 *   10. 矩阵格有值                   → 该值
 *   11. 其余                         → ask
 *   - **第 5 序不可省（F4）**：最早是无条件放行，staff 的 kb.read 改 deny 后判定仍是
 *   - **第 9 序必须有**：档位与矩阵是两层，各自都能收紧。少了它，readonly 档里岗位写
 * @param {{id?: string, permissionMode?: string, denies?: string[], limits?: object, cells?: object}} role
 * @param {string} action
 * @returns {{ decision: 'allow'|'ask'|'deny', reason: string, rule: number, role: string, action: string }}
 */
export function effectiveFor(role, action) {
  const name = typeof action === 'string' ? action : ''
  const roleId = typeof role?.id === 'string' ? role.id : ''
  const mode = role?.permissionMode === 'full' || role?.permissionMode === 'readonly' ? role.permissionMode : 'normal'
  const denies = Array.isArray(role?.denies) ? role.denies : []
  const cells = role?.cells && typeof role.cells === 'object' ? role.cells : {}
  const limits = role?.limits && typeof role.limits === 'object' ? role.limits : {}

  const verdict = (decision, reason, rule) => ({ decision, reason, rule, role: roleId, action: name })

  if (denies.includes(name)) return verdict('deny', '这个岗位永远不许：岗位硬禁，换档位也不放行。', 1)
  if (!hasAction(name)) return verdict('ask', '动作不在册：不猜「安全」，先问一次。', 2)
  if (name === 'expense.approve' && (limits.expenseApproveMax ?? 0) === 0) {
    return verdict('deny', '这个岗位没有报销审批额度（上限为 0），先由上级给额度。', 3)
  }
  if (mode === 'readonly' && IRREVERSIBLE_ACTIONS.includes(name)) {
    return verdict('deny', '仅可查看档下不可逆动作一律拒绝，问也不给。', 4)
  }
  // 只读动作在 readonly 档直接放行，必须先于「档位收紧」那一序判。
  //
  // 少了这一条的后果不是「多问一次」这么轻：readonly 档连看一眼都要批准，
  // 用户会以为系统坏了，然后把档位调成 full —— 正好绕开全部闸门。
  // 一个权限系统把用户逼向更松的档，方向就反了。
  //
  // **但岗位把这一格写成 deny 时，deny 必须赢。**
  // 这条是 F4：最早的写法是无条件放行，结果「staff 的 kb.read 改成 deny」之后
  // 判定仍是 allow rule5 —— 分域知识库最自然的诉求（把某个域的读关掉）恰好失效，
  // 而且失效得毫无声息：矩阵改了、测试全绿、行为不变。
  // 所以判据是「cells 有值就尊重 cells，无值才走只读放行」：
  // 只读的豁免只针对**档位**（readonly 不该收紧读操作），不针对**岗位**（岗位说不许就是不许）。
  const readOnlyCell = Object.prototype.hasOwnProperty.call(cells, name) ? cells[name] : undefined
  if (isReadOnly(name)) {
    if (readOnlyCell === 'deny') {
      return verdict('deny', '岗位把这条只读动作设为不许：只读豁免只管档位，不管岗位。', 50)
    }
    if (readOnlyCell === 'ask') {
      return verdict('ask', '岗位要求这条只读动作当场批准。', 51)
    }
    return verdict('allow', '只读动作：仅可查看档照常放行。', 5)
  }
  if (mode === 'full') return verdict('allow', '完全权限档：直接执行，审计照记。', 7)

  const cell = Object.prototype.hasOwnProperty.call(cells, name) ? cells[name] : undefined
  // 档位只收紧、不下放：岗位说 allow，但本机是「仅可查看」，压成 ask（rule 6）。
  // 少了这一条，readonly 档里「岗位写着 allow」的动作会原样放行，
  // 档位就只在矩阵没写的地方才有存在感——那等于没有档位。
  // 只读动作已在第 5 序放行，走不到这里。
  if (mode === 'readonly' && cell === 'allow') {
    return verdict('ask', '本机是仅可查看档：岗位允许也要问一次。', 6)
  }
  if (cell === 'allow' || cell === 'ask' || cell === 'deny') {
    return verdict(cell, cell === 'allow' ? '岗位允许，直接执行。' : cell === 'ask' ? '岗位要求当场批准。' : '岗位硬禁。', 8)
  }
  return verdict('ask', '矩阵没写这一格，按普通档兜底问一次。', 9)
}

/**
 * 走一遍矩阵：只回答「岗位这一层怎么说」，返回结构化结果。
 * @param {string} roleId
 * @param {string} action
 */
export function checkRoleAction(roleId, action) {
  if (!hasRole(roleId)) {
    return {
      ok: false,
      code: 'E_OUT_OF_SCOPE',
      message: `岗位「${String(roleId ?? '')}」不在册，只有 ${ROLE_IDS.join(' / ')}。`,
      supported: [...ROLE_IDS],
    }
  }
  const composed = composeRole(roleId)
  const name = typeof action === 'string' ? action : ''
  const judged = effectiveFor(composed.role, name)
  return { ok: true, roleId, action: name, ...judged }
}

/**
 * 一句话说明这一格的后果。界面与报错共用，避免两处措辞不一致。
 * @param {string} roleId
 * @param {string} action
 * @returns {string}
 */
export function explain(roleId, action) {
  const label = ACTION_LABELS[action] ?? action
  const who = roleNameOf(roleId)
  if (!hasRole(roleId)) return `岗位「${who}」不在册，先确认岗位 id。`
  const judged = effectiveFor(composeRole(roleId).role, action)
  if (judged.decision === 'deny') return `${who}不能「${label}」：${judged.reason}`
  if (judged.decision === 'ask') return `${who}「${label}」要当场批准：${judged.reason}`
  return `${who}可以直接「${label}」。`
}
