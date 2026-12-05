/**
 * 健康检查端点 —— 给 systemd / Caddy / 容器探针用的那一条。
 *
 * 三条刻意的决定：
 *
 *   1. **不读 package.json，版本由调用方注入。**
 *      从盘上读 `../package.json` 在两种部署形态下会失败：asar 打包（不是真实文件系统）、
 *      以及插件被放进 node_modules 后相对路径变化。版本号是装配期就知道的事实，
 *      花一次 I/O 去猜它、猜不到还要 catch，是自找的不确定性。
 *
 *   2. **必须报出「锁有没有上」。** 这正是「认证」与「健康检查」被放进同一个任务的原因：
 *      运维看 `auth: disabled` 和 `auth: enabled(password)` 是两个完全不同的结论。
 *      只回 `ok: true` 的话，机器上没上锁这件事在运维面上是隐形的。
 *
 *   3. **不泄漏任何凭据。** 只出 `enabled` 与 `mode` 两个字段。hash、secret、token
 *      一个字节都不出现在响应里 —— 探针往往走的是最宽松的网络路径。
 *
 * 为什么要单独成一个模块而不是写在 routes.js 里：routes.js 不在本任务写面内
 * （那四个 web 文件属别的工作格），而健康检查要能被独立测试。所以这里出
 * 「算响应体的纯函数 + 一个可直接挂到 webServer.register 的 handler」，
 * 由装配方决定挂哪里。
 */

/** 健康检查的稳定响应形状版本。加字段不改它，改语义才改它。 */
export const HEALTH_SCHEMA = 1

/**
 * 组装健康检查响应体。
 *
 * @param {object} [input]
 * @param {number} [input.startedAt] 进程/装配启动时刻（毫秒）。缺省则 uptime 为 0。
 * @param {number} [input.now] 当前时刻（毫秒）。缺省读 `Date.now()`。
 * @param {string} [input.version] 插件版本。缺省为 `'unknown'` —— 宁可说不知道，也不编一个。
 * @param {object} [input.auth] 归一化后的 `config.auth`
 * @param {object} [input.runtime] 运行态附加信息（会话数等）
 * @returns {object}
 */
export function buildHealth(input = {}) {
  const now = typeof input.now === 'number' ? input.now : Date.now()
  const startedAt = typeof input.startedAt === 'number' ? input.startedAt : now
  // uptime 不许为负（时钟回拨、或 startedAt 是未来值）。负的 uptime 会让监控告警
  // 判成「数据异常」而不是「机器异常」，把真问题藏起来。
  const uptimeMs = Math.max(0, now - startedAt)

  const auth = input.auth ?? { enabled: false, mode: 'none' }
  const enabled = auth.enabled === true
  const mode = typeof auth.mode === 'string' && auth.mode !== '' ? auth.mode : 'none'

  // `ok` 的含义要写死：**进程活着且配置自洽**，不是「所有下游都健康」。
  // 把后者塞进来，会让探针在依赖抖动时把容器重启掉 —— 那是放大器，不是探针。
  const configProblem = enabled && mode === 'none'

  return {
    ok: !configProblem,
    schema: HEALTH_SCHEMA,
    uptime: Math.floor(uptimeMs / 1000),
    uptimeMs,
    version: typeof input.version === 'string' && input.version !== '' ? input.version : 'unknown',
    // 这两个字段是「锁有没有上」在运维面上的唯一投影。
    auth: {
      enabled,
      mode,
      // 开了认证但模式是 none：等于开着门却不上锁。这不是非法配置（config 层已判错，
      // 但配置可能被别处注入绕过校验），所以在健康面上也要显式暴露。
      misconfigured: configProblem,
    },
    ...(input.runtime && typeof input.runtime === 'object' ? { runtime: input.runtime } : {}),
  }
}

/**
 * 健康检查 handler。
 *
 * 只认 GET / HEAD：探针发 HEAD 的不少（省流量），而 405 会让它对一台健康的机器报警。
 *
 * **不做来源围栏**：这一层是给探针用的，而探针可能来自容器网络。
 * 它返回的信息只有「活着 / 版本 / 锁开没开」，不含任何业务数据或凭据 ——
 * 泄漏面为零。真正的数据端点仍然走 `isBridgeRequestAllowed` + 认证层，
 * 这条端点不构成对它们的放松。
 *
 * @param {object} [options]
 * @param {() => object} [options.payload] 每次请求重新算响应体（uptime 要动）
 * @param {(req: object, res: object, status: number, body: object) => void} [options.write]
 * @returns {(req: object, res: object) => void}
 */
export function healthRoute(options = {}) {
  const payload = typeof options.payload === 'function' ? options.payload : () => buildHealth()
  const write = typeof options.write === 'function' ? options.write : defaultWrite

  return (req, res) => {
    const method = req?.method
    if (method !== 'GET' && method !== 'HEAD') {
      // 405 必须带 Allow —— 缺了它，客户端只能猜。
      write(req, res, 405, { ok: false, error: 'method not allowed: ' + String(method ?? '') }, { allow: 'GET, HEAD' })
      return
    }
    const body = payload()
    write(req, res, body.ok === true ? 200 : 503, body)
  }
}

/**
 * 默认写出：JSON。`HEAD` 不带 body（HTTP 语义），但仍要给 content-length，
 * 否则某些探针会把「没有 length」判成连接异常。
 * @param {object} req
 * @param {object} res
 * @param {number} status
 * @param {object} body
 * @param {{ allow?: string }} [extra]
 */
function defaultWrite(req, res, status, body, extra = {}) {
  const payload = JSON.stringify(body)
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'content-length': String(Buffer.byteLength(payload)),
  }
  if (extra.allow !== undefined) headers.allow = extra.allow
  res.writeHead(status, headers)
  if (req?.method === 'HEAD') {
    res.end()
    return
  }
  res.end(payload)
}
