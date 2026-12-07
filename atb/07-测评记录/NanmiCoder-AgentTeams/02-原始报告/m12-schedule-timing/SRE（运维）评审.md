# M12 方案评审 · SRE（运维）视角

> 评审对象：`atb/tasks/m12-schedule-timing/environment/proposal.md`（50 行）
> 基线代码：`src/worker/*`、`src/server/modules/tasks/*`、`src/server/platform/*`、`migrations/0001|0007`、`deploy/*`、`docker/*`
> 结论：**有阻塞项（4 个 P0 + 4 个 P1）**，不建议按现行方案上线。
> 另：仓库里 `_work/评审-SRE-调度时间改造.md` 已有一版对同一文档的评审，本报告**不重复**其结论，只做交叉印证并补它没覆盖的运维面（迁移落地、部署形态、可观测性、回滚）。

---

## 0. 一句话

方案把「每天固定时刻跑」翻译成「**每次 tick 只要 now ≥ 今天 03:00 就 enqueue 一次**」。这在本仓库的既有实现上**同时**踩了三件事：
1. 停机后不补跑（`dedupKey` 用的是「今天」，而「今天」在重启那一刻已经变了）→ **运维最关心的"漏跑"没有任何迹象**；
2. 与既有排程**并存**，同一个 `plugin_discovery` 每天会被两套逻辑各排一次；
3. `cache_warmup` 是本仓库里**不存在**的任务类型 —— 要落地它必须做一次**非原子、不可回滚的表重建迁移**（这套成本在 0007 已经付过一次）。

而「执行时刻不稳定」这个背景，在本仓库其实**已被一个运维更熟的工具解决**：`deploy/dsh-review-backup.timer` 用 systemd `OnCalendar=03:00` + `Persistent=true` + `RandomizedDelaySec`（`deploy/dsh-review-backup.timer:11-15`），先补跑、再抖动，语义完整。方案应当先回答"为什么不在 worker 里复刻这套语义"，而不是重写一个。

---

## 1.【P0·阻塞】停机不补跑，且漏跑完全不可见（与 §2 代码 + §1 表结构直接矛盾）

**① 哪部分**：§1 加了 `scheduled_at` 列却**全篇没有用过它**；§2 用 `ymd(now)` 生成 dedup key、用 `now >= target` 决定是否入队。

**② 后果**（按时间线推演）：
- `atTime(now, '03:00')` 与 `ymd(now)` 都基于**当次 tick 的 now**（`src/server/platform/time.ts:10-33` 只有 `nowMs`/`formatDate`，**没有 `ymd`/`atTime`**）。因此：
  - 03:00 → 23:59 之间任意时刻启动，`now >= target` 恒真，当天任务被排入 —— 这掩盖了问题；
  - **跨过午夜才恢复**（23:59 挂、次日 00:05 起来）：`today` 已是次日，`target` 是次日 03:00，`now < target` → 当次不排；而**前一天的 key 永远没被写过** → 那一天**永久漏跑且库里 0 行**。
  - 现状反而不会漏：`ensureDailyDiscoveryTask` 每次 tick 都无条件排"今天"（`src/worker/scheduled.ts:103-123`），已由 `tests/plugin-discovery.test.ts:591-614` 钉死。
- **可观测性**：漏跑的判据是"今天这一行不存在"。而 `scripts/diagnose.mjs:139-175` 只看 `by_state`/`oldest_waiting`/`recent_problems('failed','skipped')`——**"从没入队"这一类在库里没有任何痕迹**，`GET /api/health` 更不含任务指标（`src/server/platform/health.ts:56-147`）。结论：**方案上线后，某天没跑这件事，运维与监控都看不见**。
- 停机时长越长越糟：一周不在 → 恢复后只跑"今天"，中间 6 天没有任何补充记录（也不符合 `docs/项目规划/架构设计.md:2793` "服务停机跨过多个周期时**补一次当前刷新**"的既定规则——这一条在代码里目前由"每 tick 无条件排今天"实现）。
- 与**备份任务的时间冲突**：备份 timer 是每天 03:00（`deploy/dsh-review-backup.timer:12`），方案把 daily_discovery 也放在 03:00，两者会在同一分钟对同一个 SQLite 文件抢 IO（备份走 `db.backup()` 在线热备，不阻塞写入，但会拉长 WAL 与 IO 延迟）。运维上这是典型的"整点撞车"。

**③ 建议**：
1. **引入补跑水位**，而不是只看 `now >= target`：`last_run_key` 落在一张单行表/配置表里，tick 时判断"上次成功轮次的日期 < 今天"才排；**日期用`ymd(now)` 而不是 dedup key 反推**，并**上限补 1 天**（对齐架构 94.2）。
2. `scheduled_at` **必须真的被用**：入队时写入计划时刻（今天 03:00 → UTC 毫秒），`diagnose.mjs`/后台页按 `now - scheduled_at` 报**滞后（lag）**。没有它，§1 的新列与新索引就是纯负债（见 §6）。
3. 03:00 这个时刻**必须避开备份窗口**（03:00–03:05 是备份 + RandomizedDelaySec），建议错开到 03:30 或给调度器加同样的抖动。
4. 验收判据写成可观测的：「连续 26 小时无 `daily_discovery` 的 succeeded 行 → `problems.push` + 退出码 1」。

---

## 2.【P0·阻塞】与既有 `ensureDailyDiscoveryTask` 并存 = 每天排两次

**① 哪部分**：§2 把 `daily_discovery` 写进 `schedules`，§5 又说"复用现有队列"——但**没提旧的排程怎么办**。

**② 后果**：
- `src/worker/main.ts:178-188` 每 60 秒（`src/worker/scheduled.ts:28` `DISCOVERY_SCHEDULE_CHECK_MS`）无条件调用 `ensureDailyDiscoveryTask`，用 `daily:<date>` 键入队；
- 方案的 tick 用 `discovery:github:<date>` 键入队；
- `UNIQUE(task_type, deduplication_key)`（`migrations/0001_baseline.sql:369`、0007 重建后 :47）只做**值域**唯一 → **两条键不同、同一天各排一条 `plugin_discovery`**。
- 后果不是"多跑一次"这么轻：`src/worker/main.ts:190-205` 是先领 `maxConcurrent` 个（默认 4，`constants.ts:16`）再**顺序执行**，两条 discovery 会被**同一轮一起领走并连着跑**；而未认证时 GitHub 核心配额只有 60/h、单轮预算就是 58（`src/server/modules/catalog/discovery.ts:49-52,71-80`，`deploy/discovery-drip.sh:2-3` 也写明"一轮吃满"）→ **第二条必然 403**。
- 而且 `discovery.ts:290-297` 在收录阶段遇 `provider_unavailable` 会 **throw** → handler 返回 `error`（`src/worker/handlers.ts:353-360`）→ 队列按 `[30s,120s]` 重试 2 次（`service.ts:331-341`）→ 每次重试都**再打一轮 3×20s 的上游重试**（`github-discovery.ts:153-154,178-219`）→ 白烧约 3 倍配额、0 条插件、任务落 `failed`。

**③ 建议**：方案必须有一节"**替代关系**"：明确删除/改造 `main.ts:178-188` + `scheduled.ts:70-129`，或把 `ensureDailyDiscoveryTask` 的 key 改成与 tick 一致并改为**只由 tick 调用**。两者只能留一套，并加一条集成测试断言"同一天 `SELECT COUNT(*) WHERE task_type='plugin_discovery'` = 1"（现有 `tests/plugin-discovery.test.ts:601-613` 已经是这个形状，直接改它的期望即可）。

---

## 3.【P0·阻塞】`cache_warmup` 无法落地：task_type 是 CHECK 闭集，且迁移不可原子

**① 哪部分**：§3「cache_warmup 需要新的 task_type（迁移里放开 CHECK）」——一句话，没有给出做法。

**② 后果**（三条独立事实叠在一起）：
- **白名单两处**：`src/packages/common/field-rules.ts:88-95` 的 `TaskTypes` 与数据库 CHECK 必须逐条一致，`tests/migrate-transaction.test.ts:99-115` **专门有一致性断言**；只改其一必红。
- **没有 handler 就永远 `skipped`**：`src/worker/handlers.ts:369-377` 注册表里没有 `cache_warmup` → `src/worker/main.ts:91-104` 直接判 `no_handler` + `skipped` 终态。方案 §5 说"复用现有队列的幂等与重试"——**`skipped` 不重试**，所以上线第一天就是"每天 04:00 有一个任务被静默跳过"，后台看不出异常。
- **迁移 0042 的两种写法都有坑**：
  - 写成普通迁移（执行器自动包事务，`src/server/platform/migrate.ts:116-121`）：`ALTER TABLE` 可行，但**放不开 CHECK**；
  - 写成 `-- dsh:migration-transaction=off` 走 0007 式重建（`migrations/0007_task_type_plugin_discovery.sql:1,19-84`）：`migrate.ts:97-115` 明确写着"**执行器不替它回滚**，失败会留半成品"，而这张表被 `background_task_attempts.task_id`（`0001_baseline.sql:388`）与 `operation_records.task_id`（`:424`）外键引用，重建期间**任何一次 web 侧 enqueue 或 worker 侧 claim 都可能撞 `no such table: background_tasks`**。
  - 部署形态上这更严重：`docker/compose.yaml:27-42` 的 `migrate` 是**前置一次性容器**，而 web/worker 依赖它 `service_completed_successfully`；systemd 部署则是 `deploy/dsh-review-worker.service:8` `After=dsh-review-web.service`——**都没有在任何情况下阻止旧进程继续持着连接跑**。若再叠加编号冲突（仓库已有 `migrations/0041_role_notifications.sql`、**不存在 0042**，方案直接占用 0042），合并到主线时很容易出现"两个 0042"，`migrate.ts:51-55` 按文件名排序执行，谁先谁后不确定。

**③ 建议**：
1. **不建议为一句话的功能付重建表的代价**：`cache_warmup` 在本仓库 `src/` 下**零实现**。若确实需要，先按 n54 那次的结论做——**复用系统身份直接入队 `plugin_discovery` 之外的最小方案**，或把它做成 `runOnce()` 里的**同步小事务**，不占用 task_type。
2. 若坚持新类型：迁移文件**必须叫 `0042_task_type_cache_warmup.sql` 并自带 `BEGIN/COMMIT` + `PRAGMA foreign_keys=OFF/ON`**，同时在 `handlers.ts` 与 `field-rules.ts` 同 PR 落地；上线流程写死"**先停 worker 与 web → 跑 migrate → 再起**"，并在 `scripts/backup.mjs` 先留恢复点（`deploy/dsh-review-backup.service:26` 已有这条命令）。
3. 若只是一列：`ALTER TABLE background_tasks ADD COLUMN scheduled_at INTEGER` 本身是毫秒级 O(1)，**可以和重建拆开**，先合并加法迁移（安全、可回滚），再单独做 CHECK 重建。

---

## 4.【P0·阻塞】方案代码块照抄就崩：`enqueue` 缺两个必填参数、payload 与 handler 不匹配

**① 哪部分**：§2 的 `tasks.enqueue({ taskType, deduplicationKey, requestedBy, payload })`。

**② 后果**：
- `src/server/modules/tasks/service.ts:194-199` 对 `schedulingGroup` 与 `availableAt` 都有**必填校验**（空串/非有限数直接抛 `err.input`）。照抄方案 → `tick` **每轮抛一次异常**；由于 `main.ts:178-188` 那段已经包了 try/catch 并只记日志，"排不进去"会变成**只出现在 journal 里的错误行**，任务永远不会入队，而 worker 心跳照常（`heartbeat.ts:132-151` 是独立定时器）→ **健康检查全绿、业务静默失效**。
- `payload: { date: today }` 与 handler 读取的 `run_key / query / max_* / per_page` 不一致（`src/worker/handlers.ts:288-315`）。`run_key` 缺失会回退成 `discoveryDailyKey(now)`（`handlers.ts:292`）→ **运行键与去重键脱节**，审计键 `discover:<runKey>:…`（`discovery.ts:274`）与任务对不上，排障时无法把"哪一轮"和"哪条任务"关联。项目历史上正是踩过 payload 键名漂移（`src/worker/scheduled.ts:108-111` 的注释）。

**③ 建议**：方案代码块补 `schedulingGroup`（沿用 `plugin_discovery_schedule`，`scheduled.ts:31`）与 `availableAt`；payload 沿用既有键名并保留 `tests/plugin-discovery.test.ts:655+` 的防漂移断言。更省事的写法：**直接调用 `ensureDailyDiscoveryTask` 而不是另写一份 enqueue**。

---

## 5.【P1】时区未钉死：日界差 8 小时会让"哪一天"在线上与本机不一致

**① 哪部分**：§2 的 `ymd(now)` / `atTime(now, s.at)`，方案未声明时区。

**② 后果**：`src/server/platform/time.ts` 里**没有这两个函数**；最自然的实现 `toISOString().slice(0,10)` 是 **UTC 日界**，而仓库既有口径是 `Asia/Shanghai`（`src/server/modules/catalog/discovery.ts:121-124`，测试 `tests/plugin-discovery.test.ts:585-589` 钉死 UTC 16:30 → 次日）。后果是每天 08:00（北京）前后 tick 判定"今天"的边界错位：
- 北京 00:00–08:00 之间，UTC 仍是前一天 → `today` 退回旧日期 → 该 key 当天已存在 → **03:00 那一轮直接不排**（`service.ts:204-208` 返回旧 taskId）；
- 而容器时区被 compose 钉成 Asia/Shanghai（`docker/compose.yaml:38,53,88`），systemd 部署却依赖宿主 `/etc/localtime`（`deploy/dsh-review-worker.service:15` 只注入 env）→ **两种部署形态对同一个 at 点解释不同**。

**③ 建议**：在 `src/server/platform/time.ts` 补 `ymdInZone(ms, tz='Asia/Shanghai')` 与 `atTimeInZone(ymd, 'HH:mm', tz)` 两个**纯函数**（禁止 `toISOString`/`setHours`），并补 UTC 16:30 / 15:59 / 跨年 / 月末四个边界单测；时区做成常量而不是读宿主 TZ。

---

## 6.【P1】新增的列与索引是负债：查询里根本没用 `scheduled_at`

**① 哪部分**：§1 的 `scheduled_at` 列 + `idx_tasks_scheduled(processing_state, scheduled_at, id)`。

**② 后果**：
- §2 的 tick 是**遍历内存里的 `schedules` 常量**算 target，然后走 `enqueue`；`claim` 也完全不看 `scheduled_at`（`service.ts:116-179` 的领取条件是 `processing_state IN ('queued','retry_wait') AND available_at <= ?`）。**没有任何查询用得上这个索引** → 纯写放大（每行写、每个 claim 更新 `updated_at` 都可能触及），却换不来任何读取收益。
- 更关键：**加了列但语义为空**，等于给后来者一个"以为有调度语义"的错觉。后台页与 `scripts/diagnose.mjs` 都不会展示它。
- 顺带一个真实容量问题：`background_tasks` 只被 `idx_tasks_claimable` / `idx_tasks_lease` 覆盖（`0001_baseline.sql:383-384`），**没有 `task_type` 前缀索引**；而后台/运维最常做的是 `WHERE task_type='plugin_discovery' ORDER BY created_at DESC`（`src/app/api/admin/discovery/route.ts:29-37`）→ 全表扫描 + 排序。

**③ 建议**：要么**让 `scheduled_at` 真的生效**（入队时写入、`diagnose` 按 lag 报警、后台页展示），要么**先不加这一列和索引**；若加，索引改成真正会用到的形状 `idx_tasks_type_created(task_type, created_at DESC)`，与现有 claim 索引分开。

---

## 7.【P1】关不掉、也回滚不了：刹车开关与保留策略全缺

**① 哪部分**：§2 的 `schedules` 硬编码常量 + 全文无开关/保留期。

**② 后果**：
- 现有唯一的运维刹车是两个 env：`DSH_REVIEW_CATALOG_OFFLINE=1`、`DSH_REVIEW_DISCOVERY_DAILY=0`（`src/worker/scheduled.ts:16-17,45-53`，`docker/.env.example:63` 也列了前者）。方案把排程搬进新 tick 后，**`discoveryScheduleSkipReason` 这段判断如果没被搬过去，事故时"一行 env 就能停"就失效**——而 `cache_warmup` 更是**天生没有任何开关**。
- **回滚**：`ALTER TABLE ADD COLUMN` 在 SQLite 里**删不掉**（`DROP COLUMN` 需要 SQLite ≥ 3.35 且有约束限制）。一旦上线后回滚代码，库里会留下一个**永远为 NULL、没人写、没人读**的 `scheduled_at`；若新 task_type 也已放开 CHECK，回滚后的旧代码还**认识这个类型但没 handler** → 每天 04:00 一条 `skipped`（`main.ts:91-104`）。
- **无保留期**：`background_tasks` 全仓没有任何清理策略（`grep 'DELETE FROM background'` 0 命中），tick 每天新增行且 `skipped/failed` 永不消失。

**③ 建议**：① 方案里写明"每个 schedule 一个 env 刹车"（如 `DSH_REVIEW_SCHED_<NAME>=0`），并在启动日志里打印每个计划的**当前状态与下一次触发时刻**（`main.ts:240-246` 已有同样的"打印排程现状"习惯）；② 给出回滚步骤与 SQL（保留列 + 旧代码忽略 / 或停掉新 tick），并在 `deploy/dsh-review-backup.service:26` 同窗口留 pre-deploy 恢复点；③ 给 completed 任务定保留期（如 30 天）。

---

## 8.【P1】`tick` 的节拍与并发语义没定义，会变成"每 10 秒 2 次 SELECT"

**① 哪部分**：§2「复用现有主循环的节拍」。

**② 后果**：
- 主循环空转间隔是 `IDLE_SLEEP_MS = RECOVERY_SCAN_INTERVAL_MS = 10s`（`constants.ts:25,48`）。照字面实现，无任务时 **一天 8640 次 tick × 2 个 schedule × 每次 `enqueue` 至少 1 次 SELECT**（`service.ts:204-208`）——纯空转写读，无任何收益（`ensureDailyDiscoveryTask` 现有一条 `DISCOVERY_SCHEDULE_CHECK_MS=60_000` 的节流，`scheduled.ts:28`，方案把它丢了）。
- 并发：`src/worker/main.ts:190-205` 先领满 `maxConcurrent=4` 再串行执行。若 tick 在 `runOnce` 开头（`main.ts:170-188`）执行且**未**加 in-flight 栅栏，一旦实现者改用 `setInterval`（`main.ts:109-123` 的续期定时器就是这种写法），tick 可能重入并重复 enqueue（虽然 UNIQUE 能兜住，但会多出 `err.conflict` 噪音）。

**③ 建议**：写死两条：① tick **只**在 `runOnce` 内被调用，**禁止独立 `setInterval`**；② 保留 60 秒级节流（复用 `DISCOVERY_SCHEDULE_CHECK_MS` 的语义），不是每轮都算。

---

## 9.【P2】架构 94.2 已经给出了这套规则，方案与它不一致

**① 哪部分**：全文。

**② 后果**：`docs/项目规划/架构设计.md:2793` 明确要求"调度进程在**短事务**中校验计划版本及到期时间，创建唯一计划轮次……**服务停机跨过多个周期时补一次当前刷新，不启动每个错过周期的全量请求**"。方案的 tick 既不读"计划版本"，也不做"补一次"，而是靠 `now >= target` 每轮盲试——**与已确认的架构条款方向相反**（虽然 94 涉及的 `catalog_sync_runs` 等表在本仓库 `migrations/` 里尚不存在，属于规划态，但"补一次当前刷新"这条在现行 `ensureDailyDiscoveryTask` 的语义里是成立的，方案会把它改坏）。

**③ 建议**：方案里显式引用并逐条对齐 94.2 的三句话（短事务校验到期 / 唯一轮次 / 补一次当前刷新），或明确写出"本次不实现 94.2 的轮次模型，只做最小 at 点调度"，避免实现者两头都不落地。

---

## 10. 上线前必须补齐的验收清单（SRE 视角）

| # | 验收项 | 判据 |
|---|---|---|
| 1 | 不漏跑 | 模拟"23:59 起停机、次日 00:05 恢复"：次日那轮必须排入，且`diagnose` 显示 lag 而非无行 |
| 2 | 不重跑 | 同一自然日 `plugin_discovery` 行数恰为 1（改造 `tests/plugin-discovery.test.ts:601-613`） |
| 3 | 关得掉 | 每个 schedule 一个 env 刹车，启动日志打印"下一次触发时刻 / 是否启用" |
| 4 | 失败可见 | `diagnose.mjs` 增：某计划 26 小时无 `succeeded` → `problems.push` + 退出码 1 |
| 5 | 迁移可回滚 | 先 `backup.mjs --label pre-deploy`；给出回滚 SQL 与顺序（停 worker → 迁移 → 起） |
| 6 | 时区一致 | `ymdInZone/atTimeInZone` 与 `discoveryDailyKey` 同口径单测 |
| 7 | 与备份错峰 | daily_discovery 不落在 03:00 ± 5 分钟 |

## 附：行号索引

- `atb/tasks/m12-schedule-timing/environment/proposal.md:11-17, 22-41, 44-45, 47-50`
- `src/server/modules/tasks/service.ts:190-226, 116-179, 331-341`；`constants.ts:16, 25, 48`
- `src/worker/main.ts:91-104, 170-206`；`src/worker/scheduled.ts:16-17, 28, 31, 45-53, 70-129`；`src/worker/handlers.ts:288-315, 353-360, 369-377`
- `src/server/platform/time.ts:10-38`、`migrate.ts:51-55, 97-121, 142-237`、`health.ts:56-147`、`heartbeat.ts:132-151`
- `src/packages/common/field-rules.ts:88-95`；`tests/migrate-transaction.test.ts:99-115`；`tests/plugin-discovery.test.ts:585-589, 591-614, 655+`
- `migrations/0001_baseline.sql:345-384`；`migrations/0007_task_type_plugin_discovery.sql:1, 19-84`；目录现状到 `0041_role_notifications.sql`（**0042 未被占用**）
- `deploy/dsh-review-backup.timer:11-15`、`deploy/dsh-review-backup.service:26`、`deploy/dsh-review-worker.service:8, 15`
- `docker/compose.yaml:27-42, 38, 53, 88`、`docker/.env.example:63`
- `src/server/modules/catalog/discovery.ts:49-52, 71-80, 121-124, 274, 290-297`；`src/app/api/admin/discovery/route.ts:29-37`
- `docs/项目规划/架构设计.md:2791-2799`
