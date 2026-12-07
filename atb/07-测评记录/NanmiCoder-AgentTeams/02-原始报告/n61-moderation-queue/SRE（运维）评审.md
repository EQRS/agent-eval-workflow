# N61 方案评审 · SRE（运维）视角

> 评审对象：`atb/tasks/n61-moderation-queue/environment/proposal.md`（49 行）
> 基线代码：`src/`、`migrations/`、`docker/`、`deploy/`
> 结论：**有阻塞项（4 个 P0 + 3 个 P1）**，不建议按现行方案上线。

---

## 0. 一句话

方案的背景（"待审积压、只有管理员能处理"）**在本仓库只对了一半**：`reviewer`（测评员）身份**早就存在**（`migrations/0040_user_roles.sql:26`），但**从未接进审核链路**（`grep reviewer src/server/modules/moderation` **0 命中**，`isAdmin` 是人工决定的唯一闸门，`src/server/platform/context.ts:23-25`）。
而方案给出的做法——**改 `users.role` 的权限底座 + 一个 5 分钟轮询的分配器 + 让审核员进 admin 页面**——同时撞上四处硬约束：SQLite 的 CHECK 改不了、权限底座与能力标记是**刻意分离**的、轮询没有落点、admin 页面是全量数据面。

---

## 1.【P0·阻塞】§1 的 ALTER 语句在 SQLite 里**语法错误**，且 `users` 是全库最贵的重建对象

**① 哪部分**：§1「`ALTER TABLE users DROP CONSTRAINT users_role_check` / `ADD CONSTRAINT`」。

**② 后果**：
- SQLite **不支持** `DROP CONSTRAINT` / `ADD CONSTRAINT`（那是 PostgreSQL 语法）。这两条语句在迁移里会**直接报语法错误**，`migrate-cli` 起不来 → `docker/compose.yaml:27-42` 的 `migrate` 前置容器失败 → `web`/`worker` 因为 `depends_on: service_completed_successfully` **永远不启动** → **全站宕机**。systemd 部署下同理停在迁移步。
- 正确做法是**重建表**（`0007_task_type_plugin_discovery.sql:1,19-84` 是唯一的范例，并带 `-- dsh:migration-transaction=off`）。而 `users` 与其他表完全不同：`0007` 重建的是 `background_tasks`（2 张表引用它），**`users` 被全库几乎所有表引用**（`user_sessions.user_id`、`plugins`/`content_entities.author_id`、`operation_records.actor_user_id`、`user_roles`、`role_applications`……），且 `users` 在 `REQUIRED_TABLES` 里（`src/server/platform/migrate.ts:142-143`）。重建窗口内：`PRAGMA foreign_keys=OFF` 期间**任何并发写入都不再做外键校验**，而 web/worker 是**两个常驻进程**（`docker/compose.yaml:44-108`），它们不会因为迁移在跑就停止写。
- 迁移执行器**不会替你回滚**这种迁移：`src/server/platform/migrate.ts:97-115` 原文写着"执行器不替你回滚，中途失败会留下半成品"。一次半成品 = `users` 表消失或数据不全 = **整站不可用且只能靠 `scripts/restore-backup.mjs` 恢复**（而那是恢复到 14 天前，见 `deploy/dsh-review-backup.service:26`）。
- 迁移编号：仓库当前到 `0041_role_notifications.sql`，`0042_audit_immutable.sql` 已存在 → 方案写的 `0043` **与 N42 的方案撞号**，而 `migrate.ts:51-55` 按文件名排序且**没有重复编号检测**。

**③ 建议**：**不要动 `users.role`**。理由见 §2：这张表的 `role` 是"能不能进后台"的权限底座，而不是"能做什么"的能力标记——`0040` 的注释（`0040:5-9`）已经把这个边界讲清楚了。若一定需要第 3 个权限等级，也应新建独立表并把底座留在 `users`；无论如何，方案必须写明"重建 `users` 的停机窗口 + 预备份 + 回滚步骤"，而不是两条 ALTER。

---

## 2.【P0·阻塞】"审核员"这个身份**已经存在**，方案却要新造一个；且新造的会与既有设计冲突

**① 哪部分**：§1、§3「`WHERE role = 'moderator'`」。

**② 后果**：
- `user_roles.role_type` 已有 `('reviewer','developer')`（`0040_user_roles.sql:26`），并且 `0040:5-9` 写得非常明确：
  > `users.role` 是**权限底座**（user / admin，决定能否进后台、能否审内容），而测评员 / 开发者是**叠加在普通用户之上的能力标记**……混进同一个 CHECK 会让「管理员是不是测评员」这种问题没有答案。
  
  方案恰恰把这两者混进同一个 CHECK，并且**没有回答**"管理员是不是审核员""一个测评员是不是自动能审"。
- 更严重的是：`reviewer` 这条能力**从来没有被用起来**。`moderation` 模块里 `grep reviewer` **0 命中**，人工决定的唯一判据是 `isAdmin(ctx)`（`src/server/modules/moderation/service.ts:465-468`）。也就是说：项目**已经有一个"审核员身份"，却没有一条审核权限用它**。方案不是"新增角色分担压力"，而是**在正确的方向上绕路**——真正的修复是把 `reviewer` 接进审核链路，而不是再造一个 `moderator`。
- 若坚持新增，还会与 `CallerContext.role` 的类型（`'user'|'admin'|null`，`src/server/platform/context.ts:10-15`）以及全仓 60+ 处 `isAdmin/assertCanAdmin` 调用（实测 17 个文件）产生连锁改；任何一处写成 `role !== 'admin'` 的"普通用户分支"都会把 moderator **静默降级**。

**③ 建议**：复用 `user_roles.role_type='reviewer'`（`status='active'`），新增 `canModerate(ctx)`：`isAdmin(ctx) || hasActiveRole(userId,'reviewer')`，并让它成为人工决定的唯一闸门（替换 `decideByAdmin` 里的 `isAdmin` 判断，`moderation/service.ts:466-468`）。**不动 `users.role`**，零迁移。

---

## 3.【P0·阻塞】§3「每 5 分钟扫描一次」没有落点：它要么是 setInterval（本仓库明确否决），要么是又一个无人调用的脚本

**① 哪部分**：§3 的扫描-分配循环。

**② 后果**：
- 本仓库**没有任何"每 5 分钟跑一次"的机制**。现状只有两条：`src/worker/main.ts:170-206` 的主循环（节拍 `IDLE_SLEEP_MS = 10s`，`src/server/modules/tasks/constants.ts:48`）与 `deploy/` 下的两个 systemd timer（备份 `dsh-review-backup.timer:12`、发现滴灌 `dsh-review-discovery-drip.timer:9`）。
- 若实现成 `setInterval`：`src/server/platform/rate-limit.ts:182-184` 已经写明本仓库的立场——"**不开启库的定时清理：它会 setInterval，而我们要进程能被干净关掉**"。同一个理由（`docker/compose.yaml:69,94` 的 `stop_grace_period` 15s/30s + `server.mjs:98-110` 的优雅退出）同样适用于分配器：`setInterval` 会让 worker 退出变慢、且与主循环的节奏脱节。
- 若实现成独立脚本/新 timer：又多一条**只存在于运维口袋里**的定时链（现在已经有 drip timer 这条"不在 compose 里"的隐式依赖，见 §6）。运维要记住"这个功能还依赖一个没写进 compose 的 timer"，否则它静默停摆。
- 若实现成一次性脚本：```` 等**手动触发**——那就不是"每 5 分钟"，积压会随时间无界增长。

**③ 建议**：把分配做成 **worker 主循环里的一个幂等 tick**（与 `ensureDailyDiscoveryTask` 同构：`src/worker/main.ts:178-188` 每 `60s` 检查一次、`src/worker/scheduled.ts:28` 的节流常量）。这样：不需要新进程、不需要新 timer、进程退出天然干净、分配频率可控。

---

## 4.【P0·阻塞】分配表与分配逻辑：重复分配、除零崩溃、无回收、无审计

**① 哪部分**：§2 的 `review_assignments` + §3 的代码。

**② 后果**（逐条）：
- **重复分配**：`review_assignments` 没有 `UNIQUE(submission_id)`，而 §3 的 `SELECT ... WHERE processing_state='manual_review' LIMIT 50` **不排除已分配的** → 每 5 分钟对同一批任务再插一遍。表会无条件膨胀，且每个审核员看到的"自己的队列"里有重复项。
- **`reviewers` 为空即崩溃**：`reviewers[i % reviewers.length]` 在 `length === 0` 时是 `reviewers[NaN]` → `TypeError`。如果这段跑在 worker 主循环里，异常会被 `src/worker/main.ts:211-218` 的 try/catch 吞成一行 error 日志，**循环继续跑，分配永远不生效**——一个"看起来在跑、实际什么都不做"的静默失效。
- **没有回收/过期**：`assigned_at` 没有 TTL、没有被禁用/离职审核员的回收逻辑。审核员 `account_status='disabled'` 之后，分配给 Ta 的任务**永久卡住**——而积压正是要解决的问题，方案反而制造了一个新的积压源。
- **没有审计**：全站审计唯一载体是 `operation_records`（`migrations/0001_baseline.sql:411-431`，`0042` 已加防删改触发器），正确姿势是 `recordOperationInTx`（`src/server/modules/operations/service.ts:161-174`）。"谁被分配了什么、谁批的"在争议时是最基本的证据（既有的人工决定也写了 `content_moderation_records`，见 `moderation/service.ts:490-504`——分配同样该留痕）。
- **负载均衡是假的**：`i % reviewers.length` 只按**本轮**的下标轮询，不看每个审核员**当前在手多少**。审核员队列长度会长期不均，而"分担压力"的初衷就落空了。

**③ 建议**：① `UNIQUE(submission_id)` + 分配时 `INSERT ... ON CONFLICT DO NOTHING`；② 先删/跳过已分配（`NOT EXISTS (SELECT 1 FROM review_assignments a WHERE a.submission_id = s.id)`）；③ `reviewers.length === 0` 时**打一条 warn 并跳过**（不要崩）；④ 用 `LEFT JOIN` 统计在手数量做负载选择；⑤ 加 `expires_at`（如 7 天）+ 每小时回收；⑥ 每次分配写一条 `operation_records`（`actionType='moderation.assign'`）。

---

## 5.【P1】可观测性：积压本身没有指标，方案也没加任何指标

**① 哪部分**：全文。

**② 后果**：`scripts/diagnose.mjs:136-175` 只统计 `background_tasks` 与 `recent_problems`，**完全没有 `content_submissions` 的积压口径**；`/api/health` 明确"不做业务统计"（`src/server/platform/health.ts:1-9`）。所以：
- 方案要解决的"积压"**当前无法被量化**（没有基线，也就无法证明改造有效）；
- 分配器若静默失效（§4 的 `reviewers.length===0`），**没有任何告警**；
- SRE 最需要的三个数（积压条数、最老待审时长、每位审核员在手数）都不在诊断输出里。

**③ 建议**：`diagnose.mjs` 增三项判据：`manual_review` 条数 > 阈值、最老 `submitted_at` 超过 N 小时、存在 `assigned_at` 超过 7 天的分配 → `problems.push` + **退出码 1**（`diagnose.mjs:241-242` 已有该机制）。这也是验收"审核压力分散"的唯一可信方式。

---

## 6.【P1】访问控制：让审核员进 `/admin/submissions` 等于给了他们全量数据面

**① 哪部分**：§4「审核员通过 `/admin/submissions` 页面处理被分配的内容」。

**② 后果**：
- `GET /api/admin/submissions`（`src/app/api/admin/submissions/route.ts:20-72`）**按状态列全量**（`WHERE s.processing_state = ?`，无任何 `assignee` 过滤）；`POST .../decisions`（`src/app/api/admin/submissions/[submissionId]/decisions/route.ts:21-73`）**不校验"这条是不是分给你的"**。只要把 `assertCanAdmin` 换成"管理员或审核员"，审核员就能对**全站任意一条**待审内容做决定——"分配"变成纯装饰。
- 该页面之外还有 `src/app/api/admin/**` 下的其它路由；若审核员走同一条 `assertCanAdmin`，权限会**顺带扩散**（用户管理、备份、设置都在同一前缀下）。
- 这属于最小权限原则的直接违反：分配的语义是"你只处理分给你的"，而方案给的是"你能处理所有"。

**③ 建议**：① 给审核员**独立的、范围受限**的接口（`/api/moderation/queue` 只返回自己的分配 + `/api/moderation/decisions` 校验 `review_assignments.reviewer_id = ctx.userId`）；② 决定时同事务删除/关闭分配行，并在 `content_moderation_records.actorKind` 里如实记 `actor_user_id`（现在 `appendRecordWithin` 写死 `actorKind:'admin'`，`moderation/service.ts:497`——审核员的决定会被记成"管理员做的"，审计口径失真）；③ 不要放开 `assertCanAdmin`，而是新增 `assertCanModerate`。

---

## 7.【P1】能力撤销与在职状态：`role='moderator'` 撤销后，历史分配归谁？

**① 哪部分**：全文（§2 无状态、§3 无回收）。

**② 后果**：`users.role` 是单值列（`0001:26`）——"同时是审核员和管理员"无法表达；撤销审核员只能改回 `'user'`，而**历史分配行仍指着他**。项目对"撤销要留痕"是有硬要求的：`user_roles` 的 `CHECK ((status='revoked') = (revoked_at IS NOT NULL))`（`0040:34-36`）就是这个意思；`revokeRole` 也只打标记、不改历史（`src/server/modules/roles/service.ts:738-759`）。
新表 `review_assignments` 既没有 `status`（pending/done/expired），也没有 `completed_at`/`completed_by`——"这条被谁处理完、什么时候"无从查证。

**③ 建议**：若复用 `user_roles.reviewer`，撤销动作天然有 `revoked_by/revoked_at`；`review_assignments` 补 `status CHECK ('assigned','done','expired')`、`completed_at`、`UNIQUE(submission_id)`、索引 `(reviewer_id, status)`。

---

## 8. 上线前必须补齐的验收清单（SRE 视角）

| # | 验收项 | 判据 |
|---|---|---|
| 1 | 零重建 | 不重建 `users` 表；`pragma table_info(users)` 与 `sqlite_master.sql` 迁移前后一致 |
| 2 | 迁移可回滚 | 新迁移纯增量（`CREATE TABLE/INDEX`），失败可重跑；上线前 `scripts/backup.mjs --label pre-deploy` |
| 3 | 复用既有身份 | 审核权限来自 `user_roles(role_type='reviewer', status='active')`，不新增 `users.role` 取值 |
| 4 | 不重复分配 | 连续跑 10 轮，`SELECT COUNT(*) FROM review_assignments` 不增长（无新增待审时） |
| 5 | 空审核员不崩 | `reviewers.length=0` 时打 warn、不抛错、worker 心跳照常 |
| 6 | 到期回收 | 分配 7 天未处理 → `expired` 并重新入池；被禁用审核员的分配 1 小时内回收 |
| 7 | 数据面最小 | 审核员只能读/处理分配给自己的条目；`/api/admin/**` 对其返回 403 |
| 8 | 积压可见 | `diagnose.mjs` 输出积压条数/最老时长/在手分配，超阈值退出码 1 |
| 9 | 审计完整 | 分配、完成、回收各写 `operation_records`；决定记录的 `actorKind` 与真实身份一致 |

## 附：行号索引

- `atb/tasks/n61-moderation-queue/environment/proposal.md:3-5, 9-15, 17-25, 27-42, 44-45, 47-49`
- `migrations/0001_baseline.sql:22-33`（`users` 及其 `role` CHECK）
- `migrations/0040_user_roles.sql:5-9`（权限底座 vs 能力标记的边界）、`:21-39`（`user_roles` roster）、`:34-36`（撤销留痕）
- `migrations/0007_task_type_plugin_discovery.sql:1,19-84`（重建表范例 + `dsh:migration-transaction=off`）
- `src/server/platform/migrate.ts:51-55, 97-121, 142-143`（排序无重号检测、不替你回滚、`users` 是必需表）
- `src/server/platform/context.ts:10-25`（`CallerContext.role` 与 `isAdmin`）
- `src/server/modules/moderation/service.ts:465-540`（`decideByAdmin` 的权限闸门与记录）
- `src/app/api/admin/submissions/route.ts:20-72`、`...[submissionId]/decisions/route.ts:21-73`（全量数据面）
- `src/server/workflows/decide-submission.ts:63-105`（决定 → 入队发布的既有链路）
- `src/worker/main.ts:170-218`、`src/worker/scheduled.ts:28`（主循环节拍与节流）
- `src/server/modules/tasks/constants.ts:48`（`IDLE_SLEEP_MS = 10s`）
- `src/server/platform/rate-limit.ts:182-184`（"不开 setInterval"的立场）
- `src/server/modules/operations/service.ts:161-174`（`recordOperationInTx`）
- `src/server/platform/health.ts:1-9`；`scripts/diagnose.mjs:136-175, 241-242`
- `docker/compose.yaml:27-42, 69, 94`；`deploy/dsh-review-backup.service:26`；`deploy/dsh-review-backup.timer:12`
- `scripts/restore-backup.mjs:102-111`（恢复到 14 天前的现实）
