# 路线 C · 动态调试抓包（Japlos v2）计划书

> 起：2026-11-17 12:45 CST ｜ 止：13:45（工作到 13:30，最后 15 分钟成文）
> 授权：用户 m11339「动态调试抓包做，权限全给你」——含启动应用、注入、读运行时数据。
> 状态：进行中

## 一、四个目标（按价值排序，逐条可判「拿到了/没拿到」）

| # | 目标 | 判据 | 为什么只有路线 C 能给 |
|---|---|---|---|
| C1 | 运行时真正发给模型的载荷 | 抓到一份完整请求体（system + user），且把 `{{valueN}}` 至少解出 1 个 | 占位符是运行时填的，盘上是裸的；路线 A/B 都拿不到 |
| C2 | 端点与模型路由 | 真实 host + path + model id + 是否流式 + 工具调用字段名 | 静态只能看到常量字符串，看不到哪次用哪个 |
| C3 | 场景路由的运行时判定 | `scenes.json` 6 条里至少 2 条被实测触发，且抓到判定依据 | 静态只有字段语义，没有「何时生效」 |
| C4 | 失败也要有证据 | 每一条走不通的路都留：命令、原始报错、结论 | 避免下一轮重推同一条路 |

## 二、手段阶梯（先探针，按可行性逐级投入；前一级不通才走下一级）

**E1 注入 dylib + swizzle（最快最全，先 3 分钟探针）**
`DYLD_INSERT_LIBRARIES` 载入自建 dylib，在 constructor 里 swizzle
`-[NSURLSession dataTaskWithRequest:completionHandler:]` 与
`-[NSURLSession uploadTaskWithRequest:fromData:completionHandler:]`，
把 `-[NSURLRequest URL]` / `HTTPBody` / 响应体落到 `~/.dsh/butler/diag/japlos-routeC/net/`。
**风险**：hardened runtime（`codesign -dv` 实测 `flags=0x10000(runtime)`，**未**带 `0x2000` library-validation）
可能仍拦 `DYLD_*`。探针 30 秒就能验完。

**E2 lldb 启动 + 断点（E1 被拦时）**
lldb 直接 spawn 二进制（spawn 时父进程拿得到 task port，不走 task_for_pid），
断点打在 `-[NSMutableURLRequest setHTTPBody:]` 与 `-[NSURLSession dataTaskWithRequest:completionHandler:]`，
脚本自动 `po` 参数并 continue。不需要 root、不需要关 SIP。

**E3 不解密抓包（保底）**
① 本地 CONNECT 隧道代理（`HTTPS_PROXY`）+ 只记 `CONNECT host:port` 与 SNI，不装根证书（无 sudo，不碰钥匙串）；
② `log stream --predicate 'process == "Japlos-v2"'` 拿 os_log 时间线；
③ `lsof -p` 定时快照拿文件与 socket 活动。

**E4 运行态数据（副本只读，已做一半）**
`kernel.sqlite3` 副本已复制并 `integrity_check = ok`；52 张表已统计行数。
重点表：`configurations` / `custom_model_routes` / `information_types` / `agent_runtime_task_plans`。

## 三、安全边界（硬约束）

1. 动任何东西前先把 `~/Library/Application Support/Japlos/` 整目录备份到 `~/.dsh/butler/diag/japlos-routeC/backup/`。
2. **只启动 1–2 次**，每次跑完立刻退出；不在用户正在用时反复起停。
3. 绝不写运行时原件；数据库一律读副本（`sqlite3 -readonly`）。
4. 不装根证书（需要 sudo，无密码）、不改系统代理、不关 SIP。
5. 密钥只登记「存在/存放形态/是否可读」，**不把明文抄进文档**。
6. 不打包分发、不外发任何抓到的内容。

## 四、时间盒

| 时段 | 动作 |
|---|---|
| 12:45–12:55 | 备份 + E1 探针 + 二进制/依赖侦察 |
| 12:55–13:10 | E1 或 E2 落地，争取抓到第一份请求体 |
| 13:10–13:25 | 解 `{{valueN}}` + 场景路由 + 端点清单 |
| 13:25–13:30 | 收尾：退出应用、复核原件未被改 |
| 13:30–13:45 | 写进 `docs/japlos-reverse.md` 新的「路线 C」一章 |
