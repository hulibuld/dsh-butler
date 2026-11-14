/**
 * 阶段产物落盘表（captain 约束 3 / t1 borrow：阶段之间靠文件交接，不靠会话）。
 *
 * 四审的清单正文在 docs/审查清单.md（由 t9 写），本文件只放**引用路径常量**，
 * 不在代码里复制审查条目——复制就会漂移。
 */

import { CODES, fail } from './lib/errors.js'

/** 四审条目正文的位置。命令与工具里只出现这个常量，不出现条目内容。 */
export const REVIEW_CHECKLIST_PATH = 'docs/审查清单.md'

/** 修复记录与复审结论的固定位置。 */
export const REPAIR_LOG_PATH = 'docs/修复记录.md'

/**
 * @typedef {object} StageArtifact
 * @property {string} stage     阶段 id（T1..T11）
 * @property {string} file      产物路径（相对工作目录）
 * @property {string} owner     归属成员名
 * @property {string} acceptance 验收要求（一句可机械检查的话）
 */

/**
 * 全部阶段产物。新增阶段必须同时补这里与审查清单。
 *
 * @type {ReadonlyArray<StageArtifact>}
 */
export const STAGE_ARTIFACTS = Object.freeze([
  { stage: 'T1', file: 'docs/对标-github.md', owner: 'recon-github', acceptance: '每条候选给出 borrow / skip / differ，未取到的字段标注未取到并附报错原文' },
  { stage: 'T2', file: 'docs/对标-npm.md', owner: 'recon-npm', acceptance: '给出取证方式，待复核项不当作结论' },
  { stage: 'T3', file: 'docs/交接.md', owner: 'architect', acceptance: '每条命令有注册位置与参数说明，骨架里无可运行实现' },
  { stage: 'T4', file: 'plugins/dsh-butler/src/services', owner: 'maker-core', acceptance: 'node --check 通过且冒烟测试通过' },
  { stage: 'T5', file: 'plugins/dsh-butler/src/commands', owner: 'maker-shell', acceptance: '命令可注册、帮助文本能读懂每条链' },
  { stage: 'T6', file: 'docs/审查/T6-契约.md', owner: 'contract-reviewer', acceptance: 'verdict=pass 或 needs_revision + findings' },
  { stage: 'T7', file: 'docs/审查/T7-质量.md', owner: 'quality-reviewer', acceptance: 'verdict=pass 或 needs_revision + findings' },
  { stage: 'T8', file: 'docs/审查/T8-文档.md', owner: 'doc-reviewer', acceptance: 'README 无占位符与本地绝对路径' },
  { stage: 'T9', file: 'docs/审查/T9-榨问.md', owner: 'interrogator', acceptance: 'unanswered 为空才算过' },
  { stage: 'T10', file: REPAIR_LOG_PATH, owner: 'maker-core', acceptance: '每条修复挂 sourceFindingIds' },
  { stage: 'T11', file: 'docs/审查/T11-复审.md', owner: 'quality-reviewer', acceptance: '复审结论与修复记录一一对应' },
])

/** 三审（T6/T7/T8）的固定集合，供质量门判定。 */
export const REVIEW_STAGES = Object.freeze(['T6', 'T7', 'T8'])

/**
 * 校验阶段表自身是否自洽：stage 唯一、字段齐全、路径不含绝对路径。
 *
 * @param {ReadonlyArray<StageArtifact>} [artifacts]
 * @returns {{ ok: true, count: number } | { ok: false, code: string, message: string, fields: Array<{path: string, problem: string}> }}
 */
export function validateStageArtifacts(artifacts = STAGE_ARTIFACTS) {
  const problems = []
  const seen = new Set()

  for (const artifact of artifacts) {
    if (seen.has(artifact.stage)) problems.push({ path: artifact.stage, problem: '阶段 id 重复' })
    seen.add(artifact.stage)
    for (const key of ['stage', 'file', 'owner', 'acceptance']) {
      if (typeof artifact[key] !== 'string' || artifact[key].trim() === '') {
        problems.push({ path: `${artifact.stage}.${key}`, problem: '必须是非空字符串' })
      }
    }
    if (typeof artifact.file === 'string' && (artifact.file.startsWith('/') || /^[A-Za-z]:/.test(artifact.file))) {
      problems.push({ path: `${artifact.stage}.file`, problem: '必须是相对路径，不能是本地绝对路径' })
    }
  }

  if (problems.length > 0) return fail(CODES.STAGE_ARTIFACT_INVALID, '阶段产物表不自洽。', { fields: problems })
  return { ok: true, count: artifacts.length }
}

/**
 * 取某阶段的产物；不存在返回 undefined。
 *
 * @param {string} stage
 * @returns {StageArtifact | undefined}
 */
export function artifactFor(stage) {
  return STAGE_ARTIFACTS.find((artifact) => artifact.stage === stage)
}

/**
 * 渲染成一段可贴进帮助文本的表。
 *
 * @returns {string}
 */
export function renderStageTable() {
  const lines = ['阶段产物（阶段 → 文件 → 归属 → 验收）：']
  for (const artifact of STAGE_ARTIFACTS) {
    lines.push(`  ${artifact.stage.padEnd(4)} ${artifact.file.padEnd(40)} ${artifact.owner.padEnd(18)} ${artifact.acceptance}`)
  }
  lines.push(`四审条目正文：${REVIEW_CHECKLIST_PATH}（代码里只放路径常量）`)
  return lines.join('\n')
}
