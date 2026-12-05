/**
 * 五个平台适配器的总入口。
 *
 * 一张表驱动，不写 if/else 链：新增一家只加一行，而 if 链漏一支的后果是
 * 「某平台静默不发送」——那种错没有异常，只有用户问「为什么它不回我」。
 *
 * `lark` 是 `feishu` 的别名（与 src/config.js 的 IM_CHANNEL_ALIASES 同一口径）。
 * 别名在这里归一，不另建一个 lark.js —— 同一套协议两个文件，改一处忘另一处是必然的。
 */

import * as dingtalk from './dingtalk.js'
import * as feishu from './feishu.js'
import * as qq from './qq.js'
import * as wecom from './wecom.js'
import * as weixin from './weixin.js'

/**
 * 平台 → 适配器。键与 src/config.js 的 IM_CHANNEL_IDS 取交集之外的 lark 单独归一。
 * @type {Record<string, { buildPayload: Function, normalizeResult: Function, maxBytes: number }>}
 */
const TABLE = Object.freeze({
  weixin: Object.freeze({ buildPayload: weixin.buildPayload, normalizeResult: weixin.normalizeResult, maxBytes: weixin.WEIXIN_MAX_BYTES }),
  wecom: Object.freeze({ buildPayload: wecom.buildPayload, normalizeResult: wecom.normalizeResult, maxBytes: wecom.WECOM_MAX_BYTES }),
  dingtalk: Object.freeze({ buildPayload: dingtalk.buildPayload, normalizeResult: dingtalk.normalizeResult, maxBytes: dingtalk.DINGTALK_MAX_BYTES }),
  feishu: Object.freeze({ buildPayload: feishu.buildPayload, normalizeResult: feishu.normalizeResult, maxBytes: feishu.FEISHU_MAX_BYTES }),
  qq: Object.freeze({ buildPayload: qq.buildPayload, normalizeResult: qq.normalizeResult, maxBytes: qq.QQ_MAX_BYTES }),
})

/** 出站支持哪些平台。`lark` 不在表里 —— 它是别名，不是第六家。 */
export const OUTBOUND_PLATFORMS = Object.freeze(Object.keys(TABLE))

/**
 * @param {string} platform
 * @returns {string} 归一后的平台名（`lark` → `feishu`），认不出返回空串
 */
export function canonicalPlatform(platform) {
  const name = typeof platform === 'string' ? platform.trim().toLowerCase() : ''
  if (name === 'lark') return 'feishu'
  return Object.prototype.hasOwnProperty.call(TABLE, name) ? name : ''
}

/**
 * 取某平台的适配器。
 * @param {string} platform
 * @returns {{ ok: true, name: string, buildPayload: Function, normalizeResult: Function, maxBytes: number }
 *   | { ok: false, code: string, message: string }}
 */
export function adapterOf(platform) {
  const name = canonicalPlatform(platform)
  if (name === '') {
    return {
      ok: false,
      code: 'E_OUTBOUND_UNKNOWN_PLATFORM',
      message: `没有这个平台的出站适配器：「${String(platform)}」只支持 ${OUTBOUND_PLATFORMS.join(' / ')}（lark 归到 feishu）`,
    }
  }
  return { ok: true, name, ...TABLE[name] }
}

export { dingtalk, feishu, qq, wecom, weixin }
