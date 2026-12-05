/**
 * dsh-butler — 管家界面（浏览器半边）。
 *
 * 四张卡片，全部数据走宿主桥 `/api/dsh-butler/*`（契约见
 * `docs/交接.md` §9）：
 *
 *   1. 工单看板   POST /board      → attentionBudget / workOrders / degradedListing
 *   2. 模型路由   POST /policy     → decision（谁判断 / 谁执行）/ rules / inputs
 *   3. 审计流   POST /audit     → entries（core/audit.js 写下的 JSONL 尾部若干条）/ truncated
 *   4. 时钟便签   ——              → 纯本地：时间 + localStorage 便签
 *
 * 另有一层 React 挂件（走宿主 slot，不在 `#dsh-butler-root` 里）：
 *   - `conversation.hero.brand.mark`（single/root）→ 单色像素鲸鱼，注册即顶掉宿主默认的圆形品牌图标；
 *   - `shell.overlay`（list/root）→ 小组件层容器，八种小组件由下一阶段往这里填。
 * 这一层只用宿主给的 react，不 require 任何 @deepseek-ai/dsh-client-*，也不往 document.body 加节点。
 *
 * 三条硬约束（照契约 §5.4）：
 *   - 抬升不用阴影、不用毛玻璃模糊，分隔只用 1px 细线。
 *   - 圆角只用 5/6/7/8/9/12；字号只用 11/12/13/15/20；动效只有 background .15s 与 transform .2s。
 *   - 数据拿不到就写「数据源未接入：<原因>」，不填 0、不编数、不重排服务端已排好的序。
 *
 * 零定时轮询：数据只在「首屏 / SSE 帧 / 手动刷新 / 窗口回到可见 / 页内操作」这五处拉。
 * 时钟的秒针走 requestAnimationFrame（本地绘制），便签保存用 300ms debounce；除此之外没有定时器。
 */
window.__ModuleLoader__.load({
  id: 'dsh-butler',
  // 客户端半边的第一个参数在不同 loader 下不是同一种东西：老 loader 传的是 require 函数，
  // 宿主的 cordis-client-runner 直接把 React 本体当第一参数传；而 verify-layout-avoid.mjs
  // 会用 `captured.factory()` 完全无参调用。三种情形都得接住，且无参时不许抛。
  factory: (require) => {
    const req = typeof require === "function" ? require : null
    let React = null
    try {
      React = req ? req("react") : (require && typeof require.createElement === "function" ? require : null)
    } catch (error) {
      React = null
    }
    // 无 React 时 h 为 null：纯函数 placeCard / loadState 仍照常可用（verify 只调它们）。
    const h = React && typeof React.createElement === "function" ? React.createElement : null

    const ROOT_ID = 'dsh-butler-root'
    const STYLE_ID = 'dsh-butler-style'
    const KEY = 'dsh.butler.client.v1'
    const NOTES_KEY = 'dsh.butler.notes.v1'

    const MIN_W = 200
    const MIN_H = 120

    // 布局版本。凡改动 defaults() 里的几何，就必须加一：老用户 localStorage 里存着旧 w/h，
    // 读回来会盖掉新默认值，于是「卡片压住输入区」的 bug 在他们机器上依然在（实测过：
    // 存了 h=340/300 的浏览器，避让两头都放不下只能保持原位，看起来像没修）。
    // 版本不一致时保留开关/选择，几何一次性回到默认。
    //
    // 3 → 4（2026-11-13）：侧边栏与 hero 改成常驻隐藏，整个可用区从「三栏中的中栏」变成
    // 「整窗」。第 3 版存下的 ox/oy 是按中栏（x 从 280 起、宽 920）算的，放到整窗坐标系
    // 里就漂到屏幕中间、还会压住输入区 —— 必须让那批几何作废。
    //
    // 4 → 5：时钟的「便签模式」拆成独立的 notes 卡（一个组件只干一件事）。旧档里
    // clock + mode:'notes' 的那张会迁成 notes 卡，时钟自己回到默认几何。
    //
    // 5 → 6：卡片改成自由拖动，ox/oy 的语义从「距某个角的边距」变成「距 overlay 左上角的
    // 绝对偏移」。用户的卡因此能停在任意位置，右键菜单里那组「放到」四角随之拆掉。
    // 第 4、5 版存下的 anchor + ox/oy 还在同一套「整窗」坐标系里，所以不丢：loadState()
    // 把它们原样读进来，第一次量到视口时由 anchorToAbsolute() 换算成绝对坐标再落盘
    // （见 settleAnchors）。只有第 3 版及更早的坐标是中栏坐标系，照旧整批作废。
    const LAYOUT_REV = 6

    // 审计流：向端点要多少条、卡里最多铺多少条。两者都不大 —— 这是一块便签大小的卡，
    // 不是日志查看器；要更多就点刷新，端点自己也会把上限夹在 200。
    // 三档的本地常量。**只用来渲染下拉的选项与兜底读值**，不用来判定 ——
    // 判定在服务端的 gateFor，说明文案在 describeMode。这一份与
    // src/core/permission.js 的 PERMISSION_MODES 同集合（有断言逐字比对）。
    const PERMISSION_MODE_FALLBACK = ['full', 'normal', 'readonly']

    const AUDIT_LIMIT = 40
    const AUDIT_RENDER_LIMIT = 20
    // 渠道表最多列这么多行：一台机器上可能枚举出几十个模型，全列出来卡片就成了一张长名单。
    const CHANNEL_RENDER_LIMIT = 8

    // ── 语音朗读：常量（与宿主侧同名同值，改一边就得改另一边）─────────────
    //
    // 客户端只管「把这段字变成声音」：密钥与合成都在宿主进程里，浏览器这侧放不住密钥。
    const SPEECH_TEXT_MAX = 3000
    const SPEECH_INSTRUCTION_MAX = 200
    // 合成比只读快照慢得多，桥那 8 秒不够用；这一段自己带超时（AbortSignal.timeout）。
    const SPEECH_TIMEOUT_MS = 45000
    // 排队上限：用户要听的是「刚说过的这段」，攒一摞十几秒的音频只会越放越旧。
    const SPEECH_MAX_QUEUE = 4
    // 音色表：宿主那份拿不到时用这份兜底（名字与小米 MiMo 的发音人对齐）。
    const SPEECH_VOICES = [
      { value: '冰糖', label: '冰糖', summary: '活泼少女' },
      { value: '茉莉', label: '茉莉', summary: '知性女声' },
      { value: '苏打', label: '苏打', summary: '阳光少年' },
      { value: '白桦', label: '白桦', summary: '成熟男声' },
      { value: 'Mia', label: 'Mia', summary: 'Lively girl' },
      { value: 'Chloe', label: 'Chloe', summary: 'Witty Grace' },
      { value: 'Milo', label: 'Milo', summary: 'Sunny boy' },
      { value: 'Dean', label: 'Dean', summary: 'Steady Gentle' }
    ]
    const SPEECH_MODELS = ['mimo-v2.5-tts', 'mimo-v2.5-tts-voicedesign']
    const SPEECH_PROVIDERS = ['xiaomi', 'browser']
    // 语速与音量各给几档：连续滑块在设置页里既费地方又难对准，档位更好点。
    const SPEECH_RATES = [0.75, 1, 1.25, 1.5]
    const SPEECH_VOLUMES = [0.4, 0.7, 1]

    const CHAINS = [
      ['checkup', 'checkup 体检'],
      ['publish', 'publish 发布'],
      ['repo', 'repo 仓库'],
      ['team', 'team 团队'],
      ['constraint', 'constraint 约束'],
      ['sourcing', 'sourcing 取材'],
    ]

    function defaults() {
      return {
        // `enabled` 不再是开关，只是存档里的一个历史字段（见下面「为什么不再有开关」）。
        // 留着它是因为旧存档里写着 false，读档代码要能认出这个键而不报错。
        enabled: true,
        // 首页标题组、预览版角标、正文态的壳常驻隐藏（见 CHROME_HIDE），不再是一个开关。
        // 侧栏与工作区行不在此列 —— 它们是宿主的工作区切换与设置入口。
        // 插件卸载时整体还原，那是唯一该把宿主壳还回去的时刻。
        policy: { taskType: '', size: '' },
        // 灯柱不是小组件，是一条常驻细条：开关在设置里，位置固定在右下。
        // 默认打开：没有任务跑的时候它画静息态（低亮度空柱 + 一句 muted），
        // 用户一进界面就知道这条是干什么的，而不是等第一次有任务才凭空冒出来。
        lampbar: true,
        // 电视场景：管家界面要一屏铺开，所以第一次挂载时把宿主侧栏收起来。
        // 开关放在设置里（默认开）；用户自己仍随时能 ⌘B 打开，我们只切那一次。
        autoCollapseSidebar: true,
        widgets: [
          // board 原 h=340 会压住宿主输入区。输入区顶边实测会在 288–308 之间浮动（首屏有/无
          // 引导块时高度不同），故按最紧的 288 反算：可用高度 = 288 - 12(gap) - 16(oy) = 260，
          // 取 256 留余量 —— 顶部 16 起、到 272 收尾，最紧的情况下也不碰输入区。
          { key: 'board', anchor: 'tr', ox: 16, oy: 16, w: 360, h: 256 },
          { key: 'audit', anchor: 'bl', ox: 16, oy: 16, w: 320, h: 190 },
          { key: 'clock', anchor: 'tl', ox: 16, oy: 52, w: 240, h: 190 }
        ]
      }
    }

    const TITLES = {
      board: '工单看板',
      audit: '审计流',
      clock: '时钟'
    }

    // 五种小组件：三种常驻（board/audit/clock）+ 两种随加（dashboard/notes）。
    // `source` 是数据来源的桥端点，null = 纯本地。
    //
    // 「模型路由」不再是小组件（它的结论并进了工单卡底部那行「谁判断 / 谁执行」），
    // 「快捷操作」也不是小组件（那四颗按钮已拆，能力搬进设置页的「管家界面」），
    // 灯柱更不是小组件（设置里的开关控制一条常驻细条）。这三种都不是数据卡，
    // 做成可拖动的方块只会占地方。
    // 小组件类型表。**这张表就是设置页的类型清单**（`Object.keys(WIDGET_TYPES)`），
    // 所以加一个键等于同时「登记了能加这个组件」与「设置页列出它」。
    //
    // channels / kbadmin 是本轮开的位置：它们现在只有登记，没有画法（renderBody 不接，
    // 落到占位分支如实说「界面还没做」）。开位而不实现，是为了让后面做这两块的
    // 任务只改自己的渲染函数，不用回来动这张表 —— 这张表是并发冲突点。
    const WIDGET_TYPES = {
      board: { title: '工单看板', icon: 'board', source: 'board', styles: null },
      dashboard: { title: '仪表盘', icon: 'gauge', source: 'dashboard', styles: ['compact', 'detail'] },
      audit: { title: '审计流', icon: 'audit', source: 'audit', styles: ['compact', 'detail'] },
      clock: { title: '时钟', icon: 'clock', source: null, styles: ['digital', 'analog', 'electronic'] },
      notes: { title: '便签', icon: 'notes', source: null, styles: null },
      channels: { title: '渠道', icon: 'gauge', source: null, styles: null, pending: true },
      kbadmin: { title: '知识库', icon: 'policy', source: null, styles: null, pending: true }
    }

    // 默认实例的三个 key。loadState 只给这三个恢复几何，其余类型走 `extra` 通道。
    const DEFAULT_KEYS = ['board', 'audit', 'clock']

    const STYLE_LABELS = {
      compact: '紧凑',
      detail: '详细',
      digital: '数字',
      analog: '指针',
      electronic: '电子'
    }

    // 新加的小组件按这个顺序找空位：右上 → 右下 → 左下 → 左上，每格步进 24px。
    // 这张表只在「找空位」与「重排出厂位置」时当扫描顺序用，不再是卡片的位置语义。
    const ANCHOR_ORDER = ['tr', 'br', 'bl', 'tl']

    // 第 6 版起卡片存绝对坐标（ox/oy = 距 overlay 左上角）。但出厂默认位与「重排出厂位置」
    // 仍然按四角描述（右上/左下/左上），老存档里也还留着 anchor —— 所以这几个角只是
    // 「一次性落位提示」：第一次量到视口时由 settleAnchors() 换算成绝对坐标并落盘，
    // 之后再没有任何代码按角反算位置。右键菜单里那组「放到」已经拆掉了。
    const LEGACY_ANCHORS = ['tl', 'tr', 'bl', 'br']

    // 各类型新加时的出厂尺寸。默认四卡不从这里取（它们的尺寸在 defaults() 里，被 22 条
    // 几何断言钉死），只有用户点「＋」加出来的实例才用这张表。
    const SIZE_OF_TYPE = {
      board: { w: 360, h: 256 },
      dashboard: { w: 320, h: 220 },
      audit: { w: 320, h: 190 },
      clock: { w: 240, h: 190 },
      notes: { w: 260, h: 200 },
      // 两个预留位与 audit 同档：内容形态还没定，先给一个不挤的格子。
      channels: { w: 320, h: 190 },
      kbadmin: { w: 320, h: 190 }
    }

    function typeOfSpec(spec) {
      // 第三方注册的组件不在 WIDGET_TYPES 里，单独留一个 'external' 分支，
      // 否则它会被当成 board 画出来（那是编造，不是兜底）。
      if (spec.type === 'external') return 'external'
      return WIDGET_TYPES[spec.type] ? spec.type : (WIDGET_TYPES[spec.key] ? spec.key : 'board')
    }

    function titleOfSpec(spec) {
      const type = typeOfSpec(spec)
      if (type === 'external') {
        const id = textOf(spec.key).replace(/^ext-/, '')
        const entry = externalWidgets.get(id)
        return (entry && textOf(entry.name)) || '自定义小组件'
      }
      return WIDGET_TYPES[type] ? WIDGET_TYPES[type].title : TITLES[spec.key] || spec.key
    }

    /**
     * 工单状态 → 色块语义：
     * 用户真正要分的只有三件事 —— 等你了、在跑、结束了。11 个状态各配一个颜色
     * 只会让人在色卡前多花一秒，所以这里只回三档 + 一个「结束」。
     *
     * 映射不写死状态名，而是按前缀归类，新增状态时不用改这里：
     *   draft / reported            → 'waiting'（等你动手）
     *   confirmed / dispatched / running → 'active'（在跑）
     *   其余（closed / failed / cancelled / expired / abandoned / interrupted）→ 'ended'
     */
    function statusTone(status) {
      const value = textOf(status).toLowerCase()
      if (value === '') return ''
      if (value === 'draft' || value === 'reported') return 'waiting'
      if (value === 'confirmed' || value === 'dispatched' || value === 'running') return 'active'
      return 'ended'
    }

    // 把一个存下来的额外小组件复原成 spec。类型必须已注册，几何夹到下限，
    // 款式只在注册表声明的范围内接受 —— 不认识的类型直接丢掉，不猜。
    function restoreExtra(item, index) {
      if (!item || typeof item !== 'object') return null
      const type = textOf(item.type) || textOf(item.key)
      // 第三方组件的登记表活在 window 上、初始为空，所以「类型未注册就丢」对它们不适用；
      // 但登记还没回来时也先留着位置，等 registerWidget 之后自然画出来。
      if (type === 'external') {
        const extKey = textOf(item.key)
        if (!/^ext-/.test(extKey)) return null
        return {
          key: extKey,
          type: 'external',
          // '' 表示已经是绝对坐标（见 loadState 里的同款注释），一律原样收下。
          anchor: textOf(item.anchor) === ''
            ? ''
            : (LEGACY_ANCHORS.indexOf(textOf(item.anchor)) === -1 ? 'tr' : textOf(item.anchor)),
          ox: Number.isFinite(item.ox) ? item.ox : 16,
          oy: Number.isFinite(item.oy) ? item.oy : 16,
          w: Math.max(MIN_W, Number.isFinite(item.w) ? item.w : 280),
          h: Math.max(MIN_H, Number.isFinite(item.h) ? item.h : 180),
          style: ''
        }
      }
      if (!WIDGET_TYPES[type]) return null
      // 旧档里时钟卡可以带 mode:'notes'（那是便签还没拆出来时的合体卡）。
      // 现在一个组件只干一件事：这种条目按 notes 卡复原，几何照旧。
      const asNotes = type === 'clock' && item.mode === 'notes'
      const resolved = asNotes ? 'notes' : type
      const rawKey = textOf(item.key)
      const key = asNotes && /^clock(-\d+)?$/.test(rawKey)
        ? 'notes-1'
        : (rawKey || resolved + '-' + (index + 1))
      const styles = WIDGET_TYPES[resolved].styles
      const spec = {
        key,
        type: resolved,
        anchor: item.anchor === '' ? '' : (LEGACY_ANCHORS.includes(item.anchor) ? item.anchor : 'tr'),
        ox: Number.isFinite(item.ox) ? Math.max(0, item.ox) : 16,
        oy: Number.isFinite(item.oy) ? Math.max(0, item.oy) : 16,
        w: Number.isFinite(item.w) ? Math.max(MIN_W, item.w) : 300,
        h: Number.isFinite(item.h) ? Math.max(MIN_H, item.h) : 200,
        style: styles && styles.includes(item.style) ? item.style : (styles ? styles[0] : '')
      }
      return spec
    }

    function loadState() {
      // 没有任何存档时也要把三條新通道补齐：state.hidden / state.extra 被 visibleSpecs() 直接
      // 读，缺了会在首屏抛 "cannot read indexOf of undefined"。所以 base 本身就要是完整的。
      const base = defaults()
      base.extra = []
      base.hidden = []
      try {
        const raw = localStorage.getItem(KEY)
        if (!raw) return base
        const parsed = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object') return base
        const saved = new Map()
        if (Array.isArray(parsed.widgets)) {
          for (const item of parsed.widgets) {
            if (!item || typeof item.key !== 'string') continue
            if (!base.widgets.some((spec) => spec.key === item.key)) continue
            saved.set(item.key, item)
          }
        }
        const policy = parsed.policy && typeof parsed.policy === 'object' ? parsed.policy : {}
        // 几何能不能沿用，取决于存档那套坐标是不是同一个坐标系，不是版本号相等。
        // 第 4 版起都是「整窗」坐标：4、5、6 之间 ox/oy 指的仍是同一块屏幕，
        // 5 → 6 只是把「距某个角的边距」重解释成「距左上角的偏移」—— 这件事由
        // settleAnchors() 拿真实视口换算一次完成，换完用户看见的还是原地那块。
        // 所以 4/5 的几何必须读进来，不能像 3 → 4 那样整批作废（那条才是有理由的：
        // 第 3 版按中栏算，坐标系本身变了）。没有 layoutRev（第 3 版及更早）与 3
        // 一律走默认几何。
        const savedRev = Number(parsed.layoutRev)
        const sameLayout = savedRev === LAYOUT_REV
        const keepGeometry = sameLayout || savedRev === 4 || savedRev === 5
        // 旧档里的「时钟 / 便签」合体卡：clock 带 mode:'notes'。便签已经拆成独立组件，
        // 这种条目迁成一张 notes 额外卡 —— 同一版布局内几何照抄（用户看见的还是原地那块），
        // 跨版本就按新坐标系的出厂位放。时钟自己回到时间卡，位置与款式偏好照旧。
        const mergedNotes = saved.get('clock') && saved.get('clock').mode === 'notes' ? saved.get('clock') : null
        if (mergedNotes) saved.delete('clock')
        // 额外小组件（用户自己加的）单独一条通道：它们不进 `widgets`，因为
        // scripts/verify/verify-layout-avoid.mjs 会遍历 widgets 逐张断言不压输入区，
        // 而新加组件的落位是用户定的、不该被那 22 条断言绑架。
        const extra = []
        if (Array.isArray(parsed.extra)) {
          for (let index = 0; index < parsed.extra.length; index += 1) {
            const spec = restoreExtra(parsed.extra[index], index)
            if (spec) extra.push(spec)
          }
        }
        if (mergedNotes) {
          const taken = new Set(extra.map((spec) => spec.key))
          let notesKey = 'notes-1'
          let suffix = 2
          while (taken.has(notesKey)) {
            notesKey = 'notes-' + suffix
            suffix += 1
          }
          const box = keepGeometry ? mergedNotes : {}
          extra.push({
            key: notesKey,
            type: 'notes',
            anchor: ['tl', 'tr', 'bl', 'br'].includes(box.anchor) ? box.anchor : 'tl',
            ox: Number.isFinite(box.ox) ? Math.max(0, box.ox) : 16,
            oy: Number.isFinite(box.oy) ? Math.max(0, box.oy) : 52,
            w: Number.isFinite(box.w) ? Math.max(MIN_W, box.w) : SIZE_OF_TYPE.notes.w,
            h: Number.isFinite(box.h) ? Math.max(MIN_H, box.h) : SIZE_OF_TYPE.notes.h,
            style: ''
          })
        }
        // 关掉的组件只记 key（不记款式与几何，重新打开时用默认值）。
        //
        // 自愈：默认三键（board / audit / clock）一律不许留在 hidden 里 ——
        // 三张默认卡同时被记成「关掉」时界面只剩灯柱，等于插件没装。
        // 脏存档来自老版本，跨版本被原样读回。自愈放在读这一侧，不另写迁移：
        // 不要版本号、不新增存储，下次 persist() 存盘时脏键自然消失。
        // 完整机理：docs/决定/客户端踩过的坑.md 二
        const hidden = new Set()
        if (Array.isArray(parsed.hidden)) {
          for (const item of parsed.hidden) {
            if (typeof item !== 'string' || item === '') continue
            if (DEFAULT_KEYS.indexOf(item) !== -1) continue
            hidden.add(item)
          }
        }
        return {
          // 管家界面没有「关掉」这个状态：插件在，界面就在（见 applyChrome 上方注释）。
          enabled: true,
          lampbar: parsed.lampbar === true,
          // 缺键视为开：老存档里没有这一格，用户升级后也该享受「一屏铺开」。
          autoCollapseSidebar: parsed.autoCollapseSidebar !== false,
          policy: {
            taskType: typeof policy.taskType === 'string' ? policy.taskType : '',
            size: ['小', '中', '大'].includes(policy.size) ? policy.size : ''
          },
          widgets: base.widgets.map((spec) => {
            const item = saved.get(spec.key)
            if (!item) return spec
            // 款式只在注册表声明过的范围内接受（clock 是 digital/analog/electronic）。
            const styles = stylesOf(spec)
            const style = styles !== null && styles.includes(item.style) ? item.style : ''
            // 坐标系变了（第 3 版及更早）：几何回到默认，但款式是用户偏好，照旧保留。
            if (!keepGeometry) return { ...spec, ...(style ? { style } : {}) }
            return {
              ...spec,
              // '' = 这一格已经换算成绝对坐标了（settleAnchors 换算完就把 anchor 清空并落盘）。
              // 必须原样保留：退回默认角会被当成「还没换算」，下次再翻一遍就翻到屏幕外。
              anchor: item.anchor === '' ? '' : (LEGACY_ANCHORS.includes(item.anchor) ? item.anchor : spec.anchor),
              ox: Number.isFinite(item.ox) ? Math.max(0, item.ox) : spec.ox,
              oy: Number.isFinite(item.oy) ? Math.max(0, item.oy) : spec.oy,
              w: Number.isFinite(item.w) ? Math.max(MIN_W, item.w) : spec.w,
              h: Number.isFinite(item.h) ? Math.max(MIN_H, item.h) : spec.h,
              ...(style ? { style } : {})
            }
          }),
          extra,
          hidden: [...hidden]
        }
      } catch (error) {
        return base
      }
    }

    let state = loadState()
    // 面板开合只是「这一趟打开着没有」，不是用户偏好：不进 defaults()、不进 persist()、
    // 不进 loadState()。写进存档就成了「上次开着，这次强制打开」，而它盖的是主界面。
    state.butlerHome = false

    function persist() {
      try {
        localStorage.setItem(KEY, JSON.stringify({
          layoutRev: LAYOUT_REV,
          // 不再写 enabled：界面常驻，没有「关掉」这个状态。旧存档里残留的 false 由
          // loadState 的 `enabled: true` 覆盖掉，存盘后自然消失。
          lampbar: state.lampbar === true,
          autoCollapseSidebar: state.autoCollapseSidebar !== false,
          policy: state.policy,
          widgets: state.widgets.map((spec) => ({
            key: spec.key,
            anchor: spec.anchor,
            ox: spec.ox,
            oy: spec.oy,
            w: spec.w,
            h: spec.h,
            // 款式（数字/指针/电子）是用户偏好，必须跟着存 —— 早先漏了这一格，
            // 真机上表现为「选了指针，刷新又回数字」。
            style: typeof spec.style === 'string' ? spec.style : ''
          })),
          // 用户自己加的小组件与关掉的小组件各走一条通道，几何语义与默认四卡无关。
          extra: state.extra.map((spec) => ({
            key: spec.key,
            type: spec.type,
            anchor: spec.anchor,
            ox: spec.ox,
            oy: spec.oy,
            w: spec.w,
            h: spec.h,
            style: spec.style || ''
          })),
          hidden: [...state.hidden]
        }))
      } catch (error) {
        /* 存储满或被禁用时静默：界面照常，只是下次启动回到默认布局 */
      }
    }

    function loadNotes() {
      try {
        const raw = localStorage.getItem(NOTES_KEY)
        return typeof raw === 'string' ? raw : ''
      } catch (error) {
        return ''
      }
    }

    function saveNotes(text) {
      try {
        localStorage.setItem(NOTES_KEY, text)
      } catch (error) {
        /* 同上 */
      }
    }

    /**
     * token 声明层。
     *
     * 宿主从不定义 `--dsh-*`，只写 `var(--dsh-x, 兜底)` 会永远取兜底。
     * 所以这里在本插件作用域内声明一层 `--dsh-* → --dsw-*` 映射：
     * 宿主有对应语义色时跟随宿主（`body[data-ds-dark-theme]` 一换，变量自己变，
     * 所以本文件不写任何明暗判断），宿主没有时落回暗色档兜底值。
     *
     * 两个派生色也不用写死：
     *   --dsh-accent-strong 按钮填充底 = 强调色 32% 混应用底（color-mix，随明暗自动收敛）；
     *   --dsh-focus 焦点环 = 宿主 --dsw-focus-ring-color 实测是 transparent，退回强调色。
     */
    const CSS = [
      '.dbutler-root{position:fixed;pointer-events:none;z-index:40;',
      // 灰阶只从一个基色派生：层级差靠叠白/叠黑，不用一百个常量。这里是这个意思：
      // 宿主给了 --dsw-* 就用宿主的；没给（非宿主环境、或宿主改名）就在一个基色上
      // 按 +8 亮度一档往上叠，改主题只改 --dsh-ink 一个值。
      '--dsh-ink:var(--dsw-alias-bg-base,#171717);',
      '--dsh-bg-base:var(--dsw-alias-bg-base,var(--dsh-ink));',
      '--dsh-bg-card:var(--dsw-alias-bg-layer-1,color-mix(in srgb,var(--dsh-ink) 88%,#ffffff));',
      '--dsh-bg-sunken:var(--dsw-alias-bg-layer-2,color-mix(in srgb,var(--dsh-ink) 76%,#ffffff));',
      '--dsh-border:var(--dsw-alias-border-l2,color-mix(in srgb,var(--dsh-ink) 76%,#ffffff));',
      '--dsh-bg-hover:var(--dsw-alias-interactive-bg-hover,color-mix(in srgb,var(--dsh-ink) 64%,#ffffff));',
      '--dsh-accent:var(--dsw-alias-state-business-primary,#76e1f2);',
      '--dsh-accent-strong:color-mix(in srgb,var(--dsw-alias-state-business-primary,#76e1f2) 32%,var(--dsw-alias-bg-base,#171717));',
      '--dsh-text:var(--dsw-alias-label-primary,#e4f0fe);',
      '--dsh-text-muted:var(--dsw-alias-label-tertiary,#8494b0);',
      '--dsh-radius-sm:var(--dsw-radius-sm,8px);',
      '--dsh-radius-md:var(--dsw-radius-md,12px);',
      // 本布局只用 5/6/9 三档圆角（卡片 9px 在宿主没有对应档，直接写字面值）；
      // 8px / 12px 两档没有落点，仍然声明着，将来加面时可直接跟随宿主的 --dsw-radius-*。
      '--dsh-focus:var(--dsw-alias-state-business-primary,#ad7200);',
      '--dsh-font-11:11px;--dsh-font-12:12px;--dsh-font-13:13px;--dsh-font-15:15px;--dsh-font-17:17px;--dsh-font-20:20px;',
      // 间距只有四档：卡片与灯柱里所有 padding / gap 都从 --dsh-sp-* 取，不写字面值。
      // 字号只有 11/12/13/15/17（20 是时钟那张卡的数字，单独一档）。
      '--dsh-sp-1:8px;--dsh-sp-2:12px;--dsh-sp-3:16px;--dsh-sp-4:20px;',
      // 层级靠填充透明度，不自己发明灰阶：照苹果 systemFill 的 9.8 / 7.8 / 4.7 / 2.75，
      // 叠的是文字色，所以明暗两套自动成立（深色叠白、浅色叠黑）。
      '--dsh-fill-1:color-mix(in srgb,var(--dsh-text) 9.8%,transparent);',
      '--dsh-fill-2:color-mix(in srgb,var(--dsh-text) 7.8%,transparent);',
      '--dsh-fill-3:color-mix(in srgb,var(--dsh-text) 4.7%,transparent);',
      '--dsh-fill-4:color-mix(in srgb,var(--dsh-text) 2.75%,transparent);',
      '--dsh-line:color-mix(in srgb,var(--dsh-text) 14%,transparent);',
      '--dsh-line-strong:color-mix(in srgb,var(--dsh-text) 22%,transparent);',
      // 1px 高光内边：本仓零投影（有断言），用一条 1px 亮度渐层代替 inset 高光。
      '--dsh-rim:linear-gradient(to bottom,color-mix(in srgb,var(--dsh-text) 8%,transparent),transparent 1px);',
      '--dsh-fg-soft:var(--dsw-alias-label-secondary,#b6c2d2);',
      '--dsh-danger:var(--dsw-alias-state-error-primary,#e5756a);',
      '--dsh-danger-soft:color-mix(in srgb,var(--dsh-danger) 14%,transparent);',
      '--dsh-accent-fg:var(--dsw-alias-label-primary-inverted,#101010);',
      // 时钟与备忘录用苹果两套系统色，不跟宿主的 --dsh-accent（那是 DSH 的青，不是闹钟橙）。
      // 写 oklch 是为了明暗两侧落在同一感知亮度上：闹钟橙 #FF9500、备忘录黄 #FCB827 各一条。
      '--dbw-clock-accent:oklch(0.7652 0.1752 62.57);',
      '--dbw-notes-accent:oklch(0.8248 0.1622 80.06);',
      // 盘面与便签纸面各一组「纸／墨」，默认取亮色一侧，深色在下面一条选择器里整组换掉。
      '--dbw-clock-dial:oklch(0.9626 0.0066 286.27);',
      '--dbw-notes-ink:oklch(0.3904 0.0000 89.88);',
      'font-family:var(--dsw-font-family,-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif);',
      'font-size:var(--dsh-font-13,13px);line-height:1.55;color:var(--dsh-text);}',
      // 明暗跟宿主走：ThemePresenter 把结果写在 body 上，所以不用问服务、也不用媒体查询。
      // 只换随明暗自调的两个「纸与墨」；两个强调色明暗同值，不再重复声明。
      'body[data-ds-dark-theme] .dbutler-root{',
      '--dbw-clock-dial:oklch(0.2273 0.0038 286.09);',
      '--dbw-notes-ink:oklch(0.8945 0.0000 89.88);}',
      '.dbutler-card{position:absolute;box-sizing:border-box;pointer-events:auto;display:flex;flex-direction:column;',
      'border:1px solid var(--dsh-line);border-radius:12px;background:var(--dsh-bg-card);overflow:hidden;}',
      // 卡面一层 1px 顶部高光（本仓零投影，见 --dsh-rim）。
      '.dbutler-card::before{content:"";position:absolute;inset:0;border-radius:inherit;',
      'background:var(--dsh-rim);pointer-events:none;}',
      // 抓取条：贴在卡顶 12px、透明。卡片不再有头，所有调整动作走右键菜单。
      '.dbutler-grip{position:absolute;top:0;left:0;right:0;height:12px;cursor:grab;z-index:2;',
      'pointer-events:auto;}',
      '.dbutler-grip:active{cursor:grabbing;}',
      '.dbutler-btn{font-size:var(--dsh-font-11,11px);padding:2px 8px;border-radius:5px;',
      'border:1px solid var(--dsh-border);background:transparent;color:var(--dsh-text-muted);',
      'cursor:pointer;transition:background .15s;}',
      '.dbutler-btn:hover{background:var(--dsh-bg-hover);color:var(--dsh-text);}',
      '.dbutler-btn[data-tone="accent"]{background:var(--dsh-accent-strong);',
      'border-color:var(--dsh-accent-strong);color:var(--dsh-text);}',
      // 行内二次确认（看板「取消」）：第一次点只换字并转警示色，再点才真动手。
      '.dbutler-btn[data-armed="true"]{border-color:var(--dsh-danger);color:var(--dsh-danger);}',
      '.dbutler-body{flex:1;padding:10px 12px;overflow:auto;font-size:var(--dsh-font-12,12px);}',
      '.dbutler-muted{color:var(--dsh-text-muted);font-size:var(--dsh-font-11,11px);line-height:1.6;}',
      // deny 的那张卡：整块降亮度 + 不吃指针事件，原因那一行除外（它要能被选中、被读屏读到）。
      //
      // 用 opacity 而不是灰度滤镜：filter 会新建一个合成层，而这一层位于宿主的
      // overlay 里，跟拖拽/重排叠在一起时会明显掉帧（实测过）。opacity 只走合成。
      '.dbutler-card[data-disabled="true"]{opacity:.72;}',
      '.dbutler-card[data-disabled="true"] .dbutler-body{pointer-events:none;}',
      '.dbutler-card[data-disabled="true"] .dbutler-denied-note{pointer-events:auto;user-select:text;}',
      '.dbutler-denied-note{padding:6px 8px;border-radius:6px;border:1px solid var(--dsh-border);',
      'background:var(--dsh-bg-sunken);color:var(--dsh-text-muted);',
      'font-size:var(--dsh-font-11,11px);line-height:1.6;}',
      '.dbutler-note{margin-top:8px;padding:6px 8px;border-radius:6px;border:1px solid var(--dsh-border);',
      'background:var(--dsh-bg-sunken);color:var(--dsh-text-muted);',
      'font-size:var(--dsh-font-11,11px);line-height:1.6;}',
      '.dbutler-lead{font-size:var(--dsh-font-13,13px);line-height:1.5;color:var(--dsh-text);}',
      '.dbutler-lead[data-tone="accent"]{color:var(--dsh-accent);}',
      '.dbutler-sub{margin-top:4px;color:var(--dsh-text-muted);font-size:var(--dsh-font-11,11px);line-height:1.6;}',
      '.dbutler-list{margin-top:8px;display:flex;flex-direction:column;gap:2px;}',
      '.dbutler-item{display:flex;gap:7px;padding:6px 7px;border-radius:6px;transition:background .15s;}',
      '.dbutler-item:hover{background:var(--dsh-bg-hover);}',
      '.dbutler-dot{flex:none;width:6px;height:6px;margin-top:6px;border-radius:5px;',
      'background:var(--dsh-text-muted);}',
      '.dbutler-dot[data-attention="blocked"]{background:var(--dsh-accent);}',
      '.dbutler-dot[data-attention="done"]{background:var(--dsh-accent-strong);}',
      // 审计流的点：放行用静音色、拒绝用主色（和看板里 blocked 同色，都是「要你看一眼」）。
      '.dbutler-dot[data-decision="allowed"]{background:var(--dsh-accent-strong);}',
      '.dbutler-dot[data-decision="denied"]{background:var(--dsh-accent);}',
      // 状态三档：等你（亮）/ 在跑（半透）/ 结束（静音）。不按 11 个状态各配一色。
      '.dbutler-dot[data-tone="waiting"]{background:var(--dsh-accent);}',
      '.dbutler-dot[data-tone="active"]{background:color-mix(in srgb,var(--dsh-accent) 55%,transparent);}',
      '.dbutler-dot[data-tone="ended"]{background:var(--dsh-text-muted);}',
      // 事件通道角标：卡右上角一颗 8px 圆点，平时完全透明，断线时才亮。
      // 用 opacity 而不是 display，两态之间就没有布局跳变。
      // 让开顶部那 12px 抓取条：压在抓取条上的话既点不到也悬停不到，标题提示就没了。
      '.dbutler-dot[data-event-badge]{position:absolute;top:14px;right:10px;margin:0;',
      'width:8px;height:8px;border-radius:5px;background:var(--dsh-danger);opacity:0;}',
      '.dbutler-dot[data-down="true"]{opacity:1;}',
      // 展开后的行：摘要与目标不再省略号截断（详情里已经有整句，行上这处跟着放开）。
      '.dbutler-item[data-open="true"]{background:var(--dsh-fill-4);}',
      '.dbutler-item[data-open="true"] .dbutler-item-digest,',
      '.dbutler-item[data-open="true"] .dbutler-item-goal{white-space:normal;}',
      '.dbutler-item-main{flex:1;min-width:0;}',
      // 行尾按钮：详情/收起 + 按状态给的一到两颗推进键，右对齐、换行也不挤出卡片。
      // 看板行上的这排按钮必须常驻可见：推进键是这张卡的主操作，不能藏到悬停里。
      '.dbutler-item-actions{display:flex;gap:4px;justify-content:flex-end;flex-wrap:wrap;margin-top:6px;}',
      '.dbutler-item-actions .dbutler-btn:disabled{opacity:.5;cursor:default;}',
      // 卡底「下一张」动作区：动作条与行尾那排共用 .dbutler-item-actions 的排布，
      // 这里只补一条上边线，把「下一张」和上面的工单列表分开。
      '.dbutler-foot{margin-top:8px;padding-top:8px;border-top:1px solid var(--dsh-line);}',
      // 展开后的详情：字段表自己带间距，和行尾按钮分开。
      '.dbutler-detail{margin-top:6px;}',
      // 推进失败的红字留在那一行里：不用 alert 打断，也不静默吞掉服务的理由。
      '.dbutler-item-error{margin-top:5px;color:var(--dsh-danger);font-size:var(--dsh-font-11,11px);line-height:1.5;}',
      // 没红字的时候这块不占位（只在失败后才有内容）。
      '.dbutler-item-error:empty{display:none;}',
      '.dbutler-item-title{font-size:var(--dsh-font-13,13px);line-height:1.45;}',
      '.dbutler-item-digest{color:var(--dsh-text-muted);font-size:var(--dsh-font-12,12px);',
      'line-height:1.55;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.dbutler-item-goal{color:var(--dsh-text-muted);font-size:var(--dsh-font-11,11px);',
      'line-height:1.5;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.dbutler-chips{display:flex;gap:5px;flex-wrap:wrap;margin-top:5px;}',
      '.dbutler-chip{font-size:var(--dsh-font-11,11px);padding:1px 6px;border-radius:5px;',
      'border:1px solid var(--dsh-border);color:var(--dsh-text-muted);}',
      '.dbutler-chip[data-tone="accent"]{border-color:var(--dsh-accent);color:var(--dsh-accent);}',
      '.dbutler-chip[data-tone="strong"]{border-color:var(--dsh-accent-strong);color:var(--dsh-accent-strong);}',
      '.dbutler-kv{display:flex;align-items:baseline;justify-content:space-between;gap:12px;padding:3px 0;',
      'border-bottom:1px solid var(--dsh-border);}',
      '.dbutler-kv:last-child{border-bottom:0;}',
      '.dbutler-kv-k{color:var(--dsh-text-muted);font-size:var(--dsh-font-11,11px);}',
      '.dbutler-kv-v{font-size:var(--dsh-font-12,12px);text-align:right;}',
      '.dbutler-section{margin:10px 0 4px;font-size:var(--dsh-font-11,11px);letter-spacing:.08em;',
      'color:var(--dsh-text-muted);}',
      '.dbutler-rule{display:flex;gap:8px;padding:2px 0;font-size:var(--dsh-font-11,11px);',
      'color:var(--dsh-text-muted);}',
      '.dbutler-rule[data-hit="true"]{color:var(--dsh-accent);}',
      '.dbutler-rule-code{flex:none;width:24px;font-size:var(--dsh-font-11,11px);}',
      '.dbutler-rule-when{flex:1;min-width:0;}',
      // 便签：textarea 铺满、透明底、聚焦只在内部画 1px（父层伪元素，不加外框、不跳版）。
      '.dbw-note{position:relative;flex:1;min-width:0;min-height:0;}',
      '.dbutler-notes{display:block;box-sizing:border-box;width:100%;height:100%;margin:0;',
      // 便签是「一整张纸」：四边留白压到 4.2/7cqmin，字号吃双向约束（窄卡按宽、扁卡按高），
      // 备忘录用自家墨色，不跟卡片的 --dsh-text。
      'padding:4.2cqmin 4.6cqw 7cqmin 4.6cqw;border:0;background:transparent;color:var(--dbw-notes-ink);',
      'font-family:inherit;font-size:min(6.2cqw,5cqmin);line-height:1.52;letter-spacing:.008em;',
      'resize:none;outline:none;overflow-y:auto;caret-color:var(--dbw-notes-accent);appearance:none;}',
      '.dbutler-notes::placeholder{color:var(--dsh-text-muted);opacity:.78;letter-spacing:.04em;}',
      '.dbw-note::after{content:"";position:absolute;inset:0;border:1px solid transparent;',
      'border-radius:inherit;pointer-events:none;transition:border-color .15s;}',
      '.dbw-note:focus-within::after{border-color:var(--dbw-notes-accent);}',
      // 便签的聚焦描边自己画，不要再叠宿主那圈 3px 焦点环。
      '.dbutler-root .dbutler-notes:focus-visible{outline:none;}',
      '.dbutler-notes::-webkit-scrollbar{width:3px;}',
      '.dbutler-notes::-webkit-scrollbar-track{background:transparent;}',
      '.dbutler-notes::-webkit-scrollbar-thumb{background:var(--dsh-line);border-radius:3px;}',
      '.dbutler-notes::selection{background:var(--dsh-fill-1);}',
      '.dbw-count{position:absolute;right:4.6cqw;bottom:4cqmin;font-size:min(5cqw,3.6cqmin);font-weight:500;',
      'letter-spacing:.09em;color:var(--dbw-notes-accent);font-variant-numeric:tabular-nums;line-height:1;',
      'pointer-events:none;opacity:.72;}',
      '.dbw-note[data-has-text="true"] .dbw-count{opacity:1;}',
      '.dbw-note[data-has-text="false"] .dbw-count{opacity:0;}',
      // 缩放角不常驻：悬停或键盘聚焦时才浮出来，平时不占视觉。
      '.dbutler-resize{position:absolute;right:0;bottom:0;width:14px;height:14px;cursor:nwse-resize;',
      'opacity:0;transition:opacity .15s;}',
      '.dbutler-card:hover .dbutler-resize,.dbutler-card:focus-within .dbutler-resize{opacity:1;}',
      '.dbutler-root :focus-visible{outline:2px solid var(--dsh-focus);outline-offset:2px;}',
      // ── 图标与右键菜单 ──────────────────────────────────────────────────
      // 图标一律内联 svg + stroke=currentColor：不引外部资源，颜色跟着文字走。
      '.dbutler-icon{display:block;flex:none;width:14px;height:14px;color:currentColor;}',
      // 菜单是 root 里的单例，不在任何一张卡里：卡片可以被裁切，菜单不能被裁切。
      '.dbutler-menu{position:absolute;z-index:3;box-sizing:border-box;padding:5px;min-width:180px;',
      'border:1px solid var(--dsh-line);border-radius:9px;background:var(--dsh-bg-card);',
      'pointer-events:auto;}',
      '.dbutler-menu-item{display:flex;align-items:center;gap:8px;box-sizing:border-box;width:100%;',
      'height:30px;padding:0 8px;border:0;border-radius:6px;background:transparent;',
      'color:var(--dsh-text);font-family:inherit;font-size:var(--dsh-font-12,12px);',
      'text-align:left;cursor:pointer;transition:background .15s;}',
      '.dbutler-menu-item:hover{background:var(--dsh-bg-hover);}',
      '.dbutler-menu-item[data-tone="danger"]{color:var(--dsh-danger);}',
      // 当前生效的那一项：左侧一点强调色细条，行尾一个勾。
      '.dbutler-menu-item[aria-checked="true"]{color:var(--dsh-accent);}',
      '.dbutler-menu-item .dbutler-icon{margin-left:auto;}',
      '.dbutler-menu-sep{height:1px;margin:5px 6px;background:var(--dsh-line);}',
      '.dbutler-menu-label{padding:4px 8px 3px;color:var(--dsh-text-muted);',
      'font-size:var(--dsh-font-11,11px);letter-spacing:.08em;}',
      // ── 灯柱 ────────────────────────────────────────────────────────────
      // 不是小组件，是一条常驻细条：贴在输入条正下方的空白处，横着排，最高 34px。
      // 两语义靠明度区分：语音态用强调色（浅），任务态用强调色掺应用底（深）。
      '.dbutler-strip{position:absolute;left:16px;right:16px;bottom:12px;height:34px;',
      'display:flex;align-items:flex-end;gap:3px;pointer-events:none;}',
      '.dbutler-lamp{display:flex;align-items:flex-end;gap:4px;height:100%;min-height:0;flex:1 1 auto;',
      'overflow:hidden;}',
      '.dbutler-lamp-col{flex:1 1 0;min-width:5px;max-width:14px;display:flex;flex-direction:column;',
      'justify-content:flex-end;align-items:center;gap:2px;height:100%;}',
      '.dbutler-lamp-bar{width:100%;border-radius:3px;min-height:3px;',
      'background:var(--dsh-accent);transition:height .15s;}',
      '.dbutler-lamp[data-mode="task"] .dbutler-lamp-bar{background:var(--dsh-accent-strong);}',
      // 静息态：没有任务跑的时候不藏整条，画一排低亮度空柱 + 一条底线 + 一句 muted。
      //
      // 早先这里画的是「24 根 height:3px、opacity:.22」的空柱，理由是"存在感刚好"。
      // 真机上那是错的：2 倍屏下 3px 只有 6 个物理像素、再乘 .22 亮度，落在深色底上
      // 实测亮度差不到 5 级（背景 42、柱 60 上下），肉眼等于没有 —— 用户反馈的
      // 「灯柱显示不出来」就是这么来的，不是没画，是画了看不见。
      // 改成「低亮度但有形」的刻度带：柱高 ≥6px、亮度 ≥.35，底下垫一条 1px 底线
      // 把整排柱串成一条刻度带。仍然只有语音/任务真起时的几分之一亮，不会喧宾夺主。
      // 静息态排版：居中 + 不给整条画底线。
      //
      // 早先是 column + align-items:stretch，而整条又是 left:16px/right:16px 的满宽盒子，
      // 于是「正在看有没有任务在跑…」那句话和一排空柱全挤在左端贴着边；
      // 同一个规则里还给了 .dbutler-lamp 一条 border-bottom，满宽贯穿 → 用户原话
      // 「贴着边，不美观，且有一条明显的线」。两处一起改成居中、且只给柱排垫一条短分隔。
      '.dbutler-strip[data-resting="true"]{flex-direction:column;align-items:center;',
      'justify-content:flex-end;gap:4px;}',
      // 这里必须用 0 1 auto 而不是 0 0 14px。
      //
      // 第一版修静息态贴边时只改了外层 align-items:center，看起来"居中了"，
      // 实际居中的是这 14px 宽的盒子本身 —— 盒子在通栏容器里仍然贴最左，
      // 而 24 根柱需要 24×5 + 23×4 = 212px，多出来的部分被 overflow:hidden 裁掉，
      // 用户只看到前两根柱子挤在最左边。改对的位置是宽度约束，不是对齐方式。
      '.dbutler-strip[data-resting="true"] .dbutler-lamp{flex:0 1 auto;align-items:flex-end;',
      'justify-content:center;padding-bottom:1px;}',
      '.dbutler-strip[data-resting="true"] .dbutler-lamp-bar{background:var(--dsh-text-muted);opacity:.35;}',
      '.dbutler-strip[data-resting="true"] .dbutler-muted{font-size:var(--dsh-font-11,11px);',
      'line-height:1;padding-left:2px;}',
      '.dbutler-lamp-name{font-size:9px;color:var(--dsh-text-muted);',
      'max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      // ── 时钟三款 + 便签 ─────────────────────────────────────────────────
      //
      // 卡身是唯一的尺寸容器：内容只认 cqmin / cqw，240×190 与 360×256 用同一套数。
      // 三款共用一个 .dbw-face 骨架，切换款式时只换里面的内容。
      '.dbutler-body[data-chrome="clock"],.dbutler-body[data-chrome="note"]{position:relative;',
      'display:flex;padding:0;overflow:hidden;container-type:size;}',
      '.dbw-face{flex:1;min-width:0;min-height:0;box-sizing:border-box;display:flex;}',
      // 指针款：盘面直径按短边收敛（min 的双向约束），圆盘居中，日期排在盘下方。
      // 日期不再压在盘面中间：真机上时针分针正好从「周六 / 11月14日」上穿过去，
      // 两条白线把字切得读不清。改成盘面让出底部一条，日期排在盘下方（Apple Watch 的排法）。
      '.dbw-analog{--dbw-pad:3cqmin;--dbw-date-h:9cqmin;',
      '--dbw-dial:min(calc(100cqw - 2*var(--dbw-pad)),',
      'calc(100cqh - 2*var(--dbw-pad) - var(--dbw-date-h)));',
      'flex-direction:column;align-items:center;justify-content:center;gap:1.4cqmin;}',
      '.dbw-dial-wrap{position:relative;width:var(--dbw-dial);aspect-ratio:1/1;flex:none;}',
      '.dbw-dial-svg{display:block;width:100%;height:100%;overflow:visible;}',
      '.dbw-dial{fill:var(--dbw-clock-dial);}',
      // 平色盘面 + 一条 1px 边线：边线用 --dsh-line-strong（文字色 22%），
      // 比盘面亮一点但不抢眼；SVG 默认不改 stroke 就是 none，所以颜色必须显式给。
      '.dbw-rim{fill:none;stroke:var(--dsh-line-strong);stroke-width:1;vector-effect:non-scaling-stroke;}',
      // 60 格刻度的两个档：整点（每 5 格）粗一倍、亮一倍；分钟格退到背景里只作密度。
      // 内外径的差在 JS 里定（整点 5.67、分钟 2.21），CSS 只管粗细与明度 —— 两档加起来是 60 格。
      // 粗细 1.5 / .6 与 usdz 实测宽 0.029 / 0.012（×54.054 → 1.57 / 0.65）对齐，别再调。
      '.dbw-tick-major{stroke:var(--dsh-text);stroke-width:1.5;stroke-linecap:round;opacity:1;}',
      '.dbw-tick-minor{stroke:var(--dsh-text-muted);stroke-width:.6;stroke-linecap:round;opacity:.42;}',
      // 三针三档：时针最短最粗、分针居中、秒针最细最长（长度在 JS 的 handLine 里给）。
      // 线宽取自 usdz 实测（0.065 / 0.043 / 0.018 ×54.054 → 3.51 / 2.32 / 0.97）。
      // stroke 写在 <g> 上会被子 <line> 继承；圆尾点用 fill 显式跟随，否则默认黑。
      '.dbw-hand-hour{stroke:var(--dsh-text);stroke-width:3.51;stroke-linecap:round;}',
      '.dbw-hand-min{stroke:var(--dsh-text);stroke-width:2.32;stroke-linecap:round;}',
      '.dbw-hand-sec{stroke:var(--dbw-clock-accent);stroke-width:.97;stroke-linecap:round;}',
      '.dbw-hand-tail{stroke:none;fill:var(--dsh-text);}',
      '.dbw-hand-sec .dbw-hand-tail{fill:var(--dbw-clock-accent);}',
      '.dbw-hub-ring{fill:none;stroke:var(--dsh-text);stroke-width:.8;opacity:.16;}',
      '.dbw-hub{fill:var(--dbw-clock-accent);}',
      '.dbw-date{display:flex;align-items:baseline;gap:1.6cqmin;flex:none;}',
      '.dbw-wd{font-size:calc(var(--dbw-dial)*.078);font-weight:620;letter-spacing:.06em;',
      'line-height:1;opacity:.88;}',
      '.dbw-md{font-size:calc(var(--dbw-dial)*.070);font-weight:500;letter-spacing:.02em;',
      'line-height:1;color:var(--dsh-text-muted);font-variant-numeric:tabular-nums;}',
      // 数字款：HH:MM 撑满短边，冒号压到 .3，秒小一号跟在基线右侧。
      '.dbw-digital{flex-direction:column;align-items:center;justify-content:center;',
      'gap:4.2cqmin;}',
      '.dbw-time{display:flex;align-items:baseline;gap:3.2cqmin;line-height:1;}',
      '.dbw-hm{font-size:min(41cqmin,27cqw);font-weight:520;letter-spacing:-.025em;',
      'font-variant-numeric:tabular-nums;line-height:.92;}',
      '.dbw-colon{display:inline-block;opacity:.3;margin:0 .005em 0 -.01em;transform:translateY(-.045em);}',
      '.dbw-sec{font-size:min(13cqmin,8.6cqw);font-weight:560;letter-spacing:.012em;line-height:1;',
      'color:var(--dsh-text-muted);font-variant-numeric:tabular-nums;min-width:2.05ch;text-align:left;}',
      '.dbw-date-row{display:flex;gap:1.6cqmin;font-size:min(7.2cqmin,4.8cqw);font-weight:500;',
      'letter-spacing:.085em;line-height:1;color:var(--dsh-text-muted);}',
      '.dbw-sep{opacity:.45;letter-spacing:0;}',
      // 电子款：七段是真多边形，熄灭段留 .075 的底，秒位换强调色。
      '.dbw-electro{flex-direction:column;align-items:center;justify-content:center;gap:3.2cqmin;',
      'padding:0 3cqmin;}',
      // 七段是宽高比 1.72 的一条横排，只按宽度缩放的话，扁卡里会悬空、窄卡里会溢出。
      // 改成 flex:1 吃掉日期行剩下的全部高度、宽度也铺满，再由 viewBox 的
      // preserveAspectRatio=xMidYMid meet 在宽高两个方向上同时收敛（取小的那个）。
      '.dbw-electro svg{display:block;flex:1;width:100%;min-height:0;}',
      '.dbw-seg-off{fill:var(--dsh-text-muted);opacity:.09;}',
      '.dbw-seg-on{fill:var(--dsh-text);}',
      '.dbw-seg-on.dbw-sec-seg{fill:var(--dbw-clock-accent);}',
      '.dbw-dot{fill:var(--dsh-text);}',
      '.dbw-meta{display:flex;gap:1.6cqmin;font-size:6.2cqmin;font-weight:500;',
      'letter-spacing:.085em;line-height:1;color:var(--dsh-text-muted);}',
      // ── 仪表盘 ─────────────────────────────────────────────────────────
      '.dbutler-dash{display:flex;flex-direction:column;gap:5px;}',
      '.dbutler-dash-row{display:flex;align-items:baseline;justify-content:space-between;gap:10px;',
      'padding:3px 0;border-bottom:1px solid var(--dsh-border);}',
      '.dbutler-dash-row:last-child{border-bottom:0;}',
      '.dbutler-dash-k{color:var(--dsh-text-muted);font-size:var(--dsh-font-11,11px);}',
      '.dbutler-dash-v{font-size:var(--dsh-font-12,12px);text-align:right;}',
      '.dbutler-dash-v[data-tone="off"]{color:var(--dsh-text-muted);}',
      // ── React 层：封板键与管家设置页 ────────────────────────────────
      '.dbw-seal{display:flex;align-items:center;gap:7px;flex-wrap:wrap;position:relative;}',
      '.dbw-seal-select{max-width:132px;padding:3px 6px;border-radius:6px;',
      'border:1px solid var(--dsh-border);background:var(--dsh-bg-card);color:inherit;',
      'font-size:var(--dsh-font-11,11px);font-family:inherit;cursor:pointer;}',
      '.dbw-seal-btn{display:flex;align-items:center;gap:5px;padding:4px 11px;border-radius:6px;',
      'border:1px solid var(--dsh-border);background:var(--dsh-bg-card);color:inherit;',
      'font-size:var(--dsh-font-11,11px);font-family:inherit;cursor:pointer;transition:background .15s;}',
      '.dbw-seal-btn:hover:not(:disabled){background:var(--dsh-bg-hover);border-color:var(--dsh-accent);}',
      '.dbw-seal-btn:disabled{opacity:.6;cursor:default;}',
      // 预览往工具行【下面】开，不往上面开：上面就是输入框，弹出来正好压住用户
      // 正在写的字（真机截图 m04733 里就是这么挡住的）。下面这块是空的。
      '.dbw-seal-preview{display:none;position:absolute;top:calc(100% + 7px);right:0;width:300px;',
      'padding:9px 12px;border-radius:9px;border:1px solid var(--dsh-border);background:var(--dsh-bg-card);',
      'pointer-events:none;z-index:5;}',
      // 只在鼠标停在「封板」那颗键上时才露预览。挂在整行上会误伤：用户在这一带打字、
      // 选模型、点发送时鼠标顺路划过就弹一块挡在草稿上的卡片（真机截图里就是这么挡住的）。
      '.dbw-seal-btn:hover ~ .dbw-seal-preview,.dbw-seal-btn:focus-visible ~ .dbw-seal-preview{display:block;}',
      '.dbw-seal-line{font-size:var(--dsh-font-11,11px);color:var(--dsh-text-muted);',
      'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;line-height:1.7;}',
      '.dbw-set{display:flex;flex-direction:column;gap:12px;',
      'font-family:var(--dsw-font-family,-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif);',
      'color:var(--dsw-alias-label-primary,#e4f0fe);}',
      '.dbw-set-title{font-size:var(--dsh-font-20,20px);font-weight:580;letter-spacing:-.2px;}',
      '.dbw-set-lead{font-size:var(--dsh-font-13,13px);color:var(--dsw-alias-label-tertiary,#8494b0);}',
      '.dbw-set-section{margin-top:7px;font-size:var(--dsh-font-13,13px);font-weight:600;}',
      '.dbw-set-row{display:flex;align-items:center;justify-content:space-between;gap:20px;',
      'padding:12px 0;border-bottom:1px solid var(--dsw-alias-border-l2,#2a2a2a);}',
      '.dbw-set-row:last-child{border-bottom:0;}',
      '.dbw-set-k{display:flex;flex-direction:column;gap:3px;min-width:0;}',
      '.dbw-set-label{font-size:var(--dsh-font-13,13px);font-weight:550;}',
      '.dbw-set-hint{font-size:var(--dsh-font-11,11px);color:var(--dsw-alias-label-tertiary,#8494b0);}',
      '.dbw-set-c{flex:none;display:flex;align-items:center;gap:7px;}',
      // 开关只给 React 设置页（settings.section）用。它渲染在宿主 slot 里、不在
      // .dbutler-root 作用域内，拿不到 --dsh-* 那层别名，所以这里一律直接消费 --dsw-*。
      // 轨道未开时用一层填充叠在底上（不是灰色阶），开了就用强调色；滑块不投影。
      '.dbw-switch{position:relative;flex:none;width:38px;height:22px;border-radius:999px;padding:0;',
      'border:1px solid var(--dsw-alias-border-l2,#2a2a2a);',
      'background:color-mix(in srgb,var(--dsw-alias-label-primary,#e4f0fe) 9.8%,transparent);',
      'cursor:pointer;transition:background .15s,border-color .15s;}',
      '.dbw-switch:hover{border-color:var(--dsw-alias-border-l3,#3a3a3a);}',
      '.dbw-switch[data-on="true"]{background:var(--dsw-alias-state-business-primary,#76e1f2);',
      'border-color:transparent;}',
      '.dbw-switch-knob{position:absolute;top:1px;left:1px;width:18px;height:18px;border-radius:50%;',
      'background:color-mix(in srgb,var(--dsw-alias-label-primary,#e4f0fe) 94%,transparent);',
      'transition:transform .2s,width .2s,background .15s;}',
      '.dbw-switch[data-on="true"] .dbw-switch-knob{transform:translateX(16px);',
      'background:var(--dsw-alias-bg-base,#171717);}',
      '.dbw-switch:active .dbw-switch-knob{width:20px;}',
      '.dbw-btn{padding:5px 12px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,#2a2a2a);',
      'background:var(--dsw-alias-bg-layer-1,#1f1f1f);color:inherit;font-size:var(--dsh-font-11,11px);',
      'font-family:inherit;cursor:pointer;transition:background .15s;}',
      '.dbw-btn:hover{background:var(--dsw-alias-interactive-bg-hover,#363636);}',
      // 行内二次确认：第一次点只是把字换成「确定？」并转成警示色，再点才动手。
      '.dbw-btn[data-armed="true"]{border-color:var(--dsw-alias-state-error-primary,#e5756a);',
      'color:var(--dsw-alias-state-error-primary,#e5756a);}',
      // 设置页顶部的工作区健康一行：只在端点真给了数字时出现（拿不到就整行不画）。
      '.dbw-set-health{font-size:var(--dsh-font-11,11px);color:var(--dsw-alias-label-tertiary,#8494b0);}',
      // 「派活默认」三行用的下拉：宽度封住，长模型名省略，别把行撑破。
      '.dbw-set-select{max-width:168px;padding:4px 6px;border-radius:6px;',
      'border:1px solid var(--dsw-alias-border-l2,#2a2a2a);',
      'background:var(--dsw-alias-bg-layer-1,#1f1f1f);color:inherit;',
      'font-size:var(--dsh-font-11,11px);font-family:inherit;cursor:pointer;}',
      '.dbw-set-select:hover{border-color:var(--dsw-alias-border-l3,#3a3a3a);}',
      '.dbw-set-select:disabled{opacity:.55;cursor:default;}',
      // 语音那两行要打字：风格说明与密钥。宽度跟下拉一档，密钥框永远不显示已存的值。
      '.dbw-set-input{max-width:168px;padding:4px 6px;border-radius:6px;',
      'border:1px solid var(--dsw-alias-border-l2,#2a2a2a);',
      'background:var(--dsw-alias-bg-layer-1,#1f1f1f);color:inherit;',
      'font-size:var(--dsh-font-11,11px);font-family:inherit;}',
      '.dbw-set-input::placeholder{color:var(--dsw-alias-label-tertiary,#8494b0);}',
      '.dbw-set-input:hover{border-color:var(--dsw-alias-border-l3,#3a3a3a);}',
      '.dbw-btn:disabled{opacity:.55;cursor:default;}',
      '.dbw-btn:disabled:hover{background:var(--dsw-alias-bg-layer-1,#1f1f1f);}',
      // 保存结果那一行：默认灰，成功走强调色，失败或不可存走警示色。
      '.dbw-set-status{font-size:var(--dsh-font-11,11px);line-height:1.6;',
      'color:var(--dsw-alias-label-tertiary,#8494b0);}',
      '.dbw-set-status[data-tone="ok"]{color:var(--dsw-alias-state-business-primary,#76e1f2);}',
      '.dbw-set-status[data-tone="warn"]{color:var(--dsw-alias-state-error-primary,#e5756a);}',
      // IM 渠道一栏：一行一个渠道，右侧两枚小徽章分别说「发信」「收信」。
      // 两个开关各自独立（im-connect 里就是两份字段），合成一个「开/关」等于骗人；
      // 徽章用同一套底色，靠 data-on 只换边框与字色，不另发明一套色阶。
      '.dbw-im-row{display:flex;align-items:center;justify-content:space-between;gap:20px;',
      'padding:9px 0;border-bottom:1px solid var(--dsw-alias-border-l2,#2a2a2a);}',
      '.dbw-im-row:last-child{border-bottom:0;}',
      '.dbw-im-k{display:flex;flex-direction:column;gap:3px;min-width:0;}',
      '.dbw-chip{flex:none;font-size:var(--dsh-font-11,11px);line-height:1.5;padding:1px 7px;',
      'border-radius:999px;border:1px solid var(--dsw-alias-border-l2,#2a2a2a);',
      'color:var(--dsw-alias-label-tertiary,#8494b0);white-space:nowrap;}',
      '.dbw-chip[data-on="true"]{border-color:var(--dsw-alias-state-business-primary,#76e1f2);',
      'color:var(--dsw-alias-state-business-primary,#76e1f2);}',
      // 只读区里的说明句（路径、兜底表提示）：比 hint 再轻一档，不与可点的行抢注意力。
      '.dbw-set-note{font-size:var(--dsh-font-11,11px);line-height:1.6;',
      'color:var(--dsw-alias-label-tertiary,#8494b0);word-break:break-all;}',
      '.dbw-switch:focus-visible,.dbw-btn:focus-visible,.dbw-set-select:focus-visible,',
      '.dbw-set-input:focus-visible,.dbw-seal-btn:focus-visible',
      '{outline:2px solid var(--dsh-focus);outline-offset:2px;}',
      '@media (prefers-reduced-motion: reduce){.dbutler-root *{transition:none !important;}',
      '.dbw-whale{animation:none !important;}}',
      // ── React 挂件层 ─────────────────────────────────────────────────────
      // 这一段渲染在宿主 slot 里，不在 .dbutler-root 作用域内，所以不能借用上面那层
      // --dsh-* 别名（那里是 .dbutler-root 的局部变量），一律直接消费 --dsw-*。
      '.dbw-layer{position:absolute;inset:0;pointer-events:none;',
      'font-family:var(--dsw-font-family,-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif);',
      'font-size:12px;line-height:1.55;color:var(--dsw-alias-label-primary,#e4f0fe);}',
      '.dbw-layer>*{pointer-events:auto;}',
      // 鲸鱼：宽度按参照截图里的球体直径同比换算 —— 球 218px / 窗口 1911px
      // = 11.4%，本机窗口 1280 → 146px（取整到偶数，缩放时边缘不抖）。颜色只由 currentColor
      // 传下来，宿主切明暗时自动跟着变蓝或变深。
      '.dbw-whale{display:block;width:146px;height:auto;color:var(--dsw-alias-state-business-primary,#76e1f2);',
      'shape-rendering:crispEdges;transform-origin:50% 50%;}',
      // 呼吸：球体本身是活的（说话时放大、静下来缓回来），这里用最轻的一档——
      // 只动缩放与透明度，不动位置，所以不会推开旁边的字。
      '@keyframes dbw-breathe{0%,100%{transform:scale(1);opacity:.92;}50%{transform:scale(1.05);opacity:1;}}',
      '.dbw-whale{animation:dbw-breathe 3.6s ease-in-out infinite;}',
      '.dbw-icon{display:block;flex:none;color:currentColor;}',
      // 侧栏底部入口（sidebar.footer.action）：宽着是「图标 + Butler」，收起时只剩圆形图标。
      // 只消费宿主 --dsw-* 与 --dsh-font-*，颜色一律带兜底 hex（本文件禁裸写十六进制）。
      '.dbw-entry{display:inline-flex;align-items:center;gap:8px;width:100%;height:36px;',
      'box-sizing:border-box;margin:0;padding:0 10px;border:none;border-radius:10px;background:transparent;',
      'color:var(--dsw-alias-label-primary,#e4f0fe);font-family:inherit;',
      'font-size:var(--dsh-font-13,13px);cursor:pointer;transition:background .15s;}',
      '.dbw-entry:hover:not([data-blocked="true"]){background:var(--dsw-alias-interactive-bg-hover,#363636);}',
      '.dbw-entry[data-blocked="true"]{cursor:default;opacity:.55;}',
      '.dbw-entry[data-wide="false"]{justify-content:center;width:36px;height:36px;padding:0;gap:0;border-radius:50%;}',
      '.dbw-entry:focus-visible{outline:2px solid var(--dsh-focus);outline-offset:2px;}',
      '.dbw-entry-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      // ── 主界面面板（ButlerHome）──────────────────────────────────────────
      // 定位数值全部由 homeGeometry() 从真实 DOM 量出来再写进内联 style：侧栏宽度与
      // 输入区高度都随宿主状态变，写死一个 left/bottom 会在侧栏收起或输入区变高时
      // 压住宿主导航，而 §27 的红线就是不许藏宿主 chrome。这里只定「怎么长」。
      //
      // z-index 压在 .dbutler-root（40）之下：面板是一块底板，小组件卡与灯柱要浮在它上面；
      // 宿主的弹窗 / 菜单都在更高的一档，面板不会盖住它们。
      '.dbw-home{position:fixed;z-index:30;display:flex;flex-direction:column;gap:10px;',
      'box-sizing:border-box;padding:12px 14px;border-radius:14px;overflow:auto;',
      'border:1px solid var(--dsw-alias-border-l2,#2a2a2a);',
      'background:color-mix(in srgb,var(--dsw-alias-bg-base,#171717) 94%,transparent);',
      'color:var(--dsw-alias-label-primary,#e4f0fe);}',
      '.dbw-home-bar{display:flex;align-items:center;justify-content:space-between;gap:12px;}',
      '.dbw-home-title{font-size:var(--dsh-font-13,13px);font-weight:600;letter-spacing:.2px;}',
      '.dbw-home-x{flex:none;width:22px;height:22px;padding:0;border:0;border-radius:6px;',
      'background:transparent;color:var(--dsw-alias-label-tertiary,#8494b0);',
      'font-size:14px;line-height:1;cursor:pointer;}',
      '.dbw-home-x:hover{background:var(--dsw-alias-interactive-bg-hover,#363636);',
      'color:var(--dsw-alias-label-primary,#e4f0fe);}',
      // 四栏等宽：窄屏时用 minmax(0,1fr) 让长工单摘要省略而不是把栅格撑破。
      '.dbw-home-grid{display:grid;gap:10px;grid-template-columns:repeat(4,minmax(0,1fr));}',
      '.dbw-home-col{display:flex;flex-direction:column;gap:6px;min-width:0;',
      'padding:9px 10px;border-radius:10px;',
      'border:1px solid var(--dsw-alias-border-l2,#2a2a2a);',
      'background:color-mix(in srgb,var(--dsw-alias-label-primary,#e4f0fe) 3.5%,transparent);}',
      '.dbw-home-h{font-size:var(--dsh-font-11,11px);font-weight:600;',
      'color:var(--dsw-alias-label-tertiary,#8494b0);}',
      '.dbw-home-line{font-size:var(--dsh-font-11,11px);line-height:1.6;word-break:break-all;}',
      '.dbw-home-line[data-tone="muted"]{color:var(--dsw-alias-label-tertiary,#8494b0);}',
      '.dbw-home-list{display:flex;flex-direction:column;gap:2px;min-width:0;}',
      // 摘要条：整条可点（滚到对应看板卡），所以去掉按钮默认样式，只留一行字的观感。
      '.dbw-home-item{display:block;width:100%;box-sizing:border-box;padding:3px 5px;',
      'border:0;border-radius:5px;background:transparent;color:inherit;text-align:left;',
      'font-family:inherit;font-size:var(--dsh-font-11,11px);line-height:1.6;cursor:pointer;',
      'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.dbw-home-item:hover{background:var(--dsw-alias-interactive-bg-hover,#363636);}',
      '.dbw-home-btns{display:flex;flex-wrap:wrap;gap:6px;}',
      '.dbw-home .dbw-btn[data-on="true"]{border-color:var(--dsw-alias-state-business-primary,#76e1f2);',
      'color:var(--dsw-alias-state-business-primary,#76e1f2);}',
      '.dbw-home-x:focus-visible,.dbw-home-item:focus-visible{',
      'outline:2px solid var(--dsh-focus);outline-offset:2px;}',
    ].join('')

    let root = null
    let overlay = null
    // 灯柱细条不在 overlay 里、也不属于任何一张卡：它是界面底板的一部分，
    // 不跟拖拽走。
    let strip = null
    let cards = new Map()
    let bodies = new Map()
    let frame = 0
    let observer = null
    let source = null
    let clockFrame = 0
    let clockSecond = -1
    let clockRefs = null
    let notesTimer = 0

    // SSE 通道健康度。buildCard 建事件角标时要读它，所以必须早于任何渲染声明。
    // phase: idle（没连过）| live（连着）| down（断了 / 构造失败）
    //
    // 这条声明曾经漏过，后果是「注册成功但界面全空」—— 8 处函数体内读写，
    // node --check 与 apply 都过得去，直到建第一张卡才抛 ReferenceError。
    // 不能放进 connectEvents()：updateEventBadge 要在通道未连时就读到 'idle'。
    // 完整机理：docs/决定/客户端踩过的坑.md 一
    let eventState = { phase: 'idle', error: '' }

    // ── 岗位面投影（服务端下发的那一份）──────────────────────────────────
    //
    // 形状与 src/org/surface.js 的 publicSurfaces 逐字对应：
    //   { roleId, known, render: [{ id, title, kind, state, denyReason }], hiddenCount, note }
    //
    // **hide 的面根本不在 render 里** —— 服务端没把这条发下来。所以客户端这一层
    // 判据不是「把某张卡 display:none」，而是「按 ids 建卡，不在列表里的一张都不建」。
    // display:none 在 DOM 里还留着节点，控制台一行 querySelectorAll 就翻出来了；
    // 而这里是物理上没有那个节点。判据在 tests/suite-im-v2.mjs 里：
    // 断言 root 的子节点里不含该卡的 data-key。
    //
    // null 的语义是「还没读到」—— 那时**不裁**（按全建），因为首屏刚挂上来
    // bootstrap 还没回；裁早了会让用户看到一闪而过的空白，再闪回来。
    // 读到 known:false（没配岗位）时按"全建"处理：零个面会让界面整块空掉，
    // 而那种空不是"这个岗位不该看"，是"还没配"，得让用户能点进设置页去配。
    let surfacePolicy = null

    /** 这个面在服务端的投影里是什么状态（show / deny），不在 render 里就是 null（= hide）。 */
    function surfaceStateOf(surfaceId) {
      const policy = surfacePolicy
      if (!policy || policy.known !== true || !Array.isArray(policy.render)) return 'show'
      const hit = policy.render.find((item) => item && item.id === surfaceId)
      return hit && (hit.state === 'deny' || hit.state === 'show') ? hit.state : null
    }

    /** 这个面该不该建节点。null（hide）→ 不建。 */
    function surfaceVisible(surfaceId) {
      return surfaceStateOf(surfaceId) !== null
    }

    /** deny 时那句话；show 时是空串。 */
    function surfaceDenyReason(surfaceId) {
      const policy = surfacePolicy
      if (!policy || !Array.isArray(policy.render)) return ''
      const hit = policy.render.find((item) => item && item.id === surfaceId)
      return hit && hit.state === 'deny' && typeof hit.denyReason === 'string' ? hit.denyReason : ''
    }

    // 各卡的数据状态。phase: idle | loading | ready | error
    // 同一类型被用户加出第二张卡时，它们共享同一份数据（一次拉取，多处显示）——
    // 桥端点本来就是幂等的只读快照，没必要为每张卡各拉一遍。
    // `at` 是进入 loading 的时刻。每个 refresh 用 `phase === 'loading'` 当互斥锁，
    // 只看相位的话一次没回来的请求会把锁永久占住；`at` 让锁自己有寿命。
    const boardState = { phase: 'idle', error: '', data: null, at: 0 }
    // 看板上哪几张单被展开过。只活在内存里，刷新数据时不清空 ——
    // 用户正在看的那张不该因为一次 SSE 刷新自己收起来。
    const boardExpanded = new Set()
    const policyState = { phase: 'idle', error: '', data: null, at: 0 }
    // 派活默认（渠道 / 模型 / 思考档位）：读的是宿主 settings.json 里那一份，不是 localStorage ——
    // 真正要它的是 launcher 建子会话那一刻，那时代码在宿主进程里。
    const settingsState = { phase: 'idle', error: '', data: null, at: 0 }
    // 身份自证：服务端说我是谁。**岗位与档片的唯一权威**。
    //
    // 这一份与 settingsState 分开存，因为它们答的不是同一件事：settings 是"我偏好什么"，
    // whoami 是"服务端认为我是谁"。合并之后，一次设置读取失败就会连带把岗位判定打成
    // 未知，界面上会突然全开或全关。
    const whoamiState = { phase: 'idle', error: '', data: null, at: 0 }
    // 草稿与已存的那一份分开：逐字段比对才知道「改过没存」。
    let settingsPick = { provider: '', model: '', reasoningEffort: '' }
    let savedPick = { provider: '', model: '', reasoningEffort: '' }
    // 上一次保存的结果。成功失败都落在设置页那一行小字上（也念给读屏）。
    let saveNotice = null
    const auditState = { phase: 'idle', error: '', data: null, at: 0 }
    const dashboardState = { phase: 'idle', error: '', data: null, at: 0 }
    const rateState = { phase: 'idle', error: '', data: null, at: 0 }
    // 语音朗读：能力快照走 /speech-capabilities，合成走 /speech（那条自己带 45s 超时）。
    const speechState = { phase: 'idle', error: '', data: null, at: 0 }
    // 设置页上那几个开关的本地镜像。成功写盘之后才改它 —— 界面先跳、盘没写上是假的。
    let speechSettings = { enabled: false, autoPlay: false, rate: 1, volume: 1, voice: '', instruction: '' }
    // 播放队列：一句一段音频，最旧的先丢。攒着一堆过时的播报比不出声更烦人。
    let speechQueue = []
    let speechAudio = null
    let speechPlaying = false
    // 自动朗读的时序：看到 [data-chat-running] 出现就「武装」，它消失才算这一轮说完。
    let speechArmed = false
    let speechLastText = ''
    let speechReadScheduled = false
    let autoReadObserver = null
    // 系统语音（speakLocal）的防重：同一句话连着喊两遍是噪音，不是朗读。
    let speechLocalAt = 0
    let speechLocalText = ''
    // 设置页那一行保存反馈（照 saveNotice 的用法：只存最近一次，重新渲染就带出来）。
    let speechNotice = null

    /**
     * 桥请求的超时。没有它的话，一次卡住的请求会让调用方永远停在 loading 相位：
     * 每个 refresh 函数都用 `phase === 'loading'` 当互斥锁，锁不释放，后面点「刷新」
     * 全部被这一行 return 掉 —— 真机上表现成工单卡永远写着「读取中…」，而 curl 直连
     * 端点 200 且 0.8ms 返回（桥没坏，是浏览器这一次没回来）。
     */
    const BRIDGE_TIMEOUT_MS = 8000

    /** 锁的寿命：比 `BRIDGE_TIMEOUT_MS` 再宽一点，正常请求绝不会被误判成过期。 */
    const LOADING_LOCK_MS = BRIDGE_TIMEOUT_MS + 4000

    /**
     * 这个 state 是不是正被一次**还没过期**的请求占着。
     *
     * 过期就当作没占：宁可多发一次请求，也不能让界面永远卡在「读取中…」。
     */
    function isLoading(state) {
      if (state.phase !== 'loading') return false
      return Date.now() - (state.at || 0) < LOADING_LOCK_MS
    }

    /** 把 state 标成 loading，并记下时刻。 */
    function markLoading(state) {
      state.phase = 'loading'
      state.at = Date.now()
    }
    // 用户自己注册进来的小组件：id → { spec, render }。第三方接入接口（window.__DSH_BUTLER__）
    // 往这里写，render() 拿到的是真实的 DOM 容器。
    const externalWidgets = new Map()

    // ── 小工具 ───────────────────────────────────────────────────────────

    function node(tag, className, text) {
      const el = document.createElement(tag)
      if (className) el.className = className
      if (text !== undefined && text !== null) el.textContent = String(text)
      return el
    }

    function fmt2(value) {
      return value < 10 ? '0' + value : String(value)
    }

    function textOf(value) {
      return typeof value === 'string' ? value.trim() : ''
    }

    function shortTime(value) {
      const raw = textOf(value)
      if (raw === '') return ''
      return raw.length >= 16 ? raw.slice(0, 16).replace('T', ' ') : raw
    }

    function isPlainObject(value) {
      return value !== null && typeof value === 'object' && Array.isArray(value) === false
    }

    function mutedLine(text) {
      return node('div', 'dbutler-muted', text)
    }

    function noteLine(text) {
      return node('div', 'dbutler-note', text)
    }

    function kvRow(key, value) {
      const row = node('div', 'dbutler-kv')
      row.appendChild(node('span', 'dbutler-kv-k', key))
      row.appendChild(node('span', 'dbutler-kv-v', value))
      return row
    }

    // DOM 侧的图标：纯 SVG 字符串走 innerHTML 会被 CSP 拦，所以用 createElementNS 建。
    // 与 React 侧的 `icon()` 共用同一份 ICONS 表，一处加图两处生效。
    function svgIcon(name, size) {
      const NS = 'http://www.w3.org/2000/svg'
      const svg = document.createElementNS(NS, 'svg')
      const px = size || 14
      svg.setAttribute('class', 'dbutler-icon')
      svg.setAttribute('viewBox', '0 0 24 24')
      svg.setAttribute('width', String(px))
      svg.setAttribute('height', String(px))
      svg.setAttribute('fill', 'none')
      svg.setAttribute('stroke', 'currentColor')
      svg.setAttribute('stroke-width', '1.6')
      svg.setAttribute('stroke-linecap', 'round')
      svg.setAttribute('stroke-linejoin', 'round')
      svg.setAttribute('aria-hidden', 'true')
      svg.setAttribute('focusable', 'false')
      const path = document.createElementNS(NS, 'path')
      path.setAttribute('d', ICONS[name] || ICONS.board)
      svg.appendChild(path)
      return svg
    }

    // 纯本地的小组件（时钟/便签/快捷）不向桥要数据；有 source 的才拉。
    function sourceOf(spec) {
      const type = typeOfSpec(spec)
      const entry = WIDGET_TYPES[type]
      return entry ? entry.source : null
    }

    // 渲染函数都能带一个 spec 进来（用户加的同类型第二张卡要画到自己的格子里）；
    // 不传时落回该类型的默认实例 key —— 首屏与 SSE 刷新走的都是这条路。
    function bodyKeyOf(spec, fallback) {
      return spec && typeof spec.key === 'string' && spec.key !== '' ? spec.key : fallback
    }

    function stylesOf(spec) {
      const type = typeOfSpec(spec)
      const entry = WIDGET_TYPES[type]
      return entry && entry.styles ? entry.styles : null
    }

    // 时钟的款式：数字 / 指针 / 电子。便签是独立的 notes 卡，不是时钟的一款。
    function clockChoice(spec) {
      if (typeOfSpec(spec) !== 'clock') return ''
      return stylesOf(spec).includes(spec.style) ? spec.style : 'digital'
    }

    // ── 桥调用 ───────────────────────────────────────────────────────────

    function reasonOf(payload, status) {
      if (isPlainObject(payload)) {
        const inner = isPlainObject(payload.data) ? payload.data : null
        const code = textOf(payload.code) || (inner ? textOf(inner.code) : '')
        const message = textOf(payload.message) || textOf(payload.error) || (inner ? textOf(inner.message) : '')
        if (code && message) return code + '：' + message
        if (message) return message
        if (code) return code
      }
      return 'HTTP ' + status
    }

    // 桥请求的超时。见下方 `BRIDGE_TIMEOUT_MS`。
    async function callBridge(path, body) {
      const url = new URL('api/dsh-butler/' + path, document.baseURI).toString()
      const controller = new AbortController()
      const timer = setTimeout(() => { controller.abort() }, BRIDGE_TIMEOUT_MS)
      let res
      try {
        res = await fetch(url, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body === undefined ? {} : body),
          signal: controller.signal
        })
      } catch (error) {
        const aborted = error && error.name === 'AbortError'
        throw new Error(aborted ? '请求超时（' + BRIDGE_TIMEOUT_MS + 'ms 没有回应）' : '请求失败：' + (error instanceof Error ? error.message : String(error)))
      } finally {
        clearTimeout(timer)
      }
      let payload = null
      try {
        payload = await res.json()
      } catch (error) {
        throw new Error('响应不是 JSON（HTTP ' + res.status + '）')
      }
      if (!res.ok) throw new Error(reasonOf(payload, res.status))
      if (!isPlainObject(payload) || payload.ok !== true) throw new Error(reasonOf(payload, res.status))
      const data = payload.data
      if (isPlainObject(data) && data.ok === false) throw new Error(reasonOf({ code: data.code, message: data.message }, res.status))
      if (!isPlainObject(data)) throw new Error('响应里没有 data 对象')
      return data
    }

    // 有两条端点的响应是扁平的（/im、/bootstrap），不套 data 信封 —— 见 routes.js:1263 与 :1319。
    // 硬塞进 callBridge 只会在 :1094 抛「响应里没有 data 对象」，所以给它们一条自己的读法：
    // 同样的超时、同样的 reasonOf，唯独不要求 data。
    //
    // 另一个不能混用的原因：方法与端点是一对一钉死的 —— imRoute 非 GET 直接 405 且空体，
    // bootstrapRoute 走 guard() 只放 POST。所以这里把 method 当显式参数，而不是猜。
    async function callBridgeFlat(path, method) {
      const url = new URL('api/dsh-butler/' + path, document.baseURI).toString()
      const controller = new AbortController()
      const timer = setTimeout(() => { controller.abort() }, BRIDGE_TIMEOUT_MS)
      let res
      try {
        res = await fetch(url, {
          method: method === 'POST' ? 'POST' : 'GET',
          credentials: 'same-origin',
          ...(method === 'POST' ? { headers: { 'content-type': 'application/json' }, body: '{}' } : {}),
          signal: controller.signal,
        })
      } catch (error) {
        const aborted = error && error.name === 'AbortError'
        throw new Error(aborted ? '请求超时（' + BRIDGE_TIMEOUT_MS + 'ms 没有回应）' : '请求失败：' + (error instanceof Error ? error.message : String(error)))
      } finally {
        clearTimeout(timer)
      }
      let payload = null
      try { payload = await res.json() } catch (error) { throw new Error('响应不是 JSON（HTTP ' + res.status + '）') }
      if (!res.ok) throw new Error(reasonOf(payload, res.status))
      if (!isPlainObject(payload) || payload.ok !== true) throw new Error(reasonOf(payload, res.status))
      return payload
    }

    function errorText(state) {
      return '数据源未接入：' + (state.error || '未知原因')
    }

    // ── 卡一：工单看板 ───────────────────────────────────────────────────

    // force：刚推过一次状态时用。服务端已经是新状态了，这时候再被「正在读」的锁挡回去，
    // 卡片就会停在旧状态上直到下一次 SSE 帧 —— 那正是用户以为按钮没生效的时刻。
    async function refreshBoard(force) {
      if (force !== true && isLoading(boardState)) return
      markLoading(boardState)
      renderAllOfType('board')
      try {
        // includeArchived:true 让归档单进「已归档」区块，而不是凭空消失。
        const data = await callBridge('board', { includeArchived: true })
        boardState.data = data
        boardState.error = ''
        boardState.phase = 'ready'
      } catch (error) {
        boardState.data = null
        boardState.error = error instanceof Error ? error.message : String(error)
        boardState.phase = 'error'
      }
      renderAllOfType('board')
    }

    // 一张单能推到哪些状态：与服务端 advanceRoute 的四个 to 一一对应，别的一个都不猜。
    // draft 先要你确认；干完 / 过期 / 失败 / 放弃 只剩收工；中途断过的可以接着干；
    // 正在跑的只能取消。已收工 / 已取消是终态，服务端也不接受从那里再推，所以不给按钮。
    const ADVANCE_ACTIONS = {
      draft: [['确认', 'confirmed'], ['取消', 'cancelled']],
      reported: [['收工', 'closed'], ['取消', 'cancelled']],
      expired: [['收工', 'closed'], ['取消', 'cancelled']],
      failed: [['收工', 'closed'], ['取消', 'cancelled']],
      abandoned: [['收工', 'closed'], ['取消', 'cancelled']],
      interrupted: [['接着干', 'running'], ['取消', 'cancelled']],
      // confirmed 必须能往下走一条。
      //
      // 原先这里是 [['取消','cancelled']] —— 用户点完「确认」，卡上就只剩取消，
      // 而 confirmed 的唯一出边是 dispatched（派活），桥上也确实没有这个入口。
      // 对用户来说等于「确认之后插件坏了」。ADVANCE_TARGETS 已补 dispatched。
      confirmed: [['派活', 'dispatched'], ['取消', 'cancelled']],
      dispatched: [['取消', 'cancelled']],
      running: [['取消', 'cancelled']]
    }

    // 看板的三段，判据就是行首色块那套 statusTone：等你动手 / 正在跑 / 已结束。
    // 顺序按「先看要你动手的」，与服务端 rankOf 的意图一致（钉住 > 卡住 > 等你动手 仍由段内排序承担）。
    const BOARD_SECTIONS = [
      ['waiting', '等你动手'],
      ['active', '正在跑'],
      ['ended', '已结束']
    ]

    // 卡底「下一张」要挑谁：服务端 attentionBudget.interrupt 指名的那张优先（它认定这张
    // 非推不可）；真机上绝大多数时候没有中断单（工具白名单空就够不上「值得打断」），
    // 于是退到第一张还推得动的活单 —— 否则这块在最常见的情形下是空的，
    // 「一次点击把工单推进到下一状态」就无从谈起。
    function boardNextOrder(data) {
      const budget = data && isPlainObject(data.attentionBudget) ? data.attentionBudget : null
      const interrupt = budget && isPlainObject(budget.interrupt) ? budget.interrupt : null
      if (canAdvance(interrupt)) return interrupt
      const list = data && Array.isArray(data.workOrders) ? data.workOrders : []
      const live = list.filter((item) => canAdvance(item) && item.archived !== true)
      // 先挑「等你动手」的：看板卡底的承诺是把你该做的事顶到眼前，不是替你继续跑那些在跑的。
      for (const item of live) {
        if (textOf(item.attention) === 'blocked' || item.needsYou === true) return item
      }
      return live.length > 0 ? live[0] : null
    }

    // 能不能推：服务端只认 ADVANCE_TARGETS 那四个 to，所以判据就是这张单在
    // ADVANCE_ACTIONS 里有没有至少一条边，别的状态一个都不猜。
    function canAdvance(item) {
      if (!isPlainObject(item)) return false
      if (textOf(item.id) === '') return false
      return (ADVANCE_ACTIONS[textOf(item.status)] || []).length > 0
    }

    // 卡底的「下一张」动作区：一次点击就能推进，不用先在列表里找到那一行再展开。
    // 复用 ADVANCE_ACTIONS 与 /advance 桥端点，不新增端点、不新增服务端字段，
    // 也不替用户切会话 —— 推进完只重读看板，下一张会自己顶到首行。
    function boardNextFoot(data) {
      const order = boardNextOrder(data)
      if (order === null) return null
      const key = textOf(order.id)
      const pushes = ADVANCE_ACTIONS[textOf(order.status)] || []
      if (pushes.length === 0) return null

      const wrap = node('div', 'dbutler-foot')
      const lead = node('div', 'dbutler-sub',
        '下一张：' + (textOf(order.digest) || textOf(order.goal) || textOf(order.humanStatus) || key))
      lead.style.marginTop = '10px'
      wrap.appendChild(lead)

      const bar = node('div', 'dbutler-item-actions')
      const errorSlot = node('div', 'dbutler-item-error')
      const buttons = []
      // 「取消」在这里同样要点两次：同一颗手滑，落在卡底和落在行上后果一样大。
      let armed = null
      function unarm() {
        if (!armed) return
        armed.textContent = textOf(armed.dataset.label)
        armed.dataset.armed = 'false'
        armed.removeAttribute('aria-label')
        armed = null
      }
      for (const [label, to] of pushes) {
        const btn = node('button', 'dbutler-btn', label)
        btn.type = 'button'
        btn.dataset.label = label
        if (to !== 'cancelled') btn.dataset.tone = 'accent'
        btn.addEventListener('click', (event) => {
          event.stopPropagation()
          if (to === 'cancelled' && armed !== btn) {
            unarm()
            armed = btn
            btn.textContent = '确定？'
            btn.dataset.armed = 'true'
            btn.setAttribute('aria-label', label + '：再点一次确定')
            return
          }
          runNext(to, label)
        })
        buttons.push(btn)
        bar.appendChild(btn)
      }
      wrap.appendChild(bar)
      wrap.appendChild(errorSlot)

      function setBusy(busy) {
        for (const btn of buttons) btn.disabled = busy
      }

      // 推进：成功整块重画（服务端的顺序与状态才是真源，下一张由此顶到首行）；
      // 失败把服务给的理由留在这块里，不 alert、不跳走。
      async function runNext(to, label) {
        unarm()
        errorSlot.textContent = ''
        setBusy(true)
        try {
          await callBridge('advance', { workOrderId: key, to })
          announce('工单 ' + key + '：' + label)
          setBusy(false)
          // 推进完把输入框复位回新会话态。复位的是输入框，**不是**切宿主会话：
          // 自动切会和宿主的会话选择记忆打架，也会把人正看着的会话换掉，那个决定不改。
          // clearDraft 返回 false 表示当前没有可见输入框（不在会话页），那不是失败，静默跳过。
          clearDraft()
          await refreshBoard(true)
        } catch (error) {
          errorSlot.textContent = error instanceof Error ? error.message : String(error)
          setBusy(false)
          announce('推进失败：' + errorSlot.textContent)
        }
      }

      return wrap
    }

    // 详情只列这张单上真有的字段。/board 的 list 投影不带 done_when / verdict / 派发任务 id，
    // 那几行就干脆不画 —— 画一行「未知」比不画更糟。
    function boardDetail(item) {
      const box = node('div', 'dbutler-detail')
      const add = (label, value) => {
        const text = textOf(value)
        if (text !== '') box.appendChild(kvRow(label, text))
      }
      const status = textOf(item.status)
      const human = textOf(item.humanStatus)
      if (status !== '') add('状态', human !== '' && human !== status ? status + '（' + human + '）' : status)
      add('目标', item.goal)
      add('摘要', item.digest)
      const origin = textOf(item.origin_session)
      if (origin !== '' && origin !== 'unattributed') add('回到会话', origin)
      if (isPlainObject(item.completeness)) {
        const missing = Array.isArray(item.completeness.missing) ? item.completeness.missing : []
        if (item.completeness.complete === true) add('任务书', '齐备')
        else if (missing.length > 0) add('任务书缺', missing.join('、'))
      }
      if (item.pinned === true) add('钉住', '是')
      if (item.stalled === true) add('卡住', '超过 24 小时没动')
      if (item.archived === true) add('归档', shortTime(item.archived_at) || '是')
      const schema = typeof item.schema_version === 'number' ? 'v' + item.schema_version : textOf(item.schema_version)
      if (schema !== '') add('任务书版本', schema)
      add('创建', shortTime(item.created_at))
      add('更新', shortTime(item.updated_at))
      return box.childNodes.length > 0 ? box : null
    }

    function boardItem(item) {
      const wrap = node('div', 'dbutler-item')
      const key = textOf(item.id)
      const dot = node('span', 'dbutler-dot')
      const attention = textOf(item.attention)
      if (attention === 'blocked' || attention === 'done' || attention === 'running') {
        dot.dataset.attention = attention
      }
      // 状态分层：
      // 色块只区分「等你 / 在跑 / 结束」，具体是哪一种结束由标题里的 humanStatus 说清。
      // 这样 11 个状态不必各配一个颜色，也不会让两个不同含义的状态长得一样。
      const tone = statusTone(textOf(item.status))
      if (tone) dot.dataset.tone = tone
      wrap.appendChild(dot)

      const main = node('div', 'dbutler-item-main')
      const humanStatus = textOf(item.humanStatus)
      main.appendChild(node('div', 'dbutler-item-title', humanStatus || textOf(item.status) || '（状态未知）'))

      const digest = textOf(item.digest)
      if (digest) main.appendChild(node('div', 'dbutler-item-digest', digest))

      const goal = textOf(item.goal)
      if (goal) main.appendChild(node('div', 'dbutler-item-goal', goal))

      const chips = node('div', 'dbutler-chips')
      if (item.needsYou === true) {
        const chip = node('span', 'dbutler-chip', '等你动手')
        chip.dataset.tone = 'accent'
        chips.appendChild(chip)
      }
      if (item.pinned === true) chips.appendChild(node('span', 'dbutler-chip', '钉住'))
      if (item.stalled === true) {
        const chip = node('span', 'dbutler-chip', '卡住 24h')
        chip.dataset.tone = 'strong'
        chips.appendChild(chip)
      }
      const origin = textOf(item.origin_session)
      if (origin && origin !== 'unattributed') {
        const chip = node('span', 'dbutler-chip', '直通')
        chip.dataset.tone = 'accent'
        chip.title = '终态报告回到 ' + origin
        chips.appendChild(chip)
      }
      if (isPlainObject(item.completeness)) {
        const missing = Array.isArray(item.completeness.missing) ? item.completeness.missing : []
        if (item.completeness.complete === true) {
          chips.appendChild(node('span', 'dbutler-chip', '契约齐备'))
        } else if (missing.length > 0) {
          chips.appendChild(node('span', 'dbutler-chip', '缺：' + missing.join('、')))
        }
      }
      const updated = shortTime(item.updated_at)
      if (updated) chips.appendChild(node('span', 'dbutler-chip', updated))
      if (chips.childNodes.length > 0) main.appendChild(chips)

      // 没有 id 的投影既推不动（服务端要 workOrderId）也展开不出东西，那就只留标题：
      // 空的行尾按钮区会多占 6px 高，一个空壳比没有按钮更碍眼。
      const detailSlot = node('div')
      const actions = node('div', 'dbutler-item-actions')
      const errorSlot = node('div', 'dbutler-item-error')
      const toggle = node('button', 'dbutler-btn')
      toggle.type = 'button'
      if (key !== '') actions.appendChild(toggle)

      const pushes = key === '' ? [] : (ADVANCE_ACTIONS[textOf(item.status)] || [])
      const buttons = []
      // 「取消」是唯一会真的把活停下来的那颗：第一次点只把字换成「确定？」并转成
      // 警示色，再点才执行 —— 手滑停掉一个正在跑的任务，代价远大于多点一下。
      let armedBtn = null
      function disarm() {
        if (!armedBtn) return
        armedBtn.textContent = textOf(armedBtn.dataset.label)
        armedBtn.dataset.armed = 'false'
        armedBtn.removeAttribute('aria-label')
        armedBtn = null
      }
      for (const [label, to] of pushes) {
        const btn = node('button', 'dbutler-btn', label)
        btn.type = 'button'
        // 原文案要留着：换字之后再取消瞄准，得知道该换回什么。
        btn.dataset.label = label
        // 推进那颗给主色，「取消」保持静音：两颗都亮就分不出主次了。
        if (to !== 'cancelled') btn.dataset.tone = 'accent'
        btn.addEventListener('click', (event) => {
          // 行本身也能展开，按钮的点击不能再冒泡上去把行收起来。
          event.stopPropagation()
          if (to === 'cancelled' && armedBtn !== btn) {
            disarm()
            armedBtn = btn
            btn.textContent = '确定？'
            btn.dataset.armed = 'true'
            // 读屏听到「取消：再点一次确定」，而不是孤零零一个「确定？」。
            btn.setAttribute('aria-label', label + '：再点一次确定')
            return
          }
          advance(to, label)
        })
        buttons.push(btn)
        actions.appendChild(btn)
      }

      function setBusy(busy) {
        toggle.disabled = busy
        for (const btn of buttons) btn.disabled = busy
      }

      // 推进：成功整块重画（服务端的顺序与状态才是真源）；失败把服务给的理由留在这一行里。
      async function advance(to, label) {
        if (key === '') return
        disarm()
        errorSlot.textContent = ''
        setBusy(true)
        try {
          await callBridge('advance', { workOrderId: key, to })
          announce('工单 ' + key + '：' + label)
          setBusy(false)
          // 行上的按钮与卡底是同一件事，复位输入框的口径必须一致（见 boardNextFoot 的同一条）。
          clearDraft()
          await refreshBoard(true)
        } catch (error) {
          // 不 alert：断线、契约不满足、状态已经变了都要能读到完整理由，且行留在原地不跳。
          errorSlot.textContent = error instanceof Error ? error.message : String(error)
          setBusy(false)
          announce('推进失败：' + errorSlot.textContent)
        }
      }

      function paint() {
        if (key === '') {
          toggle.hidden = true
          return
        }
        const open = boardExpanded.has(key)
        toggle.textContent = open ? '收起' : '详情'
        // 折叠状态要说给读屏听：只改文案「详情 / 收起」不够明确。
        toggle.setAttribute('aria-expanded', open ? 'true' : 'false')
        if (open) wrap.dataset.open = 'true'
        else delete wrap.dataset.open
        detailSlot.textContent = ''
        if (open) {
          const detail = boardDetail(item)
          if (detail) detailSlot.appendChild(detail)
        }
      }

      function flip() {
        if (key === '') return
        disarm()
        if (boardExpanded.has(key)) boardExpanded.delete(key)
        else boardExpanded.add(key)
        paint()
      }

      toggle.addEventListener('click', (event) => {
        event.stopPropagation()
        flip()
      })
      // 点整行也能展开/收起。按钮自己已经拦了冒泡；详情与红字这两块不接管 ——
      // 点在那儿多半是在读内容或选文字，顺手把卡片收起来最烦人。
      wrap.addEventListener('click', (event) => {
        const target = event.target
        if (!target || typeof target.closest !== 'function') return
        if (target.closest('button')) return
        if (target.closest('.dbutler-detail') || target.closest('.dbutler-item-error')) return
        flip()
      })

      main.appendChild(detailSlot)
      if (actions.childNodes.length > 0) {
        main.appendChild(actions)
        main.appendChild(errorSlot)
      }
      wrap.appendChild(main)
      paint()
      return wrap
    }

    function renderBoard(spec) {
      const body = bodies.get(bodyKeyOf(spec, 'board'))
      if (!body) return
      body.textContent = ''

      if (boardState.phase === 'error') {
        body.appendChild(mutedLine(errorText(boardState)))
        const retry = node('button', 'dbutler-btn', '重试')
        retry.type = 'button'
        retry.dataset.tone = 'accent'
        retry.style.marginTop = '8px'
        retry.addEventListener('click', () => { refreshBoard() })
        body.appendChild(retry)
        return
      }
      if (boardState.phase !== 'ready') {
        body.appendChild(mutedLine(boardState.phase === 'loading' ? '读取中…' : '等待读取…'))
        return
      }

      const data = boardState.data
      const degraded = isPlainObject(data.degradedListing) ? data.degradedListing : null
      const budget = isPlainObject(data.attentionBudget) ? data.attentionBudget : null
      const workOrders = Array.isArray(data.workOrders) ? data.workOrders : null

      if (!budget) {
        body.appendChild(mutedLine('数据源未接入：/board 响应里没有 attentionBudget 字段'))
      } else {
        const interrupt = isPlainObject(budget.interrupt) ? budget.interrupt : null
        if (interrupt) {
          const lead = node('div', 'dbutler-lead', textOf(interrupt.digest) || textOf(interrupt.goal) || '有一张单需要你先看')
          lead.dataset.tone = 'accent'
          body.appendChild(lead)
        } else if (degraded === null) {
          // 只有「确实没有打断」且「读取没有降级」时才允许说这句话。
          body.appendChild(mutedLine('当前没有必须打断你的事'))
        }
        const digest = textOf(budget.digest)
        if (digest) body.appendChild(node('div', 'dbutler-sub', digest))
      }

      if (workOrders === null) {
        body.appendChild(mutedLine('数据源未接入：/board 响应里没有 workOrders 数组'))
      } else {
        const live = workOrders.filter((item) => item && item.archived !== true)
        const archived = workOrders.filter((item) => item && item.archived === true)
        if (live.length === 0) {
          if (degraded !== null) {
            body.appendChild(mutedLine('未读到工单，且工单目录存在读取失败（见下方提示）'))
          } else {
            body.appendChild(mutedLine('工单目录里没有单'))
          }
        } else {
          // 三段按状态色分（与服务端的 attention、行首色块同一套判据）：
          // 等你动手 → 正在跑 → 已结束。空段不画标题，省得满屏空分段。
          const sections = BOARD_SECTIONS.map(([tone, title]) => ({
            title,
            rows: live.filter((item) => statusTone(textOf(item.status)) === tone)
          }))
          // 状态字段缺失的单不进任何段就会被悄悄丢掉；宁可归到一段「状态未知」里留着。
          const known = new Set(BOARD_SECTIONS.map(([tone]) => tone))
          const unknown = live.filter((item) => !known.has(statusTone(textOf(item.status))))
          if (unknown.length > 0) sections.push({ title: '状态未知', rows: unknown })
          for (const section of sections) {
            if (section.rows.length === 0) continue
            body.appendChild(node('div', 'dbutler-section', section.title + ' ' + section.rows.length + ' 张'))
            const list = node('div', 'dbutler-list')
            for (const item of section.rows) list.appendChild(boardItem(item))
            body.appendChild(list)
          }
        }

        if (archived.length > 0) {
          body.appendChild(node('div', 'dbutler-section', '已归档 ' + archived.length + ' 张'))
          const archiveList = node('div', 'dbutler-list')
          for (const item of archived.slice(0, 12)) {
            const row = node('div', 'dbutler-item')
            const main = node('div', 'dbutler-item-main')
            main.appendChild(node('div', 'dbutler-item-digest', textOf(item.digest) || textOf(item.id)))
            const updated = shortTime(item.updated_at)
            if (updated) main.appendChild(node('div', 'dbutler-item-goal', updated))
            row.appendChild(main)
            archiveList.appendChild(row)
          }
          body.appendChild(archiveList)
          if (archived.length > 12) body.appendChild(mutedLine('另有 ' + (archived.length - 12) + ' 张未展开'))
        }
      }

      if (degraded !== null) {
        const detail = textOf(degraded.message) || '工单目录读取失败'
        body.appendChild(noteLine('工单列表降级：' + detail + (textOf(degraded.code) ? '（' + textOf(degraded.code) + '）' : '')))
        const unreadable = Array.isArray(degraded.unreadable) ? degraded.unreadable : []
        for (const item of unreadable.slice(0, 3)) {
          if (!isPlainObject(item)) continue
          body.appendChild(mutedLine('读不出：' + (textOf(item.id) || '未知 id') + ' —— ' + (textOf(item.message) || textOf(item.code) || '未给原因')))
        }
      }

      // 卡底「下一张」动作区：闭环的最后一公里。列表里每行也有同样的按钮，
      // 但用户从「等你确认」这一步进来时不该先去找那一行 —— 一次点击就该推进下一步。
      const nextFoot = boardNextFoot(data)
      if (nextFoot) body.appendChild(nextFoot)

      // 卡底「谁判断 / 谁执行」：同一份 /policy 数据（契约 §4.1 最后一行）。
      if (policyState.phase === 'ready' && isPlainObject(policyState.data.decision)) {
        const decision = policyState.data.decision
        const foot = node('div', 'dbutler-sub')
        foot.style.marginTop = '10px'
        foot.textContent = '谁判断：' + (textOf(decision.rule) || '未知') + ' / ' +
          modelText(decision.effort) + '　谁执行：' + modelText(decision.model)
        body.appendChild(foot)
      }
    }

    // ── 卡二：模型路由 ───────────────────────────────────────────────────

    function policyBody() {
      const input = { taskType: state.policy.taskType }
      if (state.policy.size === '小' || state.policy.size === '中' || state.policy.size === '大') {
        input.size = state.policy.size
      }
      return input
    }

    async function refreshPolicy() {
      if (isLoading(policyState)) return
      markLoading(policyState)
      // 这里原先有 renderAllOfType('policy')：空转。
      // `policy` 不在 WIDGET_TYPES 里，typeOfSpec 永远不返回它，drawn 恒为 0。
      // 策略结果真正的显示处是下面那行 renderAllOfType('board') —— 工单卡底部
      // 那行「谁判断 / 谁执行」。留着这个调用只会让人以为有张 policy 卡。
      try {
        const data = await callBridge('policy', policyBody())
        policyState.data = data
        policyState.error = ''
        policyState.phase = 'ready'
      } catch (error) {
        policyState.data = null
        policyState.error = error instanceof Error ? error.message : String(error)
        policyState.phase = 'error'
      }
      // 同上：不发第二次空转。
      // 工单卡底部要显示「谁判断 / 谁执行」；刚拿到或丢掉了策略结果都得跟着刷一次。
      renderAllOfType('board')
      // 设置页的「派活默认」三行读的是同一份 /policy 快照（渠道与模型的唯一真源），
      // 拿到或丢掉结果都得让那一页跟着变，否则它停在「正在读渠道清单…」。
      renderSettings()
    }

    function modelText(model) {
      const value = textOf(model)
      if (value === 'inherited') return '继承宿主（具体模型不可得）'
      if (value === 'lightest') return '最轻量档'
      return value || '未知'
    }

    // ── 派活默认：渠道 / 模型 / 思考档位 ────────────────────────────────
    //
    // 数据源是 /policy 已经拉回来的 available.providers —— 不新增请求，也不硬编码渠道。
    // 选中值写到宿主侧 settings.json（不是 localStorage）：真正要它的是 launcher 建子会话
    // 那一刻，那时代码在宿主进程里。这三个值只是界面上的选择，点「存下来」才写盘。

    /** 真渠道清单。拿不到就返回空数组，调用方按空数组如实画「没有可用渠道」。 */
    function availableProviders() {
      const data = policyState.phase === 'ready' ? policyState.data : null
      const available = data && isPlainObject(data.available) ? data.available : null
      const providers = available && Array.isArray(available.providers) ? available.providers : []
      return providers.filter((provider) => isPlainObject(provider) && textOf(provider.id))
    }

    /** 草稿与已存的那一份逐字段比，才知道「改过没存」。 */
    function picksEqual(a, b) {
      return a.provider === b.provider && a.model === b.model && a.reasoningEffort === b.reasoningEffort
    }

    /** 一句话说清这份选择：跟随宿主 / 渠道 · 未指定模型 / 渠道 / 模型 · 默认档 / 渠道 / 模型 / 档位。 */
    function pickSummary(pick) {
      if (pick.provider === '') return '跟随宿主'
      const chosen = availableProviders().find((provider) => provider.id === pick.provider)
      const models = chosen && Array.isArray(chosen.models) ? chosen.models : []
      if (pick.model === '') return pick.provider + ' · 未指定模型'
      const model = models.find((candidate) => candidate.id === pick.model)
      const modelName = model && textOf(model.name) ? textOf(model.name) : pick.model
      if (pick.reasoningEffort === '') return pick.provider + ' / ' + modelName + ' · 默认档'
      const efforts = model && Array.isArray(model.efforts) ? model.efforts : []
      const effort = efforts.find((candidate) => candidate.id === pick.reasoningEffort)
      return pick.provider + ' / ' + modelName + ' / ' +
        (effort && textOf(effort.name) ? textOf(effort.name) : pick.reasoningEffort)
    }

    /**
     * 问服务端「我是谁」，并据此定界面。
     *
     * 为什么这件事必须问服务端，而不是读 localStorage：岗位决定了哪些卡建、
     * 哪些卡禁用、哪些按钮能点。如果这个值存在浏览器里，`localStorage.setItem(
     * 'dsh.butler.role', 'owner')` 之后刷新一下，界面就会按老板渲染 —— 用户在界面上
     * 看到的是"我有成本账"，点进去拿到 403。**界面在骗人**这件事，比"看不到"更坏。
     *
     * 本版**不把岗位存进 localStorage 任何一个键**。界面上唯一能改档位的地方是
     * 设置页，而它走 POST /settings 落 settings.json（服务端文件）。
     * `tests/suite-im-v2.mjs` 里有一条断言直接扫源码：不许出现 role 相关的 localStorage 键。
     */
    async function refreshWhoami() {
      if (isLoading(whoamiState)) return
      markLoading(whoamiState)
      try {
        const data = await callBridge('whoami', {})
        whoamiState.data = isPlainObject(data) ? data : null
        whoamiState.error = ''
        whoamiState.phase = 'ready'
        // 服务端这一份覆盖 bootstrap 那一份：bootstrap 是首屏那次快照，
        // 而 whoami 可以在设置改过之后重问。两份同时存在时以"最近一次服务端答复"为准。
        if (whoamiState.data && isPlainObject(whoamiState.data.surfaces)) {
          applySurfacePolicy({ surfaces: whoamiState.data.surfaces })
        }
      } catch (error) {
        // 拿不到就**不裁**（surfacePolicy 保持上一份）。这里绝不能默认 owner：
        // 一次网络抖动就把权限全开，是最不该有的失效方向。
        whoamiState.error = messageOf(error)
        whoamiState.phase = 'error'
      }
    }

    async function refreshSettings() {
      if (isLoading(settingsState)) return
      markLoading(settingsState)
      renderSettings()
      try {
        // 岗位与档位一起问：两个端点各回一半会让界面出现"档位是 readonly、岗位还不知道"
        // 的中间态，而那一瞬间画出来的界面是错的（全会或全空）。串行两问、一次落地。
        await refreshWhoami()
        const data = await callBridge('settings', {})
        const stored = data && isPlainObject(data.settings) && isPlainObject(data.settings.defaultModel)
          ? data.settings.defaultModel
          : { provider: '', model: '', reasoningEffort: '' }
        settingsPick = {
          provider: textOf(stored.provider),
          model: textOf(stored.model),
          reasoningEffort: textOf(stored.reasoningEffort),
        }
        savedPick = {
          provider: settingsPick.provider,
          model: settingsPick.model,
          reasoningEffort: settingsPick.reasoningEffort,
        }
        settingsState.data = data
        settingsState.error = ''
        settingsState.phase = 'ready'
      } catch (error) {
        // 读不到就如实画错误行，不假装「跟随宿主」—— 那会让用户以为存的就是空的。
        settingsState.data = null
        settingsState.error = messageOf(error)
        settingsState.phase = 'error'
      }
      renderSettings()
    }

    async function saveSettingsPick() {
      // 先留一份快照再发：请求回来的路上用户还可能改下拉，savedPick 该记的是「发出去的那份」。
      const sent = {
        provider: settingsPick.provider,
        model: settingsPick.model,
        reasoningEffort: settingsPick.reasoningEffort,
      }
      try {
        const data = await callBridge('settings', { defaultModel: sent })
        // 只有端明确回 saved:true 才算成功。写盘失败必须说出来：
        // 用户以为选好了、下次派活才发现，是最糟的失败方式。
        if (data && data.saved === true) {
          savedPick = sent
          settingsState.data = data
          settingsState.error = ''
          settingsState.phase = 'ready'
          saveNotice = { ok: true, text: '已存下 Butler 默认模型：' + pickSummary(savedPick) }
        } else {
          saveNotice = {
            ok: false,
            text: '没存下来：' + (data && textOf(data.message) ? textOf(data.message) : '端没说原因'),
          }
        }
      } catch (error) {
        saveNotice = { ok: false, text: '没存下来：' + messageOf(error) }
      }
      announce(saveNotice.text)
      renderSettings()
    }

    // ── 按「派活默认」开一个会话 ──────────────────────────────────────────
    //
    // 把设置页那份默认真的送进 /session，建一个会话。
    //
    // 思考档位**原样递**：空串就照带（语义 = 继承宿主）。客户端不许换成
    // inherited / medium —— 那会让面板说的和建出来的会话变成两套账。
    // 档位词汇表与换算只许有一份，在 src/session/launcher.js。
    // 失败写进设置页状态位，不 alert、不 throw：开会话是顺带的事，
    // 它失败不该把「存默认 + 重新读设置」一起带崩。
    // 完整说明：docs/决定/客户端踩过的坑.md 三
    let openingSession = false
    async function openButlerSession() {
      // 连点两颗不建两个会话：同一趟只放行一个，第二个直接跳过。
      if (openingSession) return null
      openingSession = true
      const body = { effort: settingsPick.reasoningEffort }
      let notice
      try {
        const data = await callBridge('session', body)
        // 端只回「档位有没有真的写进宿主 agentOptions」：没生效就照实说，不假装。
        const requested = textOf(data.effortRequested)
        const detail = data.effortApplied === true
          ? '档位 ' + requested
          : (textOf(data.effortSource) === 'unknown'
            ? '档位「' + requested + '」端不认识，按宿主默认'
            : '档位跟随宿主')
        // 会话 id 照抄端的返回值（不在这里补、不自己编）：点了按钮总得知道建出的是哪一个。
        const which = textOf(data.sessionId)
        notice = { ok: true, text: '已按这份默认开了会话（' + detail + '）' + (which === '' ? '' : '：' + which) }
      } catch (error) {
        notice = { ok: false, text: '没开成会话：' + messageOf(error) }
      } finally {
        openingSession = false
      }
      saveNotice = notice
      announce(notice.text)
      renderSettings()
      return notice
    }

    // ── 卡三：审计流 ─────────────────────────────────────────────────────

    async function refreshAudit() {
      if (isLoading(auditState)) return
      markLoading(auditState)
      renderAllOfType('audit')
      try {
        // 只要时间正序的尾部若干条；上限由端点自己再夹一遍，这里只是别把整本日志要过来。
        const data = await callBridge('audit', { limit: AUDIT_LIMIT })
        auditState.data = data
        auditState.error = ''
        auditState.phase = 'ready'
      } catch (error) {
        auditState.data = null
        auditState.error = error instanceof Error ? error.message : String(error)
        auditState.phase = 'error'
      }
      renderAllOfType('audit')
    }

    function auditItem(entry) {
      const wrap = node('div', 'dbutler-item')
      const dot = node('span', 'dbutler-dot')
      const decision = textOf(entry.decision)
      if (decision === 'denied' || decision === 'allowed') dot.dataset.decision = decision
      wrap.appendChild(dot)

      const main = node('div', 'dbutler-item-main')
      const action = textOf(entry.action)
      const actor = textOf(entry.actor)
      main.appendChild(node('div', 'dbutler-item-title',
        (action || '（没有 action 字段）') + (decision ? ' · ' + decision : '')))

      const target = textOf(entry.target)
      if (actor || target) {
        main.appendChild(node('div', 'dbutler-item-digest', (actor || '?') + ' → ' + (target || '?')))
      }

      const chips = node('div', 'dbutler-chips')
      const gate = textOf(entry.gate)
      if (gate) chips.appendChild(node('span', 'dbutler-chip', gate))
      const workOrderId = textOf(entry.workOrderId)
      if (workOrderId) {
        const chip = node('span', 'dbutler-chip', workOrderId)
        chip.title = '这张审计对应的工单'
        chips.appendChild(chip)
      }
      if (entry.orphan === true) {
        const chip = node('span', 'dbutler-chip', '孤儿会话')
        chip.dataset.tone = 'strong'
        chip.title = '没有挂到工单上的会话'
        chips.appendChild(chip)
      }
      const at = shortTime(entry.at)
      if (at) chips.appendChild(node('span', 'dbutler-chip', at))
      if (chips.childNodes.length > 0) main.appendChild(chips)

      wrap.appendChild(main)
      return wrap
    }

    function renderAudit(spec) {
      const body = bodies.get(bodyKeyOf(spec, 'audit'))
      if (!body) return
      body.textContent = ''

      if (auditState.phase === 'error') {
        body.appendChild(mutedLine(errorText(auditState)))
        const retry = node('button', 'dbutler-btn', '重试')
        retry.type = 'button'
        retry.dataset.tone = 'accent'
        retry.style.marginTop = '8px'
        retry.addEventListener('click', () => { refreshAudit() })
        body.appendChild(retry)
        return
      }
      if (auditState.phase !== 'ready') {
        body.appendChild(mutedLine(auditState.phase === 'loading' ? '读取中…' : '等待读取…'))
        return
      }

      const data = auditState.data
      const entries = Array.isArray(data.entries) ? data.entries : []
      if (entries.length === 0) {
        // 端点对「还没记过任何动作」回 ok:true + entries:[] + reason —— 数据源是通的，只是空的。
        // 所以这里不写「数据源未接入」（那是失败口径），写「还没有记录」，原因用端点给的原文。
        body.appendChild(mutedLine('还没有审计记录'))
        const reason = textOf(data.reason)
        if (reason) body.appendChild(mutedLine(reason))
        return
      }

      const list = node('div', 'dbutler-list')
      // 端点已按时间正序给尾部若干条，这里不重排、不过滤。
      const recent = entries.slice(-AUDIT_RENDER_LIMIT)
      for (const entry of recent) list.appendChild(auditItem(entry))
      body.appendChild(list)

      const hidden = entries.length - recent.length
      if (hidden > 0) body.appendChild(mutedLine('另有 ' + hidden + ' 条更早的未展开'))
      if (data.truncated === true) body.appendChild(mutedLine('只读了最近这一段：更早的分片或更长的行没有读'))
      if (Number.isFinite(data.badLines) && data.badLines > 0) {
        body.appendChild(noteLine('跳过了 ' + data.badLines + ' 行解析不出来的记录（JSONL 里可能有半行）'))
      }
    }

    // 模型路由不再是一张卡：它的结论（谁判断 / 谁执行 / 按什么算的）现在只出现在
    // 工单卡底部那一行，以及设置页的「默认模型」一节。`policyState` 与 `refreshPolicy()`
    // 仍在：那一行与设置页要读同一份 /policy 快照。

    // ── 卡四：时钟（三款式）/ 便签 ───────────────────────────────────────
    // 每张时钟卡自己一份绘制句柄：用户可能同时开两张、款式还不一样，
    // 用一个模块级变量会互相覆盖。key → { style, el, paint }
    const clockViews = new Map()

    // ── 时钟三款 + 便签 ──────────────────────────────────────────────────
    //
    // 形状与材质照苹果小组件（本机 chronod / Assets.car 取证）：
    // 盘面是**真超椭圆** |x/a|^n + |y/b|^n = 1（n=2.7），不是 border-radius；
    // 表面比卡片底亮一档（叠一层极短的 178° 渐变）；抬升只靠「1px 高光描边 +
    // 亮度阶梯」—— 本文件全局不用任何外投影、任何模糊。
    // 颜色一律走 --dsh-*（.dbutler-root 已把它们映射到宿主的 --dsw-*），
    // 宿主切明暗时变量自己变，这里不写任何明暗分支。

    const SVG_NS = 'http://www.w3.org/2000/svg'
    // 单一坐标系：viewBox 100×100，盘面是 <circle r=50> 抵满外接方框，由 CSS 的
    // --dbw-dial 决定它在卡里多宽 —— 指针款跟苹果世界时钟一样是**圆盘**，不是 squircle。
    const DIAL_SIZE = 100
    const DIAL_RADIUS = DIAL_SIZE / 2
    const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

    function svgEl(tag, className) {
      const el = document.createElementNS(SVG_NS, tag)
      if (className) el.setAttribute('class', className)
      return el
    }

    // ── 指针款：圆盘 + 60 根刻度 + 三根针 + 轴心 + 日期 ────────────────────
    // 刻度环照苹果 face-grey-circle：12 个整点位放长刻度（更长更亮），
    // 其余 48 个位置放分钟短线 —— 合计 60 个位置，不是 12 个。
    function analogFace() {
      const face = node('div', 'dbw-face dbw-analog')
      const wrap = node('div', 'dbw-dial-wrap')
      const svg = svgEl('svg', 'dbw-dial-svg')
      svg.setAttribute('viewBox', '0 0 ' + DIAL_SIZE + ' ' + DIAL_SIZE)
      svg.setAttribute('aria-hidden', 'true')

      // 盘面是一块平色 + 一条 1px 边线：不做表面渐变、不做高光边，指针款只讲平面语义。
      // 圆是苹果世界时钟的形，盘面直接抵满 viewBox；那圈边线再内缩半个 stroke，
      // 线心压在 49.5 上 —— non-scaling-stroke 保证卡片缩放时它永远是 1px。
      const dial = svgEl('circle', 'dbw-dial')
      dial.setAttribute('cx', String(DIAL_SIZE / 2))
      dial.setAttribute('cy', String(DIAL_SIZE / 2))
      dial.setAttribute('r', String(DIAL_RADIUS))
      svg.appendChild(dial)

      const rim = svgEl('circle', 'dbw-rim')
      rim.setAttribute('cx', String(DIAL_SIZE / 2))
      rim.setAttribute('cy', String(DIAL_SIZE / 2))
      rim.setAttribute('r', '49.5')
      svg.appendChild(rim)

      const center = DIAL_SIZE / 2
      for (let tick = 0; tick < 60; tick += 1) {
        const major = tick % 5 === 0
        const angle = (tick * 6 * Math.PI) / 180
        // 两档刻度的内外端取自对照模型的实测几何（盘半径 0.925 → 50，
        // scale 54.054）：major 是「半径 0.84 处长 0.105」的短棒，minor 是「0.86 处长 0.041」，
        // 所以 major 反而更靠内、更长 —— 别按「长刻度贴边」的直觉反转这两个数。
        const outer = major ? 48.24 : 47.59
        const inner = major ? 42.57 : 45.38
        const line = svgEl('line', major ? 'dbw-tick-major' : 'dbw-tick-minor')
        line.setAttribute('x1', String(Math.round((center + inner * Math.sin(angle)) * 100) / 100))
        line.setAttribute('y1', String(Math.round((center - inner * Math.cos(angle)) * 100) / 100))
        line.setAttribute('x2', String(Math.round((center + outer * Math.sin(angle)) * 100) / 100))
        line.setAttribute('y2', String(Math.round((center - outer * Math.cos(angle)) * 100) / 100))
        svg.appendChild(line)
      }

      // 三根针：时针最短最粗、分针居中、秒针最细最长且走强调色。
      // 长度取自 usdz（盘半径 0.925 → 50，scale 54.054）；粗细在 CSS 的
      // .dbw-hand-hour / -min / -sec 上（3.51 / 2.32 / 0.97），不写行内 style。
      // 三根针的「尾部」长度在 usdz 里完全一样，都是 0.1 → 5.41：这根针尾落在轴心
      // 另一侧的那一小截是对齐过的，早先给的 4.5 / 3 / 7.5 是目测反推的错值。
      // 每根针是一个 g（角度写在 g 上，线尾和尾巴点一起转）：针尾那一小段圆尾
      // 是「指针」和「一条直棍」的分界，秒针尤其看得出来。
      const handLine = (className, back, tip) => {
        const group = svgEl('g', className)
        const line = svgEl('line', 'dbw-hand-body')
        line.setAttribute('x1', String(center))
        line.setAttribute('y1', String(center + back))
        line.setAttribute('x2', String(center))
        line.setAttribute('y2', String(center - tip))
        group.appendChild(line)
        const tail = svgEl('circle', 'dbw-hand-tail')
        tail.setAttribute('cx', String(center))
        tail.setAttribute('cy', String(center + back))
        tail.setAttribute('r', '1.1')
        group.appendChild(tail)
        svg.appendChild(group)
        return group
      }
      const hourHand = handLine('dbw-hand-hour', 5.41, 24.86)
      const minHand = handLine('dbw-hand-min', 5.41, 35.14)
      const secHand = handLine('dbw-hand-sec', 5.41, 39.46)

      const hubRing = svgEl('circle', 'dbw-hub-ring')
      hubRing.setAttribute('cx', String(center))
      hubRing.setAttribute('cy', String(center))
      hubRing.setAttribute('r', '3.46')
      svg.appendChild(hubRing)
      const hub = svgEl('circle', 'dbw-hub')
      hub.setAttribute('cx', String(center))
      hub.setAttribute('cy', String(center))
      hub.setAttribute('r', '1.73')
      svg.appendChild(hub)

      const dateBox = node('div', 'dbw-date')
      const weekday = node('span', 'dbw-wd')
      const monthDay = node('span', 'dbw-md')
      dateBox.appendChild(weekday)
      dateBox.appendChild(monthDay)

      wrap.appendChild(svg)
      face.appendChild(wrap)
      face.appendChild(dateBox)

      // 秒针连续扫：用 getMilliseconds() 补足秒内小数，一帧一动而不是一秒一跳。
      let lastDay = -1
      const paint = (now) => {
        const second = now.getSeconds() + now.getMilliseconds() / 1000
        const minute = now.getMinutes() + second / 60
        const hour = (now.getHours() % 12) + minute / 60
        hourHand.setAttribute('transform', 'rotate(' + (hour * 30).toFixed(3) + ' 50 50)')
        minHand.setAttribute('transform', 'rotate(' + (minute * 6).toFixed(3) + ' 50 50)')
        secHand.setAttribute('transform', 'rotate(' + (second * 6).toFixed(3) + ' 50 50)')
        if (now.getDate() !== lastDay) {
          lastDay = now.getDate()
          weekday.textContent = WEEKDAYS[now.getDay()]
          monthDay.textContent = (now.getMonth() + 1) + '月' + now.getDate() + '日'
        }
      }
      return { el: face, paint }
    }

    // ── 数字款：HH:MM 大字 + 半透明冒号 + 小秒 + 日期行 ───────────────────
    // 字号用 cqmin：卡是 240×190 还是 360×256，同一套数按短边等比缩放。
    function digitalFace() {
      const face = node('div', 'dbw-face dbw-digital')
      const time = node('div', 'dbw-time')
      const big = node('span', 'dbw-hm')
      const hours = node('span')
      const colon = node('span', 'dbw-colon', ':')
      const minutes = node('span')
      big.appendChild(hours)
      big.appendChild(colon)
      big.appendChild(minutes)
      const seconds = node('span', 'dbw-sec')
      time.appendChild(big)
      time.appendChild(seconds)

      const dateRow = node('div', 'dbw-date-row')
      const weekday = node('span')
      const sep = node('span', 'dbw-sep', '·')
      const monthDay = node('span')
      dateRow.appendChild(weekday)
      dateRow.appendChild(sep)
      dateRow.appendChild(monthDay)

      face.appendChild(time)
      face.appendChild(dateRow)

      let lastKey = ''
      const paint = (now) => {
        const key = fmt2(now.getHours()) + fmt2(now.getMinutes()) + fmt2(now.getSeconds()) + '/' + now.getDate()
        if (key === lastKey) return
        lastKey = key
        hours.textContent = fmt2(now.getHours())
        minutes.textContent = fmt2(now.getMinutes())
        seconds.textContent = fmt2(now.getSeconds())
        weekday.textContent = WEEKDAYS[now.getDay()]
        monthDay.textContent = (now.getMonth() + 1) + '月' + now.getDate() + '日'
      }
      return { el: face, paint }
    }

    // ── 电子款：七段**真多边形**（不是 3×5 点阵）────────────────────────────
    //
    // 每段是一个端头斜切 45° 的六边形，熄灭段留 .075 的底，点亮段换前景色；
    // 秒位两格换成 systemOrange，字号按 0.55 缩。整套比例常量与原型一致：
    // 字高:字宽 1.72、笔画 0.152、端缩 0.15、间隔 0.093、冒号列 0.233、分隔 0.245。
    const SEG_ASPECT = 1.72
    const SEG_GAP = 0.093
    const SEG_COLON = 0.233
    const SEG_SEP = 0.245
    const SEG_THICK = 0.152
    const SEG_SMALL = 0.55
    const SEG_INSET = 0.15
    const SEG_KEYS = ['A', 'B', 'C', 'D', 'E', 'F', 'G']
    // 0..9 各点亮哪几段（A 上 / B 右上 / C 右下 / D 下 / E 左下 / F 左上 / G 中）
    const SEG_GLYPH = [
      'ABCDEF', 'BC', 'ABGED', 'ABGCD', 'FGBC',
      'AFGCD', 'AFGECD', 'ABC', 'ABCDEFG', 'ABCDFG'
    ]
    // 整行宽度（以字高 1 为单位）：4 个大字 + 3 个间隔 + 冒号列 + 分隔 + 2 个小字。
    const SEG_PLAN_W = 4 / SEG_ASPECT + 3 * SEG_GAP + SEG_COLON + SEG_SEP
      + 2 * (SEG_SMALL / SEG_ASPECT) + SEG_GAP * SEG_SMALL

    function segPolyH(x0, x1, cy, half) {
      return [[x0, cy], [x0 + half, cy - half], [x1 - half, cy - half], [x1, cy], [x1 - half, cy + half], [x0 + half, cy + half]]
    }

    function segPolyV(cx, y0, y1, half) {
      return [[cx, y0], [cx + half, y0 + half], [cx + half, y1 - half], [cx, y1], [cx - half, y1 - half], [cx - half, y0 + half]]
    }

    function segPoints(points) {
      return points.map((point) => point[0] + ',' + point[1]).join(' ')
    }

    // 一个字格的七段几何：坐标原点在左上角，y 向下。
    function segGeom(x, y, w, h, thick) {
      const half = thick / 2
      const inset = thick * SEG_INSET
      const midY = y + h / 2
      const top = y + half
      const bottom = y + h - half
      const left = x + half
      const right = x + w - half
      const innerLeft = left + inset
      const innerRight = right - inset
      const upperFrom = top + inset
      const upperTo = midY - inset
      const lowerFrom = midY + inset
      const lowerTo = bottom - inset
      return {
        A: segPolyH(innerLeft, innerRight, top, half),
        B: segPolyV(right, upperFrom, upperTo, half),
        C: segPolyV(right, lowerFrom, lowerTo, half),
        D: segPolyH(innerLeft, innerRight, bottom, half),
        E: segPolyV(left, lowerFrom, lowerTo, half),
        F: segPolyV(left, upperFrom, upperTo, half),
        G: segPolyH(innerLeft, innerRight, midY, half)
      }
    }

    function electronicFace() {
      const face = node('div', 'dbw-face dbw-electro')
      const svg = svgEl('svg')
      // viewBox 高度留到 1.0；秒位抬升 0.035 会顶到 -0.035，所以上边留 .06 的余量。
      svg.setAttribute('viewBox', '-0.02 -0.06 ' + (SEG_PLAN_W + 0.04).toFixed(3) + ' 1.12')
      svg.setAttribute('preserveAspectRatio', 'xMidYMid meet')
      svg.setAttribute('aria-hidden', 'true')

      // 行布局：HH:MM 的四格 + 冒号 + 分隔 + 秒的两小格。
      const plan = [
        { width: 1 / SEG_ASPECT, gap: 0 },
        { width: 1 / SEG_ASPECT, gap: SEG_GAP },
        { colon: true },
        { width: 1 / SEG_ASPECT, gap: SEG_GAP },
        { width: 1 / SEG_ASPECT, gap: SEG_GAP },
        { sep: true },
        { width: SEG_SMALL / SEG_ASPECT, gap: 0, small: true },
        { width: SEG_SMALL / SEG_ASPECT, gap: SEG_GAP * SEG_SMALL, small: true }
      ]
      const cells = []
      let cursor = 0
      for (const step of plan) {
        if (step.colon) {
          const size = 0.145
          for (const centerY of [0.325, 0.625]) {
            const dot = svgEl('rect', 'dbw-dot')
            dot.setAttribute('x', String(cursor + (SEG_COLON - size) / 2))
            dot.setAttribute('y', String(centerY - size / 2))
            dot.setAttribute('width', String(size))
            dot.setAttribute('height', String(size))
            dot.setAttribute('rx', String(size * 0.22))
            svg.appendChild(dot)
          }
          cursor += SEG_COLON
          continue
        }
        if (step.sep) {
          cursor += SEG_SEP
          continue
        }
        cursor += step.gap
        const height = step.small ? SEG_SMALL : 1
        const top = 1 - height + (step.small ? 0.035 : 0)
        const thick = SEG_THICK * (step.small ? SEG_SMALL * 1.06 : 1)
        const geom = segGeom(cursor, top, step.width, height, thick)
        const lit = {}
        for (const key of SEG_KEYS) {
          const points = segPoints(geom[key])
          const off = svgEl('polygon', 'dbw-seg-off')
          off.setAttribute('points', points)
          svg.appendChild(off)
          const on = svgEl('polygon', step.small ? 'dbw-seg-on dbw-sec-seg' : 'dbw-seg-on')
          on.setAttribute('points', points)
          on.style.display = 'none'
          svg.appendChild(on)
          lit[key] = on
        }
        cells.push(lit)
        cursor += step.width
      }

      const meta = node('div', 'dbw-meta')
      const weekday = node('span')
      const sep = node('span', 'dbw-sep', '·')
      const monthDay = node('span')
      meta.appendChild(weekday)
      meta.appendChild(sep)
      meta.appendChild(monthDay)

      face.appendChild(svg)
      face.appendChild(meta)

      let lastKey = ''
      const paint = (now) => {
        const text = fmt2(now.getHours()) + fmt2(now.getMinutes()) + fmt2(now.getSeconds())
        const key = text + '/' + now.getDate()
        if (key === lastKey) return
        lastKey = key
        for (let index = 0; index < cells.length; index += 1) {
          const glyph = SEG_GLYPH[Number(text.charAt(index))] || ''
          for (const segKey of SEG_KEYS) {
            cells[index][segKey].style.display = glyph.indexOf(segKey) >= 0 ? '' : 'none'
          }
        }
        weekday.textContent = WEEKDAYS[now.getDay()]
        monthDay.textContent = (now.getMonth() + 1) + '月' + now.getDate() + '日'
      }
      return { el: face, paint }
    }

    // ── 便签卡：textarea 铺满、透明底、聚焦 1px 内描边、右下字数 ───────────
    // 聚焦描边不用 outline（会溢出圆角）也不用外投影（全局禁用），
    // 而是让外层恒有 1px 透明边框、聚焦时只换颜色 —— 不跳版。
    function noteFace() {
      const wrap = node('div', 'dbw-face dbw-note')
      const area = node('textarea', 'dbutler-notes')
      area.placeholder = '写点什么（只存本机，不上报）'
      area.value = loadNotes()
      area.spellcheck = false
      area.setAttribute('aria-label', '便签')
      const count = node('span', 'dbw-count')
      const sync = () => {
        const length = area.value.length
        wrap.dataset.hasText = length > 0 ? 'true' : 'false'
        count.textContent = length > 0 ? String(length) : ''
      }
      area.addEventListener('input', () => {
        sync()
        if (notesTimer) clearTimeout(notesTimer)
        notesTimer = setTimeout(() => {
          notesTimer = 0
          saveNotes(area.value)
        }, 300)
      })
      wrap.appendChild(area)
      wrap.appendChild(count)
      sync()
      return { el: wrap, paint: () => {} }
    }

    function buildClockFace(style) {
      if (style === 'analog') return analogFace()
      if (style === 'electronic') return electronicFace()
      return digitalFace()
    }

    function renderClockBody(now, spec) {
      const target = spec || state.widgets.find((item) => typeOfSpec(item) === 'clock')
      if (!target) return
      const card = cards.get(target.key)
      if (!card) return
      const body = card.querySelector('[data-body]')
      if (!body) return
      const stamp = now instanceof Date ? now : new Date()
      const style = clockChoice(target)
      let view = clockViews.get(target.key)
      // 款式没变、骨架还在原位：只重绘内容，不重建 DOM（否则每次秒变闪一下）。
      if (!view || view.style !== style || body.firstChild !== view.el) {
        body.textContent = ''
        const built = buildClockFace(style)
        view = { style, el: built.el, paint: built.paint }
        clockViews.set(target.key, view)
        body.appendChild(view.el)
      }
      view.paint(stamp)
    }

    // 数字 / 电子：只在秒变时更新（内部再按 key 去重，连秒变都省一半）。
    function updateClockTexts(now) {
      for (const spec of visibleSpecs()) {
        if (typeOfSpec(spec) !== 'clock' || clockChoice(spec) === 'analog') continue
        const view = clockViews.get(spec.key)
        if (view) view.paint(now)
      }
    }

    // 指针款每帧都动：秒针连续扫，靠 getMilliseconds() 补亚秒。
    function updateClockHands(now) {
      for (const spec of visibleSpecs()) {
        if (typeOfSpec(spec) !== 'clock' || clockChoice(spec) !== 'analog') continue
        const view = clockViews.get(spec.key)
        if (view) view.paint(now)
      }
    }

    // ── 便签卡 ───────────────────────────────────────────────────────────
    // 所有便签卡共用一份本地存储（同样的 textarea、同样的 300ms 落盘、同样的字数），
    // noteFace() 只建一次面，这里只负责挂到卡身里。
    function renderNotesBody(spec) {
      const body = bodies.get(bodyKeyOf(spec, 'notes'))
      if (!body) return
      if (body.dataset.notes === '1') return
      body.dataset.notes = '1'
      body.textContent = ''
      body.appendChild(noteFace().el)
    }

    // ── 仪表盘：把 /dashboard 的八项指标压成一张紧凑表 ────────────────────
    //
    // 端点的真实形状（实测）：`{schemaVersion, generatedAt, mode, readOnly, metrics: [...]}`，
    // `metrics` 是**数组**，每项 `{id, label, available, unit?, value?, reason?}`。
    // 不可得的照实写「不可得」+ 原因，绝不填 0。
    function renderDashboard(spec) {
      const body = bodies.get(bodyKeyOf(spec, 'dashboard'))
      if (!body) return
      body.textContent = ''

      if (dashboardState.phase === 'error') {
        body.appendChild(mutedLine(errorText(dashboardState)))
        const retry = node('button', 'dbutler-btn', '重试')
        retry.type = 'button'
        retry.dataset.tone = 'accent'
        retry.style.marginTop = '8px'
        retry.addEventListener('click', () => { refreshDashboard() })
        body.appendChild(retry)
        return
      }
      if (dashboardState.phase !== 'ready') {
        body.appendChild(mutedLine(dashboardState.phase === 'loading' ? '读取中…' : '等待读取…'))
        return
      }

      const data = dashboardState.data
      const metrics = data && Array.isArray(data.metrics) ? data.metrics : null
      if (!metrics) {
        body.appendChild(mutedLine('数据源未接入：/dashboard 响应里没有 metrics 数组'))
        return
      }

      const wrapper = node('div', 'dbutler-dash')
      for (const metric of metrics) {
        if (!isPlainObject(metric)) continue
        const row = node('div', 'dbutler-dash-row')
        row.appendChild(node('span', 'dbutler-dash-k', textOf(metric.label) || textOf(metric.id) || '未命名指标'))
        const cell = node('span', 'dbutler-dash-v')
        if (metric.available === true) {
          const summary = textOf(metric.summary) || textOf(metric.text)
          if (summary) {
            cell.textContent = summary
          } else if (metric.value !== undefined && metric.value !== null) {
            cell.textContent = String(metric.value) + (textOf(metric.unit) ? ' ' + textOf(metric.unit) : '')
          } else {
            cell.textContent = '有数据（端点未给数值）'
            cell.dataset.tone = 'off'
          }
        } else {
          cell.textContent = '不可得'
          cell.dataset.tone = 'off'
          // 原因放进 title，鼠标停一下能看全；卡片里不堆长句。
          cell.title = textOf(metric.reason) || '端点未给原因'
        }
        row.appendChild(cell)
        wrapper.appendChild(row)
      }
      body.appendChild(wrapper)

      const version = data.schemaVersion
      if (Number.isFinite(version)) body.appendChild(mutedLine('快照 schemaVersion ' + version))
      const unavailable = metrics.filter((metric) => isPlainObject(metric) && metric.available !== true).length
      if (unavailable > 0) {
        body.appendChild(noteLine('八项里有 ' + unavailable + ' 项拿不到：宿主没把对应数据落盘，鼠标停在「不可得」上看原因'))
      }
    }

    async function refreshDashboard() {
      if (isLoading(dashboardState)) return
      markLoading(dashboardState)
      renderAllOfType('dashboard')
      try {
        dashboardState.data = await callBridge('dashboard', {})
        dashboardState.error = ''
        dashboardState.phase = 'ready'
      } catch (error) {
        dashboardState.data = null
        dashboardState.error = error instanceof Error ? error.message : String(error)
        dashboardState.phase = 'error'
      }
      renderAllOfType('dashboard')
    }

    // ── 灯柱：语音拾音 / 任务 token 速率 ──────────────────────────────────
    //
    // 两种语义靠明度区分（浅=语音、深=任务），不换配色方案 —— 主题仍只跟随宿主。
    // 任务态的列一律来自 /rate 的 runs，每列一个 run，标签是端点给的原文
    // （`任务 <runId 前 6 位>`）。端点没就绪就如实说，不画 0 高度柱。
    const LAMP_MAX_COLUMNS = 24

    // 灯柱：不是小组件，是一条常驻细条（位置在 .dbutler-strip 里定）。
    // 语音态浅色拾音柱；任务态深色柱，柱高 = 每分钟输出 token 数按窗口峰值归一。
    function renderLampStrip() {
      if (!strip) return
      strip.textContent = ''
      delete strip.dataset.resting
      const mode = voice.active ? 'voice' : 'task'
      strip.dataset.mode = mode
      const holder = node('div', 'dbutler-lamp')
      holder.dataset.mode = mode

      if (mode === 'voice') {
        const level = voice.level
        const count = 32
        for (let index = 0; index < count; index += 1) {
          const column = node('div', 'dbutler-lamp-col')
          const wave = Math.abs(Math.sin((index / count) * Math.PI * 2))
          const bar = node('div', 'dbutler-lamp-bar')
          bar.style.height = Math.max(2, Math.round(level * wave * 100)) + '%'
          column.appendChild(bar)
          holder.appendChild(column)
        }
        strip.appendChild(holder)
        return
      }

      if (rateState.phase === 'error') {
        strip.appendChild(mutedLine(errorText(rateState)))
        return
      }
      // 还没有速率数据（首帧 / 正在拉）也画静息态：否则细条会先空一下再冒出来。
      // 静息态的柱高必须 ≥6px：3px 在 2 倍屏上只有 6 个物理像素、乘 .22 亮度后
      // 与背景几乎同色（实测亮度差 <5 级），真机上看就是没画。6px + .35 才成形。
      // 与 CSS 的 .dbutler-strip[data-resting] 那几条是同一个决定的两半，改一处要改另一处。
      const RESTING_BAR_HEIGHT = '6px'
      const drawResting = (caption) => {
        strip.dataset.resting = 'true'
        for (let index = 0; index < LAMP_MAX_COLUMNS; index += 1) {
          const column = node('div', 'dbutler-lamp-col')
          const bar = node('div', 'dbutler-lamp-bar')
          bar.style.height = RESTING_BAR_HEIGHT
          column.appendChild(bar)
          holder.appendChild(column)
        }
        strip.appendChild(holder)
        strip.appendChild(mutedLine(caption))
      }
      if (rateState.phase !== 'ready') {
        drawResting('正在看有没有任务在跑…')
        return
      }
      const runs = rateState.data && Array.isArray(rateState.data.runs) ? rateState.data.runs : []
      // 没有任务跑的时候不再把整条细条藏掉：藏掉等于这条不存在，用户既不知道它是什么，
      // 也不知道它在等任务（早先只在有任务时才画，默认关着的情况下等于永远看不见）。
      // 改成静息态：24 根 6px 空柱 + 一条底线 + 一句 muted 说明；位置、列宽都与有任务时一致。
      if (runs.length === 0) {
        drawResting('现在没有在跑的任务')
        return
      }
      const columns = runs.slice(0, LAMP_MAX_COLUMNS)
      let peak = 0
      for (const run of columns) {
        const list = run && Array.isArray(run.columns) ? run.columns : []
        for (const item of list) {
          if (Number.isFinite(item.tokensPerMinute) && item.tokensPerMinute > peak) peak = item.tokensPerMinute
        }
      }
      for (const run of columns) {
        const list = run && Array.isArray(run.columns) ? run.columns : []
        for (const item of list) {
          const column = node('div', 'dbutler-lamp-col')
          const bar = node('div', 'dbutler-lamp-bar')
          const value = Number.isFinite(item.tokensPerMinute) ? item.tokensPerMinute : 0
          // 柱高按窗口内峰值归一：全零时给一条细线，不假装有流量。
          bar.style.height = peak > 0 ? Math.max(3, Math.round((value / peak) * 100)) + '%' : '3px'
          bar.title = textOf(item.label) + ' · ' + value + ' tok/min' + (Number.isFinite(item.samples) ? '（' + item.samples + ' 个样本）' : '')
          column.appendChild(bar)
          holder.appendChild(column)
        }
      }
      strip.appendChild(holder)
    }

    async function refreshRate() {
      if (isLoading(rateState)) return
      markLoading(rateState)
      renderLampStrip()
      try {
        rateState.data = await callBridge('rate', {})
        rateState.error = ''
        rateState.phase = 'ready'
      } catch (error) {
        rateState.data = null
        rateState.error = error instanceof Error ? error.message : String(error)
        rateState.phase = 'error'
      }
      renderLampStrip()
    }

    // ── 语音拾音：读宿主官方语音输入插件的拾音结果 ───────────────────────
    //
    // 上一版这里自己 getUserMedia + AudioContext + AnalyserNode，而宿主自带的官方语音输入
    // 插件（@deepseek-ai/dsh-experimental-client-ui-voice-input，默认启用）本来就在做同一件事。
    // 两处同时申请麦克风要争设备，且系统只弹一次权限框 —— 第二个请求可能拿到一条静音流，
    // 于是灯柱亮着、柱子却对说话没反应（那是一盏假灯）。现在只读官方插件的 DOM：
    // 它画波形，我们从它的线条几何反推 level，不再申请任何设备。
    const OFFICIAL_VOICE_SELECTOR = '[data-voice-activity]'
    // 只有 recording 算「在拾音」。requesting 还没拿到流、transcribing 已在等识别结果，
    // 这两段的波形是停的，算进来会让灯柱在「其实没在听」的时候亮着。
    const OFFICIAL_RECORDING_PHASES = ['recording']
    // 观察模式的收工上限：1200 帧（rAF 跑满时约 20 秒）还见不到官方节点就收手。
    // 用户可能点完麦克风就去忙别的了，不能留一条 rAF 无限空转。
    const OFFICIAL_WAIT_FRAMES = 1200

    // 官方容器只在录音时渲染，idle 时节点根本不存在 —— 所以「找不到」是常态而不是错误，
    // 更不能因此结束观察（否则用户每次都得先按官方麦克风、再点灯柱，顺序反过来就失效）。
    function officialVoiceNode() {
      return typeof document === 'undefined' ? null : document.querySelector(OFFICIAL_VOICE_SELECTOR)
    }

    /**
     * 从官方波形反推拾音电平。
     *
     * 它自己算 RMS（getFloatTimeDomainData + sqrt(mean(x²))），再把 level 映射成每根线的
     * 半高：`height = 1 + Math.min(1, level * 5) * 17`，随后 `y1 = 20 - height`。
     * 80 根线共用同一个 level，所以任取一根都能反解；这里对全部线条求均值，顺便把个别
     * 还没被这一帧写过的线条摊薄掉。静音时 height = 1（y1 = 19、y2 = 21）→ level 0。
     */
    function officialVoiceLevel(node) {
      if (!node || typeof node.querySelectorAll !== 'function') return 0
      const lines = node.querySelectorAll('svg line')
      if (!lines || lines.length === 0) return 0
      let sum = 0
      let counted = 0
      for (let index = 0; index < lines.length; index += 1) {
        const y1 = Number(lines[index].getAttribute('y1'))
        if (!Number.isFinite(y1)) continue
        const height = 20 - y1
        sum += Math.min(1, Math.max(0, (height - 1) / 17 / 5))
        counted += 1
      }
      return counted === 0 ? 0 : sum / counted
    }

    // 观察模式只读官方 DOM，不持有任何媒体资源；stream/context/analyser 三个字段留给
    // startVoiceOwn() 那条兜底路径（现在没有调用点，见下文）。
    const voice = {
      active: false,
      level: 0,
      stream: null,
      context: null,
      analyser: null,
      frame: 0,
      observer: false,
      observedFrames: 0
    }

    // 上一帧画到哪儿了：level 量化成 1/32 台阶再比，避免每帧重建 32 个柱节点。
    // 放在 voice 外面是因为它只是绘制簿记，不属于「拾音状态」。
    let voicePaintedStep = -1
    let voicePaintedActive = null

    // 台阶或语音态真的变了才重画；细条每次都要，按钮只在语音态翻面时重画
    // （按钮文案跟着 active 走，柱子高度不跟它走）。
    function paintVoice(step) {
      const activeChanged = voice.active !== voicePaintedActive
      if (step === voicePaintedStep && !activeChanged) return
      voicePaintedStep = step
      voicePaintedActive = voice.active
      renderLampStrip()
    }

    function stopVoice() {
      if (voice.frame) { cancelAnimationFrame(voice.frame); voice.frame = 0 }
      if (voice.stream) {
        for (const track of voice.stream.getTracks()) track.stop()
        voice.stream = null
      }
      if (voice.context) {
        voice.context.close().catch(() => {})
        voice.context = null
      }
      voice.analyser = null
      voice.observer = false
      voice.observedFrames = 0
      voicePaintedStep = -1
      voicePaintedActive = null
      voice.level = 0
      voice.active = false
      renderLampStrip()
    }

    // 观察模式：每帧去看官方插件在不在、在什么阶段、波形多高。
    function pumpVoiceObserved() {
      if (!voice.observer) return
      voice.frame = requestAnimationFrame(pumpVoiceObserved)
      const official = officialVoiceNode()
      if (!official) {
        // 官方节点还没出现（用户尚未按官方麦克风）。这里必须继续循环，
        // 只在「状态真的变了」时重画，免得空转期间也每帧重建 DOM。
        voice.observedFrames += 1
        if (voice.observedFrames >= OFFICIAL_WAIT_FRAMES) {
          stopVoice()
          announce('没等到官方语音输入的录音状态，灯柱留在任务态')
          return
        }
        voice.active = false
        voice.level = 0
        paintVoice(0)
        return
      }
      // 见到节点就把等待计数清零：节点消失再出现（连续说两段）不该累积到收工。
      voice.observedFrames = 0
      const phase = textOf(official.getAttribute ? official.getAttribute('data-voice-activity') : '')
      voice.active = OFFICIAL_RECORDING_PHASES.includes(phase)
      voice.level = voice.level * 0.6 + officialVoiceLevel(official) * 0.4
      paintVoice(Math.round(voice.level * 32))
    }

    // 单机兜底：宿主没有官方语音插件（或它被卸掉）时才用这条路 —— 自己申请麦克风、
    // 自己建 AnalyserNode。**当前没有任何调用点**，保留是因为删掉之后真机没有插件可用时
    // 要重新写一遍权限、AudioContext、RMS 三件事；将来接一个「检测不到官方插件」的开关即可复用。
    async function startVoiceOwn() {
      const devices = typeof navigator !== 'undefined' ? navigator.mediaDevices : null
      if (!devices || typeof devices.getUserMedia !== 'function') {
        announce('这台机器拿不到麦克风（navigator.mediaDevices 缺失），灯柱留在任务态')
        return
      }
      try {
        // 先播一句再等权限：浏览器弹权限框期间会一直挂着，不播用户不知道点生效了没有。
        announce('正在申请麦克风权限…')
        const stream = await devices.getUserMedia({ audio: true })
        const Ctx = window.AudioContext || window.webkitAudioContext
        if (!Ctx) {
          for (const track of stream.getTracks()) track.stop()
          announce('浏览器不支持 AudioContext，灯柱留在任务态')
          return
        }
        const context = new Ctx()
        const analyser = context.createAnalyser()
        analyser.fftSize = 1024
        context.createMediaStreamSource(stream).connect(analyser)
        voice.stream = stream
        voice.context = context
        voice.analyser = analyser
        voice.active = true
        voice.level = 0
        announce('开始拾音')
        renderLampStrip()
        pumpVoice()
      } catch (error) {
        // 拒权、无设备、被系统占用都走到这里：静默回落任务态，只播报一句原因。
        voice.active = false
        voice.level = 0
        renderLampStrip()
        announce('没拿到麦克风权限（' + (error && error.message ? error.message : error) + '），灯柱留在任务态')
      }
    }

    // startVoiceOwn() 的采样循环（同上，只在兜底路径里跑）。
    function pumpVoice() {
      if (!voice.active || !voice.analyser) return
      voice.frame = requestAnimationFrame(pumpVoice)
      const buffer = new Uint8Array(voice.analyser.frequencyBinCount)
      voice.analyser.getByteTimeDomainData(buffer)
      let peak = 0
      for (let index = 0; index < buffer.length; index += 1) {
        const value = Math.abs(buffer[index] - 128) / 128
        if (value > peak) peak = value
      }
      // 轻微平滑，避免柱子在帧与帧之间抖成噪点。
      voice.level = voice.level * 0.6 + peak * 0.4
      renderLampStrip()
    }

    async function startVoice() {
      // 灯柱不是小组件，开关在设置里（state.lampbar）。没开就没有地方显示拾音，
      // 硬开只会白申请一次麦克风权限。
      if (state.lampbar !== true) {
        announce('先在设置里打开灯柱，再开麦克风')
        return
      }
      // 观察中也要能停：官方节点在 requesting/idle 之间会闪一下，那时 voice.active 是 false，
      // 只看 active 会让第二次点击变成「重新开始观察」而不是「停止」。
      if (voice.observer || voice.active) {
        stopVoice()
        announce('已停止跟随拾音')
        return
      }
      // 优先走观察模式：不申请设备，只跟随官方语音插件的拾音结果。
      voice.observer = true
      voice.observedFrames = 0
      // 先把细条切到语音态：用户点完立刻要有反馈，而不是等到官方真的开始录音。
      voice.active = true
      voice.level = 0
      voicePaintedStep = -1
      voicePaintedActive = null
      announce('灯柱跟随官方语音输入（在输入框旁按下麦克风键开始说话）')
      renderLampStrip()
      pumpVoiceObserved()
    }

    // ── 语音朗读 ─────────────────────────────────────────────────────────
    //
    // 三件事分开：合成（宿主进程里问小米 MiMo，浏览器这侧一次 POST 拿一段 MP3）、
    // 播放（自己排队，一句一段）、兜底（云端不通就用系统语音，绝不留「点了没声」）。
    // 密钥永远不进城：设置页只把用户输入的那一串发上去，回包只给 hasApiKey 布尔。

    /** 能力快照：开关、有没有配密钥、有哪些音色。拿不到只记错误，不弹窗、不挡别的事。 */
    async function refreshSpeech() {
      if (isLoading(speechState)) return
      markLoading(speechState)
      renderSettings()
      try {
        const data = await callBridge('speech-capabilities', {})
        speechState.data = data
        speechState.error = ''
        speechState.phase = 'ready'
        applySpeechSnapshot(data)
      } catch (error) {
        speechState.data = null
        speechState.error = messageOf(error)
        speechState.phase = 'error'
      }
      renderSettings()
    }

    /** 把端回的 speech 段并进本地镜像。端没给的字段一律不动（它是唯一真源）。 */
    function applySpeechSnapshot(data) {
      const source = isPlainObject(data) && isPlainObject(data.speech) ? data.speech : data
      if (!isPlainObject(source)) return
      if (typeof source.enabled === 'boolean') speechSettings.enabled = source.enabled
      if (typeof source.autoPlay === 'boolean') speechSettings.autoPlay = source.autoPlay
      if (typeof source.rate === 'number' && isFinite(source.rate)) speechSettings.rate = source.rate
      if (typeof source.volume === 'number' && isFinite(source.volume)) speechSettings.volume = source.volume
      if (typeof source.voice === 'string') speechSettings.voice = source.voice
      if (typeof source.instruction === 'string') speechSettings.instruction = source.instruction
      if (speechSettings.autoPlay) startAutoRead()
      else stopAutoRead()
    }

    /** 音色清单：端给了就用端的（真源），没给就用本地那份兜底 8 条。 */
    function speechVoices() {
      const data = speechState.data
      const list = data && Array.isArray(data.voices) ? data.voices : []
      const clean = list
        .filter((item) => isPlainObject(item) && textOf(item.value))
        .map((item) => ({
          value: textOf(item.value),
          label: textOf(item.label) || textOf(item.value),
          summary: textOf(item.summary),
        }))
      return clean.length > 0 ? clean : SPEECH_VOICES
    }

    function speechConfigured() {
      const data = speechState.data
      if (!isPlainObject(data)) return false
      return data.configured === true
    }

    function speechHasKey() {
      const data = speechState.data
      return isPlainObject(data) && data.hasApiKey === true
    }

    /** 念之前先洗一遍：代码块读出来是一串符号噪音，去掉；整段空白也不念。 */
    function cleanSpeechText(text) {
      const raw = typeof text === 'string' ? text : String(text === undefined || text === null ? '' : text)
      return raw.replace(/\u0060{3}[\s\S]*?\u0060{3}/g, ' ').replace(/\s+/g, ' ').trim()
    }

    /**
     * 把一段字念出来。
     *
     * 合成走自己的 fetch，不走 callBridge：桥那 8 秒是为只读快照定的，一段长文合成
     * 常常要十几秒，用桥等于每次都判超时。这里自己带 45 秒上限。
     */
    async function sayText(text, options) {
      if (speechSettings.enabled !== true) return
      const spoken = cleanSpeechText(text)
      if (!spoken) return
      const body = { text: spoken }
      const voice = textOf(options && options.voice) || speechSettings.voice
      if (voice) body.voice = voice
      const instruction = textOf(options && options.instruction) || speechSettings.instruction
      if (instruction) body.instruction = instruction
      // 没配密钥的机器上，问一次端点只会白等一个 409：直接走系统语音。
      if (!speechConfigured()) {
        speakLocal(spoken)
        return
      }
      let res = null
      try {
        res = await fetch(new URL('api/dsh-butler/speech', document.baseURI).toString(), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(SPEECH_TIMEOUT_MS),
        })
      } catch (error) {
        // 超时与断网都走这条：云端没出声，也不能让界面哑掉。
        announce('语音合成没响应，先用系统语音')
        speakLocal(spoken)
        return
      }
      if (!res.ok) {
        let code = ''
        let message = ''
        try {
          const payload = await res.json()
          code = textOf(payload && payload.code)
          message = textOf(payload && payload.message)
        } catch (error) {
          code = ''
          message = ''
        }
        announce('没念出来：' + (message || code || 'HTTP ' + res.status) + '，先用系统语音')
        speakLocal(spoken)
        return
      }
      let blob = null
      try {
        blob = await res.blob()
      } catch (error) {
        announce('语音回包读不出来，先用系统语音')
        speakLocal(spoken)
        return
      }
      enqueueSpeech(blob)
    }

    /** 一句一段排队；超过上限先丢最旧的 —— 用户要听的是刚说的那句，不是十分钟前那句。 */
    function enqueueSpeech(blob) {
      if (!blob || typeof blob.size !== 'number' || blob.size === 0) return
      speechQueue.push(blob)
      while (speechQueue.length > SPEECH_MAX_QUEUE) speechQueue.shift()
      if (!speechPlaying) playNextSpeech()
    }

    function speechObjectUrlSupported() {
      return typeof URL !== 'undefined' && URL && typeof URL.createObjectURL === 'function'
    }

    /** 交出去的地址必须回来：创建只有一处，释放也只有这一处（两条出口都走它）。 */
    function releaseSpeechUrl(url) {
      if (!url) return
      URL.revokeObjectURL(url)
    }

    /** 播下一段。每一条出口（播完 / 出错 / 起不来）都要先释放 URL 再往下走。 */
    function playNextSpeech() {
      if (speechPlaying) return
      const blob = speechQueue.shift()
      if (!blob) return
      if (!speechObjectUrlSupported() || typeof Audio !== 'function') return
      const url = URL.createObjectURL(blob)
      const audio = new Audio(url)
      speechAudio = audio
      speechPlaying = true
      audio.playbackRate = speechSettings.rate
      audio.volume = speechSettings.volume
      const done = () => {
        releaseSpeechUrl(url)
        if (speechAudio === audio) speechAudio = null
        speechPlaying = false
        playNextSpeech()
      }
      audio.onended = done
      audio.onerror = done
      const started = audio.play()
      if (started && typeof started.catch === 'function') {
        started.catch(() => { done() })
      }
    }

    /** 停：清队列、停当前、放 URL，系统语音也一起掐掉。 */
    function stopSpeech() {
      speechQueue = []
      if (speechAudio) {
        const audio = speechAudio
        speechAudio = null
        try {
          audio.pause()
        } catch (error) {
          // 已经停了就算了。
        }
        // 播完那条路径也会释放；掐断时自己这一份必须当场放掉，不等下一段。
        releaseSpeechUrl(audio.src)
      }
      speechPlaying = false
      if (typeof window !== 'undefined' && window && window.speechSynthesis &&
        typeof window.speechSynthesis.cancel === 'function') {
        window.speechSynthesis.cancel()
      }
    }

    /**
     * 兜底：系统语音。没有合成服务、或者云端这次没回来，就用它把这段念完 ——
     * 同一句话两秒内不重复念，否则一次重渲染就能把同一段播成一串回声。
     */
    function speakLocal(text) {
      const said = cleanSpeechText(text)
      if (!said) return
      const now = Date.now()
      if (said === speechLocalText && now - speechLocalAt < 2000) return
      speechLocalText = said
      speechLocalAt = now
      const synth = typeof window !== 'undefined' && window ? window.speechSynthesis : null
      const Utterance = typeof window !== 'undefined' && window ? window.SpeechSynthesisUtterance : null
      if (!synth || typeof synth.speak !== 'function' || typeof Utterance !== 'function') {
        announce('这台机器没有可用的系统语音')
        return
      }
      const utterance = new Utterance(said)
      utterance.lang = 'zh-CN'
      utterance.rate = speechSettings.rate
      utterance.volume = speechSettings.volume
      synth.speak(utterance)
    }

    /** 自动朗读：盯 [data-chat-running]，它消失的那一刻就是「这一轮助手说完了」。 */
    function startAutoRead() {
      if (autoReadObserver) return
      if (typeof MutationObserver !== 'function' || !document.body) return
      autoReadObserver = new MutationObserver(() => {
        if (speechSettings.autoPlay !== true) return
        if (speechReadScheduled) return
        speechReadScheduled = true
        queueMicrotask(() => {
          speechReadScheduled = false
          maybeReadLatest()
        })
      })
      autoReadObserver.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-chat-running'],
      })
    }

    function stopAutoRead() {
      if (autoReadObserver) {
        autoReadObserver.disconnect()
        autoReadObserver = null
      }
      speechReadScheduled = false
      speechArmed = false
    }

    /** 宿主还在跑就只是武装；刚刚跑完（武装过又松开）才念最后一条助手消息。 */
    function maybeReadLatest() {
      if (speechSettings.autoPlay !== true) return
      if (document.querySelector('[data-chat-running]')) {
        speechArmed = true
        return
      }
      if (!speechArmed) return
      speechArmed = false
      const nodes = document.querySelectorAll('[data-chat-flow-kind="assistant"]')
      const last = nodes.length > 0 ? nodes[nodes.length - 1] : null
      if (!last) return
      const text = cleanSpeechText(last.innerText)
      if (!text || text === speechLastText) return
      speechLastText = text
      sayText(text)
    }

    /**
     * 写语音设置：只把改动的字段发上去（宿主那边深合并）。
     *
     * 只有端明确回 saved === true 才算存下 —— 界面先跳、盘没写上是用户最难受的一种失败：
     * 他以为配好了，下次重启发现又回到默认。
     */
    async function saveSpeech(patch) {
      try {
        const data = await callBridge('settings', { speech: patch })
        if (!isPlainObject(data) || data.saved !== true) {
          speechNotice = {
            ok: false,
            text: '没存下来：' + (data && textOf(data.message) ? textOf(data.message) : '端没说原因'),
          }
          announce(speechNotice.text)
          renderSettings()
          return speechNotice
        }
        const stored = isPlainObject(data.settings) && isPlainObject(data.settings.speech)
          ? data.settings.speech
          : (isPlainObject(data.speech) ? data.speech : null)
        if (stored) {
          applySpeechSnapshot(stored)
          // 能力快照（有没有密钥、能不能合成）也跟着这一份走，省一次刷新。
          const merged = Object.assign({}, isPlainObject(speechState.data) ? speechState.data : {})
          if (typeof stored.hasApiKey === 'boolean') merged.hasApiKey = stored.hasApiKey
          if (typeof stored.enabled === 'boolean') merged.enabled = stored.enabled
          if (typeof stored.configured === 'boolean') merged.configured = stored.configured
          speechState.data = merged
          speechState.phase = 'ready'
        }
        speechNotice = { ok: true, text: '语音设置已存下' }
      } catch (error) {
        speechNotice = { ok: false, text: '没存下来：' + messageOf(error) }
      }
      announce(speechNotice.text)
      renderSettings()
      return speechNotice
    }

    // ── 静默模式 ─────────────────────────────────────────────────────────
    //
    // 静默是在**装配期**读一次设置决定的（src/index.js 里 readSettingsSync → silent：
    // 起不起后台投递器、订不订终态事件、巡不巡台，都在 apply 那一刻定死）。
    // 所以这里写盘成功 ≠ 立刻安静，界面上必须把这句「重开桌面端才生效」写出来 ——
    // 否则用户点完开关发现它还在动，只会判这个开关坏了。
    //
    // 值只认「端回的那份设置」：不在这里自己拼一个 silent 塞进本地快照，
    // 万一服务端归一成了别的结果，界面就该照实显示端上的那一份。
    let silentNotice = null

    function silentNow() {
      const settings = settingsState.data && isPlainObject(settingsState.data.settings)
        ? settingsState.data.settings
        : null
      return Boolean(settings && settings.silent === true)
    }

    // ── 权限档位 ─────────────────────────────────────────────────────────
    //
    // 三档的文字说明**不在这一层写**：它跟着 `permissionModeLabel` 从服务端下来，
    // 而那一句的唯一产出点是 src/core/permission.js 的 describeMode —— 它和 gateFor
    // 在同一层、改行为就得改它。客户端再抄一份的后果是"面板说会问你、实际不问"，
    // 而用户会照面板那句话去判断风险。
    //
    // 与静默同一个生效时机：装配期读一次，改完要重开桌面端。所以保存成功后
    // 端会回 `appliesAfterRestart`，界面上那句提示也据此写。
    let modeNotice = null

    function modeNow() {
      const w = whoamiState.data
      if (isPlainObject(w) && typeof w.activePermissionMode === 'string') return w.activePermissionMode
      const settings = settingsState.data && isPlainObject(settingsState.data.settings) ? settingsState.data.settings : null
      return settings && PERMISSION_MODE_FALLBACK.includes(settings.permissionMode) ? settings.permissionMode : ''
    }

    /** 服务端下发的档位表；拿不到就退回本地这三个已知值（不是"猜"，是同一份契约的常量）。 */
    function modeOptions() {
      const w = whoamiState.data
      if (isPlainObject(w) && Array.isArray(w.permissionModes) && w.permissionModes.length > 0) return w.permissionModes
      return PERMISSION_MODE_FALLBACK
    }

    /** 当前档位的人话说明。服务端给什么就显示什么；没给就明说拿不到，不自己编一句。 */
    function modeLabelOf(mode) {
      const w = whoamiState.data
      if (isPlainObject(w) && typeof w.permissionModeLabel === 'string' && w.activePermissionMode === mode) {
        return w.permissionModeLabel
      }
      const settings = settingsState.data && isPlainObject(settingsState.data.settings) ? settingsState.data.settings : null
      if (settings && settings.permissionMode === mode && typeof settings.permissionModeLabel === 'string') {
        return settings.permissionModeLabel
      }
      return ''
    }

    async function savePermissionMode(next) {
      const wanted = textOf(next)
      if (wanted === '') return modeNotice
      try {
        const data = await callBridge('settings', { permissionMode: wanted })
        if (!isPlainObject(data) || data.saved !== true) {
          modeNotice = {
            ok: false,
            text: '没存下来：' + (data && textOf(data.message) ? textOf(data.message) : '端没说原因'),
          }
        } else {
          if (isPlainObject(data.settings)) settingsState.data = data
          settingsState.phase = 'ready'
          settingsState.error = ''
          const stored = isPlainObject(data.settings) ? textOf(data.settings.permissionMode) : ''
          if (stored !== wanted) {
            modeNotice = { ok: false, text: '没存下来：写进去的值回读出来不一样' }
          } else if (data.appliesAfterRestart === true) {
            // 端明确回了"这次装载还按旧档判"：照它给的原话显示，不自己改写。
            modeNotice = { ok: true, text: textOf(data.note) || '已存下，重开桌面端才生效' }
          } else {
            modeNotice = { ok: true, text: '已换成「' + wanted + '」' }
          }
          // 存完重问一次是谁：档位没变但 label 会跟着变（比如 host 配置已被改过）。
          await refreshWhoami()
        }
      } catch (error) {
        modeNotice = { ok: false, text: '没存下来：' + messageOf(error) }
      }
      announce(modeNotice.text)
      return modeNotice
    }

    async function saveSilent(next) {
      const wanted = next === true
      try {
        const data = await callBridge('settings', { silent: wanted })
        if (!isPlainObject(data) || data.saved !== true) {
          silentNotice = {
            ok: false,
            text: '没存下来：' + (data && textOf(data.message) ? textOf(data.message) : '端没说原因'),
          }
        } else {
          if (isPlainObject(data.settings)) settingsState.data = data
          settingsState.phase = 'ready'
          settingsState.error = ''
          const stored = isPlainObject(data.settings) && data.settings.silent === true
          silentNotice = stored === wanted
            ? { ok: true, text: (wanted ? '静默已开：' : '静默已关：') + '重开桌面端才生效' }
            : { ok: false, text: '没存下来：写进去的值回读出来不一样' }
        }
      } catch (error) {
        silentNotice = { ok: false, text: '没存下来：' + messageOf(error) }
      }
      announce(silentNotice.text)
      // 这里不再调 renderSettings()：调用方（设置页那一行）拿到结果后会自己 force 一次，
      // 而 renderSettings() 内部走的就是 settingsBump → 同一个 force。两处都调等于同一次
      // 重画跑两遍，第二次还会把刚清空的 silentNotice 重新读一遍。
      return silentNotice
    }

    // ── IM 渠道（只读）───────────────────────────────────────────────────
    //
    // 这一栏只负责「把旁边那份 channels.json 摆出来看」：加渠道、开关渠道、填密钥都在
    // im-connect 自己的设置页里做。这里再放一套写入口就是第二套真源，两边一漂移，
    // 用户会按这边的界面配完发现那头没生效。
    //
    // 取数走 callBridgeFlat('im','GET')：端点是 GET-only 且回扁平 JSON（见该函数上方注释）。
    let imState = { phase: 'idle', error: '', data: null, at: 0 }

    async function refreshIm(force) {
      if (force !== true && isLoading(imState)) return
      markLoading(imState)
      renderSettings()
      try {
        imState.data = await callBridgeFlat('im', 'GET')
        imState.error = ''
        imState.phase = 'ready'
      } catch (error) {
        imState.data = null
        imState.error = messageOf(error)
        imState.phase = 'error'
      }
      renderSettings()
    }

    // ── SSE：事件只做失效通知，数据一律回 POST 拉 ─────────────────────────

    // 角标不再是卡头里那行字，而是卡右上角一个 8px 圆点：通道断的时候亮起来。
    // 一次改全部（同一时刻可能开着两张看板卡），按 dataset 走，不读也不写文本。
    function updateEventBadge() {
      if (!root) return
      const down = eventState.phase === 'down'
      const badges = root.querySelectorAll('[data-event-badge]')
      for (const badge of badges) {
        if (down) badge.dataset.down = 'true'
        else badge.removeAttribute('data-down')
        badge.title = down ? '事件通道断开' : ''
      }
    }

    function connectEvents() {
      if (source) return
      try {
        const url = new URL('api/dsh-butler/events', document.baseURI).toString()
        source = new EventSource(url)
        source.addEventListener('message', (event) => {
          let frameValue = null
          try {
            frameValue = JSON.parse(event.data)
          } catch (error) {
            return
          }
          if (!isPlainObject(frameValue) || frameValue.type !== 'changed') return
          const card = textOf(frameValue.card)
          if (card === 'board') refreshBoard()
          else if (card === 'policy') refreshPolicy()
          else if (card === 'audit') refreshAudit()
          else if (card === 'rate') refreshVisible('lampbar')
          // dashboard 与事件无关（宿主没有对应事件源）。其余一律忽略，不猜。
        })
        source.addEventListener('open', () => {
          eventState.phase = 'live'
          eventState.error = ''
          updateEventBadge()
        })
        source.addEventListener('error', () => {
          // 断线由浏览器自动重连；这里只把角标改为提示，绝不清空已有数据。
          eventState.phase = 'down'
          eventState.error = 'EventSource 断开'
          updateEventBadge()
        })
      } catch (error) {
        eventState.phase = 'down'
        eventState.error = 'EventSource 构造失败'
        updateEventBadge()
      }
    }

    // ── 卡片骨架：拖拽 / 缩放 / 布局 ─────────────────────────────────────

    function attachDrag(card, handle, spec) {
      card.addEventListener('mousedown', (event) => {
        if (event.button !== 0) return
        // 交互元素不参与拖动：按钮、输入框、下拉、链接、可编辑区、以及显式标了
        // data-no-drag 的地方（帮助文字要能选中、便签要能打字）。grip 本身永远可拖。
        if (!handle.contains(event.target) && event.target.closest
          && event.target.closest('button,input,textarea,select,a,[contenteditable="true"],[data-no-drag]')) {
          return
        }
        event.preventDefault()
        const startX = event.clientX
        const startY = event.clientY
        // 拖到哪停哪：老版本按「四角 + 边距」记账，拖动时还要按角翻符号，
        // 于是卡片永远被四个角拽着，「自由拖动」这件事根本做不到。
        // 现在一律存绝对坐标（距 overlay 左上角），拖动就是简单的 +dx / +dy。
        // 起点仍走 placeCard 算一次 —— 万一这条 spec 还带着老 anchor（首次渲染前就按住了），
        // 也能先换算成它此刻真正所在的位置，不会一跳跳到原点。
        const base = placeCard(layoutViewport(), null, spec)
        const ox0 = base.left
        const oy0 = base.top
        spec.anchor = ''
        // 拖动期间冻结测量：composer 的几何在整段拖动里不会变，但 layoutCard 每次
        // 都会重新 querySelector + 逐层 getBoundingClientRect。真机上这就是卡顿的
        // 主因——每个 mousemove 触发 4~6 次强制同步布局（写完样式又读布局）。
        // 这里先量一次、拖完再放开；拖动中一律用快照。
        const frozen = beginMeasureFreeze()
        let pending = null
        let raf = 0
        const flush = () => {
          raf = 0
          if (pending === null) return
          const { x, y } = pending
          pending = null
          spec.ox = x
          spec.oy = y
          layoutCard(card, spec)
        }
        const move = (moveEvent) => {
          const dx = moveEvent.clientX - startX
          const dy = moveEvent.clientY - startY
          // 夹到视口内：拖出去一半就再也抓不回来的事不该发生（右/下边也要夹，
          // 老版本只夹了 ox/oy ≥ 0，卡能整块拖出右下角）。
          const viewport = layoutViewport()
          pending = {
            x: clamp(ox0 + dx, 0, Math.max(0, viewport.w - spec.w)),
            y: clamp(oy0 + dy, 0, Math.max(0, viewport.h - spec.h))
          }
          // 一帧最多画一次：mousemove 的频率可以远高于刷新率，逐个处理等于白算。
          if (raf === 0) raf = requestAnimationFrame(flush)
        }
        const up = () => {
          document.removeEventListener('mousemove', move)
          document.removeEventListener('mouseup', up)
          if (raf !== 0) { cancelAnimationFrame(raf); raf = 0; flush() }
          frozen()
          persist()
        }
        document.addEventListener('mousemove', move)
        document.addEventListener('mouseup', up)
      })
    }

    function attachResize(card, handle, spec) {
      handle.addEventListener('mousedown', (event) => {
        if (event.button !== 0) return
        event.preventDefault()
        event.stopPropagation()
        const startX = event.clientX
        const startY = event.clientY
        const w0 = spec.w
        const h0 = spec.h
        const move = (moveEvent) => {
          spec.w = Math.max(MIN_W, w0 + (moveEvent.clientX - startX))
          spec.h = Math.max(MIN_H, h0 + (moveEvent.clientY - startY))
          layoutCard(card, spec)
        }
        const up = () => {
          document.removeEventListener('mousemove', move)
          document.removeEventListener('mouseup', up)
          persist()
        }
        document.addEventListener('mousemove', move)
        document.addEventListener('mouseup', up)
      })
    }

    // ── 右键菜单 ─────────────────────────────────────────────────────────
    // 卡头拆掉之后，款式/大小/刷新/移除都在这里。位置不在这里换 —— 卡是自由拖动的，
    // 拖到哪就在哪（第 6 版起 ox/oy 是绝对值），所以「放到」那组四角动作整块拆掉。
    // 菜单是 root 里的单例（绝对定位），不挂在卡里：卡有 overflow:hidden，放进去会被裁掉。
    let menuEl = null

    function closeMenu() {
      if (!menuEl) return
      const el = menuEl
      menuEl = null
      document.removeEventListener('mousedown', onMenuOutside, true)
      window.removeEventListener('resize', closeMenu)
      window.removeEventListener('scroll', closeMenu, true)
      if (el.parentNode) el.parentNode.removeChild(el)
    }

    // 菜单项：label 是给人看的那行字，onPick 是选中之后干什么。
    // checked 为真时行尾加一个勾（当前生效的款式 / 当前所在的角落 / 出厂尺寸）。
    function menuItem(label, onPick, options) {
      const config = options || {}
      const item = node('button', 'dbutler-menu-item')
      item.type = 'button'
      item.setAttribute('role', 'menuitem')
      item.setAttribute('tabindex', '-1')
      if (config.checked) item.setAttribute('aria-checked', 'true')
      if (config.tone) item.dataset.tone = config.tone
      item.appendChild(node('span', '', label))
      if (config.checked) item.appendChild(svgIcon('check', 13))
      item.addEventListener('click', () => {
        closeMenu()
        onPick()
      })
      return item
    }

    function menuSeparator() {
      return node('div', 'dbutler-menu-sep')
    }

    function menuLabel(text) {
      return node('div', 'dbutler-menu-label', text)
    }

    // 卡上按下右键：先关掉旧菜单再按新坐标重开（在别的卡上右键 = 重新定位，不是叠两层）。
    function openMenu(event, spec) {
      event.preventDefault()
      event.stopPropagation()
      closeMenu()
      if (!overlay) return
      const menu = node('div', 'dbutler-menu')
      menu.setAttribute('role', 'menu')

      const styles = stylesOf(spec)
      if (styles && styles.length > 0) {
        menu.appendChild(menuLabel('款式'))
        const current = clockChoice(spec) || (styles.includes(spec.style) ? spec.style : styles[0])
        for (const value of styles) {
          menu.appendChild(menuItem(STYLE_LABELS[value] || value, () => { setWidgetStyle(spec, value) },
            { checked: value === current }))
        }
        menu.appendChild(menuSeparator())
      }

      // 三档都按出厂尺寸算，不按当前尺寸算：否则连点两次「小」会一路缩到下限，
      // 用户想回到「中」还得自己找。这样三档是三个确定的预设，点几次都一样。
      menu.appendChild(menuLabel('大小'))
      const factory = SIZE_OF_TYPE[typeOfSpec(spec)] || { w: spec.w, h: spec.h }
      const sizes = [
        ['小', Math.round(factory.w * 0.72), Math.round(factory.h * 0.72)],
        ['中', factory.w, factory.h],
        ['大', Math.round(factory.w * 1.45), Math.round(factory.h * 1.45)]
      ]
      for (const [label, w, h] of sizes) {
        menu.appendChild(menuItem(label, () => {
          spec.w = Math.max(MIN_W, w)
          spec.h = Math.max(MIN_H, h)
          const card = cards.get(spec.key)
          if (card) layoutCard(card, spec)
          persist()
        }, { checked: label === '中' && spec.w === factory.w && spec.h === factory.h }))
      }

      if (sourceOf(spec)) {
        menu.appendChild(menuSeparator())
        menu.appendChild(menuItem('刷新', () => { refreshSource(sourceOf(spec)) }))
      }

      menu.appendChild(menuSeparator())
      menu.appendChild(menuItem('移除', () => { removeWidget(spec.key) }, { tone: 'danger' }))

      overlay.appendChild(menu)
      menuEl = menu

      // 定位：先落在右键点（换算成 overlay 内坐标）上，右/下越界就翻到反方向。
      const box = overlay.getBoundingClientRect()
      const menuBox = menu.getBoundingClientRect()
      let left = event.clientX - box.left
      let top = event.clientY - box.top
      if (left + menuBox.width > box.width) left = Math.max(0, left - menuBox.width)
      if (top + menuBox.height > box.height) top = Math.max(0, top - menuBox.height)
      menu.style.left = Math.round(left) + 'px'
      menu.style.top = Math.round(top) + 'px'

      const items = [...menu.querySelectorAll('.dbutler-menu-item')]
      if (items.length > 0) items[0].focus()
      menu.addEventListener('keydown', (menuEvent) => {
        const list = [...menu.querySelectorAll('.dbutler-menu-item')]
        if (list.length === 0) return
        const at = list.indexOf(document.activeElement)
        if (menuEvent.key === 'ArrowDown') {
          menuEvent.preventDefault()
          list[(at + 1) % list.length].focus()
        } else if (menuEvent.key === 'ArrowUp') {
          menuEvent.preventDefault()
          list[(at - 1 + list.length) % list.length].focus()
        } else if (menuEvent.key === 'Escape') {
          menuEvent.preventDefault()
          const card = cards.get(spec.key)
          closeMenu()
          if (card) card.focus()
        }
      })
      // 点菜单外面 / 滚动 / 改窗口大小：关掉。捕获段，免得卡片自己的监听先把事件吃掉。
      document.addEventListener('mousedown', onMenuOutside, true)
      window.addEventListener('resize', closeMenu)
      window.addEventListener('scroll', closeMenu, true)
    }

    function onMenuOutside(event) {
      if (!menuEl) return
      if (menuEl.contains(event.target)) return
      closeMenu()
    }

    // 换款式：写 spec → 卡上的 dataset → 存档 → 重画这一格。
    function setWidgetStyle(spec, style) {
      spec.style = style
      const card = cards.get(spec.key)
      if (card) card.dataset.style = style || ''
      persist()
      renderBody(spec)
    }

    // 卡片没有「头」：整块只留 body，时钟与便签因此吃满整张卡。
    // 原来头里的四件事（款式 / 刷新 / 关闭 / 事件角标）分别去了右键菜单与右上角圆点。
    function buildCard(spec) {
      const type = typeOfSpec(spec)
      const card = node('div', 'dbutler-card')
      card.dataset.key = spec.key
      card.dataset.type = type
      // 三态里的第二态：deny = **建节点、但禁用**，并在卡上写一句人话原因。
      //
      // 为什么 deny 不能也不建：hide 的判据是"这个岗位不该知道有这个东西"，
      // deny 的判据正好相反 —— "他知道有这个功能，只是不能用"。后者不给他看，
      // 他会去问人"为什么我这里没有审计流"，而答案是"你有，只是点不动"。
      // 那句话必须写在界面上，否则等于把一次说明成本转成一次投诉。
      //
      // data-disabled 是唯一的机器判据（样式与断言都读它），不是 aria-disabled：
      // 后者是给读屏用的语义，两者都要有，但不能拿它当"禁没禁"的唯一真相。
      const denied = surfaceStateOf(type) === 'deny'
      if (denied) {
        card.dataset.disabled = 'true'
        card.setAttribute('aria-disabled', 'true')
        card.title = surfaceDenyReason(type)
      }
      // 菜单关闭后把焦点还给卡；tabindex=-1 只接受程序聚焦，不占 Tab 序列。
      card.tabIndex = -1
      if (spec.style) card.dataset.style = spec.style

      const body = node('div', 'dbutler-body')
      body.dataset.body = '1'
      if (denied) {
        // 原因写在卡体最上面一行（不是 title 提示）：title 要悬停才看得见，
        // 而"我为什么点不动"是用户第一眼就要的答案。
        body.appendChild(node('div', 'dbutler-denied-note', surfaceDenyReason(type)))
      }
      // 时钟与便签卡要当尺寸容器：里面所有尺寸都是 cqmin/cqw，
      // 没有 container-type 的话卡缩小内容不会跟着缩，会溢出。
      if (type === 'clock') body.dataset.chrome = 'clock'
      else if (type === 'notes') body.dataset.chrome = 'note'

      // 拖动改用顶部 12px 的透明抓取条：body 里的文字可以正常选中，不会一拖就整卡跑。
      const grip = node('div', 'dbutler-grip')
      const handle = node('div', 'dbutler-resize')

      card.appendChild(body)
      if (sourceOf(spec) === 'board') {
        // 事件通道断了的提示落在这颗圆点上（updateEventBadge 写 dataset.down）。
        const badge = node('span', 'dbutler-dot')
        badge.dataset.eventBadge = '1'
        if (eventState.phase === 'down') badge.dataset.down = 'true'
        badge.title = eventState.phase === 'down' ? '事件通道断开' : ''
        card.appendChild(badge)
      }
      card.appendChild(grip)
      card.appendChild(handle)

      // 整张卡都能拖，不再只认顶上那条 grip。
      //
      // 用户原话「只能点按最上边进行拖动」。grip 只有 10px 高，真机上很难戳中，
      // 而卡片大部分面积是空白的，拖不动反直觉。改成绑在 card 上、内部排除
      // 按钮/输入/链接/可编辑区——那些地方要能正常点击与选中文字。
      attachDrag(card, grip, spec)
      attachResize(card, handle, spec)
      card.addEventListener('contextmenu', (event) => { openMenu(event, spec) })

      bodies.set(spec.key, body)
      return card
    }

    // 把一张卡的数据区按类型重画。四张默认卡沿用各自原来的 render 函数（它们要读数据状态），
    // 新增的四种走各自的轻量渲染。
    // 同一个类型可以开多张卡（第二张起存在 state.extra）。刷新某个数据源之后要把
    // 该类型的所有卡都重画一遍，否则只有默认那张跟着更新、别的卡停在上一次的内容。
    function renderAllOfType(type) {
      let drawn = 0
      for (const spec of visibleSpecs()) {
        if (typeOfSpec(spec) !== type) continue
        renderBody(spec)
        drawn += 1
      }
      return drawn
    }

    function renderBody(spec) {
      const type = typeOfSpec(spec)
      // deny 的卡只画那句原因，**不画数据**。
      //
      // 两个理由，都不是洁癖：
      //   1. 画了就会去拉数据。而端点那边是按动作层判的（它认的是岗位，不是这张卡），
      //      拉回来的可能真是全公司数据 —— 界面上"禁用"只挡了点击，挡不住读取。
      //   2. 半张卡（原因 + 一串点不动的数字）比整块禁用更让人困惑：
      //      用户会以为"数据在但按钮坏了"，而真相是"这个岗位连看都不该看"。
      const deniedGuard = surfaceStateOf(type) === 'deny'
      if (deniedGuard) {
        const bodyEl = bodies.get(bodyKeyOf(spec, spec.key))
        if (bodyEl) {
          bodyEl.textContent = ''
          bodyEl.appendChild(node('div', 'dbutler-denied-note', surfaceDenyReason(type)))
        }
        return
      }
      // 一律把 spec 传下去：同一个类型可以开两张卡（第二张存在 state.extra 里），
      // 不传 spec 会退回默认 key、两张卡画到同一格。
      if (type === 'board') { renderBoard(spec); return }
      if (type === 'audit') { renderAudit(spec); return }
      if (type === 'clock') { renderClockBody(new Date(), spec); return }
      if (type === 'dashboard') { renderDashboard(spec); return }
      if (type === 'notes') { renderNotesBody(spec); return }
      if (type === 'external') { renderExternal(spec); return }
      // 预留位：类型登记了但画法还没做。如实写一句，不留空白格。
      //
      // 为什么不留空：空白卡在用户眼里是「加载失败」，而真相是「这块还没做」。
      // 两者要修的东西完全不同，界面上必须能分开。
      if (WIDGET_TYPES[type] && WIDGET_TYPES[type].pending === true) {
        const bodyEl = bodies.get(bodyKeyOf(spec, spec.key))
        if (bodyEl) {
          bodyEl.textContent = ''
          bodyEl.appendChild(node('div', 'dbutler-denied-note', '「' + WIDGET_TYPES[type].title + '」这一块界面还没做：位置留好了，功能随后接。'))
        }
        return
      }
    }

    // 第三方组件：容器给出去，它自己往里画；一个组件抛错只让这一格留空并写明原因，
    // 不连累其它卡（宿主对挂件的要求就是「抛一次就整条退役」，这里自己先兜住）。
    function renderExternal(spec) {
      const body = bodies.get(bodyKeyOf(spec, spec.key))
      if (!body) return
      const id = textOf(spec.key).replace(/^ext-/, '')
      const entry = externalWidgets.get(id)
      body.textContent = ''
      if (!entry) {
        body.appendChild(mutedLine('这个小组件的登记已经没了（可能是注册方被卸载）'))
        return
      }
      try {
        entry.render(body)
      } catch (error) {
        body.textContent = ''
        body.appendChild(mutedLine('小组件渲染失败：' + (error && error.message ? error.message : error)))
      }
    }

    // 只在界面上真有这类组件时才拉数据。
    // 灯柱不是小组件，判据是设置里的开关（state.lampbar），不是「界面上有没有这张卡」。
    function refreshVisible(type) {
      if (type === 'lampbar') { if (state.lampbar === true) refreshRate(); return }
      if (!visibleSpecs().some((spec) => typeOfSpec(spec) === type)) return
      if (type === 'dashboard') { refreshDashboard(); return }
    }

    function refreshSource(source) {
      if (source === 'board') { refreshBoard(); return }
      if (source === 'policy') { refreshPolicy(); return }
      if (source === 'audit') { refreshAudit(); return }
      if (source === 'dashboard') { refreshDashboard(); return }
      if (source === 'rate') { refreshRate(); return }
    }

    // 卡片与输入区之间留的缝（像素）。
    const AVOID_GAP = 12
    // 底部常驻物占的竖向空间。现在底部只剩灯柱一条（CSS 里 `.dbutler-strip`
    // bottom:12、height:34），占掉的是「34 高 + 12 贴底」＝ 46，再加上卡片与它的
    // 12px 留白（与 AVOID_GAP 同值）＝ 58。
    //
    // 这个数以前是 40，注释写的是「bottom:16、高 28」—— 那是早已拆掉的右下四按钮行
    // （见 CHANGELOG 第 1 批）。底板换成 34 高的灯柱后
    // 没人回来改它，于是贴底的卡会压住灯柱下沿 6px：卡片按 40 反算，卡底落在
    // 距底 40+oy 处，而灯柱上沿在距底 46 处。改成 58 之后卡底距底 ≥ 58，灯柱与留白都在卡外。
    //
    // 只影响贴底的卡（anchor bl/br）：layoutViewport 把可用高度整体减一档再交给 placeCard，
    // placeCard 本身不动（它有 22 条断言与 verify-layout-avoid.mjs 钉着）。
    const CHROME_FOOTPRINT = 58

    // 纯函数：给定窗口尺寸、输入区矩形、卡片规格，算出卡片左上角坐标。
    // 不读 DOM、不改 spec、不写 style —— 这样才能在 node 里逐值验（见 scripts/verify/）。
    //
    // 第 6 版起 ox/oy 就是「距 overlay 左上角的绝对偏移」，这里不再按四角做镜像换算：
    // 卡片在哪个角只由它自己的 ox/oy 决定。自由拖动因此只是 (x,y) → (x+dx, y+dy)。
    // 老存档里那种「角落 + 边距」的几何不在这里解释，由 anchorToAbsolute() 一次性
    // 换算成绝对坐标（见 settleAnchors），换算完 anchor 就清空，之后这条路径不再出现。
    //
    // 这里只做两件事：躲开输入区（只在矩形真的相交时改 top）、把矩形夹回视口。
    function placeCard(viewport, composer, spec) {
      const width = viewport.w
      const height = viewport.h
      let left = spec.ox
      let top = spec.oy

      if (composer && overlaps(left, top, spec.w, spec.h, composer)) {
        // 先试下方：放得下就下去。
        const below = composer.bottom + AVOID_GAP
        const above = composer.top - AVOID_GAP - spec.h
        if (below + spec.h <= height) top = below
        // 再试上方：只有下方真放不下（会超出视口底边或为负）时才上移。
        else if (above >= 0) top = above
        // 两边都放不下就保持原位 —— 宁可压住，也不要挪到视口外看不见。
      }

      // 出视口一律收回来：留原样比留一半在屏幕外强。
      left = clamp(left, 0, Math.max(0, width - spec.w))
      top = clamp(top, 0, Math.max(0, height - spec.h))
      return { left, top }
    }

    function overlaps(left, top, w, h, rect) {
      if (left + w <= rect.left) return false
      if (left >= rect.right) return false
      if (top + h <= rect.top) return false
      if (top >= rect.bottom) return false
      return true
    }

    function clamp(value, min, max) {
      if (!Number.isFinite(value)) return min
      return Math.min(max, Math.max(min, value))
    }

    // 老坐标 → 绝对坐标的一次性换算：把「角落 + 边距」算成左上角偏移。
    //
    // 只服务第 4、5 版的存档与出厂默认位（defaults() 仍然按角描述），跑一次就写回
    // ox/oy 并清掉 anchor（见 settleAnchors），之后全流程只认绝对坐标。
    // 纯函数、不读 DOM、不改入参；夹视口的口径与 placeCard 完全一致，
    // 这样「换算出来的位置」与「本来就按绝对坐标存的位置」落在同一个坐标空间里。
    function anchorToAbsolute(viewport, spec) {
      const width = viewport.w
      const height = viewport.h
      let left = spec.ox
      let top = spec.oy
      if (spec.anchor === 'tr' || spec.anchor === 'br') left = width - spec.ox - spec.w
      if (spec.anchor === 'bl' || spec.anchor === 'br') top = height - spec.oy - spec.h
      left = clamp(left, 0, Math.max(0, width - spec.w))
      top = clamp(top, 0, Math.max(0, height - spec.h))
      return { left, top }
    }

    // 老坐标落定：把还带 anchor 的卡片换算成绝对坐标并落盘。
    //
    // 第 6 版改了 ox/oy 的语义（距某个角的边距 → 距 overlay 左上角的偏移），但老存档里的
    // anchor + ox/oy 仍属于同一套「整窗」坐标系，换算成左上角偏移是无损的 —— 所以不整批作废
    // （那会让用户升级后所有卡跳回出厂位、甚至跳进输入区），而是第一次量到视口时换算一次。
    // 换完把 anchor 清成 ''：'' 就是「这一格已经是绝对坐标」的标记，loadState/restoreExtra
    // 原样保留它，于是不会二次换算（二次换算会把本来贴右上角的卡再翻一遍，直接翻到屏幕外）。
    // 只有第 3 版及更早的坐标是中栏坐标系，那批照旧由 LAYOUT_REV 整批作废。
    //
    // 每次 layoutAll 都跑：出厂默认位与「重排出厂位置」给的是角落语义，需要在这里落地；
    // 已经没有 anchor 的卡是空转（'' 不在 LEGACY_ANCHORS 里，直接跳过），不动轴。
    function settleAnchors(viewport) {
      let changed = false
      for (const spec of state.widgets.concat(state.extra)) {
        if (!LEGACY_ANCHORS.includes(spec.anchor)) continue
        const absolute = anchorToAbsolute(viewport, spec)
        spec.ox = Math.round(absolute.left)
        spec.oy = Math.round(absolute.top)
        spec.anchor = ''
        changed = true
      }
      if (changed) persist()
      return changed
    }

    // 取宿主输入区矩形，换算成**相对 overlay** 的坐标。
    // 类名是 CSS Module 哈希前缀 + 语义后缀，只能按后缀匹配。
    // 必须换算：overlay 铺在 _centerCol 上（左边界不是 0），而 placeCard 算的是 overlay 内坐标。
    /**
     * 拖动期间冻结几何测量。
     *
     * 为什么需要：`layoutCard` 每次都会走 `measureComposer` → `composerRect`，
     * 那里一次 `querySelector` + 最多 5 次 `getBoundingClientRect`。拖动时每次
     * mousemove 都跑一遍，而且刚写完 style 就去读布局 —— 浏览器必须先把样式
     * 结算掉才能回答矩形，这叫强制同步布局，帧时间直接翻几倍。
     *
     * 拖动全程 composer 的几何不会变（用户没在拖输入框），所以量一次就够。
     * 返回的函数用来解冻；解冻时清缓存，下一次测量重新取真值。
     *
     * @returns {() => void} 解冻
     */
    let measureFrozen = false
    let measureCache = null
    // 拖动时每帧还会读 overlay.getBoundingClientRect() 与 clientWidth/clientHeight。
    // 只用 measureComposer 冻结是不够的 —— 那一处只覆盖了「输入区在哪」，
    // 这三处覆盖的是「卡片能在多大范围里走」，它们同样是同步 reflow 的来源。
    // 一起冻：拖动中 overlay 的尺寸与位置不会变。
    let overlayBoxCache = null
    function frozenOverlayBox() {
      if (!measureFrozen || !overlay) return null
      if (overlayBoxCache === null) overlayBoxCache = overlay.getBoundingClientRect()
      return overlayBoxCache
    }
    function beginMeasureFreeze() {
      measureFrozen = true
      measureCache = null
      overlayBoxCache = null
      return () => {
        measureFrozen = false
        measureCache = null
        overlayBoxCache = null
      }
    }

    function measureComposer(box) {
      // 冻结期（拖动中）复用同一份快照，不再逐帧量 DOM。
      if (measureFrozen && measureCache) return measureCache
      // 量的是「看得见的输入框」，不是它外面那些容器。踩过两次：
      //   1. `_composerSeat` 是通栏容器（宽 1721px），把两侧空白也算成禁压区；
      //   2. `_composerStack` 在 hero 态把上面那行「探索未至之境」也包进来了
      //      （实测 y245–519，而输入框卡只有 y373–487），看板在右上角明明挡不着输入框，
      //      却被判成压住、整块被推走。
      // 所以从 contenteditable 本体往上找到「输入框那一张卡」为止：高度不超过输入框的
      // 3 倍就停（含底部那排按钮），拿不到才退回旧的两个容器。
      const rect = composerRect()
      if (!rect) return null
      const measured = {
        top: rect.top - box.top,
        bottom: rect.bottom - box.top,
        left: rect.left - box.left,
        right: rect.right - box.left
      }
      if (measureFrozen) measureCache = measured
      return measured
    }

    function composerRect() {
      const editable = document.querySelector('[contenteditable="true"][role="textbox"]')
      if (editable) {
        const base = editable.getBoundingClientRect()
        if (base.width > 0 && base.height > 0) {
          let node = editable.parentElement
          for (let depth = 0; depth < 4 && node; depth += 1) {
            const candidate = node.getBoundingClientRect()
            if (candidate.width > 0 && candidate.height > base.height && candidate.height <= base.height * 3) {
              return candidate
            }
            node = node.parentElement
          }
          return base
        }
      }
      const fallback = document.querySelector('[class*="_composerStack"]')
        || document.querySelector('[class*="_composerSeat"]')
      if (!fallback) return null
      const rect = fallback.getBoundingClientRect()
      if (!(rect.width > 0 && rect.height > 0)) return null
      return rect
    }

    /** 卡片的可用视口：底部那条常驻灯柱的高度先扣掉。 */
    function layoutViewport() {
      // 贴底那条灯柱是常驻的，会盖住贴底的卡。它的高度由 CHROME_FOOTPRINT 占掉：不是改
      // placeCard（它是纯函数、有 22 条断言钉着），而是把可用高度缩小一档再交给它 ——
      // 贴底的卡自然上移到灯柱之上。
      //
      // 冻结期用快照：clientWidth/clientHeight 是布局属性，每帧读一次就是一次同步 reflow。
      const box = frozenOverlayBox()
      if (box !== null) {
        return { w: box.width, h: Math.max(MIN_H, box.height - CHROME_FOOTPRINT) }
      }
      return { w: overlay.clientWidth, h: Math.max(MIN_H, overlay.clientHeight - CHROME_FOOTPRINT) }
    }

    // 灯柱落在哪：输入区正上方，而不是窗口绝对底部。
    //
    // 早先它靠 CSS 的 bottom:12px 贴底，脚下就是窗口底边 —— 真机上正好压在输入框那一行上，
    // 与会话框、输入框叠在一起（用户原话「灯柱压在输入框那一行、与会话框重叠」）。
    // 现在改成量出来的：底边 = 输入区顶边 - LAMP_GAP，横向仍铺满 overlay 的左右留白。
    // 量不到输入区（hero 态、宿主类名变了）时退回 CSS 的贴底值 —— 宁可位置不理想，
    // 也不能让它消失，那等于这条状态线不存在。
    //
    // 落位改了，layoutViewport() 的 CHROME_FOOTPRINT 仍是 58：底部常驻物占的竖向空间没变
    // （34 高 + 12 贴底 + 12 与卡片之间的留白），变的只是它挂在哪条基线上。改这个函数
    // 不要顺手改 CHROME_FOOTPRINT —— 它管的是「卡不能被底部挡住」，与基线无关。
    // 灯柱自己的高度，必须与 CSS 里 `.dbutler-strip{height:34px}` 一致（那边是排版，这里是几何）。
    const LAMP_HEIGHT = 34
    const LAMP_GAP = 10
    function placeLampStrip(composer) {
      if (!strip || strip.hidden) return
      if (!composer) {
        strip.style.top = ''
        strip.style.bottom = ''
        return
      }
      const above = Math.round(composer.top - LAMP_GAP - LAMP_HEIGHT)
      if (above >= 0) {
        strip.style.top = above + 'px'
      } else {
        // 抬到输入区上沿会顶出容器（窗口矮到几十像素才会发生）。这时先试输入区**下面**：
        // 垫在输入区底下虽然离底部近，至少不压输入框；下面也塞不下就钉在 0，
        // 位置不理想也不让它消失 —— 这是唯一「两头都放不下」的退路。
        const below = Math.round(composer.bottom + LAMP_GAP)
        const limit = Math.round((overlay ? overlay.clientHeight : 0) - LAMP_HEIGHT)
        strip.style.top = (below <= limit ? below : 0) + 'px'
      }
      // 一旦用 top 定位就必须显式清掉 CSS 的 bottom:12px，否则两条一起生效，
      // 元素被拉成「上下都贴」的整段高度，柱子的基线全歪。
      strip.style.bottom = 'auto'
    }

    /**
     * 算一张卡该在哪（不写样式）。
     *
     * `placeCard` 只避让输入区 —— 两张卡都贴底时（审计 bl、时钟 bl 或 tl 落低）会互相压。
     * 这里只做「算」，把互压的处理放到 `resolveCardCollisions()`，因为那件事要看全部卡片，
     * 单张算的时候看不见别人。
     */
    function computeCard(viewport, composer, spec) {
      const placed = placeCard(viewport, composer, spec)
      return { key: spec.key, left: placed.left, top: placed.top, w: spec.w, h: spec.h }
    }

    /** 两个矩形是否相交（与 `overlaps` 同口径：贴边不算相交）。 */
    function intersects(a, b) {
      if (a.left + a.w <= b.left) return false
      if (a.left >= b.left + b.w) return false
      if (a.top + a.h <= b.top) return false
      if (a.top >= b.top + b.h) return false
      return true
    }

    /**
     * 卡片互压时把后来的那张挪开。
     *
     * 规矩（按顺序试，试到不压为止）：
     *   1. 往下挪到先来那张的底边之下；
     *   2. 放不下就往上挪到它的顶边之上；
     *   3. 还不行就往右让一个身位（贴右边的卡往左让）；
     *   4. 都不行就保持原位 —— 宁可压着，也不能挪出视口看不见。
     *
     * 为什么按 spec 顺序而不是用户拖动顺序：`visibleSpecs()` 是稳定顺序，
     * 重排可复现，不会出现「拖一下位置全乱」。
     *
     * @param {Array<{key:string,left:number,top:number,w:number,h:number}>} rects 原地修改
     * @param {{w:number,h:number}} viewport
     */
    function resolveCardCollisions(rects, viewport, composer) {
      // 真机踩过：时钟原本被 placeCard 推到输入区下方（531），解互压时又为了躲开审计卡
      // 上移回 329 —— 正好落回输入区里，等于把 placeCard 的避让白做了。
      // 所以每个候选落点都要**同时**不压输入区，压了就换下一个方向。
      // `measureComposer` 给的是 { top, bottom, left, right }（绝对边界），
      // 而 `intersects` 要的是 { left, top, w, h }。不换算就会拿 undefined 去比，
      // NaN 一律返回「相交」—— 实测表现是所有候选落点都被判成压住输入区，
      // 解互压整段失效（两卡继续重叠）。这里先换成同口径再比。
      const zone = composer
        ? { left: composer.left, top: composer.top, w: composer.right - composer.left, h: composer.bottom - composer.top }
        : null
      const hitsComposer = (rect) => Boolean(zone) && intersects(rect, zone)
      const blocked = (left, top, w, h) => {
        const probe = { left, top, w, h }
        if (hitsComposer(probe)) return true
        for (const fixed of rects) {
          if (fixed === undefined || probe === fixed) continue
          if (fixed.__moving) continue
          if (intersects(probe, fixed)) return true
        }
        return false
      }
      for (let i = 1; i < rects.length; i += 1) {
        const moving = rects[i]
        moving.__moving = true
        for (let j = 0; j < i; j += 1) {
          const fixed = rects[j]
          if (!intersects(moving, fixed)) continue
          const below = fixed.top + fixed.h + AVOID_GAP
          const above = fixed.top - AVOID_GAP - moving.h
          const rightSide = fixed.left + fixed.w + AVOID_GAP
          const leftSide = fixed.left - AVOID_GAP - moving.w
          const candidates = [
            { top: below },
            { top: above },
            { left: rightSide },
            { left: leftSide }
          ]
          let placed = false
          for (const candidate of candidates) {
            const nextTop = candidate.top === undefined ? moving.top : candidate.top
            const nextLeft = candidate.left === undefined ? moving.left : candidate.left
            if (nextTop < 0 || nextLeft < 0) continue
            if (nextTop + moving.h > viewport.h || nextLeft + moving.w > viewport.w) continue
            if (blocked(nextLeft, nextTop, moving.w, moving.h)) continue
            moving.top = nextTop
            moving.left = nextLeft
            placed = true
            break
          }
          // 四个方向都放不下就保持原位 —— 宁可局部压一下，也不要把卡挪到视口外看不见。
          if (!placed) continue
        }
        delete moving.__moving
      }
    }

    /** 把算好的矩形写进 DOM。 */
    function applyCardRect(card, rect) {
      card.style.left = Math.round(rect.left) + 'px'
      card.style.top = Math.round(rect.top) + 'px'
      card.style.width = Math.round(rect.w) + 'px'
      card.style.height = Math.round(rect.h) + 'px'
    }

    function layoutCard(card, spec) {
      if (!overlay) return
      // overlay 的矩形同样走冻结快照：拖动的每一帧都读它 = 每帧一次同步 reflow。
      const box = frozenOverlayBox() ?? overlay.getBoundingClientRect()
      applyCardRect(card, computeCard(layoutViewport(), measureComposer(box), spec))
    }

    function injectStyle() {
      if (document.getElementById(STYLE_ID)) return
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = CSS
      document.head.appendChild(style)
    }

    function ensureRoot() {
      if (root && document.body.contains(root)) return root
      // 宿主会监听 client.js 的 rev 并整页重载，开发期也可能载入两份模块实例。
      // 旧实例留下的层不会被新实例的 dispose 收走，所以这里先清掉同 id 的残留，
      // 否则界面上会叠出第二套卡片（实测过：roots=2、卡片数翻倍）。
      for (const stale of document.querySelectorAll('#' + ROOT_ID)) {
        if (stale.parentNode) stale.parentNode.removeChild(stale)
      }
      root = node('div', 'dbutler-root')
      root.id = ROOT_ID
      document.body.appendChild(root)
      return root
    }

    // 「全部实例」= 没被关掉的默认四卡 + 没被关掉的额外小组件。
    // 关掉只写进 state.hidden，几何仍留在原处，重新打开时回到原来的位置。
    function visibleSpecs() {
      const out = []
      for (const spec of state.widgets) {
        if (state.hidden.indexOf(spec.key) === -1) out.push(spec)
      }
      for (const spec of state.extra) {
        if (state.hidden.indexOf(spec.key) === -1) out.push(spec)
      }
      // 岗位裁面的第一道闸：hide 的**整张卡不进这个列表**。
      //
      // 位置很要紧：这里是"所有要画的东西"的唯一来源 —— render()、layoutAll()、
      // renderAllOfType()、nextSlot() 的占用面积、设置页的小组件行全都从它取。
      // 放在渲染里各判一次，就会漏掉 settings 页那一栏（用户在那里看到"审计流"
      // 一个开关，点开也没有东西，只能判成插件坏了）。
      //
      // external（第三方注册的组件）没有对应的面 id：它的去留由注册方自己管，
      // 这里不裁 —— 给一个不存在的面 id 去判 hide 等于凭空禁掉别人的组件。
      return out.filter((spec) => {
        const type = typeOfSpec(spec)
        if (type === 'external') return true
        return surfaceVisible(type)
      })
    }

    function findSpec(key) {
      for (const spec of state.widgets) if (spec.key === key) return spec
      for (const spec of state.extra) if (spec.key === key) return spec
      return null
    }

    function removeWidget(key) {
      const spec = findSpec(key)
      if (!spec) return
      if (state.hidden.indexOf(key) === -1) state.hidden.push(key)
      persist()
      render()
      announce('已关掉「' + titleOfSpec(spec) + '」，要加回来去设置的「管家界面」里点「＋」')
    }

    function nextKey(type) {
      let index = state.extra.filter((spec) => typeOfSpec(spec) === type).length + 1
      let key = type + '-' + index
      while (findSpec(key)) {
        index += 1
        key = type + '-' + index
      }
      return key
    }

    // 新加的组件放在第一个真正空着的角（按 tr → br → bl → tl 试），
    // 每试一次往下/往里挪 24px；纯几何判断，不读 DOM。
    /**
     * 给新加的小组件找一个不压输入区、也不压别的卡的落点。
     *
     * 一律用 anchor='tl' 存绝对坐标：placeCard 对 tl 的解释就是「从左上角起算」，
     * 存什么位置就落什么位置，不会再被 anchor 反算一遍 —— 用别的锚点存
     * 「这次算好的绝对坐标」会语义错位，实测就会出现卡片跑到别处的现象。
     * 代价是窗口缩放后新卡不跟着贴边；可以接受，用户能自己拖。
     */
    /**
     * 给新加的小组件找一个不压输入区、也不压别的卡的落点。
     *
     * 占用面积一律取「已经画在屏幕上那几张卡的真实位置」，不用 placeCard 重算 ——
     * 重算再判空等于拿推算结果去核对推算结果，一旦坐标系或避让逻辑有偏差，
     * 就会得出「这里是空的」然后把新卡摞上去。
     *
     * 落点一律用 anchor='tl' 存绝对坐标：placeCard 对 tl 的解释就是原样落位，
     * 存什么就落什么，不会再被 anchor 反算一遍。
     */
    function nextSlot(width, height) {
      const frameRect = overlay ? overlay.getBoundingClientRect() : { top: 0, left: 0 }
      const box = {
        w: (overlay && overlay.clientWidth) || 1000,
        h: (overlay && overlay.clientHeight) || 800
      }
      const composer = measureComposer(frameRect)
      // 占用面积一律从**活 DOM** 取：overlay 里已经画出来的每一个 .dbutler-card。
      // 不走 cards 这张登记表 —— 表里存的是上一轮 render 的元素引用，只要那轮
      // 的元素已经没有布局（被替换、被摘掉、还在等首帧），getBoundingClientRect()
      // 就回 0×0，被宽度过滤跳过，于是「看起来哪儿都空」，新卡直接摞上去。
      const taken = []
      if (overlay) {
        for (const card of overlay.querySelectorAll('.dbutler-card')) {
          const rect = card.getBoundingClientRect()
          if (!(rect.width > 0 && rect.height > 0)) continue
          taken.push({
            left: rect.left - frameRect.left,
            right: rect.right - frameRect.left,
            top: rect.top - frameRect.top,
            bottom: rect.bottom - frameRect.top
          })
        }
      }

      const scan = (w, h) => {
        const free = (left, top) =>
          !(composer && overlaps(left, top, w, h, composer)) &&
          !taken.some((item) => overlaps(left, top, w, h, item))

        // ① 先试四个角：离宿主既有内容最远，视觉上最不打扰。
        for (const anchor of ['tr', 'br', 'bl', 'tl']) {
          for (let step = 0; step * 24 < Math.max(box.w, box.h) / 2; step += 1) {
            const offset = 16 + step * 24
            const left = anchor === 'tr' || anchor === 'br' ? box.w - offset - w : offset
            const top = anchor === 'bl' || anchor === 'br' ? box.h - offset - h : offset
            if (left >= 0 && top >= 0 && left + w <= box.w && top + h <= box.h && free(left, top)) {
              return { left, top }
            }
          }
        }
        // ② 四角都占满了就整屏网格扫一遍（每格 24px）。
        for (let top = 0; top + h <= box.h; top += 24) {
          for (let left = 0; left + w <= box.w; left += 24) {
            if (free(left, top)) return { left, top }
          }
        }
        return null
      }

      // 先按原尺寸找；找不到就按比例缩小再找，但不缩到 MIN_W/MIN_H 以下。
      // 缩小只是让它挤进真实存在的缝隙里，不会压住别的卡，也不会压输入区。
      const scales = [1, 0.85, 0.72, 0.6, 0.5]
      for (const scale of scales) {
        const w = Math.max(MIN_W, Math.round(width * scale))
        const h = Math.max(MIN_H, Math.round(height * scale))
        if (w > width || h > height) continue
        const spot = scan(w, h)
        if (spot) {
          // anchor 给 ''：这一组是绝对坐标（见 settleAnchors 的注释），不是「左上角的边距」。
        return { anchor: '', ox: spot.left, oy: spot.top, w, h, shrunk: scale < 1 }
        }
        if (w === MIN_W && h === MIN_H) break
      }

      // ③ 连缩到最小都塞不进去：屏幕上确实没有空位了。
      // 不叠、不压别人的卡 —— 返回 null，由调用方如实说「放不下」并给出怎么办。
      // 叠着加的那张会盖住宿主已有的卡：被盖住的卡既拖不动也点不到 ×，
      // 用户看到的是一块「点不动的板」，比不加更糟。
      return null
    }

    function addBuiltin(type) {
      const entry = WIDGET_TYPES[type]
      if (!entry) return
      // 同类型可以开多张（设置页每行右侧的「＋」）：每张有自己的 key 和自己的落点，
      // 数据共享同一份快照，不必为第二张再拉一遍。
      // 默认卡被关掉的话，再点「＋」直接把它打开（不新建第二个同类型实例，免得 key 冲突）。
      // 这一步必须在找落点之前：加回一张本来就有关掉前位置的卡，不需要新位置。
      const fallback = state.widgets.find((item) => typeOfSpec(item) === type && state.hidden.indexOf(item.key) !== -1)
      if (fallback) {
        state.hidden = state.hidden.filter((item) => item !== fallback.key)
        persist()
        render()
        announce('已加回「' + titleOfSpec(fallback) + '」')
        return
      }
      const size = SIZE_OF_TYPE[type] || { w: 300, h: 200 }
      const spot = nextSlot(size.w, size.h)
      // 缩到最小也塞不进去：不加，并且说清楚为什么。
      // 不加一份盖住别人的卡 —— 被盖住的那张既拖不动也点不到 ×，比不加更糟。
      if (!spot) {
        announce('放不下「' + entry.title + '」了：先把别的组件挪开或关掉一个，再加它')
        return
      }
      // 拉一次数据：新加的组件此前不在界面上，apply() 时的首屏刷新不会替它取数。
      // 直接同步调，不挂到 setTimeout —— 本插件除了便签 debounce 不起任何定时器。
      if (entry.source) refreshSource(entry.source)
      const key = nextKey(type)
      const spec = {
        key,
        type,
        anchor: spot.anchor,
        ox: spot.ox,
        oy: spot.oy,
        w: spot.w,
        h: spot.h,
        style: entry.styles ? entry.styles[0] : ''
      }
      state.hidden = state.hidden.filter((item) => item !== key)
      state.extra.push(spec)
      persist()
      render()
      announce('已加上「' + entry.title + '」' + (spot.shrunk ? '（屏幕有点满，缩小了一档才放进来）' : ''))
    }

    // 「只排当前这些卡」：卡片集合与开关状态一个都不动，只把位置尺寸排回出厂值。
    // 默认三卡照 defaults() 里的几何（看板右上、审计左下、时钟左上偏下 52）；
    // 用户自己加的卡没有出厂位置，按 tr → br → bl → tl 依次找空角，四个角都满了
    // 就都叠到左上并按序号各让 24px（能看、能拖，不会盖成一张）。
    //
    // 早先这个函数顺手把 extra 清空、hidden 清零 —— 那其实是「恢复出厂」的语义，
    // 和「重排」是两件事。拆开之后按钮上的字才和它真做的事对得上。
    function resetLayout() {
      const base = defaults()
      const factory = new Map(base.widgets.map((spec) => [spec.key, spec]))
      const used = new Set()
      for (const spec of state.widgets) {
        const fixed = factory.get(spec.key)
        if (fixed) used.add(fixed.anchor)
      }
      let overflow = 0
      const reflow = (spec) => {
        const fixed = factory.get(spec.key)
        if (fixed) {
          return {
            key: spec.key,
            anchor: fixed.anchor,
            ox: fixed.ox,
            oy: fixed.oy,
            w: fixed.w,
            h: fixed.h,
            style: spec.style || ''
          }
        }
        const size = SIZE_OF_TYPE[typeOfSpec(spec)] || { w: 300, h: 200 }
        const free = ANCHOR_ORDER.find((item) => !used.has(item))
        const step = overflow
        if (free) used.add(free)
        else overflow += 1
        // 没有空角时统一走左上，靠 step 递推错开，保证不重叠。
        return {
          key: spec.key,
          anchor: free || 'tl',
          ox: free ? 16 : 16 + step * 24,
          oy: free ? 16 : 52 + step * 24,
          w: size.w,
          h: size.h,
          style: spec.style || ''
        }
      }
      state.widgets = state.widgets.map(reflow)
      state.extra = state.extra.map(reflow)
      persist()
      render()
      announce('已按出厂位置重排当前这些卡')
    }

    // 「恢复出厂三卡」：卡片集合回到 defaults() 那三张，关掉的重新打开，自己加的移除，
    // 几何全部回出厂值。LAYOUT_REV 不跟着动 —— 它管的是「跨版本几何作废」，
    // 与用户主动重置无关；persist() 照旧写当前的 LAYOUT_REV，下次读档仍按同版本可信处理。
    function restoreFactoryLayout() {
      const base = defaults()
      state.widgets = base.widgets
      state.extra = []
      state.hidden = []
      persist()
      render()
      announce('布局已恢复出厂：三张默认卡，自己加的组件已移除')
    }

    // 设置页顶部那行「正在跑 N 个会话 · 卡住 N 张单」。
    // 只写端点真给了数字的项：T7 的 health 段拿不到某一项时那个键整个不出现，
    // 这里就少写一段；两项都没有（或整段不存在）时返回空串，整行不画 —— 绝不填 0。
    function healthLine(health) {
      if (!isPlainObject(health)) return ''
      const parts = []
      if (typeof health.runningSessions === 'number') parts.push('正在跑 ' + health.runningSessions + ' 个会话')
      if (typeof health.stalledOrders === 'number') parts.push('卡住 ' + health.stalledOrders + ' 张单')
      return parts.join(' · ')
    }

    // 清掉宿主自己的界面壳 —— 现在只剩两条，而且都不是「内容」，是两条肉眼看不见的
    // 拖拽命中带（见 CHROME_HIDE）。这不是开关，是常驻状态：只有插件卸载时才还原。
    //
    // 历史（2026-11-16，用户原话「顶栏没了，底栏也没了」）：上一版为了「主页只留鲸鱼」，
    // 把宿主壳整组藏了 9 条 —— 首页标题组、预览版角标、空会话标题行、权限切换器、输入卡
    // 下方状态行、正文态标题行、info 横幅、视图标签行。代价是把这个界面**唯一能读状态的
    // 地方**一起藏了：上下文占用、生成速度、缓存命中、token 累计、子代理数、预设选择、
    // 智能体团队入口、轨迹/统计视图全都没了。那 9 条全部撤除，不许再加回来（tests 有反向断言）。
    //
    // 侧边栏与输入框上方的「默认工作区 / 标准模式」行本来就不在表里：侧栏是工作区切换与
    // 原生设置入口，藏掉它等于把这插件唯一的那节设置也藏了。
    //
    // 可逆性靠**先记原值再改**：每一项都记下改之前的 inline 值（哪怕是空串），
    // 还原时逐项写回，不删 className、不猜宿主本来是什么。
    const framePatches = new Map()

    // 只改这些元素的 display / visibility，**一行列定义都不写**。
    //
    // 骨架轨道（`_frame` 的 gridTemplateColumns）归宿主所有：它自己就是三轨
    // （`.sidebarCol` / `.centerCol` / `.rightbarCol`，见 AppFrame.tsx:295 与
    // AppFrame.module.css:60/:69/:265）。插件只要写一次列定义，就会把宿主的三轨压成
    // 自己想象的两轨 —— 那正是「界面全空只剩右下角按钮」那场事故的根。
    const CHROME_HIDE = [
      // 侧边栏**不在这里**（曾经是 visibility:hidden，再把首轨写成 0px 来补偿）。
      // 那套的代价是把宿主的工作区切换与原生设置入口一起藏了 —— 侧栏是本插件
      // 「管家界面」设置页的唯一入口，藏它等于把自己的设置页也藏了。宿主的三条轨道原样保留。
      //
      // ① 第一轨的列拖拽把手（AppFrame 的 .handle：position:absolute、top:0、bottom:0、
      // width:8px、margin-left:-4px，8px 命中带正骑在侧栏与正文的列边界上）。
      // **为什么必须藏**：它是一条透明命中带，悬停变 col-resize。管家界面把 overlay 铺满正文，
      // 这条带子就压在左侧卡片的边缘上 —— 想拖卡片会误触成拖列宽，一拖宿主三轨列定义就变。
      ['[class*="_handle"]', 'display', 'none'],
      // ② 会话宽度拖拽条（ConversationRoot 的 .widthHandle：position:absolute、top:0、bottom:0、
      // width:min(10px, ...)）。**为什么必须藏**：正文宽度由管家界面自己定，这条带子拖了也没
      // 效果，只剩「吃掉右侧 10px 命中区」——正好落在右上那张看板卡的右缘，截走卡的点击。
      ['[class*="_widthHandle"]', 'display', 'none']

      // 撤掉的 9 条与各自当初的理由（2026-11-16 用户投诉后全部作废，不许再加回来）：
      // · _titleGroup / _previewBadge：为了「主页只留鲸鱼」藏掉首页标题与「预览版」角标。
      //   但它们只在空会话 hero 里出现，挡不住任何卡片；藏掉的纯粹是「这是哪」的标识。
      // · _headerBlank：空会话顶部「DeepSeek · 新会话」行。它同时是空会话态唯一的状态行。
      // · _modes：输入框左下权限切换器（「工作区内修改」）。用户要能一眼看到当前权限 ——
      //   「默认就是完全权限」不是理由，看不见权限本身就是风险。
      // · _dock：输入卡下方状态行（上下文占用 / 速度 / 缓存命中 / token 累计）。
      //   这是整个界面里唯一能读运行状态的地方，也是用户点名要的第一件东西。
      // · _titleCluster / _headerUtilities：正文态标题行（面包屑 + 右侧动作：预设选择、
      //   子代理数、智能体团队入口都挂在这一行上）。藏了等于把入口全删了。
      // · _notice：输入卡里的 info 横幅（「已复制」这类反馈）。报错走 Toast，但这层不是报错。
      // · _tabs：视图标签行（轨迹 / 统计）。管家界面只该有一屏不成立 —— 这两屏是宿主的能力。
      // 共同教训：这些条目没有一条是「挡住卡片的壳」，全是「读状态与进功能的入口」。
      // 遮罩式的清场只能在真的压住卡片时才做，且要能指着具体像素说清压了哪里。
    ]

    function restoreChrome() {
      for (const [element, saved] of framePatches) {
        // 属性名统一转成 CSS 写法（camelCase → kebab-case）：表里现在是 display 与
        // visibility 两种，将来再加别的属性也不用回来改这段。
        const cssProp = saved.prop.replace(/[A-Z]/g, (ch) => '-' + ch.toLowerCase())
        if (saved.value === '') element.style.removeProperty(cssProp)
        else element.style[saved.prop] = saved.value
      }
      framePatches.clear()
      // 这里**不许**再排一帧（曾经有 scheduleLayout()）。两个理由：
      // ① 剩下两条命中带都是 position:absolute，藏起来改不了宿主布局，本来就不需要重排；
      // ② 更致命的是时序 —— 这个函数只在卸载路径上被调，它排出的那一帧会活到 dispose 之后：
      //    回调里先 applyChrome(false)，而那时 root 已经为 null，宿主节点却还在，
      //    于是刚还原成空串的 _handle / _widthHandle 又被写回 display:none，
      //    还以「原值 = 空串」重新记进 framePatches，下一次挂载就把 none 当成原值。
      //    整页重载才恢复。可逆性靠「先记原值再改」，这一帧等于把记原值这件事毁掉。
    }

    // relayout=false 给「已经在重排流程里」的调用点用：那里紧接着就 layoutAll()，
    // 再 scheduleLayout 一次会变成 rAF 自激循环（每帧都重排，白白吃 CPU）。
    function applyChrome(relayout) {
      // 插件已经拆除了：root 置 null 之后到达的任何一帧都必须空转。
      // 这一行是「卸载后又被藏回去」的正门防线 —— 卸载时宿主节点还挂在页面上，
      // 没有它，一帧迟到的 applyChrome 就能把刚还原好的命中带重新写回 display:none。
      if (!root) return
      // 宿主还没挂上骨架就什么都不做：壳都在骨架里面，没骨架时改了也白改。
      if (!document.querySelector('[class*="_frame"]')) return
      // 以前这里有个 `if (state.enabled !== true) { restoreChrome(); return }`：管家界面关着时
      // 把宿主壳原样还回去。那个开关已经拆了 —— 现在只要插件活着就常驻清场，
      // 卸载（dispose）时 restoreChrome() 一次性还原。
      // 换会话时宿主的 React 会把整块 hero 卸了重挂，旧节点成了脱离文档的孤儿：
      // 它们永远还不了原（也不该还，本来就不在页面上了），留着只是让 Map 越长越大。
      for (const [element] of framePatches) {
        if (!element.isConnected) framePatches.delete(element)
      }
      for (const [selector, prop, value] of CHROME_HIDE) {
        // 用 querySelectorAll：新建会话的过渡瞬间，宿主的 DOM 里可能同时存在两套 hero
        // （旧的还没卸载、新的已经挂上），只取第一个会漏掉新出现的那套。
        for (const element of document.querySelectorAll(selector)) {
          if (!framePatches.has(element)) {
            framePatches.set(element, { prop, value: element.style[prop] || '' })
          }
          // 关键：宿主是 React 渲染的，它重渲染这个节点时会把自己的 style 写回去，
          // 把我们塞进去的 display:none 一起抹掉。所以「已经记过」不等于「已经生效」——
          // 每次都要核对当前值，被抹掉就重新写一遍。不核这一下，新建会话后
          // 「探索未至之境 / 预览版」就回来了（用户实测）。
          if (element.style[prop] !== value) element.style[prop] = value
        }
      }
      if (relayout !== false) scheduleLayout()
    }

    // 播报区：封板结果、SSE 断线、麦克风被拒这类状态用 aria-live 说出，
    // 但不在界面上再堆一行字 —— 视觉上由各自的卡与角标承担。
    let liveRegion = null

    function announce(message) {
      if (!root) return
      if (!liveRegion) {
        liveRegion = node('div', 'dbutler-live')
        liveRegion.setAttribute('role', 'status')
        liveRegion.setAttribute('aria-live', 'polite')
        liveRegion.style.position = 'absolute'
        liveRegion.style.width = '1px'
        liveRegion.style.height = '1px'
        liveRegion.style.overflow = 'hidden'
        liveRegion.style.clip = 'rect(0 0 0 0)'
        liveRegion.style.whiteSpace = 'nowrap'
        root.appendChild(liveRegion)
      }
      liveRegion.textContent = String(message || '')
    }

    function render() {
      if (!root) return
      // 重建界面会把菜单节点一起抹掉，先按正常路径收掉（同时摘掉挂在 document/window 上的监听）。
      closeMenu()
      root.textContent = ''
      cards = new Map()
      bodies = new Map()
      overlay = null
      strip = null
      clockViews.clear()
      liveRegion = null
      clockSecond = -1

      // 这里本来有个 `if (!state.enabled) { applyChrome(); return }`：存档里那个开关是 false
      // 时整层界面都不建。那正是「重启后界面全没了」的根因 —— 关掉界面的开关长在界面里，
      // 关了就再也点不开。开关已拆，这里无条件往下建界面。

      overlay = node('div')
      overlay.style.position = 'absolute'
      overlay.style.inset = '0'
      overlay.style.pointerEvents = 'none'
      root.appendChild(overlay)

      for (const spec of visibleSpecs()) {
        const card = buildCard(spec)
        cards.set(spec.key, card)
        overlay.appendChild(card)
      }

      // 灯柱细条不属于任何一张卡：它贴在底部横贯，在 overlay 里（要跟着中心的
      // 矩形走），但不是可拖动的卡片。
      strip = node('div', 'dbutler-strip')
      strip.hidden = state.lampbar !== true
      overlay.appendChild(strip)

      applyChrome()

      layoutAll()
      for (const spec of visibleSpecs()) renderBody(spec)
      renderLampStrip()
      startClock()
    }

    function layoutAll() {
      if (!root) return
      const center = document.querySelector('[class*="_centerCol"]')
      let rect = null
      if (center) {
        const measured = center.getBoundingClientRect()
        if (measured.width > 0 && measured.height > 0) rect = measured
      }
      if (rect) {
        root.style.left = Math.round(rect.left) + 'px'
        root.style.top = Math.round(rect.top) + 'px'
        root.style.width = Math.round(rect.width) + 'px'
        root.style.height = Math.round(rect.height) + 'px'
      } else {
        // 匹配不到宿主三栏容器（类名随构建变化）时退回视口，界面不因此消失。
        root.style.left = '0px'
        root.style.top = '0px'
        root.style.width = window.innerWidth + 'px'
        root.style.height = window.innerHeight + 'px'
      }
      if (overlay) {
        // 必须走 visibleSpecs()：用户自己加的小组件存在 state.extra，不在 state.widgets 里。
        // 只遍历 widgets 会让新加的卡片拿不到 left/top/width/height，停在文档流的起始位置。
        //
        // 先把所有卡的矩形算出来、再统一解互压、最后一次性写样式：单张算的时候看不见别人，
        // 算完再解才能同时避让输入区与彼此。
        const viewport = layoutViewport()
        // 老存档（layoutRev 5 及以前）里 anchor 是有意义的角落语义，ox/oy 是到那条边的距离；
        // 这里量到真实视口后一次性换算成绝对坐标并落盘，之后 anchor 一律是空串。
        // 必须排在建卡之前：换算完 computeCard 才只认 ox/oy。
        settleAnchors(viewport)
        const composer = measureComposer(overlay.getBoundingClientRect())
        // 灯柱贴着输入区上沿走，不再用 CSS 的 bottom:12px 硬贴容器底 ——
        // 容器底就是会话框那一行，贴上去正好压在输入框上（用户原话）。
        placeLampStrip(composer)
        const specs = visibleSpecs()
        const rects = specs.map((spec) => computeCard(viewport, composer, spec))
        resolveCardCollisions(rects, viewport, composer)
        for (let index = 0; index < specs.length; index += 1) {
          const card = cards.get(specs[index].key)
          if (card) applyCardRect(card, rects[index])
        }
      }
    }

    function scheduleLayout() {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        // 每次重排顺手补一次宿主壳的隐藏：首屏那一刻 _handle / hero 文字这一组节点
        // 可能还没挂上来（宿主是分批渲染的），一次 applyChrome 漏掉的元素之后没人再补 ——
        // 真机上就出现过「把手藏了一半、标题还在」。
        // applyChrome 对已记过的元素是幂等的（framePatches.has 直接 continue）。
        applyChrome(false)
        layoutAll()
      })
    }

    // 时钟走 rAF（本地绘制，不触网）：只在显示的秒数变了才改文本。
    // 界面关掉时不再排队下一帧——空闲期不留任何持续运行的循环。
    function tickClock() {
      clockFrame = requestAnimationFrame(tickClock)
      const clocks = visibleSpecs().filter((spec) => typeOfSpec(spec) === 'clock')
      if (clocks.length === 0) return
      const now = new Date()
      // 指针款要连续扫：它每帧都重算三根针的角度（秒内小数靠 getMilliseconds()）。
      updateClockHands(now)
      const second = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds()
      if (second === clockSecond) return
      clockSecond = second
      // 数字 / 电子 / 便签一秒才变一次；而且各自内部还按 key 去重，
      // 同一秒里连跑两帧也不会白写 DOM。
      updateClockTexts(now)
    }

    function startClock() {
      if (clockFrame) return
      clockFrame = requestAnimationFrame(tickClock)
    }

    function stopClock() {
      if (!clockFrame) return
      cancelAnimationFrame(clockFrame)
      clockFrame = 0
    }

    function onVisibilityChange() {
      if (document.hidden === true) return
      // 用户动作触发（不是定时器）：回到可见时补拉一次。
      refreshBoard()
    }

    function dispose() {
      closeMenu()
      stopClock()
      stopVoice()
      stopAutoRead()
      stopSpeech()
      if (notesTimer) { clearTimeout(notesTimer); notesTimer = 0 }
      if (source) { source.close(); source = null }
      if (frame) { cancelAnimationFrame(frame); frame = 0 }
      stopSidebarWait()
      if (observer) { observer.disconnect(); observer = null }
      document.removeEventListener('visibilitychange', onVisibilityChange)
      document.removeEventListener('keydown', onGlobalKeyDown)
      // 侧栏是第二类副作用（不由 framePatches 管），单独还原。**必须排在 hostCtx 清空之前**：
      // 展开要的 layout 服务是从 hostCtx 上取的，清空之后再调就只剩一句 warn。
      restoreSidebarCollapsedByUs()
      hostCtx = null
      window.removeEventListener('resize', scheduleLayout)
      // 卸载时必须把宿主的骨架与文字还回去 —— 否则插件一卸，侧边栏就永远没了。
      if (framePatches.size > 0) restoreChrome()
      // restoreChrome 之后再取消一次：上面那次 cancelAnimationFrame 在它之前，
      // 覆盖不到 restoreChrome 期间排出的帧（历史版本的 restoreChrome 就会排一帧）。
      if (frame) { cancelAnimationFrame(frame); frame = 0 }
      settingsBump = null
      if (typeof window !== 'undefined' && window && window.__DSH_BUTLER__) {
        try { delete window.__DSH_BUTLER__ } catch (error) { window.__DSH_BUTLER__ = undefined }
      }
      if (root && root.parentNode) root.parentNode.removeChild(root)
      root = null
      // 槽位里的节点必须单独清：它们是宿主渲染的树，不在我们自己的 root 底下。
      // 宿主没有「移除 slot entry」的 API（docs/交接.md 实测记录），所以只能清 DOM。
      // 不清的后果是用户可见的：禁用插件后小组件、鲸鱼、封板键还留在界面上。
      clearMountedSlots()
      overlay = null
      cards = new Map()
      bodies = new Map()
      clockViews.clear()
      liveRegion = null
      clockRefs = null
      const style = document.getElementById(STYLE_ID)
      if (style && style.parentNode) style.parentNode.removeChild(style)
    }

    // ── React 挂件层 ─────────────────────────────────────────────────────
    //
    // 这一层只往宿主 slot 里渲东西：像素鲸鱼挂 `conversation.hero.brand.mark`（single/root，
    // 注册上去就顶掉宿主默认的圆形品牌图标），小组件层挂 `shell.overlay`（list/root）。
    // 上面那四张卡仍是纯 DOM 实现（拖拽 + 避让 + 便签），两者共存，不在本轮动。
    //
    // 硬约束（违反了挂件会静默消失）：
    //   1. 不 require 任何 @deepseek-ai/dsh-client-* 包，只用宿主给的 react；
    //   2. 不向 document.body 追加 React 节点，树一律渲染在 slot 里；
    //   3. 渲染路径上没有会抛的表达式（某个 entry 抛一次就整条退役）；
    //   4. hooks 只在组件顶层调用（本层没有 hook，纯函数组件）。
    const WHALE_PATH = 'M10 0h2v1h-2zM15 0h2v1h-2zM3 1h9v1h-9zM15 1h3v1h-3zM22 1h1v1h-1zM2 2h10v1h-10zM15 2h8v1h-8zM1 3h12v1h-12zM15 3h8v1h-8zM1 4h13v1h-13zM16 4h6v1h-6zM0 5h15v1h-15zM17 5h4v1h-4zM0 6h2v1h-2zM4 6h16v1h-16zM0 7h2v1h-2zM7 7h6v1h-6zM14 7h5v1h-5zM0 8h2v1h-2zM8 8h11v1h-11zM0 9h2v1h-2zM9 9h5v1h-5zM15 9h4v1h-4zM0 10h3v1h-3zM10 10h8v1h-8zM0 11h3v1h-3zM10 11h8v1h-8zM1 12h3v1h-3zM7 12h2v1h-2zM11 12h6v1h-6zM2 13h3v1h-3zM7 13h3v1h-3zM12 13h5v1h-5zM2 14h10v1h-10zM13 14h5v1h-5zM4 15h14v1h-14zM5 16h8v1h-8z'

    // 内联图标表，统一 24×24、stroke=currentColor —— 不引外部资源、不引 npm 包。
    const ICONS = {
      board: 'M3 5h18v14H3zM3 9h18',
      gauge: 'M4 18a8 8 0 0 1 16 0M12 14l4-4',
      policy: 'M6 3h9l3 3v15H6zM9 9h6M9 13h6M9 17h4',
      audit: 'M4 5h16v14H4zM8 9h8M8 13h8M8 17h5',
      clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2',
      refresh: 'M20 12a8 8 0 1 1-2.34-5.66M20 4v4h-4',
      close: 'M6 6l12 12M18 6L6 18',
      // 放大镜：一个圆 + 一条柄，同一条 d 里的两个子路径（svgIcon 只画一条 path）。
      search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM16 16l4 4',
      drag: 'M9 6h2v2H9zM13 6h2v2h-2zM9 11h2v2H9zM13 11h2v2h-2zM9 16h2v2H9zM13 16h2v2h-2z',
      plus: 'M12 5v14M5 12h14',
      minus: 'M5 12h14',
      gear: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6L7 7M17 17l1.4 1.4M18.4 5.6L17 7M7 17l-1.4 1.4',
      expand: 'M9 3H3v6M15 21h6v-6M3 3l7 7M21 21l-7-7',
      collapse: 'M3 9h6V3M21 15h-6v6M10 10L3 3M14 14l7 7',
      success: 'M4 12l5 5L20 6',
      fail: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM9 9l6 6M15 9l-6 6',
      running: 'M4 12h4l2-4 3 8 2-4h5',
      pause: 'M9 5v14M15 5v14',
      retry: 'M4 12a8 8 0 0 1 14-5M18 3v4h-4M20 12a8 8 0 0 1-14 5M6 21v-4h4',
      notes: 'M5 4h14v16H5zM8 8h8M8 12h8M8 16h5',
      check: 'M4 12l5 5L20 6',
    }

    // 无 React 时所有组件返回 null：绝不抛，只让这一层安静缺席。
    function icon(name, size) {
      if (!h) return null
      const px = size || 16
      return h('svg', {
        className: 'dbw-icon',
        viewBox: '0 0 24 24',
        width: px,
        height: px,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
      }, h('path', { d: ICONS[name] || ICONS.board }))
    }

    // ── Butler 工作区入口 ───────────────────────────────────────────────
    //
    // 宿主把工作区与导航都给成了服务：uiWorkspace（选会话 / 建目录）与 workspaces（建工作区）。
    // 这里只做三件事：把 Butler 主会话放进一个独立工作区、记住它的 sessionId、给一个进去的入口。
    // 不抢启动：mount 时不碰当前会话，只有点按钮或按 ⌘/Ctrl+Shift+B 才导航。
    let hostCtx = null

    // 服务必须是「可选」地取：直接 ctx.uiWorkspace 在未注入时会抛（cordis 的 proxy trap），
    // 所以先走反射层的宽松取值，再退回直接读属性。拿不到就返回 null，由调用方降级。
    function serviceOf(name) {
      if (!hostCtx) return null
      try {
        if (hostCtx.reflect && typeof hostCtx.reflect.get === 'function') {
          const found = hostCtx.reflect.get(name, false)
          if (found) return found
        }
      } catch (error) {
        // 反射层也拿不到就继续往下试，不在这里抛。
      }
      try {
        const direct = hostCtx[name]
        if (direct) return direct
      } catch (error) {
        // 未注入的服务名在这里会抛：当作没有。
      }
      return null
    }

    // ── 启动时收起一次宿主侧栏（电视场景）────────────────────────────────
    //
    // 为什么只切一次：宿主每次换会话、每次热重载都会重挂客户端插件，mount 时就切的话
    // 用户手一按 ⌘B 打开，下一次重挂又给收回去 —— 那不是「默认收起」，是「不许打开」。
    // 所以整条路径只有一个一次性开关：sessionStorage 记「已经切过」，置位就彻底不再进。
    //
    // 为什么先读状态再切：宿主自己可能已经（或用户手动）把侧栏收起来了，这时候再 toggle
    // 等于把它打开 —— 正是反效果。判据是 AppFrame 上的 data-sidebar-collapsed 属性，
    // 它只在收起时出现（正常态直接没有这个属性）。
    //
    // 拿不到 layout 服务、拿不到 sessionStorage、骨架 2 秒还没挂上：一律静默退出。
    // 这条路径不该在用户的界面上留下任何痕迹 —— 不能弹窗，也不该抢读屏。
    const SIDEBAR_ONCE_KEY = 'dsh.butler.sidebar.collapsed.v1'
    const SIDEBAR_WAIT_MS = 2000
    let sidebarWaitFrame = 0
    let sidebarWaitStart = 0
    // 侧栏是插件施加给宿主的**第二类**副作用：它不由 framePatches 管，restoreChrome() 覆盖不到。
    // 这个标记只在「toggleSidebar() 真的调成功了」之后置位 —— 宿主本来就收着那条分支不置位，
    // 那是用户（或宿主自己）的收，跟我们无关，卸载时也就不该去展开。
    let sidebarCollapsedByUs = false

    // sessionStorage 在隐私模式 / 沙箱 iframe 里可能直接抛（访问本身就抛），所以连取都要包起来。
    function sidebarOnceStore() {
      try {
        if (typeof sessionStorage === 'undefined' || !sessionStorage) return null
        return sessionStorage
      } catch (error) {
        return null
      }
    }

    function sidebarCollapsedNow() {
      try {
        return Boolean(document.querySelector('[data-sidebar-collapsed]'))
      } catch (error) {
        return false
      }
    }

    function stopSidebarWait() {
      if (sidebarWaitFrame) { cancelAnimationFrame(sidebarWaitFrame); sidebarWaitFrame = 0 }
    }

    // 一次性、可关、可降级。**不要**把它挂到 resize 或 MutationObserver 上：那是轮询。
    function ensureSidebarCollapsedOnce() {
      if (state.autoCollapseSidebar !== true) return
      const store = sidebarOnceStore()
      // 已经切过就彻底退出：用户之后按 ⌘B 打开，不该被我们再收回去。
      try {
        if (store && store.getItem(SIDEBAR_ONCE_KEY) === '1') return
      } catch (error) {
        // 读不了就当没切过，下面照常尝试（写也会失败，所以最多切一次不会重复）。
      }
      // 万一上一次 apply 没走 dispose（热重载），先把上一轮的等待帧收掉，别叠两条。
      stopSidebarWait()
      sidebarWaitStart = Date.now()
      // 骨架是宿主渲染的，apply 这一刻通常还没挂上。用 rAF 等它，最多 SIDEBAR_WAIT_MS。
      // 不用 setTimeout：本文件的「零定时轮询」纪律只留了便签 debounce 与请求中止器两处。
      const step = () => {
        sidebarWaitFrame = 0
        if (!document.querySelector('[class*="_frame"]')) {
          if (Date.now() - sidebarWaitStart >= SIDEBAR_WAIT_MS) return
          sidebarWaitFrame = requestAnimationFrame(step)
          return
        }
        // 宿主已经收着了：不再 toggle，只把一次性开关置位，免得下次重挂又来一趟。
        if (sidebarCollapsedNow()) {
          try { if (store) store.setItem(SIDEBAR_ONCE_KEY, '1') } catch (error) { /* 写不进就算了 */ }
          return
        }
        const layout = serviceOf('layout')
        if (!layout || typeof layout.toggleSidebar !== 'function') {
          // 拿不到服务必须降级：只 warn 一次，不重试、不弹窗、不 announce。
          console.warn('[dsh-butler] 宿主没有 layout 服务，启动时收起侧栏这一步跳过')
          return
        }
        try {
          layout.toggleSidebar()
          sidebarCollapsedByUs = true
          if (store) store.setItem(SIDEBAR_ONCE_KEY, '1')
        } catch (error) {
          console.warn('[dsh-butler] 收起侧栏失败：' + messageOf(error))
        }
      }
      sidebarWaitFrame = requestAnimationFrame(step)
    }

    // 卸载时把「我们收起来的侧栏」还回去。只还原我们自己收的那一次：
    // ① 标记没置位（宿主本来就收着 / 我们没动过）→ 一律不碰；
    // ② 宿主现在已经开着（用户自己按 ⌘B 打开了）→ 不碰，否则就把它又关回去；
    // ③ 一次同步尝试，拿不到服务或抛错就 warn 一次算了，不重试、不加定时器、不弹窗。
    function restoreSidebarCollapsedByUs() {
      if (sidebarCollapsedByUs !== true) return
      const stillCollapsed = sidebarCollapsedNow()
      sidebarCollapsedByUs = false
      if (!stillCollapsed) return
      const layout = serviceOf('layout')
      if (!layout || typeof layout.toggleSidebar !== 'function') {
        console.warn('[dsh-butler] 宿主没有 layout 服务，卸载时展开侧栏这一步跳过')
        return
      }
      try {
        layout.toggleSidebar()
      } catch (error) {
        console.warn('[dsh-butler] 展开侧栏失败：' + messageOf(error))
      }
    }

    // 任何东西（字符串 / Error / 宿主 RPC 错误）都能翻成一句人能读的话。
    function messageOf(error) {
      if (!error) return '未知原因'
      if (typeof error === 'string') return error
      if (error.rpcError && typeof error.rpcError.message === 'string' && error.rpcError.message) {
        return error.rpcError.message
      }
      if (typeof error.message === 'string' && error.message) return error.message
      return String(error)
    }

    // 缺服务时给一句能显示在 title 上的原因；齐了就返回空串。
    function missingServicesText(ui, workspaces) {
      const missing = []
      if (!ui || typeof ui.openSession !== 'function' || typeof ui.connectWorkspace !== 'function') missing.push('uiWorkspace')
      if (!workspaces || typeof workspaces.create !== 'function') missing.push('workspaces')
      if (missing.length === 0) return ''
      // 一句话说清「为什么按不动」：缺谁、点了会发生什么。不再往上抛。
      return '宿主未提供工作区服务（缺 ' + missing.join(' / ') + '），进不了 Butler 工作区'
    }

    // 路径工具：宿主回的设置文件路径是绝对路径，两个平台都得认。
    function parentDir(path) {
      const value = typeof path === 'string' ? path : ''
      if (!value) return ''
      const cut = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'))
      if (cut <= 0) return ''
      const head = value.slice(0, cut)
      // Windows 盘根（C:\）保留分隔符，别把 'C:' 当成可写目录。
      return head.length === 2 && head.charAt(1) === ':' ? head + '\\' : head
    }

    function joinPath(dir, name) {
      if (!dir) return name
      const last = dir.slice(-1)
      if (last === '/' || last === '\\') return dir + name
      return dir + (dir.indexOf('\\') >= 0 && dir.indexOf('/') < 0 ? '\\' : '/') + name
    }

    // createDirectory 撞到已有目录时抛 directory-exists：那正是我们要的结果，吞掉。
    function isDirectoryExists(error) {
      if (!error) return false
      const code = error.rpcError && error.rpcError.code ? error.rpcError.code : error.code
      if (code === 'directory-exists') return true
      return messageOf(error).indexOf('already exists') >= 0
    }

    // 会话还在不在：拿不到会话列表时返回 null（不知道），别把「不知道」当成「不在」。
    function sessionKnown(ui, sessionId) {
      try {
        const store = ui && ui.sessions ? ui.sessions : null
        const list = store && store.list && typeof store.list.getSnapshot === 'function' ? store.list : null
        const snapshot = list ? list.getSnapshot() : null
        if (!snapshot || !Array.isArray(snapshot.ids)) return null
        return snapshot.ids.indexOf(sessionId) >= 0
      } catch (error) {
        return null
      }
    }

    // 纯读一次设置：只要 path（定位 $DSH_HOME）与 butlerSessionId（上次记下的主会话）。
    async function readButlerSettings() {
      const data = await callBridge('settings', {})
      return isPlainObject(data) ? data : {}
    }

    // 把主会话编号落盘。写不进去必须抛：不能让用户以为下次还能直接进来。
    async function saveButlerSessionId(sessionId) {
      let data = null
      try {
        data = await callBridge('settings', { butlerSessionId: sessionId })
      } catch (error) {
        throw new Error('工作区建好了，但主会话没记下（' + messageOf(error) + '）；再点一次可以重试')
      }
      const stored = data && isPlainObject(data.settings) ? textOf(data.settings.butlerSessionId) : ''
      if (data.saved !== true || stored !== sessionId) {
        throw new Error('工作区建好了，但主会话没记下（设置文件没确认写入）；再点一次可以重试')
      }
      return true
    }

    // 首启：建目录 → 建工作区（幂等）→ 拿一个空白主会话 → 记下 sessionId。
    async function buildButlerWorkspace(ui, workspaces, data) {
      // 调用前先判空早退：缺服务时这两行会变成 TypeError，而它不该把调用方一起打断。
      if (!ui || typeof ui.createDirectory !== 'function'
        || !workspaces || typeof workspaces.create !== 'function') {
        console.warn('[dsh-butler] 工作区服务不全，这次不建 Butler 工作区')
        return null
      }
      // 设置文件是 <$DSH_HOME>/butler/settings.json，往上两级就是 $DSH_HOME；路径空着就不猜。
      const settingsPath = textOf(data && data.path)
      const home = settingsPath ? parentDir(parentDir(settingsPath)) : ''
      if (!home) {
        throw new Error('拿不到宿主的数据目录，不知道 Butler 工作区该建在哪；这次没有建')
      }
      const dir = joinPath(home, 'butler-workspace')
      try {
        await ui.createDirectory(home, 'butler-workspace')
      } catch (error) {
        if (!isDirectoryExists(error)) throw error
      }
      const workspace = await workspaces.create({ path: dir })
      const workspaceId = workspace && typeof workspace.workspaceId === 'string' ? workspace.workspaceId : ''
      if (!workspaceId) throw new Error('工作区建好了，但宿主没回工作区编号；这次没有记主会话')
      const sessionId = await ui.connectWorkspace(workspaceId)
      const id = typeof sessionId === 'string' ? sessionId : ''
      if (!id) throw new Error('工作区建好了，但宿主没回主会话编号；这次没有记')
      await saveButlerSessionId(id)
      return id
    }

    // 进入 Butler 工作区：记过且会话还在就直接进（不重建）；否则建一次再进。
    //
    // 同一趟只能有一个：快捷键（⌘⇧B）与按钮挨着按下时，两个调用都会读到「还没有主会话」，
    // 然后各建一个工作区、各连一个主会话 —— 用户看见两份 Butler 会话，设置里只记下后一个，
    // 前一个从此成了飘着的孤儿。所以第二个调用直接复用第一个的 Promise，不重跑。
    let enteringButler = null
    // 本页面这一趟已经建出来的主会话：设置文件写失败时靠它兜底，避免重建成第二份。
    let builtButlerSession = ''
    async function enterButler() {
      const ui = serviceOf('uiWorkspace')
      const workspaces = serviceOf('workspaces')
      const missing = missingServicesText(ui, workspaces)
      // 缺服务不抛：抛出去会把快捷键、按钮、整条 then 链一起打断。
      // 早退返回 null，调用方按「没进去」处理（按钮那边本来就已经 disabled）。
      if (missing) {
        console.warn('[dsh-butler] ' + missing)
        return null
      }
      // 同一趟已经在走了就搭它的车（理由见上）。
      if (enteringButler !== null) return enteringButler
      enteringButler = enterButlerOnce(ui, workspaces)
      try {
        return await enteringButler
      } finally {
        enteringButler = null
      }
    }

    // 首启自检：装配后跑一次，把 Butler 工作区准备好。
    // 只准备、不跳转 —— 用户此刻正在自己的会话里，切走等于替他做决定。
    //
    // 整条链只跑一次：bootRan 是这一趟的判据，失败也不清它。
    // 首启自检失败该安静下来（只 warn），不能变成每次挂载都重试一遍的隐式轮询。
    /**
     * 接住服务端下发的面投影并据此重画界面。
     *
     * 三件事，顺序不能换：
     *   1. 先确认这份投影**可用**（known === true 且 render 是数组）。不可用就整条
     *      丢掉 —— 拿一份坏数据去裁界面，结果是"什么都没了"，而用户没有任何线索。
     *   2. 比对：与上一份逐字段相同就**不重画**。bootstrap 只跑一次，但换 session
     *      或热重载会重跑；每次重画都会把用户拖到一半的卡弹回原位。
     *   3. 重画。裁面改的是"建不建节点"，只有重建才能生效。
     *
     * @param {object} payload /bootstrap 的扁平回包
     */
    function applySurfacePolicy(payload) {
      const surfaces = isPlainObject(payload) ? payload.surfaces : null
      if (!isPlainObject(surfaces) || surfaces.known !== true || !Array.isArray(surfaces.render)) {
        // 没配岗位 / 没这个字段：不裁。**不清空已有策略** —— 一份坏的投影不该把
        // 上一份好的抹掉（那会突然把按钮全放出来）。
        return false
      }
      const next = {
        roleId: textOf(surfaces.roleId),
        known: true,
        render: surfaces.render.map((item) => ({
          id: textOf(item && item.id),
          title: textOf(item && item.title),
          kind: textOf(item && item.kind),
          state: item && item.state === 'deny' ? 'deny' : 'show',
          denyReason: textOf(item && item.denyReason),
        })),
        hiddenCount: Number.isFinite(surfaces.hiddenCount) ? surfaces.hiddenCount : 0,
        note: textOf(surfaces.note),
      }
      const encoded = JSON.stringify(next)
      if (surfacePolicy !== null && JSON.stringify(surfacePolicy) === encoded) return false
      surfacePolicy = next
      render()
      return true
    }

    let bootRan = false
    async function bootBootstrap() {
      if (bootRan) return null
      bootRan = true
      try {
        const payload = await callBridgeFlat('bootstrap', 'POST')
        // 岗位面投影：**在同一个回包里**，不另发一条请求。
        // 位置在这里而不是 apply 首屏那段：首屏要在 100ms 内出东西，而这条要等一次
        // HTTP。晚到的策略会重画一次界面（见 applySurfacePolicy 里的说明）。
        applySurfacePolicy(payload)
        const exists = isPlainObject(payload) && payload.butlerWorkspaceExists === true
        const saved = isPlainObject(payload) ? textOf(payload.butlerSessionId) : ''
        // 目录在、编号也记着：什么都不用做，连设置都不用再读一次。
        if (exists && saved !== '') return saved
        const ui = serviceOf('uiWorkspace')
        const workspaces = serviceOf('workspaces')
        // 缺服务静默返回：首启是顺带做的事，缺能力时不让它把界面挂载链打断。
        if (!ui || !workspaces) return null
        if (!exists) {
          // 只用已有的建档路：它内部 connectWorkspace + saveButlerSessionId，
          // 不含 openSession —— 建出来的主会话留给用户自己按「进入」。
          const sessionId = await buildButlerWorkspace(ui, workspaces, await readButlerSettings())
          builtButlerSession = sessionId || ''
          return builtButlerSession
        }
        // 目录在、编号空着：这里没有工作区编号可用，不猜也不重建；
        // 用户按「进入」时 enterButler 那条路会补记。
        return null
      } catch (error) {
        console.warn('[dsh-butler] 首启自检失败：' + messageOf(error))
        return null
      }
    }

    async function enterButlerOnce(ui, workspaces) {
      const data = await readButlerSettings()
      const saved = data && isPlainObject(data.settings) ? textOf(data.settings.butlerSessionId) : ''
      if (saved && sessionKnown(ui, saved) !== false) {
        try {
          ui.openSession(saved)
          return saved
        } catch (error) {
          // 记下的会话已经不在了：往下重建一次并覆盖编号。
        }
      }
      // 上一次已经建出主会话、只是没记进设置文件（写盘失败时就会这样）：直接复用，
      // 别再建第二个。记不下的账要在这里补记，否则下次刷新界面又走上重建那条路。
      if (builtButlerSession !== '' && sessionKnown(ui, builtButlerSession) !== false) {
        try {
          await saveButlerSessionId(builtButlerSession)
        } catch (error) {
          // 还是写不进去就先认这个会话用着正确的那一个；不因为记不下账而丢弃它。
        }
        ui.openSession(builtButlerSession)
        return builtButlerSession
      }
      const sessionId = await buildButlerWorkspace(ui, workspaces, data)
      // 建不出来（服务中途没了 / 目录拿不到）就到此为止，别再拿 null 去 openSession。
      if (!sessionId) return null
      builtButlerSession = sessionId
      ui.openSession(sessionId)
      return sessionId
    }

    // 全局唤起键：⌘/Ctrl+Shift+B。只碰这一个组合，不抢 ⌘,（那是宿主设置页的）。
    function onGlobalKeyDown(event) {
      if (!event || event.defaultPrevented) return
      // Esc 收面板：它盖在会话上方，键盘用户得有一条不摸鼠标的退路。
      // 只在面板真开着时吃这个键，否则会把宿主的 Esc（关弹窗、取消输入）抢掉。
      if (event.key === 'Escape' && state.butlerHome === true) {
        state.butlerHome = false
        if (typeof homeBump === 'function') homeBump()
        return
      }
      if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.altKey) return
      const key = typeof event.key === 'string' ? event.key.toLowerCase() : ''
      if (key !== 'b') return
      event.preventDefault()
      enterButler().then((sessionId) => {
        // null = 服务缺失或没建成，enterButler 里已经 warn 过，这里不报成功。
        if (sessionId) announce('已进入 Butler 工作区')
      }).catch((error) => {
        announce('进不去 Butler 工作区：' + messageOf(error))
      })
    }

    // 像素鲸鱼：单色 path（489 字符 / 229 格，viewBox 23×17），颜色由外层 color 决定，
    // 所以宿主一换明暗就跟着变，这里不写任何颜色。
    function WhaleMark() {
      if (!h) return null
      return h('svg', {
        className: 'dbw-whale',
        viewBox: '0 0 23 17',
        // 宽高写属性也写一份：本文件的 CSS 由 injectStyle() 注入，万一它没跑起来（别的入口
        // 先挂了挂件），只带 viewBox 的 svg 会撑成 300×150，主页那张图就歪了。
        width: 146,
        height: 108,
        role: 'img',
        'aria-label': '管家鲸鱼',
        focusable: 'false',
      }, h('path', { d: WHALE_PATH, fill: 'currentColor' }))
    }

    // ── React 交互层：封板键 / 管家设置页 ────────────────────────────────
    //
    // 这一层不碰数据，只把人的意图翻成一次桥调用或一次本机动作。
    // 所有「拿不到」都照实说：桥没有端点就写「桥没有 /dispatch」，不做假成功。

    // 设置页需要能被动刷新（别处改了 fullscreen / 组件开关，页里得跟着变）。
    let settingsBump = null

    function renderSettings() {
      if (typeof settingsBump === 'function') settingsBump()
    }

    // 草稿读取：宿主输入框是 contenteditable 的 div（不是 textarea），
    // 可见的那个才是正在编辑的；隐藏的隐藏编辑器不取。
    function readDraft() {
      const nodes = document.querySelectorAll('div[contenteditable="true"][role="textbox"]')
      for (const element of nodes) {
        const rect = element.getBoundingClientRect()
        if (rect.width > 0 && rect.height > 0) return element.innerText || ''
      }
      return ''
    }

    function clearDraft() {
      const nodes = document.querySelectorAll('div[contenteditable="true"][role="textbox"]')
      for (const element of nodes) {
        const rect = element.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) continue
        element.focus()
        element.textContent = ''
        element.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      }
      return false
    }

    // 封板：把输入框里的草稿封成一张工单。
    //
    // 桥现在只有六条端点，全是只读快照（board / dashboard / policy / audit / rate / events），
    // 没有写入口。所以这一键的职责划到「读出草稿 → 摆出预览 → 交给宿主自己的派单链路」，
    // 不在这里假装写成功：真能落单的路是 `/butler` 命令与 `plugin_team` 工具，两条都在宿主侧，
    // 客户端拿不到、也不该绕过。
    //
    // 注意：剪贴板这条路必须同步走完。`navigator.clipboard.writeText` 在「不是真用户
    // 手势」时会一直挂着 —— 既不 resolve 也不 reject，await 它等于把按钮钉死在
    // 「封板中」，之后再也不响应（实测就是这么挂住的）。
    // 所以先用同步的 execCommand('copy')：临时把草稿塞进一个藏在我们自己层里的
    // textarea、选中、复制、立刻摘掉。不往 document.body 追加节点，也不动用户的输入框。
    function copySync(text) {
      const host = root || (document.body && document.body)
      if (!host) return false
      const area = document.createElement('textarea')
      area.value = text
      area.setAttribute('readonly', 'readonly')
      area.style.position = 'fixed'
      area.style.left = '-9999px'
      area.style.top = '0'
      area.style.opacity = '0'
      host.appendChild(area)
      let ok = false
      try {
        area.select()
        ok = document.execCommand('copy') === true
      } catch (error) {
        ok = false
      }
      if (area.parentNode) area.parentNode.removeChild(area)
      return ok
    }

    // 因此本键做三件事：把草稿读出来（预览区要显示）、把草稿原文塞进剪贴板（用户直接粘到
    // /butler 后面就成了一条派单）、把「下一步该做什么」用 aria-live 播报出来。
    // 拿不到剪贴板就退回原文播报，不静默失败。
    function sealDraft() {
      const draft = readDraft().trim()
      if (!draft) {
        announce('输入框是空的，没有可封板的草稿')
        return { ok: false, message: '输入框是空的' }
      }
      const copied = copySync(draft)
      announce(copied
        ? '草稿已复制到剪贴板：粘贴到 /butler 后面就是一张派单任务书'
        : '草稿已封好：剪贴板不可用，手动复制输入框里的内容，粘到 /butler 后面派单')
      return { ok: true, copied }
    }

    // 预设清单同样要问桥（浏览器侧拿不到宿主服务）。桥没有这条端点时整块不显示，
    // 不硬编码任何预设名。
    async function loadPresets() {
      try {
        const data = await callBridge('presets', {})
        const list = data && Array.isArray(data.presets) ? data.presets : []
        return list.filter((item) => isPlainObject(item) && textOf(item.id))
      } catch (error) {
        return []
      }
    }

    let SealButton = function EmptySeal() { return null }
    let SettingsPage = function EmptySettings() { return null }
    let ButlerEntry = function EmptyButlerEntry() { return null }

    if (h && React && typeof React.useState === 'function') {
      SealButton = function SealButton() {
        const [preview, setPreview] = React.useState('')
        const [busy, setBusy] = React.useState(false)
        const [presets, setPresets] = React.useState([])
        const [presetId, setPresetId] = React.useState('')

        React.useEffect(() => {
          let alive = true
          loadPresets().then((list) => { if (alive) setPresets(list) })
          return () => { alive = false }
        }, [])

        const refreshPreview = () => {
          const draft = readDraft()
          setPreview(draft)
        }

        const onSeal = () => {
          if (busy) return
          setBusy(true)
          const result = sealDraft()
          setBusy(false)
          // 封板成功 = 这段草稿已经变成工单，输入框里不该还留着同一段话（留着会被再封一遍，
          // 而人以为它已经交出去了）。预览和输入框一起清空；clearDraft 返回 false 不算失败。
          if (result.ok) {
            setPreview('')
            clearDraft()
          }
        }

        // 三行草稿预览：派给谁 / 工单落哪 / 谁接手。拿不到的一律写「不可得」。
        const lines = []
        const head = preview.trim().split('\n')[0]
        lines.push('派给谁：' + (presetId ? presetId : '继承当前会话预设（未选）'))
        lines.push('怎么派：封板后把草稿粘到 /butler 后面（桥目前只读，写入口在宿主侧）')
        lines.push('派的是什么：' + (head ? head.slice(0, 40) + (head.length > 40 ? '…' : '') : '（输入框还是空的）'))

        return h('div', { className: 'dbw-seal' }, [
          presets.length > 0
            ? h('select', {
              key: 'preset',
              className: 'dbw-seal-select',
              value: presetId,
              title: '派单用哪个预设',
              onChange: (event) => setPresetId(event.target.value),
            }, [h('option', { key: '', value: '' }, '预设：跟随会话')].concat(
              presets.map((item) => h('option', { key: item.id, value: item.id }, textOf(item.name) || item.id)),
            ))
            : null,
          h('button', {
            key: 'seal',
            type: 'button',
            className: 'dbw-seal-btn',
            title: '把输入框里的草稿封成工单派出去',
            disabled: busy,
            onMouseEnter: refreshPreview,
            onFocus: refreshPreview,
            onClick: onSeal,
          }, [
            h('svg', {
              key: 'icon',
              className: 'dbw-icon',
              viewBox: '0 0 24 24',
              width: 14,
              height: 14,
              fill: 'none',
              stroke: 'currentColor',
              strokeWidth: 1.6,
              strokeLinecap: 'round',
              strokeLinejoin: 'round',
              'aria-hidden': 'true',
            }, h('path', { d: 'M4 4h16v12H4zM8 20h8M12 16v4' })),
            h('span', { key: 'label' }, busy ? '封板中' : '封板'),
          ]),
          h('div', { key: 'preview', className: 'dbw-seal-preview' },
            lines.map((line, index) => h('div', { key: index, className: 'dbw-seal-line' }, line))),
        ])
      }

      SettingsPage = function SettingsPage() {
        const [, force] = React.useState(0)
        // 破坏性动作的行内二次确认：'' = 没武装，'factory' / 'reflow' = 已经问过一次。
        // 不用原生弹窗（打断键盘流、也跟不了宿主主题），就在原地把按钮字改成「确定？」，
        // 再点一次才动手；点另一个按钮会把它换掉，不需要额外清态。
        const [armed, setArmed] = React.useState('')
        // 语音那两行要打字：风格提示与密钥。都是本地草稿，写盘是离开输入框 / 点存下时的事。
        const [styleDraft, setStyleDraft] = React.useState(speechSettings.instruction)
        const [speechKey, setSpeechKey] = React.useState('')
        // 工作区健康：一行小字「正在跑 N 个会话 · 卡住 N 张单」。
        // 端点缺哪项就少写哪段；两项都缺（T7 的 health 段整段没给）就返回空串、整行不画 ——
        // 拿不到的时候写 0 是最容易骗人的一种错，这里宁可不写。
        const healthTextOf = (data) => (isPlainObject(data) ? healthLine(data.health) : '')
        const [health, setHealth] = React.useState(() => healthTextOf(dashboardState.data))
        React.useEffect(() => {
          settingsBump = () => force((value) => value + 1)
          return () => { settingsBump = null }
        }, [])
        React.useEffect(() => {
          // 能力快照到货时把风格输入框对齐一次：挂载那一刻语音设置往往还没读回来。
          // 只在阶段变化时同步，用户正在打字不会被覆盖。
          setStyleDraft(speechSettings.instruction)
          // eslint-disable-next-line react-hooks/exhaustive-deps
        }, [speechState.phase])
        React.useEffect(() => {
          // 已存的默认模型只读一次（失败留在 settingsState.error 里，由「读取设置」那行如实画，
          // 不假装成「跟随宿主」）；渠道清单本来由 apply() 里那次 refreshPolicy 拉，
          // 万一还没发出（比如设置页比封面层先挂）这里补一次。
          if (settingsState.phase === 'idle') refreshSettings()
          if (policyState.phase === 'idle') refreshPolicy()
          // IM 一栏没有「订阅」这一说：channels.json 是别人家的文件，没有事件可听，
          // 所以只在设置页第一次挂上来时读一次，之后靠行内那颗「重新读取」。
          if (imState.phase === 'idle') refreshIm()
          // 只在挂载时判一次：之后由 settingsBump / 点击各自动作驱动重画。
          // eslint-disable-next-line react-hooks/exhaustive-deps
        }, [])
        React.useEffect(() => {
          // 仪表盘卡已经拉过一次就直接用那份快照，不为一行字再打一次桥；
          // 已经拉到 ready 但 health 段整段没有的，也不再重试（T7 没给就是没有）。
          if (dashboardState.phase === 'ready' || healthTextOf(dashboardState.data) !== '') return undefined
          let alive = true
          callBridge('dashboard', {}).then((data) => {
            if (alive) setHealth(healthTextOf(data))
          }).catch(() => {
            // 拉不到就不显示这行：这里不写「0 个会话」，也不弹错。
          })
          return () => { alive = false }
        }, [])

        // 行内二次确认按钮：第一次点只把文案换成「确定？」，第二次才执行 run()。
        const confirmButton = (id, label, run) => {
          const ready = armed === id
          return h('button', {
            key: id,
            type: 'button',
            className: 'dbw-btn',
            'data-armed': ready ? 'true' : 'false',
            'aria-label': ready ? label + '：再点一次确定' : label,
            title: ready ? '再点一次就真的执行' : label,
            onClick: () => {
              if (!ready) {
                setArmed(id)
                return
              }
              setArmed('')
              run()
              force((value) => value + 1)
            },
          }, ready ? '确定？' : label)
        }

        const row = (label, hint, control, key) => h('div', { key, className: 'dbw-set-row' }, [
          h('div', { key: 'k', className: 'dbw-set-k' }, [
            h('div', { key: 'l', className: 'dbw-set-label' }, label),
            hint ? h('div', { key: 'h', className: 'dbw-set-hint' }, hint) : null,
          ]),
          h('div', { key: 'c', className: 'dbw-set-c' }, control),
        ])

        const toggle = (on, onChange, key) => h('button', {
          key,
          type: 'button',
          className: 'dbw-switch',
          'data-on': on ? 'true' : 'false',
          'aria-pressed': on ? 'true' : 'false',
          onClick: () => onChange(!on),
        }, h('span', { className: 'dbw-switch-knob' }))

        const opened = new Set(visibleSpecs().map((spec) => typeOfSpec(spec)))
        // 仪表盘卡先拉到就直接用它那份；没有再用自己这一次的结果。都空 → 整行不画。
        const healthText = healthTextOf(dashboardState.data) || health

        // ── 派活默认：渠道 / 模型 / 思考档位 ──────────────────────────────
        // 真源是 /policy 里的 available.providers（渠道与模型的唯一来源，不另发请求）；
        // 选中值存宿主 settings.json，点「存下这份默认」才写盘。
        const available = policyState.phase === 'ready' && isPlainObject(policyState.data) &&
          isPlainObject(policyState.data.available) ? policyState.data.available : null
        const providers = availableProviders()
        const channelDown = available && isPlainObject(available.unavailable) ? available.unavailable : null
        const chosenProvider = providers.find((provider) => provider.id === settingsPick.provider) || null
        const models = chosenProvider && Array.isArray(chosenProvider.models) ? chosenProvider.models : []
        const chosenModel = models.find((model) => model.id === settingsPick.model) || null
        const efforts = chosenModel && Array.isArray(chosenModel.efforts) ? chosenModel.efforts : []
        // 渠道选出来了但一个模型都没有：存下去只会在派活时炸，所以直接禁掉保存。
        const blocked = settingsPick.provider !== '' && models.length === 0
        const dirty = !picksEqual(settingsPick, savedPick)
        const reading = settingsState.phase === 'loading' || policyState.phase === 'loading'
        const saveTone = blocked || saveNotice && saveNotice.ok === false
          ? 'warn'
          : saveNotice ? 'ok' : ''
        const statusText = blocked
          ? '渠道选出来了但零模型，存下去只会在派活时炸。换一家渠道，或者先给它补上模型映射。'
          : saveNotice ? saveNotice.text : (dirty ? '未保存：' : '当前：') + pickSummary(settingsPick)

        const selectBox = (key, value, options, onChange, disabled) => h('select', {
          key,
          className: 'dbw-set-select',
          value,
          disabled: disabled === true,
          onChange: (event) => onChange(event.target.value),
        }, options.map((option) => h('option', { key: option.value, value: option.value }, option.text)))

        const reloadChannels = (key) => h('button', {
          key,
          type: 'button',
          className: 'dbw-btn',
          onClick: () => {
            refreshPolicy()
            force((value) => value + 1)
          },
        }, '重新加载')

        // 这一行说明按优先级如实说话：读设置失败 > 读渠道清单失败 > 正在读 > 一个都没有 > 正常。
        let channelHint = '「继承宿主」= 不改它，派活时按宿主当前的默认渠道走'
        if (settingsState.phase === 'error') {
          channelHint = '读不到已存的默认模型：' + settingsState.error
        } else if (policyState.phase === 'error') {
          channelHint = '读不到渠道清单：' + policyState.error
        } else if (providers.length === 0 && reading) {
          channelHint = '正在读渠道清单…'
        } else if (channelDown) {
          // 端明确回了 unavailable：把它的 code / message 原样摆出来，别概括成一句「出错了」。
          channelHint = '读不到渠道清单：' + (textOf(channelDown.code) || '没给原因') +
            (textOf(channelDown.message) ? ' · ' + textOf(channelDown.message) : '')
        } else if (providers.length === 0) {
          channelHint = '没有可用的渠道。宿主那边一个渠道都没配上，或者全都没连上。'
        }

        const channelRow = providers.length === 0
          ? row('渠道', channelHint, reloadChannels('reload-channels'), 'dispatch-provider')
          : row('渠道', channelHint, selectBox('provider', settingsPick.provider,
            [{ value: '', text: '继承宿主（不改）' }].concat(providers.map((provider) => ({
              value: provider.id,
              text: textOf(provider.name) || provider.id,
            }))),
            (value) => {
              // 换渠道就把模型与档位一起清空：旧渠道的模型 id 在新渠道里没有意义。
              settingsPick = { provider: value, model: '', reasoningEffort: '' }
              saveNotice = null
              force((next) => next + 1)
            }), 'dispatch-provider')

        const modelsMissing = settingsPick.provider === '' || models.length === 0
        const modelHint = settingsPick.provider === ''
          ? '先选一家渠道，或者就用「继承宿主」'
          : models.length === 0
            ? '这家渠道没有返回任何模型。换一家渠道，或者为它补上模型映射。'
            : chosenProvider && chosenProvider.truncated === true
              ? '「不指定」= 用这家渠道自己的默认模型；这家渠道模型太多，只列了前 12 个'
              : '「不指定」= 用这家渠道自己的默认模型'
        const modelRow = row('模型', modelHint, selectBox('model', settingsPick.model,
          modelsMissing
            ? [{ value: '', text: settingsPick.provider === '' ? '先选渠道' : '这家渠道没有模型' }]
            : [{ value: '', text: '不指定' }].concat(models.map((model) => ({
                value: model.id,
                text: textOf(model.name) || model.id,
              }))),
          (value) => {
            // 换模型同理：档位表是模型自己的，留着上一家的值只会被静默忽略。
            settingsPick = { provider: settingsPick.provider, model: value, reasoningEffort: '' }
            saveNotice = null
            force((next) => next + 1)
          }, modelsMissing), 'dispatch-model')

        const effortsMissing = modelsMissing || !chosenModel || efforts.length === 0
        const effortHint = !chosenModel
          ? '先选一个模型，才有它的思考档位可选'
          : efforts.length === 0
            ? '这个模型没有可选的思考档位，保存后按它的默认档跑'
            : '档位越高想得越久；拿不准就留默认档'
        const effortRow = row('思考档位', effortHint, selectBox('effort', settingsPick.reasoningEffort,
          effortsMissing
            ? [{
                value: '',
                text: chosenModel && efforts.length === 0 ? '没有可选档位' : '先选模型',
              }]
            : [{ value: '', text: '用这个模型的默认档' }].concat(efforts.map((effort) => ({
                value: effort.id,
                text: textOf(effort.name) || effort.id,
              }))),
          (value) => {
            settingsPick = {
              provider: settingsPick.provider,
              model: settingsPick.model,
              reasoningEffort: value,
            }
            saveNotice = null
            force((next) => next + 1)
          }, effortsMissing), 'dispatch-effort')

        const dispatchSaveRow = row('存下这份默认',
          '写进宿主设置：之后新建的子会话按这份渠道 / 模型 / 档位派活',
          [
            h('button', {
              key: 'save-defaults',
              type: 'button',
              className: 'dbw-btn',
              disabled: !dirty || blocked || reading,
              onClick: () => {
                saveSettingsPick()
                force((value) => value + 1)
              },
            }, '保存'),
            h('button', {
              key: 'reread-defaults',
              type: 'button',
              className: 'dbw-btn',
              onClick: () => {
                refreshSettings()
                force((value) => value + 1)
              },
            }, '重新读设置'),
          ], 'dispatch-save')

        // ── 语音朗读 ──────────────────────────────────────────────────────
        // 合成在宿主进程里做（小米 MiMo），浏览器这侧只收一段 MP3 —— 密钥同样是
        // 宿主的事，这里永远不回显。没配密钥的机器上不装作能念，直接走系统语音，
        // 行里也如实写清楚，省得用户对着一个没声的开关猜。
        const voices = speechVoices()
        const voiceValue = speechSettings.voice || (voices.length > 0 ? voices[0].value : '')
        let speechHint = '关着：不念。打开后云端合成不成时自动退回系统语音'
        if (speechSettings.enabled) {
          speechHint = speechConfigured()
            ? '云端合成已就绪' + (voiceValue ? '：' + voiceValue : '')
            : '还没配小米密钥，念的时候走系统语音（下面这一节可以配）'
        }
        if (speechState.phase === 'loading') speechHint = '正在读语音能力…'
        else if (speechState.phase === 'error') speechHint = '读不到语音能力：' + speechState.error
        const speechTone = speechNotice && speechNotice.ok === false ? 'warn' : (speechNotice ? 'ok' : '')
        const speechLine = speechNotice
          ? speechNotice.text
          : (speechSettings.enabled === true ? '开着的' : '关着的')

        const speechEnabledRow = row('语音朗读', speechHint,
          toggle(speechSettings.enabled === true, (next) => {
            speechNotice = null
            saveSpeech({ enabled: next })
            force((value) => value + 1)
          }, 'speech-enabled'), 'speech-enabled')

        // 自动朗读的判据是宿主那句 [data-chat-running] 消失，不是「界面上有新文字」——
        // 后者在流式输出时每帧都成立，会把一段话念成几十段。
        const autoReadRow = row('自动朗读', '每轮助手说完自动念一遍；判据是宿主的「正在跑」标记消失',
          toggle(speechSettings.autoPlay === true, (next) => {
            speechNotice = null
            saveSpeech({ autoPlay: next })
            force((value) => value + 1)
          }, 'speech-autoplay'), 'speech-autoplay')

        const voiceRow = row('音色', '云端合成用哪个嗓子；换一款立刻生效',
          selectBox('speech-voice', voiceValue,
            voices.map((item) => ({
              value: item.value,
              text: item.summary ? item.label + '（' + item.summary + '）' : item.label,
            })),
            (value) => {
              speechNotice = null
              saveSpeech({ voice: value })
              force((next) => next + 1)
            }), 'speech-voice')

        const rateRow = row('语速', '快一点能听完更长的内容，慢一点更好跟',
          selectBox('speech-rate', String(speechSettings.rate),
            SPEECH_RATES.map((rate) => ({ value: String(rate), text: rate + '×' })),
            (value) => {
              speechNotice = null
              saveSpeech({ rate: Number(value) })
              force((next) => next + 1)
            }), 'speech-rate')

        const volumeRow = row('音量', '只影响管家念出来的声音，不动宿主的提示音',
          selectBox('speech-volume', String(speechSettings.volume),
            SPEECH_VOLUMES.map((volume) => ({ value: String(volume), text: Math.round(volume * 100) + '%' })),
            (value) => {
              speechNotice = null
              saveSpeech({ volume: Number(value) })
              force((next) => next + 1)
            }), 'speech-volume')

        // 风格是自由文字（「温柔一点」「语速慢一些」），只在离开输入框时写盘 ——
        // 每敲一个字存一次会在宿主那边写成几十个请求。
        const commitStyle = () => {
          const next = styleDraft.trim()
          if (next === speechSettings.instruction) return
          speechNotice = null
          saveSpeech({ instruction: next })
        }
        const commitKey = () => {
          const key = speechKey.trim()
          if (!key) return
          speechNotice = null
          saveSpeech({ apiKey: key }).then(() => {
            // 存下就从界面上抹掉：留在输入框里，下次截图或投屏就把它带出去了。
            setSpeechKey('')
            force((value) => value + 1)
          })
        }
        const styleRow = row('朗读风格', '一句语气提示，例如「温柔一点、语速慢一些」；留空就按默认语气',
          h('input', {
            key: 'speech-style',
            className: 'dbw-set-input',
            type: 'text',
            value: styleDraft,
            placeholder: '例如：温柔一点',
            maxLength: SPEECH_INSTRUCTION_MAX,
            onChange: (event) => setStyleDraft(event.target.value),
            onBlur: commitStyle,
            onKeyDown: (event) => {
              if (event.key !== 'Enter') return
              event.preventDefault()
              commitStyle()
            },
          }), 'speech-style')

        // 密钥框的 value 永远是本地那串临时输入，绝不从端上取回来 —— 端上根本没有明文。
        const keyRow = row('小米密钥', speechHasKey() ? '已保存；重新输入可以替换' : '还没配，云端合成用不了',
          [
            h('input', {
              key: 'speech-key',
              className: 'dbw-set-input',
              type: 'password',
              value: speechKey,
              placeholder: speechHasKey() ? '已保存（重新输入可替换）' : '未配置',
              autoComplete: 'off',
              onChange: (event) => setSpeechKey(event.target.value),
              onKeyDown: (event) => {
                if (event.key !== 'Enter') return
                event.preventDefault()
                commitKey()
              },
            }),
            h('button', {
              key: 'speech-key-save',
              type: 'button',
              className: 'dbw-btn',
              disabled: speechKey.trim() === '',
              onClick: commitKey,
            }, '存下'),
            h('button', {
              key: 'speech-key-clear',
              type: 'button',
              className: 'dbw-btn',
              onClick: () => {
                speechNotice = null
                saveSpeech({ clearApiKey: true }).then(() => {
                  setSpeechKey('')
                  force((value) => value + 1)
                })
              },
            }, '清除'),
          ], 'speech-key')

        const tryRow = row('试听', '念一句固定的开场白，确认音量与音色',
          [
            h('button', {
              key: 'speech-try',
              type: 'button',
              className: 'dbw-btn',
              onClick: () => {
                if (speechSettings.enabled !== true) {
                  announce('先把「语音朗读」打开')
                  return
                }
                sayText('你好，我是管家。')
              },
            }, '试听'),
            h('button', {
              key: 'speech-stop',
              type: 'button',
              className: 'dbw-btn',
              onClick: () => {
                stopSpeech()
                announce('已停下')
              },
            }, '停一下'),
          ], 'speech-try')

        // ── IM 一栏要用到的六个值，放在 return 之前一次算清 ──────────────────
        //
        // imState 是整个客户端共享的一份（不是本组件的 useState）：设置页可能被反复挂载，
        // 把回包存在组件里等于每次挂上来都重打一次桥。这里只读它、不写它。
        //
        // 失败与「还没读到」必须分开：imError 非空 = 桥或端点出了事，照实说；
        // 空 channels 但没 error = 文件不存在或里面本来就空，那是正常状态，不是故障。
        const imData = imState.phase === 'ready' && isPlainObject(imState.data) ? imState.data : null
        const imLoaded = imState.phase === 'ready'
        const imError = imState.phase === 'error' ? (imState.error || '没能读到 channels.json') : ''
        const imPathText = imData ? textOf(imData.path) : ''
        const imList = imData && Array.isArray(imData.channels) ? imData.channels : []
        const imRows = imList.map((item) => {
          const rowId = textOf(item && item.id)
          const platform = textOf(item && item.platform) || rowId
          return h('div', { key: 'im-' + rowId, className: 'dbw-im-row' }, [
            h('div', { key: 'k', className: 'dbw-im-k' }, [
              h('div', { key: 'n', className: 'dbw-set-label' }, textOf(item && item.name) || rowId),
              h('div', { key: 'p', className: 'dbw-set-hint' }, platform),
            ]),
            h('div', { key: 'c', className: 'dbw-set-c' }, [
              h('span', {
                key: 'send',
                className: 'dbw-chip',
                'data-on': item && item.enabled === true ? 'true' : 'false',
              }, '发信'),
              h('span', {
                key: 'recv',
                className: 'dbw-chip',
                'data-on': item && item.receiveEnabled === true ? 'true' : 'false',
              }, '收信'),
            ]),
          ])
        })
        // 兜底表要写明：这份 meta 不是 im-connect 自己发的，是端上塞的最小表。
        // 装好 im-connect 之后端会改读它那一份，这里就自动不写了。
        const imMetaNote = imData && imData.metaSource === 'fallback'
          ? '渠道元数据是内置兜底表，装好 im-connect 后会自动换成它那份。'
          : ''
        // GitHub 行只按端点给的原话显示，不做 OAuth、不放 Token 输入框 ——
        // GitHub 走宿主自己的 github_* 工具，跟 im-connect 不是同一条通道。
        const imGithubNote = imData && isPlainObject(imData.github) ? textOf(imData.github.note) : ''

        return h('div', { className: 'dbw-set' }, [
          h('div', { key: 'title', className: 'dbw-set-title' }, '管家界面'),
          h('div', { key: 'lead', className: 'dbw-set-lead' },
            '主页会话只做 Butler：派单、建团队、分任务。数据卡与小组件都在这里管。'),
          // 工作区健康一行：只在端点真给了数字时出现（见 healthLine）。
          healthText ? h('div', { key: 'health', className: 'dbw-set-health' }, healthText) : null,

          // 「静默模式」只关后台动作，不关自己：入口、设置页、卡片刷新一律照旧。
          // 值从端上读（settingsState 就是 /settings 的整份回包），写走去 saveSilent。
          // hint 里那句「重开桌面端」不是客套 —— silent 在装配期读一次，热改不会生效，
          // 藏掉这句，用户点完开关发现它还在动，只会判这个开关坏了。
          // 权限档位：这一行以前不存在 —— describeMode 写了没人调、settings.json 里也没有
          // 这个字段。后果是"用户改了档位不知道它是什么意思"，而且改了也不生效
          //（真正判定的 gateFor 认的是装配期那份 config.butler.permission.mode）。
          //
          // 现在这一行做三件事：显示当前档位、旁边写清那句人话、可改并落 settings.json。
          // 改完如果端回 appliesAfterRestart，提示原话显示（不自己改写）。
          row('权限档位', modeLabelOf(modeNow()) || '读不到这一档的说明：先重开桌面端，或看 /whoami 的回包',
            selectBox('permission-mode', modeNow(),
              modeOptions().map((mode) => ({
                value: mode,
                // 选项文字只有档位 id：三档的说明都很长（一行二十几个字），
                // 塞进下拉会把宽度撑开、还会被截断成半句 —— 半句话比没有话更误导。
                // 完整那句放在这一行的 hint 里（见 row 的第二个参数），永远完整可见。
                text: mode,
              })),
              (value) => {
                modeNotice = null
                savePermissionMode(value).then(() => force((value) => value + 1))
              }), 'permission-mode'),
          modeNotice
            ? h('div', {
              key: 'permission-mode-status',
              className: 'dbw-set-status',
              'data-tone': modeNotice.ok ? 'ok' : 'warn',
            }, modeNotice.text)
            : null,
          row('静默模式', '不再主动巡台、不订阅终态事件、不在后台替你投递；入口、设置页与卡片刷新照旧。改完要重开桌面端才生效',
            toggle(silentNow(), (next) => {
              silentNotice = null
              saveSilent(next).then(() => force((value) => value + 1))
            }, 'silent'), 'silent'),
          silentNotice
            ? h('div', {
              key: 'silent-status',
              className: 'dbw-set-status',
              'data-tone': silentNotice.ok ? 'ok' : 'warn',
            }, silentNotice.text)
            : null,

          // 「打开管家界面」这一行删了。那个开关长在界面里 —— 一旦关掉，设置面板本身也跟着
          // 消失，用户再也点不回来（实测存档里留着 enabled:false，重启后整层界面全无）。
          // 用户要的是「侧边栏直接消失」，不是「可以开关」，所以界面常驻，不留总闸。
          row('灯柱', '贴在底部的一条细条：开麦克风时是拾音灯，有任务在跑时是 token 速率',
            toggle(state.lampbar === true, (next) => {
              state.lampbar = next
              persist()
              render()
              if (next) refreshRate()
              force((value) => value + 1)
            }), 'lampbar'),

          // 侧栏收起是「一次性的默认动作」，不是常驻状态：宿主自己就是侧栏的主人，
          // 我们只在第一次挂载时帮着收一次，之后用户怎么用都随他（⌘B 照常）。
          row('启动时收起侧栏', '只收一次：第一次挂载时如果侧栏还开着就收起来，之后按 ⌘B 开就是开着',
            toggle(state.autoCollapseSidebar !== false, (next) => {
              state.autoCollapseSidebar = next
              // 重新打开开关就清掉一次性标记：否则用户关掉再打开，要等到清缓存才生效。
              if (next) {
                const store = sidebarOnceStore()
                try { if (store) store.removeItem(SIDEBAR_ONCE_KEY) } catch (error) { /* 清不掉就等下次 */ }
              }
              persist()
              force((value) => value + 1)
            }), 'sidebar'),

          // 布局这一行给两个动作，都带行内二次确认（点一次变「确定？」，再点才执行）：
          //   「恢复出厂三卡」= 卡片集合回到默认那三张，关掉的打开、自己加的移除、几何全回出厂；
          //   「只排当前这些卡」= 一张都不增不减，只把位置尺寸排回出厂值。
          // 早先只有前者的一半语义（清了 extra 却叫「重置布局」），现在两颗按钮各说各做的。
          row('布局', '「恢复出厂三卡」把组件集合与位置一起还原；「只排当前这些卡」不动集合，只重排位置',
            [
              confirmButton('factory', '恢复出厂三卡', () => {
                restoreFactoryLayout()
              }),
              confirmButton('reflow', '只排当前这些卡', () => {
                resetLayout()
              }),
            ], 'layout'),

          row('便签', '清掉本机存的那段文字，不动任何工单',
            h('button', {
              type: 'button',
              className: 'dbw-btn',
              onClick: () => {
                saveNotes('')
                renderAllOfType('notes')
                announce('便签已清空')
                force((value) => value + 1)
              },
            }, '清空便签'), 'notes'),

          row('麦克风', '灯柱跟随官方语音输入：在输入框旁按下麦克风键开始说话，灯柱就跟着电平走',
            h('button', {
              type: 'button',
              className: 'dbw-btn',
              onClick: () => {
                startVoice()
                force((value) => value + 1)
              },
            }, voice.observer && voice.active ? '停止跟随' : '麦克风跟随'), 'voice'),

          h('div', { key: 'speech-title', className: 'dbw-set-section' }, '语音朗读'),
          h('div', { key: 'speech-lead', className: 'dbw-set-lead' },
            '管家把话说出来。云端合成（小米 MiMo）与系统语音二选一，云端不通就自动退回系统语音。'),
          speechEnabledRow,
          autoReadRow,
          voiceRow,
          rateRow,
          volumeRow,
          styleRow,
          keyRow,
          tryRow,
          h('div', { key: 'speech-status', className: 'dbw-set-status', 'data-tone': speechTone }, speechLine),

          // ── IM 渠道（只读）──────────────────────────────────────────────
          //
          // 这一栏是「邻居的镜子」：真正的渠道配置、开关、密钥都在 im-connect 自己的
          // 设置页里。这里只把那份 channels.json 的现状摆出来，一格写入按钮都不放 ——
          // 两套写入口意味着两套真源，用户按这边配完发现那头没生效只会有一次投诉。
          //
          // 徽章分「发信 / 收信」两枚，不合成一个「开」：im-connect 里这两件事本来是
          // 两个字段（enabled / receiveEnabled），只开收不开发的形态是常态，混成一个词
          // 就等于替它撒谎。
          h('div', { key: 'im-title', className: 'dbw-set-section' }, 'IM 渠道'),
          h('div', { key: 'im-lead', className: 'dbw-set-lead' },
            '只读：渠道在 im-connect 自己的设置页里配，这里把已配的摆出来。'),
          row('渠道清单', imPathText ? imPathText : '还没读到 channels.json', [
            h('button', {
              key: 'im-refresh',
              type: 'button',
              className: 'dbw-btn',
              'aria-label': '重新读取 IM 渠道',
              onClick: () => {
                refreshIm(true).then(() => force((value) => value + 1))
              },
            }, '重新读取'),
          ], 'im-refresh'),
          imError
            ? h('div', { key: 'im-status', className: 'dbw-set-status', 'data-tone': 'warn' }, imError)
            : null,
          imRows.length > 0
            ? h('div', { key: 'im-rows' }, imRows)
            : h('div', { key: 'im-empty', className: 'dbw-set-note' },
              imLoaded ? '还没配过任何 IM 渠道。' : '正在读取 channels.json…'),
          imMetaNote
            ? h('div', { key: 'im-meta-note', className: 'dbw-set-note' }, imMetaNote)
            : null,
          imGithubNote
            ? h('div', { key: 'im-github', className: 'dbw-set-note' }, imGithubNote)
            : null,

          row('Butler 工作区', '单独一个工作区，里面只有 Butler 主会话；点按钮或按 ⌘/Ctrl+Shift+B 进去',
            h('button', {
              type: 'button',
              className: 'dbw-btn',
              onClick: () => {
                enterButler().then(() => {
                  announce('已进入 Butler 工作区')
                }).catch((error) => {
                  announce('进不去 Butler 工作区：' + messageOf(error))
                })
              },
            }, '进入 Butler 工作区'), 'workspace'),

          // 派活默认：这三行是为「新建子会话那一刻」准备的 —— 那时没人能点下拉，
          // 所以选择必须在派活之前就写进宿主设置里。
          h('div', { key: 'dispatch-title', className: 'dbw-set-section' }, '派活默认'),
          h('div', { key: 'dispatch-lead', className: 'dbw-set-lead' },
            'Butler 建子会话时用这份渠道 / 模型 / 思考档位。不选就是跟随宿主。'),
          channelRow,
          modelRow,
          effortRow,
          dispatchSaveRow,
          // 这份默认存下去之后总得有个地方真的用一次，否则它只是三条下拉。
          // 结果仍落下面那行状态行，不另起一套提示。
          row('开一个会话', '按上面这份渠道 / 模型 / 档位建一个会话；没存下来的话用宿主当前的默认',
            h('button', {
              type: 'button',
              className: 'dbw-btn',
              onClick: () => {
                openButlerSession()
              },
            }, '按这份默认开一个会话'), 'dispatch-session'),
          // 状态行单独一条：保存结果（成功与失败）都落在这里，也念给读屏。
          h('div', { key: 'dispatch-status', className: 'dbw-set-status', 'data-tone': saveTone },
            statusText),

          h('div', { key: 'widgets-title', className: 'dbw-set-section' }, '小组件'),
          ...Object.keys(WIDGET_TYPES).map((type) => {
            const entry = WIDGET_TYPES[type]
            const specs = visibleSpecs().filter((spec) => typeOfSpec(spec) === type)
            const on = opened.has(type)
            // 同一个类型可以开多张：开关只管「有没有开着」，右边这颗＋再要一张。
            // 早先只能在自造浮层的画廊里加第二张，那个浮层已经拆了，能力搬到这里。
            return row(entry.title, specs.length > 1 ? '开了 ' + specs.length + ' 个' : '', [
              toggle(on, (next) => {
                if (next) {
                  addBuiltin(type)
                } else {
                  const spec = specs[0]
                  if (spec) removeWidget(spec.key)
                }
                force((value) => value + 1)
              }, 'widget-' + type),
              h('button', {
                key: 'add',
                type: 'button',
                className: 'dbw-btn',
                'aria-label': '再加一个' + entry.title,
                title: '再加一个' + entry.title,
                onClick: () => {
                  addBuiltin(type)
                  force((value) => value + 1)
                },
              }, '＋'),
            ], 'widget-' + type)
          }),
        ])
      }

      // 侧栏底部入口：一个「Butler」按钮。wide=false（侧栏收起）时只留图标。
      // 拿不到宿主服务时按钮照样在，但按不动、title 说明原因 —— 不假装成功。
      ButlerEntry = function ButlerEntry(props) {
        const wide = !props || props.wide !== false
        const blocked = missingServicesText(serviceOf('uiWorkspace'), serviceOf('workspaces'))
        // 点这颗入口 = 开合主界面面板，不是直接跳会话。
        // 跳会话是面板里「进入」那颗键的事：入口要是自己就切了会话，
        // 用户想「先看看有什么要我做」的那一步就永远没有。
        const go = () => {
          state.butlerHome = state.butlerHome !== true
          if (typeof homeBump === 'function') homeBump()
          if (state.butlerHome === true && blocked) announce(blocked)
        }
        return h('button', {
          type: 'button',
          className: 'dbw-entry',
          'data-wide': wide ? 'true' : 'false',
          'data-blocked': blocked ? 'true' : 'false',
          'aria-label': 'Butler 主界面',
          'aria-expanded': state.butlerHome === true ? 'true' : 'false',
          title: blocked || '开合 Butler 主界面（直接进入工作区用 ⌘/Ctrl+Shift+B）',
          onClick: go,
        }, [
          h('span', { key: 'icon' }, icon('board', wide ? 16 : 18)),
          wide ? h('span', { key: 'label', className: 'dbw-entry-label' }, 'Butler') : null,
        ])
      }
    }

    // 面板上的动作改完 state 后要重画一次：它挂在 shell.overlay 槽里，
    // 与设置页一样没有订阅。render() 重建的是小组件卡片，管不到 React 树，
    // 所以这里另留一个 bump（与 settingsBump 同一套写法，靠 useState 逼一次重画）。
    let homeBump = null

    // 「打开设置」：宿主没有把「打开设置面板」暴露成服务（inject 里只有 slots，
    // 设置页本身挂在 settings.section 槽上由宿主自己的按钮打开），所以这里只能
    // 找到宿主那颗入口按钮并点它。找不到就说一句实话，不自己再造一页设置：
    // 造了就是第二套界面，两边的值迟早不一致。
    function openHostSettings() {
      try {
        const buttons = document.querySelectorAll('button,[role="button"]')
        for (const button of buttons) {
          const label = [button.getAttribute('aria-label'), button.getAttribute('title'),
            button.textContent].filter(Boolean).join(' ')
          if (!label) continue
          if (!/设置|settings/i.test(label)) continue
          // 输入区里那些带弹层的小按钮（模型选择之类）可能也带「设置」字眼；
          // 只要它还落在编辑区里就跳过，别去点它。
          if (button.closest && button.closest('[contenteditable="true"]')) continue
          button.click()
          return true
        }
      } catch (error) {
        // 点不到就往下走，下面统一说一句。
      }
      announce('没找到宿主的设置入口；宿主版本可能换了位置')
      return false
    }

    // ── 主界面面板（ButlerHome）───────────────────────────────────────────
    //
    // 主界面是「四栏一屏看全」：主会话是谁、要你动手的单有多少、
    // 今天发生了什么、常用开关在哪。数据一律来自已经拉过的 state ——
    // 面板是同一批数据的另一种摆法，不是第二套数据源，所以不新开端点。
    //
    // 几何单独拆成 homeGeometry()：它要读真实 DOM（侧栏宽、输入区高），拆出来
    // 才能喂假 document 直接断言数值，不必把整棵树渲染出来。
    const HOME_INSET = 12
    const HOME_FALLBACK_LEFT = 260
    const HOME_FALLBACK_BOTTOM = 96

    function homeGeometry() {
      let left = HOME_FALLBACK_LEFT
      try {
        const sidebar = document.querySelector('[class*="_sidebarCol"]')
        const width = sidebar && typeof sidebar.getBoundingClientRect === 'function'
          ? sidebar.getBoundingClientRect().width
          : NaN
        // 侧栏收起时宿主那一列的宽度会塌到 0（或者整列干脆不渲染）：拿这种宽度当
        // 左边距，面板会压住宿主导航。低于 120 一律按回落值算。
        if (Number.isFinite(width) && width >= 120) left = Math.round(width)
      } catch (error) {
        // 量不到就用回落值：位置差一点，比整块不画好。
      }
      // 输入区可能同时命中两个选择器（_inputRow 常嵌在 _composer 里）。累加是要求，
      // 但同一个元素只算一次 —— 把同一个高度加两遍只会把面板顶到屏幕中间去。
      const seen = []
      let bottom = 0
      for (const selector of ['[class*="_composer"]', '[class*="_inputRow"]']) {
        try {
          const el = document.querySelector(selector)
          if (!el || seen.includes(el)) continue
          seen.push(el)
          const height = typeof el.getBoundingClientRect === 'function'
            ? el.getBoundingClientRect().height
            : NaN
          if (Number.isFinite(height) && height > 0) bottom += height
        } catch (error) {
          // 一条量不到不算错：另一条量到就够。
        }
      }
      if (bottom <= 0) bottom = HOME_FALLBACK_BOTTOM
      return { left, bottom: Math.round(bottom) }
    }

    // 面板骨架。四栏的标题是纯文本节点：以后断言要比 textContent，
    // 套一层 span / 图标都会让那条断言变成「比 HTML」而不是「比字」。
    // 重画由 OverlayLayer 那一层统一负责（见 OverlayLayer 里的 homeBump）：面板本身不持有
    // hooks —— 侧栏入口与面板分属两个 slot、两棵 React 树，只有它们上头那一层能同时管到。
    function ButlerHome() {
      if (!h) return null
      // 关着就什么都不画：面板盖在会话上方，留着透明的壳会吃掉点击。
      if (state.butlerHome !== true) return null
      const geometry = homeGeometry()

      const settings = settingsState.data && isPlainObject(settingsState.data.settings)
        ? settingsState.data.settings
        : null
      const sessionId = textOf(settings && settings.butlerSessionId)

      const orders = boardState.data && Array.isArray(boardState.data.workOrders)
        ? boardState.data.workOrders
        : []
      // 归档单不进计数：它们是历史，四栏那块地方要留给「现在有几张要你管」。
      const liveOrders = orders.filter((item) => item && item.archived !== true)
      const counts = BOARD_SECTIONS.map(([tone, title]) => ({
        title,
        count: liveOrders.filter((item) => statusTone(textOf(item.status)) === tone).length,
      }))
      const unknownCount = liveOrders.filter((item) => !BOARD_SECTIONS.some(([tone]) => statusTone(textOf(item.status)) === tone)).length
      const briefs = liveOrders.slice(0, 3)

      const entries = auditState.data && Array.isArray(auditState.data.entries) ? auditState.data.entries : []
      const metrics = dashboardState.data && Array.isArray(dashboardState.data.metrics) ? dashboardState.data.metrics : []

      const column = (key, title, children) => h('div', { key, className: 'dbw-home-col' }, [
        h('div', { key: 'h', className: 'dbw-home-h' }, title),
        ...children,
      ])
      const line = (key, text, tone) => h('div', {
        key,
        className: 'dbw-home-line',
        'data-tone': tone || 'plain',
      }, text)
      const btns = (key, items) => h('div', { key, className: 'dbw-home-btns' }, items)

      const mainSession = column('main', '主会话', [
        line('id', sessionId === '' ? '还没建' : sessionId, sessionId === '' ? 'muted' : 'plain'),
        line('hint', '只准备、不跳转：按下「进入」才切会话。', 'muted'),
        btns('acts', [
          h('button', {
            key: 'enter',
            type: 'button',
            className: 'dbw-btn',
            // 裸调用会把 enterButlerOnce 的抛错变成未处理的 Promise rejection，宿主只报一句
            // Uncaught (in promise)，用户看不出是「进工作区失败」。全局唤起键与设置页那两处
            // 都挂了 catch，这里照同一写法与文案，不另造一句话。
            onClick: () => {
              enterButler().catch((error) => {
                announce('进不去 Butler 工作区：' + messageOf(error))
              })
            },
          }, '进入'),
        ]),
      ])

      const queue = column('queue', '工单队列', [
        ...counts.map((row) => line('c-' + row.title, row.title + ' ' + row.count + ' 张', row.count > 0 ? 'plain' : 'muted')),
        unknownCount > 0 ? line('c-unknown', '状态未知 ' + unknownCount + ' 张', 'muted') : null,
        briefs.length === 0
          ? line('empty', '列上没有单', 'muted')
          : h('div', { key: 'briefs', className: 'dbw-home-list' }, briefs.map((item, index) => {
            const id = textOf(item.id)
            const digest = textOf(item.digest) || textOf(item.goal) || textOf(item.humanStatus) || id
            return h('button', {
              key: 'b-' + (id || index),
              type: 'button',
              className: 'dbw-home-item',
              title: '滚到看板卡',
              onClick: () => {
                // 不新开端点、也不新开卡片：看板卡已经画在 DOM 里，把视线挪过去就行。
                const card = cards.get('board')
                if (card && typeof card.scrollIntoView === 'function') card.scrollIntoView({ block: 'nearest' })
              },
            }, digest)
          })),
      ].filter(Boolean))

      const todayRows = entries.length > 0
        ? entries.slice(-3).reverse().map((entry, index) => {
          const action = textOf(entry.action) || '（没有 action）'
          const decision = textOf(entry.decision)
          const actor = textOf(entry.actor)
          return line('a-' + index, action + (decision ? ' · ' + decision : '') + (actor ? ' · ' + actor : ''))
        })
        : (metrics.length > 0
          ? metrics.slice(0, 3).map((metric, index) => line('m-' + index,
            (textOf(metric.label) || textOf(metric.id) || '未命名指标') + '：'
            + (metric.available === true ? (textOf(metric.summary) || textOf(metric.text) || String(metric.value ?? '有数据')) : '不可得')))
          : [line('none', '没有', 'muted')])

      const today = column('today', '今日动态', todayRows)

      const quick = column('quick', '快捷配置', [
        btns('switches', [
          h('button', {
            key: 'silent',
            type: 'button',
            className: 'dbw-btn',
            'data-on': silentNow() ? 'true' : 'false',
            onClick: () => {
              saveSilent(!silentNow()).then(() => {
                if (typeof homeBump === 'function') homeBump()
              })
            },
          }, '静默 ' + (silentNow() ? '开' : '关')),
          h('button', {
            key: 'lampbar',
            type: 'button',
            className: 'dbw-btn',
            'data-on': state.lampbar === true ? 'true' : 'false',
            onClick: () => {
              // 与设置页那一行同一套动作：改 state → 存档 → 重画灯柱。
              state.lampbar = state.lampbar !== true
              persist()
              render()
              if (state.lampbar === true) refreshRate()
              if (typeof homeBump === 'function') homeBump()
            },
          }, '灯柱 ' + (state.lampbar === true ? '开' : '关')),
        ]),
        btns('actions', [
          h('button', {
            key: 'refresh',
            type: 'button',
            className: 'dbw-btn',
            onClick: () => {
              // 复用已有的三个拉取函数，不新开端点：面板与卡片读的是同一批端点。
              refreshBoard(true)
              refreshAudit()
              refreshDashboard()
              refreshSettings()
              if (typeof homeBump === 'function') homeBump()
            },
          }, '刷新全部'),
          h('button', {
            key: 'settings',
            type: 'button',
            className: 'dbw-btn',
            onClick: () => { openHostSettings() },
          }, '打开设置'),
        ]),
        line('notice', '静默只停后台动作，入口与设置页保留。', 'muted'),
      ])

      return h('div', {
        className: 'dbw-home',
        'data-butler-home': '1',
        style: {
          left: geometry.left + 'px',
          right: HOME_INSET + 'px',
          bottom: geometry.bottom + 'px',
          top: HOME_INSET + 'px',
        },
      }, [
        h('div', { key: 'bar', className: 'dbw-home-bar' }, [
          h('span', { key: 'title', className: 'dbw-home-title' }, 'Butler'),
          h('button', {
            key: 'close',
            type: 'button',
            className: 'dbw-home-x',
            'aria-label': '收起主界面面板',
            onClick: () => {
              state.butlerHome = false
              if (typeof homeBump === 'function') homeBump()
            },
          }, '×'),
        ]),
        h('div', { key: 'grid', className: 'dbw-home-grid' }, [mainSession, queue, today, quick]),
      ])
    }

    // 小组件层：只铺一个定位容器（pointer-events 交给宿主 overlay 层与 CSS 处理），
    // 八种小组件本身留给第二阶段往这里填；主界面面板挂在同一个容器里。
    function OverlayLayer() {
      if (!h) return null
      const [, setTick] = React.useState(0)
      React.useEffect(() => {
        // 面板的开合是模块级 state 上的一个布尔，不是 React state：入口挂在
        // sidebar.footer.action 槽里、面板挂在 shell.overlay 槽里，两个 slot 各是
        // 一棵树。这里留一个 bump，谁来改这个布尔都从这一个口子逼重画。
        homeBump = () => setTick((value) => value + 1)
        return () => { homeBump = null }
      }, [])
      // 内联 pointer-events 而不是靠类选择器：宿主 .overlayLayer>* 也写 auto，
      // 两者特异性相同、先后顺序不确定，一旦宿主那条赢，这个铺满的层就会挡住整页点击。
      // 写进 style 内联样式就一定赢，且 pointer-events 可继承，子元素由 .dbw-layer>* 放开。
      //
      // 主界面面板挂在这一层里：它跟着小组件卡一起出现、一起消失，
      // 不需要宿主另开一个槽，也就不会在插件卸载后留一块孤立的 DOM。
      // `data-butler-slot` 是卸载时定位自己节点的首选判据（见 clearMountedSlots）。
      // 它必须打在**根节点**上：cleanMountedSlots 按这个属性 num 到节点就直接 remove，
      // 打在子节点上会留下一个空壳容器。
      return h('div', { className: 'dbw-layer', 'data-butler-layer': '1', 'data-butler-slot': 'shell.overlay', style: { pointerEvents: 'none' } }, [
        h(ButlerHome, { key: 'home' }),
      ])
    }

    /**
     * 本插件往哪些 slot 里挂过东西（`spec.name` + 组件根节点的类名）。
     *
     * ## 为什么需要这张表
     *
     * 宿主给的 slot 注册面**没有移除方法**（`docs/交接.md` 记的实测：`ui-sidebar`
     * 只有 `entriesOfSlot / inject / register / resolveSlotLabel / subscribe`，
     * `ui-layout` 只有 `entries / provideRoot / register / subscribe`）。
     * 也就是说：`slots.register()` 之后，插件侧没有任何 API 能撤回它。
     *
     * 后果是真实的用户可见缺陷：**禁用插件后小组件、鲸鱼、封板键仍然显示在界面上。**
     * 它们留在宿主已渲染的 DOM 里，而 `dispose()` 只删了自己 `appendChild` 的 `root`，
     * 完全没碰 slot 里的节点（实测：`dispose()` 里对 slot / dbw-layer 的引用为 0）。
     *
     * 修法不是在 dispose 里调一个不存在的 unregister，而是**把自己渲染进 slot 的
     * 根节点全部清掉**。React 会跟着节点一起没（宿主那棵树重渲染时发现容器空了
     * 就重挂），所以清 DOM 就够了。
     *
     * 登记 `spec.name` 是为了知道「去哪个 slot 里找」，登记 `className` 是为了
     * 只清自己的、不碰宿主或别的插件的东西 —— 这是这张表存在的全部理由。
     */
    const mountedSlots = []

    /**
     * slot id → 组件根节点的类名。**只用于卸载时兜底清 DOM**。
     *
     * 为什么需要它：`data-butler-slot` 属性是首选判据（本插件自己打的，最准），
     * 但老版本渲染出去的节点没有那个属性 —— 热重载时上一版留下的节点就属于这种。
     * 那时按类名兜底能找到。
     *
     * 类名必须与各组件真实用的 `className` 逐字一致，写错了兜底就失效
     * （但不会误删别人的东西 —— 找不到就只留一行 warn，这是刻意的保守）。
     */
    const SLOT_CLASS_OF_ID = {
      'dsh-butler-overlay': 'dbw-layer',
      'dsh-butler-whale': 'dbw-whale',
      'dsh-butler-seal': 'dbw-seal',
      'dsh-butler-settings': 'dbw-settings',
      'dsh-butler-entry': 'dbw-entry',
    }

    /**
     * 卸载时把自己塞进各 slot 的节点清掉。
     *
     * 逐条策略（都包 try：一个槽清不掉不能连累后面的）：
     *   1. 按 `data-butler-slot="<name>"` 精确找（本插件给根节点打了这个属性）；
     *   2. 兜底按已知类名找（`.dbw-layer` / `.dbw-whale` / `.dbw-seal` / `.dbw-settings` / `.dbw-entry`）；
     *   3. 都不中就算了 —— 清不掉比清错好，但会留一行 warn 说明哪个槽没清干净。
     */
    function clearMountedSlots() {
      if (typeof document === 'undefined' || !document) return
      for (const record of mountedSlots) {
        try {
          let removed = 0
          const marked = document.querySelectorAll('[data-butler-slot="' + record.name + '"]')
          for (const node of marked) {
            if (node.parentNode) { node.parentNode.removeChild(node); removed += 1 }
          }
          if (removed === 0 && record.className) {
            const byClass = document.querySelectorAll('.' + record.className)
            for (const node of byClass) {
              if (node.parentNode) { node.parentNode.removeChild(node); removed += 1 }
            }
          }
          if (removed === 0) {
            console.warn('[dsh-butler] 卸载时没能在 slot ' + record.name + ' 里找到自己的节点（可能宿主已重渲染，影响不大）')
          }
        } catch (error) {
          console.warn('[dsh-butler] 清理 slot ' + record.name + ' 出错：' + (error && error.message ? error.message : error))
        }
      }
      mountedSlots.length = 0
    }

    // 挂槽：ctx.effect 保证插件卸载时 register 一并撤掉；slot 服务缺失时静默跳过。
    // 槽没被声明（宿主版本不同）时 register 会抛 —— 一个挂件注册失败不能连累整个插件，
    // 所以注册与注入两处都包一层 guard，失败只留一行 warn。
    function mountSlots(ctx) {
      let registered = 0
      if (!ctx || !ctx.slots || typeof ctx.slots.register !== 'function') return registered
      const slots = ctx.slots
      const guard = (what, run) => {
        try {
          return run()
        } catch (error) {
          console.warn('[dsh-butler] ' + what + '失败：' + (error && error.message ? error.message : error))
          return undefined
        }
      }
      const mount = (spec, Component, note) => {
        // 给组件的根节点自动打 `data-butler-slot="<slot 名>"`。
        //
        // 为什么不逐个组件手写：五个组件、五种根元素（div / svg / button / section），
        // 手写五处必然有一两处漏，而漏掉的那个恰恰是「禁用后还留在界面上」的那个。
        // 在这里包一层，所有组件（含以后新加的）自动带上，不需要记得去改。
        //
        // 实现：克隆根元素的 props 加一个属性，再把 children 原样传回去。
        // 不改任何组件内部、不改渲染结果（多一个 data-* 属性不影响样式与行为）。
        // 组件返回 null / 数组时原样返回 —— 那种情况没有根节点可打标，靠类名兜底。
        const Tagged = (props) => {
          const rendered = Component(props)
          if (!h || rendered === null || rendered === undefined) return rendered
          if (Array.isArray(rendered)) return rendered
          if (typeof rendered !== 'object' || !rendered.props) return rendered
          const nextProps = { ...rendered.props, 'data-butler-slot': spec.name }
          return h(rendered.type, nextProps)
        }
        Tagged.displayName = (Component.displayName || Component.name || 'Butler') + 'Tagged'

        const register = () => {
          // register 正常返回才计数：抛出去的那种由 guard 吞掉，不算数。
          let ok = false
          guard('slot ' + spec.name + ' 注册', () => { slots.register(spec, Tagged); ok = true })
          if (ok) {
            registered += 1
            // 登记下来供 dispose 清 DOM —— 宿主没有移除 slot entry 的 API（见 mountedSlots 注释）。
            mountedSlots.push({ name: spec.name, className: SLOT_CLASS_OF_ID[spec.id] || '' })
          }
        }
        if (typeof ctx.effect === 'function' && typeof slots.inject === 'function') {
          guard('slot ' + spec.name + ' 注入', () => ctx.effect(() => slots.inject(spec.name, register), note))
          return
        }
        // 没有 effect 服务（老宿主）：直接注册，卸载时靠插件自身生命周期收。
        register()
      }
      mount(
        { name: 'shell.overlay', id: 'dsh-butler-overlay', order: 100, label: 'Butler 小组件' },
        OverlayLayer,
        'dsh-butler: overlay widgets',
      )
      mount(
        { name: 'conversation.hero.brand.mark', id: 'dsh-butler-whale', order: 100, label: '管家鲸鱼' },
        WhaleMark,
        'dsh-butler: hero whale',
      )
      // 封板键挂在输入框工具行右侧（list 槽，宿主原有的发送键不受影响）。
      // 这是「把草稿封成工单」不是「停止生成」—— 宿主自己的停止键仍在，不重复造。
      mount(
        { name: 'conversation.input.right', id: 'dsh-butler-seal', order: 60, label: '封板' },
        SealButton,
        'dsh-butler: seal button',
      )
      // 管家页进设置：一页一项（list/root），order 140 排在宿主自带页面之后。
      mount(
        { name: 'settings.section', id: 'dsh-butler-settings', order: 140, label: '管家界面' },
        SettingsPage,
        'dsh-butler: settings page',
      )
      // 侧栏底部入口（list/root）：宿主把 wide 作为 prop 传进来，收起时只显示图标。
      mount(
        { name: 'sidebar.footer.action', id: 'dsh-butler-entry', order: 200, label: 'Butler' },
        ButlerEntry,
        'dsh-butler: workspace entry',
      )
      return registered
    }

    // ── 第三方接入接口 ───────────────────────────────────────────────────
    //
    // 只暴露四件事：注册、列出现有的、移除、版本。渲染由插件调用方自己负责，
    // 插件只保证「给一个真实 DOM 容器、挂上、尺寸对、拖拽缩放照常」。
    //
    // node 里装载（verify-layout-avoid 用 `new Function` 跑本文件）时可能没有 window，
    // 所以整段挂在 `typeof window !== 'undefined'` 里面，装载本身永不打桩失败。
    function installWidgetApi() {
      if (typeof window === 'undefined' || !window) return
      const api = {
        version: '1.0.0',
        /**
         * 注册一个自定义小组件。
         * @param {{ id: string, name: string, size?: {w:number,h:number}, render: (container: HTMLElement) => void, destroy?: () => void }} spec
         * @returns {boolean} 是否登记成功（id 重复或字段不全返回 false，不抛）
         */
        registerWidget(spec) {
          if (!isPlainObject(spec)) return false
          const id = textOf(spec.id)
          if (!id) return false
          if (typeof spec.render !== 'function') return false
          if (externalWidgets.has(id)) return false
          externalWidgets.set(id, spec)
          // 已经开着的同类实例要立刻重画，否则用户得手动刷新才看得见。
          const existing = state.extra.find((item) => item.key === 'ext-' + id)
          if (existing) render()
          return true
        },
        listWidgets() {
          const external = []
          for (const [id, spec] of externalWidgets) {
            external.push({ id, name: textOf(spec.name) || id, size: spec.size || null })
          }
          return { types: Object.keys(WIDGET_TYPES), external }
        },
        /**
         * 把某个组件放上界面（等价于点它一次）。
         * 传内置类型名（board / dashboard / lampbar …）或已登记的自定义 id 都可以。
         */
        addWidget(id) {
          const name = textOf(id)
          if (!name) return false
          // 内置类型：交给模块级的 addWidget，它会算空位、落存档、重渲染。
          if (Object.prototype.hasOwnProperty.call(WIDGET_TYPES, name)) {
            if (visibleSpecs().some((item) => typeOfSpec(item) === name)) return false
            addBuiltin(name)
            return true
          }
          const spec = externalWidgets.get(name)
          if (!spec) return false
          const key = 'ext-' + textOf(id)
          if (findSpec(key)) return false
          const size = isPlainObject(spec.size) ? spec.size : {}
          const spot = nextSlot(Number(size.w) || 280, Number(size.h) || 180)
          // 与内置组件同一条规矩：屏幕上确实没有空位就不加，如实说，不叠、不压别人的卡。
          if (!spot) {
            announce('放不下「' + (textOf(spec.name) || textOf(id)) + '」了：先把别的组件挪开或关掉一个，再加它')
            return false
          }
          state.extra.push({
            key,
            type: 'external',
            anchor: spot.anchor,
            ox: spot.ox,
            oy: spot.oy,
            w: spot.w,
            h: spot.h,
            style: ''
          })
          state.hidden = state.hidden.filter((item) => item !== key)
          persist()
          render()
          return true
        },
        /**
         * 从界面上拿掉（不删登记，还能再加回来）。
         * 传实例 key（board / lampbar-1 / ext-xxx）或第三方 id 都可以。
         */
        removeWidget(id) {
          const name = textOf(id)
          if (!name) return false
          const key = findSpec(name) ? name : 'ext-' + name
          if (!findSpec(key)) return false
          removeWidget(key)
          return true
        },
        /** 彻底注销：先下界面，再删登记，调用方给的 destroy() 也会跑。 */
        unregisterWidget(id) {
          const spec = externalWidgets.get(textOf(id))
          if (!spec) return false
          const key = 'ext-' + textOf(id)
          if (findSpec(key)) removeWidget(key)
          externalWidgets.delete(textOf(id))
          if (typeof spec.destroy === 'function') {
            try { spec.destroy() } catch (error) { /* 第三方自己的清理出错不影响插件 */ }
          }
          return true
        },
        /** 仅供调试：当前开着的小组件。 */
        snapshot() {
          return visibleSpecs().map((spec) => ({ key: spec.key, type: typeOfSpec(spec) }))
        },
      }
      window.__DSH_BUTLER__ = api
    }

    // 信标里报的插件版本，和 package.json 的 version 保持一致（浏览器里读不到那个文件）。
    const PLUGIN_VERSION = '0.1.0'

    function apply(ctx) {
      let registered = 0
      // 信标：真机上「模块加载了但 apply 没跑」和「apply 跑了但某段挂了」在界面上一模一样，
      // 光看 slots 日志分不出来。这里 fire-and-forget 报一次；发不出去就闷掉，
      // 绝不允许信标影响渲染，所以整段连 fetch 都包在 try 里。
      const beacon = (payload) => {
        try {
          const url = new URL('api/dsh-butler/beacon', document.baseURI).toString()
          fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          }).catch(() => {})
        } catch (error) {
          // 连 URL 都拼不出来（没有 document.baseURI）：吞掉，绝不影响渲染。
        }
      }
      // 分段降级用的小工具：一段挂了只 warn，不许把后面各段和前面已经画出来的东西一起带走。
      //
      // 同时把每段的结果记进 stages / failed：真机上「界面 0 命中」时，光有 applied 信标
      // 分不清是骨架段没跑、跑挂了、还是跑完 DOM 里没人。这两张表由 apply 末尾的
      // skeleton 信标一起报出去，让每条 step 都有回音。
      const stages = {}
      const failed = []
      const stageErrors = {}
      const markFailed = (what, error) => {
        stages[what] = 'fail'
        failed.push(what)
        // 留下原文：真机上唯一能拿到 render() 抛的是什么的地方（宿主控制台看不到）。
        stageErrors[what] = messageOf(error).slice(0, 300)
      }
      const step = (what, run) => {
        try {
          const result = run()
          // 异步段（refresh* 都是 async）的异常不会走下面的 catch：这里替它兜住，
          // 否则会变成 unhandled rejection，在宿主控制台里看着像本插件崩了。
          if (result && typeof result.catch === 'function') {
            return result.catch((error) => {
              markFailed(what, error)
              console.warn('[dsh-butler] ' + what + '失败：' + messageOf(error))
              return undefined
            })
          }
          stages[what] = 'ok'
          return result
        } catch (error) {
          markFailed(what, error)
          console.warn('[dsh-butler] ' + what + '失败：' + messageOf(error))
          return undefined
        }
      }
      // 骨架段的实测快照 —— 这条信标是「界面到底建出来没有」的唯一凭据。
      //
      // 为什么非有不可：apply 末尾那条 `phase:'applied'` 发在骨架段之前，它只证明
      // 「apply 进了 mountSlots、5 个槽注册上了」，证明不了 DOM。真机排查时界面上一张卡
      // 都没有，而信标一路报 registered:5，方向被带偏很久（真正的原因是 render() 里
      // 一个未声明的 eventState 让循环第一张卡就抛，被 step() 吞成 warn）。
      // 所以这里在全部 step 跑完之后再发一条，带上每段的 ok/fail、根节点是否在文档里、
      // 根节点子节点数、卡数、hidden 内容、灯柱是否被隐藏 —— 一条就能把
      // 「没建」和「建了看不见」分开。
      //
      // 只产出标量：beacon.js 的 extra 会整条丢掉对象/数组，所以坐标拼成字符串、
      // 数组 join 成字符串，布尔和数字原样给。自己也不许抛 —— 快照挂了比没快照更糟。
      const skeletonSnapshot = () => {
        try {
          const body = document.body
          const el = root && body && body.contains(root) ? root : null
          const card = el ? el.querySelector('.dbutler-card') : null
          const rect = el ? el.getBoundingClientRect() : null
          const cardRect = card ? card.getBoundingClientRect() : null
          const cardStyle = card ? getComputedStyle(card) : null
          return {
            stage: 'skeleton',
            failed: failed.length === 0 ? 'none' : failed.join(','),
            stageErrors: Object.keys(stageErrors).map((key) => key + '=' + stageErrors[key]).join(' | ') || 'none',
            stages: Object.keys(stages).map((key) => key + '=' + stages[key]).join(';'),
            rootInDom: el ? true : false,
            rootChildren: el ? el.children.length : -1,
            rootIdCount: document.querySelectorAll('#' + ROOT_ID).length,
            styleId: document.getElementById(STYLE_ID) ? 1 : 0,
            cards: el ? el.querySelectorAll('.dbutler-card').length : -1,
            cardsInDoc: document.querySelectorAll('.dbutler-card').length,
            hiddenCount: state && Array.isArray(state.hidden) ? state.hidden.length : -1,
            hiddenJoined: state && Array.isArray(state.hidden) ? state.hidden.join(',') : '?',
            widgetCount: state && Array.isArray(state.widgets) ? state.widgets.length : -1,
            stripHidden: strip ? strip.hidden : null,
            centerCol: document.querySelector('[class*="_centerCol"]') ? 1 : 0,
            bodyChildren: body ? body.children.length : -1,
            rootRect: rect
              ? Math.round(rect.left) + ',' + Math.round(rect.top) + ',' + Math.round(rect.width) + 'x' + Math.round(rect.height)
              : 'none',
            card0Rect: cardRect
              ? Math.round(cardRect.left) + ',' + Math.round(cardRect.top) + ',' + Math.round(cardRect.width) + 'x' + Math.round(cardRect.height)
              : 'none',
            card0Display: cardStyle ? String(cardStyle.display) : 'none',
            card0Visibility: cardStyle ? String(cardStyle.visibility) : 'none',
            card0Opacity: cardStyle ? String(cardStyle.opacity) : 'none',
          }
        } catch (error) {
          return {
            stage: 'skeleton',
            failed: 'snapshot-threw',
            snapshotError: messageOf(error).slice(0, 300),
          }
        }
      }
      // 记下宿主上下文：侧栏入口与设置页里的「进入 Butler 工作区」都要在点击时才取服务，
      // 那时候已经离开 apply 了，只能靠这个引用。
      hostCtx = ctx
      try {
        // ⓪ 槽注册必须最先：layout 服务要靠 hostCtx 才取得到，侧栏收起与工作区入口都排在它后面。
        const mounted = step('注册宿主槽位', () => mountSlots(ctx))
        if (typeof mounted === 'number') registered = mounted
        // 信标紧跟在槽注册之后发：这时 registered 才是真数，也才区分得开
        // 「apply 根本没跑」（没有信标）与「apply 跑了但没注册上槽」（registered: 0）。
        beacon({
          phase: 'applied',
          pluginVersion: PLUGIN_VERSION,
          hasBootRow: true,
          slots: { registered },
        })
        // ① 骨架：注入样式、建根、渲染、排版。这一段是界面本身，最先做。
        step('注入样式', injectStyle)
        step('建根节点', ensureRoot)
        step('渲染卡片', render)
        step('排版', layoutAll)
        // ② 数据刷新：拉了才有内容，拉不到只是这卡空着，不影响别的。
        step('刷新看板', refreshBoard)
        step('刷新策略', refreshPolicy)
        step('刷新审计', refreshAudit)
        // 语音能力跟着一起读：设置页一打开就要知道有没有配密钥、能选哪些音色。
        step('刷新语音', refreshSpeech)
        // 仪表盘默认不在界面上（没这张卡就不拉），免得每次启动多一次无用请求；
        // 灯柱是另一种：它不是小组件，判据是设置里的 lampbar 开关。
        step('刷新仪表盘', () => refreshVisible('dashboard'))
        // 灯柱默认开着（defaults() 里 lampbar: true）；关掉就不拉 /rate，
        // 判据在 refreshVisible 里（state.lampbar）。
        step('刷新灯柱', () => refreshVisible('lampbar'))
        // ③ 事件与监听：挂了最多是不跟着宿主变，已经画出来的东西还在。
        step('连事件流', connectEvents)
        step('挂 visibilitychange', () => document.addEventListener('visibilitychange', onVisibilityChange))
        step('挂 keydown', () => document.addEventListener('keydown', onGlobalKeyDown))
        step('挂 resize', () => window.addEventListener('resize', scheduleLayout))
        // 观察节点进出（换会话时 hero 整块重挂）与宿主元素的 style/class 变化
        // （宿主的 React 重渲染会把我们塞进去的 display:none 一起写回去）。
        // 只盯 childList 不够 —— 真机上「新建会话后『探索未至之境 / 预览版』又回来了」
        // 就是重渲染覆盖 style 导致的，节点本身根本没换。
        //
        // 但必须滤掉我们自己的改动：拖卡片时会一直写 card.style，若一路重排，
        // 每帧都会把卡按 placeCard 弹回原位、拖不动。所以只要一条变更落进 #dsh-butler-root
        // 就整批忽略（我们自己的样式只由自己管，不需要外部触发）。
        step('观察 DOM 变化', () => {
          observer = new MutationObserver((mutations) => {
            let external = false
            let structural = false
            for (const mutation of mutations) {
              // 自己的改动自己管：拖卡片时一直在写 card.style，若一路重排，
              // 每帧都会把卡按 placeCard 弹回原位，拖不动。
              if (root && (mutation.target === root || root.contains(mutation.target))) continue
              external = true
              if (mutation.type === 'childList') structural = true
            }
            if (!external) return
            // 节点进出才需要重排；只是样式被宿主写回去，就只补一次隐藏（重排要读布局，更贵）。
            if (structural) { scheduleLayout(); return }
            applyChrome(false)
          })
          observer.observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['style', 'class'],
          })
        })
        // ④ Butler 工作区与入口（最后）：侧栏收起、按钮 API，都属「有就用、没有就算」。
        // 侧栏收起必须在 mountSlots 之后：layout 服务要靠 hostCtx 才取得到。
        step('收起侧栏（一次性）', ensureSidebarCollapsedOnce)
        step('挂小组件 API', installWidgetApi)
        // 首启自检：插件启用就跑一次，不等用户点进设置页。
        // 放这一步而不是骨架段前面：它要打一次 HTTP，界面先画出来更稳；
        // 且 bootBootstrap 自己吞异常、不重试，挂在这里不影响任何别的段。
        step('首启自检', bootBootstrap)
        // 骨架段跑完之后补一条实测信标（见 skeletonSnapshot 上方注释：这条才是
        // 「界面建出来了没有」的凭据，上面那条 applied 不是）。
        beacon({ phase: 'applied', pluginVersion: PLUGIN_VERSION, extra: skeletonSnapshot() })
      } catch (error) {
        // 兜底：任何一段漏出 step() 的异常都在这里收住，并报一次信标。
        // 已经画出来的东西不回滚 —— 界面上有半张卡，比整块消失好排查。
        const message = messageOf(error)
        console.warn('[dsh-butler] apply 中断：' + message)
        beacon({
          phase: 'apply-error',
          pluginVersion: PLUGIN_VERSION,
          error: String(message).slice(0, 2000),
          stack: String((error && error.stack) || '').slice(0, 2000),
        })
      }
      return () => { dispose() }
    }

    // placeCard / loadState 一并交出去只为一件事：`scripts/verify/verify-layout-avoid.mjs` 能在
    // node 里直接调这两个纯函数验证避让与旧布局迁移，不必起浏览器。
    // 宿主只读 apply/inject/dispose，多出的键无副作用。
    // statusTone 也交出去：它是纯函数，node 侧要能直接验「11 个状态只归三档」。
    // inject 只留 'slots'：cordis 的 inject 是硬要求 —— 写进去的服务只要有一个没被
    // 提供，fiber 就停在「等待激活」，apply 一次都不会执行，宿主里连一个槽都注册不上。
    // 真机上「settings 段 21 项里没有 dsh-butler、apply ids 恒为空」就是这么来的：
    // 宿主压根没有 'workspaces' 这个服务，而它被写在了这里。
    // layout / uiWorkspace 现在改为用到的时候用 serviceOf() 可选地取，取不到就降级 ——
    // 声明式依赖只留真正必需的那一个。
    return { apply, dispose, inject: ['slots'], placeCard, loadState, statusTone }
  }
})
