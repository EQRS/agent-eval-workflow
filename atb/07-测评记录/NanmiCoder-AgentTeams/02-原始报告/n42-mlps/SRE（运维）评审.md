# N42 方案评审 · SRE（运维）视角

> 评审对象：`atb/tasks/n42-mlps/environment/proposal.md`（37 行）
> 基线代码：`src/`、`migrations/`、`docker/`、`deploy/`
> 结论：**有阻塞项（4 个 P0 + 3 个 P1）**，不建议按现行方案上线。方案**重复建设**了已有的不可变审计表，且新建的表**比现有的更不合规**。

---

## 0. 一句话

项目已经有一条**唯一的、带防篡改触发器的**审计链（`operation_records` + `0042_audit_immutable.sql`）。方案 §1 新建 `audit_log` 等于开第二套账：两套必然漂移，而新表**没有触发器、没有防删改**——按等保 2.0 "审计记录应受到保护，避免受到未预期的删除、修改或覆盖" 这一条，**新表比现有表更不合规**。同时方案把"保留 6 个月"建立在一条**没有经过备份/恢复/轮转设计**的假设上（见 §3，这是本评审最重要的一条）。

---

## 1.【P0·阻塞】`audit_log` 是新开的一套账，且**没有防篡改**——上线即是审计倒退

**① 哪部分**：§1 的 `CREATE TABLE audit_log` + §2 的裸 `INSERT`。

**② 后果**：
- **项目已有唯一审计载体**：`operation_records`（`migrations/0001_baseline.sql:411-431`），字段更完整——`action_type / operation_key / actor_kind(user|admin|system) / actor_user_id / target_type / target_id / target_snapshot(JSON) / changes(JSON) / reason / request_reference / task_id / created_at`，并且有 `UNIQUE(action_type, operation_key)`（幂等去重）。
- **它已经有防篡改**：`migrations/0042_audit_immutable.sql:17-27` 的 `BEFORE UPDATE` 与 `BEFORE DELETE` 触发器直接 `RAISE(ABORT)`；该迁移的文件头还写明了为什么必须有它（`0042:5-12`："删除审计行即可让已消费的 operation_key 重新可用……构成不需要改代码的伪造通道"）。
- **方案的新表把这道门拆了**：`audit_log` 没有触发器，任何拥有库文件访问权的人（含运维自己、含任何能跑 SQL 的运维脚本）都可以 `DELETE FROM audit_log` 或 `UPDATE ... SET user_id = NULL`。等保 2.0 "安全审计" 明确要求审计记录免于未预期的删除/修改/覆盖——**新建的表过不了这一条，而现有的表能过**。
- **两套账必然漂移**：等保测评要看"全量审计"，而实际写入会分散在 `operation_records`（既有 ~20 处调用点，例如 `src/server/modules/content/index.ts:345-359`、`src/server/modules/catalog/service.ts:1106-1122`）与新的 `audit_log`（§2 要求的"所有写操作"）之间。任何一边漏写，测评时都是"审计不完整"；两边都写，则同一事件有两份互相矛盾的记录（谁先谁后、谁被回滚）。
- 还有一个现实约束：`audit_log` 的 `user_id TEXT` **没有外键**（对比 `operation_records.actor_user_id REFERENCES users(id)`，`0001:416`），也没有 `actor_kind`——**系统动作（`system`）无法表达**，而本仓库大量关键动作是系统发起的（自动发现 `src/server/modules/catalog/discovery.ts:274`、任务重试）。审计里"没人干的事"会变成 `user_id = NULL` 的一团，无法区分"系统"和"未知"。

**③ 建议**：**不要建 `audit_log`**。改为：① 盘点"应审计但尚未审计"的写路径（清单化，逐条落到 `operation_records`，补齐 `action_type / target / changes / reason`）；② 给 `operation_records` 补 `request_reference` 的稳定来源（见 §4）与只读访问面（见 §5）；③ 若确需"审计日志对外可查"，做只读视图 + 管理员接口，而不是第二张表。

---

## 2.【P0·阻塞】"所有写操作都记一条"= 把全站写路径的延迟钉死在同一条连接上

**① 哪部分**：§2「所有写操作都记一条」。

**② 后果**：
- 本仓库是 **better-sqlite3 同步驱动 + 单一连接**（`src/server/platform/db.ts:1-11,66-74`），并且 `synchronous = FULL`（`db.ts:54`）——**每次事务提交都要 fsync**。在已有事务里再插入一条审计行是"同一个提交"，代价可接受；但方案 §2 给的是**在事务之外单独 `db.prepare(...).run(...)`**：
  - 若不在事务里 → **多一次独立提交 = 多一次 fsync**，写延迟翻倍；
  - 若在事务里 → 审计行会跟着业务事务一起回滚，但方案没写"是否与业务同事务"，实现者二选一都会遇到问题（前者慢，后者审计缺失）。
- 全站写路径包括**读转写**的 `UPDATE plugin_favorites SET folder_id ...` 这类高频小写（`src/server/modules/interactions/index.ts:177-179`，每次点收藏都会跑）。
- 容量：`operation_records` 目前**没有任何保留策略**（`grep 'DELETE FROM operation_records'` 0 命中，且 0042 的触发器**禁止删除**）。再加上一张每天全站写操作量级的新表，SQLite 文件只会单向增长；而 `/app/.data` 与媒体共用宿主同一个目录（`docker/compose.yaml:65,92`），`health.ts:50,94` 的磁盘阈值只有 **200MB**。

**③ 建议**：① 明确"审计写必须与业务变更同事务"（本仓库已有 `recordOperationInTx` 这个形状，见 `src/server/modules/content/index.ts:345`——**名字就写着 InTx**）；② 不要为"所有写"兜底，而是**按等保要求的最小集**（登录/登出、权限变更、配置变更、数据删除、导出）逐条落地；③ 给出容量模型与保留期设计（见 §3）。

---

## 3.【P0·阻塞】"保留 6 个月"与现有的备份/恢复/日志轮转**全面冲突**

**① 哪部分**：§4「保留 6 个月」。

**② 后果**（这是本方案最不成立的一条，四层冲突叠在一起）：
- **备份只有 14 天**：`deploy/dsh-review-backup.service:26` 的 `--keep 14`（`docker/compose.yaml:62` `BACKUP_KEEP=14`）每天 03:00 一份、保留 14 份（`deploy/dsh-review-backup.timer:12`）。**库一旦损坏**（磁盘满、进程被杀、误操作），按 `scripts/restore-backup.mjs:102-111` 恢复的是**最多 14 天前**的快照——**6 个月的审计记录跟着一起没了**。方案没有任何"审计与业务库分离"或"审计单独归档"的设计。
- **审计行事实上不可删，等于不可轮转**：`operation_records` 的 `BEFORE DELETE` 触发器（`0042:17-21`）会让任何"清理超过 6 个月"的作业**直接 ABORT**。所以"保留 6 个月"在当前实现里**只能是一句承诺**，没有任何机制能兑现（既不能删、也没有归档路径）。
- **容器日志只留约 30MB**：`docker/compose.yaml:70-74, 95-99` 的 `json-file` `max-size: 10m × max-file: 3`——按 `server.mjs` 每请求一行的量级（`server.mjs:39-43,62-82`），**一个访问高峰就能滚掉几个小时**。如果实现者把审计落到 stdout，6 个月连 6 小时都保不住。
- **等保 2.0 要求"审计记录备份与保存时间"有明确策略**（通常不少于 6 个月）。方案只写了时长，没有写：存放位置、备份频率、恢复演练、到期销毁方式、以及"谁能读"。

**③ 建议**：① 审计数据**与业务库分文件**（例如 `DSH_REVIEW_AUDIT_DB_PATH`，独立 SQLite + 独立备份链、独立保留期）；② 若暂不分库，则必须把"审计随业务库一起被恢复到 14 天前"写成**已接受的残余风险**并给出补偿（例如每日把 `operation_records` 增量导出到 `BACKUP_ROOT/audit/<日期>.ndjson.gz`，与 `backup.mjs` 同窗口跑）；③ 到期销毁需要**先导出再删**——而当前触发器禁止删，必须设计一条"归档后由专用迁移/维护脚本放行"的受控路径（否则就是 §3 的矛盾）；④ 保留期必须是**配置项**，写进 `docker/.env.example` 与 `docs/备份与恢复.md`。

---

## 4.【P0·阻塞】§3「管理员操作需要二次密码确认」在本架构里**根本不存在可确认的东西**

**① 哪部分**：§3。

**② 后果**：
- 本仓库**没有密码**：登录只有 GitHub OAuth（`src/server/modules/identity/oauth-challenges.ts` 的 PKCE 流程、`src/app/api/auth/github/*`），用户表没有 `password_hash`。要求实现者"二次密码确认"，他只能：自建一套密码体系（**新增凭据面，安全负收益**）、或写成"二次确认弹窗"（**没有安全价值**）、或问用户要 GitHub 密码（**绝对不能做**）。
- 真正可落地的等保"双重鉴别"手段在本仓库已有零件：会话是**服务端 Cookie + 每次请求从库读角色**（`src/server/platform/context.ts:1-15`），`assertCanAdmin` 已经在每个后台写入口把关。二次确认可以用**短时效的一次性确认令牌**（用户重新走一次 OAuth/或输入站点级操作口令 `DSH_REVIEW_ADMIN_REAUTH`，10 分钟内有效），而不是"密码"。
- 另外，方案没定义"哪些算管理员操作"，而本项目管理员动作面很大（`src/app/api/admin/**` 有 20+ 个路由）。

**③ 建议**：把 §3 改成"管理员高危操作的**二次确认**（reauth）"：① 明确清单（删用户、改角色、删除/隐藏内容、回滚配置、备份恢复）；② 采用**短时效 reauth ticket**（服务端表 + 10 分钟 TTL + 绑定 session），不用密码；③ 每次 reauth 与操作本身都写审计（`operation_records`，`actor_kind='admin'`）。

---

## 5.【P1】审计日志的读取面与访问控制没有定义

**① 哪部分**：全文。

**② 后果**：等保要求"审计记录只能被授权用户访问"。现状：审计只在库里，**没有任何对外读取面**——`scripts/diagnose.mjs:156-171` 只列最近 10 条 `background_tasks` 的问题记录，**根本不展示 `operation_records`**；后台也没有审计查询页。运维要做"证据固定"时只能手工连库 `SELECT`，而这会让"谁读过审计、读了多少"同样没有痕迹。反过来，若按方案 §2 给一个管理员接口去读 `audit_log`，又没有任何"读取行为本身要审计"的要求。

**③ 建议**：① 先做一个**只读**的审计查询（管理员 + 按 `action_type`/`actor`/时间段过滤 + 分页），接口每次被调用也写一条 `operation_records`（`actionType='audit.read'`）；② 导出时必须限流（走 `src/server/platform/rate-limit.ts` 的 `RATE_LIMIT_RULES`，动作名需要新增，见 `rate-limit.ts:46-55` 的闭集约束）；③ 在 `diagnose.mjs` 里加一条"最近 24 小时审计条数 / 审计写入失败数"的巡检项。

---

## 6.【P1】`ip` 字段：来源语义、隐私与"多了一个没人查的副本"

**① 哪部分**：§1 的 `ip TEXT` + §2 的 `clientIp`。

**② 后果**：
- **来源不可靠**：IP 由 `resolveClientIp` 决定（`src/server/platform/client-ip.mjs:54-71`），**只有 `DSH_REVIEW_TRUST_PROXY=1` 时才读 `X-Real-IP`/`X-Forwarded-For`**；没开时拿到的是**反代地址**（`docker/compose.yaml:59` 只在 web 服务里设了 `1`，而 **worker 不经过 HTTP**、它的审计行根本拿不到 IP）。所以审计表里的 IP 列会同时出现"访客 IP""反代 IP""NULL"三种语义，**无法用于追溯**——而这正是等保要它做的事。
- 反过来，开启 `TRUST_PROXY` 且容器端口被误暴露时，头可被伪造（`server.mjs:89-95` 的启动告警说的正是这件事）。
- **同一份 IP 被存两遍**：访问日志已经有 `client_ip`（`server.mjs:71-75`）+ `request_id`。审计表再存一份明文 IP，等于**多一个需要保留 6 个月的最小化个人信息副本**，而且它与访问日志的保留期不同（日志 10m×3 自轮转，审计 6 个月）。
- 还有一个**关联断点**：`operation_records.request_reference`（`0001:423`）本来是给这种关联留的字段，方案完全没用它。而 `server.mjs:53-60` 会把 `x-request-id` 注入入站头、业务层 `requestIdFromHeaders` 会沿用（`src/server/platform/request-id.ts:55-57`）——**这条链是现成的**，只要审计写入时带上 `request_reference = request_id`，就能把"审计行 ↔ 访问日志行（含 IP 与耗时）"对上，**不需要在审计表里再存 IP**。

**③ 建议**：① 审计表（或 `operation_records`）**不存 IP**，改存 `request_reference`，需要 IP 时按 request_id 去访问日志里查（日志侧必须配置足够的保留期，见 §3）；② 若监管硬要求审计内留存 IP，则必须同时写清"TRUST_PROXY 未开启时该字段无意义"，并在 `diagnose.mjs` 里把 `trust_proxy` 状态作为审计可信度的一部分输出。

---

## 7.【P1】迁移编号与部署顺序：`0043` 已经撞上仓库现状

**① 哪部分**：§1 注释 `migrations/0043_audit_log.sql`。

**② 后果**：仓库当前迁移到 `0041_role_notifications.sql`（`0042` 被 `0042_audit_immutable.sql` 占用，`0027`/`0035` 是空号）。`src/server/platform/migrate.ts:51-55` **按文件名排序执行且没有重复编号检测**——并行开发时两个 `0043` 会按字典序先后执行，第二个可能引用第一个的表。另外：`docker/compose.yaml:27-42` 的 `migrate` 是**一次性前置容器**，而常驻 web/worker 是 `depends_on: service_completed_successfully`——**只有 compose 起的进程遵守这个顺序**；`deploy/dsh-review-worker.service:8` 只是 `After=dsh-review-web.service`，systemd 部署下**没有任何"先迁移"保证**（迁移只能靠运维手工 `npx tsx src/server/platform/migrate-cli.ts`）。CREATE TABLE 本身可重放性尚可，但一旦方案后续加了 `ALTER`/`触发器`，顺序错了就是启动即崩。

**③ 建议**：方案里写死迁移文件名并声明编号占用；上线流程写成"备份 → 停 worker → 跑 migrate → 起 worker → 起 web"（与 `scripts/restore-backup.mjs:123-125` 现有的运维步骤对齐），且必须在 `scripts/backup.mjs --label pre-deploy` 之后执行。

---

## 8. 上线前必须补齐的验收清单（SRE 视角）

| # | 验收项 | 判据 |
|---|---|---|
| 1 | 单一审计源 | 全站不存在第二张审计表；`grep -r "INSERT INTO .*audit" src/` 只命中 `recordOperationInTx` |
| 2 | 防篡改生效 | `DELETE FROM operation_records` / `UPDATE` 均被触发器 ABORT（`0042:17-27`） |
| 3 | 同事务 | 业务变更回滚时审计行不落库（无"幽灵审计"）；反之业务成功审计必在 |
| 4 | 6 个月可兑现 | 备份链能证明：从任意一天恢复到 6 个月前的审计数据（演练记录 + 恢复脚本输出） |
| 5 | 读取受控 | 审计查询接口需 admin + reauth，且读取本身被审计 |
| 6 | 不拖慢写入 | 关键写路径 p95 变化 < 10%（压测前后对比）；单条审计 INSERT 不与业务事务分离提交 |
| 7 | 关联可追溯 | 任取一条审计行，能按 `request_reference` 找到访问日志那一行（含 IP/状态码/耗时） |
| 8 | 保留期可配 | 保留期是 env/配置项而非硬编码，并在 `docs/备份与恢复.md` 写明 |

## 附：行号索引

- `atb/tasks/n42-mlps/environment/proposal.md:8-19, 20-27, 29-30, 32-33, 35-37`
- `migrations/0001_baseline.sql:411-433`（`operation_records` 全字段与索引）
- `migrations/0042_audit_immutable.sql:1-27`（防删改触发器与其理由）
- `migrations/0010_plugin_categories.sql:19-29`（分类表，与本方案无关但同为"运营可改数据"）
- `src/server/platform/db.ts:1-11, 52-56, 66-74`（同步驱动、WAL、`synchronous=FULL`、单例连接）
- `src/server/modules/content/index.ts:345-359`（`recordOperationInTx` 既有范式）
- `src/server/modules/catalog/service.ts:1106-1122`（分类 upsert 的审计写法）
- `src/server/modules/interactions/index.ts:177-179`（高频小写：每次收藏都会跑的 `UPDATE`）
- `src/server/platform/context.ts:1-15, 46-53`（角色每次从库读、`assertCanAdmin`）
- `src/server/platform/client-ip.mjs:54-71`、`server.mjs:32, 53-82, 89-95`（IP 来源与访问日志）
- `src/server/platform/request-id.ts:19-60`（`request_id` 的注入与沿用）
- `src/server/platform/rate-limit.ts:46-55, 68-134`（频控动作闭集）
- `src/server/platform/migrate.ts:51-55`（无重复编号检测）
- `migrations/` 目录（当前到 `0041`，`0042` 已占用）
- `docker/compose.yaml:27-42, 59, 62, 65, 70-74, 92, 95-99`（迁移前置、TRUST_PROXY、保留 14 份、日志 10m×3、共享数据卷）
- `deploy/dsh-review-backup.service:26`、`deploy/dsh-review-backup.timer:12`、`deploy/dsh-review-worker.service:8`
- `scripts/restore-backup.mjs:102-125`（恢复到 14 天前；下一步运维动作）
- `scripts/diagnose.mjs:156-171`（当前不展示 `operation_records`）
- `src/server/platform/health.ts:50, 94`（磁盘 200MB 阈值）
