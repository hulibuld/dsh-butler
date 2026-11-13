/**
 * dsh-butler — 管家界面（浏览器半边）。
 *
 * 四张卡片，全部数据走宿主桥 `/api/dsh-butler/*`（契约见
 * `docs/契约-客户端桥-2026-11-11.md`）：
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
    // 版本不一致时保留开关/选择/便签模式，几何一次性回到默认。
    //
    // 3 → 4（2026-11-13）：侧边栏与 hero 改成常驻隐藏，整个可用区从「三栏中的中栏」变成
    // 「整窗」。第 3 版存下的 ox/oy 是按中栏（x 从 280 起、宽 920）算的，放到整窗坐标系
    // 里就漂到屏幕中间、还会压住输入区 —— 必须让那批几何作废。
    const LAYOUT_REV = 4

    // 审计流：向端点要多少条、卡里最多铺多少条。两者都不大 —— 这是一块便签大小的卡，
    // 不是日志查看器；要更多就点刷新，端点自己也会把上限夹在 200。
    const AUDIT_LIMIT = 40
    const AUDIT_RENDER_LIMIT = 20
    // 渠道表最多列这么多行：一台机器上可能枚举出几十个模型，全列出来卡片就成了一张长名单。
    const CHANNEL_RENDER_LIMIT = 8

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
        // 侧边栏与 hero 文字现在常驻隐藏（见 CHROME_HIDE），不再是一个开关。
        // 只有「关掉管家界面」时才整体还原 —— 那是唯一该把宿主壳还回去的时刻。
        policy: { taskType: '', size: '' },
        // 灯柱不是小组件，是一条常驻细条：开关在设置里，位置固定在右下。
        lampbar: false,
        widgets: [
          // board 原 h=340 会压住宿主输入区。输入区顶边实测会在 288–308 之间浮动（首屏有/无
          // 引导块时高度不同），故按最紧的 288 反算：可用高度 = 288 - 12(gap) - 16(oy) = 260，
          // 取 256 留余量 —— 顶部 16 起、到 272 收尾，最紧的情况下也不碰输入区。
          { key: 'board', anchor: 'tr', ox: 16, oy: 16, w: 360, h: 256 },
          { key: 'audit', anchor: 'bl', ox: 16, oy: 16, w: 320, h: 190 },
          { key: 'clock', anchor: 'tl', ox: 16, oy: 52, w: 240, h: 190, mode: 'clock' }
        ]
      }
    }

    const TITLES = {
      board: '工单看板',
      audit: '审计流',
      clock: '时钟 / 便签'
    }

    // 五种小组件：三种常驻（board/audit/clock）+ 两种随加（dashboard/notes）。
    // `source` 是数据来源的桥端点，null = 纯本地。
    //
    // 「模型路由」不再是小组件（它的结论并进了工单卡底部那行「谁判断 / 谁执行」），
    // 「快捷操作」也不再是看板（改成右下角一排按钮），灯柱更不是小组件（设置里的开关
    // 控制一条常驻细条）。这三种都不是数据卡，做成可拖动的方块只会占地方。
    const WIDGET_TYPES = {
      board: { title: '工单看板', icon: 'board', source: 'board', styles: null },
      dashboard: { title: '仪表盘', icon: 'gauge', source: 'dashboard', styles: ['compact', 'detail'] },
      audit: { title: '审计流', icon: 'audit', source: 'audit', styles: ['compact', 'detail'] },
      clock: { title: '时钟', icon: 'clock', source: null, styles: ['digital', 'analog', 'electronic'] },
      notes: { title: '便签', icon: 'notes', source: null, styles: null }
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

    // 画廊里每种类型一句说明。说的是「加进来是个什么东西」，不是卡片上那句数据标题；
    // 搜索框也拿它和款式名一起做包含匹配（搜「指针」能搜到时钟）。
    const WIDGET_DESC = {
      board: '按状态分列，拖动改优先级',
      dashboard: '关键指标与趋势，随窗口伸缩',
      audit: '实时调用记录，可筛到单条',
      clock: '一块表加三条待办',
      notes: '随手记一句，不打断当前任务'
    }

    // 新加的小组件按这个顺序找空位：右上 → 右下 → 左下 → 左上，每格步进 24px。
    const ANCHOR_ORDER = ['tr', 'br', 'bl', 'tl']

    // 各类型新加时的出厂尺寸。默认四卡不从这里取（它们的尺寸在 defaults() 里，被 22 条
    // 几何断言钉死），只有用户点「＋」加出来的实例才用这张表。
    const SIZE_OF_TYPE = {
      board: { w: 360, h: 256 },
      dashboard: { w: 320, h: 220 },
      audit: { w: 320, h: 190 },
      clock: { w: 240, h: 190 },
      notes: { w: 260, h: 200 }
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
     * 工单状态 → 色块语义（照 Japlos 第 17 章「四种能力，四个用途」的判例）：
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
          anchor: ['tl', 'tr', 'bl', 'br'].indexOf(textOf(item.anchor)) === -1 ? 'tr' : textOf(item.anchor),
          ox: Number.isFinite(item.ox) ? item.ox : 16,
          oy: Number.isFinite(item.oy) ? item.oy : 16,
          w: Math.max(MIN_W, Number.isFinite(item.w) ? item.w : 280),
          h: Math.max(MIN_H, Number.isFinite(item.h) ? item.h : 180),
          style: '',
          mode: 'clock'
        }
      }
      if (!WIDGET_TYPES[type]) return null
      const key = textOf(item.key) || type + '-' + (index + 1)
      const styles = WIDGET_TYPES[type].styles
      const spec = {
        key,
        type,
        anchor: ['tl', 'tr', 'bl', 'br'].includes(item.anchor) ? item.anchor : 'tr',
        ox: Number.isFinite(item.ox) ? Math.max(0, item.ox) : 16,
        oy: Number.isFinite(item.oy) ? Math.max(0, item.oy) : 16,
        w: Number.isFinite(item.w) ? Math.max(MIN_W, item.w) : 300,
        h: Number.isFinite(item.h) ? Math.max(MIN_H, item.h) : 200,
        style: styles && styles.includes(item.style) ? item.style : (styles ? styles[0] : ''),
        mode: item.mode === 'notes' ? 'notes' : 'clock'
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
        // 几何只在同一个布局版本内可信：跨版本一律以新默认值为准（见 LAYOUT_REV 注释）。
        const sameLayout = parsed.layoutRev === LAYOUT_REV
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
        // 关掉的组件只记 key（不记款式与几何，重新打开时用默认值）。
        const hidden = new Set()
        if (Array.isArray(parsed.hidden)) {
          for (const item of parsed.hidden) {
            if (typeof item === 'string' && item !== '') hidden.add(item)
          }
        }
        return {
          // 管家界面没有「关掉」这个状态：插件在，界面就在（见 applyChrome 上方注释）。
          enabled: true,
          lampbar: parsed.lampbar === true,
          policy: {
            taskType: typeof policy.taskType === 'string' ? policy.taskType : '',
            size: ['小', '中', '大'].includes(policy.size) ? policy.size : ''
          },
          widgets: base.widgets.map((spec) => {
            const item = saved.get(spec.key)
            if (!item) return spec
            const mode = item.mode === 'notes' ? 'notes' : 'clock'
            // 款式只在注册表声明过的范围内接受（clock 是 digital/analog/electronic）。
            const styles = stylesOf(spec)
            const style = styles !== null && styles.includes(item.style) ? item.style : ''
            // 布局版本变了：几何回到默认，但「时钟还是便签」与款式是用户偏好，照旧保留。
            if (!sameLayout) return { ...spec, mode, ...(style ? { style } : {}) }
            return {
              ...spec,
              anchor: ['tl', 'tr', 'bl', 'br'].includes(item.anchor) ? item.anchor : spec.anchor,
              ox: Number.isFinite(item.ox) ? Math.max(0, item.ox) : spec.ox,
              oy: Number.isFinite(item.oy) ? Math.max(0, item.oy) : spec.oy,
              w: Number.isFinite(item.w) ? Math.max(MIN_W, item.w) : spec.w,
              h: Number.isFinite(item.h) ? Math.max(MIN_H, item.h) : spec.h,
              mode,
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

    function persist() {
      try {
        localStorage.setItem(KEY, JSON.stringify({
          layoutRev: LAYOUT_REV,
          // 不再写 enabled：界面常驻，没有「关掉」这个状态。旧存档里残留的 false 由
          // loadState 的 `enabled: true` 覆盖掉，存盘后自然消失。
          lampbar: state.lampbar === true,
          policy: state.policy,
          widgets: state.widgets.map((spec) => ({
            key: spec.key,
            anchor: spec.anchor,
            ox: spec.ox,
            oy: spec.oy,
            w: spec.w,
            h: spec.h,
            mode: spec.mode === 'notes' ? 'notes' : 'clock',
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
            style: spec.style || '',
            mode: spec.mode === 'notes' ? 'notes' : 'clock'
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
      // 灰阶只从一个基色派生（照 Japlos 的做法：整份二进制只有 15 个 RGB 字面量、
      // 114 处 .opacity()，层级差靠叠白/叠黑而不是一百个常量）。这里是同一个意思：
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
      // 间距只有四档：面板与画廊里所有 padding / gap 都从 --dsh-sp-* 取，不写字面值。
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
      'font-family:var(--dsw-font-family,-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif);',
      'font-size:var(--dsh-font-13,13px);line-height:1.55;color:var(--dsh-text);}',
      '.dbutler-card{position:absolute;box-sizing:border-box;pointer-events:auto;display:flex;flex-direction:column;',
      'border:1px solid var(--dsh-border);border-radius:9px;background:var(--dsh-bg-card);overflow:hidden;}',
      '.dbutler-head{display:flex;align-items:center;gap:7px;padding:8px 12px;cursor:grab;',
      'border-bottom:1px solid var(--dsh-border);user-select:none;background:var(--dsh-bg-card);}',
      '.dbutler-head:active{cursor:grabbing;}',
      '.dbutler-title{font-weight:600;font-size:var(--dsh-font-12,12px);letter-spacing:.02em;}',
      '.dbutler-grow{flex:1;}',
      '.dbutler-btn{font-size:var(--dsh-font-11,11px);padding:2px 8px;border-radius:5px;',
      'border:1px solid var(--dsh-border);background:transparent;color:var(--dsh-text-muted);',
      'cursor:pointer;transition:background .15s;}',
      '.dbutler-btn:hover{background:var(--dsh-bg-hover);color:var(--dsh-text);}',
      '.dbutler-btn[data-tone="accent"]{background:var(--dsh-accent-strong);',
      'border-color:var(--dsh-accent-strong);color:var(--dsh-text);}',
      '.dbutler-select{font-size:var(--dsh-font-11,11px);padding:2px 6px;border-radius:5px;',
      'border:1px solid var(--dsh-border);background:var(--dsh-bg-sunken);',
      'color:var(--dsh-text);cursor:pointer;transition:background .15s;}',
      '.dbutler-body{flex:1;padding:10px 12px;overflow:auto;font-size:var(--dsh-font-12,12px);}',
      '.dbutler-muted{color:var(--dsh-text-muted);font-size:var(--dsh-font-11,11px);line-height:1.6;}',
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
      '.dbutler-item-main{flex:1;min-width:0;}',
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
      'padding:6cqmin 6.5cqw 9cqmin 6.5cqw;border:0;background:transparent;color:var(--dsh-text);',
      'font-family:inherit;font-size:5.4cqw;line-height:1.56;letter-spacing:.008em;',
      'resize:none;outline:none;overflow-y:auto;caret-color:var(--dsh-accent);appearance:none;}',
      '.dbutler-notes::placeholder{color:var(--dsh-text-muted);opacity:.78;letter-spacing:.04em;}',
      '.dbw-note::after{content:"";position:absolute;inset:0;border:1px solid transparent;',
      'border-radius:inherit;pointer-events:none;transition:border-color .15s;}',
      '.dbw-note:focus-within::after{border-color:var(--dsh-focus);}',
      // 便签的聚焦描边自己画，不要再叠宿主那圈 3px 焦点环。
      '.dbutler-root .dbutler-notes:focus-visible{outline:none;}',
      '.dbutler-notes::-webkit-scrollbar{width:3px;}',
      '.dbutler-notes::-webkit-scrollbar-track{background:transparent;}',
      '.dbutler-notes::-webkit-scrollbar-thumb{background:var(--dsh-line);border-radius:3px;}',
      '.dbutler-notes::selection{background:var(--dsh-fill-1);}',
      '.dbw-count{position:absolute;right:6.5cqw;bottom:5cqmin;font-size:4.6cqw;font-weight:500;',
      'letter-spacing:.09em;color:var(--dsh-text-muted);font-variant-numeric:tabular-nums;line-height:1;',
      'pointer-events:none;opacity:.72;}',
      '.dbw-note[data-has-text="true"] .dbw-count{opacity:1;}',
      '.dbw-note[data-has-text="false"] .dbw-count{opacity:0;}',
      '.dbutler-resize{position:absolute;right:0;bottom:0;width:14px;height:14px;cursor:nwse-resize;}',
      '.dbutler-root :focus-visible{outline:2px solid var(--dsh-focus);outline-offset:2px;}',
      // ── 卡头图标与动作区 ────────────────────────────────────────────────
      // 图标一律内联 svg + stroke=currentColor：不引外部资源，颜色跟着标题走。
      '.dbutler-icon{display:block;flex:none;width:14px;height:14px;color:var(--dsh-text-muted);',
      'transition:color .15s;}',
      '.dbutler-card:hover .dbutler-icon{color:var(--dsh-accent);}',
      '.dbutler-actions{display:flex;align-items:center;gap:5px;opacity:0;transition:opacity .15s;}',
      '.dbutler-card:hover .dbutler-actions,.dbutler-card:focus-within .dbutler-actions{opacity:1;}',
      // 关掉的组件与「＋」都要能被键盘摸到，所以动作区只在鼠标悬停时收起、聚焦时展开，
      // 而不是 display:none —— 后者会让键盘用户永远关不掉组件。
      '.dbutler-close,.dbutler-act{display:flex;align-items:center;justify-content:center;width:20px;height:20px;',
      'padding:0;border:1px solid transparent;border-radius:5px;background:transparent;',
      'color:var(--dsh-text-muted);cursor:pointer;transition:background .15s,color .15s;}',
      '.dbutler-close:hover,.dbutler-act:hover{background:var(--dsh-bg-hover);color:var(--dsh-text);}',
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
      '.dbutler-lamp-name{font-size:9px;color:var(--dsh-text-muted);',
      'max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      // ── 时钟四款 ────────────────────────────────────────────────────────
      //
      // 卡身是唯一的尺寸容器：内容只认 cqmin / cqw，240×190 与 360×256 用同一套数。
      // 四款共用一个 .dbw-face 骨架，切换款式时只换里面的内容。
      '.dbutler-body[data-chrome="clock"],.dbutler-body[data-chrome="note"]{position:relative;',
      'display:flex;padding:0;overflow:hidden;container-type:size;}',
      '.dbw-face{flex:1;min-width:0;min-height:0;box-sizing:border-box;display:flex;}',
      // 指针款：盘面直径按短边收敛，圆角与描边跟盘面同一条超椭圆曲线。
      // 日期不再压在盘面中间：真机上时针分针正好从「周六 / 11月14日」上穿过去，
      // 两条白线把字切得读不清。改成盘面让出底部一条，日期排在盘下方（Apple Watch 的排法）。
      '.dbw-analog{--dbw-pad:5cqmin;--dbw-date-h:13cqmin;',
      '--dbw-dial:min(calc(100cqw - 2*var(--dbw-pad)),',
      'calc(100cqh - 2*var(--dbw-pad) - var(--dbw-date-h)));',
      'flex-direction:column;align-items:center;justify-content:center;gap:2.2cqmin;}',
      '.dbw-dial-wrap{position:relative;width:var(--dbw-dial);aspect-ratio:1/1;flex:none;}',
      '.dbw-dial-svg{display:block;width:100%;height:100%;overflow:visible;}',
      '.dbw-dial{fill:var(--dsh-bg-sunken);}',
      '.dbw-rim{fill:none;stroke-width:1;vector-effect:non-scaling-stroke;}',
      '.dbw-tick-major{stroke:var(--dsh-text);stroke-width:1.4;stroke-linecap:round;opacity:.78;}',
      '.dbw-tick-minor{stroke:var(--dsh-text-muted);stroke-width:.62;stroke-linecap:round;opacity:.32;}',
      '.dbw-hand-hour{stroke:var(--dsh-text);stroke-width:2.6;stroke-linecap:round;}',
      '.dbw-hand-min{stroke:var(--dsh-text);stroke-width:1.55;stroke-linecap:round;}',
      '.dbw-hand-sec{stroke:var(--dsh-accent);stroke-width:.72;stroke-linecap:round;}',
      '.dbw-hub-ring{fill:none;stroke:var(--dsh-text);stroke-width:.8;opacity:.16;}',
      '.dbw-hub{fill:var(--dsh-accent);}',
      '.dbw-date{display:flex;align-items:baseline;gap:1.6cqmin;flex:none;}',
      '.dbw-wd{font-size:calc(var(--dbw-dial)*.068);font-weight:620;letter-spacing:.06em;',
      'line-height:1;opacity:.88;}',
      '.dbw-md{font-size:calc(var(--dbw-dial)*.062);font-weight:500;letter-spacing:.02em;',
      'line-height:1;color:var(--dsh-text-muted);font-variant-numeric:tabular-nums;}',
      // 数字款：HH:MM 撑满短边，冒号压到 .42，秒小一号跟在基线右侧。
      '.dbw-digital{flex-direction:column;align-items:center;justify-content:center;',
      'gap:4.6cqmin;transform:translateY(-1.6cqmin);}',
      '.dbw-time{display:flex;align-items:baseline;gap:3.2cqmin;line-height:1;}',
      '.dbw-hm{font-size:33.5cqmin;font-weight:650;letter-spacing:-.04em;',
      'font-variant-numeric:tabular-nums;line-height:.92;}',
      '.dbw-colon{display:inline-block;opacity:.42;margin:0 .005em 0 -.01em;transform:translateY(-.045em);}',
      '.dbw-sec{font-size:11.6cqmin;font-weight:560;letter-spacing:.012em;line-height:1;',
      'color:var(--dsh-text-muted);font-variant-numeric:tabular-nums;min-width:2.05ch;text-align:left;}',
      '.dbw-date-row{display:flex;gap:1.6cqmin;font-size:6.4cqmin;font-weight:500;',
      'letter-spacing:.085em;line-height:1;color:var(--dsh-text-muted);}',
      '.dbw-sep{opacity:.45;letter-spacing:0;}',
      // 电子款：七段是真多边形，熄灭段留 .075 的底，秒位换强调色。
      '.dbw-electro{flex-direction:column;align-items:center;justify-content:center;gap:4.6cqmin;',
      'padding:0 6cqmin;}',
      '.dbw-electro svg{display:block;width:100%;height:auto;}',
      '.dbw-seg-off{fill:var(--dsh-text-muted);opacity:.075;}',
      '.dbw-seg-on{fill:var(--dsh-text);}',
      '.dbw-seg-on.dbw-sec-seg{fill:var(--dsh-accent);}',
      '.dbw-dot{fill:var(--dsh-text);}',
      '.dbw-meta{display:flex;gap:1.6cqmin;font-size:6.2cqmin;font-weight:500;',
      'letter-spacing:.085em;line-height:1;color:var(--dsh-text-muted);}',
      // ── 仪表盘 / 快捷操作 ───────────────────────────────────────────────
      '.dbutler-dash{display:flex;flex-direction:column;gap:5px;}',
      '.dbutler-dash-row{display:flex;align-items:baseline;justify-content:space-between;gap:10px;',
      'padding:3px 0;border-bottom:1px solid var(--dsh-border);}',
      '.dbutler-dash-row:last-child{border-bottom:0;}',
      '.dbutler-dash-k{color:var(--dsh-text-muted);font-size:var(--dsh-font-11,11px);}',
      '.dbutler-dash-v{font-size:var(--dsh-font-12,12px);text-align:right;}',
      '.dbutler-dash-v[data-tone="off"]{color:var(--dsh-text-muted);}',
      // 快捷操作不是看板，是一排小按钮：贴在「＋ 小组件」左边，一行放下。
      '.dbutler-tools{position:absolute;right:104px;bottom:16px;display:flex;align-items:center;gap:2px;',
      'pointer-events:auto;}',
      '.dbutler-tool{padding:5px 9px;border-radius:7px;border:1px solid transparent;background:transparent;',
      'color:var(--dsh-text-muted);font-size:var(--dsh-font-11,11px);cursor:pointer;',
      'transition:background .15s,color .15s;}',
      '.dbutler-tool:hover{background:var(--dsh-bg-hover);color:var(--dsh-text);}',
      // ── 「＋」与组件画廊 ─────────────────────────────────────────────────
      '.dbutler-add{position:absolute;right:var(--dsh-sp-3,16px);bottom:var(--dsh-sp-3,16px);',
      'display:flex;align-items:center;gap:6px;height:36px;padding:0 15px 0 12px;border-radius:18px;',
      'border:1px solid transparent;background:var(--dsh-accent);color:var(--dsh-accent-fg);',
      'font-family:inherit;font-size:var(--dsh-font-12,12px);font-weight:640;letter-spacing:-.005em;',
      'cursor:pointer;pointer-events:auto;transition:background .15s,color .15s;}',
      '.dbutler-add:hover{background:color-mix(in srgb,var(--dsh-accent) 84%,var(--dsh-text));}',
      '.dbutler-add[aria-expanded="true"]{background:var(--dsh-accent-strong);color:var(--dsh-text);}',
      // 画廊：面比底亮一档，顶上一道 1px 高光；不投影、不毛玻璃（这两样都有全文件断言）。
      '.dbutler-gallery{position:absolute;right:var(--dsh-sp-3,16px);bottom:64px;width:360px;',
      'max-height:calc(100% - 92px);display:flex;flex-direction:column;overflow:hidden;',
      'border-radius:18px;border:1px solid var(--dsh-line-strong);background-color:var(--dsh-bg-card);',
      'background-image:var(--dsh-rim);pointer-events:auto;}',
      '.dbutler-gal-head,.dbutler-panel-head{display:flex;align-items:flex-start;',
      'gap:var(--dsh-sp-1,8px);padding:var(--dsh-sp-3,16px) var(--dsh-sp-3,16px) var(--dsh-sp-2,12px);}',
      '.dbutler-gal-headtext,.dbutler-panel-headtext{flex:1;min-width:0;}',
      '.dbutler-gal-title{font-size:var(--dsh-font-17,17px);font-weight:640;letter-spacing:-.02em;',
      'line-height:1.25;color:var(--dsh-text);}',
      '.dbutler-gal-sub{margin-top:3px;font-size:var(--dsh-font-11,11px);letter-spacing:.02em;',
      'line-height:1.5;color:var(--dsh-text-muted);font-variant-numeric:tabular-nums;}',
      '.dbutler-iconbtn{flex:none;display:grid;place-items:center;width:26px;height:26px;padding:0;',
      'border-radius:8px;border:1px solid transparent;background:transparent;color:var(--dsh-text-muted);',
      'cursor:pointer;transition:background .15s,color .15s;}',
      '.dbutler-iconbtn:hover{background:var(--dsh-fill-2);color:var(--dsh-text);}',
      '.dbutler-gal-search{padding:0 var(--dsh-sp-3,16px) var(--dsh-sp-2,12px);}',
      '.dbutler-gal-field{display:flex;align-items:center;gap:var(--dsh-sp-1,8px);height:34px;',
      'padding:0 10px;border-radius:10px;border:1px solid var(--dsh-line);background:var(--dsh-fill-4);',
      'color:var(--dsh-text-muted);transition:border-color .15s,background .15s;}',
      '.dbutler-gal-field:hover{border-color:var(--dsh-line-strong);}',
      '.dbutler-gal-field:focus-within{border-color:var(--dsh-accent);background:var(--dsh-fill-3);}',
      '.dbutler-gal-input{flex:1;min-width:0;padding:0;border:0;background:transparent;',
      'color:var(--dsh-text);font-family:inherit;font-size:var(--dsh-font-12,12px);line-height:1;}',
      '.dbutler-gal-clear{flex:none;display:grid;place-items:center;width:20px;height:20px;padding:0;',
      'border-radius:6px;border:0;background:transparent;color:var(--dsh-text-muted);cursor:pointer;',
      'transition:background .15s,color .15s;}',
      '.dbutler-gal-clear:hover{background:var(--dsh-fill-2);color:var(--dsh-text);}',
      // 底部 20px 渐隐：滚到底就把 data-fade 摘掉，不靠 JS 算透明度。
      '.dbutler-gal-list{position:relative;flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;',
      'padding:2px 0 8px;}',
      '.dbutler-gal-list::-webkit-scrollbar{width:10px;}',
      '.dbutler-gal-list::-webkit-scrollbar-thumb{border:3px solid transparent;border-radius:10px;',
      'background-clip:content-box;background-color:var(--dsh-line-strong);}',
      '.dbutler-gal-list::after{content:"";position:sticky;bottom:0;display:block;height:20px;',
      'margin-top:-20px;pointer-events:none;opacity:0;transition:opacity .15s;',
      'background:linear-gradient(to top,var(--dsh-bg-card),transparent);}',
      '.dbutler-gal-list[data-fade="1"]::after{opacity:1;}',
      '.dbutler-row{position:relative;display:flex;align-items:center;gap:var(--dsh-sp-2,12px);',
      'min-height:54px;padding:var(--dsh-sp-1,8px) var(--dsh-sp-3,16px);}',
      '.dbutler-row:hover,.dbutler-row:focus-within{background:var(--dsh-fill-4);}',
      '.dbutler-row::after{content:"";position:absolute;left:var(--dsh-sp-3,16px);right:var(--dsh-sp-3,16px);',
      'bottom:0;height:1px;background:var(--dsh-line);}',
      '.dbutler-row:last-of-type::after{display:none;}',
      '.dbutler-row-ico{flex:none;display:grid;place-items:center;width:36px;height:36px;',
      'border-radius:10px;border:1px solid var(--dsh-line);background-color:var(--dsh-fill-3);',
      'background-image:var(--dsh-rim);color:var(--dsh-fg-soft);transition:background-color .15s,color .15s;}',
      '.dbutler-row:hover .dbutler-row-ico{background-color:var(--dsh-fill-2);color:var(--dsh-text);}',
      '.dbutler-row-body{flex:1;min-width:0;}',
      '.dbutler-row-line{display:flex;align-items:center;gap:var(--dsh-sp-1,8px);min-width:0;}',
      '.dbutler-row-name{font-size:var(--dsh-font-13,13px);font-weight:600;letter-spacing:-.005em;',
      'line-height:1.4;color:var(--dsh-text);}',
      '.dbutler-row-desc{margin-top:2px;font-size:var(--dsh-font-12,12px);line-height:1.5;',
      'color:var(--dsh-text-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
      // 款式胶囊刻意不叫 .dbutler-chip：那个名字 445 行已被卡片内的状态小标签占用。
      '.dbutler-stylechip{display:inline-flex;align-items:center;gap:3px;height:20px;padding:0 6px;',
      'border-radius:6px;border:1px solid var(--dsh-line);background:var(--dsh-fill-3);',
      'color:var(--dsh-text-muted);font-family:inherit;font-size:var(--dsh-font-11,11px);font-weight:600;',
      'line-height:1;letter-spacing:.02em;white-space:nowrap;cursor:pointer;',
      'transition:background .15s,color .15s,border-color .15s;}',
      '.dbutler-stylechip:hover{background:var(--dsh-fill-2);border-color:var(--dsh-line-strong);color:var(--dsh-text);}',
      '.dbutler-stylechip:active{transform:scale(.97);}',
      '.dbutler-row-act{position:relative;flex:none;display:flex;align-items:center;justify-content:flex-end;',
      'width:64px;height:26px;}',
      '.dbutler-added{display:inline-flex;align-items:center;gap:4px;font-size:var(--dsh-font-11,11px);',
      'letter-spacing:.02em;color:var(--dsh-text-muted);transition:opacity .15s;}',
      '.dbutler-row:hover .dbutler-added,.dbutler-row:focus-within .dbutler-added{opacity:0;}',
      '.dbutler-remove{position:absolute;right:0;top:50%;transform:translateY(-50%);height:24px;',
      'padding:0 8px;border-radius:6px;border:1px solid transparent;background:transparent;',
      'color:var(--dsh-danger);font-family:inherit;font-size:var(--dsh-font-12,12px);font-weight:600;',
      'cursor:pointer;opacity:0;pointer-events:none;transition:opacity .15s,background .15s;}',
      '.dbutler-row:hover .dbutler-remove,.dbutler-row:focus-within .dbutler-remove{opacity:1;pointer-events:auto;}',
      '.dbutler-remove:hover{background:var(--dsh-danger-soft);}',
      '.dbutler-addbtn{height:26px;padding:0 10px;border-radius:8px;border:1px solid var(--dsh-line-strong);',
      'background:var(--dsh-fill-3);color:var(--dsh-text);font-family:inherit;',
      'font-size:var(--dsh-font-12,12px);font-weight:600;cursor:pointer;',
      'transition:background .15s,color .15s,border-color .15s;}',
      '.dbutler-addbtn:hover{background:color-mix(in srgb,var(--dsh-accent) 16%,transparent);',
      'border-color:var(--dsh-accent);color:var(--dsh-accent);}',
      '.dbutler-addbtn:disabled{opacity:.5;background:var(--dsh-fill-4);border-color:var(--dsh-line);',
      'color:var(--dsh-text-muted);cursor:default;}',
      '.dbutler-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;',
      'padding:32px 28px 34px;text-align:center;}',
      '.dbutler-empty-ico{display:grid;place-items:center;width:40px;height:40px;margin-bottom:var(--dsh-sp-2,12px);',
      'border-radius:50%;border:1px solid var(--dsh-line);background:var(--dsh-fill-3);color:var(--dsh-text-muted);}',
      '.dbutler-empty-title{font-size:var(--dsh-font-13,13px);font-weight:600;color:var(--dsh-text);}',
      '.dbutler-empty-desc{max-width:236px;margin:4px 0 14px;font-size:var(--dsh-font-12,12px);',
      'line-height:1.6;color:var(--dsh-text-muted);}',
      '.dbutler-textbtn{display:inline-flex;align-items:center;gap:4px;height:26px;padding:0 8px;',
      'border-radius:7px;border:1px solid transparent;background:transparent;color:var(--dsh-accent);',
      'font-family:inherit;font-size:var(--dsh-font-12,12px);font-weight:600;cursor:pointer;',
      'transition:background .15s;}',
      '.dbutler-textbtn:hover{background:color-mix(in srgb,var(--dsh-accent) 16%,transparent);}',
      '.dbutler-alladded{display:flex;gap:10px;margin:var(--dsh-sp-1,8px) var(--dsh-sp-3,16px) var(--dsh-sp-2,12px);',
      'padding:var(--dsh-sp-2,12px);border-radius:10px;border:1px solid var(--dsh-line);background:var(--dsh-fill-4);}',
      '.dbutler-alladded-ico{flex:none;margin-top:1px;color:var(--dsh-text-muted);}',
      '.dbutler-alladded-title{font-size:var(--dsh-font-12,12px);font-weight:600;color:var(--dsh-text);}',
      '.dbutler-alladded-desc{margin-top:2px;font-size:var(--dsh-font-11,11px);line-height:1.5;',
      'color:var(--dsh-text-muted);}',
      '.dbutler-gal-foot{display:flex;align-items:center;justify-content:space-between;gap:var(--dsh-sp-2,12px);',
      'padding:var(--dsh-sp-1,8px) var(--dsh-sp-3,16px);border-top:1px solid var(--dsh-line);}',
      '.dbutler-gal-hint{font-size:var(--dsh-font-11,11px);letter-spacing:.03em;color:var(--dsh-text-muted);}',
      // ── 左下角设置键与它自己的面板 ──────────────────────────────────────
      //
      // 不挂在宿主的 settings.section 里：用户要的是「点左下角那颗齿轮就出来」，
      // 而侧边栏现在是常驻隐藏的，走宿主设置页得先把侧边栏打开，绕远了。
      '.dbutler-gear{position:absolute;left:var(--dsh-sp-3,16px);bottom:var(--dsh-sp-3,16px);',
      'display:flex;align-items:center;gap:6px;height:36px;padding:0 13px 0 11px;border-radius:18px;',
      'border:1px solid var(--dsh-line-strong);background-color:var(--dsh-bg-card);',
      'background-image:var(--dsh-rim);color:var(--dsh-text-muted);font-family:inherit;',
      'font-size:var(--dsh-font-12,12px);font-weight:600;letter-spacing:-.005em;cursor:pointer;',
      'pointer-events:auto;transition:background-color .15s,color .15s;}',
      '.dbutler-gear:hover{background-color:var(--dsh-fill-2);color:var(--dsh-text);}',
      '.dbutler-gear[aria-expanded="true"]{color:var(--dsh-text);border-color:var(--dsh-accent);}',
      // 高度上限必须按「齿轮上方还剩多少」算：早前写的是 min(94vh,780px)，
      // 在 763 高的窗口里算出 717px，加 bottom:64px 直接顶到 -18px，标题被切掉一半。
      // overlay 就是可用区（inset:0），所以用百分比算才不会越界。
      '.dbutler-panel{position:absolute;left:var(--dsh-sp-3,16px);bottom:64px;width:360px;',
      'max-height:calc(100% - 80px);display:flex;flex-direction:column;overflow:hidden;',
      'border-radius:18px;border:1px solid var(--dsh-line-strong);background-color:var(--dsh-bg-card);',
      'background-image:var(--dsh-rim);pointer-events:auto;}',
      '.dbutler-panel-body{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;}',
      '.dbutler-panel-body::-webkit-scrollbar{width:10px;}',
      '.dbutler-panel-body::-webkit-scrollbar-thumb{border:3px solid transparent;border-radius:10px;',
      'background-clip:content-box;background-color:var(--dsh-line-strong);}',
      '.dbutler-panel-body::after{content:"";position:sticky;bottom:0;display:block;height:20px;',
      'margin-top:-20px;pointer-events:none;opacity:0;transition:opacity .15s;',
      'background:linear-gradient(to top,var(--dsh-bg-card),transparent);}',
      '.dbutler-panel-body[data-fade="1"]::after{opacity:1;}',
      '.dbutler-panel-title{font-size:var(--dsh-font-17,17px);font-weight:640;letter-spacing:-.02em;',
      'line-height:1.25;color:var(--dsh-text);}',
      '.dbutler-panel-lead{margin-top:3px;font-size:var(--dsh-font-11,11px);letter-spacing:.02em;',
      'line-height:1.5;color:var(--dsh-text-muted);}',
      '.dbutler-panel-section{padding:var(--dsh-sp-2,12px) var(--dsh-sp-3,16px) var(--dsh-sp-3,16px);}',
      '.dbutler-panel-section + .dbutler-panel-section{border-top:1px solid var(--dsh-line);}',
      '.dbutler-panel-sectiontitle{display:flex;align-items:center;justify-content:space-between;',
      'gap:var(--dsh-sp-1,8px);margin-bottom:var(--dsh-sp-2,12px);font-size:var(--dsh-font-11,11px);',
      'font-weight:600;letter-spacing:.06em;color:var(--dsh-text-muted);}',
      '.dbutler-panel-row{display:flex;align-items:center;gap:var(--dsh-sp-2,12px);',
      'justify-content:space-between;min-height:32px;}',
      '.dbutler-panel-row + .dbutler-panel-row{margin-top:var(--dsh-sp-1,8px);}',
      '.dbutler-panel-label{font-size:var(--dsh-font-12,12px);letter-spacing:.01em;',
      'color:var(--dsh-fg-soft);}',
      '.dbutler-panel-k{display:flex;flex-direction:column;gap:3px;min-width:0;}',
      // 原生 select：不自己造下拉（键盘、输入法、长列表都由系统管），只把它画到和面板同一套
      // 档位上。禁用态靠虚线边框而不是降透明 —— 降透明会让文字掉到读不清。
      '.dbutler-panel-select{flex:1;min-width:0;max-width:196px;height:32px;padding:0 8px;',
      'border-radius:8px;border:1px solid var(--dsh-line);background:var(--dsh-fill-3);',
      'color:var(--dsh-text);font-family:inherit;font-size:var(--dsh-font-12,12px);',
      'transition:background .15s,border-color .15s;}',
      '.dbutler-panel-select:hover:not(:disabled){background:var(--dsh-fill-2);border-color:var(--dsh-line-strong);}',
      '.dbutler-panel-select:disabled{border-style:dashed;border-color:var(--dsh-line);',
      'background:var(--dsh-fill-4);color:var(--dsh-text-muted);}',
      // 提示行：左边图标固定不缩，右边动作键可以跟一行提示并排。
      '.dbutler-hint{display:flex;align-items:flex-start;gap:6px;margin-top:var(--dsh-sp-2,12px);',
      'padding:0 2px;font-size:var(--dsh-font-11,11px);line-height:1.6;color:var(--dsh-text-muted);}',
      '.dbutler-hint-ico{flex:none;margin-top:2px;}',
      '.dbutler-hint[data-tone="error"]{color:var(--dsh-fg-soft);}',
      '.dbutler-hint[data-tone="error"] .dbutler-hint-ico{color:var(--dsh-danger);}',
      '.dbutler-hint-act{flex:none;align-self:center;height:22px;padding:0 7px;border-radius:6px;',
      'border:1px solid var(--dsh-line-strong);background:var(--dsh-fill-3);color:var(--dsh-text-muted);',
      'font-family:inherit;font-size:var(--dsh-font-11,11px);font-weight:600;cursor:pointer;',
      'transition:background .15s,color .15s,border-color .15s;}',
      '.dbutler-hint-act:hover:not(:disabled){background:var(--dsh-fill-2);border-color:var(--dsh-accent);',
      'color:var(--dsh-accent);}',
      '.dbutler-hint-act:disabled{opacity:.55;cursor:default;}',
      // 保存条：只有真改过才亮，改没改是算出来的（draft 与已存值逐字段比），不是记一个 flag。
      '.dbutler-savebar{display:flex;align-items:center;gap:var(--dsh-sp-2,12px);',
      'margin-top:14px;padding-top:var(--dsh-sp-2,12px);border-top:1px solid var(--dsh-line);}',
      '.dbutler-savestatus{flex:1;min-width:0;font-size:var(--dsh-font-11,11px);line-height:1.6;',
      'color:var(--dsh-text-muted);}',
      '.dbutler-savestatus[data-dirty="true"]{color:var(--dsh-fg-soft);}',
      '.dbutler-savestatus b{font-weight:600;color:var(--dsh-text);}',
      '.dbutler-btn-primary{flex:none;height:30px;padding:0 13px;border-radius:8px;',
      'border:1px solid transparent;background:var(--dsh-accent);color:var(--dsh-accent-fg);',
      'font-family:inherit;font-size:var(--dsh-font-12,12px);font-weight:640;cursor:pointer;',
      'transition:background .15s,color .15s,border-color .15s;}',
      '.dbutler-btn-primary:hover:not(:disabled){',
      'background:color-mix(in srgb,var(--dsh-accent) 84%,var(--dsh-text));}',
      '.dbutler-btn-primary:disabled{background:var(--dsh-fill-3);color:var(--dsh-text-muted);cursor:default;}',
      '.dbutler-btn-primary[data-saved="true"]{background:var(--dsh-fill-3);color:var(--dsh-text);}',
      // 灯柱：说明跟着标题左缩进，六根柱子只是「这个开关打开后长什么样」的暗示，
      // 不读真实电平（真电平是灯柱自己那 96px 条在画）。
      '.dbutler-lampline{display:flex;align-items:center;justify-content:space-between;',
      'gap:var(--dsh-sp-2,12px);}',
      '.dbutler-lampline-label{display:flex;align-items:center;gap:var(--dsh-sp-1,8px);',
      'font-size:var(--dsh-font-13,13px);font-weight:600;color:var(--dsh-text);}',
      '.dbutler-lampline-label .dbutler-icon{color:var(--dsh-text-muted);}',
      '.dbutler-lampedesc{margin-top:3px;padding-left:23px;font-size:var(--dsh-font-11,11px);',
      'line-height:1.6;color:var(--dsh-text-muted);text-wrap:pretty;}',
      '.dbutler-meter{display:flex;align-items:flex-end;gap:3px;height:20px;',
      'margin:var(--dsh-sp-2,12px) 0 0 23px;}',
      '.dbutler-meter span{width:3px;border-radius:2px;background:var(--dsh-text-muted);opacity:.45;}',
      '.dbutler-meter[data-on="true"] span{opacity:.9;}',
      // 组件开关行：整行可点区域比开关本身大，鼠标不用瞄。
      '.dbutler-wlist{display:flex;flex-direction:column;}',
      '.dbutler-wrow{display:flex;align-items:center;justify-content:space-between;',
      'gap:var(--dsh-sp-2,12px);min-height:34px;padding:4px var(--dsh-sp-1,8px);',
      'margin:0 calc(var(--dsh-sp-1,8px) * -1);border-radius:8px;border:0;background:transparent;',
      'color:var(--dsh-text);font-family:inherit;text-align:left;cursor:pointer;',
      'transition:background .15s;}',
      '.dbutler-wrow:hover{background:var(--dsh-fill-4);}',
      '.dbutler-wrow-name{font-size:var(--dsh-font-13,13px);font-weight:550;}',
      '.dbutler-wrow[data-on="false"] .dbutler-wrow-name{color:var(--dsh-text-muted);}',
      // 页脚两危险操作：先露一行，点下去原地变成「问一句 + 取消/确定」，不弹宿主 confirm
      // （宿主那个是原生对话框，会把整个窗口冻住，而且样式完全不受这条路管）。
      '.dbutler-panel-foot{flex:none;padding:var(--dsh-sp-2,12px) var(--dsh-sp-3,16px) 14px;',
      'border-top:1px solid var(--dsh-line);}',
      '.dbutler-footgrid{display:grid;grid-template-columns:1fr 1fr;gap:var(--dsh-sp-1,8px);}',
      '.dbutler-btn-ghost{display:flex;align-items:center;justify-content:center;gap:6px;height:30px;',
      'padding:0 10px;border-radius:8px;border:1px solid var(--dsh-line);background:var(--dsh-fill-4);',
      'color:var(--dsh-fg-soft);font-family:inherit;font-size:var(--dsh-font-12,12px);font-weight:600;',
      'cursor:pointer;transition:background .15s,color .15s,border-color .15s;}',
      '.dbutler-btn-ghost:hover:not(:disabled){background:var(--dsh-fill-2);color:var(--dsh-text);',
      'border-color:var(--dsh-line-strong);}',
      '.dbutler-btn-ghost:disabled{opacity:.45;cursor:default;}',
      '.dbutler-btn-ghost[data-danger="true"]:hover:not(:disabled){color:var(--dsh-danger);',
      'background:var(--dsh-danger-soft);border-color:var(--dsh-danger);}',
      '.dbutler-confirm{display:flex;align-items:center;gap:var(--dsh-sp-2,12px);}',
      '.dbutler-confirm-q{flex:1;min-width:0;font-size:var(--dsh-font-12,12px);font-weight:600;',
      'line-height:1.4;color:var(--dsh-text);}',
      '.dbutler-confirm-acts{flex:none;display:flex;gap:6px;}',
      '.dbutler-btn-danger{height:30px;padding:0 11px;border-radius:8px;border:1px solid transparent;',
      'background:var(--dsh-danger);color:var(--dsh-bg-base);font-family:inherit;',
      'font-size:var(--dsh-font-12,12px);font-weight:640;cursor:pointer;transition:background .15s;}',
      '.dbutler-btn-danger:hover{background:color-mix(in srgb,var(--dsh-danger) 84%,var(--dsh-text));}',
      '.dbutler-btn-danger:disabled{background:var(--dsh-fill-3);color:var(--dsh-text-muted);cursor:default;}',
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
      // 开关是「两处共用」的：DOM 面板里的 buildSwitch 与 React 设置页里的 settings.section
      // 都用 .dbw-switch。后者渲染在宿主 slot 里、不在 .dbutler-root 作用域内，拿不到
      // --dsh-* 那层别名，所以这里一律直接消费 --dsw-*。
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
      '.dbw-switch:focus-visible,.dbw-btn:focus-visible,.dbw-seal-btn:focus-visible',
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
      // 鲸鱼：宽度按 Japlos 那颗语音识别球的实际直径同比换算 —— 截图里球 218px / 窗口 1911px
      // = 11.4%，本机窗口 1280 → 146px（取整到偶数，缩放时边缘不抖）。颜色只由 currentColor
      // 传下来，宿主切明暗时自动跟着变蓝或变深。
      '.dbw-whale{display:block;width:146px;height:auto;color:var(--dsw-alias-state-business-primary,#76e1f2);',
      'shape-rendering:crispEdges;transform-origin:50% 50%;}',
      // 呼吸：球在 Japlos 里是活的（说话时放大、静下来缓回来），这里用最轻的一档——
      // 只动缩放与透明度，不动位置，所以不会推开旁边的字。
      '@keyframes dbw-breathe{0%,100%{transform:scale(1);opacity:.92;}50%{transform:scale(1.05);opacity:1;}}',
      '.dbw-whale{animation:dbw-breathe 3.6s ease-in-out infinite;}',
      '.dbw-icon{display:block;flex:none;color:currentColor;}',
    ].join('')

    let root = null
    let overlay = null
    // 灯柱细条与快捷操作那一排按钮都不在 overlay 里、也不属于任何一张卡：
    // 它们是界面底板的一部分，跟着 enabled 走，不跟拖拽走。
    let strip = null
    let tools = null
    let cards = new Map()
    let bodies = new Map()
    let frame = 0
    let observer = null
    let source = null
    let clockFrame = 0
    let clockSecond = -1
    let clockRefs = null
    let notesTimer = 0

    // 各卡的数据状态。phase: idle | loading | ready | error
    // 同一类型被用户加出第二张卡时，它们共享同一份数据（一次拉取，多处显示）——
    // 桥端点本来就是幂等的只读快照，没必要为每张卡各拉一遍。
    // `at` 是进入 loading 的时刻。每个 refresh 用 `phase === 'loading'` 当互斥锁，
    // 只看相位的话一次没回来的请求会把锁永久占住；`at` 让锁自己有寿命。
    const boardState = { phase: 'idle', error: '', data: null, at: 0 }
    const policyState = { phase: 'idle', error: '', data: null, at: 0 }
    const auditState = { phase: 'idle', error: '', data: null, at: 0 }
    const dashboardState = { phase: 'idle', error: '', data: null, at: 0 }
    const rateState = { phase: 'idle', error: '', data: null, at: 0 }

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
    const settingsState = { phase: 'idle', error: '', data: null }
    const eventState = { phase: 'idle', error: '' }

    // 管家自己的偏好（目前只有「默认模型 + 思考档位」）。它不在 localStorage 里，
    // 而是宿主侧 settings.json —— 因为真正要它的是 src/session/launcher.js 建子会话那一刻，
    // 那时代码在宿主进程里，读不到浏览器的 localStorage。
    let settingsPick = { provider: '', model: '', reasoningEffort: '' }
    let panelOpen = false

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

    // 时钟的款式选择器与「时钟/便签」合并成一个下拉：四个选项比两个下拉清楚，
    // 且 mode 仍单独存（用例⑬ 断言迁档后 clock.mode 保留）。
    function clockChoice(spec) {
      if (typeOfSpec(spec) !== 'clock') return ''
      if (spec.mode === 'notes') return 'notes'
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

    function errorText(state) {
      return '数据源未接入：' + (state.error || '未知原因')
    }

    // ── 卡一：工单看板 ───────────────────────────────────────────────────

    async function refreshBoard() {
      if (isLoading(boardState)) return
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

    function boardItem(item) {
      const wrap = node('div', 'dbutler-item')
      const dot = node('span', 'dbutler-dot')
      const attention = textOf(item.attention)
      if (attention === 'blocked' || attention === 'done' || attention === 'running') {
        dot.dataset.attention = attention
      }
      // 状态分层（照 Japlos §17 的「任务/日程/日历/闹钟」与「已接收/已保存/已完成」）：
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

      wrap.appendChild(main)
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
        const active = workOrders.filter((item) => item && item.archived !== true)
        const archived = workOrders.filter((item) => item && item.archived === true)
        const list = node('div', 'dbutler-list')
        if (active.length === 0) {
          if (degraded !== null) {
            body.appendChild(mutedLine('未读到工单，且工单目录存在读取失败（见下方提示）'))
          } else {
            body.appendChild(mutedLine('工单目录里没有单'))
          }
        } else {
          for (const item of active) list.appendChild(boardItem(item))
          body.appendChild(list)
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
      renderAllOfType('policy')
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
      renderAllOfType('policy')
      // 工单卡底部要显示「谁判断 / 谁执行」；刚拿到或丢掉了策略结果都得跟着刷一次。
      renderAllOfType('board')
    }

    function modelText(model) {
      const value = textOf(model)
      if (value === 'inherited') return '继承宿主（具体模型不可得）'
      if (value === 'lightest') return '最轻量档'
      return value || '未知'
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

    // ── 时钟四款 ─────────────────────────────────────────────────────────
    //
    // 形状与材质照苹果小组件（本机 chronod / Assets.car 取证）：
    // 盘面是**真超椭圆** |x/a|^n + |y/b|^n = 1（n=2.7），不是 border-radius；
    // 表面比卡片底亮一档（叠一层极短的 178° 渐变）；抬升只靠「1px 高光描边 +
    // 亮度阶梯」—— 本文件全局不用任何外投影、任何模糊。
    // 颜色一律走 --dsh-*（.dbutler-root 已把它们映射到宿主的 --dsw-*），
    // 宿主切明暗时变量自己变，这里不写任何明暗分支。

    const SVG_NS = 'http://www.w3.org/2000/svg'
    const SQUIRCLE_N = 2.7
    const SQUIRCLE_STEPS = 10
    // 苹果实测：组件圆角 20pt / 内容区 164pt ≈ 12.2%；盘面按这个比例取半径。
    // 单一坐标系：viewBox 100×100，盘面直径 = 短边的 88%，圆角半径 12.2（≈20pt/164pt）。
    const DIAL_SIZE = 100
    const DIAL_RADIUS = 12.2
    const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
    let clockSeq = 0

    function svgEl(tag, className) {
      const el = document.createElementNS(SVG_NS, tag)
      if (className) el.setAttribute('class', className)
      return el
    }

    // 超椭圆逐点采样：四个角各 steps 段 + 四条边的切点，共约 45 个点，
    // 拼成一条 path —— `clip-path:path()` 与 SVG <path> 共用同一套坐标，
    // 所以盘面、内缩 1px 的高光描边是同一条曲线，不会出现「描边比盘面圆一点」。
    function squirclePath(w, h, r, n, steps) {
      const power = 2 / n
      const points = []
      const push = (x, y) => {
        const px = Math.round(x * 100) / 100
        const py = Math.round(y * 100) / 100
        const last = points[points.length - 1]
        if (last && last[0] === px && last[1] === py) return
        points.push([px, py])
      }
      const corner = (cx, cy, sx, sy, from, to) => {
        for (let step = 0; step <= steps; step += 1) {
          const angle = from + ((to - from) * step) / steps
          const cos = Math.cos(angle)
          const sin = Math.sin(angle)
          push(
            cx + sx * r * Math.sign(cos) * Math.pow(Math.abs(cos), power),
            cy + sy * r * Math.sign(sin) * Math.pow(Math.abs(sin), power)
          )
        }
      }
      const quarter = Math.PI / 2
      const radius = Math.min(r, Math.min(w, h) / 2)
      push(radius, 0)
      corner(w - radius, radius, 1, -1, quarter, 0)
      push(w, h - radius)
      corner(w - radius, h - radius, 1, 1, 0, quarter)
      push(radius, h)
      corner(radius, h - radius, -1, 1, quarter, 0)
      push(0, radius)
      corner(radius, radius, -1, -1, 0, quarter)
      let d = 'M' + points[0][0] + ' ' + points[0][1]
      for (let index = 1; index < points.length; index += 1) {
        d += 'L' + points[index][0] + ' ' + points[index][1]
      }
      return d + 'Z'
    }

    // ── 指针款：超椭圆盘面 + 60 根刻度 + 三根针 + 轴心 + 日期 ──────────────
    // 刻度环照苹果 face-grey-circle：12 个整点位放长刻度（更长更亮），
    // 其余 48 个位置放分钟短线 —— 合计 60 个位置，不是 12 个。
    function analogFace() {
      const face = node('div', 'dbw-face dbw-analog')
      const wrap = node('div', 'dbw-dial-wrap')
      const svg = svgEl('svg', 'dbw-dial-svg')
      svg.setAttribute('viewBox', '0 0 ' + DIAL_SIZE + ' ' + DIAL_SIZE)
      svg.setAttribute('aria-hidden', 'true')

      const dialPath = squirclePath(DIAL_SIZE, DIAL_SIZE, DIAL_RADIUS, SQUIRCLE_N, SQUIRCLE_STEPS)
      const dial = svgEl('path', 'dbw-dial')
      dial.setAttribute('d', dialPath)
      svg.appendChild(dial)

      // 渐变 id 必须每张卡唯一：同页两张指针卡共用一个 id 会互相改色。
      clockSeq += 1
      const shadeId = 'dbw-shade-' + clockSeq
      const rimId = 'dbw-rim-' + clockSeq
      const defs = svgEl('defs')
      // 表面渐变：极短的一档，顶部比底亮一点（照原型的 178° 表面色）。
      const shadeGrad = svgEl('linearGradient')
      shadeGrad.setAttribute('id', shadeId)
      shadeGrad.setAttribute('x1', '0')
      shadeGrad.setAttribute('y1', '0')
      shadeGrad.setAttribute('x2', '0')
      shadeGrad.setAttribute('y2', '1')
      for (const band of [[0, '.085'], [0.42, '.02'], [1, '0']]) {
        const stop = svgEl('stop')
        stop.setAttribute('offset', String(band[0]))
        stop.setAttribute('style', 'stop-color:var(--dsh-text);stop-opacity:' + band[1])
        shadeGrad.appendChild(stop)
      }
      defs.appendChild(shadeGrad)
      // 1px 高光描边的竖直渐变：顶亮 / 腰中性 / 底暗（苹果实测的高光边方向）。
      const rimGrad = svgEl('linearGradient')
      rimGrad.setAttribute('id', rimId)
      rimGrad.setAttribute('x1', '0')
      rimGrad.setAttribute('y1', '0')
      rimGrad.setAttribute('x2', '0')
      rimGrad.setAttribute('y2', '1')
      for (const band of [[0, '.34'], [0.52, '.11'], [1, '.045']]) {
        const stop = svgEl('stop')
        stop.setAttribute('offset', String(band[0]))
        stop.setAttribute('style', 'stop-color:var(--dsh-text);stop-opacity:' + band[1])
        rimGrad.appendChild(stop)
      }
      defs.appendChild(rimGrad)
      svg.appendChild(defs)
      const shade = svgEl('path', 'dbw-shade')
      shade.setAttribute('d', dialPath)
      shade.setAttribute('fill', 'url(#' + shadeId + ')')
      svg.appendChild(shade)

      // 1px 高光描边：同一条曲线内缩 1 个单位，再 translate(.5 .5) 让线心落在像素上；
      // non-scaling-stroke 保证卡片缩放时它永远是 1px。
      const rim = svgEl('path', 'dbw-rim')
      rim.setAttribute('d', squirclePath(DIAL_SIZE - 1, DIAL_SIZE - 1, Math.max(DIAL_RADIUS - 0.5, 1), SQUIRCLE_N, SQUIRCLE_STEPS))
      rim.setAttribute('transform', 'translate(.5 .5)')
      rim.setAttribute('stroke', 'url(#' + rimId + ')')
      svg.appendChild(rim)

      const center = DIAL_SIZE / 2
      for (let tick = 0; tick < 60; tick += 1) {
        const major = tick % 5 === 0
        const angle = (tick * 6 * Math.PI) / 180
        const outer = major ? 47.2 : 47.9
        const inner = major ? 43.8 : 46.4
        const line = svgEl('line', major ? 'dbw-tick-major' : 'dbw-tick-minor')
        line.setAttribute('x1', String(Math.round((center + inner * Math.sin(angle)) * 100) / 100))
        line.setAttribute('y1', String(Math.round((center - inner * Math.cos(angle)) * 100) / 100))
        line.setAttribute('x2', String(Math.round((center + outer * Math.sin(angle)) * 100) / 100))
        line.setAttribute('y2', String(Math.round((center - outer * Math.cos(angle)) * 100) / 100))
        svg.appendChild(line)
      }

      // 三根针：时针短粗（2.6）、分针细（1.55）、秒针最细且走 systemOrange。
      // 长度与粗细按原型比例（100 坐标系 ×2），角度每秒重算。
      const handLine = (className, back, tip) => {
        const line = svgEl('line', className)
        line.setAttribute('x1', String(center))
        line.setAttribute('y1', String(center + back))
        line.setAttribute('x2', String(center))
        line.setAttribute('y2', String(center - tip))
        svg.appendChild(line)
        return line
      }
      const hourHand = handLine('dbw-hand-hour', 4.5, 23)
      const minHand = handLine('dbw-hand-min', 3, 34.5)
      const secHand = handLine('dbw-hand-sec', 7.5, 38.5)

      const hubRing = svgEl('circle', 'dbw-hub-ring')
      hubRing.setAttribute('cx', String(center))
      hubRing.setAttribute('cy', String(center))
      hubRing.setAttribute('r', '3.1')
      svg.appendChild(hubRing)
      const hub = svgEl('circle', 'dbw-hub')
      hub.setAttribute('cx', String(center))
      hub.setAttribute('cy', String(center))
      hub.setAttribute('r', '1.55')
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

    // ── 便签模式：textarea 铺满、透明底、聚焦 1px 内描边、右下字数 ─────────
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
      if (style === 'notes') return noteFace()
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

    // 数字 / 电子 / 便签：只在秒变时更新（内部再按 key 去重，连秒变都省一半）。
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


    // ── 便签（独立组件，与时钟卡的便签模式共用同一份本地存储）────────────────
    // 便签卡与时钟卡的便签模式是同一份东西（同样的 textarea、同样的 300ms 落盘、
    // 同样的字数），所以只留一个 noteFace()，这里只负责挂到卡身里。
    function renderNotesBody(spec) {
      const body = bodies.get(bodyKeyOf(spec, 'notes'))
      if (!body) return
      if (body.dataset.mode === 'notes') return
      body.dataset.mode = 'notes'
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
      if (rateState.phase !== 'ready') return
      const runs = rateState.data && Array.isArray(rateState.data.runs) ? rateState.data.runs : []
      // 没有任务跑的时候整条细条不显示：空着的灯柱只会让人以为坏了。
      if (runs.length === 0) return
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
      if (activeChanged) renderToolRow()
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
      renderToolRow()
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
      renderToolRow()
      pumpVoiceObserved()
    }

    // ── 快捷操作：一排小按钮，不是看板 ──────────────────────────────────
    //
    // 用户要的是「按一下就能做」，不是「打开一个卡片看有哪些能做」。所以这四个动作
    // 直接贴在「＋ 小组件」左边，永远可见、不用先加组件。「占满窗口」那颗删了 ——
    // 侧边栏现在是常驻隐藏，没有窗口可占。
    function renderToolRow() {
      if (!tools) return
      tools.textContent = ''
      const add = (label, hint, run) => {
        const button = node('button', 'dbutler-tool', label)
        button.type = 'button'
        button.title = hint
        button.addEventListener('click', run)
        tools.appendChild(button)
      }

      add('刷新', '工单、审计、仪表盘各拉一次最新快照', () => {
        refreshBoard()
        refreshAudit()
        refreshDashboard()
        refreshRate()
      })
      // 观察模式下 `active` 的含义已经不是「我在录音」，而是「我正跟着官方的录音」，
      // 所以文案按「跟随中」说；它还没接过手时退回「麦克风」，用户一看就知道没在跟。
      add(voice.observer && voice.active ? '跟随中' : '麦克风', '灯柱跟随官方语音输入的拾音电平', () => { startVoice() })
      add('重置布局', '把常驻卡与所有小组件的位置尺寸恢复出厂值', () => { resetLayout() })
      add('清空便签', '只清本机存的那段文字，不动任何工单', () => {
        saveNotes('')
        // 便签可能同时出现在「便签组件」和「时钟卡的便签款」上，两处都要重画 ——
        // 无参调 renderNotesBody() 只会落回 key 'notes'，那张卡被关着时等于什么也没刷。
        renderAllOfType('notes')
        renderAllOfType('clock')
        announce('便签已清空')
      })
    }

    // ── SSE：事件只做失效通知，数据一律回 POST 拉 ─────────────────────────

    function updateEventBadge() {
      const badge = document.querySelector('#' + ROOT_ID + ' [data-event-badge]')
      if (!badge) return
      if (eventState.phase === 'down') badge.textContent = '事件通道断开，改用手动刷新'
      else badge.textContent = ''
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

    // 卡头里有下拉与按钮：在它们身上按下时不能进拖拽逻辑，否则 mousedown 被
    // preventDefault 吃掉，下拉根本展不开（实测过：点款式下拉没反应，存档里始终没有 style 键）。
    function isInteractiveTarget(target) {
      if (!target || typeof target.closest !== 'function') return false
      return target.closest('select,button,input,textarea,a,[contenteditable="true"]') !== null
    }

    function attachDrag(card, handle, spec) {
      handle.addEventListener('mousedown', (event) => {
        if (event.button !== 0) return
        if (isInteractiveTarget(event.target)) return
        event.preventDefault()
        const startX = event.clientX
        const startY = event.clientY
        const ox0 = spec.ox
        const oy0 = spec.oy
        const move = (moveEvent) => {
          const dx = moveEvent.clientX - startX
          const dy = moveEvent.clientY - startY
          if (spec.anchor === 'tr' || spec.anchor === 'br') spec.ox = Math.max(0, ox0 - dx)
          else spec.ox = Math.max(0, ox0 + dx)
          if (spec.anchor === 'bl' || spec.anchor === 'br') spec.oy = Math.max(0, oy0 - dy)
          else spec.oy = Math.max(0, oy0 + dy)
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

    function buildCard(spec) {
      const type = typeOfSpec(spec)
      const entry = WIDGET_TYPES[type] || WIDGET_TYPES.board
      const card = node('div', 'dbutler-card')
      card.dataset.key = spec.key
      card.dataset.type = type
      if (type === 'clock') card.dataset.mode = spec.mode === 'notes' ? 'notes' : 'clock'
      if (spec.style) card.dataset.style = spec.style

      const head = node('div', 'dbutler-head')
      head.appendChild(svgIcon(entry.icon))
      head.appendChild(node('span', 'dbutler-title', titleOfSpec(spec)))
      head.appendChild(node('span', 'dbutler-grow'))

      // 款式切换：只有注册表里声明了 styles 的类型才有；其它类型这块完全不出现。
      const styles = stylesOf(spec)
      if (styles) {
        const select = node('select', 'dbutler-select')
        const choices = type === 'clock'
          ? [['digital', STYLE_LABELS.digital], ['analog', STYLE_LABELS.analog],
            ['electronic', STYLE_LABELS.electronic], ['notes', '便签']]
          : styles.map((value) => [value, STYLE_LABELS[value] || value])
        const current = type === 'clock' ? clockChoice(spec) : (styles.includes(spec.style) ? spec.style : styles[0])
        for (const [value, label] of choices) {
          const option = document.createElement('option')
          option.value = value
          option.textContent = label
          if (current === value) option.selected = true
          select.appendChild(option)
        }
        select.addEventListener('change', () => {
          if (type === 'clock' && select.value === 'notes') {
            spec.mode = 'notes'
          } else {
            if (type === 'clock') spec.mode = 'clock'
            spec.style = select.value
          }
          card.dataset.mode = spec.mode === 'notes' ? 'notes' : 'clock'
          card.dataset.style = spec.style || ''
          persist()
          renderBody(spec)
        })
        head.appendChild(select)
      }

      // 动作区：鼠标悬停或键盘聚焦时出现。刷新只在有数据源的组件上出现。
      const actions = node('div', 'dbutler-actions')
      if (sourceOf(spec)) {
        // 动作用的类名必须与关闭键分开：两者样式一样，但结构上要能分别定位，
        // 否则 querySelector('.dbutler-close') 命中的永远是刷新键，× 点不到。
        const refresh = node('button', 'dbutler-act')
        refresh.type = 'button'
        refresh.title = '刷新'
        refresh.setAttribute('aria-label', '刷新')
        refresh.appendChild(svgIcon('refresh', 13))
        refresh.addEventListener('click', () => { refreshSource(sourceOf(spec)) })
        actions.appendChild(refresh)
        if (sourceOf(spec) === 'board') {
          const badge = node('span', 'dbutler-muted')
          badge.dataset.eventBadge = '1'
          // 角标重启后要还原「当时就是断的」，否则会短暂显示成健康状态。
          if (eventState.phase === 'down') badge.textContent = '事件通道断开'
          head.appendChild(badge)
        }
      }
      const close = node('button', 'dbutler-close')
      close.type = 'button'
      close.title = '关掉这个小组件'
      close.setAttribute('aria-label', '关掉' + titleOfSpec(spec))
      close.appendChild(svgIcon('close', 13))
      close.addEventListener('click', () => { removeWidget(spec.key) })
      actions.appendChild(close)
      head.appendChild(actions)

      const body = node('div', 'dbutler-body')
      body.dataset.body = '1'
      // 时钟（含它的便签模式）与便签卡要当尺寸容器：里面所有尺寸都是 cqmin/cqw，
      // 没有 container-type 的话卡缩小内容不会跟着缩，会溢出。
      if (type === 'clock') body.dataset.chrome = 'clock'
      else if (type === 'notes') body.dataset.chrome = 'note'

      const handle = node('div', 'dbutler-resize')

      card.appendChild(head)
      card.appendChild(body)
      card.appendChild(handle)

      attachDrag(card, head, spec)
      attachResize(card, handle, spec)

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
      // 一律把 spec 传下去：同一个类型可以开两张卡（第二张存在 state.extra 里），
      // 不传 spec 会退回默认 key、两张卡画到同一格。
      if (type === 'board') { renderBoard(spec); return }
      if (type === 'audit') { renderAudit(spec); return }
      if (type === 'clock') { renderClockBody(new Date(), spec); return }
      if (type === 'dashboard') { renderDashboard(spec); return }
      if (type === 'notes') { renderNotesBody(spec); return }
      if (type === 'external') { renderExternal(spec); return }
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
    // 底部底板占的竖向空间（齿轮/快捷键/「＋」都是 bottom:16、高 28）＝ 28 + 12 留白。
    const CHROME_FOOTPRINT = 40

    // 纯函数：给定窗口尺寸、输入区矩形、卡片规格，算出卡片左上角坐标。
    // 不读 DOM、不改 spec、不写 style —— 这样才能在 node 里逐值验（见 scripts/verify/）。
    //
    // 旧算法（不相交时必须逐值一致）：
    //   left = ox                    | width  - ox - w
    //   top  = oy                    | height - oy - h
    // 新算法在其后加一步「躲开输入区」，只在矩形真的相交时改 top。
    function placeCard(viewport, composer, spec) {
      const width = viewport.w
      const height = viewport.h
      let left = spec.ox
      let top = spec.oy
      if (spec.anchor === 'tr' || spec.anchor === 'br') left = width - spec.ox - spec.w
      if (spec.anchor === 'bl' || spec.anchor === 'br') top = height - spec.oy - spec.h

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

    // 取宿主输入区矩形，换算成**相对 overlay** 的坐标。
    // 类名是 CSS Module 哈希前缀 + 语义后缀，只能按后缀匹配。
    // 必须换算：overlay 铺在 _centerCol 上（左边界不是 0），而 placeCard 算的是 overlay 内坐标。
    function measureComposer(box) {
      // 量的是「看得见的输入框」，不是它外面那些容器。踩过两次：
      //   1. `_composerSeat` 是通栏容器（宽 1721px），把两侧空白也算成禁压区；
      //   2. `_composerStack` 在 hero 态把上面那行「探索未至之境」也包进来了
      //      （实测 y245–519，而输入框卡只有 y373–487），看板在右上角明明挡不着输入框，
      //      却被判成压住、整块被推走。
      // 所以从 contenteditable 本体往上找到「输入框那一张卡」为止：高度不超过输入框的
      // 3 倍就停（含底部那排按钮），拿不到才退回旧的两个容器。
      const rect = composerRect()
      if (!rect) return null
      return {
        top: rect.top - box.top,
        bottom: rect.bottom - box.top,
        left: rect.left - box.left,
        right: rect.right - box.left
      }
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

    /** 卡片的可用视口：底部那排底板（齿轮 / 快捷按钮 / ＋ 小组件）的高度先扣掉。 */
    function layoutViewport() {
      // 底板是常驻的，会盖住贴底的卡。它的高度由 CHROME_FOOTPRINT 占掉：不是改 placeCard
      // （它是纯函数、有 22 条断言钉着），而是把可用高度缩小一档再交给它 —— 贴底的卡
      // 自然上移到那排按钮之上。
      return { w: overlay.clientWidth, h: Math.max(MIN_H, overlay.clientHeight - CHROME_FOOTPRINT) }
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
      applyCardRect(card, computeCard(layoutViewport(), measureComposer(overlay.getBoundingClientRect()), spec))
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
      return out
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
      announce('已关掉「' + titleOfSpec(spec) + '」，点「＋」可以加回来')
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
          return { anchor: 'tl', ox: spot.left, oy: spot.top, w, h, shrunk: scale < 1 }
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
      // 同类型已经有一张开着，就不再新建第二张 —— 用户点的是「加这个组件」，
      // 不是「再来一份一模一样的数据」。界面上已经有的，说了也不再加。
      const already = visibleSpecs().find((item) => typeOfSpec(item) === type)
      if (already) {
        announce('「' + entry.title + '」已经在界面上了')
        return
      }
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
        style: entry.styles ? entry.styles[0] : '',
        mode: 'clock'
      }
      state.hidden = state.hidden.filter((item) => item !== key)
      state.extra.push(spec)
      persist()
      render()
      announce('已加上「' + entry.title + '」' + (spot.shrunk ? '（屏幕有点满，缩小了一档才放进来）' : ''))
    }

    function resetLayout() {
      const base = defaults()
      state.widgets = base.widgets
      state.extra = []
      state.hidden = []
      persist()
      render()
      announce('布局已恢复默认')
    }

    // 清掉宿主自己的界面壳：侧边栏、拖拽把手、首页标题组、预览版角标、工作区/模式这两个
    // 下拉。用户要的是「主页只留鲸鱼」，所以这不是开关，是常驻状态 —— 只有整个管家界面
    // 关掉（或插件卸载）时才还原。
    //
    // 可逆性靠**先记原值再改**：每一项都记下改之前的 inline 值（哪怕是空串），
    // 还原时逐项写回，不删 className、不猜宿主本来是什么。
    const framePatches = new Map()

    // 侧边栏与骨架：除骨架轨道外的元素直接不显示。
    //
    // 骨架轨道（`_frame` 的 gridTemplateColumns）**不在这里**，见 frameColumnsFor()：
    // 宿主不同版本的轨道与定位方式不同，写死会把主内容整列压塌（真机事故）。
    const CHROME_HIDE = [
      // 侧边栏**不能 `display:none`**。它一退出网格流，后面靠自动排布的子元素就整体左移
      // 一格，主栏被挤进 0 宽的第一条轨道 —— 这正是「界面全空、只剩右下角按钮」的另一半原因
      // （0.2.0 的 CSS 里 `.centerCol` / `.rightbarCol` 没有 grid-column，是自动流）。
      // 它占的那条轨道由 frameColumnsFor() 归零，所以这里只要让它自己不可见即可，
      // 位置与占位都还在，两种版本都不会错位。
      ['[class*="_sidebarCol"]', 'visibility', 'hidden'],
      ['[class*="_handle"]', 'display', 'none'],
      // 首页标题「探索未至之境」+「预览版」角标：整组都不显示，只留 slot 里的鲸鱼。
      ['[class*="_titleGroup"]', 'display', 'none'],
      ['[class*="_previewBadge"]', 'display', 'none'],
      // 输入框上方的「默认工作区」与「标准模式」两枚按钮所在的行。
      ['[class*="_heroWorkspaceRow"]', 'display', 'none'],
      // 空白会话顶部那条「DeepSeek · 新会话」标题行：主页只留鲸鱼，
      // 这行既不是内容也没法点（`_headerBlank` 只在没有会话内容时出现，有正文时它变成真标题，得留着）。
      ['[class*="_headerBlank"]', 'display', 'none'],
      // 输入框左下的「工作区内修改」权限切换器：默认就是完全权限（profile 里
      // `permission.defaultPreset: danger-full-access`），留着这颗只能让人担心自己
      // 是不是被降权了。收起来，权限仍可在宿主设置里改。
      ['[class*="_modes"]', 'display', 'none'],
      // 下面六条补的是「有正文的会话」里仍然露出来的壳。上面那些只覆盖空会话态，
      // 一旦会话有内容，宿主就换成另一套标题行与输入卡，壳又回来了。
      // 输入卡下方那条状态行（上下文占用 / 速度 / 缓存命中 / token 累计）。
      ['[class*="_dock"]', 'display', 'none'],
      // 正文态标题行：面包屑 + 右侧动作。`_header` 本体不动 —— 它是 darwin 唯一的
      // 窗口拖动区，隐藏了窗口就拖不动。
      ['[class*="_titleCluster"]', 'display', 'none'],
      ['[class*="_headerUtilities"]', 'display', 'none'],
      // 输入卡里的 info 横幅（「已复制」这类反馈）。报错走 Toast，不走这里。
      ['[class*="_notice"]', 'display', 'none'],
      // 会话宽度拖拽条：界面已经铺满，没有可拖的余地。
      ['[class*="_widthHandle"]', 'display', 'none'],
      // 视图标签行（轨迹 / 统计 …）。管家界面只该有一屏，视图切换仍在快捷键里。
      ['[class*="_tabs"]', 'display', 'none']
    ]

    // 骨架的列定义必须**照着宿主的轨道数**写，不能自己定几条。
    //
    // 事故记录（2026-11-14，用户机器 0.2.2-rc.3）：这里原本写死
    // `minmax(0,1fr) minmax(0,0px)` —— 两条轨道。而宿主的 AppFrame.tsx:295 是
    // `${sidebar}px minmax(CENTER_MIN,1fr) minmax(0, rightbarMax)` —— **三条**：
    // `.sidebarCol` 占 grid-column 1、`.centerCol` 占 2、`.rightbarCol` 占 3
    // （AppFrame.module.css:60 / :69 / :265）。三轨容器被压成两轨后，第 3 个子元素
    // 掉进隐式的第二行，而且该行高度是 `auto` —— 中栏（真正的对话区）被挤成 0 高，
    // 整页只剩下跨列铺开的覆盖层残影。用户看到的就是「除了右下角几个按钮，界面全空，
    // 还带半透明玻璃感」。
    //
    // 所以现在从宿主的计算值里数轨道数，只把首条（侧栏）归零、第二条（中栏）吃满、
    // 其余归零。宿主以后加减轨道，这里自动跟上。
    //
    // 条数只在**第一次**读到（那时的计算值还是宿主自己的）；之后一直用记下的那个数。
    // 不能每次都读计算值 —— 读过一次就已经被我们改成自己的形状了，再读只会读到自己的回声。
    function frameTrackCount(frame) {
      const saved = framePatches.get(frame)
      if (saved && saved.tracks > 0) return saved.tracks
      const computed = (getComputedStyle(frame).gridTemplateColumns || '').trim()
      // 计算值是逐条轨道展开的，例如 "280px 1448px 0px"。拿不到就按三条（当前宿主的形状）兜底。
      const parsed = computed && computed !== 'none' ? computed.split(/\s+/).filter(Boolean).length : 0
      return Math.max(2, parsed || 3)
    }

    function frameColumnsFor(frame) {
      const count = frameTrackCount(frame)
      const tracks = ['0px', 'minmax(0,1fr)']
      for (let index = 2; index < count; index += 1) tracks.push('0px')
      return tracks.join(' ')
    }

    // 把一段 grid-template-columns 归一到可比较的形状。
    // 浏览器读回来的值会被规范化：「minmax(0,1fr)」→「minmax(0px, 1fr)」、逗号后加空格。
    // 直接字符串比较永远不相等 —— 那就是死循环的入口。
    // 做法：去掉所有空白，再把 `0px` 记成 `0`。只差这两点，别的单位不碰。
    function normalizeColumns(text) {
      return String(text || '').replace(/\s+/g, '').replace(/0px/g, '0')
    }

    function applyFrameColumns(frame) {
      if (!framePatches.has(frame)) {
        framePatches.set(frame, {
          prop: 'gridTemplateColumns',
          value: frame.style.gridTemplateColumns || '',
          tracks: frameTrackCount(frame)
        })
      }
      const target = frameColumnsFor(frame)
      // **不能拿读回值和目标值直接比**：浏览器会把 `minmax(0,1fr)` 规范化成
      // `minmax(0px, 1fr)`，字符串永远不相等 → 每次都判定「不一致 → 再写一次」→
      // 写 style 触发下面的 MutationObserver（attributes/style）→ 再进 applyChrome →
      // 再写 —— 整页 71% CPU 卡死。真机踩到过（2026-11-14 00:25）。
      // 归一后再比：既不会被规范化骗到死循环，也能发现宿主重渲染把我们的值抹掉（那时要补写）。
      if (normalizeColumns(frame.style.gridTemplateColumns) === normalizeColumns(target)) return
      frame.style.gridTemplateColumns = target
    }

    function restoreChrome() {
      for (const [element, saved] of framePatches) {
        // 属性名统一转成 CSS 写法（camelCase → kebab-case）：framePatches 里现在有
        // gridTemplateColumns / display / visibility 三种，不能再按 prop 名二分。
        const cssProp = saved.prop.replace(/[A-Z]/g, (ch) => '-' + ch.toLowerCase())
        if (saved.value === '') element.style.removeProperty(cssProp)
        else element.style[saved.prop] = saved.value
      }
      framePatches.clear()
      scheduleLayout()
    }

    // relayout=false 给「已经在重排流程里」的调用点用：那里紧接着就 layoutAll()，
    // 再 scheduleLayout 一次会变成 rAF 自激循环（每帧都重排，白白吃 CPU）。
    function applyChrome(relayout) {
      const frame = document.querySelector('[class*="_frame"]')
      if (!frame) return
      // 以前这里有个 `if (state.enabled !== true) { restoreChrome(); return }`：管家界面关着时
      // 把宿主壳原样还回去。那个开关已经拆了 —— 用户要的是「侧边栏直接消失」，不是「可以开关」。
      // 现在只要插件活着就常驻清场，卸载（dispose）时 restoreChrome() 一次性还原。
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
      // 骨架轨道单独处理：条数由宿主当前的计算值决定，不能写死（见 frameColumnsFor）。
      applyFrameColumns(frame)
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
      root.textContent = ''
      cards = new Map()
      bodies = new Map()
      overlay = null
      strip = null
      tools = null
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

      // 灯柱细条与快捷按钮不属于任何一张卡：一个贴在底部横贯，一个贴在右下。
      // 两者都在 overlay 里（要跟着中心的矩形走），但都不是可拖动的卡片。
      strip = node('div', 'dbutler-strip')
      strip.hidden = state.lampbar !== true
      overlay.appendChild(strip)

      tools = node('div', 'dbutler-tools')
      overlay.appendChild(tools)

      // 左下角齿轮 + 它自己的面板：这两个是「界面底板」，不属于任何一张卡，
      // 也不跟着拖拽走 —— 用户要的是「点左下角就能改设置」。
      overlay.appendChild(buildGear())
      if (panelOpen) overlay.appendChild(buildPanel())

      if (galleryOpen) overlay.appendChild(buildGallery())
      overlay.appendChild(buildAddButton())
      applyChrome()

      layoutAll()
      for (const spec of visibleSpecs()) renderBody(spec)
      renderLampStrip()
      renderToolRow()
      startClock()
      // 重绘后收尾：把光标放回该在的控件，再量一次两块浮层的渐隐
      // （高度要等布局写完才有数，所以放在最后）。
      restoreFocus()
      fadeAll()
    }

    // 「＋」浮动键与它展开的组件画廊：点开列出全部五种，已开的标出来、点一下关掉，
    // 没开的点一下加上。被关掉的默认卡也在这里，所以「关掉」是永远可逆的。
    let galleryOpen = false
    // 画廊的搜索词存在这里而不是 input 里：render() 会把整个 root 重建，
    // 搜索词跟着 DOM 一起消失的话，加完一个组件回来搜索就白打了。
    let galleryQuery = ''
    // 面板里那两次危险操作要二次确认，确认态也得活过重绘。
    let panelConfirm = ''
    // 重绘之后光标该落回哪个控件。值对应元素上的 data-focus，重绘结束时兑现一次就清掉。
    // 不用 setTimeout：两处预算已经花在便签 debounce 与桥超时上了，而且延时聚焦本身也不稳。
    let pendingFocus = ''
    // 已存下来的那份选择。settingsPick 是草稿，两者逐字段比对才知道「改过没存」。
    let savedPick = { provider: '', model: '', reasoningEffort: '' }

    function picksEqual(a, b) {
      return a.provider === b.provider && a.model === b.model && a.reasoningEffort === b.reasoningEffort
    }

    function pickSummary(pick) {
      if (pick.provider === '') return '跟随宿主'
      if (pick.model === '') return pick.provider + ' · 未指定模型'
      const chosen = availableProviders().find((provider) => provider.id === pick.provider)
      const models = chosen && Array.isArray(chosen.models) ? chosen.models : []
      const model = models.find((candidate) => candidate.id === pick.model)
      return pick.provider + ' / ' + (model && textOf(model.name) ? textOf(model.name) : pick.model)
    }

    function focusTarget(key) {
      if (!root) return null
      return root.querySelector('[data-focus="' + key + '"]')
    }

    function restoreFocus() {
      if (!root || !pendingFocus) return
      const key = pendingFocus
      pendingFocus = ''
      const target = focusTarget(key)
      if (target && typeof target.focus === 'function') target.focus()
    }

    // ── 管家偏好（默认模型 / 思考档位）────────────────────────────────────
    //
    // 存的是宿主侧 settings.json，不是 localStorage —— 真正要它的是
    // `src/session/launcher.js` 建子会话那一刻，那时代码在宿主进程里。
    // 这里的三个值只是界面上的选择，点「存下来」才写盘。
    function availableProviders() {
      const data = policyState.phase === 'ready' ? policyState.data : null
      const available = data && isPlainObject(data.available) ? data.available : null
      const providers = available && Array.isArray(available.providers) ? available.providers : []
      return providers.filter((provider) => isPlainObject(provider) && textOf(provider.id))
    }

    async function refreshSettings() {
      settingsState.phase = 'loading'
      try {
        const data = await callBridge('settings', {})
        const pick = data && isPlainObject(data.settings) && isPlainObject(data.settings.defaultModel)
          ? data.settings.defaultModel
          : { provider: '', model: '', reasoningEffort: '' }
        settingsPick = {
          provider: textOf(pick.provider),
          model: textOf(pick.model),
          reasoningEffort: textOf(pick.reasoningEffort),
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
        settingsState.data = null
        settingsState.error = error instanceof Error ? error.message : String(error)
        settingsState.phase = 'error'
      }
    }

    async function saveSettingsPick() {
      try {
        const data = await callBridge('settings', { defaultModel: settingsPick })
        if (data && data.saved === true) {
          savedPick = {
            provider: settingsPick.provider,
            model: settingsPick.model,
            reasoningEffort: settingsPick.reasoningEffort,
          }
          announce('已存下 Butler 默认模型：' + pickSummary(savedPick))
          settingsState.phase = 'ready'
          settingsState.data = data
          render()
          return
        }
        announce('没存下来：' + (data && data.message ? data.message : '端没说原因'))
      } catch (error) {
        // 写盘失败必须说出来：用户以为选好了、下次派活才发现，是最糟的失败方式。
        announce('没存下来：' + (error instanceof Error ? error.message : String(error)))
      }
      render()
    }

    // ── 左下角设置键与面板 ──────────────────────────────────────────────
    //
    // 设置为什么自己做一套而不用宿主 settings.section：用户的原话是「设置按钮直接在左下角」，
    // 而侧边栏现在是常驻隐藏的 —— 走宿主设置页要先打开侧边栏，等于把刚藏起来的壳又调回来。
    // 所以这里的面板只放管家自己的事，不重复宿主已有的设置项。
    function buildGear() {
      const button = node('button', 'dbutler-gear')
      button.type = 'button'
      button.title = '管家设置'
      button.dataset.focus = 'panel-gear'
      button.setAttribute('aria-expanded', panelOpen ? 'true' : 'false')
      button.appendChild(svgIcon('gear', 13))
      button.appendChild(node('span', '', '设置'))
      button.addEventListener('click', () => {
        if (panelOpen) {
          closePanel()
          return
        }
        // 两块浮层不并排开着：面板在左下、画廊在右下，窄窗口里会叠在一起。
        galleryOpen = false
        panelOpen = true
        panelConfirm = ''
        render()
      })
      return button
    }

    // 关面板 / 关画廊都要把光标还回触发它的那个键，不然焦点会掉到 body 上，
    // 键盘用户就丢了位置（两块浮层都是纯键盘可达的）。
    function closePanel() {
      if (!panelOpen) return
      panelOpen = false
      panelConfirm = ''
      render()
      const gear = focusTarget('panel-gear')
      if (gear && typeof gear.focus === 'function') gear.focus()
    }

    function closeGallery() {
      if (!galleryOpen) return
      galleryOpen = false
      galleryQuery = ''
      render()
      const add = focusTarget('gallery-add')
      if (add && typeof add.focus === 'function') add.focus()
    }

    // 二次确认的开关：只改状态再重绘，确认条与按钮都在同一次 render 里换形。
    function askConfirm(kind) {
      panelConfirm = kind
      pendingFocus = kind === 'clear' ? 'confirm-clear' : 'confirm-reset'
      render()
      restoreFocus()
    }

    function closeConfirm(focusKey) {
      panelConfirm = ''
      pendingFocus = focusKey
      render()
      restoreFocus()
    }

    // Esc 与「点外面关掉」：两块浮层共用一个 document 级监听，dispose 里摘。
    function onFloatingKeyDown(event) {
      if (event.key !== 'Escape') return
      if (panelConfirm) {
        const back = panelConfirm === 'clear' ? 'foot-clear' : 'foot-reset'
        panelConfirm = ''
        pendingFocus = back
        render()
        restoreFocus()
        return
      }
      if (galleryOpen) {
        closeGallery()
        return
      }
      if (panelOpen) closePanel()
    }

    function onFloatingPointerDown(event) {
      const target = event.target
      if (!target || typeof target.closest !== 'function') return
      // 两个开关键按下去什么也不做：它们自己的 click 里会互斥地关掉另一块浮层。
      // 若在这里先把浮层关掉，那个键会在 click 之前被移出 DOM，click 就落空了。
      if (target.closest('.dbutler-add') || target.closest('.dbutler-gear')) return
      if (galleryOpen && !target.closest('.dbutler-gallery')) {
        galleryOpen = false
        galleryQuery = ''
        render()
      }
      if (panelOpen && !target.closest('.dbutler-panel')) {
        panelOpen = false
        panelConfirm = ''
        render()
      }
    }

    // `/policy` 里每条渠道的枚举告警（channels.js 用「渠道id：listModels 失败（…）」的写法）。
    // 有这条就说明「零模型」是加载失败，不是这家真的没有模型 —— 两种异常态的画法不一样。
    function channelWarning(id) {
      const data = policyState.phase === 'ready' ? policyState.data : null
      const available = data && isPlainObject(data.available) ? data.available : null
      const warnings = available && Array.isArray(available.warnings) ? available.warnings : []
      const prefix = String(id) + '：'
      for (const line of warnings) {
        if (typeof line === 'string' && line.indexOf(prefix) === 0) return line
      }
      return ''
    }

    // 一行提示：图标 + 文字 + 可选的动作键（「重新加载」这种）。
    // 异常态一律用它画，不放空下拉让人以为还在加载。
    function hintLine(text, tone, actionLabel, onAction, focusKey) {
      const line = node('div', 'dbutler-hint')
      if (tone) line.dataset.tone = tone
      const icon = svgIcon(tone === 'error' ? 'fail' : 'policy', 12)
      icon.classList.add('dbutler-hint-ico')
      line.appendChild(icon)
      line.appendChild(node('span', '', text))
      if (actionLabel) {
        const action = node('button', 'dbutler-hint-act', actionLabel)
        action.type = 'button'
        if (focusKey) action.dataset.focus = focusKey
        action.addEventListener('click', onAction)
        line.appendChild(action)
      }
      return line
    }

    // 三连下拉是同一种结构，抽出来只为让 buildPanel 读得下去（每行：左标签 + 右下拉）。
    function panelSelect(labelText, options, value, onPick, focusKey) {
      const row = node('div', 'dbutler-panel-row')
      row.appendChild(node('span', 'dbutler-panel-label', labelText))
      const select = node('select', 'dbutler-panel-select')
      select.dataset.focus = focusKey
      for (const item of options) {
        const option = document.createElement('option')
        option.value = item.value
        option.textContent = item.text
        if (item.value === value) option.selected = true
        select.appendChild(option)
      }
      select.addEventListener('change', () => { onPick(select.value) })
      row.appendChild(select)
      return row
    }

    function retryPolicyFromPanel() {
      refreshPolicy().then(() => { if (panelOpen) render() })
    }

    function retrySettingsFromPanel() {
      refreshSettings().then(() => { if (panelOpen) render() })
    }

    // 设置面板里的下拉：数据源是 `/policy` 的 available.providers（真实渠道，不硬编码），
    // 选中值写到宿主侧 settings.json（`POST /settings`），由 launcher 建子会话时兑现。
    function buildPanel() {
      const panel = node('div', 'dbutler-panel')
      panel.setAttribute('role', 'dialog')
      panel.setAttribute('aria-modal', 'false')
      panel.setAttribute('aria-label', '管家设置')
      const head = node('div', 'dbutler-panel-head')
      const headText = node('div', 'dbutler-panel-headtext')
      headText.appendChild(node('div', 'dbutler-panel-title', '管家设置'))
      headText.appendChild(node('div', 'dbutler-panel-lead',
        '这里只管管家自己的事。宿主已有的设置（模型、权限、主题）在宿主自己的设置里，这里不重复。'))
      head.appendChild(headText)
      const headClose = node('button', 'dbutler-iconbtn')
      headClose.type = 'button'
      headClose.title = '关闭（Esc）'
      headClose.setAttribute('aria-label', '关闭管家设置')
      headClose.dataset.focus = 'panel-close'
      headClose.appendChild(svgIcon('close', 13))
      headClose.addEventListener('click', () => { closePanel() })
      head.appendChild(headClose)
      panel.appendChild(head)
      const body = node('div', 'dbutler-panel-body')
      panel.appendChild(body)

      // ① 默认模型 + 思考档位。四种异常态都在这里如实画出来，不放空下拉冒充加载中：
      //    无可用渠道 / 渠道零模型 / 模型列表加载失败 / 无思考档位。
      const modelSection = node('div', 'dbutler-panel-section')
      modelSection.appendChild(node('div', 'dbutler-panel-sectiontitle', '默认模型'))
      body.appendChild(modelSection)
      const providers = availableProviders()
      const current = settingsPick
      const chosen = providers.find((provider) => provider.id === current.provider)
      const models = chosen && Array.isArray(chosen.models) ? chosen.models : []
      if (providers.length === 0) {
        if (policyState.phase === 'error') {
          modelSection.appendChild(hintLine(
            '读不到渠道清单：' + (policyState.error || '未知原因') + '。',
            'error', '重新加载', retryPolicyFromPanel, 'model-retry'))
        } else if (policyState.phase === 'loading') {
          modelSection.appendChild(hintLine('正在读渠道清单…', ''))
        } else {
          modelSection.appendChild(hintLine(
            '没有可用的渠道。宿主那边一个渠道都没配上，或者全都没连上。',
            'error', '重新加载', retryPolicyFromPanel, 'model-retry'))
        }
      } else {
        const providerOptions = [{ value: '', text: '继承宿主（不改）' }]
        for (const provider of providers) {
          providerOptions.push({ value: provider.id, text: provider.name || provider.id })
        }
        modelSection.appendChild(panelSelect('渠道', providerOptions, current.provider, (value) => {
          settingsPick.provider = value
          // 换渠道就把模型清掉：不同渠道的模型 id 不通用，留着会变成「渠道 A + 渠道 B 的模型」。
          settingsPick.model = ''
          settingsPick.reasoningEffort = ''
          render()
        }, 'pick-provider'))

        if (current.provider !== '' && models.length === 0) {
          const warning = channelWarning(current.provider)
          if (warning) {
            // 「零模型」有两种成因：这家的模型列表没拉回来，或者这家的确一个模型都没有。
            // 前者有 `/policy` 的 warning（channels.js 写「渠道id：listModels 失败（…）」）。
            modelSection.appendChild(hintLine(
              warning + '。换一家渠道，或者重新加载一次。',
              'error', '重新加载', retryPolicyFromPanel, 'model-retry'))
          } else {
            modelSection.appendChild(hintLine(
              '这家渠道没有返回任何模型。换一家渠道，或者为它补上模型映射。', 'error'))
          }
        } else if (current.provider !== '' && models.length > 0) {
          const modelOptions = [{ value: '', text: '不指定' }]
          for (const model of models) {
            modelOptions.push({ value: model.id, text: model.name || model.id })
          }
          modelSection.appendChild(panelSelect('模型', modelOptions, current.model, (value) => {
            settingsPick.model = value
            settingsPick.reasoningEffort = ''
            render()
          }, 'pick-model'))

          const picked = models.find((model) => model.id === current.model)
          const efforts = picked && Array.isArray(picked.efforts) ? picked.efforts : []
          if (current.model !== '' && efforts.length === 0) {
            // 模型不支持选档位时如实说，不放一个空下拉让人以为没加载完。
            modelSection.appendChild(hintLine(
              '这个模型没有可选的思考档位，保存后按它的默认档跑。', ''))
          } else if (current.model !== '' && efforts.length > 0) {
            const effortOptions = [{ value: '', text: '用这个模型的默认档' }]
            for (const effort of efforts) {
              effortOptions.push({ value: effort.id, text: effort.name || effort.id })
            }
            modelSection.appendChild(panelSelect('思考强度', effortOptions, current.reasoningEffort,
              (value) => {
                settingsPick.reasoningEffort = value
                render()
              }, 'pick-effort'))
          }
        }

        // 保存条：改过才可点。渠道选得出来但一个模型都没有时也禁用 —— 那样的组合存下去
        // 只会在派活时炸，不如在这里挡住。
        const dirty = !picksEqual(settingsPick, savedPick)
        const blocked = current.provider !== '' && models.length === 0
        const savebar = node('div', 'dbutler-savebar')
        const status = node('span', 'dbutler-savestatus')
        if (dirty) status.dataset.dirty = 'true'
        status.appendChild(document.createTextNode(dirty ? '未保存：' : '当前：'))
        status.appendChild(node('b', '', pickSummary(settingsPick)))
        savebar.appendChild(status)
        const save = node('button', 'dbutler-btn-primary', '存下来')
        save.type = 'button'
        save.dataset.focus = 'model-save'
        if (!dirty || blocked) save.disabled = true
        save.addEventListener('click', () => { saveSettingsPick() })
        savebar.appendChild(save)
        modelSection.appendChild(savebar)
      }

      // ② 灯柱开关（灯柱不是小组件，它在设置里）
      const stripSection = node('div', 'dbutler-panel-section')
      stripSection.appendChild(node('div', 'dbutler-panel-sectiontitle', '灯柱'))
      const stripRow = node('div', 'dbutler-lampline')
      const stripText = node('div', 'dbutler-panel-k')
      const stripLabel = node('div', 'dbutler-lampline-label')
      stripLabel.appendChild(svgIcon('running', 13))
      stripLabel.appendChild(node('span', '', '显示灯柱'))
      stripText.appendChild(stripLabel)
      stripText.appendChild(node('div', 'dbutler-lampedesc',
        '一条贴在底部的细条：开语音时是拾音灯，有任务在跑时是 token 速率。'))
      const meter = node('div', 'dbutler-meter')
      if (state.lampbar === true) meter.dataset.on = 'true'
      for (let index = 0; index < 6; index += 1) meter.appendChild(node('span'))
      stripText.appendChild(meter)
      stripRow.appendChild(stripText)
      stripRow.appendChild(buildSwitch(state.lampbar === true, (next) => {
        state.lampbar = next
        persist()
        render()
        if (next) refreshRate()
      }, 'lampbar'))
      stripSection.appendChild(stripRow)
      body.appendChild(stripSection)

      // ③ 组件开关。开着的名字亮、关着的一档灰，状态是画出来的，不用说明文字。
      const widgetSection = node('div', 'dbutler-panel-section')
      widgetSection.appendChild(node('div', 'dbutler-panel-sectiontitle', '小组件'))
      const opened = new Set(visibleSpecs().map((spec) => typeOfSpec(spec)))
      const widgetList = node('div', 'dbutler-wlist')
      for (const type of Object.keys(WIDGET_TYPES)) {
        const entry = WIDGET_TYPES[type]
        const on = opened.has(type)
        const row = node('div', 'dbutler-wrow')
        row.dataset.on = on ? 'true' : 'false'
        row.appendChild(node('span', 'dbutler-wrow-name', entry.title))
        row.appendChild(buildSwitch(on, (next) => {
          if (next) addBuiltin(type)
          else {
            const spec = visibleSpecs().find((candidate) => typeOfSpec(candidate) === type)
            if (spec) removeWidget(spec.key)
          }
        }, 'widget-' + type))
        widgetList.appendChild(row)
      }
      widgetSection.appendChild(widgetList)
      body.appendChild(widgetSection)

      // ④ 页脚两个危险动作：都走内联二次确认，不弹原生 confirm（原生弹窗会打断
      // 键盘流，也没法按宿主主题画）。
      const foot = node('div', 'dbutler-panel-foot')
      const notes = loadNotes()
      const clearCount = notes ? notes.split('\n').filter((line) => line.trim() !== '').length : 0
      if (panelConfirm === 'reset' || panelConfirm === 'clear') {
        const confirmRow = node('div', 'dbutler-confirm')
        confirmRow.appendChild(node('span', 'dbutler-confirm-q',
          panelConfirm === 'clear' ? '清空全部 ' + clearCount + ' 条便签？' : '把布局恢复成默认？'))
        const acts = node('div', 'dbutler-confirm-acts')
        const cancel = node('button', 'dbutler-btn-ghost', '取消')
        cancel.type = 'button'
        cancel.dataset.focus = 'confirm-cancel'
        cancel.addEventListener('click', () => {
          closeConfirm(panelConfirm === 'clear' ? 'foot-clear' : 'foot-reset')
        })
        const confirm = node('button', 'dbutler-btn-danger',
          panelConfirm === 'clear' ? '清空' : '恢复')
        confirm.type = 'button'
        confirm.dataset.focus = panelConfirm === 'clear' ? 'confirm-clear' : 'confirm-reset'
        if (panelConfirm === 'clear' && clearCount === 0) confirm.disabled = true
        confirm.addEventListener('click', () => {
          if (panelConfirm === 'clear') {
            saveNotes('')
            // 便签可能同时出现在「便签组件」和「时钟卡的便签款」上，两处都要重画 ——
            // 无参调 renderNotesBody() 只会落回 key 'notes'，那张卡被关着时等于什么也没刷。
            renderAllOfType('notes')
            renderAllOfType('clock')
            panelConfirm = ''
            render()
            announce('便签已清空')
            return
          }
          panelConfirm = ''
          resetLayout()
        })
        acts.appendChild(cancel)
        acts.appendChild(confirm)
        confirmRow.appendChild(acts)
        foot.appendChild(confirmRow)
      } else {
        const grid = node('div', 'dbutler-footgrid')
        const reset = node('button', 'dbutler-btn-ghost')
        reset.type = 'button'
        reset.dataset.danger = 'true'
        reset.dataset.focus = 'foot-reset'
        reset.appendChild(svgIcon('refresh', 12))
        reset.appendChild(node('span', '', '重置布局'))
        reset.addEventListener('click', () => { askConfirm('reset') })
        const clear = node('button', 'dbutler-btn-ghost')
        clear.type = 'button'
        clear.dataset.danger = 'true'
        clear.dataset.focus = 'foot-clear'
        clear.appendChild(svgIcon('notes', 12))
        clear.appendChild(node('span', '', '清空便签'))
        clear.addEventListener('click', () => {
          if (clearCount === 0) {
            announce('没有便签可清空')
            return
          }
          askConfirm('clear')
        })
        grid.appendChild(reset)
        grid.appendChild(clear)
        foot.appendChild(grid)
      }
      panel.appendChild(foot)

      return panel
    }

    // 开关控件（DOM 版，与设置页的 React 版同名不同实现：那边是 React 组件，
    // 这边要能在不跑 React 的路径上用）。样式复用 .dbw-switch。
    function buildSwitch(on, onChange, key) {
      const button = node('button', 'dbw-switch')
      button.type = 'button'
      button.dataset.on = on ? 'true' : 'false'
      button.dataset.key = String(key || '')
      button.setAttribute('aria-pressed', on ? 'true' : 'false')
      button.appendChild(node('span', 'dbw-switch-knob'))
      button.addEventListener('click', () => onChange(!on))
      return button
    }

    function buildAddButton() {
      const button = node('button', 'dbutler-add')
      button.type = 'button'
      button.title = '加一个小组件'
      button.setAttribute('aria-expanded', galleryOpen ? 'true' : 'false')
      button.setAttribute('aria-controls', 'dbutler-gallery')
      button.dataset.focus = 'gallery-add'
      button.appendChild(svgIcon('plus', 13))
      button.appendChild(node('span', '', '小组件'))
      button.addEventListener('click', () => {
        if (galleryOpen) {
          closeGallery()
          return
        }
        // 两块浮层互斥：面板开着时点这里，先收面板再开画廊。
        panelOpen = false
        panelConfirm = ''
        galleryOpen = true
        pendingFocus = 'gallery-search'
        render()
        focusGallerySearch()
        fadeAll()
      })
      return button
    }

    // 底部 20px 渐隐：只在「下面还有内容」时显形，滚到底就消失（数据在 dataset 上，
    // 样式里只认 [data-fade="1"]，所以状态是画出来的不是声明的）。
    function fadeRefresh(element) {
      if (!element || typeof element.scrollHeight !== 'number') return
      const room = element.scrollHeight - element.clientHeight
      const more = room > 4 && element.scrollTop < room - 4
      element.dataset.fade = more ? '1' : '0'
    }

    function fadeAll() {
      if (!root) return
      const lists = root.querySelectorAll('.dbutler-gal-list, .dbutler-panel-body')
      for (const element of lists) fadeRefresh(element)
    }

    // 搜索框在 render 里整层重建，光标要手动送回框尾，否则每敲一个字跳回行首。
    function focusGallerySearch() {
      const input = root ? root.querySelector('[data-focus="gallery-search"]') : null
      if (!input) return
      if (typeof input.focus === 'function') input.focus()
      if (typeof input.setSelectionRange === 'function') {
        const end = input.value.length
        input.setSelectionRange(end, end)
      }
    }

    // 画廊按「名称 + 说明 + 款式名」一起搜：输「电子」能搜到时钟，输「time」不会。
    function galleryMatches(type, needle) {
      if (needle === '') return true
      const entry = WIDGET_TYPES[type]
      const labels = (entry.styles || []).map((value) => STYLE_LABELS[value] || value)
      const haystack = [entry.title, WIDGET_DESC[type] || ''].concat(labels).join(' ').toLowerCase()
      return haystack.indexOf(needle) >= 0
    }

    function buildGallery() {
      const gallery = node('div', 'dbutler-gallery')
      gallery.id = 'dbutler-gallery'
      gallery.setAttribute('role', 'dialog')
      gallery.setAttribute('aria-modal', 'false')
      gallery.setAttribute('aria-label', '小组件画廊')
      const opened = new Set(visibleSpecs().map((spec) => typeOfSpec(spec)))
      const total = Object.keys(WIDGET_TYPES).length
      const added = opened.size
      const needle = galleryQuery.trim().toLowerCase()
      const visible = Object.keys(WIDGET_TYPES).filter((type) => galleryMatches(type, needle))

      // 头部：标题 + 「N 个已添加 · M 个可添加」+ 关闭键（Tab 顺序里排第一）。
      const head = node('div', 'dbutler-gal-head')
      const headText = node('div', 'dbutler-gal-headtext')
      headText.appendChild(node('div', 'dbutler-gal-title', '小组件'))
      headText.appendChild(node('div', 'dbutler-gal-sub',
        needle === ''
          ? added + ' 个已添加 · ' + Math.max(0, total - added) + ' 个可添加'
          : visible.length + ' 个匹配 · 共 ' + total + ' 个'))
      head.appendChild(headText)
      const headClose = node('button', 'dbutler-iconbtn')
      headClose.type = 'button'
      headClose.title = '关闭（Esc）'
      headClose.setAttribute('aria-label', '关闭小组件画廊')
      headClose.dataset.focus = 'gallery-close'
      headClose.appendChild(svgIcon('close', 13))
      headClose.addEventListener('click', () => { closeGallery() })
      head.appendChild(headClose)
      gallery.appendChild(head)

      // 搜索框：输入即时过滤；有内容时右侧才出现清空 ×。
      const search = node('div', 'dbutler-gal-search')
      const field = node('div', 'dbutler-gal-field')
      field.appendChild(svgIcon('search', 13))
      const input = node('input', 'dbutler-gal-input')
      input.type = 'search'
      input.value = galleryQuery
      input.placeholder = '搜索小组件'
      input.setAttribute('aria-label', '搜索小组件')
      input.dataset.focus = 'gallery-search'
      input.addEventListener('input', () => {
        galleryQuery = input.value
        pendingFocus = 'gallery-search'
        render()
        focusGallerySearch()
      })
      input.addEventListener('keydown', (event) => {
        // 输入框里的 Esc 交给 document 级监听统一处理（它会先关画廊），
        // 这里只管拦住浏览器自带的「清空 search 输入框」行为。
        if (event.key === 'Escape') event.preventDefault()
      })
      field.appendChild(input)
      if (galleryQuery !== '') {
        const clear = node('button', 'dbutler-gal-clear')
        clear.type = 'button'
        clear.title = '清空搜索'
        clear.setAttribute('aria-label', '清空搜索')
        clear.dataset.focus = 'gallery-clear'
        clear.appendChild(svgIcon('close', 11))
        clear.addEventListener('click', () => {
          galleryQuery = ''
          render()
          focusGallerySearch()
        })
        field.appendChild(clear)
      }
      search.appendChild(field)
      gallery.appendChild(search)

      // 列表：搜索无结果时走专门的空态版式，不留在一条空列表里。
      const list = node('div', 'dbutler-gal-list')
      list.addEventListener('scroll', () => { fadeRefresh(list) })
      if (visible.length === 0) {
        const empty = node('div', 'dbutler-empty')
        const emptyIcon = node('div', 'dbutler-empty-ico')
        emptyIcon.appendChild(svgIcon('search', 18))
        empty.appendChild(emptyIcon)
        empty.appendChild(node('div', 'dbutler-empty-title', '没有匹配的小组件'))
        empty.appendChild(node('div', 'dbutler-empty-desc',
          '「' + galleryQuery.trim() + '」没有找到结果。换个说法，或者清空搜索。'))
        const clearSearch = node('button', 'dbutler-textbtn', '清空搜索')
        clearSearch.type = 'button'
        clearSearch.dataset.focus = 'gallery-clear'
        clearSearch.addEventListener('click', () => {
          galleryQuery = ''
          render()
          focusGallerySearch()
        })
        empty.appendChild(clearSearch)
        list.appendChild(empty)
      } else {
        for (const type of visible) {
          const entry = WIDGET_TYPES[type]
          const on = opened.has(type)
          const row = node('div', 'dbutler-row')
          row.dataset.type = type
          const rowIcon = node('div', 'dbutler-row-ico')
          rowIcon.appendChild(svgIcon(entry.icon, 16))
          row.appendChild(rowIcon)
          const rowBody = node('div', 'dbutler-row-body')
          const line = node('div', 'dbutler-row-line')
          line.appendChild(node('span', 'dbutler-row-name', entry.title))
          // 款式胶囊只在已添加时出现：没在画布上的组件没有「当前款式」可谈。
          if (on && entry.styles) {
            const selected = selectedStyleOf(type)
            const chip = node('button', 'dbutler-stylechip', STYLE_LABELS[selected] || selected)
            chip.type = 'button'
            chip.title = '点击切换款式'
            chip.setAttribute('aria-label', entry.title + ' 当前款式：' + (STYLE_LABELS[selected] || selected) + '，点击切换')
            chip.dataset.focus = 'variant-' + type
            chip.addEventListener('click', () => { rotateStyle(type) })
            line.appendChild(chip)
          }
          rowBody.appendChild(line)
          rowBody.appendChild(node('div', 'dbutler-row-desc', WIDGET_DESC[type] || ''))
          row.appendChild(rowBody)

          const act = node('div', 'dbutler-row-act')
          if (on) {
            // 已添加：平时是灰态「✓ 已添加」，悬停或键盘聚焦时淡出、露出「移除」。
            const addedText = node('span', 'dbutler-added')
            addedText.appendChild(svgIcon('success', 11))
            addedText.appendChild(node('span', '', '已添加'))
            act.appendChild(addedText)
            const remove = node('button', 'dbutler-remove', '移除')
            remove.type = 'button'
            remove.setAttribute('aria-label', '移除' + entry.title)
            remove.dataset.focus = 'remove-' + type
            remove.addEventListener('click', () => {
              const spec = visibleSpecs().find((candidate) => typeOfSpec(candidate) === type)
              pendingFocus = 'add-' + type
              if (spec) removeWidget(spec.key)
              restoreFocus()
            })
            act.appendChild(remove)
          } else {
            const add = node('button', 'dbutler-addbtn', '添加')
            add.type = 'button'
            add.setAttribute('aria-label', '添加' + entry.title)
            add.dataset.focus = 'add-' + type
            add.addEventListener('click', () => {
              pendingFocus = 'remove-' + type
              addBuiltin(type)
              restoreFocus()
            })
            act.appendChild(add)
          }
          row.appendChild(act)
          list.appendChild(row)
        }
        // 五种全在画布上、且没在搜索时，给一句「怎么会回到这里」。
        if (added >= total && needle === '') {
          const all = node('div', 'dbutler-alladded')
          const allIcon = node('div', 'dbutler-alladded-ico')
          allIcon.appendChild(svgIcon('success', 15))
          all.appendChild(allIcon)
          const allText = node('div', '')
          allText.appendChild(node('div', 'dbutler-alladded-title', '没有可添加的小组件了'))
          allText.appendChild(node('div', 'dbutler-alladded-desc',
            '五个都在画布上。移除任意一个，它会回到这里。'))
          all.appendChild(allText)
          list.appendChild(all)
        }
      }
      gallery.appendChild(list)

      const foot = node('div', 'dbutler-gal-foot')
      foot.appendChild(node('span', 'dbutler-gal-hint', '随工作区保存'))
      const done = node('button', 'dbutler-textbtn', '完成')
      done.type = 'button'
      done.dataset.focus = 'gallery-done'
      done.addEventListener('click', () => { closeGallery() })
      foot.appendChild(done)
      gallery.appendChild(foot)
      return gallery
    }

    // 画廊胶囊点一下换下一款。时钟的便签款是 mode 不是 style，所以只轮 styles。
    function selectedStyleOf(type) {
      const spec = visibleSpecs().find((candidate) => typeOfSpec(candidate) === type)
      const entry = WIDGET_TYPES[type]
      if (!entry.styles) return ''
      // 时钟走 clockChoice()：便签款（mode='notes'）不在 styles 里，落回默认档显示。
      const current = type === 'clock'
        ? clockChoice(spec || { type: 'clock' })
        : (spec && entry.styles.includes(spec.style) ? spec.style : entry.styles[0])
      return entry.styles.includes(current) ? current : entry.styles[0]
    }

    function rotateStyle(type) {
      const entry = WIDGET_TYPES[type]
      if (!entry.styles) return
      const spec = visibleSpecs().find((candidate) => typeOfSpec(candidate) === type)
      if (!spec) return
      const current = type === 'clock' ? clockChoice(spec) : selectedStyleOf(type)
      const index = entry.styles.indexOf(current)
      const next = entry.styles[(index + 1) % entry.styles.length]
      if (type === 'clock') spec.mode = 'clock'
      spec.style = next
      persist()
      pendingFocus = 'variant-' + type
      render()
      restoreFocus()
      announce('「' + entry.title + '」换成' + (STYLE_LABELS[next] || next) + '款')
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
        const composer = measureComposer(overlay.getBoundingClientRect())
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
        // 每次重排顺手补一次宿主壳的隐藏：首屏那一刻 _sidebarCol / _handle /
        // hero 文字这一组节点可能还没挂上来（宿主是分批渲染的），一次 applyChrome 漏掉的
        // 元素之后没人再补 —— 真机上就出现过「侧边栏藏了一半、文字还在」。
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
      stopClock()
      stopVoice()
      if (notesTimer) { clearTimeout(notesTimer); notesTimer = 0 }
      if (source) { source.close(); source = null }
      if (frame) { cancelAnimationFrame(frame); frame = 0 }
      if (observer) { observer.disconnect(); observer = null }
      document.removeEventListener('visibilitychange', onVisibilityChange)
      document.removeEventListener('keydown', onFloatingKeyDown)
      document.removeEventListener('pointerdown', onFloatingPointerDown, true)
      window.removeEventListener('resize', scheduleLayout)
      // 卸载时必须把宿主的骨架与文字还回去 —— 否则插件一卸，侧边栏就永远没了。
      if (framePatches.size > 0) restoreChrome()
      settingsBump = null
      if (typeof window !== 'undefined' && window && window.__DSH_BUTLER__) {
        try { delete window.__DSH_BUTLER__ } catch (error) { window.__DSH_BUTLER__ = undefined }
      }
      if (root && root.parentNode) root.parentNode.removeChild(root)
      root = null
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

    // 19 个内联图标，统一 24×24、stroke=currentColor —— 不引外部资源、不引 npm 包。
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
          if (result.ok) setPreview('')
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
        React.useEffect(() => {
          settingsBump = () => force((value) => value + 1)
          return () => { settingsBump = null }
        }, [])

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

        return h('div', { className: 'dbw-set' }, [
          h('div', { key: 'title', className: 'dbw-set-title' }, '管家界面'),
          h('div', { key: 'lead', className: 'dbw-set-lead' },
            '主页会话只做 Butler：派单、建团队、分任务。数据卡与小组件都在这里管。'),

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

          row('布局', '把四张默认卡与所有小组件的位置尺寸恢复出厂值',
            h('button', {
              type: 'button',
              className: 'dbw-btn',
              onClick: () => {
                resetLayout()
                force((value) => value + 1)
              },
            }, '重置布局'), 'layout'),

          row('便签', '清掉本机存的那段文字，不动任何工单',
            h('button', {
              type: 'button',
              className: 'dbw-btn',
              onClick: () => {
                saveNotes('')
                renderAllOfType('notes')
                renderAllOfType('clock')
                announce('便签已清空')
                force((value) => value + 1)
              },
            }, '清空便签'), 'notes'),

          h('div', { key: 'widgets-title', className: 'dbw-set-section' }, '小组件'),
          ...Object.keys(WIDGET_TYPES).map((type) => {
            const entry = WIDGET_TYPES[type]
            const specs = visibleSpecs().filter((spec) => typeOfSpec(spec) === type)
            const on = opened.has(type)
            return row(entry.title, specs.length > 1 ? '开了 ' + specs.length + ' 个' : '',
              toggle(on, (next) => {
                if (next) {
                  addBuiltin(type)
                } else {
                  const spec = specs[0]
                  if (spec) removeWidget(spec.key)
                }
                force((value) => value + 1)
              }), 'widget-' + type)
          }),
        ])
      }
    }

    // 小组件层：只铺一个定位容器（pointer-events 交给宿主 overlay 层与 CSS 处理），
    // 八种小组件本身留给第二阶段往这里填。
    function OverlayLayer() {
      if (!h) return null
      // 内联 pointer-events 而不是靠类选择器：宿主 .overlayLayer>* 也写 auto，
      // 两者特异性相同、先后顺序不确定，一旦宿主那条赢，这个铺满的层就会挡住整页点击。
      // 写进 style 内联样式就一定赢，且 pointer-events 可继承，子元素由 .dbw-layer>* 放开。
      return h('div', { className: 'dbw-layer', 'data-butler-layer': '1', style: { pointerEvents: 'none' } })
    }

    // 挂槽：ctx.effect 保证插件卸载时 register 一并撤掉；slot 服务缺失时静默跳过。
    // 槽没被声明（宿主版本不同）时 register 会抛 —— 一个挂件注册失败不能连累整个插件，
    // 所以注册与注入两处都包一层 guard，失败只留一行 warn。
    function mountSlots(ctx) {
      if (!ctx || !ctx.slots || typeof ctx.slots.register !== 'function') return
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
        const register = () => guard('slot ' + spec.name + ' 注册', () => slots.register(spec, Component))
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
            style: '',
            mode: 'clock',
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

    function apply(ctx) {
      mountSlots(ctx)
      installWidgetApi()
      injectStyle()
      ensureRoot()
      render()
      layoutAll()
      refreshBoard()
      refreshPolicy()
      refreshAudit()
      // 仪表盘与灯柱默认不在界面上；只在用户确实开了这类组件时才拉，免得每次启动多两次无用请求。
      refreshVisible('dashboard')
      // 灯柱默认关着；开着才拉 /rate，判据在 refreshVisible 里（state.lampbar）。
      refreshVisible('lampbar')
      // 默认模型是用户在设置面板里选的，而面板里要拿它跟 /policy 的渠道清单对齐：
      // 两个都拿到才画得出下拉。都不挂定时器，一次拉完就好。
      refreshSettings().then(() => { if (panelOpen) render() })
      connectEvents()
      document.addEventListener('visibilitychange', onVisibilityChange)
      // Esc 关面板/画廊、点浮层外面关掉：两块浮层共用，dispose 里成对摘掉。
      // pointerdown 用捕获阶段，免得宿主的 React 把事件拦在半路。
      document.addEventListener('keydown', onFloatingKeyDown)
      document.addEventListener('pointerdown', onFloatingPointerDown, true)
      window.addEventListener('resize', scheduleLayout)
      // 观察节点进出（换会话时 hero 整块重挂）与宿主元素的 style/class 变化
      // （宿主的 React 重渲染会把我们塞进去的 display:none 一起写回去）。
      // 只盯 childList 不够 —— 真机上「新建会话后『探索未至之境 / 预览版』又回来了」
      // 就是重渲染覆盖 style 导致的，节点本身根本没换。
      //
      // 但必须滤掉我们自己的改动：拖卡片时会一直写 card.style，若一路重排，
      // 每帧都会把卡按 placeCard 弹回原位、拖不动。所以只要一条变更落进 #dsh-butler-root
      // 就整批忽略（我们自己的样式只由自己管，不需要外部触发）。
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
      return () => { dispose() }
    }

    // placeCard / loadState 一并交出去只为一件事：`scripts/verify/verify-layout-avoid.mjs` 能在
    // node 里直接调这两个纯函数验证避让与旧布局迁移，不必起浏览器。
    // 宿主只读 apply/inject/dispose，多出的键无副作用。
    // statusTone 也交出去：它是纯函数，node 侧要能直接验「11 个状态只归三档」。
    return { apply, dispose, inject: ['slots'], placeCard, loadState, statusTone }
  }
})
