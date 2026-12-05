/**
 * 裁决 → HTTP 响应。
 *
 * 为什么单独一个文件、而不塞回 `middleware.js`：判定与写响应是两件事。
 * 判定必须是纯函数（只吃配置与请求，不碰 res），这样它才能被单测穷举；
 * 而写响应要碰 res。混在一起之后，测试为了验一句 `verdict` 就得造一个假 res ——
 * 那种测试最后都退化成「断言自己造的假对象」，等于没测。
 *
 * 为什么不用 `src/web/http.js` 的 `writeJson`：它只收 status + body，写不出
 * `Retry-After` 这类**响应头**。而验收明确要求 429 带 Retry-After ——
 * 「不说要等多久，客户端只能盲重试；盲重试正好把『已经被锁』变成『持续敲打』」。
 * 也不去改 writeJson：它上面挂着所有既有端点，为了加一个 header 改它等于改全部。
 *
 * 401 与 429 的响应体形状**刻意不同**：
 *   - 401 给 `remainingAttempts`（还剩几次机会，用户可以再试）
 *   - 429 给 `retryAfterSec`（现在试也没用，只能等）
 * 合成一个形状，"还能再试" 与 "试了也没用" 就同形了。
 */

/**
 * 写一个裁决响应。
 *
 * `disabled` / `exempt` / `allow` 一律不写 —— 返回 false，由调用方继续走下一层。
 * **`disabled` 绝不返回 401**：客户端会弹一个要「根本不存在的密码」的框，
 * 用户永远填不对，而那看起来像 bug 而不是「没开」。
 *
 * @param {object} res node:http ServerResponse
 * @param {object} decision 四态裁决之一
 * @param {{ extraHeaders?: Record<string, string> }} [options]
 * @returns {boolean} true = 已写响应（调用方必须停）；false = 放行到下一层
 */
export function writeDecision(res, decision, options = {}) {
  const verdict = decision?.verdict

  if (verdict === 'allow' || verdict === 'exempt' || verdict === 'disabled') return false

  if (verdict !== 'deny') {
    // 未知裁决：fail-closed。新增 verdict 时忘了更新这里，表现是「被拒」而不是「被放行」。
    writeJson(res, 500, {
      ok: false,
      code: 'bad-config',
      message: `认证层收到未知裁决：${String(verdict)}`,
    })
    return true
  }

  const code = decision.code
  if (code === 'locked') {
    const retryAfter = Math.max(1, Math.ceil(Number(decision.retryAfterSec) || 1))
    writeJson(res, 429, {
      ok: false,
      code: 'locked',
      message: '失败次数超限，暂时锁定。到时间后自动解除，不需要人工干预。',
      retryAfterSec: retryAfter,
    }, { 'retry-after': String(retryAfter), ...options.extraHeaders })
    return true
  }

  if (code === 'bad-config') {
    // 500 而不是 401：配置坏了不是「你凭据不对」，把人挡在门外只会让运维去查口令。
    writeJson(res, 500, {
      ok: false,
      code: 'bad-config',
      message: decision.reason ?? '认证配置不可用。',
    }, options.extraHeaders)
    return true
  }

  // no-credential / bad-credential → 401
  writeJson(res, 401, {
    ok: false,
    code: code ?? 'bad-credential',
    message: decision.reason ?? '未通过认证。',
    ...(typeof decision.remainingAttempts === 'number'
      ? { remainingAttempts: decision.remainingAttempts }
      : {}),
  }, {
    // 告诉客户端「用哪套凭据」比让它猜要好。这条 header 不泄漏任何秘密。
    'www-authenticate': 'Butler realm="dsh-butler"',
    ...options.extraHeaders,
  })
  return true
}

/**
 * @param {object} res
 * @param {number} status
 * @param {object} body
 * @param {Record<string, string>} [headers]
 */
function writeJson(res, status, body, headers = {}) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    ...headers,
  })
  res.end(payload)
}
