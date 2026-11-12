/**
 * 界面层（给人看的两块固定形状）——确认卡与回报。
 *
 * 两块都只定形状与上限，不写话术：话术在 src/prompts/。
 * 这一层不进宿主工具表，也不注册任何东西，只被命令与后续 butler_* 工具调用。
 */

export const SURFACE_VERSION = 1

export {
  CONFIRM_FIELDS,
  NOT_DOING_COUNT,
  SAMPLE_KINDS,
  RISK_LINES,
  CANCEL_PATHS,
  riskLineOf,
  checkCancelPath,
  renderConfirmCard,
} from './confirm.js'

export { REPORT_SHAPE, renderReport } from './report.js'
