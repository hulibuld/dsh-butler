/**
 * t17：只覆盖独立复核判为未关闭的 4 项修复。
 *
 *   F-12       work-order-store.list() 读不出整单要报降级，不能呈现成「没有」
 *   tokens A   CODE_EXECUTION_TOKENS 短词不再切段误判（node_info / cmd_palette）
 *   buildDigest B  死分支已删（tail 仍只出现一次）
 *   F-04       BOARD_OUTPUT_SCHEMA 声明 7 个派生字段，且与实现返回的键集合对得上
 *   F-17(a)    残留锁原子接管（新鲜锁不抢、陈旧锁能接管、不留 .stale- 临时文件）
 *
 * 跑法：node tests/suite-repair2.mjs（也挂在 tests/smoke.mjs 的 SUITES 里）
 * 纪律：每条断言都要能失败；对应关系与反向验证命令写在 t17 完成说明里。
 */

import { mkdtempSync, readdirSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createWorkOrderStore } from '../src/services/work-order-store.js'
import { STORE_FILES } from '../src/core/paths.js'
import { withLock } from '../src/services/store-io.js'
import { createLogger } from '../src/lib/log.js'
import { toolsHitCodeExecution, budgetAttention } from '../src/services/attention-budget.js'
import { BOARD_OUTPUT_SCHEMA } from '../src/tools/index.js'
import { createTeamService } from '../src/services/team-service.js'
import { normalizeConfig } from '../src/config.js'

let total = 0
let failed = 0
const lines = []

function ok(name, condition, detail) {
  total += 1
  if (condition) {
    lines.push(`PASS  ${name}`)
    return
  }
  failed += 1
  lines.push(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
}

const logger = createLogger('error')

// ---------- F-12：读不出整单必须报降级 ----------
{
  const root = mkdtempSync(join(tmpdir(), 'dsh-butler-f12-'))
  const first = createWorkOrderStore({ root, logger })
  const one = first.store.create({ goal: 'F-12：快照将被删掉的单', template: 'standard', members: [] })
  const two = first.store.create({ goal: 'F-12：完好的单', template: 'standard', members: [] })
  const brokenId = one.workOrder.meta.id
  const brokenRev = one.workOrder.meta.rev
  const brokenPath = join(root, brokenId, `${brokenRev}.json`)
  const bytes = readFileSync(brokenPath)
  unlinkSync(brokenPath)

  const second = createWorkOrderStore({ root, logger })
  let threw = null
  let board = null
  try {
    board = second.store.list()
  } catch (error) {
    threw = error
  }
  const degraded = board ? board.degradedListing : null
  const unreadable = degraded && Array.isArray(degraded.unreadable) ? degraded.unreadable : []

  ok('F-12：删掉 <rev>.json 后 list() 不抛', threw === null, threw ? String(threw.message) : '')
  ok(
    'F-12：degradedListing 非空且 code=E_WORK_ORDER_INDEX_UNREADABLE',
    degraded !== null && degraded.code === 'E_WORK_ORDER_INDEX_UNREADABLE',
    degraded ? String(degraded.code) : 'null',
  )
  ok(
    'F-12：降级明细里带着读不出的那张单 id（读不到不呈现成「没有」）',
    unreadable.some((entry) => entry.id === brokenId),
    JSON.stringify(unreadable.map((entry) => entry.id)),
  )
  ok(
    'F-12：可读的另一张单仍在 workOrders 里（不是整列清空）',
    board !== null && board.workOrders.some((item) => item.id === two.workOrder.meta.id),
    board ? String(board.workOrders.length) : 'null',
  )

  writeFileSync(brokenPath, bytes)
  const third = createWorkOrderStore({ root, logger })
  const restored = third.store.list()
  ok('F-12：恢复 <rev>.json 后 degradedListing 回到 null', restored.ok === true && restored.degradedListing === null, JSON.stringify(restored.degradedListing))
}

// ---------- t18：F-12 热缓存捷径（同一实例内盘上文件被删也要报降级）----------
{
  const root = mkdtempSync(join(tmpdir(), 'dsh-butler-f12-hot-'))
  const store = createWorkOrderStore({ root, logger })
  const one = store.store.create({ goal: 't18：同一实例里快照将被删掉的单', template: 'standard', members: [] })
  const two = store.store.create({ goal: 't18：同一实例里完好的单', template: 'standard', members: [] })
  const brokenId = one.workOrder.meta.id
  const brokenRev = one.workOrder.meta.rev
  const brokenPath = join(root, brokenId, `${brokenRev}.json`)

  const before = store.store.list()
  ok('t18：同一实例建两张单后 degradedListing 为 null', before.ok === true && before.degradedListing === null, JSON.stringify(before.degradedListing))

  const bytes = readFileSync(brokenPath)
  unlinkSync(brokenPath)
  let threw = null
  let hot = null
  try {
    hot = store.store.list()
  } catch (error) {
    threw = error
  }
  const degraded = hot ? hot.degradedListing : null
  const entries = degraded && Array.isArray(degraded.unreadable) ? degraded.unreadable : []

  ok('t18：同一实例内删掉 <rev>.json 后再 list() 不抛', threw === null, threw ? String(threw.message) : '')
  ok(
    't18：热路径也报降级（degradedListing 非空且 code=E_WORK_ORDER_INDEX_UNREADABLE）',
    degraded !== null && degraded.code === 'E_WORK_ORDER_INDEX_UNREADABLE',
    degraded ? String(degraded.code) : 'null',
  )
  ok(
    't18：降级明细含被删那张的 id，且单项错误码指明快照读不出来',
    entries.some((entry) => entry.id === brokenId && entry.code === 'E_WORK_ORDER_SNAPSHOT_UNREADABLE'),
    JSON.stringify(entries),
  )
  ok(
    't18：另一张仍在 workOrders 里（不是整列清空）',
    hot !== null && hot.workOrders.some((item) => item.id === two.workOrder.meta.id),
    hot ? String(hot.workOrders.length) : 'null',
  )

  writeFileSync(brokenPath, bytes)
  const restored = store.store.list()
  ok('t18：恢复文件后同一实例的 degradedListing 回到 null', restored.ok === true && restored.degradedListing === null, JSON.stringify(restored.degradedListing))
}

// ---------- tokens A：短词不切段、长词仍切段 ----------
{
  ok(
    'tokens A：node_info / cmd_palette 不再被误判为执行第三方代码',
    toolsHitCodeExecution(['node_info']) === false && toolsHitCodeExecution(['cmd_palette']) === false,
    String(toolsHitCodeExecution(['node_info'])) + '/' + String(toolsHitCodeExecution(['cmd_palette'])),
  )
  ok(
    'tokens A：整名短词仍命中（bash / sh / exec）',
    toolsHitCodeExecution(['bash']) === true && toolsHitCodeExecution(['sh']) === true && toolsHitCodeExecution(['exec']) === true,
  )
  ok(
    'tokens A：长词切段仍命中（run_shell / python3 / run-python）',
    toolsHitCodeExecution(['run_shell']) === true && toolsHitCodeExecution(['python3']) === true && toolsHitCodeExecution(['run-python']) === true,
  )
}

// ---------- buildDigest B：死分支已删，tail 仍只出现一次 ----------
{
  const budget = budgetAttention({
    workOrders: [
      { id: 'd1', status: 'draft', attention: 'blocked', goal: '目标一' },
      { id: 'd2', status: 'draft', attention: 'blocked', goal: '目标二' },
    ],
  })
  const occurrences = budget.digest.split('（如 ').length - 1
  ok('buildDigest B：tail 仍只出现一次且整句以句号收尾', occurrences === 1 && budget.digest.endsWith('。'), budget.digest)
}

// ---------- F-04：schema 声明 7 个派生字段，且与实现返回键集合对得上 ----------
{
  const wanted = ['humanStatus', 'needsYou', 'attention', 'digest', 'pinned', 'archived', 'stalled']
  const declared = BOARD_OUTPUT_SCHEMA?.properties?.workOrders?.items?.properties ?? {}
  const missingInSchema = wanted.filter((name) => declared[name] === undefined)
  ok('F-04：BOARD_OUTPUT_SCHEMA.workOrders.items 声明了 7 个派生字段', missingInSchema.length === 0, missingInSchema.join(','))

  const root = mkdtempSync(join(tmpdir(), 'dsh-butler-schema-'))
  const made = createWorkOrderStore({ root, logger })
  made.store.create({ goal: 'F-04：schema 对账用的单', template: 'standard', members: [] })
  const built = createTeamService({ host: {}, config: normalizeConfig().config, logger, store: made.store })
  const board = await built.service.listWorkOrders()
  const item = board.workOrders[0] ?? {}
  const absentInImpl = wanted.filter((name) => !(name in item))
  ok(
    'F-04：实现返回的每一项都真的带这 7 个键（schema 与实现逐字段对账）',
    board.ok === true && absentInImpl.length === 0,
    absentInImpl.join(','),
  )
}

// ---------- F-17(a)：残留锁原子接管 ----------
{
  const dir = mkdtempSync(join(tmpdir(), 'dsh-butler-lock-'))
  const lockPath = join(dir, STORE_FILES.lock)

  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), 'utf8')
  let freshError = null
  try {
    withLock(dir, () => 'should-not-run', { waitMs: 0, staleMs: 60_000 })
  } catch (error) {
    freshError = error
  }
  ok(
    'F-17(a)：新鲜锁不被抢，抛 E_STORE_LOCKED 且 retryable=true',
    freshError !== null && freshError.code === 'E_STORE_LOCKED' && freshError.retryable === true,
    freshError ? String(freshError.code) + '/' + String(freshError.retryable) : 'no-error',
  )

  const old = new Date(Date.now() - 120_000)
  utimesSync(lockPath, old, old)
  let ran = null
  let takeoverError = null
  try {
    ran = withLock(dir, () => 'ran', { waitMs: 0, staleMs: 30_000 })
  } catch (error) {
    takeoverError = error
  }
  const leftovers = readdirSync(dir).filter((name) => name.includes('.stale-'))
  ok('F-17(a)：陈旧锁能被接管并执行 run()', ran === 'ran', takeoverError ? String(takeoverError.code) : String(ran))
  ok('F-17(a)：接管后不留 .stale- 临时文件', leftovers.length === 0, leftovers.join(','))
}

if (failed > 0) process.exitCode = 1
process.stdout.write(`${lines.join('\n')}\n`)
process.stdout.write(`${total - failed}/${total} 通过\n`)
