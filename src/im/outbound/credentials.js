/**
 * 出站凭据的来源：环境变量。
 *
 * ## 为什么是环境变量，不是配置键
 *
 * 三个选项都试过，只有这个成立：
 *
 * 1. **配置键**（`im.outbound.credentials.*`）—— 会撞本仓一条硬规矩。
 *    `src/org/model.js` 的 `CREDENTIAL_PATTERN = /token|secret|password|webhook|credential|apikey/i`
 *    命中即拒。而且配置会进 `cordis.patch.yml`、进日志、进配置备份 —— 凭据不该在那三个地方。
 *
 * 2. **读 `~/.dsh/dsh-im-connect/channels.json`** —— 实测那边**没有凭据**。
 *    那个文件的键是 `agentPreset / assistant / commandPermissions / config / cwd / enabled /
 *    id / name / nameOrdinal / permission / platform / privateAccess / receiveEnabled /
 *    segmentDelay* / segmentReply / sendMode / sessionIdleMinutes`，凭据类键一个都没有；
 *    `config` 段只有 `{bound, allowedUserId, baseUrl}`。它是**渠道行为配置**，不是凭据库。
 *    真实凭据只在 `accounts/<id>/wechat-state.json` 的 `contextTokens` 里，
 *    而那是微信个人号专有的会话态，其余四家没有对应物。
 *
 * 3. **环境变量** ← 选这个。
 *
 * ## 为什么「读不到就不出现在结果里」，而不是给空串
 *
 * 空串会一路走到 adapter，最后报 `E_WECOM_BAD_WEBHOOK`（因为 `key === ''` 也满足
 * 「缺 key」那个分支）—— 但那个码讲的是「webhook 格式不对」，而真相是「压根没配」。
 * 两种故障给同一个码，运维会去查格式。
 *
 * 所以：**没配的平台不出现在返回值里**。adapter 拿不到 credential 就走它自己的
 * `E_*_NO_TOKEN` 分支，那个码说的是「没配凭据」，是对的。
 *
 * ## 一条边界：微信个人号不走这里
 *
 * `weixin` 需要的是会话态（`endpoint` + `token`，会过期），不是一枚静态密钥。
 * 它的两个变量照读，但**能不能用取决于会话态是否还活着**，本模块不代为管理。
 * 读不到就是读不到，不做任何「尝试续期」的动作 —— 那需要微信协议，不在这里。
 *
 * @module im/outbound/credentials
 */

/** 平台 → 环境变量名。变量名是公开契约（写进 docs），改它等于改部署方式。 */
export const CREDENTIAL_ENV = Object.freeze({
  wecom: Object.freeze({ key: 'DSH_IM_WECOM_KEY', webhook: 'DSH_IM_WECOM_WEBHOOK' }),
  feishu: Object.freeze({ tenantAccessToken: 'DSH_IM_FEISHU_TOKEN' }),
  lark: Object.freeze({ tenantAccessToken: 'DSH_IM_LARK_TOKEN' }),
  dingtalk: Object.freeze({ accessToken: 'DSH_IM_DINGTALK_TOKEN', secret: 'DSH_IM_DINGTALK_SECRET' }),
  qq: Object.freeze({ accessToken: 'DSH_IM_QQ_TOKEN' }),
  weixin: Object.freeze({ endpoint: 'DSH_IM_WEIXIN_ENDPOINT', token: 'DSH_IM_WEIXIN_TOKEN' }),
})

/**
 * 从环境变量取凭据。**只返回读完非空的平台**。
 *
 * @param {Record<string, string | undefined>} [env] 默认 `process.env`
 * @returns {Record<string, Record<string, string>>} 形如 `{ wecom: { key: '...' } }`
 */
export function credentialsFromEnv(env = {}) {
  const box = env && typeof env === 'object' ? env : {}
  const out = {}

  for (const [platform, fields] of Object.entries(CREDENTIAL_ENV)) {
    const credential = {}
    for (const [field, variable] of Object.entries(fields)) {
      const raw = box[variable]
      // 只认非空字符串。`0` / `false` 这类值当成没配 —— 凭据不会长成那样。
      if (typeof raw === 'string' && raw.trim() !== '') credential[field] = raw.trim()
    }
    if (Object.keys(credential).length > 0) out[platform] = credential
  }

  return out
}

/**
 * 人话报告：哪些平台有凭据、哪些没有。给启动日志与 `/gate/rules` 之外的诊断口用。
 *
 * 只报**平台名与有无**，绝不回显凭据值 —— 这个函数的返回值会进日志。
 *
 * @param {Record<string, Record<string, string>>} credentials `credentialsFromEnv()` 的产物
 * @returns {{ configured: string[], missing: string[] }}
 */
export function describeCredentials(credentials = {}) {
  const have = Object.keys(CREDENTIAL_ENV)
  const configured = have.filter((platform) => {
    const credential = credentials && credentials[platform]
    return credential && typeof credential === 'object' && Object.keys(credential).length > 0
  })
  return {
    configured,
    missing: have.filter((platform) => !configured.includes(platform)),
  }
}
