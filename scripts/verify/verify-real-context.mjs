#!/usr/bin/env node
/**
 * t7 真实装配验证：把本插件装进**真 cordis Context**，证明它能被激活并跑完 apply。
 *
 * 为什么需要这一层：`npm run smoke` 用的是假 ctx（tests/suite-hub.mjs 的 makeHost），
 * 假 ctx 的属性读取永远不抛，所以「`inject` 写错形态 → fiber 永不激活」和
 * 「裸读未声明服务 → apply 抛 cannot get property」这两类问题在假 ctx 上一个都照不出来。
 * 这里用真的 `new Context()` + `ctx.plugin({name, inject, apply})` 复现宿主装插件的路径。
 *
 * 跑法：node plugins/dsh-butler/scripts/verify/verify-real-context.mjs
 * 退出码：0 = 全部通过；1 = 有失败项；77 = 本机找不到 cordis（跳过，不算失败）。
 *
 * 原则：
 *   - 只用被测包自己的 `{ name, inject, apply }` 导出，不复制装配逻辑；
 *   - cordis 按候选路径探测（它不装进 profile 的 node_modules，而在 dsh 安装目录里）；
 *   - 断言照真宿主行为写：缺必需服务要抛**结构化错误**，而不是抛 Proxy 的 inject 错。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG = resolve(HERE, '..', '..')

const rows = []
const quietLogger = { debug() {}, info() {}, warn() {}, error() {} }
function record(name, ok, evidence) {
  rows.push({ name, ok: Boolean(ok), evidence: String(evidence) })
}
async function guard(name, fn) {
  try {
    const out = await fn()
    record(name, out.ok, out.evidence)
    return out
  } catch (error) {
    record(name, false, '抛错：' + (error && error.message ? error.message : String(error)))
    return { ok: false }
  }
}

/**
 * 找出 cordis 的实体位置。它不随 profile 的 node_modules 一起装，
 * 而是在 dsh 自己的安装目录里；从插件目录 `import('@deepseek-ai/cordis')` 会 ERR_MODULE_NOT_FOUND。
 *
 * @returns {string | null} 可直接 import 的 cordis 入口文件绝对路径
 */
/**
 * 列出 /Applications 下所有 .app 目录，名字带 DeepSeek 的排前面。
 *
 * 不写死应用名：改过名的、装了新旧两版的、放在别处的都能找到。
 *
 * @returns {string[]}
 */
function listAppBundles() {
  const roots = ['/Applications', join(homedir(), 'Applications')]
  const named = []
  const rest = []
  for (const root of roots) {
    let entries
    try {
      entries = readdirSync(root)
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.endsWith('.app')) continue
      const full = join(root, entry)
      if (/deepseek/i.test(entry)) named.push(full)
      else rest.push(full)
    }
  }
  return [...named, ...rest]
}

function findCordis() {
  const candidates = []
  try {
    const globalRoot = execFileSync('npm', ['root', '-g'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    if (globalRoot) candidates.push(join(globalRoot, '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai', 'cordis'))
  } catch {
    // 没有 npm 也不致命，下面还有候选
  }
  if (process.env.DSH_PROFILE_DIR) {
    candidates.push(join(process.env.DSH_PROFILE_DIR, 'node_modules', '@deepseek-ai', 'cordis'))
  }
  // 安装目录的路径曾经写死成「DeepSeek + app.asar.unpacked」，两处都过期了：
  // 应用现在叫 DeepSeek.app，且 dsh 在 Contents/Resources/app/dsh 下而不是 asar 里。
  // 写死一条路径的结果是这个最关键的验证长期「跳过」——跳过被当成通过，插件装没装上没人知道。
  // 改成扫 /Applications 下所有 *DeepSeek*.app，再退到 /Applications/*.app 逐个找。
  for (const appDir of listAppBundles()) {
    candidates.push(join(appDir, 'Contents', 'Resources', 'app', 'dsh', 'node_modules', '@deepseek-ai', 'cordis'))
    candidates.push(join(appDir, 'Contents', 'Resources', 'app.asar.unpacked', 'dsh', 'node_modules', '@deepseek-ai', 'cordis'))
  }
  for (const dir of candidates) {
    const entry = join(dir, 'lib', 'index.js')
    if (existsSync(entry)) return entry
  }
  return null
}

const cordisEntry = findCordis()
if (!cordisEntry) {
  console.log('SKIP  本机找不到 @deepseek-ai/cordis（不在 dsh 安装目录里），真 Context 装配验证跳过。')
  console.log('')
  console.log('合计 0 项，通过 0 项，失败 0 项')
  process.exit(77)
}
console.log(`cordis：${cordisEntry}`)
console.log('')

const { Context } = await import(pathToFileURL(cordisEntry).href)
const butler = await import(join(PKG, 'src', 'index.js'))
// 端点声明表从插件里 import，不在这里再抄一份。
// 断言两侧：BRIDGE_PATHS（声明）与 stateA.routes（运行期实际），必须逐条对上。
const { BRIDGE_PATHS } = await import(join(PKG, 'src', 'web', 'routes.js'))

/**
 * 造一个「像真宿主」的服务集：dsh / commands / tools / webServer 全部 provide 好。
 *
 * 必须 await：cordis 的 fiber 激活是异步的，provide 写在 fiber.effect 里，
 * 不等到它落定就读服务会读到 undefined。
 */
async function makeHostServices(app, options = {}) {
  const state = { commands: [], tools: [], routes: new Map() }
  await app.plugin({
    name: 'fake-host-services',
    apply(ctx) {
      ctx.provide('dsh', { version: '0.2.0-rc.1' })
      ctx.provide('commands', {
        register(definition) {
          state.commands.push(definition)
          return () => {
            const index = state.commands.indexOf(definition)
            if (index >= 0) state.commands.splice(index, 1)
          }
        },
        find() {
          return undefined
        },
      })
      ctx.provide('tools', {
        register(definition) {
          state.tools.push(definition)
          return () => {
            const index = state.tools.indexOf(definition)
            if (index >= 0) state.tools.splice(index, 1)
          }
        },
        schemas() {
          return []
        },
      })
      if (options.webServer !== false) {
        ctx.provide('webServer', {
          register(route) {
            const key = `${route.kind}:${route.path}`
            state.routes.set(key, route)
            return () => state.routes.delete(key)
          },
        })
      }
    },
  })
  return state
}

/**
 * 本次验证专用的一次性落盘根。
 *
 * 本脚本会真的跑 `apply()`，而 `apply` 会按 `$DSH_HOME` 派生落盘根，并对真实工单做
 * 时间阈值迁移（实测把 14 张单从 confirmed 推成 abandoned）。验证不许改用户数据，
 * 所以显式给 `workOrderRoot`，让它不再走 `$DSH_HOME` 派生那条路。
 *
 * @returns {string}
 */
function makeScratchRoot() {
  const dir = join(tmpdir(), 'dsh-butler-verify-' + process.pid + '-' + Date.now())
  mkdirSync(dir, { recursive: true })
  return dir
}

const SCRATCH_ROOT = makeScratchRoot()

/**
 * 在真 Context 上装本插件，返回 apply 的结果。
 *
 * @param {object} app 真 cordis Context
 * @param {(value: unknown) => void} sink 收 apply 的返回（disposer）或抛出的错
 */
async function mount(app, sink) {
  await app.plugin({
    name: 'dsh-butler',
    inject: butler.inject,
    apply(ctx, config) {
      try {
        // 落盘根钉在临时目录：验证不碰真实工单（见 makeScratchRoot）。
        sink({ ok: true, disposer: butler.apply(ctx, { ...(config ?? {}), workOrderRoot: SCRATCH_ROOT }) })
      } catch (error) {
        sink({ ok: false, error })
      }
    },
  })
  // fiber 的激活与 apply 的执行是异步的（cordis 走自己的 runner），给它一拍。
  await new Promise((done) => setTimeout(done, 400))
}

// —— 1. inject 的形态 ——
await guard('inject 是数组形态（不是 {optional: []}）', async () => {
  const shape = butler.inject
  const isArray = Array.isArray(shape)
  // cordis 4.0.4 的 Inject.resolve 对对象形态是按键名当服务名解析的，没有 optional 语义：
  // { optional: [] } 会被读成「必需一个叫 optional 的服务」，宿主没这个服务 → fiber 永不激活。
  const looksLikeObjectForm = shape !== null && typeof shape === 'object' && !isArray
  return {
    ok: isArray && !looksLikeObjectForm,
    evidence: `inject = ${JSON.stringify(shape)}，是数组 = ${isArray}`,
  }
})

// —— 2. 真 Context 上能激活并跑完 apply ——
const appA = new Context()
const stateA = await makeHostServices(appA)
let resultA
await mount(appA, (value) => {
  resultA = value
})

await guard('真 Context：apply 被调用且不抛错', async () => {
  const called = resultA !== undefined
  const ok = called && resultA.ok === true
  return {
    ok,
    evidence: called
      ? resultA.ok
        ? `apply 返回 ${typeof resultA.disposer}`
        : `apply 抛错：${resultA.error && resultA.error.message}`
      : 'apply 一次都没被调用（fiber 没激活）',
  }
})

await guard('真 Context：三条命令 + 四个工具注册成功', async () => {
  return {
    ok: stateA.commands.length === 3 && stateA.tools.length === 4,
    evidence: `commands=${stateA.commands.length} tools=${stateA.tools.length}`,
  }
})

await guard('真 Context：pluginTeam 服务真的挂上了', async () => {
  const service = appA.get('pluginTeam')
  return { ok: Boolean(service), evidence: `ctx.get('pluginTeam') = ${service ? 'object' : 'undefined'}` }
})

await guard('真 Context：客户端桥二十二条路由注册成功（二十一条 exact + 一条 prefix）', async () => {
  // 期望名单**从 BRIDGE_PATHS 派生**，不在这里手写第二份。
  //
  // 为什么改：这份名单原先是逐条手写的，每次加端点都要有人记得回来补一行。
  // 忘补 → 这条断言红，但红的原因看起来像"端点没注册"，实际是"名单没更新"，
  // 两种完全不同的故障给同一个信号。手写的名单就是第二套真源。
  //
  // 派生之后断言反而更强：BRIDGE_PATHS 是**声明**，stateA.routes 是**运行期实际**。
  // 「声明了的都真注册了」+「注册了的都在声明里」两侧都照，
  // 而且新端点只要进了 BRIDGE_PATHS 就自动进入比对，不可能漏。
  const expected = Object.values(BRIDGE_PATHS).map((path) => `exact:${path}`)
  // 入站是 prefix 挂法（三家平台共用一条 handler，平台名是尾段参数），
  // 所以它不从 BRIDGE_PATHS 的某个值直接派生，而是由 im 那条拼出来。
  expected.push(`prefix:${BRIDGE_PATHS.im}/inbound`)
  const actual = [...stateA.routes.keys()]
  // 等长比对，不是「包含」：少一条要红，多挂一条也要红。
  const missing = expected.filter((key) => !actual.includes(key))
  const extra = actual.filter((key) => !expected.includes(key))
  return {
    ok: missing.length === 0 && extra.length === 0,
    evidence: `实际 ${actual.length} 条：${actual.join('、') || '（空）'}${missing.length ? `；缺 ${missing.join('、')}` : ''}${extra.length ? `；多 ${extra.join('、')}` : ''}`,
  }
})

await guard('真 Context：卸载后路由摘除、服务注销', async () => {
  if (!resultA || resultA.ok !== true) return { ok: false, evidence: 'apply 没成功，无从卸载' }
  resultA.disposer()
  await new Promise((done) => setTimeout(done, 200))
  return {
    ok: stateA.routes.size === 0 && !appA.get('pluginTeam'),
    evidence: `卸载后 routes=${stateA.routes.size} pluginTeam=${Boolean(appA.get('pluginTeam'))}`,
  }
})

// —— 3. 降级：没有 webServer（可选依赖）时照常装配，只是桥不上 ——
const appB = new Context()
const stateB = await makeHostServices(appB, { webServer: false })
let resultB
await mount(appB, (value) => {
  resultB = value
})

await guard('降级：没有 webServer 时 apply 仍成功、只是不挂桥', async () => {
  const ok = resultB !== undefined && resultB.ok === true && stateB.routes.size === 0
  return {
    ok,
    evidence: resultB === undefined
      ? 'apply 一次都没被调用'
      : resultB.ok
        ? `apply ok，routes=${stateB.routes.size}，commands=${stateB.commands.length}`
        : `apply 抛错：${resultB.error && resultB.error.message}`,
  }
})

// —— 4. 裸读未声明服务不再把装配打挂 ——
// 宿主没 provide subagents / agentTeams（真 Context 读它们会抛 cannot get property），
// deliverer 与 host-bridge 都必须把它当「能力缺失」降级，而不是把 apply 打挂。
await guard('裸读：缺 subagents / agentTeams 时降级不抛 inject 错', async () => {
  const evidence = resultB && resultB.ok ? 'apply ok（降级为 E_HOST_API_MISSING 日志）' : resultB && resultB.error ? resultB.error.message : 'apply 未调用'
  const injectCrash = /cannot get property ".*?" without inject/.test(evidence)
  return { ok: resultB !== undefined && resultB.ok === true && !injectCrash, evidence }
})

// —— 5. 完全没有宿主服务时，报的是结构化错误、不是 inject 错 ——
const appC = new Context()
let resultC
await mount(appC, (value) => {
  resultC = value
})

await guard('空 Context：报结构化 E_HOST_API_MISSING，不是 Proxy 的 inject 错', async () => {
  if (resultC === undefined) return { ok: false, evidence: 'apply 一次都没被调用（fiber 没激活）' }
  if (resultC.ok) return { ok: false, evidence: 'apply 竟然成功了：空 Context 下应当明确报缺 commands' }
  const message = String(resultC.error && resultC.error.message)
  const injectCrash = /cannot get property ".*?" without inject/.test(message)
  const structured = /E_HOST_API_MISSING/.test(message)
  return { ok: !injectCrash && structured, evidence: message.split('\n')[0] }
})

// —— 6. 直接对「读取未声明服务」这一步下断言 ——
// 上面几条是「装配没被打挂」的间接证据，这一条直接打靶：把**fiber 内的 ctx** 交给
// 三个会读宿主服务的函数，它们必须返回结构化失败，而不是把 Proxy 的 inject 错抛出来。
//
// 注意 ctx 的来源：根 Context（`new Context()`）上读未声明服务**不会**抛，直接返回 undefined；
// 只有 fiber 内的 ctx（插件 apply 收到的那个）才有 Proxy 的 get 陷阱。所以必须进 fiber 里测，
// 否则这条断言永远为真、等于没测（第一版就是这么写的，还原裸读后它照样 PASS）。
const { createDeliverer } = await import(join(PKG, 'src', 'host', 'deliver.js'))
const { registerCommandDefinitions } = await import(join(PKG, 'src', 'commands', 'register.js'))

await guard('未声明服务：fiber 内 deliver / register 返回结构化失败而非抛错', async () => {
  const bare = new Context()
  let outcome
  await bare.plugin({
    name: 'probe-bare-reads',
    inject: [],
    apply: async (ctx) => {
      const probes = []
      const collect = (label, fn) => {
        try {
          probes.push({ label, value: fn() })
        } catch (error) {
          probes.push({ label, threw: error && error.message ? error.message : String(error) })
        }
      }
      collect('createDeliverer', () => createDeliverer(ctx, { logger: quietLogger }))
      collect('registerCommandDefinitions', () => registerCommandDefinitions(ctx, { defs: [], runtime: {} }))
      outcome = { probes }
    },
  })
  await new Promise((done) => setTimeout(done, 300))
  if (!outcome) return { ok: false, evidence: '探针 fiber 没跑起来' }

  const { probes } = outcome
  const threw = probes.filter((probe) => probe.threw)
  const delivery = probes.find((probe) => probe.label === 'createDeliverer')
  const commands = probes.find((probe) => probe.label === 'registerCommandDefinitions')
  const ok =
    threw.length === 0 &&
    delivery && delivery.value && delivery.value.ok === false && delivery.value.code === 'E_HOST_API_MISSING' &&
    commands && commands.value && commands.value.ok === false && commands.value.code === 'E_HOST_API_MISSING'
  return {
    ok,
    evidence: threw.length
      ? `抛错：${threw.map((probe) => probe.label + ': ' + probe.threw).join('；')}`
      : `deliver=${delivery && delivery.value && delivery.value.code}；register=${commands && commands.value && commands.value.code}`,
  }
})

// —— 第三组：fiber 内裸读（t8）——
// 这里三条断言都必须跑在**真 fiber** 里。根 Context 上读未声明服务返回 undefined 而不抛，
// 在根上测等于没测 —— t7 第一版就这么翻的：把修复还原掉，断言照样 PASS。

await guard('fiber 内 wake()：拿不到 subagents/agentTeams 时给结构化失败，不抛 inject 错', async () => {
  const { wake } = await import(join(PKG, 'src', 'lib', 'host-bridge.js'))
  const bare = new Context()
  let outcome
  await bare.plugin({
    name: 'probe-wake-bare',
    inject: [],
    apply: async (ctx) => {
      try {
        outcome = { result: await wake(ctx, { originSession: 'sess-1', message: '做完了' }) }
      } catch (error) {
        outcome = { threw: error && error.message ? error.message : String(error) }
      }
    },
  })
  await new Promise((done) => setTimeout(done, 300))
  if (!outcome) return { ok: false, evidence: '探针 fiber 没跑起来' }
  if (outcome.threw) return { ok: false, evidence: `抛错：${outcome.threw}` }
  const result = outcome.result
  const ok = result && result.ok === false && result.code === 'E_HOST_API_MISSING' && result.woken === false
  return { ok, evidence: `wake → ${result && result.code}，woken=${result && result.woken}` }
})

await guard('fiber 内 currentInitiatorOf：缺 agents 服务返回 undefined 而不抛错', async () => {
  const { currentInitiatorOf } = await import(join(PKG, 'src', 'services', 'team-service.js'))
  const bare = new Context()
  let outcome
  await bare.plugin({
    name: 'probe-initiator-bare',
    inject: [],
    apply: async (ctx) => {
      const probes = []
      const collect = (label, fn) => {
        try {
          probes.push({ label, value: fn() })
        } catch (error) {
          probes.push({ label, threw: error && error.message ? error.message : String(error) })
        }
      }
      collect('currentInitiatorOf', () => currentInitiatorOf(ctx))
      // 四处旧写法里最要命的一条：可选链不捕获抛错。
      collect('legacyOptionalChain', () => ctx?.agent ?? (typeof ctx?.get === 'function' ? ctx.get('agents')?.currentInitiator?.() : undefined))
      outcome = { probes }
    },
  })
  await new Promise((done) => setTimeout(done, 300))
  if (!outcome) return { ok: false, evidence: '探针 fiber 没跑起来' }

  const { probes } = outcome
  const legacy = probes.find((probe) => probe.label === 'legacyOptionalChain')
  const current = probes.find((probe) => probe.label === 'currentInitiatorOf')
  // 旧写法必须在真 fiber 里抛错 —— 这就是它得被换掉的理由；新写法必须返回 undefined。
  const ok = Boolean(legacy && legacy.threw) && Boolean(current) && current.value === undefined && !current.threw
  return {
    ok,
    evidence: `旧写法 ${legacy && (legacy.threw ? `抛错（${legacy.threw}）` : '没抛错，说明夹具没测到点上')}；currentInitiatorOf=${current && (current.threw ? `抛错 ${current.threw}` : String(current.value))}`,
  }
})

await guard('fiber 内终态事件连续 emit：不产生 unhandledRejection，且 onReport 真被调用', async () => {
  const { createWorkOrderStore } = await import(join(PKG, 'src', 'services', 'work-order-store.js'))
  const { subscribeTerminalReports } = await import(join(PKG, 'src', 'host', 'wake.js'))
  const { currentInitiatorOf } = await import(join(PKG, 'src', 'services', 'team-service.js'))

  const rejections = []
  const onUnhandled = (reason) => rejections.push(reason instanceof Error ? reason.message : String(reason))
  process.on('unhandledRejection', onUnhandled)

  const app = new Context()
  const reports = []
  let subscribed
  let pumped
  try {
    await app.plugin({
      name: 'probe-terminal-events',
      inject: [],
      apply: async (ctx) => {
        const store = createWorkOrderStore({ logger: quietLogger })
        const built = store.store.create({
          objective: '端到端探针',
          origin_session: 'sess-e2e',
          status: 'running',
        })
        const workOrderId = built.ok === true ? built.workOrderId ?? built.workOrder?.meta?.id : undefined
        // 直接造一张 running 且带 dispatchedTaskIds 的单，避免依赖 plan/dispatch 的完整链路。
        const record = {
          meta: { id: workOrderId ?? 'wo-probe', origin_session: 'sess-e2e', rev: 1, updated_at: new Date().toISOString() },
          status: 'running',
          dispatchedTaskIds: ['T1'],
        }
        subscribed = subscribeTerminalReports(ctx, {
          logger: quietLogger,
          store: {
            list: () => ({ ok: true, workOrders: [record] }),
            get: (id) => (id === record.meta.id ? { ok: true, workOrder: record } : { ok: false, code: 'E_WORK_ORDER_NOT_FOUND' }),
            advance: () => ({ ok: true, workOrder: record }),
          },
          resolveService: () => ({ listTasks: () => [{ subject: 'T1 端到端', status: 'completed' }] }),
          // 真宿主上这里读不到 agents：正是要被换掉的那条旧写法所在的位置。
          resolveCaller: () => currentInitiatorOf(ctx),
          onReport: async (report) => {
            reports.push(report)
          },
        })
        pumped = subscribed && subscribed.ok === true
      },
    })
    await new Promise((done) => setTimeout(done, 300))
    // 真事件：宿主 fired 一次 subagent/end（三个订阅事件里最常用的那个）。
    if (app.emit) await app.emit('subagent/end', { runId: 'r1', provider: 'p', id: 'T1', local: true, stopReason: 'completed' })
    await new Promise((done) => setTimeout(done, 400))
  } finally {
    process.removeListener('unhandledRejection', onUnhandled)
    if (subscribed && typeof subscribed.dispose === 'function') subscribed.dispose()
    await app.dispose?.()
  }

  const ok = pumped === true && reports.length > 0 && rejections.length === 0
  return {
    ok,
    evidence: `订阅=${pumped}，onReport 调用 ${reports.length} 次，unhandledRejection ${rejections.length} 条${rejections.length ? `（${rejections[0]}）` : ''}`,
  }
})

// —— 汇总 ——
console.log('=== 逐项结果 ===')
for (const row of rows) {
  console.log('  ' + (row.ok ? 'PASS' : 'FAIL') + '  ' + row.name + '  —— ' + row.evidence)
}
const failed = rows.filter((row) => !row.ok)
console.log('')
console.log('合计 ' + rows.length + ' 项，通过 ' + (rows.length - failed.length) + ' 项，失败 ' + failed.length + ' 项')
if (failed.length > 0) {
  console.log('失败项：')
  for (const row of failed) console.log('  - ' + row.name + '：' + row.evidence)
}
process.exit(failed.length === 0 ? 0 : 1)
