/**
 * 分层选路（L0–L4）回归套件（第 9 批 C）。
 *
 * 覆盖：
 *   ① catalog 只出 name/title/when/sideEffect 四项一行摘要，绝不含 SKILL.md 正文
 *   ② 领域判定：高置信两棵树各一次；低置信必须 needsClarify + 一句反问；零信号不许瞎猜
 *   ③ OUT_OF_SCOPE 八条先于领域判定，且 resolve() 的既有语义没变
 *   ④ b 分支再分支：pickLeaf 拿不准时 needsMoreBranch 为真并给下一层选项
 *   ⑤ taskState 拿不准一律偏 new 并带确认问句，不把新活挂到旧单
 *   ⑥ teamPlan 复用旧单 vs 另起一支，且不查不建不发
 *   ⑦ skills 目录缺失时返回空结构、不抛
 *   ⑧ 六条链的老 API 全部保留且行为不变
 *
 * 全部喂合成 skillsIndex，不依赖本机 ~/.dsh/skills 的实际内容；
 * 最后一段用真目录跑一次「扫不到也不崩」，扫得到就顺手核对总数。
 *
 * 跑法：node plugins/dsh-butler/tests/suite-router.mjs（也可由 tests/smoke.mjs 汇总执行）
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  CHAIN_IDS,
  OUT_OF_SCOPE,
  ROUTES,
  ROUTE_LEVELS,
  buildCatalog,
  classifyDomain,
  classifyTaskState,
  pickBranch,
  pickLeaf,
  planTeam,
  resolve,
  routeOf,
  sideEffectOf,
} from '../src/services/router.js'
import { readSkillsIndex } from '../src/services/skills-index.js'

let failed = 0
const lines = []

function ok(name, condition, detail) {
  if (condition) {
    lines.push(`PASS  ${name}`)
    return
  }
  failed += 1
  lines.push(`FAIL  ${name}${detail === undefined ? '' : `  —— ${detail}`}`)
}

/** 合成索引：形状与 skills-index.js 的产出一致，但内容完全可控。 */
function fixtureIndex() {
  return {
    ok: true,
    version: 1,
    roots: [
      {
        id: 'A-文学',
        label: '文学',
        children: [
          {
            id: 'A-文学/A1-创作',
            label: '创作',
            count: 1,
            skills: [
              {
                name: 'human-writing',
                title: 'human-writing',
                when: '散文小说改稿，判断文体再看下一步',
                description: '一段很长的描述，正文片段 PHANTOM_BODY_MARKER 不该出现在 catalog 里',
                domain: 'A-文学',
                branchId: 'A-文学/A1-创作',
                path: '/fake/A-文学/A1-创作/human-writing/SKILL.md',
              },
            ],
          },
        ],
      },
      {
        id: 'B-非文学',
        label: '非文学',
        children: [
          {
            id: 'B-非文学/B5-编程与DSH',
            label: '编程与DSH',
            count: 3,
            skills: [
              {
                name: 'npm-publish',
                title: 'npm-publish',
                when: '把插件发布到 npm 公共仓库',
                description: '发布前体检、打 tag、推 npm',
                domain: 'B-非文学',
                branchId: 'B-非文学/B5-编程与DSH',
                path: '/fake/B-非文学/B5-编程与DSH/npm-publish/SKILL.md',
              },
              {
                name: 'github-upload',
                title: 'github-upload',
                when: '把文件夹传到 GitHub 建仓库',
                description: '建仓库、推首版',
                domain: 'B-非文学',
                branchId: 'B-非文学/B5-编程与DSH',
                path: '/fake/B-非文学/B5-编程与DSH/github-upload/SKILL.md',
              },
              {
                name: 'dev-hub',
                title: 'dev-hub',
                when: '插件开发总入口，六条开发链',
                description: '立项、约束、团队、仓库、发布、体检',
                domain: 'B-非文学',
                branchId: 'B-非文学/B5-编程与DSH',
                path: '/fake/B-非文学/B5-编程与DSH/dev-hub/SKILL.md',
              },
            ],
          },
          {
            id: 'B-非文学/B7-营销与SEO',
            label: '营销与SEO',
            count: 2,
            skills: [
              {
                name: 'seo-basics',
                title: 'seo-basics',
                when: '搜索引擎优化基础：关键词、外链',
                description: '选题与关键词布局',
                domain: 'B-非文学',
                branchId: 'B-非文学/B7-营销与SEO',
                path: '/fake/B-非文学/B7-营销与SEO/seo-basics/SKILL.md',
              },
              {
                name: 'seo-audit',
                title: 'seo-audit',
                when: '站点 SEO 体检：抓取、索引、速度',
                description: '诊断站点为什么不被收录',
                domain: 'B-非文学',
                branchId: 'B-非文学/B7-营销与SEO',
                path: '/fake/B-非文学/B7-营销与SEO/seo-audit/SKILL.md',
              },
            ],
          },
        ],
      },
    ],
    branches: [],
    leaves: [],
  }
}

const domainNode = (index, id) => index.roots.find((root) => root.id === id) ?? null
const branchNode = (index, id) => {
  for (const root of index.roots) {
    for (const branch of root.children) {
      if (branch.id === id) return branch
    }
  }
  return null
}

async function main() {
  const index = fixtureIndex()

  // 1. 目录清单：只出一行摘要
  const catalog = buildCatalog(index)
  ok('catalog 出两棵树', catalog.ok === true && catalog.roots.length === 2)
  ok('catalog 总数对得上', catalog.total === 6, `实际 ${catalog.total}`)

  const allSkills = catalog.roots.flatMap((root) => root.children.flatMap((branch) => branch.skills))
  ok('catalog 每个 skill 只有四个字段', allSkills.every((skill) => Object.keys(skill).sort().join(',') === 'name,sideEffect,title,when'))
  ok('catalog 不含 description 原文', !JSON.stringify(catalog).includes('PHANTOM_BODY_MARKER'))
  ok('catalog 不含 path / 正文路径', !JSON.stringify(catalog).includes('/SKILL.md'))
  ok('catalog 里不可逆的 skill 标出来了', allSkills.find((skill) => skill.name === 'npm-publish')?.sideEffect === 'irreversible')
  ok('catalog 里没登记的 skill 默认 none', allSkills.find((skill) => skill.name === 'dev-hub')?.sideEffect === 'draft')
  ok('catalog 对空索引也不炸', buildCatalog({}).ok === true && buildCatalog(undefined).total === 0)

  // 2. 领域判定：高置信 / 低置信 / 零信号
  const writeDomain = classifyDomain('帮我改一篇散文，去掉AI味')
  ok('写作类判到 A-文学 且高置信', writeDomain.ok === true && writeDomain.domain === 'A-文学' && writeDomain.confidence === 'high' && writeDomain.needsClarify === false)
  ok('高置信带上人话理由', typeof writeDomain.reason === 'string' && writeDomain.reason.length > 4)

  const techDomain = classifyDomain('给 dsh 插件加一个 npm 打包的 workflow')
  ok('技术类判到 B-非文学 且高置信', techDomain.ok === true && techDomain.domain === 'B-非文学' && techDomain.confidence === 'high')

  const tieDomain = classifyDomain('改一下这个文件')
  ok('两侧都有弱信号时判低置信', tieDomain.ok === true && tieDomain.confidence === 'low')
  ok('低置信必须 needsClarify 且给反问', tieDomain.needsClarify === true && typeof tieDomain.question === 'string' && tieDomain.question.length > 4)

  const blankDomain = classifyDomain('帮我搞一下那个东西')
  ok('零信号不瞎猜：domain 为 null', blankDomain.ok === true && blankDomain.domain === null && blankDomain.confidence === 'low')
  ok('零信号也给出反问', blankDomain.needsClarify === true && typeof blankDomain.question === 'string')

  const emptyRequest = classifyDomain('   ')
  ok('空请求直接拒', emptyRequest.ok === false && emptyRequest.code === 'E_CHAIN_UNKNOWN')

  // 3. OUT_OF_SCOPE 先于领域判定
  const oos = classifyDomain('帮我做个定时汇报，主动汇报进度')
  ok('OUT_OF_SCOPE 命中即拒（先于领域判定）', oos.ok === false && oos.code === 'E_OUT_OF_SCOPE')
  ok('OUT_OF_SCOPE 拒的时候带条目与替代做法', oos.item === '主动心跳' && typeof oos.alternative === 'string')
  ok('OUT_OF_SCOPE 八条一条没少', OUT_OF_SCOPE.length === 8)
  ok('八条里的每条在领域判定都先被拦下', OUT_OF_SCOPE.every((entry) => {
    const verdict = classifyDomain(`帮我做${entry.keywords[0]}`)
    return verdict.ok === false && verdict.code === 'E_OUT_OF_SCOPE'
  }))

  // 4. 六条链的老 API 行为不变
  ok('六条链顺序没动', CHAIN_IDS.join(',') === 'checkup,publish,repo,team,constraint,sourcing')
  ok('ROUTES 还是六条', ROUTES.length === 6)
  ok('routeOf 照旧按链取表', routeOf('publish')?.skill === 'npm-publish' && routeOf('nope') === undefined)
  const oldResolve = resolve('帮我把这个插件发到 npm 上')
  ok('resolve 照旧给链与 skill', oldResolve.ok === true && oldResolve.chain === 'publish' && oldResolve.skill === 'npm-publish')
  ok('resolve 照旧先拦 OUT_OF_SCOPE', resolve('帮我做定时汇报').code === 'E_OUT_OF_SCOPE')
  ok('sideEffectOf 从 ROUTES 取值（不另抄一份）', sideEffectOf('npm-publish') === 'irreversible' && sideEffectOf('dsh-plugin-team') === 'draft')
  // vibe-check 同时挂在 checkup(draft) 与 sourcing(none)，同一 skill 取最保守的一档。
  ok('一个 skill 多处声明时取最保守的副作用', sideEffectOf('vibe-check') === 'draft')
  ok('没登记的 skill 默认 none', sideEffectOf('seo-basics') === 'none' && sideEffectOf(undefined) === 'none')
  ok('ROUTES 本身一个字没改', ROUTES.map((route) => route.chain + ':' + route.sideEffect).join(',') === 'checkup:draft,publish:irreversible,repo:irreversible,team:draft,constraint:none,sourcing:none')

  // 5. 分支：b 分支再分支
  const nodeB = domainNode(index, 'B-非文学')
  const branchB = pickBranch('把插件发布到 npm 公共仓库', nodeB)
  ok('分支定到 B5-编程与DSH', branchB.ok === true && branchB.branchId === 'B-非文学/B5-编程与DSH')
  ok('分支带候选 skill 列表', Array.isArray(branchB.candidates) && branchB.candidates.includes('npm-publish'))

  const marketing = pickBranch('站点不被收录，做一下 SEO 体检', nodeB)
  ok('换一句话能落到另一个分支', marketing.ok === true && marketing.branchId === 'B-非文学/B7-营销与SEO')

  const vagueBranch = pickBranch('随便弄点啥', nodeB)
  ok('分支判不准时 needsClarify 且给反问', vagueBranch.ok === true && vagueBranch.needsClarify === true && typeof vagueBranch.question === 'string')
  ok('领域下没有分支时结构化报错而不是抛', pickBranch('x', { id: 'A-文学', children: [] }).ok === false)

  const b5 = branchNode(index, 'B-非文学/B5-编程与DSH')
  const leafDecisive = pickLeaf('把插件发布到 npm 公共仓库', b5)
  ok('leaf 定到 npm-publish', leafDecisive.ok === true && leafDecisive.skill === 'npm-publish')
  ok('leaf 带副作用与所属链', leafDecisive.sideEffect === 'irreversible' && leafDecisive.chain === 'publish')
  ok('leaf 定案时不再要求分支', leafDecisive.needsMoreBranch === false && leafDecisive.options.length === 0)

  const seoBranch = branchNode(index, 'B-非文学/B7-营销与SEO')
  const leafBranchy = pickLeaf('做一下 SEO', seoBranch)
  ok('b 分支里再分支：needsMoreBranch 为真', leafBranchy.ok === true && leafBranchy.needsMoreBranch === true)
  ok('再分支时给出下一层选项', Array.isArray(leafBranchy.options) && leafBranchy.options.length >= 2)
  ok('再分支的选项是摘要不是正文', leafBranchy.options.every((option) => Object.keys(option).sort().join(',') === 'sideEffect,skill,title,when'))
  ok('再分支时带一句现成的反问', typeof leafBranchy.question === 'string' && leafBranchy.question.length > 4)

  // 6. 任务状态：拿不准偏 new
  const noOrders = classifyTaskState({ request: '做个新东西', openOrders: [] })
  ok('没有未终态单时按新活', noOrders.ok === true && noOrders.kind === 'new' && noOrders.confidence === 'high')

  const explicitContinue = classifyTaskState({
    request: '接着刚才那个把看板排序做完',
    openOrders: [{ id: 'WO-1', goal: '给看板加拖拽排序' }],
  })
  ok('显式指代 + 只有一单对得上 → continue', explicitContinue.ok === true && explicitContinue.kind === 'continue' && explicitContinue.orderId === 'WO-1')
  ok('continue 时不需要再确认', explicitContinue.needsConfirm === false)

  const explicitNew = classifyTaskState({
    request: '另外帮我写个新插件',
    openOrders: [{ id: 'WO-1', goal: '给看板加拖拽排序' }],
  })
  ok('句子里说「另外」→ 新活，不挂旧单', explicitNew.ok === true && explicitNew.kind === 'new' && explicitNew.orderId === '')

  const fuzzy = classifyTaskState({
    request: '看板样式',
    openOrders: [{ id: 'WO-1', goal: '给看板加拖拽排序' }],
  })
  ok('词面只有一半像 → 偏 new 而不是硬挂', fuzzy.ok === true && fuzzy.kind === 'new' && fuzzy.orderId === '')
  ok('偏 new 时给一句确认问句', fuzzy.needsConfirm === true && typeof fuzzy.question === 'string' && fuzzy.question.length > 4)

  const ambiguous = classifyTaskState({
    request: '接着那个做',
    openOrders: [
      { id: 'WO-1', goal: '给看板加拖拽排序' },
      { id: 'WO-2', goal: '给看板加详情面板' },
    ],
  })
  ok('有几单都能对上时不硬选', ambiguous.ok === true && ambiguous.kind === 'new' && ambiguous.orderId === '')
  ok('歧义时列出候选让人选', Array.isArray(ambiguous.candidates) && ambiguous.candidates.length >= 2)

  const unrelated = classifyTaskState({
    request: '写一篇关于雨的散文',
    openOrders: [{ id: 'WO-1', goal: '给看板加拖拽排序' }],
  })
  ok('完全不沾边 → new 且高置信', unrelated.ok === true && unrelated.kind === 'new' && unrelated.confidence === 'high')
  ok('坏输入也不抛', classifyTaskState().ok === true && classifyTaskState({ openOrders: 'x' }).ok === true)

  // 7. 团队建议：复用 vs 新建
  const reusePlan = planTeam({
    request: '接着刚才那个做',
    leaf: leafDecisive,
    taskState: explicitContinue,
    roster: ['ui', 'svc', 'docs', 'route'],
  })
  ok('有 continuation 单 → reuse existing', reusePlan.ok === true && reusePlan.reuse === 'existing')
  ok('复用时报出依赖的旧单号', reusePlan.dependsOnExisting.join(',') === 'WO-1')
  ok('编程分支优先给 svc 角色', reusePlan.memberRole === 'svc')

  const newPlan = planTeam({
    request: '另外做个新东西',
    leaf: leafBranchy,
    taskState: fuzzy,
    roster: ['ui', 'svc', 'docs', 'route'],
  })
  ok('新活 → reuse new 且不依赖旧单', newPlan.ok === true && newPlan.reuse === 'new' && newPlan.dependsOnExisting.length === 0)
  ok('营销分支优先 docs 角色', newPlan.memberRole === 'docs', newPlan.memberRole)

  const highEffort = planTeam({ leaf: leafDecisive, taskState: noOrders, roster: ['ui'] })
  ok('不可逆动作把 effort 抬到 high', highEffort.effortHint === 'high')

  const noRoster = planTeam({ leaf: leafDecisive, taskState: noOrders })
  ok('不给 roster 也能出建议并说明原因', noRoster.ok === true && noRoster.memberRole === '' && typeof noRoster.note === 'string')
  ok('planTeam 不查也不建团队（返回里没有 teamId / members 之类）', !('teamId' in noRoster) && !('members' in noRoster))

  // 8. skills 目录扫不到：空结构、不抛
  const missingRoot = join(mkdtempSync(join(tmpdir(), 'butler-router-')), 'no-skills-here')
  const missing = await readSkillsIndex({ root: missingRoot, forceRefresh: true })
  ok('目录缺失时 readSkillsIndex 不抛且 ok', missing.ok === true)
  ok('目录缺失时给出空结构与一句人话', JSON.stringify(missing.roots) === '[]' && typeof missing.message === 'string' && missing.message.length > 4)
  ok('目录缺失时 catalog 是空目录而不是崩', buildCatalog(missing).ok === true && buildCatalog(missing).total === 0)
  rmSync(missingRoot, { recursive: true, force: true })

  // 9. 真目录：扫得到就核对，扫不到也不许崩
  const real = await readSkillsIndex()
  if (real.empty === true) {
    ok('真 skills 目录读不到时也返回空结构', real.ok === true && Array.isArray(real.roots) && real.roots.length === 0)
  } else {
    const realCatalog = buildCatalog(real)
    ok('真目录能被压成 catalog', realCatalog.ok === true && realCatalog.total > 0, `total=${realCatalog.total}`)
    ok('真 catalog 里没有 SKILL.md 正文残留', !JSON.stringify(realCatalog).includes('---\nname:'))
  }

  ok('六层 id 齐全', ROUTE_LEVELS.join(',') === 'catalog,domain,branch,leaf,taskState,teamPlan')
}

try {
  await main()
} catch (error) {
  failed += 1
  lines.push(`FAIL  套件本身抛了：${error && error.stack ? error.stack.split('\n')[0] : error}`)
}

for (const line of lines) console.log(line)
console.log(`\n${lines.length - failed}/${lines.length} 通过`)
process.exit(failed === 0 ? 0 : 1)
