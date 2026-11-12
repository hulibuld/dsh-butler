/**
 * 跨渠道模型枚举 —— Butler 选模型 / 调思考档位的**真值来源**。
 *
 * 为什么要有这个文件：`model/policy.js` 的 `chooseModel()` 里 `preset` / `provider` /
 * `model` 恒为字符串 `'inherited'`，因为全 `src/` 没有任何一处调过宿主的 `llm.*`。
 * 策略表给出「该用多强的模型」，「哪几家渠道、各有哪些模型、各自有哪些思考档位」
 * 只能问宿主。这里就是那一次问话，结果通过 `/policy` 的 `available` 出口出去，
 * `decision` 的既有语义一个字不动。
 *
 * 三条取证结论写死在实现里：
 *   1. **取服务必须走 `resolveService`**。真 cordis Context 是 Proxy，裸读未在 `inject`
 *      里声明的服务会抛 `cannot get property "llm" without inject`。
 *   2. **档位名不许编**。`reasoning.efforts` 为空就返回 `efforts: []` +
 *      `defaultEffort: undefined`。`light` / `balanced` / `deep` 只是某一条 lane 自己的
 *      三档，别的渠道是 `on` / `off`，还有的干脆没有。
 *   3. **不读面板过滤层**。`~/.dsh/channel-pack/state.json` 的 `disabledModels` 是面板
 *      的显示过滤：模型在面板里关掉了，adapter 仍全挂着，读了会得出「这些渠道没有这个
 *      模型」的错误结论。
 *
 * 不做定时轮询：枚举结果进一个模块级缓存，60 秒 TTL，过期后由下一次调用重新枚举。
 */

import { CODES } from '../lib/errors.js'
import { resolveService } from '../lib/host-api.js'

/** 枚举缓存的存活时间：60 秒。过期后下一次调用才重扫，不起定时器。 */
export const CHANNEL_CACHE_TTL_MS = 60 * 1000

/** `/policy` 的 `available` 里每个 provider 最多带几个模型（列表可能上百，面板要的是能选的几个）。 */
export const CHANNEL_MODEL_LIMIT = 12

/** `{ at, providers, warnings }`；`at` 是枚举完成的时刻。 */
let cache = null

/** 清掉缓存（测试用：同一进程里要看到「重新枚举」的真实行为）。 */
export function resetChannelCache() {
  cache = null
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 把宿主 `reasoning.efforts` 归一成 `{ id, name }[]`。
 *
 * 空数组原样返回空数组 —— 这里的职责是转述，不是补齐。
 *
 * @param {unknown} reasoning
 * @returns {Array<{ id: string, name: string }>}
 */
function normalizeEfforts(reasoning) {
  const efforts = reasoning && Array.isArray(reasoning.efforts) ? reasoning.efforts : []
  const normalized = []
  for (const effort of efforts) {
    if (!effort || typeof effort !== 'object') continue
    const id = textOf(effort.id)
    if (id === '') continue
    normalized.push({ id, name: textOf(effort.name) || id })
  }
  return normalized
}

/**
 * 枚举宿主当前挂着的渠道与模型。
 *
 * @param {object} host 宿主 Context（真 cordis Context 或测试夹具）
 * @returns {Promise<{ ok: true, providers: object[], warnings: string[], cached: boolean }
 *   | { ok: false, code: string, message: string, missing?: string[] }>}
 */
export async function listChannels(host) {
  const llm = resolveService(host, 'llm')
  if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
    return {
      ok: false,
      code: CODES.HOST_API_MISSING,
      message: '宿主没提供 llm 服务（listProviders / listModels），跨渠道模型枚举读不到。',
      missing: ['llm'],
    }
  }

  const at = Date.now()
  if (cache !== null && at >= cache.at && at - cache.at < CHANNEL_CACHE_TTL_MS) {
    return { ok: true, providers: cache.providers, warnings: cache.warnings, cached: true }
  }

  let listed
  try {
    listed = llm.listProviders()
  } catch (error) {
    return {
      ok: false,
      code: CODES.HOST_API_MISSING,
      message: `宿主 llm.listProviders 抛错：${messageOf(error)}`,
      missing: ['llm.listProviders'],
    }
  }

  const warnings = []
  const providers = []
  for (const raw of Array.isArray(listed) ? listed : []) {
    if (!raw || typeof raw !== 'object') continue
    const id = textOf(raw.id)
    if (id === '') continue
    const name = textOf(raw.name) || id

    let models
    try {
      models = await llm.listModels(id)
    } catch (error) {
      // 单个渠道挂掉不整批失败：记一笔，继续问下一家。
      warnings.push(`${id}：listModels 失败（${messageOf(error)}）`)
      providers.push({ id, name, models: [], truncated: false })
      continue
    }

    const all = Array.isArray(models) ? models : []
    const picked = all.slice(0, CHANNEL_MODEL_LIMIT)
    const described = []
    for (const model of picked) {
      if (!model || typeof model !== 'object') continue
      const modelId = textOf(model.id)
      if (modelId === '') continue

      let resolved
      if (typeof llm.resolveModel === 'function') {
        try {
          resolved = await llm.resolveModel(id, modelId)
        } catch (error) {
          // 同上：一个模型解不开，跳过它，别把整家渠道判死。
          warnings.push(`${id}/${modelId}：resolveModel 失败（${messageOf(error)}）`)
          continue
        }
      }

      const reasoning = resolved && typeof resolved === 'object' ? resolved.reasoning : undefined
      const effortDefault = reasoning ? textOf(reasoning.defaultEffort) : ''
      described.push({
        id: modelId,
        name: textOf(resolved && resolved.name) || textOf(model.name) || modelId,
        efforts: normalizeEfforts(reasoning),
        // 宿主没给默认档就留 undefined —— 不拿第一个档位冒充默认。
        defaultEffort: effortDefault === '' ? undefined : effortDefault,
      })
    }

    providers.push({ id, name, models: described, truncated: all.length > CHANNEL_MODEL_LIMIT })
  }

  cache = { at, providers, warnings }
  return { ok: true, providers, warnings, cached: false }
}
