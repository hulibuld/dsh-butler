#!/usr/bin/env node
/**
 * SSE 端到端验证（契约 §3.1 / §3.2）—— t8 的核心证据。
 *
 * 跑法：
 *   node scripts/verify/verify-sse-live.mjs
 *
 * 退出码：0 全通过；1 有失败；77 跳过（本机缺 cordis 或监听不了端口）。
 *
 * 这条脚本要证明的东西，一句话：**业务动作真的会在客户端那只 EventSource 上变成一帧。**
 *
 * 所以它不用假通道、不数「emit 返回值」：
 *   1. 起一个真 `node:http` 服务器，handler 就用 `src/web/routes.js` 的 `eventsRoute`
 *      （跟宿主里挂上去的是同一个函数）；
 *   2. 用真 `fetch` 建流，读 `text/event-stream`，先确认首帧 `: connected`；
 *   3. 在**另一条真实路径**上触发变更 —— 调 `built.service.statusWorkOrder()`、
 *      `built.service.pinWorkOrder()`、`recordAudit()`、`handleTerminalReport()`，
 *      全是生产代码里那几个函数本体，不是替身；
 *   4. 断言 3 秒内收到 `data: {...}` 帧，`card` 与 `reason` 都对得上。
 *
 * 顺带验证三件容易漏的事：
 *   - 桥没挂上（`attachChangedChannel` 没被调）时，同样这些业务动作**一声不响**（不抛、不发）；
 *   - 通道 dispose 之后，已建立的流会被 destroy（客户端读到流结束，不是挂着不动）；
 *   - 全程没有定时器：帧只由业务调用产生，等 1 秒也不会有心跳。
 *
 * 为什么这个脚本不 import cordis：SSE 通道与路由都不依赖 cordis，用真 http 服务器就能
 * 完整走通。cordis 那层（子 fiber、inject、卸载）由 verify-real-context.mjs 负责。
 */

import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG = resolve(HERE, '..', '..')

const quiet = { debug() {}, info() {}, warn() {}, error() {} }

const rows = []
function record(name, ok, evidence) {
  rows.push({ name, ok, evidence })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${evidence ? ` —— ${evidence}` : ''}`)
}
async function guard(name, fn) {
  try {
    const evidence = await fn()
    record(name, true, evidence)
  } catch (error) {
    record(name, false, `抛错：${error instanceof Error ? error.message : String(error)}`)
  }
}
function expect(condition, message) {
  if (!condition) throw new Error(message)
}

/**
 * 读一条 SSE 流，直到拿到想要的 data: 帧数、流结束、或超时。
 *
 * 注意 `reader.read()` 会一直挂着等数据（SSE 本来就该静默等），所以不能靠
 * 「循环里看表」控制时限 —— 必须让读和计时器赛跑，谁先到就用谁的结果。
 */
async function readFrames(response, { wantData = 1, timeoutMs = 3000 } = {}) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const frames = []
  let ended = false
  const deadline = Date.now() + timeoutMs
  let timer
  const timeout = new Promise((done) => {
    timer = setTimeout(() => done({ timedOut: true }), Math.max(0, timeoutMs))
  })
  try {
    while (Date.now() < deadline) {
      const raced = await Promise.race([
        reader.read().then(
          (chunk) => ({ chunk }),
          // 服务端 destroy 时对端拿到的是流错误（"terminated"），不是 done —— 那同样是流结束。
          () => ({ chunk: { done: true, terminated: true } }),
        ),
        timeout,
      ])
      if (raced.timedOut) break
      const chunk = raced.chunk
      if (chunk.done) {
        ended = true
        break
      }
      buffer += decoder.decode(chunk.value, { stream: true })
      let index = buffer.indexOf('\n\n')
      while (index !== -1) {
        const block = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        for (const line of block.split('\n')) {
          if (line.startsWith('data: ')) frames.push(JSON.parse(line.slice(6)))
          else if (line.startsWith(':')) frames.push({ comment: line.slice(1).trim() })
        }
        index = buffer.indexOf('\n\n')
      }
      if (frames.filter((frame) => !frame.comment).length >= wantData) break
    }
  } finally {
    clearTimeout(timer)
    try {
      await reader.cancel()
    } catch {
      /* 已经关了 */
    }
  }
  return { frames, ended }
}

const { createEventChannel } = await import(join(PKG, 'src', 'web', 'events.js'))
const { attachChangedChannel, emitChanged, changedChannelCount } = await import(join(PKG, 'src', 'web', 'changed.js'))
const { eventsRoute, BRIDGE_PATHS } = await import(join(PKG, 'src', 'web', 'routes.js'))
const { createWorkOrderStore } = await import(join(PKG, 'src', 'services', 'work-order-store.js'))
const { createTeamService } = await import(join(PKG, 'src', 'services', 'team-service.js'))
const { normalizeConfig } = await import(join(PKG, 'src', 'config.js'))
const { recordAudit } = await import(join(PKG, 'src', 'core', 'audit.js'))
const { handleTerminalReport } = await import(join(PKG, 'src', 'host', 'wake.js'))

const tempRoot = mkdtempSync(join(tmpdir(), 'butler-sse-'))

// ---- 夹具：真 http 服务器 + 真通道 + 真服务 ----
const channel = createEventChannel({ log: quiet })
const handler = eventsRoute({ channel })
const server = createServer((req, res) => {
  handler(req, res)
})

const listening = await new Promise((done) => {
  server.once('error', (error) => done({ error }))
  server.listen(0, '127.0.0.1', () => done({ port: server.address().port }))
})
if (listening.error) {
  console.log(`SKIP  监听不了本地端口（${listening.error.message}），本机不适用`)
  rmSync(tempRoot, { recursive: true, force: true })
  process.exit(77)
}

const endpoint = `http://127.0.0.1:${listening.port}${BRIDGE_PATHS.events}`

await guard('首个连上来的客户端拿到 200 与 text/event-stream，首帧是 : connected', async () => {
  const detach = attachChangedChannel(channel)
  try {
    const response = await fetch(endpoint, { headers: { accept: 'text/event-stream' } })
    expect(response.status === 200, `状态码不是 200：${response.status}`)
    expect(
      String(response.headers.get('content-type')).startsWith('text/event-stream'),
      `content-type 不对：${response.headers.get('content-type')}`,
    )
    const { frames } = await readFrames(response, { wantData: 99, timeoutMs: 400 })
    const comment = frames.find((frame) => frame.comment === 'connected')
    expect(comment !== undefined, `首帧不是 ': connected'，实际 ${JSON.stringify(frames)}`)
    return `content-type=${response.headers.get('content-type')}；首帧 ': connected'`
  } finally {
    detach()
  }
})

await guard('工单状态查询（真 service 调用）在 3 秒内推出一帧 card:board', async () => {
  const host = {
    get(name) {
      if (name !== 'agentTeams') return undefined
      return {
        createTask: async (caller, req) => ({ id: req.subject }),
        updateTask: async () => ({}),
        listTasks: () => [],
        sendMessage: async () => ({ messageId: 'm1' }),
      }
    },
  }
  const store = createWorkOrderStore({ logger: quiet, root: join(tempRoot, 'work_orders') })
  const built = createTeamService({ host, config: normalizeConfig().config, logger: quiet, store: store.store })
  const planned = await built.service.planWorkOrder({ objective: '做一个剪贴板插件' })
  expect(planned.ok === true, `plan 失败：${JSON.stringify(planned)}`)
  const workOrderId = planned.workOrderId

  const detach = attachChangedChannel(channel)
  try {
    const response = await fetch(endpoint, { headers: { accept: 'text/event-stream' } })
    expect(response.status === 200, `建流失败：${response.status}`)
    const reading = readFrames(response, { wantData: 1, timeoutMs: 3000 })

    // 真业务调用：生产代码里 commands/dsh-plugin-team.js 的 status 分支走的就是这个函数。
    const read = await built.service.statusWorkOrder({ workOrderId })
    expect(read.ok === true, `statusWorkOrder 失败：${JSON.stringify(read)}`)

    const { frames } = await reading
    const data = frames.filter((frame) => !frame.comment)
    expect(data.length >= 1, `3 秒内没收到 data: 帧，收到 ${JSON.stringify(frames)}`)
    const frame = data[0]
    expect(frame.type === 'changed', `帧 type 不对：${frame.type}`)
    expect(frame.card === 'board', `帧 card 不是 board：${frame.card}`)
    expect(frame.reason === 'team-service:statusWorkOrder', `帧 reason 不对：${frame.reason}`)
    expect(typeof frame.at === 'string' && frame.at.includes('T'), `帧 at 不是 ISO：${frame.at}`)
    expect(frame.fingerprint === undefined, `board 帧不该带 fingerprint：${frame.fingerprint}`)
    return `收到 ${JSON.stringify(frame)}`
  } finally {
    detach()
  }
})

await guard('钉住/取消钉住（真 service 调用）也推 board 帧，且帧形状仍是五字段', async () => {
  const store = createWorkOrderStore({ logger: quiet, root: join(tempRoot, 'work_orders2') })
  const host = {
    get(name) {
      if (name !== 'agentTeams') return undefined
      return { createTask: async (c, r) => ({ id: r.subject }), updateTask: async () => ({}), listTasks: () => [], sendMessage: async () => ({}) }
    },
  }
  const built = createTeamService({ host, config: normalizeConfig().config, logger: quiet, store: store.store })
  const planned = await built.service.planWorkOrder({ objective: '做一个剪贴板插件' })

  const detach = attachChangedChannel(channel)
  try {
    const response = await fetch(endpoint, { headers: { accept: 'text/event-stream' } })
    const reading = readFrames(response, { wantData: 1, timeoutMs: 3000 })
    const pinned = await built.service.pinWorkOrder({ workOrderId: planned.workOrderId, pinned: true })
    expect(pinned.ok === true, `pinWorkOrder 失败：${JSON.stringify(pinned)}`)
    const { frames } = await reading
    const frame = frames.filter((entry) => !entry.comment)[0]
    expect(frame !== undefined, '没收到帧')
    expect(frame.card === 'board', `card 不对：${frame.card}`)
    expect(frame.reason === 'team-service:pinWorkOrder', `reason 不对：${frame.reason}`)
    const keys = Object.keys(frame).sort().join(',')
    expect(keys === 'at,card,reason,type', `帧字段集不对：${keys}`)
    return JSON.stringify(frame)
  } finally {
    detach()
  }
})

await guard('审计落盘（真 recordAudit 调用）推出一帧 card:audit', async () => {
  const detach = attachChangedChannel(channel)
  try {
    const response = await fetch(endpoint, { headers: { accept: 'text/event-stream' } })
    const reading = readFrames(response, { wantData: 1, timeoutMs: 3000 })
    const audit = recordAudit(join(tempRoot, 'audit-root', 'work_orders'), { actor: 'butler', action: 'session.create', decision: 'allowed' })
    expect(audit.ok === true && audit.written === true, `审计没写成：${JSON.stringify(audit)}`)
    const { frames } = await reading
    const frame = frames.filter((entry) => !entry.comment)[0]
    expect(frame !== undefined, '没收到帧')
    expect(frame.card === 'audit', `card 不对：${frame.card}`)
    expect(frame.reason === 'core/audit:recordAudit', `reason 不对：${frame.reason}`)
    return JSON.stringify(frame)
  } finally {
    detach()
  }
})

await guard('终态报告推进工单（真 handleTerminalReport）推出一帧 card:board', async () => {
  const store = createWorkOrderStore({ logger: quiet, root: join(tempRoot, 'work_orders3') })
  const host = {
    get(name) {
      if (name !== 'agentTeams') return undefined
      return { createTask: async (c, r) => ({ id: r.subject }), updateTask: async () => ({}), listTasks: () => [], sendMessage: async () => ({}) }
    },
  }
  const built = createTeamService({ host, config: normalizeConfig().config, logger: quiet, store: store.store })
  const planned = await built.service.planWorkOrder({
    objective: '做一个剪贴板插件',
    origin_session: 'sess-e2e',
  })
  const dispatched = await built.service.dispatchWorkOrder({ workOrderId: planned.workOrderId, caller: { id: 'sess-e2e' } })
  expect(dispatched.ok === true, `dispatch 失败：${JSON.stringify(dispatched)}`)
  const taskId = dispatched.dispatched[0]

  const detach = attachChangedChannel(channel)
  try {
    const response = await fetch(endpoint, { headers: { accept: 'text/event-stream' } })
    const reading = readFrames(response, { wantData: 1, timeoutMs: 3000 })
    const handled = await handleTerminalReport(
      { workOrderId: planned.workOrderId, taskId, outcome: 'succeeded', summary: '做完了', evidence: 'smoke' },
      { store: store.store, logger: quiet, deliver: async () => ({ ok: true }) },
    )
    expect(handled.ok === true, `handleTerminalReport 失败：${JSON.stringify(handled)}`)
    expect(handled.status === 'reported', `状态没推进到 reported：${handled.status}`)
    const { frames } = await reading
    const frame = frames.filter((entry) => !entry.comment)[0]
    expect(frame !== undefined, '没收到帧')
    expect(frame.card === 'board', `card 不对：${frame.card}`)
    expect(frame.reason === 'host/wake:handleTerminalReport', `reason 不对：${frame.reason}`)
    return JSON.stringify(frame)
  } finally {
    detach()
  }
})

await guard('桥没挂上时同样的业务动作一声不响：不抛错、不发帧', async () => {
  // 此刻没有任何通道 attach（上一条 finally 已 detach）。
  expect(changedChannelCount() === 0, `还有 ${changedChannelCount()} 条通道没摘`)
  const responded = emitChanged('board', 'team-service:statusWorkOrder')
  expect(responded === false, 'emitChanged 应该返回 false')
  const store = createWorkOrderStore({ logger: quiet, root: join(tempRoot, 'work_orders4') })
  const built = createTeamService({ host: {}, config: normalizeConfig().config, logger: quiet, store: store.store })
  const planned = await built.service.planWorkOrder({ objective: '做一个剪贴板插件' })
  const pinned = await built.service.pinWorkOrder({ workOrderId: planned.workOrderId, pinned: true })
  expect(pinned.ok === true, `没有通道时 pin 不该失败：${JSON.stringify(pinned)}`)
  const audit = recordAudit(join(tempRoot, 'no-channel', 'work_orders'), { actor: 'butler', action: 'probe' })
  expect(audit.ok === true, `没有通道时审计不该失败：${JSON.stringify(audit)}`)
  return 'emitChanged→false，pin/audit 均 ok，全程无异常'
})

await guard('全程零定时器：连上 1 秒也不会有心跳/retry 帧', async () => {
  const detach = attachChangedChannel(channel)
  try {
    const response = await fetch(endpoint, { headers: { accept: 'text/event-stream' } })
    const { frames, ended } = await readFrames(response, { wantData: 99, timeoutMs: 1000 })
    const data = frames.filter((entry) => !entry.comment)
    expect(data.length === 0, `闲等时收到了数据帧：${JSON.stringify(data)}`)
    expect(ended === false, '流自己结束了（说明有人在 end/destroy）')
    return '1 秒静默，无 data 帧、无 retry、流保持打开'
  } finally {
    detach()
  }
})

await guard('通道 dispose 后存活连接被 destroy，客户端读到流结束', async () => {
  const throwaway = createEventChannel({ log: quiet })
  const throwawayHandler = eventsRoute({ channel: throwaway })
  const second = createServer((req, res) => throwawayHandler(req, res))
  const port = await new Promise((done) => second.listen(0, '127.0.0.1', () => done(second.address().port)))
  try {
    const response = await fetch(`http://127.0.0.1:${port}${BRIDGE_PATHS.events}`, { headers: { accept: 'text/event-stream' } })
    expect(response.status === 200, `建流失败：${response.status}`)
    const reading = readFrames(response, { wantData: 99, timeoutMs: 2000 })
    throwaway.dispose()
    const { ended } = await reading
    expect(ended === true, 'dispose 之后流没结束（可能用了 end 而不是 destroy，客户端会疯狂重连）')
    return 'dispose() → 对端读到 stream done'
  } finally {
    await new Promise((done) => second.close(done))
  }
})

await new Promise((done) => server.close(done))
rmSync(tempRoot, { recursive: true, force: true })

const passed = rows.filter((row) => row.ok).length
console.log('')
console.log(`合计 ${rows.length} 项，通过 ${passed} 项，失败 ${rows.length - passed} 项`)
process.exit(passed === rows.length ? 0 : 1)
