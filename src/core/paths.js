/**
 * 落盘根的推导 —— 任务书 §六 第 62 行。
 *
 * 落盘根固定为 `$DSH_HOME/butler/work_orders/`，形状：
 *   <root>/<id>/index.json   当前 rev 指针（只指、不存正文）
 *   <root>/<id>/<rev>.json   每版一份完整快照
 *   <root>/<id>/.lock        锁文件（写入期间存在）
 *   <root>/memory.json       最小任务记忆（只含 must_hold / not_doing）
 *
 * 三条规则：
 *   1. **不许静默退化**（t1 架构文档 G-2）：派生不出来就明说 `source: 'none'`，
 *      由调用方决定是「装配失败」还是「显式内存态」，不在本文件里偷偷当内存跑。
 *   2. 配置值优先于环境变量；环境变量只用于确定默认值。
 *   3. 派生的每一段都不许含分隔符残留，避免 ../ 逃逸。
 */

import { isAbsolute, join, normalize } from 'node:path'

/** 落盘根的三个段（不许在别处再拼一份字面量）。 */
export const WORK_ORDER_ROOT_SEGMENTS = Object.freeze(['butler', 'work_orders'])

/** 单张工单目录里的三个文件名。 */
export const STORE_FILES = Object.freeze({
  index: 'index.json',
  lock: '.lock',
  memory: 'memory.json',
})

/**
 * 从配置与环境派生落盘根。
 *
 * @param {{ configured?: string, env?: Record<string, string | undefined> }} [input]
 * @returns {{ ok: true, root: string, source: 'config' | 'dsh_home' } | { ok: false, code: string, message: string, source: 'none' }}
 */
export function resolveWorkOrderRoot(input = {}) {
  const configured = typeof input.configured === 'string' ? input.configured.trim() : ''
  if (configured !== '') {
    return { ok: true, root: normalize(configured), source: 'config' }
  }

  const env = input.env ?? process.env
  const home = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  if (home === '') {
    return {
      ok: false,
      code: 'E_DSH_HOME_MISSING',
      source: 'none',
      message: `派生不出落盘根：既没配 workOrderRoot，也没有 $DSH_HOME。任务书状态无法落盘（任务书 §六 要求磁盘为真源）。`,
    }
  }
  if (!isAbsolute(home)) {
    return {
      ok: false,
      code: 'E_DSH_HOME_INVALID',
      source: 'none',
      message: `$DSH_HOME 必须是绝对路径，收到「${home}」。`,
    }
  }
  return { ok: true, root: join(normalize(home), ...WORK_ORDER_ROOT_SEGMENTS), source: 'dsh_home' }
}

/**
 * 诊断用：把落盘根与它下面现有工单数报出来（只读，不建目录）。
 *
 * readdir 失败**不许空 catch 吞掉**（t7 review finding）：吞掉之后 `describe()` 会
 * 报「下面 0 张单」，把一个读不出来的目录说成空目录。这里改成显式降级：
 *   - 返回值带 `degraded: { code, message }`，`workOrders` 保持 `[]` 但 `listable: false`；
 *   - 同时调 `options.logger.warn` 记一条，让日志里也有痕。
 *
 * @param {string} root
 * @param {(path: string) => string[]} listDirs 注入一个 readdirSync 包装，保持本文件纯函数
 * @param {{ source?: 'config' | 'dsh_home' | 'none', logger?: { warn: (m: string) => void } }} [options]
 */
export function describeRoot(root, listDirs, options = {}) {
  const source = options.source ?? 'configured'
  if (typeof root !== 'string' || root === '') {
    return { root: '', mode: 'memory', source: 'none', workOrders: [], listable: false, degraded: null }
  }
  let workOrders = []
  try {
    workOrders = typeof listDirs === 'function' ? listDirs(root) : []
  } catch (error) {
    // 根还不存在 = 还没建过单，这是首次运行的正常状态，不是「读不出来」。
    // 只有 ENOENT 之外的错误才算降级（权限、IO、路径不是目录……）。
    if (error && error.code === 'ENOENT') {
      return { root, mode: 'disk', source, workOrders: [], listable: true, degraded: null }
    }
    const message = error instanceof Error ? error.message : String(error)
    const degraded = {
      code: 'E_WORK_ORDER_ROOT_UNREADABLE',
      message: `读不出落盘根 ${root}：${message}。下面实际有几张单不知道，别把这份列表当全量。`,
    }
    if (options.logger && typeof options.logger.warn === 'function') options.logger.warn(degraded.message)
    return { root, mode: 'disk', source, workOrders: [], listable: false, degraded }
  }
  return { root, mode: 'disk', source, workOrders, listable: true, degraded: null }
}
