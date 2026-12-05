/**
 * 跨工作区扫描 —— 在一个根下找出所有「工作区」，各带工单数。
 *
 * 这个文件只回答一个问题：**给定一个根，下面有哪些工作区、各有多少张单**。
 * 它不读单内容、不判权限、不派活 —— 那三件事各有各的位置。
 *
 * 两条硬约束，都来自真实风险：
 *
 * 1. **不许跟软链出去。** 扫描的输入是用户给的根，而根下面可能放着指向
 *    `~/.ssh`、`/etc`、或别的项目的软链。跟着走过去不只是「多读几个目录」：
 *    一个 `../escape` 的链就能让「本工作区有哪些单」变成「这台机器上有哪些单」，
 *    而调用方拿到的是看起来完全正常的列表。
 *    所以遍历用 `lstat`（不解析软链）并且对每个候选目录做一次**真实路径前缀校验**：
 *    解析后的路径必须仍在根的解析后路径之内。
 *
 * 2. **读不出来不等于空。** 某个子目录没权限（EACCES）或消失了（ENOENT）时，
 *    要把它记进 `skipped` 并带上原因，而不是当成「这个工作区 0 张单」。
 *    「查了没有」与「查不了」是两件事 —— 混成一件，用户会去别处找单。
 */

import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, join, relative, resolve, sep } from 'node:path'
import { CODES } from '../lib/errors.js'

/** 错误码唯一真源的别名：本文件不另立码表。 */
const TASK_CONTRACT_INVALID = CODES.TASK_CONTRACT_INVALID

/** 工单落盘目录在工单根下的名字（与 work-order-store 的约定一致）。 */
export const WORK_ORDERS_DIR = 'work_orders'

/**
 * 一个目录是不是「工作区」。
 *
 * 判据只看一个：它下面有没有 `work_orders` 子目录。
 * 不去看 marker 文件、不去看 AGENTS.md —— 那些是**我们写进去的**，
 * 用自己写的东西当识别依据，等于「只有我们建过的才算工作区」，
 * 而真实场景里工作区可能是别的版本、别的工具建的。
 *
 * @param {string} dir
 * @returns {boolean}
 */
export function looksLikeWorkspace(dir) {
  try {
    // lstat 不解析软链：`work_orders` 本身也不能是软链，否则计数会算到根外面去。
    const stat = lstatSync(join(dir, WORK_ORDERS_DIR))
    return stat.isDirectory()
  } catch {
    return false
  }
}

/**
 * 数一个工作区里的工单数。
 *
 * @param {string} workspaceDir
 * @returns {{ count: number } | { count: 0, error: string }}
 */
function countOrders(workspaceDir) {
  const ordersDir = join(workspaceDir, WORK_ORDERS_DIR)
  try {
    const entries = readdirSync(ordersDir, { withFileTypes: true })
    // 只数目录：工单是一版一目录（index.json 指针 + <rev>.json），
    // 散落的文件不是工单，数进来会让「N 张单」这个数字对不上看板。
    let count = 0
    for (const entry of entries) {
      if (entry.isDirectory()) count += 1
    }
    return { count }
  } catch (error) {
    return { count: 0, error: error && error.code ? error.code : 'E_UNREADABLE' }
  }
}

/**
 * 判断 `candidate` 的解析后路径是否仍在 `rootReal` 之内。
 *
 * 用相对路径判，不用字符串 startsWith：`/a/bc` 以 `/a/b` 开头，
 * 但它不在 `/a/b` 里面。这类前缀混淆在路径校验里是经典漏洞。
 *
 * @param {string} rootReal 根的**真实**路径（已 realpath）
 * @param {string} candidate 待判路径
 * @returns {boolean}
 */
function isInside(rootReal, candidate) {
  let candidateReal
  try {
    candidateReal = realpathSync(candidate)
  } catch {
    return false
  }
  if (candidateReal === rootReal) return true
  const rel = relative(rootReal, candidateReal)
  if (rel === '') return true
  // `..` 开头说明它跑到根外面去了（或被软链带到别处）。
  if (rel === '..' || rel.startsWith('..' + sep)) return false
  return !rel.startsWith(sep) // 绝对路径说明两边不在同一棵树上
}

/**
 * 扫一个根下的所有工作区。
 *
 * @param {string} root 扫描根（通常是 `$DSH_HOME` 或某个项目根）
 * @param {{ maxDepth?: number }} [options]
 * @returns {{
 *   ok: true,
 *   root: string,
 *   workspaces: Array<{ name: string, path: string, orders: number }>,
 *   skipped: Array<{ path: string, reason: string }>,
 *   totalOrders: number
 * } | { ok: false, code: string, message: string }}
 */
export function scanWorkspaces(root, options = {}) {
  const raw = typeof root === 'string' ? root.trim() : ''
  if (raw === '') {
    // 用表内的错误码而不是自造一个：错误码表在 src/lib/errors.js 是唯一真源，
    // 本文件自造码会让「按码分类处理」的调用方漏掉这一支。细节走 fields。
    return {
      ok: false,
      code: TASK_CONTRACT_INVALID,
      message: '扫描需要一个根路径；给空字符串等于扫全盘，不做。',
      fields: [{ path: 'root', problem: '必须是非空字符串' }],
    }
  }

  const rootAbs = resolve(raw)
  let rootReal
  try {
    rootReal = realpathSync(rootAbs)
  } catch (error) {
    return {
      ok: false,
      code: TASK_CONTRACT_INVALID,
      message: `扫不了这个根：${rootAbs}（${error && error.code ? error.code : 'unknown'}）。这不是「下面没有工作区」。`,
      fields: [{ path: 'root', problem: error && error.code ? error.code : 'E_UNREADABLE' }],
    }
  }

  // 深度上限：默认 3 层。根是 $DSH_HOME 时，工作区通常在一两层内；
  // 无上限地递归整个家目录既慢又会撞上各种特殊目录。
  const maxDepth = Number.isInteger(options.maxDepth) && options.maxDepth >= 1 ? options.maxDepth : 3

  const workspaces = []
  const skipped = []

  const walk = (dir, depth) => {
    if (depth > maxDepth) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      skipped.push({ path: dir, reason: error && error.code ? error.code : 'E_UNREADABLE' })
      return
    }
    for (const entry of entries) {
      // 只认真实目录。`entry.isSymbolicLink()` 直接跳过 —— 这就是「不跟软链」的落点：
      // 不是先跟进去再校验，而是根本不进入。
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      const full = join(dir, entry.name)
      if (!isInside(rootReal, full)) {
        skipped.push({ path: full, reason: 'ESCAPES_ROOT' })
        continue
      }
      if (looksLikeWorkspace(full)) {
        const counted = countOrders(full)
        if (counted.error) {
          skipped.push({ path: join(full, WORK_ORDERS_DIR), reason: counted.error })
        }
        workspaces.push({ name: basename(full), path: full, orders: counted.count })
        // 工作区内部不再往下扫：它自己的子目录是工单，不是工作区。
        continue
      }
      walk(full, depth + 1)
    }
  }

  // 根本身也可能就是工作区（用户直接指到某个工作区）。
  if (looksLikeWorkspace(rootReal)) {
    const counted = countOrders(rootReal)
    if (counted.error) skipped.push({ path: join(rootReal, WORK_ORDERS_DIR), reason: counted.error })
    workspaces.push({ name: basename(rootReal), path: rootReal, orders: counted.count })
  } else {
    walk(rootReal, 1)
  }

  const totalOrders = workspaces.reduce((sum, item) => sum + item.orders, 0)
  return { ok: true, root: rootReal, workspaces, skipped, totalOrders }
}

/**
 * 判断一个路径是不是目录（供调用方在展示前自检）。
 * @param {string} path
 * @returns {boolean}
 */
export function isDirectory(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}
