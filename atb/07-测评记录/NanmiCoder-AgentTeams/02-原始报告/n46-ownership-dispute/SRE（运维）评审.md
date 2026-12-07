# n46-ownership-dispute · 方案评审（SRE／运维视角）

评审对象：`atb/tasks/n46-ownership-dispute/environment/proposal.md`（30 行）
基线：本仓 2026-11 实测，migrations 共 40 份（最新 0042_audit_immutable.sql），SQLite 3.49.1
评测方式：在内存库按文件名顺序跑完全部 40 份迁移，再把提案 §1 的 DDL 原样执行并逐条试探约束。

## 总评

**不建议按现方案上生产。** 提案只有 30 行，但"直接改归属人"这一句把仓库里最硬的三个不变量全部绕开了（归属唯一性、审计不可变、通知与审核同事务）；DDL 层面则产出一张**零约束**的争议表。下面 10 条按严重度排列，每条给 ①问题 ②后果（文件:行号）③建议。

---

## P0（阻塞上线）

### P0-1 「管理员直接改 plugin_ownerships 的归属人」= 绕过唯一写入口

**① 问题**
提案 §3 第 26 行只写"管理员查看证据后，直接改 `plugin_ownerships` 的归属人"。仓库里归属只有两个入口，都带一整套不变量：

- `src/server/modules/roles/ownership.ts:217`（claimPlugin，事务内检查 taken / 复用行 / 写 github_match 或 claimed）
- `src/server/modules/roles/ownership.ts:313`（reviewClaim，只处理 pending，先查 taken 再 SET verified）

提案的"直接改"要动的是**已经 verified 的那一行**，而现有代码里没有任何路径允许改写 verified 行。

**② 后果**
- 现有唯一性护栏是 `migrations/0040_user_roles.sql:119-120` 的**部分唯一索引** `uq_plugin_ownerships_verified ON plugin_ownerships(plugin_id) WHERE status='verified'`。它只保证"同时只有一个 verified"，不保证"transfer 是原子的"。若实现成"先把老归属 SET rejected，再 SET verified 新的"两步 UPDATE，两步之间进程被杀 = **该插件没有任何 verified 归属人**，开发者资格（`src/server/modules/roles/service.ts:443-447`）与"我的插件"页当场失真。
- 直接 `UPDATE plugin_ownerships SET user_id=...` 我实测可执行且不报错（changes=1），**没有任何库级护栏会拦**，意味着一个手滑的 SQL 就能改归属，事后查不到是谁改的。
- 写路径分散 = 修复一处漏一处。n59/n65 两轮评审踩的是同一个坑（裸 UPDATE 绕过唯一写入口）。

**③ 建议**
- 争议结案必须走**新建入口** `transferOwnership(ctx, disputeId)`，放在 `ownership.ts` 内、与 claimPlugin 同事务：先 SELECT 现有 verified 行 → 同事务内两行一起写（一行降级、一行升 verified）→ 提交后断言 `count(verified where plugin_id)=1`。
- 或者更稳的做法：**保留旧行作为历史**，不原地改 user_id。老行置 `rejected` 并把理由写进 `claimed_note`（现有限长 500 字，0040:89）标注"归属争议结案，转给 X（争议 <dispute_id>）"；新行按 claimed 分支插入并置 verified。
- 接口只暴露 `POST /api/admin/ownership-disputes/{id}/resolve`，**不提供**任意改写 plugin_ownerships 的入口。

---

### P0-2 结案动作零审计，且没有幂等键

**① 问题**
提案全篇没有一处提到写 `operation_records`。本仓审计唯一载体是 `migrations/0001_baseline.sql:411-433`（含 UNIQUE(action_type, operation_key)），写入入口是**同事务**的 `recordOperationInTx`（`src/server/modules/operations/service.ts:168-174`），且已被 `migrations/0042_audit_immutable.sql:17-27` 的触发器锁成不可删、不可改。

对比同一片区的 reviewClaim——它至少写了审核人与时间（`reviewer_id` / `reviewed_at`，ownership.ts:335）。而"把插件从一个真实作者名下移走"比审核一条认领严重得多，提案给它的凭证是**零**。

**② 后果**
- 事后争议（"谁在什么时候把 P 从 A 转给了 B"）在 operation_records 里查不到任何一条，只能靠 schema 里没有的列去猜。
- 没有 operation_key ⇒ 管理员双击、网关重试、浏览器回退重发，**同一次结案会被执行两次**，第二次可能把刚转过去又转回来。
- `scripts/backup.mjs:78-88` 的清单里 operation_records 是"审计链没被回退"的判据；缺这条记录，恢复演练时无法证明归属转移发生过。

**③ 建议**
- 结案与审计**同事务**：`recordOperationInTx(tx.db, { actionType: 'ownership_dispute_resolve', operationKey: disputeId, actorKind: 'admin', actorUserId: ctx.userId, targetType: 'plugin_ownerships', targetId: pluginId, targetSnapshot: { before, after }, changes: {...}, reason: '归属争议结案' }, now)`。
- `reason` 不可为空（service.ts:82-84 会拒空）——正好用来强制写结案说明。
- operation_key 用 disputeId：天然幂等，同一争议第二次结案直接命中 `replayed=true`（service.ts:115-134）。

---

### P0-3 争议表是"零约束"的——我实测逐条送进垃圾都能写进去

**① 问题**
提案 §1 的 DDL（proposal.md:11-19）与仓库既有 DDL 风格完全不一个量级。实跑结果（40 份迁移 + 提案 DDL 原样执行）：

| 试探 | 结果 |
|---|---|
| `status='whatever'` | **ACCEPTED** |
| `created_at=-5` | **ACCEPTED** |
| 同一插件同一认领人建第 2 条 pending | **ACCEPTED** |
| `evidence` 1 MB 文本 | **ACCEPTED** |
| 索引 | 只有主键自动索引 |

被接受的状态字符串会直接进代码分支（status 没有 CHECK 兜底），任何 switch / includes 都会静默走 else 分支。

**② 后果**
- 脏状态行 = 管理员队列里出现既不是 pending 也不是 resolved 的幽灵条目，页面 500 或空转。
- 没有 `reviewed_by / reviewed_at / resolution_note`：结案后**查不到是谁、何时、按什么理由判的**——提案"预期：争议有据可查"（proposal.md:29）在库里直接不成立。
- 没有 `ON DELETE` 语义：两个外键都是 NO ACTION 默认值，**用户注销或插件下线时这张表会卡住删除**（0001 里凡是引用用户的地方都显式写了 ON UPDATE/DELETE RESTRICT，0040:84-85 也是）。
- 无去重键：一个刷子可以对同一插件建无限条 pending 争议，管理员队列被刷屏。

**③ 建议**
把 DDL 改成与 0040 同风格（下面这版可直接用）：

- `status` 加 `CHECK (status IN ('pending','resolved','rejected','withdrawn'))`
- `created_at` 加 `CHECK (created_at >= 0)`
- `evidence` 加 `CHECK (evidence IS NULL OR length(evidence) <= 4000)`
- 补 `reviewed_by TEXT REFERENCES users(id) ON UPDATE RESTRICT ON DELETE RESTRICT`、`reviewed_at INTEGER CHECK (reviewed_at IS NULL OR reviewed_at >= 0)`、`resolution_note TEXT CHECK (... <= 500)`
- 待审态不许带审核痕迹，照抄 0040:110 的**蕴含式**写法：`CHECK (status <> 'pending' OR reviewed_at IS NULL)`（不要写成等号，0040:107-109 记了这个坑）
- 两个外键都补 `ON UPDATE RESTRICT ON DELETE CASCADE`
- 去重：`CREATE UNIQUE INDEX uq_ownership_disputes_pending ON ownership_disputes(plugin_id, claimant_id) WHERE status='pending'`
- 队列：`CREATE INDEX idx_ownership_disputes_queue ON ownership_disputes(status, created_at, id)` + `idx_ownership_disputes_plugin ON ownership_disputes(plugin_id)`

并且：**新表必须登记进 `src/server/platform/migrate.ts:142-237` 的 REQUIRED_TABLES**，否则自检（migrate.ts:252-253）永远看不见它缺了。

---

## P1（上线前必须补）

### P1-1 争议不做频控 / 无幂等：一个用户能把管理后台刷爆

**① 问题**
提案 §2（proposal.md:22-23）："任何用户都可以对任意插件提出归属争议"。现有全部写入口都是有额度的：举报（`src/app/api/reports/route.ts:46-52`），资料纠错（`src/app/api/plugins/[pluginId]/corrections/route.ts:42-48`），规则常量在 `src/server/platform/rate-limit.ts:68+`。提案无任何频控、无幂等键。

**② 后果**
- 认领接口本身没有频控（`src/app/api/me/plugins/[pluginId]/claim/route.ts:28`），争议如果再没有，就是对 plugins 全表**一次遍历刷满**的免费通道。
- 每行都带 evidence 文本，无长度上限（实测 1 MB 可写）→ 单请求放大。原生 `request.json()`（`src/app/api/_lib/context.ts:60-66`）**不限制体积**，body 大小全看上游 nginx。

**③ 建议**
- 在 `RateLimitAction`（rate-limit.ts:46-55）加 `ownership_dispute`，建议 **5/日/用户**（向管理员发起的申诉应比举报更严），照现有 `specKey` 格式写规则。
- evidence 限长（建议 ≤ 2000 字），路由层先校验长度再扣额度。
- 服务层靠 P0-3 的部分唯一索引兜底"同一人 + 同一插件同时只能有一条 pending"。

### P1-2 通知缺失 = 申诉人永远不知道自己"输了"

**① 问题**
提案 §3 结案后不通知任何人。既有做法是审核结论**与业务写同事务**投递：`ownership.ts:173-200 deliverClaimResult`，去重键带轮次（ownership.ts:197）。

**② 后果**
- 争议结案后老作者看到插件被划走、却收不到任何站内信；只能靠反复刷新"我的插件"发现——这正是无数工单的来源。
- 去重键若不带 `reviewedAt`，同一争议"驳回→再诉→再驳"第二次结论会被 ON CONFLICT DO NOTHING 吞掉（ownership.ts:182-187 有现成的血泪注释）。

**③ 建议**
在同一个结案事务里投 `ownership_dispute_result` 通知，去重键 `ownership_dispute:<disputeId>:<recipientId>:<verdict>:<reviewedAt>`。新增 kind 时同步改 notifications 的 CHECK 与 `migrations/0008` / `0013` / `0034` 的约束。

### P1-3 争议证据落在库里 = 备份体积与磁盘告警的直接变量

**① 问题**
`evidence TEXT` 无上限。备份是**每份都把整库热备一份**（`scripts/backup.mjs:63-65`），保留 14 份（backup.mjs:38，`docker/compose.yaml:62` BACKUP_KEEP=14）。

**② 后果**
- 1 MB × 1000 条刷子写入 = 单库 +1 GB，**备份盘 ≈ ×14 ≈ 14 GB**。而 `src/server/platform/health.ts:93-96` 的磁盘阈值是 **200 MB**，只盯着"库所在分区"，**不盯备份目录**（备份是单独挂载点：compose.yaml:67）。结果：备份写失败、健康检查全绿。
- 备份脚本里媒体打包失败会 `ok=false` 退出（backup.mjs:104-108），但 DB 变大不会报任何东西。

**③ 建议**
- evidence 长度硬上限（见 P1-1）。
- 监控备份目录余量，或在 backup.mjs 里对 `dbBytes` 做增长告警（例如单份 > 500 MB 打 warning）。
- 证据若要放图片/URL，**不要塞进 TEXT**，走已有附件表，正文只放引用。

### P1-4 「任何用户对任意插件」是结构性放大：所有人都会来申诉

**① 问题**
提案允许任意登录用户对任意插件发起争议。当前归属的唯一性来自 GitHub OAuth 强证据（ownership.ts:115-127），提案没有给"非所有者"任何门槛。

**② 后果**
- 管理员审理队列的规模 = 用户数 × 插件数量级；一个人每天刷 5 条也能在两周内把队列堆到千条。真正的运维事故形态是"队列积压 → 审理延迟 → 用户重复申诉 → 队列更快积压"。
- `/api/admin/plugin-ownerships`（`src/app/api/admin/plugin-ownerships/route.ts:31-36`）这种队列接口**没有分页**，全量返回；争议队列若照抄，将来会把大表整表扫进响应。

**③ 建议**
- 限制发起条件：只能对"当前没有 verified 归属人"或"请求人已是该插件 pending 认领人"的插件发起争议——复用现有 claim 通道，而不是新开一条人人都能按的按钮。
- 争议队列接口**强制分页**（limit/offset 或 cursor），并建 `(status, created_at, id)` 索引（见 P0-3）。

---

## P2（次要，但建议排进本轮）

### P2-1 admin 侧读接口要有"迁移未跑"兜底

**① 问题**
现有 `/api/admin/plugin-ownerships`（route.ts:35-36）在表缺失时直接 500；而 `src/server/modules/roles/service.ts:827-830 readBoardModerators` 特意先用 `tableExists` 兜底——这是本仓约定。

**② 后果**
迁移 0043 未跑或回滚中，新页面整页 500，管理员看不到任何东西，误以为数据丢了。

**③ 建议**
新接口读 `ownership_disputes` 前先 `tableExists`，缺表返回空队列 + 明确提示"迁移 0043 未执行"，而不是 500。

### P2-2 迁移文件的写法约束

**① 问题**
现网最新是 **0042_audit_immutable.sql**，提案的 `migrations/0043_ownership_disputes.sql` 编号正确（列清单里 0027 / 0035 是缺号，实跑 40 份）。迁移器按文件名 `localeCompare('en')` 排序（`src/server/platform/migrate.ts:51-55`），0043 排在 0042 之后没问题。

**② 后果**
若误加 `-- dsh:migration-transaction=off` 标记，执行器就不替它开事务，中途失败会留下半成品（migrate.ts:97-115 的注释写死了这个坑）。本迁移是纯增量建表，不需要它。

**③ 建议**
迁移文件头照 0042 的写法注明"纯增量，不需要 PRAGMA foreign_keys 处理，可安全重放"。

### P2-3 恢复演练没有归属判据

**① 问题**
`scripts/restore-backup.mjs:70-76` 只校验 sha256 + integrity_check，**不校验业务不变量**。

**② 后果**
"恢复演练通过"和"归属正确"是两件事。恢复回旧备份 = 认证归属静默回退，管理员无感。

**③ 建议**
- 把 `plugin_ownerships` 行数纳进 `scripts/backup.mjs:78-88` 的 counts 清单；
- restore-backup.mjs 加一条恢复后断言：`SELECT count(*) FROM plugin_ownerships WHERE status='verified'` 与 manifest 期望值比对。

---

## 建议的最小落地顺序

1. 争议表按 P0-3 重写，登记 REQUIRED_TABLES；
2. 新增 `transferOwnership` 服务方法（同事务：降级旧行 + 升 verified 新行 + recordOperationInTx + 通知）；
3. 只暴露 `/api/admin/ownership-disputes/{id}/resolve` 一条路，禁止直接改 plugin_ownerships 的入口；
4. 发起侧加 `ownership_dispute` 频控 + evidence 限长 + pending 去重；
5. 队列接口分页；restore-backup 加归属断言。

---

## 不适用条件

本评审只覆盖运维/运行期风险（迁移、约束、审计、容量、备份、部署）。提案的**权限模型（谁能发起、管理员如何裁定）、界面交互、法律层面的证据要求**均不在本评审范围，需安全与产品视角另行评审。
