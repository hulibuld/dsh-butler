/**
 * t41 四项功能缺口的回归套件。
 *
 * 覆盖：
 *   ① 任务书 §五 的 13 字段工单 schema（schema.js）
 *   ② 任务书 §六 的推进者矩阵与三个惰性阈值（work-order-store.js）
 *   ③ 任务书 §二.1 的发布固定脚本 + §三 的 wake（经 src/host/index.js 对外入口）
 *   ④ 任务书 §二.3 的记忆三条上限与画像特征拦截（work-order-store.js）
 *
 * 跑法：node plugins/dsh-butler/tests/suite-t41.mjs（也由 tests/smoke.mjs 汇总执行）
 */

import {
  MAX_READABLE_SCHEMA_VERSION,
  normalizeContextRef,
  validateWorkOrder,
} from '../src/lib/work-order-schema.js'
import {
  MEMORY_MAX_ITEMS,
  MEMORY_MAX_ITEM_CHARS,
  TIME_THRESHOLDS,
  createWorkOrderStore,
  lazyStatusOf,
} from '../src/services/work-order-store.js'
// 只从对外入口取（t11 round-3 finding）：适配层 src/lib/host-bridge.js 属内部实现，
// 测试不再直接依赖它。formatHostMissing 在对外入口有两套形状（字符串版 / { ok, text } 版），
// 这里要的是后者，因此取 Legacy 别名。
import {
  PUBLISH_MAX_RETRY,
  formatHostMissingLegacy as formatHostMissing,
  validatePublishStep,
  wake,
} from '../src/host/index.js'
import { createLogger } from '../src/lib/log.js'

let failed = 0
const lines = []

function ok(name, condition, detail) {
  if (condition) {
    lines.push(`PASS  ${name}`)
    return
  }
  failed += 1
  lines.push(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
}

/** 一份合法的任务书（13 字段齐全）。 */
function validOrder() {
  return {
    schema_version: 1,
    meta: {
      id: 'wo-t41',
      rev: 1,
      created_at: '2026-11-07T00:00:00.000Z',
      updated_at: '2026-11-07T00:00:00.000Z',
      origin_session: 'session-1',
      schema_version: 1,
    },
    status: 'draft',
    goal: '做一个剪贴板历史搜索插件',
    done_when: [
      { criterion: '冒烟全绿', verifier: 'auto', where: 'plugins/dsh-butler', check: '输出 164/164 通过' },
    ],
    not_doing: [],
    boundary: [],
    must_hold: [],
    may_vary: [],
    write_scope: [{ repo: 'dsh-butler', paths: ['src/'] }],
    assumptions: [],
    context_refs: [{ locator: '/tmp/notes.md', digest: '一份笔记' }],
    external_side_effect: false,
    publish_target: null,
    reversibility: 'reversible',
    cancel_path: { kind: 'command', ref: '/butler-cancel' },
    tools_allow: ['read'],
    open_questions: [],
  }
}

async function main() {
  const logger = createLogger('error')

  // ① 13 字段 schema
  ok('t41① 合法任务书通过校验', validateWorkOrder(validOrder()).ok === true)

  const noVerifier = validOrder()
  noVerifier.done_when = [{ criterion: '能跑', where: '仓库', check: '跑通' }]
  const noVerifierResult = validateWorkOrder(noVerifier)
  ok(
    't41① 缺 verifier 被拒（不许默认 auto）',
    noVerifierResult.ok === false && noVerifierResult.fields.some((field) => field.path.includes('verifier')),
    noVerifierResult.ok ? '通过了' : JSON.stringify(noVerifierResult.fields),
  )

  const blankGoal = validateWorkOrder({ ...validOrder(), goal: '  ' })
  ok('t41① 空 goal 被拒', blankGoal.ok === false && blankGoal.fields.some((field) => field.path === 'goal'))

  const cancelMissing = validateWorkOrder(validOrder(), { commandExists: () => false })
  ok(
    't41① cancel_path 指向不存在的命令被拒',
    cancelMissing.ok === false && cancelMissing.fields.some((field) => field.path.startsWith('cancel_path')),
    cancelMissing.ok ? '通过了' : JSON.stringify(cancelMissing.fields),
  )

  ok(
    't41① context_refs 非定位符被拒',
    normalizeContextRef({ locator: '见 docs 第 3 节', digest: '取法不是定位符' }).ok === false &&
      normalizeContextRef({ locator: 'https://example.com/a', digest: 'URL 可打开' }).ok === true,
  )

  const tooNew = validOrder()
  tooNew.schema_version = MAX_READABLE_SCHEMA_VERSION + 1
  tooNew.meta.schema_version = MAX_READABLE_SCHEMA_VERSION + 1
  ok('t41① schema_version 过新返回 E_SCHEMA_TOO_NEW', validateWorkOrder(tooNew).code === 'E_SCHEMA_TOO_NEW')

  ok(
    't41① tools_allow 不在宿主枚举里被拒',
    validateWorkOrder(validOrder(), { availableTools: ['read', 'write'] }).ok === true &&
      validateWorkOrder({ ...validOrder(), tools_allow: ['rm-rf'] }, { availableTools: ['read'] }).ok === false,
  )

  ok(
    't41① external_side_effect=false 时 publish_target 必须为 null',
    (() => {
      const bad = validOrder()
      bad.publish_target = { action: 'npm publish', target: 'registry' }
      return validateWorkOrder(bad).ok === false
    })(),
  )

  // ② 推进者矩阵与惰性阈值
  const box = createWorkOrderStore({ logger })
  const created = box.store.create({ goal: '矩阵用例', template: 'standard', members: [] })
  const id = created.workOrder.meta.id

  const wrongPromoter = box.store.advance(id, 'confirmed', 'butler')
  ok(
    't41② 推进者身份不合法被拒（draft→confirmed 只能 user）',
    wrongPromoter.ok === false && wrongPromoter.code === 'E_PROMOTER_NOT_ALLOWED',
    String(wrongPromoter.code),
  )

  ok('t41② 用户推进 draft→confirmed 通过', box.store.advance(id, 'confirmed', 'user').ok === true)

  const notButter = box.store.advance(id, 'dispatched', 'user')
  ok(
    't41② confirmed→dispatched 只能 butler',
    notButter.ok === false && notButter.code === 'E_PROMOTER_NOT_ALLOWED',
    String(notButter.code),
  )
  ok('t41② butler 推进 confirmed→dispatched 通过', box.store.advance(id, 'dispatched', 'butler').ok === true)

  ok(
    't41② 三个惰性阈值默认值',
    TIME_THRESHOLDS.INTERRUPTED_STALE_MS === 24 * 60 * 60 * 1000 &&
      TIME_THRESHOLDS.ABANDONED_MS === 3 * 24 * 60 * 60 * 1000 &&
      TIME_THRESHOLDS.EXPIRED_CLAIM_MS === 6 * 60 * 60 * 1000,
    JSON.stringify(TIME_THRESHOLDS),
  )

  const now = Date.parse('2026-11-07T12:00:00.000Z')
  const stale = (hours, status) => ({
    status,
    meta: { updated_at: new Date(now - hours * 60 * 60 * 1000).toISOString() },
  })
  ok(
    't41② 惰性判定：dispatched 超 6h → expired',
    lazyStatusOf(stale(7, 'dispatched'), now).suggested === 'expired' &&
      lazyStatusOf(stale(5, 'dispatched'), now).suggested === null,
  )
  ok(
    't41② 惰性判定：draft 超 3 天 → abandoned',
    lazyStatusOf(stale(73, 'draft'), now).suggested === 'abandoned' &&
      lazyStatusOf(stale(71, 'draft'), now).suggested === null,
  )
  ok(
    't41② 惰性判定：running 超 24h → interrupted',
    lazyStatusOf(stale(25, 'running'), now).suggested === 'interrupted',
  )

  // ③ 发布固定脚本 + wake
  ok(
    't41③ 白名单外动作被拒',
    validatePublishStep('rm -rf', []).ok === false && validatePublishStep('rm -rf', []).code === 'E_PUBLISH_ACTION_REJECTED',
  )
  ok(
    't41③ 跳步被拒（init 未做就 push）',
    validatePublishStep('push', ['init']).ok === false && validatePublishStep('push', ['init']).expected === 'commit',
  )
  ok(
    't41③ 四步顺序通过且重试上限为 1',
    validatePublishStep('init', []).ok === true &&
      validatePublishStep('commit', ['init']).ok === true &&
      validatePublishStep('tag', ['init', 'commit', 'push']).ok === true &&
      PUBLISH_MAX_RETRY === 1,
  )
  ok(
    't41③ 缺宿主提示必须三段齐全',
    formatHostMissing({ install: '装 agent-teams' }).ok === false &&
      formatHostMissing({ install: '装 agent-teams', where: '插件列表', back: '重发请求' }).ok === true,
  )

  const noHostWake = await wake({}, { originSession: 'session-1', message: '完成' })
  ok(
    't41③ 无宿主时 wake 返回 E_HOST_API_MISSING 且不假装成功',
    noHostWake.ok === false && noHostWake.code === 'E_HOST_API_MISSING' && noHostWake.woken === false,
    String(noHostWake.code),
  )

  const sent = []
  const withHostWake = await wake(
    { subagents: { sendMessage: async (agent, targetId, content) => sent.push({ targetId, content }) } },
    { originSession: 'session-1', message: '完成' },
  )
  ok(
    't41③ 有宿主时 wake 真的把消息送到 origin_session',
    withHostWake.ok === true && withHostWake.via === 'subagents' && sent.length === 1 && sent[0].targetId === 'session-1',
    JSON.stringify(withHostWake),
  )

  // ④ 记忆三条上限与画像拦截
  ok(
    't41④ 超过 20 条被拒',
    box.store.remember({ must_hold: Array.from({ length: MEMORY_MAX_ITEMS + 1 }, (_, index) => `条目 ${index}`) }, 't41-limit')
      .code === 'E_MEMORY_LIMIT_EXCEEDED',
  )
  ok(
    't41④ 单条超过 80 字被拒',
    box.store.remember({ must_hold: ['x'.repeat(MEMORY_MAX_ITEM_CHARS + 1)] }, 't41-long').code === 'E_MEMORY_LIMIT_EXCEEDED',
  )
  const profileHit = box.store.remember({ must_hold: ['我的邮箱是 a@b.com'] }, 't41-profile')
  ok(
    't41④ 命中画像特征被拒且拒因写清',
    profileHit.code === 'E_MEMORY_LIMIT_EXCEEDED' &&
      profileHit.fields.some((field) => field.problem.includes('禁止项')),
    JSON.stringify(profileHit.fields),
  )
  ok(
    't41④ 合规记忆可写入并可读回',
    box.store.remember({ must_hold: ['不改对外契约'], not_doing: ['不动 README'] }, 't41-ok').ok === true &&
      box.store.recall('t41-ok').entry.must_hold.join() === '不改对外契约',
  )

  box.dispose()

  console.log(lines.join('\n'))
  console.log(`\n${lines.length - failed}/${lines.length} 通过${failed ? `，${failed} 条失败` : ''}`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error('SMOKE CRASH:', error)
  process.exit(1)
})
