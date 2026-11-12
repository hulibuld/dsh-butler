/**
 * 确认卡 —— 只有三样：一个具体样例 + 三条不做的事 + 一句风险人话。
 *
 * 依据：任务书 §八。只放这三样，是因为「我理解你要的是 X」那种复述校对
 * 是全流程里最难的一次抽象校对，压给最不会校对的人只会退化成点头。
 *
 * 本文件只管结构与校验；话术在 src/prompts/confirm.md ——
 * 文案频改不该发版，换一句话不该动代码。
 */

import { CODES, fail } from '../lib/errors.js'
import { COMMANDS, findCommand } from '../commands/index.js'

/** 恰好三段，顺序固定。多一段、少一段都不是合格的确认卡。 */
export const CONFIRM_FIELDS = Object.freeze(['sample', 'notDoing', 'riskLine'])

/** 「三条不做的事」条数写死：2 条或 4 条都算不合格。 */
export const NOT_DOING_COUNT = 3

/** 样例只有两种形状：现成东西的指向，或一张示意图。不许现做——现做算一次派活。 */
export const SAMPLE_KINDS = Object.freeze(['ref', 'mock'])

/**
 * 风险人话：键是 `${external_side_effect}|${reversibility}`。
 * 只答两个问题——别人能不能看到、删不删得掉。不写抽象代价。
 */
export const RISK_LINES = Object.freeze({
  'false|reversible': '这条只动你本机的东西，改坏了能退回去。',
  'false|replayable': '这条在本机跑一遍，跑坏了重跑一次就行。',
  'false|irreversible': '这条会删掉东西，删了就找不回来。',
  'true|reversible': '这条别人能看到，删得掉。',
  'true|replayable': '这条别人能看到，发出去还能再发一遍更正。',
  'true|irreversible': '这条别人能看到，发出去就收不回来。',
})

/**
 * 本版可点的撤销路径。两条都指向真能跑的东西，不写概念。
 * 第一条是「停在派活之前」，第二条是「把包摘掉」——本版没有 butler_cancel 动作，
 * 所以不编一个不存在的 /butler-cancel。
 */
export const CANCEL_PATHS = Object.freeze([
  {
    kind: 'command',
    ref: '/dsh-plugin-team --action=status --work-order=<工单 id>',
    effect: '先看状态；停在 plan 就没派活，不派即不产生副作用',
  },
  {
    kind: 'command',
    ref: 'pnpm remove dsh-butler',
    effect: '卸载整包：命令 / 工具 / 服务 / 订阅按注册反序回收',
  },
])

const ALLOWED_CARD_KEYS = new Set([
  ...CONFIRM_FIELDS,
  'externalSideEffect',
  'reversibility',
  'cancelPath',
])

/**
 * @param {unknown} value
 * @returns {'true'|'false'|null}
 */
function normalizeBool(value) {
  if (value === true || value === 'true') return 'true'
  if (value === false || value === 'false') return 'false'
  return null
}

/**
 * 把 external_side_effect + reversibility 翻成一句风险人话。
 *
 * @param {boolean|string} externalSideEffect
 * @param {string} reversibility
 * @returns {{ ok: true, line: string } | { ok: false, code: string, message: string, fields?: object[] }}
 */
export function riskLineOf(externalSideEffect, reversibility) {
  const side = normalizeBool(externalSideEffect)
  if (side === null) {
    return fail(CODES.TASK_CONTRACT_INVALID, 'external_side_effect 只能是 true 或 false，没别的情形。', {
      fields: [{ path: 'externalSideEffect', problem: '只接受 true / false' }],
    })
  }

  const rev = String(reversibility ?? '').trim()
  const key = `${side}|${rev}`
  if (!Object.prototype.hasOwnProperty.call(RISK_LINES, key)) {
    return fail(CODES.TASK_CONTRACT_INVALID, `reversibility 只能是 reversible / replayable / irreversible，现在是「${rev || '空'}」。`, {
      fields: [{ path: 'reversibility', problem: '只接受 reversible / replayable / irreversible' }],
    })
  }

  return { ok: true, line: RISK_LINES[key] }
}

/**
 * 撤销路径必须指向一个真的能点的东西：`/` 开头的命令去 COMMANDS 里查注册，
 * pnpm / npm 放行，其余一律拒。
 *
 * @param {{ kind?: string, ref?: string }} cancelPath
 * @returns {{ ok: true, kind: string, ref: string } | { ok: false, code: string, message: string, fields?: object[], supported?: string[] }}
 */
export function checkCancelPath(cancelPath) {
  const kind = String(cancelPath?.kind ?? '').trim()
  const ref = String(cancelPath?.ref ?? '').trim()

  if (kind !== 'command' && kind !== 'button') {
    return fail(CODES.TASK_CONTRACT_INVALID, `撤销路径的 kind 只能是 command 或 button，现在是「${kind || '空'}」。`, {
      fields: [{ path: 'cancelPath.kind', problem: '只接受 command / button' }],
    })
  }

  if (ref === '') {
    return fail(CODES.TASK_CONTRACT_INVALID, '撤销路径是空的：必须指向一个真能点的命令或按钮，不写概念。', {
      fields: [{ path: 'cancelPath.ref', problem: '必须非空' }],
    })
  }

  if (kind === 'button') return { ok: true, kind, ref }

  const head = ref.split(/\s+/)[0]
  if (head.startsWith('/')) {
    if (!findCommand(COMMANDS, head)) {
      return fail(CODES.CHAIN_UNKNOWN, `撤销路径指向的命令没注册过：${head}`, {
        supported: COMMANDS.map((definition) => definition.id),
        fields: [{ path: 'cancelPath.ref', problem: '这条斜杠命令不在 COMMANDS 里' }],
      })
    }
    return { ok: true, kind, ref }
  }

  if (/^(pnpm|npm)\s/.test(ref)) return { ok: true, kind, ref }

  return fail(CODES.CHAIN_UNKNOWN, `撤销路径不是一个能执行的命令：${ref}`, {
    supported: COMMANDS.map((definition) => definition.id).concat(['pnpm remove dsh-butler']),
    fields: [{ path: 'cancelPath.ref', problem: '以 / 、pnpm 或 npm 开头' }],
  })
}

/**
 * @param {object} sample
 * @param {object[]} fields
 * @returns {string}
 */
function readSample(sample, fields) {
  if (!sample || typeof sample !== 'object') {
    fields.push({
      path: 'sample',
      problem: '缺样例：必须给一个现成东西的指向（kind=ref）或一张示意图（kind=mock）',
    })
    return ''
  }

  const kind = String(sample.kind ?? '').trim()
  if (!SAMPLE_KINDS.includes(kind)) {
    fields.push({ path: 'sample.kind', problem: '只接受 ref / mock；不许现做，现做算一次派活' })
    return ''
  }

  if (kind === 'ref') {
    const ref = String(sample.ref ?? '').trim()
    if (ref === '') {
      fields.push({ path: 'sample.ref', problem: 'ref 必须能直接打开（绝对路径 / URL / issue 号）' })
    }
    return ref
  }

  const description = String(sample.description ?? '').trim()
  if (description === '') {
    fields.push({ path: 'sample.description', problem: 'mock 要用一句话说清这张示意图画的是什么' })
  }
  return `（示意图）${description}`
}

/**
 * @param {unknown} notDoing
 * @param {object[]} fields
 * @returns {string[]}
 */
function readNotDoing(notDoing, fields) {
  const list = Array.isArray(notDoing) ? notDoing.map((item) => String(item ?? '').trim()) : []
  if (list.length !== NOT_DOING_COUNT) {
    fields.push({
      path: 'notDoing',
      problem: `必须恰好 ${NOT_DOING_COUNT} 条，现在是 ${list.length} 条`,
    })
    return []
  }
  list.forEach((item, index) => {
    if (item === '') fields.push({ path: `notDoing[${index}]`, problem: '这条是空的' })
  })
  return list
}

/**
 * @param {object} card
 * @param {object[]} fields
 * @returns {string}
 */
function readRiskLine(card, fields) {
  const explicit = String(card.riskLine ?? '').trim()
  if (explicit !== '') return explicit

  const computed = riskLineOf(card.externalSideEffect, card.reversibility)
  if (computed.ok) return computed.line

  for (const field of computed.fields ?? []) fields.push(field)
  return ''
}

/**
 * 撤销路径单独检查，不合格时保留原错误码与 supported 列表。
 *
 * 不能把它折进「确认卡字段不合格」的 E_TASK_CONTRACT_INVALID 里：
 * 「/ 开头但没注册」和「样例没给」是两类问题，前者用户需要知道有哪些命令可用。
 *
 * @param {unknown} cancelPath
 * @returns {object}
 */
function readCancelPath(cancelPath) {
  const candidate = cancelPath === undefined || cancelPath === null ? CANCEL_PATHS[0] : cancelPath
  return checkCancelPath(candidate)
}

/**
 * 渲染确认卡。恰好三样；多传一个键就整张拒。
 *
 * 撤销行不是一个「样」，是一个可点动作，所以单独一行、不占 CONFIRM_FIELDS。
 *
 * @param {{ sample?: object, notDoing?: string[], riskLine?: string, externalSideEffect?: boolean|string, reversibility?: string, cancelPath?: object }} card
 * @returns {{ ok: true, text: string, fieldCount: number, cancelPath: object } | { ok: false, code: string, message: string, fields: object[] }}
 */
export function renderConfirmCard(card = {}) {
  const fields = []

  for (const key of Object.keys(card ?? {})) {
    if (!ALLOWED_CARD_KEYS.has(key)) {
      fields.push({
        path: key,
        problem: '确认卡只放三样（样例 / 三条不做 / 一句风险），这是多余的第四样',
      })
    }
  }

  const cancelChecked = readCancelPath(card.cancelPath)
  if (!cancelChecked.ok) {
    return fail(cancelChecked.code, cancelChecked.message, {
      fields: cancelChecked.fields ?? [],
      supported: cancelChecked.supported,
    })
  }
  const cancelPath = { kind: cancelChecked.kind, ref: cancelChecked.ref }

  const sampleLine = readSample(card.sample, fields)
  const notDoingLines = readNotDoing(card.notDoing, fields)
  const riskLine = readRiskLine(card, fields)

  if (fields.length > 0) {
    return fail(CODES.TASK_CONTRACT_INVALID, '确认卡不合格：按下表 path 逐条改，改完重发同一句请求。', { fields })
  }

  const lines = [
    `样例：${sampleLine}`,
    '',
    '不做的事：',
    ...notDoingLines.map((line, index) => `  ${index + 1}. ${line}`),
    '',
    `风险：${riskLine}`,
    '',
    `撤销：${cancelPath.ref}`,
  ]

  return {
    ok: true,
    text: lines.join('\n'),
    fieldCount: CONFIRM_FIELDS.length,
    cancelPath,
  }
}
