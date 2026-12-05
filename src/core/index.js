/** core 层入口 —— 状态机 / 落盘根 / 记忆 / 写面提示的取用点。 这里不写任何逻辑，也不许在这里再定义第二份表。 */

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
