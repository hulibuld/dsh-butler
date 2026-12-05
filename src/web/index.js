/** 宿主侧客户端桥的装配层 —— 把六个路由挂到 `ctx.webServer` 上。 */

import { CODES, fail } from '../lib/errors.js'
import { resolveWebServer } from '../lib/host-api.js'
import { createRateTracker } from '../host/rate-tracker.js'
import { attachChangedChannel } from './changed.js'
import { createEventChannel } from './events.js'
import { BRIDGE_PATHS, advanceRoute, beaconRoute, bootstrapRoute, createBridgeRoutes, gateRulesRoute, imInboundRoute, imOutboundRoute, imRoute, kbAdminRoute, kbSearchRoute, sessionRoute, sessionsRoute, whoamiRoute } from './routes.js'
import { credentialsFromEnv } from '../im/outbound/credentials.js'
// W9：健康检查端点。handler 在 src/deploy/health.js（不归本任务改），这里只负责挂上去。
import { buildHealth, healthRoute } from '../deploy/health.js'

/** 子 fiber 的名字（出现在宿主日志里，便于定位）。 */
export const BRIDGE_EFFECT_LABEL = 'dsh-butler: client bridge'

/**
 * 注册一次；重复注册不抛错（照 `dsh-free-search` 的 registerOnce:2103）。
 * @param {object} webServer
 * @param {{ kind: string, path: string, handler: Function }} route
 * @param {object} logger
 * @returns {() => void}
 */
function registerRouteOnce(webServer, route, logger) {
  try {
    const dispose = webServer.register(route)
    return typeof dispose === 'function' ? dispose : () => {}
  } catch (error) {
    const message = String(error?.message ?? error)
    if (error?.code === 'WEB_DUPLICATE_ROUTE' || /already registered|duplicate/i.test(message)) {
      logger?.warn?.(`路由已存在，复用旧注册：${route.path}`)
      return () => {}
    }
    throw error
  }
}

/**
 * 装配客户端桥。
 * @param {object} host cordis Context
 * @param {{ runtime: object, logger?: object }} options
 * @returns {{ ok: true, dispose: () => void, paths: string[] } | { ok: false, code: string, message: string }}
 */
/**
 * 装配时刻：`/health` 的 uptime 从这个时刻起算。
 *
 * 放模块级而不是每次请求取 `Date.now()`：uptime 的语义是「这个进程活了多久」，
 * 每次请求现取的话它会恒为 0，而 0 会被监控读成「刚重启」——
 * 那正是「一个指标恒等于某个值」的失效形状。
 */
const BOOTED_AT = Date.now()

/**
 * 组装一次 `/health` 的响应体。
 *
 * 三个字段的出处都是实的，没有一个是编的：
 *   uptime  ← BOOTED_AT 到现在的差（buildHealth 内部算）
 *   version ← runtime.pluginVersion（读不到就是 'unknown'，不编一个版本号）
 *   ok      ← buildHealth 判「进程活着且认证配置自洽」
 *
 * @param {object} runtime
 * @returns {object}
 */
function buildHealthPayload(runtime) {
  const auth = runtime && runtime.config && runtime.config.auth ? runtime.config.auth : undefined
  return buildHealth({
    startedAt: BOOTED_AT,
    now: Date.now(),
    version: runtime && typeof runtime.pluginVersion === 'string' ? runtime.pluginVersion : '',
    auth,
  })
}

export function applyClientBridge(host, { runtime, logger }) {
  if (!host || typeof host.inject !== 'function') {
    return fail(CODES.HOST_API_MISSING, '宿主没有 ctx.inject，客户端桥挂不上（webServer 依赖无法声明）。', {
      missing: ['ctx.inject'],
      inspectHint: 'cordis_inspect_query({ platform: "host", provider: "Service", method: "listService", input: { service: "webServer" } })',
    })
  }

  // 子 fiber：webServer 到位才执行；没到位时这里既不注册也不报错。
  const fiber = host.inject(['webServer'], (sctx) => {
    sctx.effect(() => {
      const webServer = resolveWebServer(sctx) ?? resolveWebServer(host)
      if (!webServer || typeof webServer.register !== 'function') {
        logger?.warn?.('webServer 能力不可用（缺 register），客户端桥跳过注册。')
        return () => {}
      }

      const channel = createEventChannel({ log: logger })
      // 把通道交给变更中转站：业务侧（team-service / audit / wake）只调 emitChanged()，
      // 不认通道、不认 webServer。理由与三条纪律写在 ./changed.js 的文件头。
      const detachChanged = attachChangedChannel(channel)
      // `/rate` 的采样器：造的时候不订阅（见 host/rate-tracker.js 头三条纪律），
      // 第一次被问才订上 session/event。放在这里而不是 src/index.js，是因为它
      // 只服务桥端点；桥不挂上时也没人问速率，用不着占一个监听位。
      // 传 `sctx` 不传外层 `host`：订阅走的是 `ctx.effect`，挂在本 fiber 上才能在
      // 桥卸载时连监听一起回收。
      const rateTracker = runtime?.rateTracker ?? createRateTracker({ host: sctx, logger })
      const routes = createBridgeRoutes({ runtime, channel, rateTracker })
      // 看板写口（`/advance`）单独注册：`createBridgeRoutes` 里那批端点（八条读路由 +
      // 语音两条）是契约 §1 逐条写死并与客户端卡片对应的，往里再塞一条写口会把那组
      // 断言与文档一起带偏。写口只用同样的 registerRouteOnce，因此守卫、重复注册与
      // 卸载行为完全一致。
      routes.push({ kind: 'exact', path: BRIDGE_PATHS.advance, handler: advanceRoute({ runtime }) })
      // 客户端自证信标（/beacon）同理单独注册：它是诊断旁路，不读 store、不派生
      // 看板字段，也不进上面那张「与客户端卡片逐一对应」的读端点表。
      routes.push({ kind: 'exact', path: BRIDGE_PATHS.beacon, handler: beaconRoute({ runtime }) })
      // 开新会话（/session）同样单独注册：它是一条写口，形状（入参白名单 + effort
      // 透传）与上面那批「只读、原样出口」的读端点无关，塞进 createBridgeRoutes 会
      // 连带打乱那组被钉死的条数/顺序断言。三个单独注册的端点在这里排成
      // /advance（看板写口）、/beacon（诊断旁路）、/session（会话写口）。
      routes.push({ kind: 'exact', path: BRIDGE_PATHS.session, handler: sessionRoute({ runtime }) })
      // 设置页的 IM 一栏（/im）只读：把 im-connect 的渠道配置与元数据原样搬出来。
      // 也和上面三条一样单独注册 —— 它不属于「与客户端卡片一一对应的读端点表」。
      routes.push({ kind: 'exact', path: BRIDGE_PATHS.im, handler: imRoute({ env: process.env }) })
      // 首启自检（/bootstrap）：设置文件在哪、Butler 工作区建了没、superagent 装没装。
      // 幂等只读，界面可以在每次打开引导时都问一遍。
      routes.push({ kind: 'exact', path: BRIDGE_PATHS.bootstrap, handler: bootstrapRoute({ runtime, env: process.env }) })
      // 身份自证（/whoami）：服务端说你是谁。客户端**不许**自己回答"我是哪个岗位"——
      // 岗位来自 localStorage 时，改一行就能给自己换岗位，而界面会照着换。
      routes.push({ kind: 'exact', path: BRIDGE_PATHS.whoami, handler: whoamiRoute({ runtime }) })
      // 知识库检索（/kb/search）：白名单在服务端从岗位推出来，请求体里没有 collections。
      // 检索器实例由宿主注入（runtime.retriever）；没有就回「未接入」而不是空结果。
      routes.push({
        kind: 'exact',
        path: BRIDGE_PATHS.kbSearch,
        handler: kbSearchRoute({ runtime, retriever: runtime?.retriever }),
      })
      // IM 入站（/im/inbound/<platform>）：三家平台共用一条 handler。
      //
      // 用 prefix 而不是三条 exact：`kind: 'prefix'` 让尾段的平台名成为参数，
      // 而"平台名白名单"这件事由 handleInbound 自己判（认不出的平台名回 400）。
      // 三条 exact 会让"先验签再反查"这条顺序有三份要维护。
      //
      // **零轮询**：这条端点只在平台推请求时被调用，没有任何周期性任务。
      const inbound = imInboundRoute({ runtime, env: process.env })
      routes.push({
        kind: 'prefix',
        path: `${BRIDGE_PATHS.im}/inbound`,
        handler: (req, res) => {
          const url = typeof req?.url === 'string' ? req.url : ''
          const tail = url.split('?')[0].slice(`${BRIDGE_PATHS.im}/inbound`.length)
          const platform = tail.replace(/^\/+/, '').split('/')[0]
          return inbound(req, res, platform)
        },
      })
      // ── W0 预留面的四条端点（返回 501）──
      //
      // 放在这一批的最后、且与上面分开写：它们不是「与客户端卡片对应的读端点」，
      // 也不是业务写口，而是给后面几件功能占的位置。分开写让读代码的人一眼看出
      // 「这四条现在什么都不做」。
      routes.push({ kind: 'exact', path: BRIDGE_PATHS.kbAdmin, handler: kbAdminRoute() })
      // 出站要两样东西：出站器 + 各平台凭据。少任何一样都发不出去，
      // 而且少凭据时 adapter 会回它自己的 `E_*_NO_TOKEN`（那个码是对的：
      // 「没配凭据」而不是「webhook 格式不对」）。
      //
      // 凭据只从环境变量来，不进 config、不进 patch、不进日志 ——
      // 理由见 src/im/outbound/credentials.js 文件头（三个选项逐一试过）。
      routes.push({
        kind: 'exact',
        path: BRIDGE_PATHS.imOutbound,
        handler: imOutboundRoute({
          outbound: runtime?.outbound,
          credentials: credentialsFromEnv(process.env),
        }),
      })
      routes.push({ kind: 'exact', path: BRIDGE_PATHS.gateRules, handler: gateRulesRoute() })
      routes.push({ kind: 'exact', path: BRIDGE_PATHS.sessions, handler: sessionsRoute() })
      // 健康检查（根路径 /health）：**不经过 guard()**，因为 guard 只收 POST，
      // 而探针发的是 GET。这也是它必须自己判方法的原因（healthRoute 内部已判，
      // 非 GET/HEAD 回 405 + Allow）。
      //
      // 它的准入靠 `src/auth/middleware.js:60` 的 EXEMPT_PATHS 精确匹配，
      // 不靠 loopback 围栏 —— 探针可能从容器网络、Caddy、k8s 来。
      routes.push({
        kind: 'exact',
        path: BRIDGE_PATHS.health,
        handler: healthRoute({
          payload: () => buildHealthPayload(runtime),
        }),
      })

      const disposers = routes.map((route) => registerRouteOnce(webServer, route, logger))
      // 日志里标明方法：读端点（/events、/im）是 GET，其余是 POST。
      // 两张名单都从 BRIDGE_PATHS 取，不另写一份字符串数组。
      const getPaths = new Set([
        BRIDGE_PATHS.events,
        BRIDGE_PATHS.im,
        // 占位端点里 get-only 的那条也按 GET 记，免得日志把它说成 POST。
        BRIDGE_PATHS.sessions,
      ])
      const described = routes
        .map((route) => `${getPaths.has(route.path) ? 'GET' : 'POST'} ${route.path}${route.kind === 'prefix' ? '/*' : ''}`)
        .join('、')
      logger?.info?.(`客户端桥已挂上：${described}`)

      return () => {
        // 先摘路由，再 destroy 存活连接：反过来会让刚被摘掉的连接收到一帧写失败。
        for (const dispose of disposers.reverse()) {
          try {
            dispose()
          } catch (error) {
            logger?.debug?.(`路由摘除失败：${error instanceof Error ? error.message : String(error)}`)
          }
        }
        // 先断开中转站再 destroy：卸载过程中业务侧可能还在 emit，让它们直接静默。
        detachChanged()
        channel.dispose()
        rateTracker.dispose()
      }
    }, BRIDGE_EFFECT_LABEL)
  })

  return {
    ok: true,
    paths: Object.values(BRIDGE_PATHS),
    dispose: () => {
      if (fiber && typeof fiber.dispose === 'function') fiber.dispose()
    },
  }
}
