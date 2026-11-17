/**
 * 冒烟测试：工作区健康那一句话（t12-B「把已经算好的健康送到主会话」）。
 *
 * 覆盖的是三条口径，不是排版：
 *   ① 取不到的项照实说「读不到」，**绝不填 0**（computeHealth 不给键 → 本层不许补数）；
 *   ② 真的读到 0 就出 0（别把「0 张」也写成读不到，那等于把信息也一起丢了）；
 *   ③ 清单读不全（degradedListing）时明说数字只覆盖读到的那部分。
 *
 * 另外钉住落点：这句话只随「终态回流」那次投递一起走（同一次 deliver、同一行 append），
 * 不新开通道、不加定时器 —— 用假 deliver 数调用次数就能证。
 *
 * 跑法：node plugins/dsh-butler/tests/suite-health-note.mjs（也由 tests/smoke.mjs 汇总执行）
 */

import { handleTerminalReport } from '../src/host/index.js'
import { healthNoteOf } from '../src/host/wake.js'
import { createWorkOrderStore } from '../src/services/work-order-store.js'
import { createLogger } from '../src/lib/log.js'

let failed = 0
const lines = []

function ok(name, condition, detail) {
  if (condition) {
    lines.push(`PASS  ${name}`)
    return
  }
  failed += 1
  lines.push(`FAIL  ${name}${detail ? `  ←  ${detail}` : ''}`)
}

/** 记下 warn，用来证「读不到清单时留一句话给人查」而不是静默吞掉。 */
function captureLogger() {
  const warns = []
  const logger = createLogger('error')
  return { logger: { ...logger, warn: (message) => warns.push(String(message)) }, warns }
}

/** 一张看起来正常的单（不卡）。 */
const freshOrder = (id, status) => ({ id, status, updated_at: new Date().toISOString(), goal: `${id} 的目标` })

// ① 没有 store / store 不会 list：这句不发，但不报错。
ok('没给 store 时整句为空（回流是附加动作，取不到就不发）', healthNoteOf({}) === '', JSON.stringify(healthNoteOf({})))
ok('store 上没有 list 时整句为空', healthNoteOf({ store: {} }) === '', JSON.stringify(healthNoteOf({ store: {} })))

// ② list 抛错：不发这一句，但留一条 warn 说明为什么跳过。
{
  const { logger, warns } = captureLogger()
  const line = healthNoteOf({ store: { list: () => { throw new Error('盘炸了') } }, logger })
  ok('list 抛错时整句为空，不抛', line === '', JSON.stringify(line))
  ok('list 抛错时留一条 warn，且写明「不影响上面的结论」', warns.length === 1 && warns[0].includes('这句播报跳过') && warns[0].includes('盘炸了'), JSON.stringify(warns))
}

// ③ list 返回不像清单的形状：同样不发。
ok('list 非 ok 时整句为空', healthNoteOf({ store: { list: () => ({ ok: false }) } }) === '', 'ok=false')
ok('list 没带 workOrders 数组时整句为空', healthNoteOf({ store: { list: () => ({ ok: true }) } }) === '', 'missing workOrders')

// ④ 三项都读得到：三项都写出来，且不出现「读不到」。
// 注意「未终结」的集合不在本层定义：这里只钉「本层照抄 aggregateBacklog 的 open」，
// 拿 cancelled（两套集合都算终结）当那个不算的样本，避免把口径之争焊进断言。
// （口径本身有一处待定已报队长：dashboard.js:274 的终结集是 completed/cancelled/archived/done，
//  state-machine.js:45 的 TERMINAL_STATUSES 是 closed/cancelled —— 真数据里 closed 会被算成未终结。）
{
  const orders = [freshOrder('wo-a', 'running'), freshOrder('wo-b', 'cancelled'), freshOrder('wo-c', 'reported')]
  const line = healthNoteOf({ store: { list: () => ({ ok: true, workOrders: orders, degradedListing: null }) }, runningSessions: [{ id: 's1' }, { id: 's2' }] })
  ok('三项齐时以「工作区健康：」开头、以句号收尾', line.startsWith('工作区健康：') && line.endsWith('。'), line)
  ok('在跑会话按注入的清单条数说', line.includes('在跑会话 2 个'), line)
  ok('未终结张数按 backlog 的 open 说（cancelled 不算）', line.includes('未终结工单 2 张'), line)
  ok('真读到 0 张卡住就出 0（不是「读不到」）', line.includes('卡住超 24 小时的工单 0 张') && !line.includes('读不到'), line)
}

// ⑤ 卡住的判定与看板同一套：running 且 updated_at 距今超 24 小时算一张。
{
  const stale = { id: 'wo-stale', status: 'running', updated_at: new Date(Date.now() - 30 * 60 * 60 * 1000).toISOString() }
  const line = healthNoteOf({
    store: { list: () => ({ ok: true, workOrders: [stale, freshOrder('wo-ok', 'running')], degradedListing: null }) },
    runningSessions: [],
  })
  ok('超 24 小时没动的 running 单算一张卡住', line.includes('卡住超 24 小时的工单 1 张'), line)
}

// ⑥ 没注入会话清单：照实说读不到，绝不填 0。
{
  const line = healthNoteOf({ store: { list: () => ({ ok: true, workOrders: [freshOrder('wo-a', 'confirmed')], degradedListing: null }) } })
  ok('没注入在跑清单时写「读不到：在跑会话」，不写 0 个', line.includes('读不到：在跑会话') && !line.includes('在跑会话 0 个'), line)
  ok('读不到那句点明「不填 0」并指向看板查原因', line.includes('不填 0') && line.includes('看板'), line)
  ok('另一项仍然照常给数（缺一项不等于整句作废）', line.includes('未终结工单 1 张'), line)
}

// ⑦ 三项全缺：明说读不到，不写「一切正常」。
{
  const line = healthNoteOf({ store: { list: () => ({ ok: true, workOrders: [], degradedListing: null }) }, runningSessions: undefined })
  ok('三项全缺时明说「读不到健康数据」', line.includes('读不到健康数据'), line)
  ok('三项全缺时明确写「这三项不填 0」，且句子里没有任何 0 个/0 张', line.includes('这三项不填 0') && !line.includes('0 个') && !line.includes('0 张'), line)
}

// ⑧ 清单读不全：数字只覆盖读到的那部分，得说出来。
{
  const line = healthNoteOf({
    store: { list: () => ({ ok: true, workOrders: [freshOrder('wo-a', 'running')], degradedListing: { code: 'E_WORK_ORDER_ROOT_UNREADABLE', message: '读不出落盘根' } }) },
    runningSessions: [{ id: 's1' }],
  })
  ok('降级清单时明说「只覆盖读到的那部分」', line.includes('工单清单读不全') && line.includes('只覆盖读到的那部分'), line)
}

// ⑨ 落点：随终态回流那次投递一起走，一次 deliver，两行。
{
  const store = createWorkOrderStore({ logger: createLogger('error') })
  const made = store.store.create({ goal: '健康播报落点测试单', meta: { origin_session: 'origin-sess' } })
  const id = made.workOrder.meta.id
  store.store.advance(id, 'confirmed', 'user')
  store.store.advance(id, 'dispatched', 'butler')
  store.store.advance(id, 'running', 'executor')
  store.store.recordDispatch(id, ['T1'])

  const calls = []
  const deliver = async (sessionId, text) => { calls.push({ sessionId, text }); return { ok: true } }
  const result = await handleTerminalReport(
    { workOrderId: id, taskId: 'T1', outcome: 'succeeded', summary: ['结论一行'] },
    { store: store.store, logger: createLogger('error'), deliver, settings: { defaultModel: { provider: '', model: '', reasoningEffort: '' }, butlerSessionId: 'butler-sess' } },
  )
  const note = calls[1]?.text ?? ''
  ok('第二条投递仍然只投一次、投给主会话', calls.length === 2 && calls[1].sessionId === 'butler-sess', JSON.stringify(calls.map((call) => call.sessionId)))
  ok('结论那句还在最前面（没被健康那句挤掉）', note.startsWith(`工单 ${id}：`) && note.includes('（succeeded）。要细看回会话。'), note)
  ok('健康那句紧跟在结论后面，另起一行', note.includes('\n工作区健康：') && note.indexOf('\n工作区健康：') > note.indexOf('要细看回会话。'), note)
  ok('健康那句不给会话清单时照实说读不到，不填 0 个', note.includes('读不到：在跑会话') && !note.includes('在跑会话 0 个'), note)
  ok('状态推进不受影响', result.ok === true && result.status === 'reported' && result.butlerWoken === true, JSON.stringify({ status: result.status, butlerWoken: result.butlerWoken }))
}

// ⑩ 反例保护：健康那句为空时，投递正文不许留空行或半句壳。
{
  const store = createWorkOrderStore({ logger: createLogger('error') })
  const made = store.store.create({ goal: '健康取不到时的正文测试单', meta: { origin_session: 'origin-sess' } })
  const id = made.workOrder.meta.id
  store.store.advance(id, 'confirmed', 'user')
  store.store.advance(id, 'dispatched', 'butler')
  store.store.advance(id, 'running', 'executor')
  store.store.recordDispatch(id, ['T1'])
  // 只让健康那一路拿不到清单：get/advance 照常，list 抛错。
  const broken = { ...store.store, list: () => { throw new Error('清单读不出来') } }
  const calls = []
  const deliver = async (sessionId, text) => { calls.push({ sessionId, text }); return { ok: true } }
  const result = await handleTerminalReport(
    { workOrderId: id, taskId: 'T1', outcome: 'succeeded', summary: ['结论一行'] },
    { store: broken, logger: createLogger('error'), deliver, settings: { defaultModel: { provider: '', model: '', reasoningEffort: '' }, butlerSessionId: 'butler-sess' } },
  )
  const note = calls[1]?.text ?? ''
  ok(
    '健康取不到时正文只有结论一行，不留空行、不留半句壳',
    note.startsWith(`工单 ${id}：`) && note.endsWith('（succeeded）。要细看回会话。') && !note.includes('\n') && !note.includes('工作区健康'),
    JSON.stringify(note),
  )
  ok('健康取不到时回流仍然成功', result.ok === true && result.butlerWoken === true, JSON.stringify({ ok: result.ok, butlerWoken: result.butlerWoken }))
}

console.log(lines.join('\n'))
console.log(`\n${lines.length - failed}/${lines.length} 通过${failed ? `，${failed} 条失败` : ''}`)
process.exit(failed === 0 ? 0 : 1)
