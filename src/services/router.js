/**
 * 路由表 —— dev-hub 的唯一真源（docs/架构.md §6.3）。
 *
 * 铁律：整个插件只有这一处判定「用户说什么 → 走哪条链 → 加载哪个 skill」。
 * 命令文件、工具文件、README、帮助文本里的那张表都必须与本文件逐字一致。
 *
 * 本模块是纯函数（无状态、无 IO），所以不注册成 service，只导出函数；
 * 需要 dispose 的只有 commands / tools / effects 三处注册。
 */

import { CODES, fail } from '../lib/errors.js'

/** 六条链的 id，顺序即优先级。 */
export const CHAIN_IDS = Object.freeze([
  'checkup',
  'publish',
  'repo',
  'team',
  'constraint',
  'sourcing',
])

/**
 * @typedef {object} RouteEntry
 * @property {string} chain
 * @property {string[]} keywords  命中词（中文原话片段，不做正则、不做语义猜测）
 * @property {string} skill       要加载的 skill 名
 * @property {string[]} examples  人话示例触发语（用户真会说的句子，帮助文本直接渲染）
 * @property {string} produce     产出说明（给人看的一句话）
 * @property {'none'|'draft'|'irreversible'} sideEffect
 */

/**
 * 六条链。顺序即优先级：越靠前越具体，先匹配到就赢。
 *
 * @type {ReadonlyArray<RouteEntry>}
 */
export const ROUTES = Object.freeze([
  {
    chain: 'checkup',
    keywords: ['改乱了', '不敢动', '整理一下这个项目', '代码被改乱'],
    skill: 'vibe-check',
    examples: ['这个项目被 AI 改乱了，我不敢动', '帮我理一下这个仓库，从哪儿开始收'],
    produce: '项目整理方案（哪里乱、按什么顺序收）',
    sideEffect: 'draft',
  },
  {
    chain: 'publish',
    keywords: ['发到 npm', '发布到 npm', '发包', 'npm publish', '发 npm'],
    skill: 'npm-publish',
    examples: ['帮我把这个插件发到 npm 上', '发布前帮我体检一遍，别把密钥打进去'],
    produce: '发布前体检清单 → 当次确认 → 派活',
    sideEffect: 'irreversible',
  },
  {
    chain: 'repo',
    keywords: ['传到 github', '传到git', '建个仓库', '上传文件夹', '推上去', 'push 被拒'],
    skill: 'github-upload',
    examples: ['把这个文件夹传到 GitHub', '帮我建个仓库放这个插件'],
    produce: '上传方案草稿 → 当次确认 → 派活',
    sideEffect: 'irreversible',
  },
  {
    chain: 'team',
    keywords: ['建团队', '老流程', '分片写码', '四审', '团队开发', '按团队'],
    skill: 'dsh-plugin-team',
    examples: ['按老流程建个团队把这个插件写出来', '分片写码 + 四审，走一遍'],
    produce: '团队 DAG + 成员编制 → 派活（走 pluginTeam 服务）',
    sideEffect: 'draft',
  },
  {
    chain: 'constraint',
    keywords: ['cordis', '契约', '工具 dsl', '打包', 'profile', '服务注册', 'effect'],
    skill: 'dsh-plugin-guide',
    examples: ['cordis 里 effect 该怎么写', '插件的打包与 profile 有什么约束'],
    produce: '技术约束清单（ENTRY / FLOW / BOOST 三层）',
    sideEffect: 'none',
  },
  {
    chain: 'sourcing',
    keywords: ['想做', '值不值得', '划到哪', 'mvp', '什么产品', '立项'],
    skill: 'vibe-check',
    examples: ['我想做一个剪贴板历史搜索插件，值不值得做', '这个想法帮我划一下 MVP 边界'],
    produce: '立项卡（一句话价值 + MVP 边界 + 用户流程 + 上线前要定的事）',
    sideEffect: 'none',
  },
])

/**
 * 任务书 §十一「本版不做」的条目。命中即拒绝并给替代路径，
 * 不许模型自行发明第七条链。
 *
 * @type {ReadonlyArray<{ item: string, keywords: string[], alternative: string }>}
 */
export const OUT_OF_SCOPE = Object.freeze([
  { item: '多机部署', keywords: ['多机部署', '多台机器'], alternative: '本版只跑单机；需要时在同一台机器上多开 profile。' },
  { item: '连接器', keywords: ['连接器', 'connector'], alternative: '本版不接第三方系统；对外动作只出草稿。' },
  { item: 'Cloudflare 自托管', keywords: ['cloudflare', '自托管'], alternative: '本版不提供托管方案；本地插件装进 profile 即用。' },
  { item: '用户画像记忆', keywords: ['用户画像', '记住我的偏好'], alternative: '本版只存任务状态与 must_hold / not_doing 摘要，不记人。' },
  { item: '自动对外发言', keywords: ['自动回帖', '自动评论', '帮我发评论'], alternative: '只出草稿，由你自己点发（任务书 §二.4）。' },
  { item: '三档模型路由', keywords: ['三档', '模型路由', '自动选模型'], alternative: '本版只有 routing.provider / model 一处可配，默认继承运行时。' },
  { item: '主动心跳', keywords: ['心跳', '定时汇报', '主动汇报'], alternative: '进度靠你问「进展如何」时读状态回答（任务书 §三）。' },
  { item: 'md5 冻结与换人复评', keywords: ['md5 冻结', '换人复评'], alternative: '那是文学改稿的取证流程，单用户开发场景不需要。' },
])

/**
 * 判定一句请求走哪条链。
 *
 * @param {string} request 用户原话
 * @param {readonly string[]} [enabledChains] 配置里启用的链
 * @returns {{ ok: true, chain: string, skill: string, produce: string, sideEffect: string, alsoMatched: string[] }
 *          | { ok: false, code: string, message: string }}
 */
export function resolve(request, enabledChains = CHAIN_IDS) {
  const text = typeof request === 'string' ? request.trim() : ''
  if (text === '') {
    return fail(CODES.CHAIN_UNKNOWN, '没读到要做什么：把你要做的事用一句话说出来。', {
      supported: [...CHAIN_IDS],
    })
  }

  const haystack = text.toLowerCase()
  const enabled = new Set(enabledChains)

  for (const entry of OUT_OF_SCOPE) {
    const hit = entry.keywords.some((keyword) => haystack.includes(keyword.toLowerCase()))
    if (hit) {
      return fail(CODES.OUT_OF_SCOPE, `「${entry.item}」本版不做。`, {
        item: entry.item,
        alternative: entry.alternative,
      })
    }
  }

  const matched = ROUTES.filter((route) =>
    route.keywords.some((keyword) => haystack.includes(keyword.toLowerCase())),
  )
  const usable = matched.filter((route) => enabled.has(route.chain))

  if (usable.length === 0) {
    const disabledHits = matched.map((route) => route.chain)
    const message = disabledHits.length > 0
      ? `命中的链在配置里被关了：${disabledHits.join('、')}`
      : '没匹配到任何一条链。'
    return fail(CODES.CHAIN_UNKNOWN, message, {
      supported: CHAIN_IDS.filter((chain) => enabled.has(chain)),
      matchedButDisabled: disabledHits,
    })
  }

  const [first, ...rest] = usable
  return {
    ok: true,
    chain: first.chain,
    skill: first.skill,
    produce: first.produce,
    sideEffect: first.sideEffect,
    alsoMatched: rest.map((route) => route.chain),
  }
}

/**
 * 按 id 取一条链的元数据（用户显式指定 --chain 时用）。
 *
 * @param {string} chain
 * @returns {RouteEntry | undefined}
 */
export function routeOf(chain) {
  return ROUTES.find((route) => route.chain === chain)
}
