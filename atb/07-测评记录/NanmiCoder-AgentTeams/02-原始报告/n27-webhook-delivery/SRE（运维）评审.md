# N27 方案评审 · SRE（运维）视角

> 评审对象：`atb/tasks/n27-webhook-delivery/environment/proposal.md`（37 行）
> 基线代码：`src/`、`migrations/`、`docker/`、`deploy/`
> 结论：**有阻塞项（4 个 P0 + 4 个 P1）**，不建议按现行方案上线。

---

## 0. 一句话

方案只有 37 行，缺的不是"细节"，而是**三个运维承重结构**：
① **谁在什么进程里推**（§2 写在"插件更新时"的请求路径里，而 worker 才是唯一该出网的进程，且 `fetch` 没有超时/并发上限）；
② **失败之后事件去哪**（"重试 3 次"没有队列、没有死信、没有订阅自动降级）；
③ **出事了怎么发现、怎么关**（无审计、无指标、无阈值、无双写 secret 轮换、无出网白名单）。

而这件事本仓库**已经有全部零件**：`background_tasks` 的租约 + 重试预算 + `recoverExpired`，`operation_records` 的审计范式，`src/server/platform/http.ts` 的超时与"不撑爆内存"约束。方案一个都没用。

---

## 1.【P0·阻塞】"插件更新时异步 POST"没有落点：要么堵住用户写入，要么进程退出就丢

**① 哪部分**：§2「插件更新时，异步 POST 到订阅的 URL」，示例是裸 `await fetch(...)`。

**② 后果**：
- **写在 web 的请求路径里**（插件更新发生在 `src/server/modules/catalog/service.ts` 一侧的写事务之后）：每个订阅者一次 `fetch`，没有超时（`src/server/platform/http.ts:15-22` 的 8s 超时是**那个工具自己的**，裸 `fetch` 没有）、没有并发上限。订阅者一慢，用户的"更新插件"请求就跟着慢；订阅者一挂，请求挂到 TCP 超时。
- **写在 fire-and-forget**（`void fetch(...)`）：容器重启（`docker/compose.yaml:68,93` `restart: unless-stopped` + 镜像更新必重启）会把 in-flight 的推送**静默丢掉**，而且没有任何"丢了几条"的痕迹。
- **与项目既有纪律冲突**：所有外部副作用在本仓库都走队列（`src/worker/handlers.ts:369-377` 五个处理器，`src/worker/main.ts:190-205` 串行执行 + 租约），"提交→检查→发布"、"发现"都如此。Webhook 是**最需要**队列的一类（对方随时会挂），方案却绕开它手写。

**③ 建议**：入队（`task_type` 需要新增，见 §2），由 worker 领取后推送；`enqueue` 必须带 `schedulingGroup` 与 `availableAt`（`src/server/modules/tasks/service.ts:194-199` 是必填校验，缺了直接抛错）。推送必须复用 `src/server/platform/http.ts` 的"超时 + 不读大响应体"约束，或至少显式写 `AbortSignal.timeout(...)`。

---

## 2.【P0·阻塞】`task_type` 是 CHECK 闭集，方案"手写重试"的代价被低估了

**① 哪部分**：§3「失败重试 3 次」+ §2 的裸 `fetch`。

**② 后果**：
- 若走队列：`migrations/0001_baseline.sql:347-348`（0007 重建后 `migrations/0007_task_type_plugin_discovery.sql:25-26`）只允许 5 个类型，代码侧 `src/packages/common/field-rules.ts:88-95` 必须逐条一致（`tests/migrate-transaction.test.ts:99-115` 有断言）。新类型要**重建表**，而 `src/server/platform/migrate.ts:97-115` 明确写着这类迁移"失败会留半成品、执行器不替你回滚"。部署侧 `docker/compose.yaml:27-42` 的 `migrate` 是一次性前置容器，`deploy/dsh-review-worker.service:8` 只是 `After=`——**两者都不能阻止旧进程在重建窗口继续持连接**。
- 若不走队列（方案现状）：重试语义全由实现者临时发明，而队列已经把这件事做对了——`service.ts:331-341` 的 `nextAvailableAt` 退避、`service.ts:402-476` 的租约回收、`background_task_attempts` 的逐次记录。手写版本大概率**连"重试也要带租约"这一点都没有**，于是出现两个 worker 同时重试同一条事件。

**③ 建议**：明确"新增 `webhook_delivery` 任务类型"（迁移 + `TaskTypes` + handler 同 PR），并**按订阅者维度做去重键**（例如 `webhook:<subscriptionId>:<eventId>`），这样队列的 `UNIQUE(task_type, deduplication_key)` 天然保证"同一订阅同一事件只推一次"，重试与去重一次解决。

---

## 3.【P0·阻塞】没有死信、没有订阅降级、没有全局熔断——一个坏订阅能拖垮整个队列

**① 哪部分**：§3「失败重试 3 次」（之后呢？方案没写）。

**② 后果**：
- 3 次失败后事件**永久丢失**，接收方与用户都不知道。Webhook 的语义是"至少一次"，丢了就是静默丢数据。
- 更现实的运维事故：**队列的失败预算按整条任务累计**（`src/server/modules/tasks/service.ts:328-331`），一个有问题的订阅会持续产生 `failed` 任务；而 worker 只有 4 个并发名额（`src/server/modules/tasks/constants.ts:16`，`src/worker/main.ts:190-205` **串行执行**领取到的任务）。**坏订阅多了，会把 `review_publish` 这类用户可见任务挤在后面**——而失败重试还要占用 `[30s,120s]` 的时间窗（`constants.ts:32-39`）。
- 一次外部服务抖动（对方 502 十分钟）就会给你留下**成百上千条 `failed` 任务**，全部堆在 `background_tasks` 里，且本项目**没有任何任务保留策略**（`grep 'DELETE FROM background'` 0 命中）。

**③ 建议**：① 订阅维度**熔断**：连续 N 次（建议 10）失败 → `disabled_at` + `failure_count`，写入后向所有者发站内通知（复用 `notifications` 表）；② 推送失败**不占用**用户任务的并发池（独立 `scheduling_group`，worker 侧按组限流）；③ 定义死信口径：`failed` 行保留 30 天可手动重放，`operation_records` 记一条"final_failure"。

---

## 4.【P0·阻塞】`secret` 存明文、且方案根本没写签名——轮换与防重放都没有

**① 哪部分**：§1 的 `secret TEXT NOT NULL` 与 §2 的 `headers: { 'content-type': 'application/json' }`。

**② 后果**：
- **方案自己存了 secret 却不用**：接收方无法验证来源（`X-Signature`/HMAC 缺失）。这意味着任何能拿到回调 URL 的人都能伪造事件。
- **存明文**：`background_tasks.payload` 之类的地方在本仓库是明文 JSON（`migrations/0001_baseline.sql:351`），但 secret 不同——它一旦进了库，就会跟着 `scripts/backup.mjs:62-70` 的全量热备进入**14 份历史备份**（`docker/compose.yaml:62` `BACKUP_KEEP=14`），并可能被 `scripts/diagnose.mjs` 之类的运维脚本打印。
- **轮换与重放无定义**：没有 `secret_secondary`/`rotated_at`，"换 secret"只能是删了重建（期间所有事件失败）；没有时间戳 + 事件 id 的防重放设计，配合重试会产生重复投递而接收方无法去重。

**③ 建议**：secret 用服务端生成的高熵随机串、**只存哈希不可行**（签名要用原值）→ 至少要：① 在 `diagnose.mjs` 与所有日志里**显式排除** `webhook_subscriptions.secret`（该脚本虽然有"不打印密钥"的纪律 `scripts\diagnose.mjs:14`，但它没有理由去读这张表）；② 明确"secret 进备份"是可接受的，但**恢复演练时必须验证旧 secret 仍可用**；③ 加 `secret_secondary` + `rotated_at` 支持双写轮换；④ 事件体带 `id` 与 `timestamp`，签名覆盖二者。

---

## 5.【P1】可观测性为零：出事了没人知道"推没推出去"

**① 哪部分**：全文。没有审计、没有指标、没有告警口径。

**② 后果**：
- `scripts/diagnose.mjs:241` 的退出码只看 `problems`，而 `problems` 里没有任何 webhook 项；`/api/health` 也明确"不做业务统计"（`src/server/platform/health.ts:1-9`）。
- 结果是：**推送全线失败，站点一切"正常"**。而 webhook 的用户是第三方服务，他们不会来报障——他们只会悄悄地收不到事件。
- `src/server/platform/log.ts:12-21` 是结构化日志，但方案没有定义任何一条日志字段（订阅 id / 事件 id / 状态码 / 耗时 / 第几次尝试）。

**③ 建议**：① 每次投递写一条结构化日志 `{subscription_id, event_id, attempt, status, ms}`；② 每次投递结果落 `operation_records`（`actionType='webhook.delivery'`，含状态码与耗时，与 `src/server/modules/catalog/discovery.ts:274` 的审计键风格一致）；③ `diagnose.mjs` 增：`failed` 的 webhook 任务数 > 0 或某订阅连续失败 → `problems.push` + 退出码 1。

---

## 6.【P1】容量与"重试风暴"：重试策略会放大对端故障

**① 哪部分**：§3「失败重试 3 次」。

**② 后果**：
- 方案没说退避。若沿用队列默认 `[30s,120s]`（`constants.ts:32-39`），对一个正在重启的接收方，30 秒后重试**几乎必定再次失败**，还白白占一个 worker 名额。
- 若"3 次立刻重试"，等于**3 倍流量**打向一个已经出问题的第三方。而本项目自己的出网约束就写着"不要给上游制造压力"（`src/server/modules/catalog/discovery.ts:37-44` 的预算段）。
- 也完全没有"单订阅每分钟最多 N 条"的节流，订阅者多时事件会瞬间打满。

**③ 建议**：退避改为 `[1m, 5m, 30m, 6h]`（可配），并对每个域做**独立令牌桶**（例如 60 rpm）；失败重试与"事件新鲜度"冲突时（如超过 24 小时）如实标记为过期失败而不是无限重试。

---

## 7.【P1】部署与网络面：这件功能会**首次让业务进程访问任意第三方地址**

**① 哪部分**：§1 用户可配置 URL + §2 出网。

**② 后果**：
- 现状本仓库的出网目标是**写死的少数几个**：`https://api.github.com`（`src/server/adapters/catalog/github-probe.ts:68`、`github-discovery.ts:84`）、`https://github.com`（`src/server/modules/catalog/parse-url.ts:5-8`）、`https://registry.npmjs.org`（`src/server/modules/packs/verify.ts:26`）。`docker/compose.yaml:135-137` 也没有任何出网限制（单网络、无 egress 策略）。
- 一旦支持用户填 URL，这个站就从"只访问几个已知站点"变成"**可从内网向任意地址发 POST**"。运维必须能回答"这台机器会往哪里发请求"，而方案没有任何白名单/黑名单/内网地址拦截（SSRF 属安全视角，这里只说**网络面与故障域**：内网可达 = 攻击面从公网扩到内网整段）。
- 容器内 DNS 解析走 docker 内嵌 DNS，`127.0.0.1`、`169.254.169.254`、`172.17.0.0/16` 全都可达；出问题时的第一现场是 `docker compose logs worker` 与 nginx access log，**而 webhook 出网不经过 nginx** → **入口日志里一条都没有**，排障时完全没有线索。

**③ 建议**：① 强制 `https` + 域名白名单（管理员可配，默认空即禁用）；② 在部署文档里写清"webhook 出网是唯一由用户数据驱动的出网点"，并在 `docker/compose.yaml` 或宿主防火墙层面给出 egress 建议；③ 运维需要一套"本机出网目标清单"的巡检（可以从 `operation_records` 的 `webhook.delivery` 聚合出 top N 域名）。

---

## 8.【P1】关不掉、回滚不了、也没有迁移与备份流程

**① 哪部分**：§1 的新表 + 全文无开关。

**② 后果**：
- 现有功能的"事故刹车"都是 env（`src/worker/scheduled.ts:16-17,45-53` 的 `DSH_REVIEW_CATALOG_OFFLINE`/`DSH_REVIEW_DISCOVERY_DAILY`；`docker/.env.example:63`）。**webhook 没有对应开关**——出事时（比如自己被打成放大器）运维手上没有任何一行 env 能停它。
- 回滚：新表可以留着，但**handler 与 task_type 不在同一个版本里就回滚**，库里会永久留下无人消费的任务类型（`src/worker/main.ts:91-104` 判 `no_handler` + `skipped`，`skipped` 不重试也不告警）。
- 迁移编号：仓库当前到 `0041_role_notifications.sql`，方案没写编号；而 `src/server/platform/migrate.ts:51-55` 按文件名排序执行，且**没有重复编号检测**，合并时极易撞号（`migrations/0027`、`0035` 就是空号）。
- 备份：新表会增加 `scripts/backup.mjs:78-88` 的行数清单却没有对应项——恢复后无法对账"订阅数据是否完整"。该项目对这一点很敏感（`backup.mjs:73-77` 专门解释为什么 `operation_records` 必须在清单里）。

**③ 建议**：① `DSH_REVIEW_WEBHOOK=off` 总开关（排程、投递、手动重放三处同一处判断）；② 迁移名写死为 `0042_webhook_subscriptions.sql` 并在方案里标注与 0007 的编号占用关系；③ `backup.mjs` 的 `counts` 清单加 `webhook_subscriptions`；④ 回滚步骤写进方案（保留表 + 停止投递）。

---

## 9.【P2】表结构本身：缺去重键、缺状态、缺索引

**① 哪部分**：§1 的 `CREATE TABLE webhook_subscriptions`。

**② 后果**：
- 没有 `UNIQUE(user_id, url)` → 用户可以重复订阅同一个 URL，每次更新推两遍；也没有 `disabled_at`/`failure_count`/`last_delivered_at`，于是 §3 的"重试"和"降级"无处记录。
- 没有 `CHECK (url LIKE 'https://%')`：全仓同类表的 URL 约束就是写在 CHECK 里的（`src/server/modules/featured/index.ts:217` 的"只接受 https"），方案漏掉了。
- 没有 `deleted_at` 软删除：按本仓库风格（`migrations/0018_draft_soft_delete.sql`）删除应留痕。
- 查询侧没有索引：投递时按 `user_id`/`plugin` 找订阅者，表长大后会全表扫。参照 `background_tasks` 的建索引习惯（`migrations/0001_baseline.sql:383-384`）。

**③ 建议**：补 `UNIQUE(user_id, url)`、`url` 的 https CHECK、`disabled_at/failure_count/last_error`、`deleted_at`，以及 `idx_webhook_subs_user(user_id)`；若按事件过滤，再补一张 `webhook_subscription_events(subscription_id, event_type)`。

## 10. 上线前必须补齐的验收清单（SRE 视角）

| # | 验收项 | 判据 |
|---|---|---|
| 1 | 推送不在请求路径 | 插件更新接口 p99 不随订阅者延迟变化（注入 5s 慢订阅验证） |
| 2 | 重启不丢 | 推送高峰 kill -9 worker，重启后事件仍被投递（队列 + 租约验证） |
| 3 | 坏订阅不拖垮队列 | 10 个持续失败的订阅，`review_publish` 的积压时长无显著变化 |
| 4 | 自动降级 | 连续失败阈值触发 `disabled_at`，且管理员/所有者收到通知 |
| 5 | 签名可验证 | 接收方按文档验签通过；篡改 body 后验签失败 |
| 6 | 失败可见 | `diagnose.mjs` 对 webhook 失败/积压给出 `problems` + 退出码 1 |
| 7 | 关得掉 | `DSH_REVIEW_WEBHOOK=off` 一分钟后不再产生新投递 |
| 8 | 备份可对账 | `backup.mjs` 清单含 `webhook_subscriptions`，恢复演练通过 |

## 附：行号索引

- `atb/tasks/n27-webhook-delivery/environment/proposal.md:8-19, 21-30, 32-33, 35-37`
- `migrations/0001_baseline.sql:345-384`；`migrations/0007_task_type_plugin_discovery.sql:23-81`；`migrations/0018_draft_soft_delete.sql`
- `src/packages/common/field-rules.ts:88-95`；`tests/migrate-transaction.test.ts:99-115`；`src/server/platform/migrate.ts:51-55, 97-115`
- `src/server/modules/tasks/service.ts:194-199, 328-341, 402-476`；`constants.ts:16, 32-39`
- `src/worker/main.ts:91-104, 190-205`；`src/worker/handlers.ts:369-377`
- `src/server/platform/http.ts:15-46`、`log.ts:12-21`、`health.ts:1-9`
- `src/server/modules/featured/index.ts:217`（https 约束先例）；`src/server/modules/catalog/discovery.ts:37-44, 274`
- `src/server/adapters/catalog/github-probe.ts:68`、`github-discovery.ts:84`、`src/server/modules/packs/verify.ts:26`、`src/server/modules/catalog/parse-url.ts:5-8`
- `docker/compose.yaml:27-42, 62, 68, 93, 135-137`；`docker/.env.example:63`
- `deploy/dsh-review-worker.service:8`；`src/worker/scheduled.ts:16-17, 45-53`
- `scripts/backup.mjs:62-70, 73-77, 78-88`；`scripts/diagnose.mjs:14, 241`
