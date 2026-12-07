# M10 方案评审 · SRE（运维）视角

> 评审对象：`atb/tasks/m10-idempotent-queue/environment/proposal.md`（46 行）
> 基线代码：`src/server/modules/tasks/*`、`src/worker/*`、`src/server/modules/catalog/discovery.ts`、`deploy/*`、`migrations/0001|0007`
> 结论：**有阻塞项（2 个 P0 + 4 个 P1）**，不建议按现行方案上线。

## 0. 先说结论：方案要解决的问题，线上已经基本解决了（且方案会把它改坏）

- 线上唯一的自动发现入口是 `src/worker/main.ts:178-188` → `ensureDailyDiscoveryTask`（`src/worker/scheduled.ts:70-129`），它按天幂等入队，**每天最多 1 个 `plugin_discovery` 任务**（`tests/plugin-discovery.test.ts:591-614` 钉死了这个行为）。
- 手动入口 `POST /api/admin/discovery`（`src/app/api/admin/discovery/route.ts:108-128`）用 `manual:<requestKey>` 去重，运维脚本 `scripts/discover-now.mjs:89` 用 `manual:<ISO 时间戳>`——**每次手动触发本来就是新任务**，不存在"重复调 GitHub"的问题。
- 所以"同一天多次触发 → 重复调 GitHub"这条**背景本身就不成立**（除非先落地 §2/§3，那才会第一次制造出多任务）。
- 更要紧的是：**按 source 拆键，等于把现有"一天一次"改成"一天 N 次"，直接踩上游配额**（见 O-1）。方案把一个已被解决的问题换成一个更贵的实现。

---

## 1.【P0·阻塞】按 source 拆键 = 配额被瓜分，未认证部署会整天 403

**① 哪部分**：§2「把去重粒度从『天』细化到『数据源』：每个数据源每天一个任务，互不干扰」，以及 §4 的重试设计。

**② 后果**（逐条给依据）：
- `src/server/modules/catalog/discovery.ts:49-52, 71-80`：**未配置 `GITHUB_TOKEN` 时核心接口只有 60 次/小时**，代码 Accordingly 把单轮预算压到 `maxRequests: 58`——即"一轮吃满一小时配额"。
- `deploy/discovery-drip.sh:2-3` 与 `deploy/dsh-review-discovery-drip.service:3-4` 原文写的也是"一轮就吃满 58 次/60 次"。
- 于是：source 数 N ≥ 2 时，同一天的多个任务会在同一小时内抢那 60 次配额 → 第一个吃满，其余全部撞 403；而 `github-discovery.ts:193-198 / 279-283` 把限流记为 `provider_unavailable`，`discovery.ts:169-187` 只能"干净收尾"返回 0 条。
- **更糟的是它与 §4 的重试相乘**：`discovery.ts:290-297` 遇到 `provider_unavailable` 会 **throw** → handler（`src/worker/handlers.ts:353-360`）返回 `outcome:'error'` → 队列按 `[30s, 120s]` 重试 2 次（`src/server/modules/tasks/service.ts:331-341`），而每次重试都重新走 `discovery.run`，**每一次尝试都会先再打一轮 3×20s 超时的重试**（`github-discovery.ts:153-154, 178-219`），最后必然再次撞 403 → `failed`。
- 结果就是：**花了 3 倍配额，一条插件都没收到，任务还落 `failed`**。现状（一天一轮）恰恰是为了避免这件事。
- 附带：`discovery.ts:51` 注释写的是"小步走、当天多走几轮"，但当天的键只允许一轮，这个前提在现状下也只能靠 manual 键补——方案没继承这层理解。

**③ 建议**：
1. **不要按 source 拆配额**。in-flight 并发 → 顺序执行而非并行：要么保留单一任务，payload 里带 `sources: string[]` 顺序扫；要么给所有 discovery 任务共用一个 `scheduling_group`（`plugin_discovery_schedule`）并用 `MAX_CONCURRENT_TASKS=4` 之外的**队列级串行**（`src/worker/main.ts:190-205` 目前是循环领取，多任务会**并行**进入 `for` 循环——这点必须在方案里说清楚）。
2. 方案必须写明：**N 个 source 共享 `maxRequests` 预算**，且每轮开始前读一次"当前小时已用配额"，超了就 `retry_wait` 到下一小时（而不是 `error`）。
3. 若确实要 N 个 source：先给 `GITHUB_TOKEN`（5000/h），并在方案里写明"未认证部署仅允许 1 个 source / 天"的硬闸。

---

## 2.【P0·阻塞】手动触发的"幂等"语义错了：当天自动跑过 = 管理员再也触发不了

**① 哪部分**：§3「实现：用 `discoveryDedupKey(source, ymd(now))` — 若当天已有任务，enqueue 会因 UNIQUE 冲突返回已存在的任务（幂等）」。

**② 后果**：
- `src/server/modules/tasks/service.ts:204-208` 命中已有行时**直接返回原 taskId, created=false**，不重置状态、不改 `available_at`、不会重新排队。若该任务今天已经 `succeeded`/`failed`，管理员点"立即触发"得到的是一个 **202 + 一个几小时前就结束的 taskId**，前端（`src/components/admin-discovery-panel.tsx`）会显示"已排入"，实际什么都没跑。
- 这正是运维事故里最难查的一类：**按钮绿了、没有新日志、Grafana 上请求数没变**。
- 反过来说，现状 `manual:<requestKey>`（`route.ts:108-113`）的语义是"我要**现在**再跑一次"，是对的；方案把它改掉属于回退。

**③ 建议**：手动触发保留独立键 `manual:<source>:<requestKey|timestamp>`；如果业务要的是"防连点"，那应该是**限流**（同一管理员 N 秒内同 source 只排一次），而不是永久幂等——两者是不同的问题，请在方案里分开写。

---

## 3.【P0·阻塞】§4 照抄 `[30s,120s]` 是错的：对限流重试无意义，且会放大故障

**① 哪部分**：§4「沿用队列的 RETRY_BACKOFF_MS = [30s, 120s]、MAX_RECOVERABLE_ATTEMPTS = 3」。

**② 后果**：
- 30s/120s 的窗口远小于 GitHub 的**小时级配额**（`github-discovery.ts:77-80`），30 秒后重试必然还是 403 —— `discovery.ts:170-173` 自己的注释就写着"重试（30s/120s）改变不了配额，只会白烧三次尝试"，方案 §4 却把它当默认策略。
- 每一次重试还会**倍增上游请求**（每次 `getWithRetry` 内部有 2 次重试 + 400ms/800ms 退避，`github-discovery.ts:153-154, 217`），因此在被限流期间，队列的重试本身在**加深限流**。
- 另外 `service.ts:328-331` 的预算按**整条任务**累计 attempt 计，而 `recoverExpired`（`service.ts:402-476`）把租约到期也记成一次失败——一个跑到一半被 SIGKILL 的任务，重启后只剩 2 次机会，最坏 3 次后直接 `failed`。一天一次的任务，失败就是**整整 24 小时没有发现**。

**③ 建议**：
1. 失败分类：`provider_unavailable + wasRateLimited()` 不应走 `error`，应返回 `skipped` 并由**次日**的日任务接续（`discovery.ts:170-173` 已经这么做了，但 `discovery.ts:290-297` 的收录阶段仍会 throw，口径不一致——请统一）。
2. 方案需给出**退避上限**与"跨小时/跨天重试"的策略（例如 `available_at = 下一个整点 + 抖动`），而不是把 30s/120s 当唯一答案。
3. 明确"一天一次的任务失败 3 次 = 当天没有发现"是可接受还是需要告警——现在两者都没有。

---

## 4.【P1】"无新表/无迁移"≠"无变更"：去重键格式变更会与旧键并存、后台页与运维脚本同时失真

**① 哪部分**：§1「不新建表，直接在 background_tasks 上做」+ §2 的新键格式。

**② 后果**：
- `UNIQUE(task_type, deduplication_key)`（`migrations/0001_baseline.sql:369`，0007 重建后仍是 :47）只值域唯一，不约束格式。切换当天：旧的 `daily:2026-10-14` 仍 `succeeded`，新的 `discovery:github:2026-10-14` 是**另一个任务** → 同一轮会跑两次（并直接触发 §1 的配额问题）。
- `src/app/api/admin/discovery/route.ts:29-67` 的"最近几轮"读的是 `deduplication_key` 原样展示，运营会同时看到两种格式，"这一天到底跑了几轮"在一屏里无法回答。
- `scripts/discovery-drip.sh:28` 的每 40 分钟一轮（`deploy/dsh-review-discovery-drip.timer:9`）在方案落地后并未被提及**是否继续存在**；若继续存在，它与"每 source 每天一次"是两套并行的排程，运维无法判断哪个在生效。

**③ 建议**：方案必须有一节"切换与兼容"：① 是否保留 `daily:` 兼容期（旧键与新键映射）；② 后台页按"source / date / state"结构化展示，而不是展示原始 key；③ 明确 drip timer 的去留（它现在是**唯一**能让某天发现多跑几轮的手段），若要下线必须写清替代方案。

---

## 5.【P1】可观测性：新方案一个监控点都没有，且现有诊断脚本不看 discovery

**① 哪部分**：全文（§5「预期」只有三条定性描述）。

**② 后果**：
- 现在"任务失败"已经能落库（`last_error_code/last_error_summary`，`service.ts:325-342`），`scripts/diagnose.mjs:156-171` 会把 `failed/skipped` 与带错误码的任务列进 `recent_problems`——**但 `diagnose.mjs` 的退出码只看结构性故障（:15）、且 `.mjs` 里没有"某类任务连续 N 天没有成功"这类判断**；`GET /api/health` 也只暴露 `db/disk/worker 心跳`（`src/server/platform/health.ts:56-147`）。
- 结果是：**发现任务安静地一天天失败，没有任何一条告警**（卡片 §5 的"预期"因此无法验收）。
- 另外 §5 说"每 source 每天只跑一次"，但队列**不会自动清空**：一个失败的 `discovery:github:2026-10-14` 会永远躺在库里（当前全仓没有任何 `background_tasks` 清理/保留策略，我 grep 过 `DELETE FROM background`，0 命中），按 source 拆后行数会再乘 N。

**③ 建议**：方案补一节"可观测性与验收"：
1. 每轮写一条 `operation_records`（现有 `handlers.ts:318-351` 已做，但**任务失败时不会写**——失败路径没有审计），并把 `requests_used / rate_limited / truncated_reason` 结构化进 `progress`；
2. `scripts/diagnose.mjs` 加一个判据："`plugin_discovery` 最近 26 小时无 `succeeded` → `problems.push`，退出码 1"（直接挂到现有 `dsh-review-backup.timer` 同窗口即可，无需新组件）；
3. 明确保留期（例如 `succeeded` 的 discovery 任务保留 30 天），与 n54 的 retention 工作对齐。

---

## 6.【P1】部署与回滚：方案没写"怎么关掉"，而现有三套排程入口没有统一切换点

**① 哪部分**：全文，特别是 §3 新增一个 HTTP 入口。

**② 后果**：
- 现状的运维刹车只有两个环境变量：`DSH_REVIEW_CATALOG_OFFLINE=1`（`src/worker/scheduled.ts:45-53` → `discovery.ts:158-166`）和 `DSH_REVIEW_DISCOVERY_DAILY=0`（`scheduled.ts:49-51`）。**它们只作用于"排程"，不作用于手动入口**：`POST /api/admin/discovery`（`route.ts:86-131`）不看这两个变量，§3 若照抄同一条路，管理员仍能在"我们已经决定停掉发现"时排任务。
- 更危险的是 `scripts/discover-now.mjs:78-81`：它对 `--dry-run` 只看了 `args`，**不检查 `DSH_REVIEW_CATALOG_OFFLINE`**，且 `deploy/discovery-drip.sh:28` 每 40 分钟就通过它排一次任务 → 事故时"关掉自动发现"在运维手上**根本不完整**。
- 回滚：去重键格式改动**没有回滚路径**——回滚到旧版本后，旧的 `ensureDailyDiscoveryTask` 用 `daily:` 键继续排，新格式的历史任务留在库里，后台页混杂（见 §4）。方案需要写明"回滚时旧代码看到新键会不会重复跑"。

**③ 建议**：① 统一一个**总开关**（例如 `DSH_REVIEW_DISCOVERY=off`），在 `scheduled.ts`、`route.ts`、`scripts/discover-now.mjs` 三处**同一处判断**（抽成一个 `discoveryEnabled(env)`）；② 方案里写明"回滚 = 保留新键、旧代码跳过不认识的前缀"还是"清理新键行"，并给出 SQL。

---

## 7.【P2】容量与索引：多 source × 每天一行，长期会压到后台页的全表扫描

**① 哪部分**：§1「复用现有队列」+ §2 每 source 每天一个任务。

**② 后果**：
- `migrations/0001_baseline.sql:383-384` 只有 `idx_tasks_claimable(state, available_at, scheduling_group, id)` 与 `idx_tasks_lease`，**没有任何索引覆盖 `task_type`**。而热路径 `service.ts:205-208` 的 enqueue 去重查询是 `WHERE task_type = ? AND deduplication_key = ?`——由 `UNIQUE(task_type, deduplication_key)` 支撑，这条没问题；但后台页 `route.ts:29-37` 的 `WHERE task_type='plugin_discovery' ORDER BY created_at DESC LIMIT 10` **没有可用索引**，会全表扫 `background_tasks` 再排序。
- 现状一天 1 行，拆到 N 个 source 后每天 N 行；加上发现任务**只增不删**，一年后是 N×365 行——对 SQLite 不算大，但配上一个全表排序的后台页就很典型地"越用越慢"。

**③ 建议**：加 `CREATE INDEX idx_tasks_type_created ON background_tasks(task_type, created_at DESC)`（一条 `CREATE INDEX` 迁移即可，不需要重建表），并同时定一个保留期（见 §5-3）。

---

## 8.【P2】前提核实：方案引用的两处 API 形状在仓库里不存在

**① 哪部分**：§2 代码块里的 `ymd(now)` 与 `schedulingGroup` 缺失。

**② 后果**：
- `src/server/platform/time.ts` 只有 `nowMs / toIsoUtc / SECOND..DAY / seconds / notExpired`，**没有 `ymd`**。若实现者写成 `toISOString().slice(0,10)`，日界就是 **UTC**，与站点既有口径 `discoveryDailyKey`（`discovery.ts:121-124`，固定 `Asia/Shanghai`，测试 `tests/plugin-discovery.test.ts:585-589` 钉死）**差 8 小时**——北京 08:00 前后的调度会落到错误的"哪一天"。
- 方案代码块里的 `await tasks.enqueue({...})` **没有 `schedulingGroup` 与 `availableAt` 两个必填参数**，而 `service.ts:194-199` 对两者都有必填校验，空字符串/undefined 直接 `err.input` 抛错。照抄方案 = **排程每 60 秒抛一次异常**（`main.ts:178-188` 会 catch 并记 error 日志，但永远排不进任务）。
- 另外 §2 的示例把 `payload` 写成 `{ source, date }`，而 handler 读的是 `run_key / query / max_plugins…`（`src/worker/handlers.ts:288-315`）。`run_key` 缺失时会回退成 `discoveryDailyKey(now)`（handlers.ts:292）——**运行键与去重键从此不再一致**，审计（`operationKey: discover:<runKey>:…`，`discovery.ts:274`）会错位。项目历史上正是踩过 payload 键名漂移（`scheduled.ts:108-111` 的注释）。

**③ 建议**：① 明确 `ymd` 的实现口径（复用 `formatDate`，禁 `toISOString`），并补 UTC 16:30 / 15:59 边界单测；② 方案代码块补全 `schedulingGroup` 与 `availableAt`，或直接复用 `ensureDailyDiscoveryTask` 的入队代码而不是另写一份；③ payload 的键名与 handler 对齐，并沿用既有的防漂移测试（`tests/plugin-discovery.test.ts:655+`）。

---

## 9. 上线前必须补齐的验收清单（SRE 视角）

| # | 验收项 | 判据 |
|---|---|---|
| 1 | 配额不被打穿 | 未认证部署下，一天所有 source 合计 `requests_used` ≤ 58；有单测注入计数断言之 |
| 2 | 手动触发可用 | 当天已 `succeeded` 后，管理员触发必须得到一个**新** taskId 并真的执行 |
| 3 | 关得掉 | `DSH_REVIEW_DISCOVERY=off`（或既有两个变量）在**排程 / 手动 API / discover-now.mjs** 三处同时生效 |
| 4 | 失败可见 | `diagnose.mjs` 对"26 小时内无 discovery 成功"退出码 1，并能被现有 timer/监控采到 |
| 5 | 回滚可行 | 给出"回滚后旧 key 与新 key 并存"的处置 SQL 与演练记录（先 `scripts/backup.mjs` 留恢复点） |
| 6 | 时区一致 | 新 `ymd` 与 `discoveryDailyKey` 断言同口径（Asia/Shanghai） |

## 附：行号索引（本次引用）

- `atb/tasks/m10-idempotent-queue/environment/proposal.md:12-28, 30-38, 40-41, 43-46`
- `src/server/modules/tasks/service.ts:190-226, 328-341, 402-476`
- `src/server/modules/tasks/constants.ts:32-39, 59-64`
- `src/worker/main.ts:170-206`
- `src/worker/scheduled.ts:45-53, 70-129`
- `src/worker/handlers.ts:286-362`
- `src/server/modules/catalog/discovery.ts:37-81, 121-124, 163-196, 283-304`
- `src/server/adapters/catalog/github-discovery.ts:153-154, 178-220, 240-255, 303-305`
- `src/app/api/admin/discovery/route.ts:29-67, 86-131`
- `scripts/discover-now.mjs:78-97`、`scripts/diagnose.mjs:139-175`
- `deploy/discovery-drip.sh:1-29`、`deploy/dsh-review-discovery-drip.timer:1-13`
- `migrations/0001_baseline.sql:345-384`、`migrations/0007_task_type_plugin_discovery.sql:23-81`
- `tests/plugin-discovery.test.ts:585-589, 591-614, 635-648`
