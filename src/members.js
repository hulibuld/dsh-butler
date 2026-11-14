/**
 * 成员契约与写面互斥（captain 约束 1）。
 *
 * 成员对象只有五个键：name / role / writeScope / deliverables / acceptance。
 * 禁止任何描述性格、口吻、风格的字段——成员用契约约束，不用人格。
 *
 * writeScope 是路径前缀数组；两人前缀重叠即报 E_WRITE_SCOPE_OVERLAP。
 * 前缀按路径段比较，不做字符串包含判断（否则 plugins/dev 会误判与 plugins/dev-hub 重叠）。
 */

import { CODES, fail } from './lib/errors.js'

/** 允许出现的成员键，多一个都算越界。 */
export const MEMBER_KEYS = Object.freeze(['name', 'role', 'writeScope', 'deliverables', 'acceptance'])

/**
 * 三档成员编制。
 *
 * path 写面互不重叠是硬要求：接管写码的人、审的人、写文档的人各拿各的目录。
 */
export const TEMPLATES = Object.freeze({
  standard: [
    {
      name: 'recon-github',
      role: '调研 · GitHub 源',
      writeScope: ['docs/对标-github.md'],
      deliverables: ['docs/对标-github.md'],
      acceptance: ['每条候选给出 borrow / skip / differ 结论', '未取到的字段标注「未取到」并附报错原文'],
    },
    {
      name: 'recon-npm',
      role: '调研 · npm 源',
      writeScope: ['docs/对标-npm.md'],
      deliverables: ['docs/对标-npm.md'],
      acceptance: ['给出版本与 license 的取证方式', '不得把待复核项当作结论'],
    },
    {
      name: 'architect',
      role: '插件架构设计',
      writeScope: ['docs/交接.md'],
      deliverables: ['docs/交接.md', '两个插件的骨架文件'],
      acceptance: ['每条命令有注册位置与参数说明', '骨架里不留可运行实现'],
    },
    {
      name: 'maker-core',
      role: '实现 · 核心 service / tools / effects',
      writeScope: ['plugins/dsh-butler/src/services/**', 'plugins/dsh-butler/src/tools/**', 'plugins/dsh-butler/src/effects/**'],
      deliverables: ['可运行的 service / tool / effect'],
      acceptance: ['node --check 全通过', '冒烟测试通过'],
    },
    {
      name: 'maker-shell',
      role: '实现 · 命令 / 配置 / 装配',
      writeScope: ['plugins/dsh-butler/src/commands/**', 'plugins/dsh-butler/src/config.js', 'plugins/dsh-butler/src/index.js'],
      deliverables: ['命令元数据表与帮助渲染', '配置默认值'],
      acceptance: ['帮助文本能读懂每条链', '配置默认不写死 provider'],
    },
    {
      name: 'contract-reviewer',
      role: '审查 · 插件契约合规',
      writeScope: ['docs/审查/T6-契约.md'],
      deliverables: ['docs/审查/T6-契约.md'],
      acceptance: ['verdict=pass 或 needs_revision + findings', 'findings 每条带 id/severity/problem/requiredFix'],
    },
    {
      name: 'quality-reviewer',
      role: '审查 · 代码质量与复审',
      writeScope: ['docs/审查/T7-质量.md', 'docs/审查/T11-复审.md'],
      deliverables: ['docs/审查/T7-质量.md', 'docs/审查/T11-复审.md'],
      acceptance: ['不用类型断言与忽略注释兜底', '资源回收成对', '复审结论与修复记录一一对应'],
    },
    {
      name: 'doc-reviewer',
      role: '审查 · 文档与交付',
      writeScope: ['docs/审查/T8-文档.md'],
      deliverables: ['docs/审查/T8-文档.md'],
      acceptance: ['README 无占位符与本地绝对路径', 'CHANGELOG 首条与版本号一致'],
    },
    {
      name: 'interrogator',
      role: '审查 · 榨问（清单三审之外）',
      writeScope: ['docs/审查/T9-榨问.md'],
      deliverables: ['docs/审查/T9-榨问.md'],
      acceptance: ['unanswered 为空才算过', '每条 requiredFix 只能是「改代码」或「补 docs/决定.md」'],
    },
  ],
  slim: [
    {
      name: 'recon',
      role: '调研',
      writeScope: ['docs/对标-github.md', 'docs/对标-npm.md'],
      deliverables: ['两份对标文档'],
      acceptance: ['每条结论落到设计点'],
    },
    {
      name: 'architect',
      role: '架构设计',
      writeScope: ['docs/交接.md'],
      deliverables: ['架构文档与骨架'],
      acceptance: ['骨架不含可运行实现'],
    },
    {
      name: 'maker',
      role: '实现',
      writeScope: ['plugins/**'],
      deliverables: ['可运行插件目录'],
      acceptance: ['node --check 与冒烟测试通过'],
    },
    {
      name: 'reviewer',
      role: '审查（三审合并）',
      writeScope: ['docs/审查/**'],
      deliverables: ['docs/审查/T6-T8.md'],
      acceptance: ['给出 verdict 与 findings'],
    },
  ],
  scaled: [
    {
      name: 'recon-github',
      role: '调研 · GitHub 源',
      writeScope: ['docs/对标-github.md'],
      deliverables: ['docs/对标-github.md'],
      acceptance: ['每条给出 borrow / skip / differ'],
    },
    {
      name: 'recon-npm',
      role: '调研 · npm 源',
      writeScope: ['docs/对标-npm.md'],
      deliverables: ['docs/对标-npm.md'],
      acceptance: ['取证限制如实标注'],
    },
    {
      name: 'architect',
      role: '插件架构设计',
      writeScope: ['docs/交接.md'],
      deliverables: ['docs/交接.md'],
      acceptance: ['实现者照着写不用再问'],
    },
    {
      name: 'maker-core',
      role: '实现 · 核心',
      writeScope: ['plugins/**/src/services/**', 'plugins/**/src/tools/**'],
      deliverables: ['核心服务与工具'],
      acceptance: ['node --check 通过'],
    },
    {
      name: 'maker-shell',
      role: '实现 · 命令与装配',
      writeScope: ['plugins/**/src/commands/**', 'plugins/**/src/index.js'],
      deliverables: ['命令注册与装配'],
      acceptance: ['命令可列出'],
    },
    {
      name: 'maker-client',
      role: '实现 · client 与样式',
      writeScope: ['plugins/**/client.js', 'plugins/**/src/client/**'],
      deliverables: ['client 入口'],
      acceptance: ['构建产物与 exports 对齐'],
    },
    {
      name: 'reviewer',
      role: '审查 · 契约、质量、文档、榨问',
      writeScope: ['docs/审查/**'],
      deliverables: ['四份审查结论'],
      acceptance: ['verdict 为 pass 才完成'],
    },
  ],
})

/**
 * 把 `a/**` 或 `a/` 归一成 `a`，便于按路径段比较。
 *
 * @param {string} prefix
 * @returns {string[]}
 */
export function segmentsOf(prefix) {
  return String(prefix ?? '')
    .replace(/\\/g, '/')
    .replace(/\/\*\*$/, '')
    .replace(/\/+$/, '')
    .split('/')
    .filter(Boolean)
}

/**
 * 两段前缀是否重叠：一方是另一方的路径段前缀即为重叠。
 *
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function prefixesOverlap(a, b) {
  const left = segmentsOf(a)
  const right = segmentsOf(b)
  if (left.length === 0 || right.length === 0) return true
  const shorter = left.length <= right.length ? left : right
  const longer = left.length <= right.length ? right : left
  return shorter.every((segment, index) => segment === longer[index])
}

/**
 * 校验一个成员对象：键集合必须是五键，类型必须对。
 *
 * @param {unknown} member
 * @returns {{ ok: true } | { ok: false, code: string, message: string, fields: Array<{path: string, problem: string}> }}
 */
export function validateMember(member) {
  if (!member || typeof member !== 'object') {
    return fail(CODES.TASK_CONTRACT_INVALID, '成员必须是对象。', { fields: [{ path: 'member', problem: '不是对象' }] })
  }

  const problems = []
  const keys = Object.keys(member)
  const extra = keys.filter((key) => !MEMBER_KEYS.includes(key))
  if (extra.length > 0) {
    problems.push({ path: 'member', problem: `出现契约外字段：${extra.join('、')}（成员只用 ${MEMBER_KEYS.join('/')} 五键）` })
  }

  if (typeof member.name !== 'string' || member.name.trim() === '') problems.push({ path: 'name', problem: '必须是非空字符串' })
  if (typeof member.role !== 'string' || member.role.trim() === '') problems.push({ path: 'role', problem: '必须是非空字符串' })
  if (!Array.isArray(member.writeScope) || member.writeScope.length === 0) problems.push({ path: 'writeScope', problem: '必须是非空字符串数组' })
  else if (member.writeScope.some((scope) => typeof scope !== 'string' || scope.trim() === '')) problems.push({ path: 'writeScope', problem: '每项必须是非空字符串' })
  if (!Array.isArray(member.deliverables) || member.deliverables.length === 0) problems.push({ path: 'deliverables', problem: '必须是非空字符串数组' })
  if (!Array.isArray(member.acceptance) || member.acceptance.length === 0) problems.push({ path: 'acceptance', problem: '必须是非空字符串数组' })

  if (problems.length > 0) return fail(CODES.TASK_CONTRACT_INVALID, `成员「${member.name ?? '?'}」不合约。`, { fields: problems })
  return { ok: true }
}

/**
 * 写面互斥校验：任意两人前缀重叠即失败。
 *
 * @param {Array<{name: string, writeScope: string[]}>} members
 * @returns {{ ok: true, pairs: number } | { ok: false, code: string, message: string, conflicts: Array<{a: string, b: string, overlap: string}> }}
 */
export function assertWriteScopesDisjoint(members) {
  const conflicts = []
  let pairs = 0

  for (let i = 0; i < members.length; i += 1) {
    for (let j = i + 1; j < members.length; j += 1) {
      pairs += 1
      const left = members[i]
      const right = members[j]
      for (const a of left.writeScope ?? []) {
        for (const b of right.writeScope ?? []) {
          if (prefixesOverlap(a, b)) conflicts.push({ a: `${left.name}:${a}`, b: `${right.name}:${b}`, overlap: a })
        }
      }
    }
  }

  if (conflicts.length > 0) {
    return fail(CODES.WRITE_SCOPE_OVERLAP, `有 ${conflicts.length} 处写面重叠，必须先拆开再派活。`, { conflicts })
  }
  return { ok: true, pairs }
}

/**
 * 取一档编制并做完整校验。
 *
 * @param {'standard'|'slim'|'scaled'} template
 * @param {number} maxMembers
 * @returns {{ ok: true, members: object[] } | { ok: false, code: string, message: string }}
 */
export function membersFor(template = 'standard', maxMembers = 3) {
  const members = TEMPLATES[template]
  if (!members) {
    return fail(CODES.TASK_CONTRACT_INVALID, `没有这一档编制：${template}`, { supported: Object.keys(TEMPLATES) })
  }

  const problems = []
  for (const member of members) {
    const result = validateMember(member)
    if (!result.ok) problems.push(...(result.fields ?? []))
  }
  if (problems.length > 0) {
    return fail(CODES.TASK_CONTRACT_INVALID, '编制里有不合约的成员。', { fields: problems })
  }

  const disjoint = assertWriteScopesDisjoint(members)
  if (!disjoint.ok) return disjoint

  // 上限只约束「单次派活」，编制清单本身可以大于上限：超出时由调用方挑子集。
  return { ok: true, members: members.map((member) => ({ ...member })), maxMembers }
}
