/**
 * /butler 命令本体 —— 管家一屏入口（小白默认路径）。
 * 只做三件事：参数归一 → 调 pluginTeam 服务 → 返回结构化数据。
 * 不写状态机（在 services/work-order-store.js）、不新建取数路径（面板只调 listWorkOrders）、
 * 不派活（派活仍由 /dsh-plugin-team 的显式动作或自动判定负责）。
 */

import { CODES, fail } from '../lib/errors.js'
import { SERVICE_NAME } from '../services/team-service.js'
import { teamHandler } from './dsh-plugin-team.js'
import { collectDashboard, renderDashboard } from '../services/dashboard.js'
import { aggregateCostByDimension, renderCostReport } from '../services/cost-ledger.js'
import { guideDoctor } from '../core/guide.js'
import { renderAttentionLines } from '../services/attention-budget.js'
import { ROLE_IDS, roleNameOf } from '../org/matrix.js'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

/** 角色 id → 中文名，给成本账当标签用；不在册的原样显示。 */
const ROLE_LABELS = Object.freeze(Object.fromEntries(ROLE_IDS.map((id) => [id, roleNameOf(id)])))

/**
 * 读成本账本。与 dashboard 的 createFsIo().readLedger 同一条路径、同一份文件。
 * @param {string} [home]
 * @returns {Promise<object>}
 */
async function readLedgerFrom(home) {
  const base = typeof home === 'string' && home !== '' ? home : ''
  if (base === '') throw new Error('没有 DSH 根目录，读不到成本账本')
  const raw = await readFile(join(base, 'storages', 'cost-meter', 'ledger.json'), 'utf8')
  return JSON.parse(raw)
}

/**
 * 面板第一屏：先一行「最多打断一次」的那条，再一句 digest，最后才是工单列表。
 * 只读 board 对象（service.listWorkOrders 的返回体），不取数、不写盘。dashboard 分支复用
 * renderAttentionLines 的同一份措辞，所以两处不会各说一套。
 * @param {object} board
 * @returns {string}
 */
function renderBoard(board) {
  const lines = []
  for (const line of renderAttentionLines(board?.attentionBudget)) lines.push(line)
  const workOrders = Array.isArray(board?.workOrders) ? board.workOrders : []
  if (workOrders.length === 0) {
    lines.push('面板上没有工单。')
    return lines.join('\n')
  }
  lines.push(`工单 ${workOrders.length} 张（钉住 > 卡住 > 等你动手 > 已收工）：`)
  workOrders.forEach((item, index) => {
    const flags = []
    if (item?.pinned === true) flags.push('钉住')
    if (item?.stalled === true) flags.push('卡住')
    if (item?.needsYou === true) flags.push('等你动手')
    const text =
      typeof item?.digest === 'string' && item.digest.trim() !== ''
        ? item.digest.trim()
        : typeof item?.goal === 'string' && item.goal.trim() !== ''
          ? item.goal.trim()
          : '（没有目标句）'
    lines.push(`  ${index + 1}. ${text}${flags.length > 0 ? `（${flags.join('、')}）` : ''}`)
  })
  return lines.join('\n')
}

/**
 * 把 /butler 的原话拆成结构参数。只认五个短写：show / pin / unpin / cleanup / doctor，
 * 其余按一句话目标处理。
 * @param {string} rawInput
 * @returns {{ mode: string, objective: string, workOrderId: string, pinned?: boolean, rewriteGuide?: boolean }}
 */
export function parseInvocation(rawInput) {
  const text = String(rawInput ?? '').trim()
  if (text === '') return { mode: 'board', objective: '', workOrderId: '' }

  const tokens = text.split(/\s+/).filter(Boolean)
  const head = tokens[0]

  if (head === 'pin' || head === 'unpin') {
    return { mode: head, objective: '', workOrderId: tokens[1] ?? '', pinned: head === 'pin' }
  }
  if (head === 'cleanup') return { mode: 'cleanup', objective: '', workOrderId: '' }
  if (head === 'dashboard') return { mode: 'dashboard', objective: '', workOrderId: '' }
  if (head === 'cost') return { mode: 'cost', objective: '', workOrderId: '' }
  if (head === 'doctor') {
    return { mode: 'doctor', objective: '', workOrderId: '', rewriteGuide: tokens.includes('--rewrite-guide') }
  }
  if (head === 'show' || head === 'status') return { mode: 'show', objective: '', workOrderId: tokens[1] ?? '' }

  return { mode: 'auto', objective: text, workOrderId: '' }
}

/**
 * `/butler doctor` 的文字报告。四项状态，一项一行，末行给「接下来做什么」。
 * @param {{ file: string, statePath: string, exists: boolean, firstRunDone: boolean, guideVersion?: number, action?: string, message?: string }} report
 * @returns {string}
 */
function renderDoctor(report) {
  const lines = ['管家自检：']
  lines.push(`  桌面说明文件：${report.exists ? '在' : '不在'}（${report.file}）`)
  lines.push(`  首次标记：${report.firstRunDone ? '已记录' : '未记录'}（${report.statePath}）`)
  if (typeof report.guideVersion === 'number') lines.push(`  说明版本：v${report.guideVersion}`)
  if (report.message) lines.push(`  注意：${report.message}`)
  if (report.action === 'wrote') lines.push('  刚重写了一份说明文件，并已打开到 Finder。')
  else if (!report.exists) lines.push('  想要一份说明：/butler doctor --rewrite-guide')
  return lines.join('\n')
}

/**
 * @param {{ host: object, config: object, logger: object, service?: object }} runtime
 * @param {object} input 宿主 invocation（含 rawInput）或已解析的对象
 * @returns {Promise<object>}
 */
export async function butlerHandler(runtime, input) {
  const parsed = input && typeof input.rawInput === 'string'
    ? parseInvocation(input.rawInput)
    : { mode: 'board', objective: '', workOrderId: '', ...(input && typeof input === 'object' ? input : {}) }

  // dashboard 不依赖 pluginTeam 服务：它读的是宿主落盘与目录，不是工单状态机。
  if (parsed.mode === 'dashboard') {
    const snapshot = await collectDashboard({
      config: runtime?.config,
      logger: runtime?.logger,
      home: runtime?.home,
      workOrderRoot: runtime?.workOrderRoot,
      snapshots: runtime?.snapshots,
    })
    return { ok: true, mode: 'dashboard', snapshot, text: renderDashboard(snapshot) }
  }

  // cost：三维成本账。复用 dashboard 那条 IO 读法，不新开一条取数路径 ——
  // 两条路径各自读账本，迟早会在「读没读到」这件事上给出不同答案。
  if (parsed.mode === 'cost') {
    let ledger
    try {
      ledger = typeof runtime?.readLedger === 'function'
        ? await runtime.readLedger()
        : await readLedgerFrom(runtime?.home)
    } catch (error) {
      // 读不到不是错误：账本本来就可能还没生成。report 会把「不可得」与原因说出来。
      ledger = undefined
    }
    const result = aggregateCostByDimension(ledger, { roleLabels: ROLE_LABELS })
    return { ok: true, mode: 'cost', cost: result, text: renderCostReport(result).join('\n') }
  }

  const service = runtime?.service
    ?? (typeof runtime?.host?.get === 'function' ? runtime.host.get(SERVICE_NAME) : undefined)
    ?? runtime?.host?.[SERVICE_NAME]

  // doctor 不需要工单服务：它查的是桌面说明文件与状态标记。
  if (parsed.mode === 'doctor') {
    if (typeof runtime?.workOrderRoot !== 'string' || runtime.workOrderRoot === '') {
      return fail(CODES.TASK_CONTRACT_INVALID, 'doctor 需要知道工单落盘根才能找到状态文件：装配时没拿到 workOrderRoot。', {
        fields: [{ path: 'workOrderRoot', problem: '必须非空' }],
      })
    }
    const report = guideDoctor({ workOrderRoot: runtime.workOrderRoot, rewrite: parsed.rewriteGuide === true })
    return { ok: true, mode: 'doctor', ...report, text: renderDoctor(report) }
  }

  if (!service || typeof service !== 'object') {
    return fail(CODES.HOST_API_MISSING, 'pluginTeam 服务没挂上，管家面板读不到工单。', {
      missing: [SERVICE_NAME],
      nextStep: {
        install: '确认 dsh-butler 已启用（pluginTeam 服务由它自己提供，不再有第二个插件）',
        where: 'DSH 插件列表 → 本地插件 → dsh-butler → 启用',
        back: '启用后重发同一句请求（命令名仍是 /butler）',
      },
    })
  }

  if (parsed.mode === 'board') {
    const board = await service.listWorkOrders({})
    if (!board || board.ok !== true) return board
    // 结构化字段原样透传（workOrders / attentionBudget / degradedListing 都还在），
    // 只额外带一份面板文字，给宿主直接显示用。
    return { ...board, text: renderBoard(board) }
  }
  if (parsed.mode === 'cleanup') return service.cleanupWorkOrders({})

  if (parsed.mode === 'pin' || parsed.mode === 'unpin') {
    const id = typeof parsed.workOrderId === 'string' ? parsed.workOrderId.trim() : ''
    if (id === '') {
      return fail(CODES.TASK_CONTRACT_INVALID, `${parsed.mode} 需要工单号：/butler ${parsed.mode} <工单 id>。`, {
        fields: [{ path: 'work-order', problem: '必须是非空字符串' }],
      })
    }
    return service.pinWorkOrder({ workOrderId: id, pinned: parsed.pinned !== false })
  }

  if (parsed.mode === 'show') {
    const id = typeof parsed.workOrderId === 'string' ? parsed.workOrderId.trim() : ''
    if (id === '') {
      return fail(CODES.TASK_CONTRACT_INVALID, 'show 需要工单号：/butler show <工单 id>。', {
        fields: [{ path: 'work-order', problem: '必须是非空字符串' }],
      })
    }
    return service.statusWorkOrder({ workOrderId: id })
  }

  // auto：交给 teamHandler 的自动动作（无工单号 → plan；有工单号 → 按状态分流）。
  return teamHandler(runtime, { objective: parsed.objective })
}
