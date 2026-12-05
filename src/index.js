/**
 * dsh-butler —— 装配层。
 *   1. `inject` 收成空：单包之后不存在「另一个插件没装」，pluginTeam 是包内服务。
 *   2. 落盘根按任务书第 62 行派生 `$DSH_HOME/butler/work_orders`，不再用 dev-hub。
 *   3. store / router / 错误码 / 注册适配层全包各一份，不许第二套。
 */

import { assertSchemaCoversDefaults, normalizeConfig } from './config.js'
import { CODES } from './lib/errors.js'
import { createLogger, disposeAll } from './lib/log.js'
import { checkDshVersion } from './lib/version.js'
import { agentTeamsApi, formatFailure, provideService, resolveService } from './lib/host-api.js'
import { COMMANDS } from './commands/index.js'
import { registerCommandDefinitions, registerToolDefinitions } from './commands/register.js'
import { createButlerTools } from './tools/index.js'
// W9 装配三格：gate 规则表单例 / IM 出站器 / 健康检查端点。
//
// 这三个模块各自套件全绿，但此前**没有一条真实路径调到它们**：
//   setActiveGateTable 零调用方 → 规则表永不注册 → /gate/rules 恒 gate-not-mounted
//   outbound/index.js   零 import  → 出站器从不构造 → /im/outbound 恒 501
//   deploy/health.js    零 import  → /health 没注册 → 探针无处可打
// 这正是本仓反复出现的缺陷类：模块套件测的是模块本身，不是「装配后被调到」。
import { createGateTable, getActiveGateTable, setActiveGateTable, clearActiveGateTable } from './gate/store.js'
import { createOutbound } from './im/outbound/index.js'
import { healthRoute } from './deploy/health.js'
import { registerEffects } from './effects/index.js'
import { createLlmReviewer } from './effects/adjudicate-gate.js'
import { applyClientBridge } from './web/index.js'
import { SERVICE_NAME, createTeamService, currentInitiatorOf } from './services/team-service.js'
import { createWorkOrderStore } from './services/work-order-store.js'
import { ORG_LAYER_VERSION, validateOrgState } from './org/index.js'
import { ensureGuide } from './core/guide.js'
import { AGENTS_GUIDE_VERSION, ensureButlerAgents } from './core/butler-workspace-guide.js'
import { rotateBeaconIfNeeded } from './core/beacon.js'
import { readSettingsSync } from './core/settings.js'
import { recordAudit } from './core/audit.js'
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

/** 依赖声明。 必须写成数组，不能写成 `{ optional: [] }`：cordis 4.0.4 的 `Inject.resolve` */
export const inject = []

/**
 * @param {object} host
 * @returns {string | undefined}
 */
function readHostVersion(host) {
  if (!host || typeof host !== 'object') return undefined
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
 * 只给桌面那份使用说明标版本用。读不到就 undefined（说明里回落到占位版本），
 * 不抛、不影响装配 —— 一个版本号读不出来没道理让插件装不上。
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

  const resolvedRoot = resolveWorkOrderRoot({ configured: config.workOrderRoot, env: process.env })
  if (resolvedRoot.ok !== true) {
    throw new Error(`[dsh-butler] ${resolvedRoot.code}：${resolvedRoot.message}`)
  }
  const workOrderRoot = resolvedRoot.root
  logger.info(`任务书落盘根：${workOrderRoot}（来源 ${resolvedRoot.source}）`)

  const settings = readSettingsSync(workOrderRoot)
  const silent = settings.silent === true
  if (silent) logger.info('静默已开：本次装载不订阅终态事件、不巡台信标、不后台投递（其余照旧）')
  // 宿主枚举注入：建单时就校验 tools_allow / cancel_path，而不是只记 completeness.missing。
// （细节见 docs/决定/）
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
  const orgState = readOrgState(workOrderRoot, logger)

  const butler = config.butler
  const deliverer = !silent && butler.enabled && butler.wake ? createDeliverer(host, { logger }) : undefined
  const bridged = butler.enabled
    ? createHostBridge({
        host,
        logger,
        store: store.store,
        deliver: deliverer && deliverer.ok === true ? deliverer.deliver : undefined,
        publishMaxRetry: butler.publishMaxRetry,
        resolveService: () => {
          const api = agentTeamsApi(host)
          return api && api.ok === true ? api.service : undefined
        },
        resolveCaller: () => currentInitiatorOf(host),
      })
    : { ok: true, bridge: undefined, dispose: () => {} }

  if (butler.enabled && bridged.ok !== true) {
    disposeAll(disposers, logger, 'rollback')
    throw new Error(`[dsh-butler] 宿主接入桥装配失败（${bridged.code}）：${bridged.message}`)
  }
  if (typeof bridged.dispose === 'function') disposers.push(bridged.dispose)
  logger.info(`宿主接入：${butler.enabled ? '已接线' : '未接线（butler.enabled=false）'}；${bridgeSummary(bridged.bridge, butler)}`)
  const wakeUnavailable =
    !silent && butler.enabled && butler.wake && (!deliverer || deliverer.ok !== true)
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

  const built = createTeamService({
    host,
    config,
    logger,
    store: store.store,
    bridge: bridged.bridge,
    deliver: deliverer && deliverer.ok === true ? deliverer.deliver : undefined,
    onDispatchStart: () => startWake(),
    orgBroken: orgState.exists === true && orgState.ok !== true,
  })
  if (!built.ok) {
    disposeAll(disposers, logger, 'rollback')
    throw new Error(`[dsh-butler] 团队服务装配失败：${built.message}`)
  }

  const provided = provideService(host, SERVICE_NAME, built.service)
  if (!provided.ok) {
    disposeAll(disposers, logger, 'rollback')
    throw new Error(`[dsh-butler] ${provided.code}：${provided.message}`)
  }
  disposers.push(provided.dispose)

  let wakeHandle
  const startWake = () => {
    if (wakeHandle !== undefined) return wakeHandle
    if (silent) {
      wakeHandle = null
      return wakeHandle
    }
    if (!butler.enabled || !butler.wake || !bridged.bridge) {
      wakeHandle = null
      return wakeHandle
    }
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

  // ── 装配①：gate 规则表单例 ──────────────────────────────────────────
  //
  // **必须在 registerEffects 之前**。effects 里的 adjudicate-gate 会订
  // `tools/pre-execute`，那一刻闸门就挂上了；如果规则表在这之后才注册，
  // 中间那段时间闸门是「挂着但没有规则」的状态 —— 外部表现是「什么都不拦」，
  // 而那与「规则全不命中」长得一模一样。顺序反了的 bug 不会报错，只会静默放过。
  //
  // 持 workOrderRoot 是为了让规则能从 `$DSH_HOME/butler/gate-rules.json` 读；
  // 持 now 是为了配额窗口（每分钟允许几次自动批准）能按真实时钟算。
  const gateConfig = config && typeof config === 'object' ? config.gate : undefined
  const gateTable = createGateTable({
    workOrderRoot,
    config: gateConfig,
    logger,
    record: (entry) => {
      // 规则命中/配额耗尽的记录落审计：与其它动作同一份 JSONL，
      // 界面的审计流不必为门禁单开一种形状。
      try {
        recordAudit(workOrderRoot, entry)
      } catch {
        // 审计写不进去不能把一次裁决变成放行。
      }
    },
  })
  setActiveGateTable(gateTable)
  // 卸载时清掉：下一次装配读到残留规则的话，「装了新版但还在用旧规则」
  // 会表现为「改了配置没生效」，而没人会想到是上一份表没清。
  disposers.push(() => clearActiveGateTable())

  // ── 装配②：IM 出站器 ────────────────────────────────────────────────
  //
  // 配置项是 `im.outbound.*`（enabled / maxAttempts / baseDelayMs / chunkBytes / outboxPath）。
  // 落盘路径空则从 workOrderRoot 派生（与 settings.json / im-dedupe.json 同一条推导），
  // 两处都空时 outbound 自己会 warn —— 因为「纯内存」正是幂等会失效的那个形状。
  const outbound = createOutbound({
    config: config && typeof config === 'object' ? config.im?.outbound : undefined,
    workOrderRoot,
    logger,
    onWarn: (message) => logger.warn(message),
  })

  const runtime = {
    host,
    config,
    logger,
    service: built.service,
    bridge: bridged.bridge,
    publish,
    workOrderRoot,
    home: typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== '' ? process.env.DSH_HOME : undefined,
    // 装配产物交给桥层：/im/outbound 与 /health 都要读它们。
    // 不重新构造 —— 一次装配只该有一个实例，两处各造一个等于两份队列。
    gateTable,
    outbound,
    // /health 的 version 字段读它。读不到就是 undefined，buildHealth 会落 'unknown'
    // —— 宁可说不知道，也不编一个版本号。
    pluginVersion: readPluginVersion(),
  }

  const butlerTools = createButlerTools(runtime)
  const toolsRegistration = collect(registerToolDefinitions(host, butlerTools), 'tools')

  const commands = collect(registerCommandDefinitions(host, { defs: COMMANDS, runtime }), 'commands')
  if (!commands || commands.ok !== true) {
    disposeAll(disposers, logger, 'rollback:commands')
    throw new Error(
      `[dsh-butler] 命令注册失败（${commands && commands.code ? commands.code : CODES.HOST_API_MISSING}）：${commands && commands.message ? commands.message : '宿主未提供 commands 服务'}`,
    )
  }

  // 无人值守裁决闸门：reviewer 在这里注入。
  //
  // 为什么在装配层注入而不是在 effects 里自己造：审查用哪个模型是**部署决定**
  // （routing.provider / routing.model），属于配置层；effects 只该负责订阅与映射。
  // 没配模型时不传 reviewer —— judge() 会把它记成 skipped 并落第 3 层（转人工），
  // 这是有意的：缺模型不等于审过了。
  const reviewRoute = {
    provider: typeof config.routing?.provider === 'string' ? config.routing.provider.trim() : '',
    model: typeof config.routing?.model === 'string' ? config.routing.model.trim() : '',
  }
  const reviewLlm = resolveService(host, 'llm')
  const reviewer = reviewRoute.provider !== '' && reviewRoute.model !== '' && reviewLlm
    ? createLlmReviewer({ llm: reviewLlm, provider: reviewRoute.provider, model: reviewRoute.model, logger })
    : null
  if (reviewer === null) {
    logger.info('无人值守裁决：没有配置审查模型（routing.provider / routing.model），第 2 层落转人工（不是跳过放行）')
  }

  // ── 装配③：无人值守裁决闸门 ────────────────────────────────────────
  //
  // ## 一个真实事故（必须留着这段，否则会被改回去）
  //
  // 这里原先写死 `baseDecision: 'ask'`，理由是「缺省往能问就问偏，不往静默执行偏」。
  // 那个意图对，但它和「没有 reviewer」这个条件叠加后变成了一场事故：
  //
  //   apply() 传 baseDecision='ask'、reviewer=null（没配 routing.provider/model）
  //   → judge() 第 3 层：base==='ask' → needsHuman:true
  //   → toPreToolDecision 映射成 { kind:'ask' }
  //   → 宿主审批策略是 `never` 时，ask 实际等于**拒绝**
  //
  // 外部表现：装上这个插件之后，**每一个工具调用都被拒**（实测六种常见工具 6/6
  // 都被判成 ask）。宿主侧看到的是「所有工具都没权限」，而插件日志里只有一句
  // 「第 2 层落转人工」——两者对不上，所以查了很久才找到这里。
  //
  // 这不是「安全优先」，是**把「我没法判断」说成了「需要人批准」**。
  // 两者的区别正是本仓反复强调的那条：不许让「没能力」与「有结论」同形。
  //
  // ## 现在的口径
  //
  //   · 配了 reviewer（有模型可审）→ baseDecision='ask'：模型说行也要人点头，这是对的；
  //   · 没配 reviewer            → **不挂这道闸**：没有判断能力就不该替用户做判断。
  //     用户想要门禁时自己配 routing.provider/model，闸门才挂上。
  //
  // 闸门不挂是显式的：`enabled === false`，并且留一条 info 说明为什么没挂。
  const gateEnabled = reviewer !== null
  const effects = registerEffects(host, logger, {
    reviewer,
    // 值守状态是运行时事实：这里没有会话级信号源，按「有人在」处理。
    attended: () => true,
    // 只有真能审的时候才偏「问」。没审查能力时上面那条 gateEnabled 已经决定不挂闸，
    // 这里的值不会被用到，但保持与 gateEnabled 一致，免得将来有人只改一处。
    baseDecision: gateEnabled ? 'ask' : 'allow',
    enableGate: gateEnabled,
  })
  collect(effects, 'effects')
  if (gateEnabled === false) {
    logger.info('无人值守裁决闸门未挂：没有配置审查模型（routing.provider / routing.model）。这是刻意的——没有判断能力时不替用户做判断，否则每个工具调用都会被判成「转人工」，而宿主审批策略是 never 时那等于全部拒绝。要门禁请配 routing.provider / routing.model。')
  }
  if (effects && effects.gate && effects.gate.ok === false) {
    // 不中止装配：闸门挂不上时插件其余部分仍然可用，但这条必须留痕，
    // 否则「无人值守裁决整层不生效」会变成一句只在文档里存在的设计。
    logger.warn(`无人值守裁决闸门未挂上：${effects.gate.code} ${effects.gate.message}`)
  } else if (effects && effects.gate) {
    logger.info(`无人值守裁决闸门已挂上（模式 ${effects.gate.mode}）`)
  }

  const clientBridge = applyClientBridge(host, { runtime, logger })
  if (clientBridge.ok === true) {
    disposers.push(clientBridge.dispose)
  } else {
    logger.warn(`客户端桥未挂上（${clientBridge.code}）：${clientBridge.message}`)
  }

  const guide = ensureGuide({
    workOrderRoot,
    logger,
    version: readPluginVersion(),
  })
  if (guide.action === 'wrote') logger.info(`首次使用说明已写到桌面：${guide.file}`)
  else if (guide.action === 'failed') logger.warn(`首次使用说明没写成（${guide.reason}）`) 

  // Butler 工作区说明（必加②「主会话首启引导」）。
// （细节见 docs/决定/）
  // 同样放在装配末段，且 ensureButlerAgents 内部保证不抛。
  const workspaceGuide = ensureButlerAgents({
    workOrderRoot,
    logger,
    version: AGENTS_GUIDE_VERSION,
  })
  if (workspaceGuide.action === 'wrote') logger.info(`Butler 工作区说明已写：${workspaceGuide.file}`)
  else if (workspaceGuide.action === 'failed') logger.warn(`Butler 工作区说明没写成（${workspaceGuide.reason}）`)

  const beaconRotation = silent ? { action: 'skipped' } : rotateBeaconIfNeeded({ workOrderRoot })
  if (beaconRotation.action === 'rotated') logger.info(`客户端信标已滚动：${beaconRotation.rolled}（上一份 ${beaconRotation.size} 字节）`)
  else if (beaconRotation.action === 'failed') logger.warn(`客户端信标滚动失败（${beaconRotation.reason}）：${beaconRotation.message}`)

  const toolsSummary = toolsRegistration && toolsRegistration.ok === true
    ? `${butlerTools.length} 个工具`
    : `工具注册失败（0/${butlerTools.length} 生效，${toolsRegistration && toolsRegistration.code ? toolsRegistration.code : CODES.HOST_API_MISSING}）`
  logger.info(`已装载 dsh-butler：${COMMANDS.length} 个命令（${COMMANDS.map((c) => c.id).join(' / ')}）、${toolsSummary}、服务 ${SERVICE_NAME}`)

  return () => {
    disposeAll(disposers, logger, 'dispose')
  }
}

/**
 * 给命令层复用的失败格式化（避免各处重复拼文本）。
 * @param {object} result
 * @returns {string}
 */
export function describeFailure(result) {
  return formatFailure(result)
}

/**
 * 宿主当前可调用的工具名清单。
 * Inspect 契约：`tools.schemas(scope?, toolSet?): ToolSchema[]`（projection 到
 * 模型可见的三键 + deferLoading，恰好够拿名字）。
 * @param {object} host
 * @returns {string[] | undefined} 取不到返回 undefined（调用方据此跳过校验）
 */
/**
 * 组织存档文件名。与 work_orders/ 同级（照 settings.json 的约定）。
 * 不放 paths.js：那个文件是「任务书落盘根」的单一职责模块，
 * 加一个与任务书无关的文件名会让「根」这个概念的边界变糊。
 */
const ORG_STATE_FILE = 'org.json'

/**
 * 读一次组织存档并做完整校验。
 * 三种结局分开报，不许合并：
 *   文件不存在   → { exists: false }：还没建公司，合法
 *   读/解析失败 → { ok: false, code: 'read-failed' }：环境问题，warn
 *   校验不过     → { ok: false, code: 'invalid' }：数据坏，warn 并附 fields
 * @param {string} workOrderRoot
 * @param {{ warn: (msg: string) => void }} logger
 * @returns {{ exists: boolean, ok: boolean, state?: object, code?: string, message?: string }}
 */
function readOrgState(workOrderRoot, logger) {
  if (typeof workOrderRoot !== 'string' || workOrderRoot === '') {
    return { exists: false, ok: true }
  }
  const path = join(dirname(workOrderRoot), ORG_STATE_FILE)
  let raw
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return { exists: false, ok: true }
    logger.warn(`组织存档读不到（${error && error.code ? error.code : 'unknown'}）：${path}`)
    return { exists: true, ok: false, code: 'read-failed', message: String(error && error.message) }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    logger.warn(`组织存档不是合法 JSON：${path}`)
    return { exists: true, ok: false, code: 'parse-failed', message: String(error && error.message) }
  }
  const checked = validateOrgState(parsed)
  if (checked.ok !== true) {
    logger.warn(`组织存档不合约（${checked.code}）：${checked.message}；${JSON.stringify(checked.fields ?? []).slice(0, 400)}`)
    return { exists: true, ok: false, code: 'invalid', message: checked.message, fields: checked.fields }
  }
  logger.info(`组织存档已装载：${checked.state.roles.length} 个岗位 / ${checked.state.members.length} 个人 / ${checked.state.kbScopes.length} 个知识域（版本 ${ORG_LAYER_VERSION}）`)
  return { exists: true, ok: true, state: checked.state }
}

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
 * Inspect 契约：`commands.find(agent, name): CommandDefinition | undefined`。
 * agent 传 undefined：本条校验只关心「包内有没有这个命令」，不关心谁在调。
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
