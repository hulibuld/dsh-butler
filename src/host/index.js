/**
 * 宿主接入层出口 —— 八块纯逻辑 + 一个统一入口。
 *   wake                终态报告 → 按 meta.origin_session 唤醒回报层（零定时器）
 *   terminal-events     宿主真实事件目录（subagent/end 等）→ 报告候选；listTasks 对账
 *   deliver             把结果送回 origin_session（没有它 wake 只能失败，不许假装成功）
 */

export const HOST_LAYER_VERSION = 2

export const HOST_MODULES = Object.freeze([
  'probe-ledger',
  'idempotent-dispatch',
  'wake',
  'terminal-events',
  'terminal-report',
  'task-request',
  'deliver',
  'publish-script',
  'missing-agentteams',
  'bridge',
  'adjudicate',
])

export const WIRING_NOTE =
  '本层只出纯逻辑：不注册、不订阅定时器、不直接读写磁盘。接线点三处——src/index.js 的 apply()（装配 + 订终态事件）、services/team-service.js 的 dispatchWorkOrder（重探账本 + 幂等账本）、commands/register.js（把三段式提示接到命令输出）。'

export {
  PROBE_LEDGER_FILE,
  PROBE_LEDGER_LIMIT,
  createProbeLedger,
} from './probe-ledger.js'

export { dispatchKey, createDispatchLedger } from './idempotent-dispatch.js'

export {
  TERMINAL_EVENTS,
  EXECUTOR_EDGES,
  NO_HEARTBEAT,
  originSessionOf,
  toUserMessage,
  handleTerminalReport,
  subscribeTerminalReports,
  reportsFromEvent,
  workOrderIdFor,
} from './wake.js'

// 宿主真实事件的目录与判定（旧实现的三个 agentTeams/task:* 名字不存在，见 PHANTOM_EVENTS）。
export {
  PHANTOM_EVENTS,
  SUBSCRIBABLE_EVENTS,
  SWEEP_EVENTS,
  STOP_REASON_OUTCOME,
  reportFromSubagentEnd,
  readAssistantSummary,
  taskIdFromSubject,
  reconcileFromListTasks,
} from './terminal-events.js'

// 派活请求的唯一适配器（四键 CreateTeamTaskRequest）与终态报告的唯一契约。
export { TASK_REQUEST_KEYS, buildTaskRequest, assertTaskRequest, describeTask, subjectFor, toAgentTeamsRequest } from './task-request.js'
export { TERMINAL_REPORT_FIELDS, SUMMARY_MAX, OUTCOMES, normalizeTerminalReport, normalizePoints, normalizeEvidence, hasTerminalContent } from './terminal-report.js'

// 投递器：把终态结果送回 origin_session（没有它 wake 只能失败，不许假装成功）。
export { DELIVER_CHANNELS, createDeliverer } from './deliver.js'

export {
  PUBLISH_ACTIONS,
  PUBLISH_ACTION_LABELS,
  PUBLISH_MAX_RETRY,
  validatePublishActionName,
  validatePublishAction,
  validatePublishPlan,
  runPublishPlan,
} from './publish-script.js'

export {
  HOST_MISSING_HINTS,
  HOST_MISSING_DEFAULTS,
  FALLBACK_PRODUCE_ONLY,
  normalizeHints,
  formatHostMissing,
  hostMissingEnvelope,
} from './missing-agentteams.js'

export { BRIDGE_METHODS, createHostBridge } from './bridge.js'

// —— 无人值守三层裁决 ——
//
// 只导出纯逻辑与判据表；真正调用模型的那一层（reviewer）由调用方注入，
// 本层不 import 宿主、不发请求。接线点见 WIRING_NOTE。
export {
  LAYERS,
  LAYER_LABELS,
  VERDICTS,
  STATIC_RULES,
  judge,
  runStaticLayer,
  settleForAttendance,
  unattendedRejectReason,
  isGitForcePush,
  isRecursiveDelete,
  isRealPublish,
  isDraftRun,
  isReadOnlyAction,
} from './adjudicate.js'

// —— 兼容转出（t11 round-3 finding）——
//
// tests/suite-t41.mjs 原本直接 import `../src/lib/host-bridge.js`（内部适配层）。
// 那层与这里**同名不同签名**：
//   formatHostMissing  适配层返回 { ok, text }；本入口返回字符串
//   validatePublishStep / wake  只存在于适配层
// 所以不是「改个路径」就行。这里把三个符号从对外入口转出（formatHostMissing 用
// Legacy 别名避免与字符串版撞名），测试只依赖对外入口，适配层回归内部实现细节。
export { validatePublishStep, wake, formatHostMissing as formatHostMissingLegacy } from '../lib/host-bridge.js'
