/**
 * 宿主侧客户端桥的装配层 —— 把六个路由挂到 `ctx.webServer` 上。
 *
 * 为什么不能用顶层 `inject`（契约 §2.5，cordis 4.0.4 实测）：
 *   `src/index.js` 的 `inject` 是**空数组**（`export const inject = []`），而 cordis 4.0.4 的
 *   `Inject.resolve` 对数组里的每个名字都按**必需**处理——没有 optional 语义。
 *   一旦把 `webServer` 写进顶层 inject，在没有 web 宿主的场景（命令行、测试夹具）里
 *   整个插件都不装配，命令与工具跟着一起消失。
 *
 *   注意别写成对象形态的 `{ optional: [] }`：`Inject.resolve` 会把它按键名当成服务名，
 *   读成一个名叫 `optional` 的**必需**服务，同样让整个插件静默装不上（t7 修的就是这个）。
 *
 * 所以走 `ctx.inject(["webServer"], callback)` 子 fiber：webServer 在时回调执行，
 * 不在时只是这条子 fiber 不跑，插件其余部分照常。
 *
 * 注册包在 `sctx.effect` 里并返回 disposer：插件卸载（或 webServer 下线）时
 * 路由被摘掉、存活 SSE 连接被 `destroy()`（不是 `end()`，理由见 events.js）。
 */

import { CODES, fail } from '../lib/errors.js'
import { resolveWebServer } from '../lib/host-api.js'
import { createRateTracker } from '../host/rate-tracker.js'
import { attachChangedChannel } from './changed.js'
import { createEventChannel } from './events.js'
import { BRIDGE_PATHS, advanceRoute, beaconRoute, createBridgeRoutes, sessionRoute } from './routes.js'

/** 子 fiber 的名字（出现在宿主日志里，便于定位）。 */
export const BRIDGE_EFFECT_LABEL = 'dsh-butler: client bridge'

/**
 * 注册一次；重复注册不抛错（照 `dsh-free-search` 的 registerOnce:2103）。
 *
 * 重复在两种情况下是正常的：宿主热重载时旧 fiber 还没回收、同一进程里
 * 第二次 apply。抛错会把整个装配拖死，而正确行为是「已经在了，复用」。
 *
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
 *
 * 返回 `{ ok:true, dispose, paths }` 或 `{ ok:false, code, message }`。
 * 「宿主没有 ctx.inject」不是致命错误：命令行 / 测试夹具里本来就桥不上，
 * 调用方按 warn 处理即可（见 src/index.js 的接线注释）。
 *
 * @param {object} host cordis Context
 * @param {{ runtime: object, logger?: object }} options
 * @returns {{ ok: true, dispose: () => void, paths: string[] } | { ok: false, code: string, message: string }}
 */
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
      const disposers = routes.map((route) => registerRouteOnce(webServer, route, logger))
      // 日志里把 /events 标成 GET，其余是 POST —— 这是六个端点唯一的方法差异。
      const described = routes
        .map((route) => `${route.path === BRIDGE_PATHS.events ? 'GET' : 'POST'} ${route.path}`)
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
