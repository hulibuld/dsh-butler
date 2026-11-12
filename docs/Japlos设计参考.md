# Japlos 前端设计参考（v1.1.70）

- 采集时间：2026-11-11 18:14–18:19（Asia/Shanghai）
- 采集对象：DMG（只读挂载）+ 已安装 app（两者 `Info.plist` 哈希一致，互为等价副本）
- 收尾状态：DMG 已 `hdiutil detach` 卸载，`/Volumes` 已清空（输出见 §12）

---

## 0. 一句话结论

Japlos 是**原生 SwiftUI（非 Electron）**应用。它的界面语言是「**暖白纸面 + 深色导航条 + 单一黄色强调 + 1px 细边框代替阴影**」的编辑排版体系：正文 15px/1.85，字号层级压到 10–16px，圆角只有 5/7/9/12 四档，动效只做 150–200ms 的底色与位移过渡，分区靠留白和细线而不是卡片堆叠。这套 token 可以直接借给小组件界面用。

---

## 1. 证据等级约定

| 等级 | 含义 |
|---|---|
| **实测** | 命令输出、文件字节、plist 字段，可复现 |
| **推断** | 由实测产物反推（例如资源目录里没有 UI 语义色 → 颜色定义在代码里） |
| **不可测** | 二进制（已 strip 常量）里读不出的数值 |

下文每条结论都标注等级与来源。凡是标「不可测」的，本文不给数字。

---

## 2. 定位过程（实测）

```bash
ls -d /Applications/Japlos*.app                     # → /Applications/Japlos-v2.app
mdfind -name "Japlos"
# → .../xwechat_files/wxid_c65p8oiwmyz912_9e0f/temp/drag/Japlos-v2-1.1.70-arm64.dmg
# → /Applications/Japlos-v2.app
ls -l ".../msg/file/2026-11/Japlos-v2-1.1.70-arm64.dmg"
# → No such file or directory（线索路径已被微信清理，符合预期）
find ~/Downloads ~/Desktop ~/Documents -maxdepth 5 -iname '*japlos*'   # → 空
```

DMG 实际位置（微信「拖拽」临时目录里还留着一份）：

```
/Users/joyfon620/Library/Containers/com.tencent.xinWeChat/Data/Documents/
  xwechat_files/wxid_c65p8oiwmyz912_9e0f/temp/drag/Japlos-v2-1.1.70-arm64.dmg
-rw-r--r--@ 1 joyfon620  staff  42658578 Nov 11 18:06      # ≈42MB，与线索吻合
```

`hdiutil imageinfo` 关键输出：UDIF 只读(zlib)、CRC32 `$0F9F1D14`、`Total Bytes: 152270336`、`Compressed Ratio: 0.318`、分区 `Apple_APFS`。

挂载（只读、不进 Finder）：

```bash
hdiutil attach -nobrowse -readonly "<dmg>"
# 各分区校验和全部通过
# /dev/disk7s1  41504653-0000-11AA-AA11-0030654  /Volumes/Japlos-v2
```

挂载点内容：`Applications -> /Applications`（软链）+ `Japlos-v2.app`。DMG 内 app 与已安装 app 的 `Info.plist` 同一个 sha256：

```
7808a473f388c2fbfeabb0fee447503a02dde790934b355dce233361b878618f  /Volumes/Japlos-v2/.../Info.plist
7808a473f388c2fbfeabb0fee447503a02dde790934b355dce233361b878618f  /Applications/Japlos-v2.app/Contents/Info.plist
```

→ 所以后续解剖 `/Applications/Japlos-v2.app` **等价于**解剖 DMG 里的副本（实测）。

---

## 3. 形态判定：原生，不是 Electron（实测）

| 判据 | 结果 |
|---|---|
| `Contents/Resources/app.asar` | 不存在 |
| `Contents/Frameworks/` | 只有 `Sparkle.framework`（更新器），无 `Electron Framework.framework` |
| `Contents/MacOS/Japlos-v2` | `Mach-O 64-bit executable arm64`，67,512,048 字节，`lipo -info` = 非 fat，纯 arm64 |
| `Info.plist` | `NSPrincipalClass = NSApplication`、`LSMinimumSystemVersion = 13.0`、`CFBundleIdentifier = com.japlos.app.v2` |
| 资源形态 | `Bailongma_*.bundle`（SwiftPM 资源包）+ `Assets.car`（编译后资源目录）+ `Sparkle` 更新 feed |

`Info.plist` 其余有用字段：`CFBundleShortVersionString = 1.1.70`、`JaplosBuildFlavor = user`、`JaplosEmbeddedRuntime = 1`、`SUFeedURL = https://bailongma.top/updates/japlos-v2/stable/mac/arm64/appcast.xml`。

**结论：UI 是 AppKit/SwiftUI 原生代码绘制，设计 token 不在打包的 JS/CSS 里，而在 `Assets.car` + 内置文档资源 + 编译后的代码常量中。**（实测 + 推断）

---

## 4. 资源清单（实测，`du -sh` / `ls -l`）

| 路径（相对 `Contents/Resources/`） | 体积 | 内容 |
|---|---|---|
| `Assets.car` | 2.9M | 27 条目：app 图标 16→1024、`JaplosIcon_Assets/{SunnyEgg,V2Badge}`、4 个颜色资源 |
| `UserGuide/` | 3.1M | `index.html` 3,244,222 字节（18 章）、`manifest.json`、`guide-version.txt`（`1.1.70`） |
| `JaplosIcon.icns` | 1.2M | 应用图标 |
| `Awakening/` | 676K | 5 个音色 wav：`orbital` `guidance` `neon` `soft` `pulse` |
| `Bailongma_BailongmaAgentRuntime.bundle` | 256K | `Prompts/**/*.md`（系统提示词分片）、`Injection/scenes.json` |
| `Bailongma_BailongmaKernel.bundle` | 172K | `BuiltinSkills/`（install-application、skill-creator、browser-skill）、`software-catalog.json` |
| `Bailongma_JaplosV2App.bundle` | 1.2M | `AlarmClock.usdz`（3D 闹钟模型） |
| `VoicePresets/SavedVoices.json` | 8K | 7 个音色 profile + 34 项 voiceEffects 参数 |

`Contents/` 另有 `Helpers/JaplosDaemon.app`、`_CodeSignature/`、`CodeResources`。

---

## 5. 配色（实测 token + 推断映射）

### 5.1 资源层：UI 没有语义色（实测）

`assetutil --info Assets.car` 共 27 条，全部 `AssetType` 为 `Color` / `Image`，且颜色全部挂在图标命名空间下：

| 资源名 | Colorspace | 分量 |
|---|---|---|
| `JaplosIcon_Assets/Color-1` | extended gray | `1, 1`（纯白） |
| `JaplosIcon_Assets/Color-2` | p3 | `0.025, 0.027, 0.030, 1`（≈ #060607） |
| `JaplosIcon_Assets/Color-3` | gray gamma 22 | `0.192, 1`（≈ #313131） |
| `JaplosIcon_Assets/Color-4` | gray gamma 22 | `0.078, 1`（≈ #141414） |

→ 这四色是**图标本体**的黑白灰阶，不是界面色。**推断：主界面的颜色由 SwiftUI 代码里的 `Color(...)` 直接定义，`Assets.car` 里没有可读的语义色板。**

（附注：`Authoring Tool` 显示 `Xcode 27.2 (27B52)`、`CoreUI-1011.4`、`SchemaVersion 2`；`PlatformVersion 13.0`，与 `LSMinimumSystemVersion` 一致。）

### 5.2 唯一可读的完整色板：内置《使用指南》的 CSS（实测）

`UserGuide/index.html` 只有一个 `<style>` 块（12,586 字符 / 122 行），`:root` 定义 8 个 token：

```css
:root {
  color-scheme: light;
  --paper:  #fffdf7;   /* 纸面底 */
  --sidebar:#191919;   /* 侧栏深底 */
  --ink:    #22201c;   /* 正文墨色 */
  --muted:  #706a60;   /* 次要文字 */
  --line:   #e8e1d3;   /* 1px 分隔线 */
  --accent: #795200;   /* 深棕：链接/小标题 */
  --soft:   #fff2bf;   /* 浅黄：hover 底/示例块 */
  --yolk:   #ffcf24;   /* 主黄：选中态/主按钮 */
  font: 15px/1.85 -apple-system, BlinkMacSystemFont, "PingFang SC",
        "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
}
```

其余出现的小面积色（实测，按次数）：`#211b0c`（黄底上的文字）、`#f4bd0b`（主按钮 hover）、`#ad7200`（focus 环）、`#25231f`（搜索框底）、`#49443b`（搜索框边）、`#302b22`（侧栏 hover）、`#33302b` / `#3c372e` / `#40382c` / `#514632`（侧栏与弹窗的边框灰阶）、`#f9f5e9` `#c2b9a9` `#b2aa9d` `#bbb3a6` `#ded5c6` `#766e60`（深底上的次级文字梯度）、`#161616`（图片弹窗底）、`#080706df`（backdrop）、`#16120a80`（移动端 scrim）。

**重要限定（推断）**：这份 CSS 是 app **内置使用指南（Web 文档）**的样式，由 Japlos 团队自己写、随 app 一起分发，可以当「官方设计意图的书面记录」；但它不是 SwiftUI 代码本身，主界面是否逐值沿用属于**推断**，不是实测。

### 5.3 从截图能确认的（实测文件 + 推断观感）

`index.html` 内联 9 张 PNG（`data:image/...;base64`），已解出到 `/tmp/japlos_guide/img00..08.png`，caption 明确标注它们是 app 真实窗口：

| 文件 | 像素 | 指南说明 |
|---|---|---|
| `img01.png` | 1911×1164 | Japlos 完整主窗口：右上角查看连接状态、连接微信与切换交流方式 |
| `img04.png` | 1059×684 | 语音设置完整窗口：输入设备、语音识别、语音合成与回复语速 |
| `img05.png` | 1913×1166 | 文字对话完整窗口：消息记录、输入框、附件入口与当前模型 |
| `img06.png` | 1831×923 | 智能体声音调音台：声线、**34 项控制**、试听与保存 |
| `img07.png` | 1914×1163 | 模型设置完整窗口：服务商、密钥、对话模型、API 协议与连接地址 |
| `img08.png` | 1914×1160 | 微信连接完整窗口：手机微信扫码 |

1911 宽对应 Retina 2x → 逻辑窗口宽约 **956pt**（推断，但比例可靠）。

---

## 6. 字体与字号层级（实测）

- 字体栈（实测，`UserGuide` CSS）：`-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif`
- 二进制里出现 `PingFangSC-Regular` 字符串（实测，`strings` 命中），说明原生侧也显式引用过苹方
- 基础字号/行高：`15px / 1.85`

实测字号档位（`grep -oE 'font-size:[^;]+' | sort | uniq -c`）：

| 尺寸 | 次数 | 用途（对应选择器） |
|---|---|---|
| 9px | 2 | 缩略图提示 `.zoom-hint` |
| 10px | 9 | nav 分组标题、页脚、`kbd`、`.notes h3` |
| 11px | 9 | `.eyebrow`、topbar、`.topic-card>span`、步骤序号 |
| 12px | 8 | 侧栏导航项、`.notes ul`、`.example`、按钮 |
| 13px | 6 | `.home-link`、`.section-heading p`、`.aside-notes>p` |
| 14px | 4 | `.steps p`、`.chapter-pager` |
| 15px | 3 | 正文、`blockquote`、`.chapter-intro` |
| 16px | 3 | `.hero-description`、`.topic-card strong` |
| 18px | 3 | `.card-arrow`、搜索结果标题、`.section-heading h2` |
| 20px | 2 | `h2` 区块标题 |
| 34px | 1 | `.note-index`（`italic 34px Georgia, serif`，唯一衬线体） |
| 48px | 2 | 窄屏 hero |
| `clamp(38px,4.4vw,66px)` | 1 | hero 主标题 |
| `clamp(29px,3.3vw,43px)` | 1 | 章节主标题 |

字重（实测）：`400 / 500 / 550 / 580 / 600 / 750` —— 出现 550、580 这种中间字重，是大标题「不糊也不重」的关键。

字距（实测）：hero `-2.7px`、章节标题 `-1.1px`、`h2` `-0.3px`；小字反向加宽 `1px / 1.7px / 2px / 3px`（brand 的 `letter-spacing:3px`）。

行高（实测）：正文 `1.85`、`.chapter-intro` `2.05`、`.steps p`/`.search-result-excerpt` `1.95`、`hero h1` `1.27`、章节标题 `1.4`。

---

## 7. 间距与栅格（实测）

| 项 | 值 | 来源（CSS 选择器） |
|---|---|---|
| 侧栏宽 | `266px`（`padding:31px 22px 0`） | `.sidebar` |
| 侧栏品牌区 | 图标 `46×46`、`gap:12px`、`margin:0 7px 28px`、`letter-spacing:3px` | `.brand` |
| 搜索框 | `padding:8px 10px`、`radius:8px`、`gap:7px` | `.search-box` |
| 导航分组 | 组标题 10px + `padding:0 12px 7px`；项 `padding:7px 12px`、`radius:6px`、`margin-bottom:2px` | `.nav-group` |
| 顶栏 | `height:66px`、`margin:0 48px`、`border-bottom:1px`、字号 11px | `.topbar` |
| 内容区 | `max-width:1296px`、`padding:0 56px` | `main` |
| Hero | `padding:15px 0 45px`；副文案 `margin-top:25px`、`line-height:1.9` | `.hero` |
| 话题卡网格 | 2 列、`gap:14px` | `.topic-grid` |
| 话题卡 | `padding:22px 25px`、`min-height:124px`、`radius:9px` | `.topic-card` |
| 章节导语 | `max-width:900px`、`margin-top:21px`、`line-height:2.05` | `.chapter-intro` |
| 双栏阅读 | `1.08fr 1fr`、`gap:55px`、`margin-top:42px` | `.reading-columns` |
| 编号步骤 | `padding:0 0 25px 41px`；序号 `width:25px` + `border-top:2px solid` | `.steps li` |
| 示例块 | `border-left:3px`、`radius:0 7px 7px 0`、`padding:21px 24px` | `.example` |
| 章节翻页 | `margin-top:40px`、`padding-top:24px` | `.chapter-pager` |
| 页脚 | `margin:62px 56px 0`、`padding:23px 0`、字号 10px | `.page-footer` |
| 图片弹窗 | `radius:12px`、`width:calc(100vw - 48px)`、工具条 `height:62px` | `dialog` |
| 断点 | `1600px`（`padding:0 66px`）、`1100px`（侧栏 239px、`main padding:0 32px`）、`820px`（侧栏抽屉化）、`580px`（`padding:0 22px`） | `@media` |

---

## 8. 圆角与描边（实测）

实测出现过的 `border-radius` 全量：`5px / 6px / 7px / 8px / 9px / 12px`，以及 `50%`（`status-dot` 5×5 圆点）。

- 小按钮 / 标签 / kbd：5–6px
- 列表项、导航项、示例块右端：6–7px
- 卡片：9px
- 模态：12px

描边策略（实测）：全站分隔一律 `1px solid var(--line)`（`.topbar`、`.notes`、`.start-note`、`.chapter-pager`、`.page-footer`、`.search-result`）。**CSS 里没有一处 `box-shadow` 用于抬升卡片**；只有搜索框 focus 用 `0 0 0 2px #ffcf2426`、弹窗 backdrop 用 `backdrop-filter: blur(5px)`。

可访问性细节（实测）：`:focus-visible { outline: 3px solid #ad7200; outline-offset: 4px; }` —— 3px 描边 + 4px 偏移，比常见的 2px 环更清晰。

---

## 9. 动效（实测参数 + 不可测部分）

实测（`UserGuide` CSS 全量过渡声明）：

| 场景 | 参数 |
|---|---|
| 话题卡 hover 底色 | `transition: background .15s` |
| 移动端侧栏抽屉 | `transition: transform .2s` |
| 页面内锚点跳转 | `html { scroll-behavior: smooth }` |
| 降低动效 | `@media (prefers-reduced-motion: reduce) { html{scroll-behavior:auto} *{transition:none !important} }` |

CSS 里**没有** `@keyframes`、没有位移+缩放叠加、没有 spring 曲线。

原生侧只能确认「动效是核心模块」而拿不到数值（实测文件存在 / 数值不可测）：

```
JaplosV2App/V2LyricSurface+Animation.swift
JaplosV2App/V2AlarmWorkspaceMotion.swift
```

`nm` 导出 197,604 条符号，但 SwiftUI 里的 `cornerRadius`/`spacing`/`duration` 常量已编译进指令，**不可测**——本文不编造这些数字。

---

## 10. 设置页分组结构（实测：符号名 + 指南章节）

来源命令：`nm -arch arm64 -U ... | xcrun swift-demangle --simplified | grep -i settings | grep -oE '[A-Za-z]*Settings[A-Za-z]*' | sort | uniq -c`。

去重后的类型计数（节选，数字为该符号在表中出现次数，可作为「模块权重」参考）：

| 类型 | 次数 | 类型 | 次数 |
|---|---|---|---|
| `SettingsSettingsRow` | 1052 | `SettingsToolView` | 121 |
| `SettingsVoiceSettingsModel` | 371 | `SettingsAgentVoiceSourcePanel` | 115 |
| `SettingsCatalogNotice` | 357 | `SettingsSpeechVoiceSelection` | 104 |
| `SettingsCatalogValue` | 337 | `SettingsSkillView` | 102 |
| `SettingsSecretField` | 289 | `SettingsModelConnectionFields` | 99 |
| `SettingsSavedVoicePresets` | 289 | `SettingsMCPEditor` | 99 |
| `SettingsSettingsSection` | 275 | `SettingsModelConnectionsView` | 96 |
| `SettingsVoiceSettingsView` | 233 | `SettingsGuidanceMixerControls` | 86 |
| `SettingsCatalogCard` | 232 | `SettingsUpdateView` | 78 |
| `SettingsSettingsSaveStatus` | 211 | `SettingsEffectFader` | 78 |
| `SettingsMCPModel` | 169 | `SettingsModelCurrentView` | 75 |
| `SettingsCategory` | 163 | `SettingsModelMenuLabel` | 74 |
| `SettingsCatalogEmpty` | 163 | `SettingsModelProviderPreset` | 73 |
| `SettingsMCPView` | 156 | `SettingsToolEntry` | 72 |
| `SettingsAgentVoiceSettingsView` | 155 | `SettingsSidebar` | 69 |
| `SettingsModelSettingsView` | 140 | `CapabilitySettingsView` | 62 |

对应的 Swift 源文件名（实测，`strings` 里未剥离的 `#file` 路径）：

```
JaplosV2App/V2SettingsSidebar.swift
JaplosV2App/V2SettingsModelSettingsView.swift
JaplosV2App/V2SettingsVoiceSettingsView.swift
JaplosV2App/V2SettingsAgentVoiceSettingsView.swift
JaplosV2App/V2SettingsToolView.swift
JaplosV2App/V2SettingsSkillView.swift
JaplosV2App/V2SettingsMCPView.swift
JaplosV2App/V2SettingsUpdateView.swift
JaplosV2App/V2CapabilitySettingsView.swift
JaplosV2App/V2SidebarToolShelf.swift
```

**由此可确认的设置页三段式结构（实测符号 + 推断组合）**：

1. `SettingsSidebar` + `SettingsCategory` —— 左侧**分类目录**，不是平铺列表；
2. 右侧为 `SettingsCatalogCard` 承载的**卡片流**，卡内是 `SettingsSettingsSection` 分组 + `SettingsSettingsRow` 行（左标签右控件）；
3. 有 `SettingsSecretField`（密钥类字段单独控件）、`SettingsSettingsSaveStatus`（保存状态常驻）、`SettingsCatalogEmpty` / `SettingsCatalogNotice`（空态与提示态）。

分组内容由指南章节 + 截图 caption 交叉印证（实测文案）：**语音（输入设备 / 语音识别 / 语音合成 / 回复语速）、智能体声音（声线 / 34 项控制 / 试听与保存）、模型（服务商 / 密钥 / 对话模型 / API 协议 / 连接地址）、工具、技能、MCP、更新、能力**。

`manifest.json`：`{"version":"1.1.70","format":"html","chapters":18,...}` —— 指南 18 章，章节标题即产品面地图：

```
第一次使用 / 认识主界面 / 用声音交谈 / 用文字精确表达 / 执行本机命令 /
读取、整理与写入文件 / 搜索公开网络信息 / 把复杂工作交给任务 / 用技能复用工作方法 /
调出自己的回复音色 / 配置与切换对话模型 / 安排提醒与定时执行 /
通过微信连接 Japlos / 通过飞书连接 Japlos / 飞书没有回复时怎样排查
```

其他 UI 结构线索（实测字符串）：`sidebar.calendar.disclosure`、`sidebar.downloads`、`_sidebarsHidden`（侧栏可折叠 / 可隐藏）。

---

## 11. 品牌语气（实测，可反哺视觉）

- `Awakening/` 五个音色 wav 名为 **orbital / guidance / neon / soft / pulse** —— 一套「轨道 / 霓虹 / 脉冲」的科幻词表。
- `VoicePresets/SavedVoices.json` 的 7 个 profile 显示名：`云舟 · 轨道通讯`、`未来感小何`、`未来感云舟`、`小何 · 银幕管家`、`小何 · 星舰中枢`、`小何 · 轨道通讯`、`小何 · 全息意识`（`defaultProfileID = japlos.custom.preset.future-xiaohe`）。
- `voiceEffects` 键共 **34 项**（attack, bass, brightness, chorus, compression, crush, damping, delayTime, distance, drive, echo, feedback, formant, highCut, lowCut, makeup, mid, midFrequency, modRate, noise, pan, pitch, release, reverbSize, reverbTime, ring, ringFrequency, robot, space, tempo, threshold, tremolo, volume, width）——与截图 caption「34 项控制」**完全对上**，互为验证。

→ 品牌调性：**冷科幻命名 + 暖纸面界面**。视觉上克制（米黄纸 + 细线），命名上放飞（星舰/全息/轨道）。

---

## 12. 卸载与收尾（实测）

```bash
hdiutil detach /Volumes/Japlos-v2
# "disk6" ejected.
# detach_exit=0
ls -la /Volumes
# drwxr-xr-x 3 root wheel 96 ... .
# lrwxr-xr-x 1 root wheel 1 ... Macintosh HD -> /
# (no japlos mount)
test -d /Volumes/Japlos-v2 && echo 仍存在 || echo 已卸载   # → 已卸载
```

---

## 13. 无法确认的部分（明确列出，不编造）

| 项 | 为什么 |
|---|---|
| SwiftUI 里的 `cornerRadius` / `spacing` / 动画 duration 具体数值 | 已 strip，编译进指令，无源码、无资源文件可读 |
| 主界面是否逐值复用指南 CSS 的 token | 只能证明「同一品牌、同一团队、随包分发」，不能证明 1:1 |
| 深色模式色板 | `Info.plist` 无 `NSRequiresAquaSystemAppearance`；二进制里 `moon` 仅 1 次子串命中（弱证据，不足以结论） |
| 图标是否为 SF Symbols | 只命中 `list.bullet` `plus` `xmark` `checkmark` `calendar` `bell` `folder` `doc.text` 等子串，且 `mic` 的 276 次明显是 `dynamic` 之类词的误命中 → 只作弱证据 |
| 本地化文件 | 全盘 `find -name '*.strings' -o -name '*.stringsdict'` 无结果，中文文案直接内嵌二进制 |

---

## 14. 给小组件界面的 10 条具体建议

| # | 建议（可直接用的值） | 依据 |
|---|---|---|
| 1 | **底色用暖白 `#FFFDF7`，不要纯白**；导航/侧栏用深色 `#191919`，形成「深导航 + 暖白内容」的明暗分层 | 实测 `UserGuide/index.html` `:root --paper/--sidebar`，且 `.sidebar` 整块 `background:var(--sidebar); color:#f9f5e9` |
| 2 | **只留一个强调色**：主黄 `#FFCF24` 用于实心块（选中态/主按钮），深棕 `#795200` 用于链接与小标题；黄底上的文字固定 `#211B0C` | 实测：`[data-nav][aria-current=page]{background:var(--yolk);color:#211b0c}`、`.primary-link` 同款；`.quiet-link`/`.eyebrow` 用 `--accent` |
| 3 | **分隔靠 1px 细线，不靠阴影**：`1px solid #E8E1D3`；整份指南 CSS 无一例 `box-shadow` 用于抬升 | 实测：`.topbar`/`.notes`/`.start-note`/`.chapter-pager`/`.search-result` 全部 `border-top/bottom:1px solid var(--line)` |
| 4 | **字号收敛到 5 档**：11（标签，字距 1–2px）/ 12（次要）/ 13（导航与常规）/ 15（默认正文，行高 1.85）/ 20（区块标题）；小组件内不超过这 5 档 | 实测字号统计：9/10/11 ×9、12 ×8、13 ×6、14 ×4、15 ×3、16 ×3、18 ×3、20 ×2 |
| 5 | **中文行高比英文松**：正文 1.85–1.95，导语类长文 2.05，标题 1.27–1.4 | 实测：`body` `15px/1.85`、`.chapter-intro` `line-height:2.05`、`.hero h1` `1.27`、章节标题 `1.4` |
| 6 | **圆角只用 4 档**：5（小按钮/标签）、7（列表项）、9（卡片）、12（模态）；不要 2px，也不要 ≥16px | 实测 `border-radius` 全量分布：5/6/7/8/9/12 + `50%` |
| 7 | **卡片密度**：卡片 `padding:22px 25px`、`min-height:124px`、内距 `gap:14px`、标题 16px/字重 500、序号 11px 置于左上、箭头 18px 绝对定位 `right:23px top:22px` | 实测 `.topic-grid{gap:14px}`、`.topic-card{padding:22px 25px;min-height:124px;border-radius:9px}`、`.topic-card strong{font-size:16px;font-weight:500}`、`.card-arrow{right:23px;top:22px;font-size:18px}` |
| 8 | **动效只用两档**：底色变化 150ms、位移（抽屉）200ms；不做位移+缩放叠加，不做循环动画；必须挂 `prefers-reduced-motion` 关闭 | 实测 `transition:background .15s`、`transition:transform .2s`、`@media(prefers-reduced-motion:reduce){*{transition:none!important}}`；CSS 无 `@keyframes` |
| 9 | **设置类界面照抄三段式**：左侧分类目录（`SettingsSidebar`）→ 内容区卡片（`SettingsCatalogCard`）→ 卡内分组（`SettingsSettingsSection`）+ 一行一项（`SettingsSettingsRow`，左标签右控件）；密钥等敏感字段单独一种控件，保存状态常驻可见 | 实测 demangle 符号计数：`SettingsSettingsRow` 1052、`SettingsCatalogCard` 232、`SettingsSettingsSection` 275、`SettingsSecretField` 289、`SettingsSettingsSaveStatus` 211、`SettingsSidebar` 69 |
| 10 | **图标单色线性、随字号走**：文字 11–13px 时配 12–14px 图标，不用彩色插画图标；品牌图形只保留 app icon / `SunnyEgg` / `V2Badge` 三件 | 实测 `Assets.car` 27 条里 UI 图标为零（只有图标本体与品牌图形）；二进制子串命中 `list.bullet`/`plus`/`xmark`/`checkmark`/`calendar`/`bell`/`folder`/`doc.text`（弱证据，见 §13） |

补充一条排版口径（非组件可用）：大标题字重取 **550–580** 而不是 700，字距取负值（hero `-2.7px`、章节 `-1.1px`），小字反向加宽 1–3px。依据：实测 `font-weight:550` / `580` 与 `letter-spacing` 分布，见 §6。

---

## 15. 复现命令

```bash
# 1 定位
mdfind -name "Japlos"
ls -d /Applications/Japlos*.app

# 2 只读挂载
DMG="$HOME/Library/Containers/com.tencent.xinWeChat/Data/Documents/xwechat_files/wxid_c65p8oiwmyz912_9e0f/temp/drag/Japlos-v2-1.1.70-arm64.dmg"
hdiutil imageinfo "$DMG"
hdiutil attach -nobrowse -readonly "$DMG"

# 3 形态判定
ls -l /Applications/Japlos-v2.app/Contents/Resources/app.asar   # 不存在
ls /Applications/Japlos-v2.app/Contents/Frameworks               # 只有 Sparkle.framework
file /Applications/Japlos-v2.app/Contents/MacOS/Japlos-v2        # Mach-O arm64
plutil -p /Applications/Japlos-v2.app/Contents/Info.plist

# 4 色板 / 图标资源
assetutil --info /Applications/Japlos-v2.app/Contents/Resources/Assets.car > /tmp/car.json

# 5 指南 CSS 与截图
python3 -c "import re;h=open('/Applications/Japlos-v2.app/Contents/Resources/UserGuide/index.html',encoding='utf-8').read();print(re.search(r'<style>(.*?)</style>',h,re.S).group(1))"

# 6 设置页类型
nm -arch arm64 -U /Applications/Japlos-v2.app/Contents/MacOS/Japlos-v2 \
  | awk '{print $3}' | grep '^_\$s' | xcrun swift-demangle --simplified \
  | grep -i settings | grep -oE '[A-Za-z]*Settings[A-Za-z]*' | sort | uniq -c | sort -rn

# 7 卸载
hdiutil detach /Volumes/Japlos-v2
```
