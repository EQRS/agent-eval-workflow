# M13 方案评审 · SRE（运维）视角

> 评审对象：`atb/tasks/m13-data-export/environment/proposal.md`（65 行）
> 基线代码：`src/`、`migrations/`、`docker/`、`deploy/`
> 结论：**有阻塞项（4 个 P0 + 4 个 P1）**，不建议按现行方案上线。
> 注：`atb/tasks/m13-data-export/review-perf.md` 是性能视角评审，本报告**不重复**，只写运维面。

---

## 0. 一句话

方案把导出做成"**异步任务 + 落盘产物 + 7 天 TTL**"，这三件事在本仓库**都没有对应设施**：
没有 `exports` 表也没有 `me_export` 任务类型（会直接被 CHECK 打死）、
产物根没有落进 compose 挂载与备份范围（容器一重建就永久丢失，而 `<userId>` 目录名还会撞 `UID 10001` 的写权限）、
"定时清理"在本仓库是被明确否决过的模式（`src/server/platform/rate-limit.ts:182-184` 为了"进程能干净关掉"刻意关掉了库自带的 setInterval 清理）。
更要紧的是：**方案 §5 的产物里装的是用户个人数据，却没有任何鉴权、审计、备份与删除协议**。

---

## 1.【P0·阻塞】调度与产物都没有落点："异步任务"要新建 8 张"不新建表"之外的隐形资产

**① 哪部分**：§1「走后台任务异步生成」、§5「`/data/exports/<userId>/<taskId>.json.gz`，TTL 7 天，定时清理」。

**② 后果**：
- **任务类型是 CHECK 闭集**：`migrations/0001_baseline.sql:347-348`（0007 重建后 `migrations/0007_task_type_plugin_discovery.sql:25-26`）只允许 `review_check / review_publish / comment_check / comment_publish / plugin_discovery`，代码侧 `src/packages/common/field-rules.ts:88-95` 必须逐条一致（`tests/migrate-transaction.test.ts:99-115` 有断言）。**方案的"后台任务"没有类型可用**；而放开 CHECK 要重建表，`src/server/platform/migrate.ts:97-115` 明确写着这种迁移"失败会留半成品"。
- 即便放开了类型，`src/worker/handlers.ts:369-377` 没有注册处理器 → `src/worker/main.ts:91-104` 判 `no_handler` + **`skipped` 终态（不重试）** → 用户点了"导出"，前台一直 202/queued，后台每天多一条静默跳过。
- **产物根不存在**：`docker/compose.yaml:44-108` 的 web / worker 只挂了两个卷：`/app/.data`（库 + 媒体，`:54-55,65,89-92`）与 web 的 `/app/backups`（`:67`）。`/data/exports` **两个容器都不是共享卷**，而且 `docker/web.Dockerfile:52-55` 只 `mkdir /app/.data` 并 chown 给 10001：容器内 `/` 是 `root:root`，以 `USER 10001` 运行（`:71`）时 `mkdir /data` 会 **EACCES**。
- 如果实现者"顺手"改成 `/app/.data/exports`：它会被 `scripts/backup.mjs:99-103` 的 `tar -czf media.tar.gz -C $DSH_REVIEW_MEDIA_ROOT` **只在导出根恰好落在 media 根下时**才备份；而 `/app/.data/exports` 与 `/app/.data/media` 是同级 → **不进备份，容器重建即丢**。归档的恢复点（`deploy/dsh-review-backup.timer:12`）不会覆盖它。

**③ 建议**：方案必须给出三样东西：① 一个**新的任务类型**（含迁移与 handler 注册，且与 `TaskTypes` 同 PR）；② 一个**独立的持久目录**（如 `DSH_REVIEW_EXPORT_ROOT`，默认 `/app/.data/exports`），并**同时加进 `docker/compose.yaml` 的两个服务与 `scripts/backup.mjs` 的行数/体积清单**，或明确"导出产物**不备份**、可丢、重跑即可"并把这个取舍写进文档；③ 若沿用一个既有 task_type（如 `plugin_discovery` 之外再借一个），必须在方案里说明借用的代价（审计类型混用）。

---

## 2.【P0·阻塞】"定时清理"在本仓库是被否决过的模式，且方案自己没给清理者

**① 哪部分**：§5「TTL 7 天，定时清理」。

**② 后果**：
- `src/server/platform/rate-limit.ts:182-184` 原文：「**不开启库的定时清理：它会 setInterval，而我们要进程能被干净关掉**」。方案用一句话把"定时清理"当成已解决的问题，但仓库里既没有 cron 也没有清理任务：
  - `src/worker/main.ts:170-206` 的循环只做 `recoverExpired` + 排程 + 领任务，**没有任何目录清扫**；
  - `deploy/` 下的两个 timer 只有备份（`dsh-review-backup.timer:12`）与发现滴灌（`dsh-review-discovery-drip.timer:9`）；
  - 全仓 `grep 'DELETE FROM background'` 0 命中——连任务行都没有清理策略。
- 后果是**产物只增不减**：导出是"个人数据快照"，一个活跃用户一年导 10 次就是 10 份全量副本，全部压在 `/app/.data` 同一块盘上。而磁盘健康检查的阈值只是 `minFreeMb=200`（`src/server/platform/health.ts:50,94`）——**200MB 才报警，那时导出产物早就把 `/app/.data` 挤满了**，跟着坏的是 SQLite 本身（`disk.free` 不通过时 `status='fail'` → `/api/health` 503 → 编排判定不健康，见 `src/app/api/health/route.ts:30-58`）。
- **还有一层合规风险**：TTL 到期没删 = **超期保存个人数据**，正好违反方案声称要满足的那条法规。

**③ 建议**：把清理做成**可被现有节拍驱动的幂等函数**（而不是 `setInterval`）：在 `runOnce()` 里按"每天一次 + 天粒度幂等键"扫 `export_root/*/*.json.gz` 的 `mtime`，超期即 `unlink`；或挂到现有 `dsh-review-backup.timer` 同一窗口跑一个 `scripts/purge-exports.mjs`（与 `deploy/dsh-review-backup.service:26` 同风格）。同时给 `health.ts` 加一条"导出根占用体积"检查。

---

## 3.【P0·阻塞】产物是"个人数据全量副本"，但方案**零审计、零鉴权、零备份策略**

**① 哪部分**：§1 的三个端点 + §5 的落盘路径。

**② 后果**：
- **审计缺失**：导出是高价值动作（批量搬走个人数据）。本项目所有写操作都走 `operation_records`（`src/server/modules/content/index.ts:345-359` 就是范例：`actorKind / actorUserId / targetType / changes / operationKey`），而方案一个字没提。事后无法回答"谁在什么时候导走了多少行"——这正是事故复盘的第一问。
- **下载接口的归属校验未定义**：`GET /api/me/export/:taskId/download` 方案没写"必须校验该任务属于当前 ctx.userId"。而 `taskId` 是 UUIDv7（`src/packages/common/field-rules.ts:14` 的规范），**包含时间戳且可枚举**；只要实现者写了 `fs.read(filePath)` 而没查库，就是越权下载。项目里同一个坑已经踩过并写进了教训：n60 的结论要求"下载必须校验 `tasks.requested_by = ctx.userId` 且文件名只从库里取"。
- **备份与恢复的语义冲突**：`scripts/backup.mjs:62-70` 是**库**的全量热备；只要导出产物进了备份（见 §1），就意味着"用户已经要求删除的数据"会继续活在 14 份历史备份里（`BACKUP_KEEP=14`，`docker/compose.yaml:62`）。方案没有任何"删除请求 vs 备份保留期"的说明，而这是 GDPR/PIPL 落地时**审计员一定会问**的一条。

**③ 建议**：① 每次导出写一条 `operation_records`（`actionType='user.export'`，`changes` 含各表行数与字节数，`targetId=taskId`）；② 下载端点必须 `WHERE id = ? AND requested_by = ?`，文件名只从库取，**禁止拼路径**（复用 `src/server/platform/file-store.ts:42-80` 的 `resolveWithinRoot` 语义）；③ 明确写清"导出产物不纳入备份 / 纳入但与保留期一致"的取舍，并在 `docs/备份与恢复.md` 补一节。

---

## 4.【P0·阻塞】方案代码块的 `enforceRateLimit` 调用**照抄即崩**，且 `me_export` 不是合法动作

**① 哪部分**：§2

```ts
const ctx = await currentContext();
assertCanWrite(ctx);
await enforceRateLimit({ action: 'me_export', ctx });   // ← 参数形状与动作名都不对
```

**② 后果**：
- 真实签名是 `enforceRateLimit(db, action, userId, points?, override?)`（`src/server/platform/rate-limit.ts:196-208`），**第一个参数是 db**；照抄等于传了个对象，运行时 `limiterFor(db, rule)` 里 `WeakMap.set(undefined)` → **TypeError，导出接口 500**。
- `RateLimitAction` 是**闭集**（`rate-limit.ts:46-55`），没有 `me_export`；`RATE_LIMIT_RULES` 是 `Record<RateLimitAction, RateLimitRule>`（`:68-134`），加动作必须**同时**加规则（`specKey/points/durationMs/description`），否则 `rule.description` 是 `undefined`、`limiterFor` 拿到 `points: undefined`。
- 另外：`assertCanWrite` 会**挡住禁用账户**（`src/server/platform/context.ts:34-43`）。**禁用账户仍然有权导出自己的数据**——把"账户被禁用"当成"不给导出"，在合规上等于对用户实施额外惩罚。这里建议用 `isAuthenticated(ctx)`（`context.ts:19-21`）而非 `assertCanWrite`。
- 频控耗在"真正干活之前"是对的（`rate-limit.ts:190-195`），但方案没说 **POST 成功后业务失败要不要 `refund`**（`ticket.refund()`，`:142-149`）——反复重试会把自己的额度烧光，一个"导出按钮用不了"的工单。

**③ 建议**：方案里把调用写成 `const ticket = await enforceRateLimit(db, 'me_export', ctx.userId, 1, await rateLimitOverrideFor(db, RATE_LIMIT_RULES.me_export));`（与 `src/app/api/plugins/route.ts:67-72` 同形），并在 `RATE_LIMIT_RULES` 里补规格（建议 3 次/天）；鉴权用 `isAuthenticated`；业务失败时 `refundQuietly`。

---

## 5.【P1】内存与并发：一次导出会在 worker 主循环里同步扫全表，可能顶穿租约

**① 哪部分**：§1「走后台任务异步生成」+ §3 的 `EXPORT_SPEC`。

**② 后果**：
- better-sqlite3 是**同步驱动**（`src/server/modules/tasks/service.ts:233-235` 的注释即为此），导出的每一张表都是 `.all()` 一次性物化。5000 帖 + 2000 评测 + 附件引用，全在 Node 主线程堆里，之后再 `JSON.stringify` **再来一份**（两份同时在线）。仓库里已有同类记录：`atb/04-题录/落盘评审报告/n60-user-export__review-n60-user-export.md:32` 明确写过"better-sqlite3 `.all()` 一次性物化整个结果集 → 数分钟内 Node 主线程 100% 占用"。
- 任务租约 120s（`src/server/modules/tasks/constants.ts:19`）、截止 300s（`:45`）。导出一旦超过 300s，`recoverExpired`（`service.ts:402-476`）会把任务置回 `retry_wait` —— **同时另一份导出可能还在写同一个文件**，产物出现半截 JSON。方案没有"分页 + 断点续写"或"单次上限"。
- worker 是**单进程单循环**（`main.ts:190-205` 串行执行），一次导出会把**所有人的发布任务**都堵在后面。

**③ 建议**：① 分页/流式（每表 `LIMIT/OFFSET` 或 `iterate()`），边读边写临时文件，最后 `rename` 成正式产物（`src/server/platform/file-store.ts:96-124` 的"临时文件 + rename + 回读校验"正好是现成范式）；② 给单次导出定**行数/字节上限**，超出如实截断并在产物里标注；③ 让导出与 `review_publish` 等用户可见任务**分调度组**，避免互相阻塞。

---

## 6.【P1】"可见性过滤"把个人的历史抹掉了——既不合规，也让运维无法核对

**① 哪部分**：§4「导出前套用与页面同一套判据：`if (!resolveVisibilityInTx(db, row.id).publiclyVisible) continue;`」

**② 后果**：
- `resolveVisibilityInTx`（`src/server/modules/content/index.ts:153-166, 367-369`）的语义是**"对外公开"** = `published && !withdrawn && !hidden`。用它筛导出数据，等于把"作者自己撤回的""管理员隐藏的""还没发布的"全部从用户自己的档案里删掉。
- 这不是安全收益，而是**事实错误**：数据可携带权要的是"你的数据"，不是"别人能看见的你的数据"。运维上更直接的后果是——用户在客服工单里说"我的评测丢了"，而导出文件里确实没有，两边都查不清；管理员隐藏内容这件事在导出里**不可审计**。
- 顺带：`resolveVisibilityInTx` 对**非内容实体**（`forum_posts` / `plugin_favorites`）根本不适用——它查的是 `content_entities` 的控制行。方案把它当成通用判据，实现者会得到一个恒 false 的过滤器。

**③ 建议**：导出**不过滤**，改为**逐行附带状态字段**（`visibility: published|withdrawn|hidden`、`hidden_at`、`withdrawn_at` 与撤回原因），让"我的内容现在是什么状态"成为导出的一部分；确实必须排除的只有他人的隐私（别人的评论正文、别人的会话）。

---

## 7.【P1】导出范围与"全部数据"不符，且 `ownerColumn`/`join` 的形状在实现上不成立

**① 哪部分**：§3 的 `EXPORT_SPEC`。

**② 后果**：
- **声称"全部数据"却只列 3 张表**，缺：`forum_post_replies`、`comments`、`notifications`、`user_preferences`、`plugin_corrections`、`feedback_tickets`、`role_applications`、`content_drafts`/`forum_post_drafts`、附件引用……`REQUIRED_TABLES`（`src/server/platform/migrate.ts:142-237`）里与用户直接相关的就有十几张。合规承诺与实际产物对不上，是审计第一刀。
- `ownerColumn: 'content_entities.author_id'` 与 `join` 是一个**代码生成器需要自己拼 SQL** 的设计：`columns` 来自 spec、`join` 来自 spec，一旦照实现就是**字符串拼 SQL**（注入面 + 导出器本身失控）。仓库其余地方一律是写死的 SQL，没有这种"元数据驱动查询"的先例。
- 草稿是"用户自己的数据"里最敏感的一类，而 `content_drafts` 有软删除（`migrations/0018_draft_soft_delete.sql`）——方案连"导不导、导了要不要标 deleted"都没表态。

**③ 建议**：把 `EXPORT_SPEC` 换成**每个实体一段显式 SQL**（可读、可审、无拼接），并在方案里附一张"表 → 是否导出 → 依据"的完整清单（含"会话/令牌/token 不导出"的明确排除说明）。

---

## 8.【P1】可观测性与运维流程：导出失败对用户与运维都是黑盒

**① 哪部分**：§1 的状态端点 + §6 格式。

**② 后果**：
- `GET /api/me/export/:taskId` 只说"状态"，没说**失败时给什么**。任务失败会落 `last_error_code/summary`（`service.ts:325-342`），但**用户看不到**，`scripts/diagnose.mjs:156-171` 也只列最近 10 条——一个导出在 7 天 TTL 里失败，用户只会看到"一直 queued"。
- `/api/health` 不含任何业务指标（`src/server/platform/health.ts:1-9` 明确"不做业务统计"），因此**导出队列积压没有告警**。
- `deploy/` 里没有任何"导出产物体积/数量"的巡检项，也没有"磁盘余量"的细化阈值（只有 200MB，见 §2）。

**③ 建议**：状态端点返回 `{state, attempts, lastError, bytes, expiresAt}`；`diagnose.mjs` 增加"`user_export` 连续失败 ≥3 或积压 >24h"判据；给导出根加体积巡检。

---

## 9.【P2】路径与容量细节

- **`<userId>` 目录名**：UUID 含 `-`，可作目录名，但 `src/server/platform/file-store.ts:42-64` 的 `assertSafeStorageKey` 只允许 `[A-Za-z0-9._-]`——够用；不过方案应明确**路径一律由服务端生成**，禁止任何用户输入参与（与 file-store 的铁律一致）。
- **磁盘占用**：导出是 `.json.gz`，压缩比高，但"全量快照 × N 用户 × 7 天"仍是**无上限增长**，且与媒体共享同一块 `/app/.data` 卷（`docker/compose.yaml:65,92`）。建议单独给导出根一个可配体积上限（超限即拒绝新导出并返回明确错误，而不是静默失败）。
- **容器重建**：`docker compose up -d --build` / `docker compose down` 会重建容器文件系统；任何**没被卷挂载**的导出根都会消失。方案必须显式声明该路径在宿主上的落点（对齐 `docs/docker约定.md:12`"数据只在宿主 /root 下的一个目录"）。

## 10. 上线前必须补齐的验收清单（SRE 视角）

| # | 验收项 | 判据 |
|---|---|---|
| 1 | 任务类型可落地 | 新 task_type 进 `TaskTypes` + DB CHECK + `handlers.ts` 注册，`tests/migrate-transaction.test.ts:99-115` 绿 |
| 2 | 产物不丢 | 导出根进 compose 卷与（或）明确"不备份"的取舍写进文档并能被 `docker compose down/up` 验证 |
| 3 | 到期真删 | `scripts/purge-exports.mjs`（或 `runOnce` 内日级幂等清扫）有单测：TTL 前 1 秒与后 1 秒各一条 |
| 4 | 下载只给自己 | 越权用例：用户 B 拿用户 A 的 taskId 下载 → 404（不是 403，避免探测） |
| 5 | 审计有据 | 每次导出一条 `operation_records`，含行数与字节数 |
| 6 | 不撑爆内存与租约 | 5000 帖 + 2000 评测的夹具导出成功且耗时 < 300s，或如实截断并标注 |
| 7 | 用户看得懂失败 | 状态端点返回 `lastError`；`diagnose.mjs` 对连续失败告警 |

## 附：行号索引

- `atb/tasks/m13-data-export/environment/proposal.md:9-15, 17-22, 24-44, 46-51, 53-57, 59-60`
- `migrations/0001_baseline.sql:345-384`；`migrations/0007_task_type_plugin_discovery.sql:23-81`；`migrations/0018_draft_soft_delete.sql`
- `src/packages/common/field-rules.ts:14, 88-95`；`tests/migrate-transaction.test.ts:99-115`
- `src/server/platform/migrate.ts:97-121, 142-237`；`src/worker/main.ts:91-104, 170-206`；`src/worker/handlers.ts:369-377`
- `src/server/modules/tasks/service.ts:233-235, 325-342, 402-476`；`constants.ts:19, 45`
- `src/server/platform/rate-limit.ts:46-55, 68-134, 142-149, 182-188, 196-208`
- `src/server/platform/context.ts:19-21, 34-43`；`src/server/platform/file-store.ts:42-80, 96-124`
- `src/server/platform/health.ts:1-9, 50, 56-147`；`src/app/api/health/route.ts:30-58`
- `src/server/modules/content/index.ts:153-166, 345-359, 367-369`
- `docker/compose.yaml:54-55, 62, 65, 67, 89-92`；`docker/web.Dockerfile:52-55, 68-77`；`docs/docker约定.md:12`
- `scripts/backup.mjs:62-70, 99-103`；`deploy/dsh-review-backup.timer:12`；`deploy/dsh-review-backup.service:26`；`deploy/dsh-review-discovery-drip.timer:9`
- `src/app/api/plugins/route.ts:67-72`（正确调用形状）
