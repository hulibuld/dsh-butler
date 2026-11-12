/**
 * core 层入口 —— 状态机 / 落盘根 / 记忆 / 写面提示的取用点。
 *
 * 四块契约数据各自有真源文件，本文件只汇总导出，便于 `src/services/**` 一次取齐：
 *   - state-machine.js：TRANSITIONS / PROMOTERS / TIME_THRESHOLDS / lazyStatusOf（任务书 §六）
 *   - paths.js：落盘根推导（任务书 §六 第 62 行）
 *   - memory.js：最小任务记忆（任务书 §二.3）
 *   - write-scope.js：write_scope 只提示不拦截（任务书 §五 / §七）
 *
 * 这里不写任何逻辑，也不许在这里再定义第二份表。
 */

export {
  PROMOTERS,
  PROMOTER_IDENTITIES,
  STATE_MACHINE_VERSION,
  STATUSES,
  STATUS_LABELS,
  TERMINAL_STATUSES,
  TIME_THRESHOLDS,
  TRANSITIONS,
  allowedNext,
  describeIllegalTransition,
  describeWrongPromoter,
  isLegalTransition,
  lazyStatusOf,
  promotersOf,
} from './state-machine.js'

export {
  STORE_FILES,
  WORK_ORDER_ROOT_SEGMENTS,
  describeRoot,
  resolveWorkOrderRoot,
} from './paths.js'

export {
  MEMORY_ALLOWED_KEYS,
  MEMORY_FORBIDDEN,
  MEMORY_MAX_BYTES,
  MEMORY_MAX_ITEM_CHARS,
  MEMORY_MAX_ITEMS,
  createTaskMemory,
  emptyMemoryEntry,
  validateMemoryEntry,
} from './memory.js'

export {
  WRITE_SCOPE_HINT_LIMIT,
  hintMemberScopes,
  hintWriteScope,
} from './write-scope.js'
