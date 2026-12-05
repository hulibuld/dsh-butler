/**
 * 界面分区：role → 组件三态投影（show / deny / hide）。
 * 为什么这一层必须存在：现在人人看到的界面一模一样，八个岗位看到同一批卡。
 * `hide` 必须是「服务端没把这条发下去」，不是 `display:none`。后者在 DOM 里
 * 「翻出来」在物理上不可能。
 */

/** 五种既有卡片（与 client.js 的 WIDGET_TYPES 逐键相同）。 */
export const WIDGET_SURFACES = Object.freeze(['board', 'dashboard', 'audit', 'clock', 'notes'])

/** 两条不是卡、但同样按岗位决定看不看的东西。 */
export const STRIP_SURFACES = Object.freeze(['lampbar', 'quick'])

/** 本版新增的四个候选面（尚无渲染实现，投影表先落位）。 */
export const CANDIDATE_SURFACES = Object.freeze(['approvals', 'kbsearch', 'iminbox', 'costledger'])

/** 面全集：五个卡 + 两条 + 四个候选 = 11。顺序即界面上的排列顺序。 */
export const SURFACE_IDS = Object.freeze([...WIDGET_SURFACES, ...STRIP_SURFACES, ...CANDIDATE_SURFACES])

/** 三态取值，严格程度递增。 */
export const SURFACE_STATES = Object.freeze(['show', 'deny', 'hide'])

/**
 * 面的元数据：给人看的名字、是不是卡、被 deny 时那句人话。
 * `denyReason` 写在这里而不是散在各处：同一句话在界面与报错里必须一致，
 * 否则「界面上说找老板，报错里说找人事」——用户会照着错的那句去问。
 */
export const SURFACE_META = Object.freeze({
  board: {
    title: '工单看板',
    kind: 'card',
    denyReason: '看板按岗位开放，需要时请找你的上级要一张单。',
  },
  dashboard: {
    title: '仪表盘',
    kind: 'card',
    denyReason: '仪表盘汇总的是全公司数据，需要时请找老板或人事调取。',
  },
  audit: {
    title: '审计流',
    kind: 'card',
    denyReason: '审计流按岗位开放，需要时请找老板或人事调取。',
  },
  clock: {
    title: '时钟',
    kind: 'card',
    denyReason: '时钟按岗位开放。',
  },
  notes: {
    title: '便签',
    kind: 'card',
    denyReason: '便签按岗位开放。',
  },
  lampbar: {
    title: '状态灯柱',
    kind: 'strip',
    denyReason: '灯柱反映全公司负载，需要时请找老板或人事看。',
  },
  quick: {
    title: '快捷操作',
    kind: 'strip',
    denyReason: '快捷操作会改全局状态（静默 / 刷新 / 打开设置），只对在职岗位开放。',
  },
  approvals: {
    title: '审批队列',
    kind: 'card',
    denyReason: '审批队列只对需要批单的岗位开放。',
  },
  kbsearch: {
    title: '资料检索',
    kind: 'card',
    denyReason: '外部协作的资料由被指派的单临时开，不在常驻权限里。',
  },
  iminbox: {
    title: '消息盒子',
    kind: 'card',
    denyReason: '消息盒子只对需要对外回话的岗位开放。',
  },
  costledger: {
    title: '成本账',
    kind: 'card',
    denyReason: '成本账涉及公司经营数据，需要时请找老板或财务看。',
  },
})

/** 岗位 × 面的三态表。 会更安全 → deny；会让他在错误权限下反复尝试、或暴露不必要的组织信息 → hide。 */
export const SURFACE_MATRIX = Object.freeze({
  owner: Object.freeze({
    board: 'show',
    dashboard: 'show',
    audit: 'show',
    clock: 'show',
    notes: 'show',
    lampbar: 'show',
    quick: 'show',
    approvals: 'show',
    kbsearch: 'show',
    iminbox: 'show',
    costledger: 'show',
  }),
  manager: Object.freeze({
    board: 'show',
    dashboard: 'show',
    audit: 'deny',
    clock: 'show',
    notes: 'show',
    lampbar: 'show',
    quick: 'show',
    approvals: 'show',
    kbsearch: 'show',
    iminbox: 'show',
    costledger: 'deny',
  }),
  staff: Object.freeze({
    board: 'show',
    dashboard: 'show',
    audit: 'hide',
    clock: 'show',
    notes: 'show',
    lampbar: 'show',
    quick: 'deny',
    approvals: 'deny',
    kbsearch: 'show',
    iminbox: 'show',
    costledger: 'hide',
  }),
  finance: Object.freeze({
    board: 'show',
    dashboard: 'show',
    audit: 'deny',
    clock: 'show',
    notes: 'show',
    lampbar: 'show',
    quick: 'deny',
    approvals: 'show',
    kbsearch: 'show',
    iminbox: 'deny',
    costledger: 'show',
  }),
  hr: Object.freeze({
    board: 'show',
    dashboard: 'show',
    audit: 'show',
    clock: 'show',
    notes: 'show',
    lampbar: 'show',
    quick: 'deny',
    approvals: 'deny',
    kbsearch: 'show',
    iminbox: 'show',
    costledger: 'hide',
  }),
  intern: Object.freeze({
    board: 'show',
    dashboard: 'show',
    audit: 'hide',
    clock: 'show',
    notes: 'show',
    lampbar: 'show',
    quick: 'hide',
    approvals: 'hide',
    kbsearch: 'show',
    iminbox: 'hide',
    costledger: 'hide',
  }),
  guest: Object.freeze({
    board: 'show',
    dashboard: 'hide',
    audit: 'hide',
    clock: 'show',
    notes: 'deny',
    lampbar: 'hide',
    quick: 'hide',
    approvals: 'hide',
    kbsearch: 'deny',
    iminbox: 'hide',
    costledger: 'hide',
  }),
})

/**
 * 缺省：表里没写的面一律 hide。
 * 宁可少给，不可默认给。默认 show 一旦发生，就是「悄悄多开了一个入口」，
 * 而且没人会发现——因为没有第二个地方能对照出「这里本该不显示」。
 */
export const DEFAULT_SURFACE_STATE = 'hide'

/** 这个面在册吗。 */
export function hasSurface(surfaceId) {
  return SURFACE_IDS.includes(surfaceId)
}

/** 面的中文名。 */
export function surfaceTitleOf(surfaceId) {
  return SURFACE_META[surfaceId]?.title ?? String(surfaceId ?? '')
}

/**
 * 一个岗位对一个面的原始三态（含覆盖项与缺省）。
 * @param {string} roleId
 * @param {string} surfaceId
 * @param {object} [overrides] role.surfaces：只认在册面 id，值只认三态
 * @returns {'show'|'deny'|'hide'}
 */
export function stateFor(roleId, surfaceId, overrides = {}) {
  const override = overrides && Object.prototype.hasOwnProperty.call(overrides, surfaceId) ? overrides[surfaceId] : undefined
  if (override === 'show' || override === 'deny' || override === 'hide') return override
  const row = Object.prototype.hasOwnProperty.call(SURFACE_MATRIX, roleId) ? SURFACE_MATRIX[roleId] : null
  if (!row) return DEFAULT_SURFACE_STATE
  return Object.prototype.hasOwnProperty.call(row, surfaceId) ? row[surfaceId] : DEFAULT_SURFACE_STATE
}

/**
 * 投影：把一个岗位的面表裁成「界面该拿到的那一份」。
 * @param {string} roleId
 * @param {{surfaces?: object, order?: readonly string[]}} [options]
 * @returns {{
 */
export function projectSurfaces(roleId, options = {}) {
  const overrides = options.surfaces && typeof options.surfaces === 'object' ? options.surfaces : {}
  const order = Array.isArray(options.order) && options.order.length > 0 ? options.order : SURFACE_IDS
  const known = Object.prototype.hasOwnProperty.call(SURFACE_MATRIX, roleId)

  if (!known) {
    // 岗位不在册：零个面 + 一句原因。绝不「按默认全画」——那等于降级成谁都能看。
    return {
      roleId: String(roleId ?? ''),
      known: false,
      render: [],
      hidden: [...SURFACE_IDS],
      note: `岗位「${String(roleId ?? '')}」不在册，没有可渲染的界面；先确认岗位 id。`,
    }
  }

  const render = []
  const hidden = []
  for (const surfaceId of order) {
    if (!hasSurface(surfaceId)) {
      // order 里混进未知面：当作配置错误暴露出来，不静默跳过。
      hidden.push(surfaceId)
      continue
    }
    const state = stateFor(roleId, surfaceId, overrides)
    if (state === 'hide') {
      hidden.push(surfaceId)
      continue
    }
    const meta = SURFACE_META[surfaceId]
    render.push({
      id: surfaceId,
      title: meta.title,
      kind: meta.kind,
      state,
      // deny 必须带一句人话；show 带 null（不是空字符串——空字符串会被前端当成「有原因但没写」）。
      denyReason: state === 'deny' ? meta.denyReason : null,
    })
  }

  return {
    roleId,
    known: true,
    render,
    hidden,
    note: render.length === 0 ? '该岗位未配置界面（面表里没有任何 show / deny）。' : null,
  }
}

/**
 * 只取该岗位看得见的面 id —— 给「客户端不能持有全量表」这条规则用。
 * @param {string} roleId
 * @param {object} [overrides]
 * @returns {string[]}
 */
export function visibleSurfaceIds(roleId, overrides = {}) {
  return projectSurfaces(roleId, { surfaces: overrides }).render.map((item) => item.id)
}

/**
 * 对外投影：**发给客户端的那一份**，不含任何 hide 面的痕迹。
 * @param {string} roleId
 * @param {{surfaces?: object, order?: readonly string[]}} [options]
 * @returns {{ roleId: string, known: boolean, render: Array<object>, hiddenCount: number, note: string|null }}
 */
export function publicSurfaces(roleId, options = {}) {
  const projection = projectSurfaces(roleId, options)
  return {
    roleId: projection.roleId,
    known: projection.known,
    render: projection.render,
    hiddenCount: projection.hidden.length,
    note: projection.note,
  }
}

/**
 * 这个岗位能不能操作某个面。
 * 面层只用来「少发一次无谓请求」；真正的权限判定在动作层，端点必须独立判一次。
 * 把面层当权限用，是「客户端没显示所以不会调」的假设——直接 POST 就破了。
 * @param {string} roleId
 * @param {string} surfaceId
 * @param {object} [overrides]
 */
export function canUseSurface(roleId, surfaceId, overrides = {}) {
  return stateFor(roleId, surfaceId, overrides) === 'show'
}
