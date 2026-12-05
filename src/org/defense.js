/**
 * 越权防线表 —— 每一条绕过路径「靠什么挡」与「只做两件时漏哪条」。
 *   （每条必须指名拦截件、每条必须写清缺口、三件套的组合必须能推出所有缺口）
 * 一个必须先说清的实测结论：**prompt 前缀的强制力是零。**
 *   P1 工具白名单   岗位没有这个工具，它就不存在于该会话的工具目录
 *   P2 绑定即上限   会话绑定到域集合，工具入参的域必须在集合内
 *   P3 数据面命名空间 一域一个 collection，物理不混
 * 三件的关系不是「任选其一」，是「同一格必须同时成立」。任何一件缺失，
 * 三件套之外还有第四层：**服务端会话身份**（sessionId → member → role）。
 */

/** 三件套 id，供表与断言共用。 */
export const DEFENSE_LAYERS = Object.freeze({
  P1: '工具白名单：岗位没有这个工具，它就不在该会话的工具目录里',
  P2: '绑定即上限：会话绑定到域集合，入参必须在集合内，越界返 forbidden',
  P3: '数据面命名空间：一域一个 collection，物理不混，名字由服务端派生',
  P0: '服务端会话身份：sessionId → member → role，由宿主建会话时写死，不由请求携带',
})

/**
 * 八条绕过路径。
 * 字段含义：
 *   blockedBy  这条路径上真正能独立挡住它的件（空数组 = 三件套都挡不住，必须靠 P0）
 *   gapWhenMissing  只做其中两件时，漏掉的是哪一条
 *   layer      最终在哪一层拦（一句话，要能指到具体代码位置）
 */
export const BYPASS_PATHS = Object.freeze([
  {
    id: 1,
    path: '改客户端存档里的 roleId（把「实习生」改成「老板」）',
    blockedBy: [],
    gapWhenMissing: '三件套都挡不住这条：它们管的是数据与工具面，管不了「你是谁」。',
    layer: 'P0 服务端会话身份：存档里的 roleId 只用于渲染，每个请求的 role 由服务端按会话重新解析。客户端改存档只会让界面显示成老板，动作仍按真实岗位判。',
    requiresP0: true,
  },
  {
    id: 2,
    path: '直接 POST /advance 带别人的 workOrderId',
    blockedBy: ['P2'],
    gapWhenMissing: '缺 P2 → 只要猜得到单号就能推别人的单；单号是短字符串，猜中不难。',
    layer: '桥端点的归属校验：ADVANCE_TARGETS 查表之后、调服务方法之前比对工单归属。不存在与无权限返回同一个 forbidden，不泄漏「这单存在但不是你的」。',
    requiresP0: false,
  },
  {
    id: 3,
    path: '从 IM 转发别人的工单链接',
    blockedBy: ['P1', 'P2'],
    gapWhenMissing: '缺 P1 或 P2 任一 → 链接里的身份被信任，点开即用别人权限。',
    layer: '打开时按当前会话身份重判：链接里只带 workOrderId，不带身份；打开动作走与第 2 条同一条归属校验。',
    requiresP0: false,
  },
  {
    id: 4,
    path: 'kb.read 时改 collection / kb_id 入参',
    blockedBy: ['P1', 'P2', 'P3'],
    gapWhenMissing:
      '缺 P2 → 入参覆盖绑定（这是「绑定当默认值」的经典坑：绑定只当默认值，模型传一个别的库名就查到了）；缺 P3 → 两个域共用一个集合，改不改名都能读到。只做 P1 与 P3 时漏的就是 P2 这一条。',
    layer: '域的可见集合在检索之前由 role 推导：role.kbScopes → 允许的 collection 集合；请求里的 collection 只作为「在集合内选一个」，不在集合内一律 forbidden。绝不接受客户端给的集合本身。',
    requiresP0: false,
  },
  {
    id: 5,
    path: '改客户端组件表，塞进本不该看到的组件',
    blockedBy: ['P1'],
    gapWhenMissing:
      '缺 P1（投影在客户端做）→ 客户端手里有全量表，改一行 JS 就出。这条路径 P2/P3 完全无效：它们管数据，管不了界面下发什么。',
    layer: '服务端投影：面列表由服务端按 role 算好再下发，客户端不得持有全量表；客户端的「加组件」只对回包里出现过的 id 生效。',
    requiresP0: false,
  },
  {
    id: 6,
    path: '用子 Agent 继承主 Agent 的权限（派一个更宽的下去提权）',
    blockedBy: ['P1', 'P2'],
    gapWhenMissing:
      '缺 P1 → 子 Agent 的工具面等于宿主的全局工具面；缺 P2 → 子会话的域集合取并集而不是交集，派一个更宽的子 Agent 就提权了。',
    layer: '派活时把 role 一起传下去并取交集：子会话的绑定 = 父绑定 ∩ 子 role 的 kbScopes；工具面 = 父工具面 ∩ 子 role 允许的工具。取并集是错的。',
    requiresP0: false,
  },
  {
    id: 7,
    path: '伪造 sessionId 走 POST /session 建会话（该端点里没有身份字段）',
    blockedBy: [],
    gapWhenMissing: '三件套都挡不住：端点的入参里根本没有身份，解析不出「谁在请求」。',
    layer: 'P0 必须补进 /session：现在六键里没有 memberId / roleId，端点靠来源围栏（loopback）当唯一防线。单进程多人场景下必须能解析出 member；解析不出就拒，不能默认 owner。',
    requiresP0: true,
  },
  {
    id: 8,
    path: 'IM 入站伪造（直接打 webhook / 改渠道账号映射）',
    blockedBy: ['P2'],
    gapWhenMissing:
      '缺 P2 → 入站消息里的「发送者」被当成身份，谁都能冒充。缺 P1 时更糟：冒充者连工具都不用绕，直接就是那个人的工具面。',
    layer: '入站按 member.imAccounts 反查，不信任消息体：消息里的 sender 只用来匹配 imAccounts[channel]，匹配不上走 guest（kb.read 已被 deny）；匹配上以 member.roleId 为准。webhook 需签名校验，签名不过 → 403。',
    requiresP0: true,
  },
])

/**
 * 「只做其中两件」的完整缺口表。
 * 这张表存在的原因：三件套的文档很容易写成「我们做了三件」，
 * 但真实项目往往只落地两件。落地两件时到底漏哪条，必须在开工前讲清，
 * 否则上了线才发现某条路径一直是通的——而且要等到出事才知道。
 * 组合键是缺的那一件（『none』= 三件都做了）。
 */
export const PARTIAL_GAPS = Object.freeze({
  none: '三件都做：本表八条里，第 2–6 条全挡；第 1、7 条仍要靠 P0，第 8 条靠 P0 + P2。',
  P1: '缺工具白名单：第 3、5、6 条漏。最直接的是第 5 条——客户端持有全量表，改一行 JS 就能把隐藏组件塞回来；第 6 条的子 Agent 工具面等于宿主全局面。',
  P2: '缺绑定上限：第 2、3、4、6、8 条漏。最危险的是第 4 条——绑定退化成「默认值」，模型传一个别的域就查到了，这就是「绑定当默认值」的经典坑。',
  P3: '缺数据面命名空间：第 4 条漏。两个域共用一个集合时，改不改名都能读到对方的资料，P1/P2 只能管「调不调得到」，管不了「读出来的是谁的」。',
})

/** 三件套的 id 集合，供断言做穷举。 */
export const PARTIAL_KEYS = Object.freeze(['none', 'P1', 'P2', 'P3'])

/**
 * 给定「实际落地了哪几件」，算出还剩哪些路径是通的。
 * @param {string[]} implemented 已落地的件，元素 ∈ {'P1','P2','P3'}
 * @returns {{ open: number[], closed: number[], note: string }}
 */
export function residualRisk(implemented) {
  const have = new Set(Array.isArray(implemented) ? implemented : [])
  const open = []
  const closed = []
  for (const entry of BYPASS_PATHS) {
    if (entry.requiresP0) {
      // 需要 P0 的路径：三件套做得再全也不算挡住——这是本表最重要的一句话。
      open.push(entry.id)
      continue
    }
    const satisfied = entry.blockedBy.length > 0 && entry.blockedBy.every((layer) => have.has(layer))
    if (satisfied) closed.push(entry.id)
    else open.push(entry.id)
  }
  const missing = ['P1', 'P2', 'P3'].filter((layer) => !have.has(layer))
  return {
    open,
    closed,
    note:
      missing.length === 0
        ? '三件齐全；仍开的路径全部依赖 P0（服务端会话身份）。先做身份，再谈矩阵。'
        : `缺 ${missing.join(' / ')}：${missing.map((layer) => PARTIAL_GAPS[layer]).join(' ')}`,
  }
}
