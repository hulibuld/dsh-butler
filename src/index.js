/**
 * dsh-butler —— 装配层。
 *
 * 单包、两个命令、一套服务：
 *   /dev-hub            路由到六条链（只判定，不实现）
 *   /dsh-plugin-team    任务书与团队编排
 *
 * t35 合并要点：
 *   1. `inject` 收成空：单包之后不存在「另一个插件没装」，pluginTeam 是包内服务。
 *   2. 落盘根按任务书第 62 行派生 `$DSH_HOME/butler/work_orders`，不再用 dev-hub。
 *   3. store / router / 错误码 / 注册适配层全包各一份，不许第二套。
 */

import { assertSchemaCoversDefaults, normalizeConfig } from './config.js'
import { CODES } from './lib/errors.js'
import { createLogger, disposeAll } from './lib/log.js'
import { checkDshVersion } from './lib/version.js'
import { agentTeamsApi, formatFailure, provideService } from './lib/host-api.js'
import { COMMANDS } from './commands/index.js'
import { registerCommandDefinitions, registerToolDefinitions } from './commands/register.js'
import { createButlerTools } from './tools/index.js'
import { registerEffects } from './effects/index.js'
import { applyClientBridge } from './web/index.js'
import { SERVICE_NAME, createTeamService, currentInitiatorOf } from './services/team-service.js'
import { createWorkOrderStore } from './services/work-order-store.js'
import { ensureGuide } from './core/guide.js'
import { AGENTS_GUIDE_VERSION, ensureButlerAgents } from './core/butler-workspace-guide.js'
import { rotateBeaconIfNeeded } from './core/beacon.js'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { probeHostApis } from './services/host-probe.js'
import { resolveWorkOrderRoot } from './core/paths.js'
import { BRIDGE_METHODS, FALLBACK_PRODUCE_ONLY, createHostBridge, validatePublishAction } from './host/index.js'
import { createDeliverer } from './host/deliver.js'
import { HOST_MISSING_HINTS } from './host/missing-agentteams.js'

/** 插件名。与 package.json 的 name 一致。 */
export const name = 'dsh-butler'

/**
 * 依赖声明。
 *
 * 单包：pluginTeam 由本包自己注册，不再是从别的插件注进来的可选依赖，
 * 所以这里是一个**空数组**。
 *
 * 必须写成数组，不能写成 `{ optional: [] }`：cordis 4.0.4 的 `Inject.resolve`
 * （lib/index.js:1491）对对象形态是按**键名当服务名**解析的，没有 optional 语义，
 * `{ optional: [] }` 会被读成「必需一个叫 optional 的服务」。宿主没这个服务，
 * 于是整个 fiber 永不激活、`apply` 一次都不会被调用——插件静默装不上。
 */
export const inject = []

/**
 * @param {object} host
 * @returns {string | undefined}
 */
function readHostVersion(host) {
  if (!host || typeof host !== 'object') return undefined
  // 真 cordis 4.0.4 的 Context 读未声明服务名会抛（`cannot get property "dsh" without inject`），
  // 顶层 inject 是空数组，所以这里必须接住 —— 版本号只用于装配日志，读不到就算了。
  let direct
  try {
    direct = host.dsh && host.dsh.version ? host.dsh.version : host.version
  } catch {
    direct = undefined
  }
  if (typeof direct === 'string') return direct
  if (typeof host.get === 'function') {
    let dsh
    try {
      dsh = host.get('dsh')
    } catch {
      dsh = undefined
    }
    if (dsh && typeof dsh.version === 'string') return dsh.version
  }
  return undefined
}

/**
 * 本插件的版本号，读自 package.json。
 *
 * 只给桌面那份使用说明标版本用。读不到就 undefined（说明里回落到占位版本），
 * 不抛、不影响装配 —— 一个版本号读不出来没道理让插件装不上。
 *
 * @returns {string | undefined}
 */
function readPluginVersion() {
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    const parsed = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'))
    return typeof parsed.version === 'string' ? parsed.version : undefined
  } catch {
    return undefined
  }
}

/**
 * 一行摘要，写进装配日志，方便判断这层到底接没接上。
 *
 * @param {object | undefined} bridge
 * @param {{ wake: boolean, publish: string }} butler
 * @returns {string}
 */
function bridgeSummary(bridge, butler) {
  if (!bridge) return 'bridge 未构造'
  return `方法 ${BRIDGE_METHODS.join(' / ')}；唤醒 ${butler.wake ? '开' : '关'}；发布 ${butler.publish}`
}

/**
 * 装配入口。
 *
 * @param {object} host cordis Context
 * @param {object} [rawConfig]
 * @returns {() => void} 卸载函数：按注册反序回收
 */
export function apply(host, rawConfig) {
  const normalized = normalizeConfig(rawConfig)
  if (!normalized.ok) {
    const detail = normalized.fields.map((field) => `${field.path}: ${field.problem}`).join('; ')
    throw new Error(`[dsh-butler] 配置不合法（${detail}）`)
  }

  const config = normalized.config
  const logger = createLogger(config.logLevel)

  const version = checkDshVersion(readHostVersion(host))
  if (!version.ok) logger.warn(version.message, { range: version.range })
  else if (version.skipped) logger.debug(`读不到宿主版本，跳过版本校验（区间 ${version.range}）`)

  const probe = probeHostApis(host)
  logger.info(`宿主能力：${JSON.stringify(probe.report)}`)

  const disposers = []
  const collect = (result, label) => {
    if (result && result.ok === true && typeof result.dispose === 'function') {
      disposers.push(result.dispose)
      return result
    }
    if (result && result.ok === false) {
      logger.error(`${label} 失败：${result.code} ${result.message}`, result)
    }
    return result
  }

  // 1. 任务书存储：落盘根只走 core/paths.js 的唯一实现（任务书 §六 第 62 行）。
  //
  //    派生不出来就**显式失败**，不再静默退化成纯内存（t1 架构文档 G-2）：
  //    任务书要求「磁盘为真源」，一个悄悄跑在内存里的 Butler 会在重启时把单子全丢掉，
  //    而用户看到的却是「一切正常」。宁可装配失败并报 E_DSH_HOME_MISSING。
  const resolvedRoot = resolveWorkOrderRoot({ configured: config.workOrderRoot, env: process.env })
  if (resolvedRoot.ok !== true) {
    throw new Error(`[dsh-butler] ${resolvedRoot.code}：${resolvedRoot.message}`)
  }
  const workOrderRoot = resolvedRoot.root
  logger.info(`任务书落盘根：${workOrderRoot}（来源 ${resolvedRoot.source}）`)
  // 宿主枚举注入：建单时就校验 tools_allow / cancel_path，而不是只记 completeness.missing。
  //
  //   availableTools  ← tools.schemas()（宿主真的能调的工具名）
  //   commandExists   ← commands.find(agent, name)（宿主真的注册过的命令）
  //
  // 两个都取不到时**不注入**（保持既有宽松行为），但要留一条 warn：
  // 「校验降级」和「校验通过」长得一样，不说一声就会以为验过了。
  const toolNames = readAvailableTools(host)
  const commandExists = readCommandExists(host)
  if (toolNames === undefined) logger.warn('宿主没给 tools.schemas()：tools_allow 的枚举校验本次跳过（其余字段照查）')
  if (commandExists === undefined) logger.warn('宿主没给 commands.find()：cancel_path 的命令存在性校验本次跳过（格式仍校验）')

  const store = createWorkOrderStore({
    root: workOrderRoot,
    logger,
    env: process.env,
    ...(toolNames === undefined ? {} : { availableTools: toolNames }),
    ...(commandExists === undefined ? {} : { commandExists }),
  })
  if (!store.ok) throw new Error(`[dsh-butler] 任务书存储装配失败：${store.message}`)
  disposers.push(store.dispose)

  // 2. 宿主接入桥：重探账本 / 派活幂等 / 终态唤醒 / 发布四动作。
  //    装配期只保存引用，不做任何 ctx.* 调用（旧骨架 host-bridge.js 明写的一条）。
  // butler.* 由 src/config.js 的声明式 schema 归一（唯一真源），这里不再私有解析。
  const butler = config.butler
  const deliverer = butler.enabled && butler.wake ? createDeliverer(host, { logger }) : undefined
  const bridged = butler.enabled
    ? createHostBridge({
        host,
        logger,
        store: store.store,
        // 投递器：真把终态结果发回 origin_session。没有它，wake 会返回失败而不是假装成功。
        deliver: deliverer && deliverer.ok === true ? deliverer.deliver : undefined,
        // 发布重试上限：patch 里的 butler.publishMaxRetry 终于有消费者了。
        publishMaxRetry: butler.publishMaxRetry,
        // 事件路径的对账要靠 AgentTeams.listTasks；每次现取，不缓存。
        resolveService: () => {
          const api = agentTeamsApi(host)
          return api && api.ok === true ? api.service : undefined
        },
        // 发起者：只读 agents 服务 + host.agent 兜底，两边都包 try（见 host-api.js）。
        // 别写成 `host?.agent ?? host.get('agents')?.…()`：可选链不捕获抛错，真 fiber 里
        // `host.agent` 直接抛 inject 错，`??` 右侧永远走不到，每次事件一条 unhandledRejection。
        resolveCaller: () => currentInitiatorOf(host),
      })
    : { ok: true, bridge: undefined, dispose: () => {} }

  if (butler.enabled && bridged.ok !== true) {
    // 统一走 disposeAll：倒序回收、单个失败不影响其余，且失败会以 debug 落一行。
    disposeAll(disposers, logger, 'rollback')
    throw new Error(`[dsh-butler] 宿主接入桥装配失败（${bridged.code}）：${bridged.message}`)
  }
  if (typeof bridged.dispose === 'function') disposers.push(bridged.dispose)
  logger.info(`宿主接入：${butler.enabled ? '已接线' : '未接线（butler.enabled=false）'}；${bridgeSummary(bridged.bridge, butler)}`)
  // 开了 wake 却没有投递器：**不静默降级**，而是留一个明确的失败信封。
  // 判据在 startWake() 里用：订阅能成，也只会返回这个 E_HOST_API_MISSING，
  // 让人一眼看出「结果送不回去」，而不是看到「已订阅、用户去问进度」。
  const wakeUnavailable =
    butler.enabled && butler.wake && (!deliverer || deliverer.ok !== true)
      ? {
          ok: false,
          code: deliverer?.code ?? CODES.HOST_API_MISSING,
          message: deliverer?.message ?? '宿主没给投递能力，终态结果送不回原会话。',
          missing: deliverer?.missing ?? ['subagents.sendMessage | agentTeams.sendMessage'],
          hintText: formatFailure({ code: deliverer?.code ?? CODES.HOST_API_MISSING, message: deliverer?.message ?? '' }),
          nextStep: deliverer?.nextStep ?? {
            install: '启用提供 ctx.subagents（或 ctx.agentTeams.sendMessage）的宿主能力',
            where: 'DSH 插件列表 → 本地插件 → 会话/子代理能力 → 启用',
            back: '启用后重发同一句请求',
          },
        }
      : null
  if (butler.enabled && butler.wake) {
    if (deliverer && deliverer.ok === true) logger.info(`终态投递：走 ${deliverer.via}`)
    else logger.error(`终态投递不可用（${wakeUnavailable.code}）：${wakeUnavailable.message}；派活与状态推进不受影响，但结果送不回原会话`)
  }

  // 3. 团队服务：包内服务，仍挂到 ctx 上，让 hub-service 用同一套取法
  const built = createTeamService({
    host,
    config,
    logger,
    store: store.store,
    bridge: bridged.bridge,
    // 命令路径与事件路径共用同一个投递器（同一份实现，不各造一个）。
    deliver: deliverer && deliverer.ok === true ? deliverer.deliver : undefined,
    // 惰性传参：startWake 是 const，此刻还在暂时性死区；派活发生在 apply() 返回之后，
    // 那时它已初始化，所以传箭头而不是直接穿引用。
    onDispatchStart: () => startWake(),
  })
  if (!built.ok) throw new Error(`[dsh-butler] 团队服务装配失败：${built.message}`)

  const provided = provideService(host, SERVICE_NAME, built.service)
  if (!provided.ok) {
    // 统一走 disposeAll：倒序回收、单个失败不影响其余，且失败会以 debug 落一行。
    disposeAll(disposers, logger, 'rollback')
    throw new Error(`[dsh-butler] ${provided.code}：${provided.message}`)
  }
  disposers.push(provided.dispose)

  // 终态唤醒：订执行体终态事件（零定时器）。
  //
  // 刻意**不在装配期订阅**，改成第一次真派活时订一次。两个原因：
  //   1. 一张单都没派过时，终态事件不可能到达，装配期挂订阅是空转；
  //   2. 装配期多挂三个事件会改变宿主订阅面，既有「effects 只注册一个」
  //      「只监听两个事件」两条断言盯的就是这个面，接线不该顺手把它改了。
  // 「被唤醒」这条路径不变，只是触发点从 apply() 挪到首次 dispatchWorkOrder。
  let wakeHandle
  const startWake = () => {
    if (wakeHandle !== undefined) return wakeHandle
    if (!butler.enabled || !butler.wake || !bridged.bridge) {
      wakeHandle = null
      return wakeHandle
    }
    // 没有投递器时：订阅照订（对账仍要跑），但返回体明确写「送不回去」。
    if (wakeUnavailable !== null) {
      wakeHandle = { ...wakeUnavailable, events: [] }
      logger.error(`终态事件未订阅：${wakeUnavailable.code} —— ${wakeUnavailable.message}`)
      return wakeHandle
    }

    wakeHandle = bridged.bridge.subscribe(async (payload) => {
      const handled = await bridged.bridge.onTerminalReport(payload)
      if (!handled || handled.ok !== true) {
        logger.warn(`终态报告处理失败：${handled && handled.code ? handled.code : 'UNKNOWN'} ${handled && handled.message ? handled.message : ''}`)
        return
      }
      logger.info(`终态报告已处理：${handled.workOrderId} → ${handled.status}（woken=${handled.woken}）`)
    })

    if (wakeHandle.ok === true && typeof wakeHandle.dispose === 'function') {
      disposers.push(wakeHandle.dispose)
      logger.info(`终态事件已订阅：${(wakeHandle.events ?? []).join(' / ')}`)
    } else {
      const failedEvents = Array.isArray(wakeHandle.failures) ? wakeHandle.failures.map((item) => item.event).join(' / ') : ''
      logger.error(
        `终态事件订阅失败（${failedEvents || '无可用事件'}）：宿主事件目录里没有可订的终态事件，唤醒这条路径走不通。${
          Array.isArray(wakeHandle.failures) && wakeHandle.failures.length > 0 ? ' ' + wakeHandle.failures[0].message : ''
        }`,
      )
    }
    return wakeHandle
  }

  // 发布：只走四个动作的固定脚本；默认 draft-only 只出草稿，不执行。
  const publish = butler.enabled && butler.publish !== 'off' && bridged.bridge
    ? async (action, payload = {}) => {
      const checked = validatePublishAction(action, payload.done)
      if (!checked.ok) {
        logger.warn(`发布动作被拒：${checked.code} ${checked.message}`)
        return checked
      }
      if (butler.publish === 'draft-only') {
        return {
          ok: true,
          draft: true,
          action: checked.action,
          note: 'butler.publish=draft-only：只出草稿，不执行；要真跑需把 butler.publish 设成 execute 且 security.allowIrreversible=true',
        }
      }
      return bridged.bridge.publish(checked.action, payload)
    }
    : undefined

  // F-09（t10 修复）：装配层必须把落盘根与 DSH_HOME 真实传进 runtime。
  // 之前只传 { host, config, logger, service, bridge, publish }，而 /butler dashboard 会读
  // runtime.workOrderRoot / runtime.home；配了自定义 workOrderRoot 的用户，仪表盘仍去读
  // $DSH_HOME 默认根，backlog=0 与 disk=0 伪装成健康快照。
  const runtime = {
    host,
    config,
    logger,
    service: built.service,
    bridge: bridged.bridge,
    publish,
    workOrderRoot,
    home: typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== '' ? process.env.DSH_HOME : undefined,
  }

  // 3. 工具（两个命令各一个工具）→ 4. 命令（两个）→ 5. 副作用
  const butlerTools = createButlerTools(runtime)
  // F-13（t10 修复）：注册结果必须留下来——之前返回值被丢弃，注册失败只落一条日志，
  // 汇总行仍按 butlerTools.length 宣称「3 个工具」，运维会以为工具面齐了。
  const toolsRegistration = collect(registerToolDefinitions(host, butlerTools), 'tools')

  const commands = collect(registerCommandDefinitions(host, { defs: COMMANDS, runtime }), 'commands')
  if (!commands || commands.ok !== true) {
    // 装配失败前的回滚：此刻正在抛错，二次异常会顶掉原始原因，所以只记 debug。
    disposeAll(disposers, logger, 'rollback:commands')
    throw new Error(
      `[dsh-butler] 命令注册失败（${commands && commands.code ? commands.code : CODES.HOST_API_MISSING}）：${commands && commands.message ? commands.message : '宿主未提供 commands 服务'}`,
    )
  }

  collect(registerEffects(host, logger), 'effects')

  // 客户端桥（t2）：五个 /api/dsh-butler 端点。
  //
  // 走 ctx.inject(["webServer"], ...) 子 fiber，**不写进顶层 inject**：
  // cordis 4.0.4 的 Inject.resolve 没有 optional 语义，写进顶层 inject 会让没有
  // web 宿主的场景（命令行、测试夹具）整个插件不装配（契约 §2.5）。
  // 桥失败不影响插件其余部分：命令、工具、服务照旧，只记一条 warn。
  const clientBridge = applyClientBridge(host, { runtime, logger })
  if (clientBridge.ok === true) {
    disposers.push(clientBridge.dispose)
  } else {
    logger.warn(`客户端桥未挂上（${clientBridge.code}）：${clientBridge.message}`)
  }

  // 首次使用说明（计划书 §九）：装配走到这里说明命令/工具/服务都成了，才值得往桌面放一份。
  //
  // 放得早（比如建 store 之后）会在后面注册失败时留下一份指向不可用插件的说明。
  // 写失败只 warn —— `ensureGuide` 内部已保证不抛。
  const guide = ensureGuide({
    workOrderRoot,
    logger,
    version: readPluginVersion(),
  })
  if (guide.action === 'wrote') logger.info(`首次使用说明已写到桌面：${guide.file}`)
  else if (guide.action === 'failed') logger.warn(`首次使用说明没写成（${guide.reason}）`) 

  // Butler 工作区说明（必加②「主会话首启引导」）。
  //
  // 宿主侧的 dsh-agent-instructions 会把工作区根的 AGENTS.md 自动注入该工作区的每个会话，
  // 所以放一份进 Butler 工作区，主会话一开就带着「我是谁 / 何时派活 / 交底带什么」。
  // 只在文件不存在时写一次：用户改过的版本是权威版本，覆盖它等于替用户做决定。
  // 同样放在装配末段，且 ensureButlerAgents 内部保证不抛。
  const workspaceGuide = ensureButlerAgents({
    workOrderRoot,
    logger,
    version: AGENTS_GUIDE_VERSION,
  })
  if (workspaceGuide.action === 'wrote') logger.info(`Butler 工作区说明已写：${workspaceGuide.file}`)
  else if (workspaceGuide.action === 'failed') logger.warn(`Butler 工作区说明没写成（${workspaceGuide.reason}）`)

  // 客户端自证信标（diag/beacon.jsonl）的启动期滚动。
  //
  // 只在文件已经超过上限时才改名成 beacon.1.jsonl（只留一份）：装配期做一次就够了，
  // 装定时器去盯它会把「一个旁路诊断文件」变成常驻任务。**不删文件、不按天数过期**
  // —— 信标是现场证据，过期不等于没用。滚动失败只 warn，绝不影响装配。
  const beaconRotation = rotateBeaconIfNeeded({ workOrderRoot })
  if (beaconRotation.action === 'rotated') logger.info(`客户端信标已滚动：${beaconRotation.rolled}（上一份 ${beaconRotation.size} 字节）`)
  else if (beaconRotation.action === 'failed') logger.warn(`客户端信标滚动失败（${beaconRotation.reason}）：${beaconRotation.message}`)

  const toolsSummary = toolsRegistration && toolsRegistration.ok === true
    ? `${butlerTools.length} 个工具`
    : `工具注册失败（0/${butlerTools.length} 生效，${toolsRegistration && toolsRegistration.code ? toolsRegistration.code : CODES.HOST_API_MISSING}）`
  logger.info(`已装载 dsh-butler：${COMMANDS.length} 个命令（${COMMANDS.map((c) => c.id).join(' / ')}）、${toolsSummary}、服务 ${SERVICE_NAME}`)

  return () => {
    // 卸载期的二次失败不掩盖第一次的失败：倒序回收，逐条 debug。
    disposeAll(disposers, logger, 'dispose')
  }
}

/**
 * 给命令层复用的失败格式化（避免各处重复拼文本）。
 *
 * @param {object} result
 * @returns {string}
 */
export function describeFailure(result) {
  return formatFailure(result)
}

/**
 * 宿主当前可调用的工具名清单。
 *
 * Inspect 契约：`tools.schemas(scope?, toolSet?): ToolSchema[]`（projection 到
 * 模型可见的三键 + deferLoading，恰好够拿名字）。
 *
 * @param {object} host
 * @returns {string[] | undefined} 取不到返回 undefined（调用方据此跳过校验）
 */
function readAvailableTools(host) {
  if (!host || typeof host !== 'object') return undefined
  const tools = typeof host.get === 'function' ? host.get('tools') : host.tools
  if (!tools || typeof tools.schemas !== 'function') return undefined
  try {
    const schemas = tools.schemas()
    if (!Array.isArray(schemas)) return undefined
    const names = schemas.map((schema) => (schema && typeof schema.name === 'string' ? schema.name : '')).filter(Boolean)
    return names.length > 0 ? names : undefined
  } catch {
    return undefined
  }
}

/**
 * 「这个命令真的注册过吗」—— 供 cancel_path 的存在性校验用。
 *
 * Inspect 契约：`commands.find(agent, name): CommandDefinition | undefined`。
 * agent 传 undefined：本条校验只关心「包内有没有这个命令」，不关心谁在调。
 *
 * @param {object} host
 * @returns {((ref: string) => boolean) | undefined}
 */
function readCommandExists(host) {
  if (!host || typeof host !== 'object') return undefined
  const commands = typeof host.get === 'function' ? host.get('commands') : host.commands
  if (!commands || typeof commands.find !== 'function') return undefined
  /** @param {string} ref */
  return (ref) => {
    const text = String(ref ?? '').trim()
    if (text === '') return false
    const head = text.split(/\s+/)[0]
    try {
      return commands.find(undefined, head.startsWith('/') ? head.slice(1) : head) !== undefined
    } catch {
      return false
    }
  }
}
