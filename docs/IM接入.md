# IM 接入：飞书 / 钉钉 / 企业微信

> 只讲一件事：**一条 IM 消息怎么走到管家里，以及这条路上哪几步不许省。**
> 每条结论后面都跟着能在 node 里跑的判据（`tests/suite-im-v2.mjs`）。

---

## 0. 一句话：被动接收，零轮询

「把 AI 接进飞书/钉钉/微信群」这件事，实现方式有两条路：**轮询**（每分钟去拉未读）
与 **webhook**（平台推一条，我们处理一条）。

本包只做后面那条。理由不是偏好，是它与仓库的一条铁律直接冲突：

> `src/` 里不出现 `setInterval` / `setTimeout` / `ctx.timer.*` 做周期性工作。

轮询一旦落地，进程只要活着就在产生请求，用户关掉界面也停不下来，
而"停机维护"在这个包里没有入口。webhook 反过来：**没有请求进来就没有任何动作**。
进程在机房常驻，但它不主动找活。

所以「AI 常驻在机房」与「零定时器」并不矛盾 —— 冲突只发生在轮询那种实现方式上。
判据（`tests/suite-im-v2.mjs` ⑦ 段）：`src/im/` 与 `src/knowledge/` 里
`setInterval` / `setTimeout` / `setImmediate` **零命中**（先剥注释再扫）。

---

## 1. 处理链的六道闸，顺序不可换

```
POST /api/dsh-butler/im/inbound/<platform>
    │
    ├─ P-1 体积闸         超过 256 KiB → 413，不验签、不解析（见 §5）
    ├─ P0 传输层验签      签不上 → 400，body 一个字段都不拿来判身份
    ├─ P1 形状归一        认不出 → 400
    ├─ P2 去重            重复 → 200 deduped / 重放 → 400 replayed
    ├─ P3 身份反查        认不出 → 静默丢弃 + 审计（200）
    └─ P4 触发规则        不该理 → 静默丢弃（白名单外落审计，未 @ 不落）
```

### P0 为什么必须排在 P2 之前

入站 body 里有个 `sender` 字段，写着「我是谁」。那串字是**请求方自己填的**：

```bash
curl -X POST .../im/inbound/feishu -d '{"event":{"sender":{"sender_id":{"open_id":"ou_boss"}},...}}'
```

如果先按 `sender` 去 `imAccounts` 里匹配、拿到岗位再判权限，那么这个伪造的
`sender` 直接换到老板的权限。**传输层不验签，身份层加多少校验都拦不住。**

代码里这条约束是硬的：`src/im/identity.js` 的 `resolveMember()` 要求调用方传
`verified: true`，否则直接返回 `E_IM_UNVERIFIED`。这不是防君子 —— 它把
「忘了验签」从一个要 review 才发现的疏漏，变成一次立刻会红的返回值。

判据：
```
IM 入站必须先验签再反查身份：伪造 sender 不许匹配上 imAccounts
```
`tests/suite-im-v2.mjs` 里对应两条：`反查：没验签直接拒` 和
`签名伪造 → 400，且承接方一次都没被调用（P0 先于 P2）`。

---

## 2. 三家签名各是什么

三家都归到同一个形状 `{ ok, reason }`，但算法完全不同 —— 尤其**三个方向容易搞反**。

### 飞书 / Lark

```
signature = sha256(timestamp + nonce + encryptKey + rawBody)   // hex 小写
```

- 三个头：`X-Lark-Signature` / `X-Lark-Request-Timestamp` / `X-Lark-Request-Nonce`。
- 拼接**没有分隔符**，自己加一个会得到另一串值，两边永远对不上。
- 签的是 **rawBody（原始字节）**。所以 `src/web/routes.js` 的 `imInboundRoute`
  自己读字节、自己 `JSON.parse`，**不走** `readObjectBody` —— 那个函数把原文丢掉，
  而原文正是要算的东西。重新序列化一遍（键顺序可能变）会算出不同的签名。

### 钉钉

```
sign = base64(hmac_sha256(key = appSecret, msg = timestamp + "\n" + appSecret))
```

- **与飞书方向相反**：飞书把密钥拼在消息里，钉钉把密钥当 HMAC 的 key。
- `sign` 与 `timestamp` 都在 **body** 里，不在头里。所以必须解析 body 才能验签。
  这不与「先验签再信任 body」矛盾：验签用的是 body 的字节，签不上就整包丢，
  解析出来的字段一个都不参与身份判定。

### 企业微信

```
msg_signature = sha1(sort(token, timestamp, nonce, encrypt).join(''))   // hex 小写
```

- **排序，不是固定顺序**。写成 `token+timestamp+nonce+encrypt` 会在
  timestamp 与 nonce 的字典序颠倒时算出不同的值 —— 而那很常见。
- 签的是 body 里的 **`encrypt` 字段**，不是整个 body。
- 这三个参数在 **query** 里，不在头里。

### 三条共同纪律

| 纪律 | 不这么做的后果 |
| --- | --- |
| **时间窗**（默认 ±5 分钟） | 截获一次合法请求，明天还能再用一次 |
| **常量时间比较**（`timingSafeEqual`） | 逐字节 `===` 提前返回，泄漏「前几位对了」 |
| **缺参数就是失败** | 任何一处 `if (x)` 短路 = 「把那个头删掉就免签」 |

时间戳只认**秒级**十进制（`/^\d{1,11}$/`）。接受毫秒级等于把窗口放大一千倍
（13 位毫秒数当秒数读，永远不会过期）。

---

## 3. 触发规则

| 情形 | 动作 | 落审计 |
| --- | --- | --- |
| 白名单外 | 静默丢弃 | **是** |
| 群聊里没 @ 机器人 | 静默丢弃 | 否 |
| 单聊 | 直接响应 | — |
| 群聊里 @ 了 | 响应 | — |

### 「静默」的意思

不是「不响应」，是**连错误提示都不回**。

- 群里对一条没 @ 的消息回一句「请 @ 我」是最讨人厌的机器人行为；
- 白名单外的人回一句「你没权限」等于告诉他这里有东西，还给了他一个
  「确认自己被拉黑」的反馈回路。

### 白名单外为什么反而要落审计

它是**信号**。有人反复发消息却不在白名单里，可能是新同事还没绑账号（要人去补），
也可能是有人在试探（要看频率）。这两件事只能从审计里看出来 —— 因为界面上永远是静默的。

审计条目只写判定事实，**不写正文**：审计文件会被读出来给人看，而 IM 正文里可能有
报价、名字、客户信息。为了排查"谁在敲门"而把内容存下来，是把一个权限问题
换成一个数据泄漏问题。

### 顺序：白名单判定在 @ 判定之前

群里 @ 了但不在白名单 —— 仍然丢。否则「@ 一下就能进」等于没有白名单。

---

## 4. 去重：两个维度，两张**不合成**的表

三家平台的重投是**正常行为不是异常**：飞书 3 秒没拿到 200 会重发，
企微超时重试三次，钉钉也有重试窗口。

但"重复"有两种，防的东西不一样，判据的形状**相反**：

| | `message_id` 表 | `nonce` 表 |
| --- | --- | --- |
| 防的是 | 平台重投 / 重启后原样重放 | 同一次请求换个 message_id 再发 |
| 命中时 | **丢弃这条消息**（它是重复的，不是攻击） | 四格表判定（见下） |
| 满了时 | 按时间淘汰最旧（**缓存**语义） | **拒绝新请求**（**安全**语义） |
| 窗口 | 按条数（512） | 按时间（≤ 5 分钟） |
| 持久化 | **是** | 否 |

一个"满了淘汰最旧"对一个"满了必须拒绝"—— 塞进同一个 Map，必然有一边是错的。
而错的那一边不会报错，只会静默失效。所以是两张表。

### 4.1 四格判定表（这一节是整套去重的核心）

平台重投有两种形态：

- **原样重发**：同 nonce、同 message_id、同 timestamp（飞书超时重试用这种）
- **重新签名后重发**：新 nonce、新 timestamp、同 message_id

如果"nonce 命中就拒"，第一种会被判成攻击 → **正常消息被丢**。
而丢消息比"重复触发一次"严重得多：前者用户以为系统坏了，后者只是多跑一次。

所以判据是组合的 —— 只有「nonce 旧 而 message_id 新」才是重放：

| nonce | message_id | 结论 | HTTP |
| --- | --- | --- | --- |
| 新 | 新 | 正常 | 200 `im-answered` |
| 新 | 旧 | 平台重新签名后重投 | 200 `im-deduped` |
| 旧 | 旧 | 平台原样重投 | 200 `im-deduped` |
| 旧 | **新** | **重放攻击** | 400 `im-replayed` |

判据：`F2 ①–⑤` 五条（含超窗后 nonce 可用）+ `F2 端到端` 三条。

### 4.2 nonce 表满了为什么拒、不淘汰

「满了就淘汰最旧」是缓存的本能写法。在**安全表**上它是一条攻击路径：
攻击者先灌满表，把目标 nonce 挤出去，再重放那一条。

所以满了直接 `400 im-nonce-table-full`，让运维去调 `nonceLimit` 或查异常流量。
判据：`F2 ⑥`（满了拒绝）+ `F2 ⑦`（表满之后旧 nonce 仍被记住）。

### 4.3 钉钉没有 nonce

钉钉协议里只有 `timestamp` + `sign`，**没有 nonce 字段**。
所以对钉钉，「nonce 旧 + message_id 新」这一格永远不会命中 ——
重放防护只靠 **message_id 表 + 签名时间窗（±5 分钟）**。

这不是漏读，是协议事实。`nonceOf('dingtalk', …)` 返回空串，去重层跳过 nonce 检查。
判据：`F2 ⑧`。

### 4.4 nonce **是**做重放防护的（这句话以前是反的）

> 早先的文档写过「nonce 仅参与签名，不做重放防护」。
> **那句话在 F2 修完之后就是假话**，已删除。
>
> 现在的口径：**nonce 在 `SIGN_WINDOW_MS`（5 分钟）窗口内查重**，
> 与 `message_id` 表组合成四格判定。两个都在防重放，只是防的形态不同。

### 4.5 持久化：message_id 表落盘，nonce 表刻意不落盘

```
$DSH_HOME/butler/im-dedupe.json     ← 与 settings.json / org.json 同级
{ "version": 1, "savedAt": "...", "messageKeys": [ ... ] }
```

- 路径走 `dirname(workOrderRoot)` 派生（`src/im/dedupe.js` 的 `dedupePath`），
  **不新拼字面量**——拼错就是"写到另一个目录去了"，而那种错不会报错，
  只表现为"重启后去重没生效"。
- **写盘失败不让入站失败**：去重是优化，不是正确性前提。失败就退回内存并 warn。
  判据：`F1：写盘失败不抛、也不让 remember 失败`。
- 存档读坏了当空表 + 一条 warn（"读坏了"和"没存过"必须能分辨）。
  判据：`F1：存档坏了当空表且留一条 warn`。

**nonce 表不落盘的理由**：它只覆盖 5 分钟窗口，而一次重启要跨过那个窗口才会丢数据；
更要紧的是，把可能已经过期的表载入进来比空表更危险（以为在防，实际防的是昨天）。
重启后的 5 分钟内，重放防护由 message_id 表（已持久化）+ 时间戳窗口共同承担。

### 4.6 两条"不许合并"的其余设计

| 设计 | 理由 |
| --- | --- |
| 键 = `platform \0 chatId \0 messageId` | 只按 messageId 会让飞书与钉钉的自增数字互撞 |
| 判断与写入在同一次同步调用里 | 不存在两条回调同时通过检查的窗口 |
| **重复投递回 200** | 回 4xx/5xx 会被当成"没收到"，平台一直重投到放弃，日志全红，真故障被淹 |
| **重放回 400** | 它不是"重投"，是"这个请求不该被接受"。回 200 会让攻击者看不出被拦 |
| 失败**不回滚**占位 | 回滚会让平台重投时再跑一遍，「失败一次」变成「失败 N 次」 |

---

## 5. 入站体积闸：在验签之前拒

上限 `IM_INBOUND_MAX_BYTES = 256 KiB`（`src/web/routes.js`）。两道：

| 道 | 位置 | 挡什么 |
| --- | --- | --- |
| ① `Content-Length` | 不读 body 就拒 | 声明超限的请求连字节都不进来 |
| ② 边读边数字节 | `for await` 里，超限即 `break` | chunked 不带 Content-Length 的情况 |

**位置这么要紧的原因**：验签要算 HMAC（sha256 / hmac-sha256 / sha1），
8MB 的 HMAC 是实打实的 CPU。校验一个不该接受的请求的签名，本身就是浪费。

超限即 `413 im-body-too-large`，**不验签、不解析**。

判据：
- `体积闸：声明超限 → 413`（回的是 `im-body-too-large` 而不是 `im-bad-signature`，
  说明没走到验签）
- `体积闸：chunked 不带 Content-Length 也拦得住`
- `体积闸：正常大小的坏 JSON 仍走 400`（没把正常请求也拦掉）
- `体积闸在 P1 归一之前：超限请求不进入 handleInbound`

---

## 6. 配置

`runtime.im` 这一段由装配层注入（`src/web/index.js` 建 `imInboundRoute` 时读）：

| 键 | 说明 |
| --- | --- |
| `secrets.feishu.encryptKey` | 飞书事件订阅的 Encryption Key（不是 App Secret） |
| `secrets.dingtalk.appSecret` | 钉钉的 App Secret |
| `secrets.wecom.token` | 企业微信的 Token（不是 EncodingAESKey，后者是解密用的） |
| `allowlist` | 允许说话的成员 id 数组。**空数组 = 谁都不理**，不是全放行 |
| `botOpenId` | 飞书机器人的 open_id，判 @ 用 |
| `botName` | 企业微信机器人名，判 @ 用（企微没有结构化 mentions） |
| `dedupe` | `createDedupe()` 的实例。不给时由路由层按 `workOrderRoot` 造一个**持久化**的（见 §4.5）；只在测试里显式注入 |
| `onMessage` | 承接方。默认落一张 **draft 单**（见下） |

**没配密钥时回 503，不跳过验签。** 回 200 会让平台认为投递成功、用户以为接好了，
实际一条都没进来。

### `createDedupe()` 的选项（供测试与运维调）

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| `limit` | 512 | `message_id` 表条数上限，超了按插入序淘汰 |
| `nonceLimit` | 4096 | `nonce` 表条数上限，**满了拒绝新请求**（见 §4.2） |
| `persistPath` | 空 | 空 = 纯内存（测试用）；给了就载入 + 每次占位落盘 |
| `now` | `Date.now` | 时钟注入，只给测试固定窗口用 |
| `onWarn` | 空函数 | 落盘失败 / 存档读坏时的告警出口 |

**没有落盘根时（命令行 / 测试夹具）不会静默写到别处**：`dedupePath('')` 返回空串，
去重器退回内存模式并标 `persisted:false`。

### 默认承接方只建草稿单，不建会话

这条端点可能从公网到达。让它顺手建一个 Agent 会话，等于把远程输入变成
建会话的触发器。所以默认承接方调 `planWorkOrder` 落一张 **draft** 单 ——
推进到 `confirmed` 仍要人在看板上点一次。

「对外动作只出草稿」这条纪律对**入站**同样成立。

---

## 7. 三条路由长在哪儿（防止再被整文件覆盖时误判）

| 导出 | 位置 | 说明 |
| --- | --- | --- |
| `whoamiRoute` | `src/web/routes.js` | `POST /whoami`，服务端说你是谁 |
| `imInboundRoute` | `src/web/routes.js` | `POST /im/inbound/<platform>`，三家共用 |
| `kbSearchRoute` | `src/web/routes.js` | `POST /kb/search`，知识库分域检索 |

它们与 `routes.js` 顶部的四个 import 是**一对**：

```js
import { handleInbound } from '../im/index.js'
import { retrieve } from '../knowledge/index.js'
import { readOrgState } from '../knowledge/org-source.js'
import { auditRoot, recordAudit } from '../core/audit.js'
```

**曾经发生过一次**：函数体还在、这四个 import 被一次整文件回滚抹掉，
而 `npm run smoke` 当时是**绿的** —— 因为冒烟不经过这三条路径。
所以 `tests/suite-im-v2.mjs` 里有一条断言**直接调真 handler**：
缺 import 会当场 `ReferenceError`，不会以"绿"的形式混过去。

排查口诀：**`smoke` 绿不等于这三条路由活着。** 要验就 `node tests/suite-im-v2.mjs`。

---

## 8. 装/不装各是什么行为

| 状态 | 行为 |
| --- | --- |
| 没配 `secrets` | 503 `im-no-secrets`，明确说「入站未启用（不跳过验签）」 |
| 配了 secrets、验签失败 | 400 `im-bad-signature` |
| 验签通过、但认不出 sender | 200 + `drop-not-allowed`（静默）+ 审计 |
| 验签通过、白名单内、单聊 | 200 + `im-answered` |
| 没有承接方（`onMessage` 未注入） | 503，明确说「接上了但没人处理」 |

最后一条值得单说：**不假装处理过**。回 `ok:true` 而不干活，是这个包反复踩的坑。

---

## 9. 已知边界

- **企业微信的解密不在这条链里**。它的 body 是 AES-CBC 密文（`encrypt` 字段），
  解它需要 EncodingAESKey。`normalizeWeCom` 只吃**解完密之后的那一层**，
  对「给了密文却没明文」明确报 `needs-decrypt` —— 不拿密文硬当明文读，
  那样每条消息的正文都会变成一串 base64，看起来像"消息是空的"。
- **个人微信没有 webhook 入站**。`imAccounts` 里可以有 `weixin` 账号
  （那是"这个人的微信 id"），但 `src/im/sign.js` 的 `IM_PLATFORMS` 只有
  `feishu` / `dingtalk` / `wecom` 三个 —— 认不出的平台名回 400，不兜底到"最像的那家"。
- **`imAccounts` 的键名用的是平台 id**，而 `org.json` 的 `validateMember`
  认的是 `src/org/model.js` 的 `IM_CHANNEL_IDS`（九个，含 `weixin` / `lark`）。
  `lark` 与 `feishu` 走同一套验签（`verifySignature` 里两个名字同一条分支），
  但 `imAccounts` 里存的键决定反查走哪个名字 —— 配的时候两边要用同一个。

## 运维须知（t23 复审提出，都不阻塞，但要知道）

### 去重落盘没有 fsync

`im-dedupe.json` 每次 `remember()` 后写盘，但**不调 fsync**。`kill -9` 或断电可能丢最后几条占位。

**为什么不改**：IM 要可用性。fsync 会给每个入站请求加一次同步盘等待，而
「去重是优化，不是正确性前提」——丢了占位最多是多触发一次消息，不是漏处理。
CHANGELOG 已写明这条口径。

### nonce 表满时拒绝，不淘汰

nonce 表上限 4096，**满了就拒新请求**（`nonce-full`），不淘汰旧的。

这是刻意的：淘汰旧的等于给攻击者一条「把旧 nonce 挤出去再重放」的路径。
代价是——**5 分钟内不同 nonce 超过 4096（约每分钟 820+）会开始被拒**。

单公司内部通信到不了这个量，但**阈值未经真实流量验证**。如果哪天出现
`nonce-full`，先看是不是异常流量，再看要不要调 `nonceLimit`。

### 签名时间窗 5 分钟

`SIGN_WINDOW_MS`。超过 5 分钟的请求因时间戳过期被拒，所以 nonce 表窗口也必须 ≤ 5 分钟
（存更久的没用，那些请求本来就进不来）。
