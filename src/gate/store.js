/**
 * 规则表的运行时持有者 —— 「装配一次，闸门与端点共用一份」。
 *
 * 为什么必须是模块级单例，而不是从 `createAdjudicateGate` 的参数走：
 *   `src/web/index.js:122` 是 `gateRulesRoute()`，**零参注册**。routes.js 与
 *   web/index.js 都在本任务的写面之外，所以 handler 拿不到 `runtime`、拿不到 config。
 *   而规则表又有两个读者：`tools/pre-execute` 闸门（判）与 `/gate/rules` 端点（读写）。
 *   两个读者共享一份状态，唯一不越界的手段就是一个模块级单例。
 *
 * 这个设计有一个必须写明的后果（也是本仓库反复出现的同形缺陷）：
 *   **闸门没装配 ≠ 有规则但空。**
 *   没装配时 `active === null`，`check()` 返回 `null`（不表态，交 judge），
 *   `/gate/rules` 必须回 501 或一个明确的 `assembled:false`，
 *   **绝不许回一张空表**。回空表的话，运维看到 `{"rules":[]}` 会得出
 *   「规则表是空的」这个结论 —— 而真相是「规则表根本不存在」。
 *   这两件事的排查方向完全相反：前者去加规则，后者去查为什么没挂上。
 *
 * 落盘为什么是独立文件 `$DSH_HOME/butler/gate-rules.json`：
 *   `core/settings.js` 的 normalize 白名单只有 defaultModel / routes /
 *   permissionMode / speech / silent 五项，没有 gate；`src/config.js` 又在写面之外。
 *   所以规则表既不进 settings.json 也不进 config，单独一个文件。
 *   这条还带一条断言：写完之后 settings.json 的字节必须未变 ——
 *   只断言「写到了正确的地方」不够，还要断言「没写到别的地方」，
 *   否则两条写入路径同时存在，将来没人说得清哪份生效。
 *
 * 原子写与锁一律复用 `services/store-io.js`，不在这里另造一份：
 *   一份锁两处实现，等于两处都可能漏 unlock。
 */

import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { recordAudit } from '../core/audit.js'
import { atomicWriteJson, withLock } from '../services/store-io.js'
import { buildAuditEntry } from './audit.js'
import { composeRules, decide, matchTool, validateRules } from './rules.js'
import { createQuota, DEFAULT_LIMIT, DEFAULT_WINDOW_MS } from './quota.js'

/** 规则表的落盘文件名。与 `settings.json` 同级（都在 `$DSH_HOME/butler/` 下）。 */
export const GATE_RULES_FILE_NAME = 'gate-rules.json'

/**
 * 规则文件在磁盘上的位置。
 * 与 `core/settings.js:settingsPath` 同一条推导：`dirname(workOrderRoot)` 就是 butler 根。
 * @param {string} workOrderRoot
 * @returns {string}
 */
export function gateRulesPath(workOrderRoot) {
  if (typeof workOrderRoot !== 'string' || workOrderRoot === '') return ''
  return join(dirname(workOrderRoot), GATE_RULES_FILE_NAME)
}

/**
 * 造一份规则表实例。
 *
 * @param {{
 *   config?: { rules?: unknown[], allowTools?: unknown[], denyTools?: unknown[], autoApprove?: unknown[] },
 *   workOrderRoot?: string,
 *   quota?: { limit?: number, windowMs?: number, now?: () => number },
 *   logger?: object,
 *   record?: (root: string, entry: object) => unknown,
 * }} [options]
 *   `record` 可注入：测试不想真写盘时传一个收集器。缺省才去 import `core/audit.js`。
 *   延迟 import 是刻意的 —— `core/audit.js` 会 `emitChanged()`，
 *   顶层 import 会让「只想单测规则表」的测试也拉起那条广播链。
 * @returns {object}
 */
export function createGateTable(options = {}) {
  const logger = options.logger && typeof options.logger === 'object'
    ? options.logger
    : { debug() {}, info() {}, warn() {} }
  let workOrderRoot = typeof options.workOrderRoot === 'string' ? options.workOrderRoot : ''
  let config = normalizeGateConfig(options.config)
  let rules = composeRules(config)
  let validation = validateRules(config)
  const quota = createQuota({
    limit: options.quota && Number.isInteger(options.quota.limit) ? options.quota.limit : DEFAULT_LIMIT,
    windowMs: options.quota && Number.isFinite(options.quota.windowMs) ? options.quota.windowMs : DEFAULT_WINDOW_MS,
    now: options.quota && typeof options.quota.now === 'function' ? options.quota.now : undefined,
  })
  const record = typeof options.record === 'function' ? options.record : defaultRecord

  /** 校验失败时只警告、不拆表：拆表会让一次配置手误变成「门禁消失」。 */
  function reportValidation() {
    if (validation.ok) return
    for (const item of validation.problems) {
      logger.warn(`门禁规则表配置有问题（${item.path}）：${item.problem}`)
    }
  }
  reportValidation()

  /**
   * 规则表对一次调用的结论。
   *
   * 返回 `null` = 本层不表态（调用方必须落到三层裁决，**不是**放行）。
   * 返回 `{ action, ruleId, reason }` = 本层的结论。
   *
   * 顺序不能改：
   *   ① deny 先出 —— 配额不参与，deny 也不可能被 autoApprove 提上去；
   *   ② autoApprove 只把 `ask`（或「没规则命中」）提成 `allow`，且必须过配额；
   *   ③ 其余原样返回。
   *
   * 第 ② 步是本任务的安全核心：**autoApprove 的默认语义是「有上限的便利」**。
   * 走 allow 就意味着 `proceed()` —— 三层裁决与模型审查一起被跳过。
   * 所以它每提一次都要从配额里扣，扣不到就退回 `ask`。
   *
   * @param {{ name?: string, arguments?: unknown }} call
   * @param {{ signal?: AbortSignal }} [exec] 保留位：本层是同步纯判定，不消费 signal
   * @returns {{ action: 'allow'|'ask'|'deny', ruleId: string, reason: string } | null}
   */
  function check(call, exec) {
    // signal 是异步闸门的义务，本层同步完成、零等待，所以只做一次早退检查：
    // 已被取消的调用没必要再走后面的判定（也免得误把一次取消记成一条 deny 审计）。
    const signal = exec && exec.signal
    if (signal && signal.aborted) return null
    try {
      const decided = decide(rules, call)
      const tool = call && typeof call.name === 'string' ? call.name.trim() : ''
      if (decided && decided.action === 'deny') {
        audit(decided, tool, call, exec)
        return decided
      }
      if (autoApproveHits(tool) && (decided === null || decided.action === 'ask')) {
        const taken = quota.take(tool)
        if (taken.allowed) {
          return {
            action: 'allow',
            ruleId: `autoApprove:${tool}`,
            reason: `「${tool}」在 autoApprove 里，本窗口第 ${taken.used}/${taken.limit} 次，自动批准。`,
          }
        }
        // 超配额：退回 ask，并把额度说清楚 —— 「为什么这次要问」必须能读懂，
        // 否则运维只知道「突然开始问了」，会去改规则而不是等窗口。
        const result = {
          action: 'ask',
          ruleId: `autoApprove:${tool}`,
          reason: `「${tool}」的自动审批配额已用完（本窗口 ${taken.used}/${taken.limit}），这一次转人工确认。`,
        }
        audit(result, tool, call, exec)
        return result
      }
      if (decided && decided.action === 'ask') audit(decided, tool, call, exec)
      return decided
    } catch (error) {
      // 规则表自己炸了：不表态（交给 judge），但必须留痕。
      // 这里不能返回 deny —— 规则表是**附加**层，它坏了不该把整条链路堵死；
      // 但也不能返回 allow，那等于「坏了就当没有」。
      logger.warn(`门禁规则表判定抛错，本次交给三层裁决：${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }

  /** 审计只记 deny 与 ask。allow 不记：那是流水账，会把审计页淹掉。 */
  function audit(verdict, tool, call, exec) {
    const root = workOrderRoot
    if (root === '') return
    const entry = buildAuditEntry({
      action: verdict.action,
      ruleId: verdict.ruleId,
      tool,
      args: call ? call.arguments : undefined,
      reason: verdict.reason,
      actor: exec && typeof exec.agent === 'string' && exec.agent.trim() !== '' ? exec.agent.trim() : 'gate',
    })
    try {
      const written = record(root, entry)
      if (written && written.ok === false) {
        logger.warn(`门禁审计没落盘（${written.code}）：${written.message}`)
      }
    } catch (error) {
      logger.warn(`门禁审计写入抛错：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  function autoApproveHits(tool) {
    const list = config.autoApprove
    if (!Array.isArray(list) || list.length === 0) return false
    return list.some((pattern) => matchTool(pattern, tool))
  }

  /** 端点读用的快照。`assembled` 恒为 true —— 调用方已经拿到实例就说明装配过了。 */
  function snapshot() {
    return {
      assembled: true,
      rules: rules.map((rule) => ({ ...rule })),
      config: { ...config, rules: [...config.rules], allowTools: [...config.allowTools], denyTools: [...config.denyTools], autoApprove: [...config.autoApprove] },
      validation: { ok: validation.ok, problems: validation.problems.map((item) => ({ ...item })) },
      quota: { limit: quota.limit, windowMs: quota.windowMs },
      path: gateRulesPath(workOrderRoot),
    }
  }

  /** 换一份配置（端点写入后调）。校验照跑，失败也换 —— 但把问题带出去。 */
  function replace(nextConfig) {
    config = normalizeGateConfig(nextConfig)
    rules = composeRules(config)
    validation = validateRules(config)
    reportValidation()
    return validation
  }

  /**
   * 从盘上读回规则表。文件不存在 = 用当前（默认）配置，不是错误。
   * @returns {{ ok: boolean, loaded: boolean, message?: string }}
   */
  function load() {
    const path = gateRulesPath(workOrderRoot)
    if (path === '') return { ok: false, loaded: false, message: '没有工单落盘根，读不了规则文件' }
    let raw
    try {
      raw = readFileSync(path, 'utf8')
    } catch (error) {
      if (error && error.code === 'ENOENT') return { ok: true, loaded: false }
      return { ok: false, loaded: false, message: error instanceof Error ? error.message : String(error) }
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      return { ok: false, loaded: false, message: `规则文件不是合法 JSON：${error instanceof Error ? error.message : String(error)}` }
    }
    replace(parsed)
    return { ok: true, loaded: true }
  }

  /**
   * 写回盘上。原子写 + 锁，复用 store-io。
   * @param {object} [nextConfig] 不传就写当前配置
   * @returns {{ ok: boolean, path?: string, message?: string, validation?: object }}
   */
  function save(nextConfig) {
    const path = gateRulesPath(workOrderRoot)
    if (path === '') return { ok: false, message: '没有工单落盘根，写不了规则文件' }
    if (nextConfig !== undefined) replace(nextConfig)
    const payload = {
      schemaVersion: 1,
      rules: config.rules,
      allowTools: config.allowTools,
      denyTools: config.denyTools,
      autoApprove: config.autoApprove,
    }
    try {
      mkdirSync(dirname(path), { recursive: true })
      withLock(dirname(path), () => atomicWriteJson(path, payload))
    } catch (error) {
      return { ok: false, path, message: error instanceof Error ? error.message : String(error) }
    }
    return { ok: true, path, validation }
  }

  return {
    check,
    snapshot,
    replace,
    load,
    save,
    validate: () => validation,
    setRoot(root) {
      workOrderRoot = typeof root === 'string' ? root : ''
      return workOrderRoot
    },
    root: () => workOrderRoot,
  }
}

/** 把外部配置收敛成四张表。多余键不在这里报 —— 那是 `validateRules` 的事。 */
function normalizeGateConfig(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const listOf = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.trim() !== '') : [])
  return {
    rules: Array.isArray(source.rules) ? source.rules.filter((item) => item && typeof item === 'object' && !Array.isArray(item)) : [],
    allowTools: listOf(source.allowTools),
    denyTools: listOf(source.denyTools),
    autoApprove: listOf(source.autoApprove),
  }
}

/** 可替换的落盘实现。`null` = 用 `core/audit.js` 的真实现。 */
let recorder = null

/** 缺省落盘：走 `core/audit.js` 的 `recordAudit`（它负责建目录与发广播）。 */
function defaultRecord(root, entry) {
  return (recorder ?? recordAudit)(root, entry)
}

/** 装配层或测试可换掉落盘实现（传 `null` 恢复真实实现）。 */
export function setAuditRecorder(fn) {
  recorder = typeof fn === 'function' ? fn : null
}

/**
 * 模块级当前实例 —— 闸门与端点共用的一份。
 * `null` = 没装配。**这个 null 必须能被端点区分出来**（见文件头）。
 * @type {object|null}
 */
let active = null

/** @param {object|null} table */
export function setActiveGateTable(table) {
  active = table && typeof table === 'object' ? table : null
  return active
}

/** @returns {object|null} */
export function getActiveGateTable() {
  return active
}

/** 卸载时清掉，避免下一次装配读到上一份残留规则。 */
export function clearActiveGateTable() {
  active = null
}

/**
 * 端点试算用：给定一次调用，返回结论。没装配时返回 `null`，
 * 与「装配了但没规则命中」的 `null` **不是同一件事** —— 调用方必须先看 `getActiveGateTable()`。
 * @param {{ name?: string, arguments?: unknown }} call
 * @returns {{ action: string, ruleId: string, reason: string } | null}
 */
export function checkActiveGate(call) {
  if (active === null) return null
  return active.check(call)
}
