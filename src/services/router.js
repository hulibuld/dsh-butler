/**
 * 路由表 —— dev-hub 的唯一真源（docs/交接.md §11）。
 * 铁律：整个插件只有这一处判定「用户说什么 → 走哪条链 → 加载哪个 skill」。
 * 命令文件、工具文件、README、帮助文本里的那张表都必须与本文件逐字一致。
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
 * 办公场景四条链 —— 与上面六条开发链**同一个条目形状**，但单列一张表。
 * 为什么不直接往 ROUTES 里追加，三条理由：
 *   1. `CHAIN_IDS` 是 `chainsEnabled` 配置项的取值域（src/config.js 的 `of: CHAIN_IDS`）。
 *      把它扩成十条，等于给办公链也开一个「可以关掉」的开关 —— 而本版没有
 *      「关掉会议纪要」这个需求。更要紧的是：配置里少写一项就会被当成非法值拒掉，
 *      所有老配置一律变红。
 *   2. 两组的**判定语义不一样**。开发链问「这件事该走哪条开发流程」；
 *      办公链问「这件事该由管家替谁办」。混在一张表里，优先级只能靠数组顺序表达，
 *      两边抢词时没人说得清为什么是这条赢。
 *   3. 但它们必须是**同一个真源**：所以判定函数、帮助文本、README 都从这张表取，
 *      不另抄一份清单。
 * 判定顺序：开发链先、办公链后。理由是开发词更专（npm / cordis / 建团队），
 * 办公词更泛（周报 / 纪要）。反过来之后，「把这个插件发到 npm 上，顺便写个周报」
 * 会被判成办公链。宁可让泛词落空，也不要让专词被抢。
 * `skill` 是空串的只有 approval 一条：那件事不需要加载 skill，
 * 它要的是**当场判一次写入口**（走 src/core/permission.js 的 gateFor）。
 * 给一个 skill 名会让它看起来像"还要读一份说明书"，而实际它只回三个字。
 * @type {ReadonlyArray<RouteEntry>}
 */
export const OFFICE_ROUTES = Object.freeze([
  {
    chain: 'minutes',
    keywords: ['会议纪要', '会议记录', '会议总结', '整理成纪要', '议题结论待办'],
    skill: 'office-docx',
    examples: ['把昨天那场会的记录整理成会议纪要', '这段讨论帮我写成纪要，议题 / 结论 / 待办三栏'],
    produce: '会议纪要草稿（议题 / 结论 / 待办三栏，每条待办带负责人与期限占位）',
    sideEffect: 'draft',
  },
  {
    chain: 'report',
    keywords: ['周报', '日报', '月报', '工作汇报', '本周做了什么'],
    skill: 'office-hub',
    examples: ['把这周的工单整理成周报', '写个日报，说明今天做了什么、卡在哪'],
    produce: '周期汇报草稿（做了什么 / 卡在哪 / 下一步），数字只取工单与审计里的实数',
    sideEffect: 'draft',
  },
  {
    chain: 'kbsearch',
    keywords: ['查资料', '知识库', '资料检索', '找一下文档', '公司文档在哪'],
    skill: 'kb-retriever',
    examples: ['查一下公司知识库里关于报销的规定', '资料检索：上季度的成本口径是怎么定的'],
    produce: '按岗位知识域检索后的引用清单（只查本岗位可见的域；未接入就说未接入，不拿空结果冒充"没命中"）',
    sideEffect: 'none',
  },
  {
    chain: 'approval',
    keywords: ['审批', '批一下', '给不给过', '报销单', '走个流程'],
    skill: '',
    examples: ['这张报销单给不给过', '把这个单子批了'],
    produce: '按岗位权限矩阵判一次：放行 / 要你确认一次 / 这个岗位不许（三条互斥，只给结论不给建议）',
    sideEffect: 'draft',
  },
])

/** 办公链的 id，顺序即优先级。 */
export const OFFICE_CHAIN_IDS = Object.freeze(OFFICE_ROUTES.map((route) => route.chain))

/**
 * 判定函数认得的全部链：开发六条 + 办公四条，顺序即优先级。
 * **不要拿它替换 `CHAIN_IDS`**：那个是配置取值域（见 OFFICE_ROUTES 注释），
 * 这个是「判定时按什么顺序看表」。
 */
export const ALL_CHAIN_IDS = Object.freeze([...CHAIN_IDS, ...OFFICE_CHAIN_IDS])

/** 全部链条目（开发在前、办公在后）。判定与三处文案的唯一来源。 */
export const ALL_ROUTES = Object.freeze([...ROUTES, ...OFFICE_ROUTES])


/**
 * 任务书 §十一「本版不做」的条目。命中即拒绝并给替代路径，
 * 不许模型自行发明第七条链。
 * 注意「第七条」这句话保留原样：它说的是**开发链**那张表不许被随手加一条。
 * 办公场景不往 ROUTES 里加，而是单列 OFFICE_ROUTES 一张（理由见那张表的注释）。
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
 * @param {string} request 用户原话
 * @param {readonly string[]} [enabledChains] 配置里启用的链
 * @returns {{ ok: true, chain: string, skill: string, produce: string, sideEffect: string, alsoMatched: string[] }
 *          | { ok: false, code: string, message: string }}
 */
export function resolve(request, enabledChains = CHAIN_IDS) {
  const text = typeof request === 'string' ? request.trim() : ''
  if (text === '') {
    return fail(CODES.CHAIN_UNKNOWN, '没读到要做什么：把你要做的事用一句话说出来。', {
      supported: [...ALL_CHAIN_IDS],
    })
  }

  const haystack = text.toLowerCase()
  // 办公链不参与 `chainsEnabled` 这个开关：配置项的取值域仍是开发六条
// （细节见 docs/决定/）
  // 关掉它并不比关掉一个按钮更安全，只会让人以为"批单不用管权限"。
  const enabled = new Set([...(Array.isArray(enabledChains) ? enabledChains : CHAIN_IDS), ...OFFICE_CHAIN_IDS])

  for (const entry of OUT_OF_SCOPE) {
    const hit = entry.keywords.some((keyword) => haystack.includes(keyword.toLowerCase()))
    if (hit) {
      return fail(CODES.OUT_OF_SCOPE, `「${entry.item}」本版不做。`, {
        item: entry.item,
        alternative: entry.alternative,
      })
    }
  }

  const matched = ALL_ROUTES.filter((route) =>
    route.keywords.some((keyword) => haystack.includes(keyword.toLowerCase())),
  )
  const usable = matched.filter((route) => enabled.has(route.chain))

  if (usable.length === 0) {
    const disabledHits = matched.map((route) => route.chain)
    const message = disabledHits.length > 0
      ? `命中的链在配置里被关了：${disabledHits.join('、')}`
      : '没匹配到任何一条链。'
    return fail(CODES.CHAIN_UNKNOWN, message, {
      supported: ALL_CHAIN_IDS.filter((chain) => enabled.has(chain)),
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
 * @param {string} chain
 * @returns {RouteEntry | undefined}
 */
export function routeOf(chain) {
  return ALL_ROUTES.find((route) => route.chain === chain)
}


/** 两个领域 id。目录名就是 id，不另起别名。 */
export const DOMAIN_IDS = Object.freeze(['A-文学', 'B-非文学'])

/** 选路分层的 id，供工具层与测试共用。 */
export const ROUTE_LEVELS = Object.freeze(['catalog', 'domain', 'branch', 'leaf', 'taskState', 'teamPlan'])

/**
 * 每个 skill 的副作用档位。默认 none；只写需要人确认的那几个，
 * 其余一律 none——没有证据就不许把一件事说成不可逆。
 * @type {Readonly<Record<string, 'none'|'draft'|'irreversible'>>}
 */
/** 副作用档位的高低：同一个 skill 有多处声明时取最高的那档。 */
const SEVERITY = Object.freeze({ none: 0, draft: 1, irreversible: 2 })

export const SKILL_SIDE_EFFECTS = Object.freeze({
  'dev-hub': 'draft',
  'dsh-plugin-patch-guard': 'draft',
  'dsh-plugin-update': 'draft',
})

/**
 * @param {string} name
 * @returns {'none'|'draft'|'irreversible'}
 */
export function sideEffectOf(name) {
  const key = String(name ?? '')
  const declared = ALL_ROUTES.filter((entry) => entry.skill === key && entry.skill !== '').map((entry) => entry.sideEffect)
  if (declared.length > 0) return declared.reduce((left, right) => (SEVERITY[left] >= SEVERITY[right] ? left : right))
  return SKILL_SIDE_EFFECTS[key] ?? 'none'
}

/**
 * 这个 skill 本来属于六条链里的哪一条（没有就返回空串）。
 * @param {string} name
 * @returns {string}
 */
export function chainHintOf(name) {
  const key = String(name ?? '')
  if (key === '') return ''
  const hit = ALL_ROUTES.find((route) => route.skill === key)
  return hit ? hit.chain : ''
}

const CJK_RUN = /[\u3400-\u9fff]+/g

/**
 * 把一句话切成能互相比较的小块：拉丁词 + 中文二元组。
 * 中文不做分词器，二元组足够稳，也不会因为一个虚词全错。
 * @param {string} text
 * @returns {string[]}
 */
function tokensOf(text) {
  const src = String(text ?? '').toLowerCase().replace(/[\s\u3000]+/g, ' ')

  /** @type {Set<string>} */
  const out = new Set()

  for (const word of src.match(/[a-z0-9][a-z0-9+#._-]*/g) ?? []) {
    if (word.length >= 2) out.add(word)
  }
  for (const run of src.match(CJK_RUN) ?? []) {
    if (run.length === 1) {
      out.add(run)
      continue
    }
    for (let i = 0; i + 1 < run.length; i += 1) out.add(run.slice(i, i + 2))
  }

  return [...out]
}

/**
 * 请求的小块有多少落在这段文字里。
 * @param {string[]} tokens
 * @param {string} haystack
 * @returns {number}
 */
function overlapScore(tokens, haystack) {
  const hay = String(haystack ?? '').toLowerCase()
  if (hay === '') return 0
  let score = 0
  for (const token of tokens) {
    if (hay.includes(token)) score += 1
  }
  return score
}

/**
 * 单个 skill 对这次请求的匹配分。用 skill 自己写下的 when / description 当语料，
 * 于是新增 skill 不需要回来改这张表——这是「按需加载」能长期活着的前提。
 * @param {string[]} tokens
 * @param {{ name?: string, title?: string, when?: string, description?: string }} leaf
 * @returns {number}
 */
function leafScore(tokens, leaf) {
  const hay = [leaf?.name, leaf?.title, leaf?.when, leaf?.description]
    .filter((part) => typeof part === 'string' && part !== '')
    .join(' ')
  return overlapScore(tokens, hay)
}

/**
 * OUT_OF_SCOPE 命中检查。resolve() 与 classifyDomain() 共用同一份八条。
 * @param {string} request
 * @returns {{ item: string, alternative: string } | null}
 */
export function outOfScopeHit(request) {
  const haystack = String(request ?? '').toLowerCase()
  for (const entry of OUT_OF_SCOPE) {
    if (entry.keywords.some((keyword) => haystack.includes(keyword.toLowerCase()))) {
      return { item: entry.item, alternative: entry.alternative }
    }
  }
  return null
}

/**
 * @param {readonly string[]} list
 * @param {string} text
 * @returns {string[]}
 */
function hitsIn(list, text) {
  const hay = String(text ?? '').toLowerCase()
  return list.filter((keyword) => hay.includes(keyword.toLowerCase()))
}

// ── L0 目录清单 ──────────────────────────────────────────────────────────────

/**
 * 把 skillsIndex 压成「Butler 第一句给用户看」的目录清单。
 * @param {{ roots?: object[], version?: number, message?: string }} skillsIndex
 * @returns {{ ok: true, level: 'catalog', version: number, roots: object[], total: number, message: string }}
 */
export function buildCatalog(skillsIndex) {
  const index = skillsIndex && typeof skillsIndex === 'object' ? skillsIndex : {}
  const rawRoots = Array.isArray(index.roots) ? index.roots : []

  /** @type {object[]} */
  const roots = []
  let total = 0

  for (const root of rawRoots) {
    if (!root || typeof root.id !== 'string') continue
    /** @type {object[]} */
    const children = []

    for (const branch of Array.isArray(root.children) ? root.children : []) {
      if (!branch || typeof branch.id !== 'string') continue
      /** @type {object[]} */
      const skills = []

      for (const skill of Array.isArray(branch.skills) ? branch.skills : []) {
        if (!skill || typeof skill.name !== 'string' || skill.name === '') continue
        skills.push({
          name: skill.name,
          title: typeof skill.title === 'string' && skill.title !== '' ? skill.title : skill.name,
          when: typeof skill.when === 'string' ? skill.when : '',
          sideEffect: sideEffectOf(skill.name),
        })
      }

      if (skills.length === 0) continue
      children.push({
        id: branch.id,
        label: typeof branch.label === 'string' && branch.label !== '' ? branch.label : branch.id,
        count: skills.length,
        skills,
      })
      total += skills.length
    }

    if (children.length === 0) continue
    roots.push({
      id: root.id,
      label: typeof root.label === 'string' && root.label !== '' ? root.label : root.id,
      count: children.reduce((sum, branch) => sum + branch.count, 0),
      children,
    })
  }

  let message = '目录有 ' + roots.length + ' 棵树、' + total + ' 个 skill：先说这件事属于哪一类，再往里走。'
  if (total === 0) {
    message = typeof index.message === 'string' && index.message !== ''
      ? index.message
      : '目录还是空的：把 skill 装进 skills/<A|B>/<类别>/<skill>/SKILL.md 之后再看。'
  }

  return {
    ok: true,
    level: 'catalog',
    version: Number.isInteger(index.version) ? index.version : 0,
    roots,
    total,
    message,
  }
}

// ── L1 领域判定 ──────────────────────────────────────────────────────────────

/** 文学/创作一侧的强信号词。命中一个算 2 分。 */
const DOMAIN_A_STRONG = Object.freeze([
  '小说', '散文', '随笔', '诗歌', '文章', '文案', '稿子', '改稿', '润色',
  '口播', '公众号', '剧本', '对白', '人物', '选题', '文风', '语感', '文学',
  '书评', '影评', '知乎回答', '长文', '短篇', '章节', '旁白', '演讲稿',
  '故事', '叙事', '虚构', '二次创作', '去ai味',
])

/** 非文学一侧的强信号词。命中一个算 2 分。 */
const DOMAIN_B_STRONG = Object.freeze([
  '插件', '代码', '仓库', '部署', '报错', '脚本', '接口', '函数', '编译', '打包',
  'github', 'git', 'npm', 'cordis', 'dsh', 'excel', 'word', 'ppt', 'xlsx',
  'docx', 'pptx', '表格', '公式', '文档排版', '单词', '语法', '雅思', '四六级',
  '考研英语', '英语', '翻译', 'seo', '营销', '推广', '网站', '浏览器', '自动化',
  '工作流', '工具链', '重构', '测试', '单元测试',
])

/** 弱信号（各 1 分）：出现只说明「可能」，不单独定案。 */
const DOMAIN_A_WEAK = Object.freeze(['写', '改', '读', '看', '读者', '句', '段'])
const DOMAIN_B_WEAK = Object.freeze(['做', '建', '发', '跑', '装', '配置', '项目', '文件', '格式'])

const CLARIFY_DOMAIN_QUESTION = '这句我判不准是文学创作还是非文学：是「写作 / 改稿 / 口播」那一类，还是「技术 / 办公 / 英语 / 营销」那一类？'

/**
 * L1：这句请求属于哪棵树。
 * 低置信（两侧平局，或一个信号都没有）必须返回 needsClarify:true 和一句人话反问——
 * 不许瞎猜，猜错了后面整条链都白跑。
 * @param {string} request
 * @returns {{ ok: true, level: 'domain', domain: string | null,
 *          | { ok: false, code: string, message: string, item?: string, alternative?: string }
 */
export function classifyDomain(request) {
  const text = typeof request === 'string' ? request.trim() : ''

  const rejected = outOfScopeHit(text)
  if (rejected) {
    return fail(CODES.OUT_OF_SCOPE, '「' + rejected.item + '」本版不做。', {
      item: rejected.item,
      alternative: rejected.alternative,
      level: 'domain',
    })
  }

  if (text === '') {
    return fail(CODES.CHAIN_UNKNOWN, '没读到要做什么：把你要做的事用一句话说出来。', {
      level: 'domain',
      supported: [...DOMAIN_IDS],
    })
  }

  const strongA = hitsIn(DOMAIN_A_STRONG, text)
  const strongB = hitsIn(DOMAIN_B_STRONG, text)
  const weakA = hitsIn(DOMAIN_A_WEAK, text)
  const weakB = hitsIn(DOMAIN_B_WEAK, text)

  const a = strongA.length * 2 + weakA.length
  const b = strongB.length * 2 + weakB.length
  const evidence = (strong, weak) => [...strong, ...weak].slice(0, 4).join('、')

  if (a === 0 && b === 0) {
    return {
      ok: true,
      level: 'domain',
      domain: null,
      confidence: 'low',
      reason: '两边都没听到能定案的词（既没有写作类的，也没有技术/办公类的）。',
      needsClarify: true,
      question: CLARIFY_DOMAIN_QUESTION,
      scores: { a, b },
    }
  }

  const domain = a >= b ? 'A-文学' : 'B-非文学'
  const top = Math.max(a, b)
  const other = Math.min(a, b)

  /** @type {'high'|'medium'|'low'} */
  let confidence
  if (other === 0) confidence = top >= 2 ? 'high' : 'medium'
  else if (top >= other * 2 && top >= 2) confidence = 'medium'
  else confidence = 'low'

  const winner = domain === 'A-文学' ? evidence(strongA, weakA) : evidence(strongB, weakB)
  const loser = domain === 'A-文学' ? evidence(strongB, weakB) : evidence(strongA, weakA)

  let reason
  if (confidence === 'high') reason = '听到 ' + winner + '，全落在「' + domain + '」这一侧。'
  else if (confidence === 'medium') {
    reason = '主要落在「' + domain + '」这一侧（' + winner + '）' + (loser === '' ? '' : '，另一侧只擦到 ' + loser) + '。'
  } else {
    reason = '两边都有信号：' + domain + ' 侧 ' + (winner || '无') + '，另一侧 ' + (loser || '无') + '，分不开。'
  }

  if (confidence === 'low') {
    return {
      ok: true,
      level: 'domain',
      domain,
      confidence,
      reason,
      needsClarify: true,
      question: CLARIFY_DOMAIN_QUESTION,
      scores: { a, b },
    }
  }

  return { ok: true, level: 'domain', domain, confidence, reason, needsClarify: false, scores: { a, b } }
}

// ── L2 类别 / 分支 ───────────────────────────────────────────────────────────

/**
 * @param {object|object[]} domainNode
 * @returns {object[]}
 */
function branchesOf(domainNode) {
  if (Array.isArray(domainNode)) return domainNode
  if (domainNode && Array.isArray(domainNode.children)) return domainNode.children
  return []
}

/**
 * L2 第一跳：这棵树里该进哪个类别分支。
 * @param {string} request
 * @param {{ id?: string, label?: string, children?: object[] }|object[]} domainNode
 * @returns {{ ok: true, level: 'branch', domain: string, branchId: string, label: string,
 *          | { ok: false, code: string, message: string }
 */
export function pickBranch(request, domainNode) {
  const text = typeof request === 'string' ? request.trim() : ''
  const branches = branchesOf(domainNode)

  if (branches.length === 0) {
    return fail(CODES.ROUTE_UNRESOLVED, '这个领域下一个分支都没有：把 skill 装进 skills/<A|B>/<类别>/<skill>/SKILL.md 再来选。', {
      level: 'branch',
    })
  }

  const tokens = tokensOf(text)

  const scored = branches
    .filter((branch) => branch && typeof branch.id === 'string')
    .map((branch) => {
      const skills = Array.isArray(branch.skills) ? branch.skills : []
      const ranked = skills
        .map((skill) => ({ name: String(skill?.name ?? ''), score: leafScore(tokens, skill) }))
        .filter((item) => item.name !== '')
        .sort((left, right) => right.score - left.score || left.name.localeCompare(right.name))
      return {
        branch,
        score: ranked.length > 0 ? ranked[0].score : 0,
        ranked,
        labelBonus: overlapScore(tokens, String(branch.label ?? branch.id)),
      }
    })

  scored.sort((left, right) => (
    right.score - left.score
    || right.labelBonus - left.labelBonus
    || (right.branch.count ?? 0) - (left.branch.count ?? 0)
    || String(left.branch.id).localeCompare(String(right.branch.id))
  ))

  const best = scored[0]
  const next = scored[1]
  const domain = typeof domainNode?.id === 'string' ? domainNode.id : ''

  const candidates = best.ranked.filter((item) => item.score > 0).map((item) => item.name)
  const shortlist = candidates.length > 0 ? candidates : best.ranked.map((item) => item.name)

  let confidence = 'low'
  if (best.score >= 3 && (!next || next.score <= best.score / 2)) confidence = 'high'
  else if (best.score >= 2) confidence = 'medium'

  const result = {
    ok: true,
    level: 'branch',
    domain,
    branchId: best.branch.id,
    label: String(best.branch.label ?? best.branch.id),
    candidates: shortlist,
    confidence,
    needsClarify: confidence === 'low',
  }

  if (next && next.score > 0 && next.score >= best.score / 2) result.second = next.branch.id
  if (result.needsClarify) {
    const options = scored.slice(0, 3).map((item) => String(item.branch.id)).join(' / ')
    result.question = '这句落不出具体分支：' + options + '，是哪一个？'
  }

  return result
}

/**
 * L2 第二跳：在这个分支里定到具体 skill。
 * @param {string} request
 * @param {{ id?: string, label?: string, skills?: object[] }} branchNode
 * @returns {{ ok: true, level: 'leaf', branchId: string, skill: string, title: string,
 *          | { ok: false, code: string, message: string }
 */
export function pickLeaf(request, branchNode) {
  const text = typeof request === 'string' ? request.trim() : ''
  const skills = Array.isArray(branchNode?.skills) ? branchNode.skills : []

  if (skills.length === 0) {
    return fail(CODES.ROUTE_UNRESOLVED, '这个分支下面没有 skill：先把 SKILL.md 放进去，或者退回到上一层换一个分支。', {
      level: 'leaf',
    })
  }

  const tokens = tokensOf(text)
  const ranked = skills
    .filter((skill) => skill && typeof skill.name === 'string' && skill.name !== '')
    .map((skill) => ({ skill, score: leafScore(tokens, skill) }))
    .sort((left, right) => right.score - left.score || left.skill.name.localeCompare(right.skill.name))

  const best = ranked[0]
  const next = ranked[1]
  const branchId = typeof branchNode?.id === 'string' ? branchNode.id : String(best.skill.branchId ?? '')

  const optionOf = (item) => ({
    skill: item.skill.name,
    title: typeof item.skill.title === 'string' && item.skill.title !== '' ? item.skill.title : item.skill.name,
    when: typeof item.skill.when === 'string' ? item.skill.when : '',
    sideEffect: sideEffectOf(item.skill.name),
  })

  const chosen = (score) => ({
    ok: true,
    level: 'leaf',
    branchId,
    ...optionOf(best),
    chain: chainHintOf(best.skill.name),
    needsMoreBranch: false,
    options: [],
    confidence: score,
  })

  if (ranked.length === 1) return chosen(best.score > 0 ? 'high' : 'medium')

  const decisive = best.score > 0 && best.score >= next.score * 2 && best.score >= 2
  if (decisive) return chosen(best.score >= 3 ? 'high' : 'medium')

  const options = ranked
    .filter((item) => item.score > 0 || best.score === 0)
    .slice(0, 5)
    .map(optionOf)

  const titles = options.map((item) => item.title).join(' / ')
  return {
    ok: true,
    level: 'leaf',
    branchId,
    skill: best.score > 0 ? best.skill.name : '',
    title: best.score > 0 ? optionOf(best).title : '',
    when: best.score > 0 ? optionOf(best).when : '',
    sideEffect: best.score > 0 ? sideEffectOf(best.skill.name) : 'none',
    chain: best.score > 0 ? chainHintOf(best.skill.name) : '',
    needsMoreBranch: true,
    options,
    confidence: 'low',
    question: best.score > 0
      ? '这个分支里有 ' + options.length + ' 个可能相关的 skill：' + titles + '，要哪一个？'
      : '这个分支里有这些 skill：' + titles + '，是哪一个？',
  }
}

// ── L3 任务状态 ──────────────────────────────────────────────────────────────

/** 明确指代旧单的说法。 */
const CONTINUE_WORDS = Object.freeze([
  '接着', '继续', '那个', '刚才那个', '刚才那单', '刚才说的', '上一单', '上单',
  '这单', '同一单', '沿用', '按照刚才', '还是那个', '再往下', '接着刚才',
])

/** 明确要求另起一单的说法。 */
const NEW_WORDS = Object.freeze(['另外', '新的任务', '换个任务', '重新开始', '新开一单', '再来一单', '换个事做'])

/**
 * @param {object} order
 * @returns {string}
 */
function orderIdOf(order) {
  if (!order || typeof order !== 'object') return ''
  const id = order.id ?? order.workOrderId ?? order.orderId
  return typeof id === 'string' ? id : ''
}

/**
 * L3：这句是接着某张没完的单，还是新活。
 * @param {{ request?: string, openOrders?: object[], closedOrders?: object[] }} input
 * @returns {{ ok: true, level: 'taskState', kind: 'continue'|'new', orderId: string,
 */
export function classifyTaskState(input = {}) {
  const text = typeof input.request === 'string' ? input.request.trim() : ''
  const openOrders = (Array.isArray(input.openOrders) ? input.openOrders : [])
    .filter((order) => orderIdOf(order) !== '')

  if (openOrders.length === 0) {
    return {
      ok: true,
      level: 'taskState',
      kind: 'new',
      orderId: '',
      confidence: 'high',
      reason: '没有未终态的单，这句就是新活。',
      needsConfirm: false,
    }
  }

  const lowered = text.toLowerCase()
  const newHit = NEW_WORDS.find((word) => lowered.includes(word))
  if (newHit) {
    return {
      ok: true,
      level: 'taskState',
      kind: 'new',
      orderId: '',
      confidence: 'high',
      reason: '句子里有「' + newHit + '」，按新活处理。',
      needsConfirm: false,
    }
  }

  const tokens = tokensOf(text)
  const ranked = openOrders
    .map((order) => {
      const goal = String(order.goal ?? order.objective ?? '')
      const score = overlapScore(tokens, goal)
      const ratio = tokens.length === 0 ? 0 : score / tokens.length
      return { order, id: orderIdOf(order), goal, score, ratio }
    })
    .sort((left, right) => right.ratio - left.ratio || right.score - left.score)

  const top = ranked[0]
  const second = ranked[1]
  const continueHit = CONTINUE_WORDS.find((word) => lowered.includes(word))

  const askNew = (reason, question) => ({
    ok: true,
    level: 'taskState',
    kind: 'new',
    orderId: '',
    confidence: 'low',
    reason,
    needsConfirm: true,
    question,
    candidates: ranked.slice(0, 3).map((item) => item.id),
  })

  if (continueHit) {
    const plausible = ranked.filter((item) => item.ratio > 0)
    if (plausible.length === 1) {
      return {
        ok: true,
        level: 'taskState',
        kind: 'continue',
        orderId: plausible[0].id,
        confidence: plausible[0].ratio >= 0.15 ? 'high' : 'medium',
        reason: '句子里有「' + continueHit + '」，且只有「' + plausible[0].goal + '」这一单对得上。',
        needsConfirm: false,
      }
    }
    if (plausible.length === 0 && ranked.length === 1) {
      return {
        ok: true,
        level: 'taskState',
        kind: 'continue',
        orderId: ranked[0].id,
        confidence: 'medium',
        reason: '句子里有「' + continueHit + '」，手上只有「' + ranked[0].goal + '」这一单没完。',
        needsConfirm: false,
      }
    }
    if (plausible.length >= 2 && plausible[0].ratio >= (plausible[1]?.ratio ?? 0) * 2 && plausible[0].ratio >= 0.15) {
      return {
        ok: true,
        level: 'taskState',
        kind: 'continue',
        orderId: plausible[0].id,
        confidence: 'medium',
        reason: '句子里有「' + continueHit + '」，词面上最像「' + plausible[0].goal + '」。',
        needsConfirm: false,
      }
    }
    return askNew(
      '句子里有「' + continueHit + '」，但有几单都能对上，不敢替你挂。',
      '你说的接着做，是这几单里的哪一单：' + ranked.slice(0, 3).map((item) => '「' + item.goal + '」').join(' / ') + '？',
    )
  }

  if (top.ratio >= 0.5) {
    return {
      ok: true,
      level: 'taskState',
      kind: 'continue',
      orderId: top.id,
      confidence: 'medium',
      reason: '没有指代词，但目标与「' + top.goal + '」高度重合（' + Math.round(top.ratio * 100) + '%）。',
      needsConfirm: true,
      question: '这句像是「' + top.goal + '」的延续，要接着那一单做吗？（回「是新活」就另开一单）',
      candidates: [top.id],
    }
  }

  if (top.ratio >= 0.2 && top.ratio >= (second?.ratio ?? 0) * 2) {
    return askNew(
      '目标与「' + top.goal + '」有点重合（' + Math.round(top.ratio * 100) + '%），但没到能定案的程度。',
      '这单是接着「' + top.goal + '」，还是新开一单？',
    )
  }

  return {
    ok: true,
    level: 'taskState',
    kind: 'new',
    orderId: '',
    confidence: top.ratio === 0 ? 'high' : 'medium',
    reason: top.ratio === 0
      ? '跟手上没完的单都对不上，按新活处理。'
      : '跟哪一单都不算像，按新活处理。',
    needsConfirm: false,
  }
}

// ── L4 团队选择 ──────────────────────────────────────────────────────────────

/**
 * 分支 → 优先要哪种角色。roster 由调用方注入，这里只做偏好排序，
 * 不查 AgentTeams、不发消息、不建团队。
 * @type {Readonly<Record<string, string[]>>}
 */
const ROLE_PREFERENCES = Object.freeze({
  'A-文学/A1-创作': ['docs', 'ui', 'route', 'svc'],
  'B-非文学/B2-办公文档': ['docs', 'svc', 'ui', 'route'],
  'B-非文学/B3-英语学习': ['docs', 'route', 'ui', 'svc'],
  'B-非文学/B5-编程与DSH': ['svc', 'ui', 'route', 'docs'],
  'B-非文学/B6-通用工作法': ['route', 'svc', 'docs', 'ui'],
  'B-非文学/B7-营销与SEO': ['docs', 'route', 'ui', 'svc'],
})

const DEFAULT_ROLE_ORDER = Object.freeze(['svc', 'ui', 'docs', 'route'])

/**
 * @param {unknown} roster
 * @returns {string[]}
 */
function roleNamesOf(roster) {
  if (!Array.isArray(roster)) return []
  const names = []
  for (const entry of roster) {
    if (typeof entry === 'string' && entry.trim() !== '') names.push(entry.trim())
    else if (entry && typeof entry === 'object' && typeof entry.role === 'string' && entry.role.trim() !== '') {
      names.push(entry.role.trim())
    } else if (entry && typeof entry === 'object' && typeof entry.name === 'string' && entry.name.trim() !== '') {
      names.push(entry.name.trim())
    }
  }
  return names
}

/**
 * L4：这活交给现有团队，还是另起一支。
 * @param {{ request?: string, leaf?: object, taskState?: object, roster?: unknown }} input
 * @returns {{ ok: true, level: 'teamPlan', reuse: 'existing'|'new', memberRole: string,
 */
export function planTeam(input = {}) {
  const leaf = input.leaf && typeof input.leaf === 'object' ? input.leaf : {}
  const taskState = input.taskState && typeof input.taskState === 'object' ? input.taskState : {}
  const roster = roleNamesOf(input.roster)

  const branchId = typeof leaf.branchId === 'string' ? leaf.branchId : ''
  const domain = branchId.includes('/') ? branchId.split('/')[0] : ''
  const preference = ROLE_PREFERENCES[branchId]
    ?? (domain === 'A-文学' ? ROLE_PREFERENCES['A-文学/A1-创作'] : DEFAULT_ROLE_ORDER)

  const memberRole = preference.find((role) => roster.includes(role)) ?? roster[0] ?? ''

  const sideEffect = typeof leaf.sideEffect === 'string' ? leaf.sideEffect : 'none'
  const effortHint = sideEffect === 'irreversible' ? 'high' : sideEffect === 'draft' ? 'medium' : 'low'

  const orderId = taskState.kind === 'continue' && typeof taskState.orderId === 'string' ? taskState.orderId : ''
  const reuse = orderId !== '' ? 'existing' : 'new'
  const dependsOnExisting = reuse === 'existing' ? [orderId] : []

  const result = {
    ok: true,
    level: 'teamPlan',
    reuse,
    memberRole,
    effortHint,
    dependsOnExisting,
    sideEffect,
    reason: reuse === 'existing'
      ? '接着「' + orderId + '」那一单做：沿用原班底，省一次磨合。'
      : '这是新活：另起一份派活，别去动旧单。',
    roster,
  }

  if (roster.length === 0) result.note = '没给 roster：这里只报偏好角色，具体派给谁由调用方注入的名单决定。'
  else if (memberRole === '') result.note = 'roster 里没有 ' + preference.join(' / ') + ' 中的任何一个，先按名单第一项。'

  return result
}
