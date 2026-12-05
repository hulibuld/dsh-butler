/**
 * 钉钉自定义机器人出站适配器。
 *
 * 两个纯函数：buildPayload(文本, 目标) 与 normalizeResult(HTTP 响应)。
 *
 * ── 字段名与入站对齐 ────────────────────────────────────────────
 *
 * 入站验签在 src/im/sign.js 的 verifyDingTalk：签的是 query 里的
 * `timestamp` 与 `sign`，算法是 `HMAC-SHA256(secret, "${timestamp}\n${secret}")` 取 base64。
 * 出站加签用的是**同一套**参数名与同一个算法（钉钉的机器人加签与回调验签共用一个口径）。
 * 名字对得上才可能在一次排查里把两边的日志并排看。
 *
 * ── 为什么 sign 在这里算而不是在 deliver 里算 ────────────────────
 *
 * 它是纯计算：给定 timestamp 与 secret，输出一个固定字符串，不读盘不联网。
 * 放到 deliver 里会让「每个平台的凭据怎么进请求」散在两处；
 * 而 deliver 一旦开始按平台分支，适配器就不再是适配器了。
 * timestamp 由调用方给（不在这里读时钟），这样测试能钉死签名值。
 *
 * ── 成功判据 ────────────────────────────────────────────────
 *
 * `errcode === 0`。钉钉限流时回 200 + `{errcode: 130101, errmsg: 'send too fast'}`。
 */

import { createHmac } from 'node:crypto'

export const DINGTALK_PLATFORM = 'dingtalk'
export const DINGTALK_MAX_BYTES = 20000
export const DINGTALK_HOST = 'oapi.dingtalk.com'
export const DINGTALK_PATH = '/robot/send'

const RETRYABLE_ERRCODES = new Set([
  -1, // 系统繁忙
  130101, // 发送速度太快
  43004, // 对方未关注（等一下也不会好，但钉钉自己会重投，按可重试处理更安全）
])

/**
 * 钉钉的加签：`HMAC-SHA256(key=secret, data="${timestamp}\n${secret}")` → base64。
 * 与 src/im/sign.js 的 verifyDingTalk 是同一个算式（那边是验，这边是签）。
 *
 * @param {string} secret
 * @param {string} timestamp 毫秒时间戳的十进制字符串
 * @returns {string}
 */
export function signDingTalk(secret, timestamp) {
  return createHmac('sha256', secret).update(`${timestamp}\n${secret}`, 'utf8').digest('base64')
}

/**
 * @param {string} text 已经按字节切好的**一片**
 * @param {{ chatType?: string, to?: string, credential?: object, timestamp?: string|number, atUserIds?: string[] }} [target]
 * @returns {{ ok: true, maxBytes: number, request: object } | { ok: false, code: string, message: string }}
 */
export function buildPayload(text, target = {}) {
  const content = typeof text === 'string' ? text : String(text ?? '')
  if (content === '') {
    return { ok: false, code: 'E_DINGTALK_EMPTY', message: '钉钉不接受空正文' }
  }

  const credential = target.credential && typeof target.credential === 'object' ? target.credential : {}
  const accessToken = typeof credential.accessToken === 'string' ? credential.accessToken.trim() : ''
  if (accessToken === '') {
    return {
      ok: false,
      code: 'E_DINGTALK_NO_TOKEN',
      message: '钉钉出站缺凭据：im.dingtalk.accessToken 必须配（自定义机器人 webhook 里那段 access_token）',
    }
  }

  const params = new URLSearchParams({ access_token: accessToken })
  const secret = typeof credential.secret === 'string' ? credential.secret.trim() : ''
  if (secret !== '') {
    // 只认调用方给的 timestamp。缺了就不签 —— 用 Date.now() 会让本函数不再是纯函数，
    // 而「签名时间戳差 1 毫秒」这类问题只能在测试里钉死才查得动。
    const stamp = target.timestamp === undefined || target.timestamp === null ? '' : String(target.timestamp).trim()
    if (stamp === '' || !/^\d+$/.test(stamp)) {
      return {
        ok: false,
        code: 'E_DINGTALK_NO_TIMESTAMP',
        message: '钉钉配了 secret 就必须带 timestamp（毫秒十进制）才能加签：本函数不读时钟，时间戳由调用方给',
      }
    }
    params.set('timestamp', stamp)
    params.set('sign', signDingTalk(secret, stamp))
  }

  // @ 人：群聊里要 @ 具体的人时给 atUserIds；@所有人只认显式的 atAll。
  // 入站侧 normalize.js 的 mentionsBot = isInAtList===true || atUsers.length>0，
  // 出站这里要能造出「atUsers 非空」的形状，两边才闭环。
  const atUserIds = Array.isArray(target.atUserIds)
    ? target.atUserIds.filter((item) => typeof item === 'string' && item !== '')
    : []

  return {
    ok: true,
    maxBytes: DINGTALK_MAX_BYTES,
    request: {
      // 钉钉自定义机器人的投递目标也是 token（进哪个群由机器人所在群决定），
      // body 里没有 to 这一栏。at 是「在同一条消息里点名谁」，不是「发给谁」。
      url: `https://${DINGTALK_HOST}${DINGTALK_PATH}?${params.toString()}`,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: {
        msgtype: 'text',
        text: { content },
        at: { atUserIds, isAtAll: target.atAll === true },
      },
    },
  }
}

/**
 * @param {{ status?: number, body?: unknown }} response
 * @returns {{ ok: true, code: '0', message: string, messageId: string } | { ok: false, code: string, message: string, retryable: boolean }}
 */
export function normalizeResult(response = {}) {
  const status = Number.isFinite(response.status) ? response.status : 0
  const body = response.body

  if (!body || typeof body !== 'object') {
    return {
      ok: false,
      code: 'E_DINGTALK_BAD_BODY',
      message: `钉钉回了非 JSON 响应（HTTP ${status}）：${String(body ?? '').slice(0, 160)}`,
      retryable: status === 0 || status === 429 || status >= 500,
    }
  }

  const errcode = body.errcode
  if (errcode === 0) {
    const messageId = typeof body.task_id === 'string' ? body.task_id : ''
    return { ok: true, code: '0', message: 'ok', messageId }
  }

  const retryable = RETRYABLE_ERRCODES.has(errcode) || status === 429 || status >= 500
  return {
    ok: false,
    code: errcode === undefined || errcode === null ? 'E_DINGTALK_NO_ERRCODE' : String(errcode),
    message: typeof body.errmsg === 'string' && body.errmsg !== ''
      ? body.errmsg
      : `钉钉返回 errcode=${String(errcode)}（HTTP ${status}）`,
    retryable,
  }
}
