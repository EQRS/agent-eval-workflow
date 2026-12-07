# SRE（运维）评审：n9-concurrency（收藏夹条目排序并发更新）

评审对象：`atb/tasks/n9-concurrency/environment/proposal.md`（34 行）
仓库：D:\natnat\lingshu\_work\dsh-plugin-reviews-new
实测环境：本仓库 `node_modules` 里的 better-sqlite3 + SQLite 3.53.4，双进程真实并发；所有数字均为实跑结果，探针脚本用完即删。

---

## 总评

**方案不能按现状实施。** 它是「把并发控制从数据库挪进应用进程」的典型反模式：CAS 乐观锁只保护了**单行**，但排序保护的是**多行相对关系**；而「重试」在没有上限、没有退避、没有事务、没有 409 映射的情况下，会把「前端并发」变成「服务端忙等 + 静默数据损坏」。这个站现在是单 web 进程 + SQLite 单写者模型（`docker/compose.yaml:44-76`、`src/server/platform/db.ts:1-11`），「WAL 下写锁天然串行」—— 方案却在应用层**自己造了一场并发风暴**。下面 7 条按严重度排列。

---

## P0-1 §3 的重试是无界忙等：单个请求就能把事件循环钉死，患者可远程触发

**① 哪部分**：§2 `while (true)` + §3「并发冲突时循环重试，直到成功」—— 没有次数上限、没有退避、没有`占用多少时间就放弃`的判断。

**② 后果**：
- 实跑：当 `UPDATE` 的 `changes` 恒为 0 时，`while(true)` 在 **1 秒内空转 15,189 次**（单核占满）。触发条件一点都不极端：`plugin_id` 传错、行已被取消收藏、`ctx.userId` 解析失败成 null、WHERE 条件里漏写一列 —— 任何一条都能让它永远不命中；
- better-sqlite3 是**同步**驱动，这段循环在 Node 事件循环里是**不可中断**的：`src/server/platform/db.ts:1-11` 的注释原话是「等待会阻塞所属线程，因此业务事务保持短小」。一个卡死的请求会让 web 进程**整个失去响应**（`server.mjs` 是单线程 http server，`server.mjs:50-85`）；
- 容器健康检查打的是 `/api/health`（`docker/web.Dockerfile:76-77`），事件循环被钉死 → 探针超时 `5s` → `3 次`后容器被判 unhealthy，nginx 等到 healthy 才放流量（`docker/compose.yaml:115-118`），于是 **502 面扩大成一整轮编排重启**；
- 上述任何一种触发都不需要并发：**一个恶意/误操作请求即可**，属于可远程触发的拒绝服务。

**③ 建议**：
- 把`while(true)`改成**有界重试**：最多 `3` 次、每次退避 `5ms/20ms/50ms`，超限直接抛 `err.conflict(...)`（`src/packages/common/errors.ts:87-88` 已有 `version_conflict`，映射 409）；
- **先判存在性**：本轮`SELECT` 返回 `undefined` 时立刻 `throw err.input/unavailable`，绝不能带着 `undefined` 继续算 `version`（实测 `row = undefined` 是静默的，一旦外面再包一层 `try/catch` 就会变成死循环）；
- 加一条硬约束：`duration_ms` 超阈值（现有 `DSH_REVIEW_SLOW_REQUEST_MS`，默认 1000ms，`server.mjs:31`）的请求必须能在日志里定位到 —— 具体做法见 P2-7。

---

## P0-2 「顺序不会错乱」不成立：CAS 保护的是行版本，排序保护的是行间关系

**① 哪部分**：§4 的预期第一条；对应实现只更新`position`，`plugin_favorites` 表上**没有 `UNIQUE(user_id, position)` 约束**。

**② 后果**：
- **实测**：两个进程各跑 300 轮 × 5 个插件（每轮把 5 行的 `position` 写成同一个值），结果 5 行**全部** `position = 299`，形成 1 组 5 行并列。CAS 一次都没报错、`changes` 每次都是 1 —— 数据已经坏了，而校验`version` 的做法**检测不到**；
- **默认值本身就会撞序**：两行 `position` 都是 `DEFAULT 0` 的情形比比皆是。实测：用户只给 a、c 设了 `0/2`，未参与拖拽的 b 仍是 `DEFAULT 0`，查询按 `position ASC` 排出来是 `a(0), b(0), c(2)` —— 两组并列；
- 现有读取路径是 `ORDER BY f.created_at DESC, f.plugin_id ASC`（`src/server/modules/interactions/index.ts:900`、`src/server/modules/interactions/index.ts:960`），`position` 一旦出现并列，`ORDER BY position` **没有唯一键兜底**，翻页会重漏 —— 本仓库对此有明确纪律：`src/server/modules/catalog/service.ts:790-791`「排序键必须唯一」；
- 迁移只加了列、**没有回填**：`migrations/0012_interactions.sql:32-37` 建表时没有 `position`，`migrations/0019_favorite_folders.sql:26-30` 加 `folder_id` 时也没有。方案 §1 的 `ADD COLUMN ... DEFAULT 0` 会让**存量收藏全部是 0**，上线瞬间所有用户的所有收藏夹都是并列状态。

**③ 建议**：
- 增加 `CREATE UNIQUE INDEX uq_plugin_favorites_position ON plugin_favorites(user_id, folder_id, position)`，让`撞序`在数据库层**直接失败**而不是静默通过；
- 写入用`**稀疏步长**`（`10, 20, 30...`）或`**显式两步走**`（先把要移动的行置为一个不可能冲突的临时值，再落到目标位置），在 `withTransaction` 内一次算好整段 `position`；
- 读取必须 `ORDER BY position ASC, plugin_id ASC`（唯一键兜底），并把现有 `created_at DESC` 的语义迁移写清楚；
- 迁移里**回填**：`UPDATE` 按 `folder_id, created_at DESC` 生成连续的 `position`，与 `DEFAULT 0` 的列变更放在同一个迁移里。

---

## P0-3 迁移是一次性、不可回滚的单向动作：建列 + 回填 + 唯一索引必须同一份迁移

**① 哪部分**：§1 两条 `ALTER TABLE` 作为独立迁移；没有回填、没有唯一索引、没有校验步骤。

**② 后果**：
- 执行器口径是「迁移是**向前、编号、事务内**；不写宽松路径」（`docs/HANDOFF.md:130`）。`src/server/platform/migrate.ts:64-128` 每个文件一个事务、失败即回滚该文件 —— 这意味着**回填和建列必须写在同一个文件里**，否则会出现「列已加、数据全是 0、服务已经上线」的中间态，而这个中间态是**不可回滚**的（SQLite 不能删列）；
- 如果后续再补一份「回填迁移」，上线顺序一旦错（先发代码后跑迁移），就会有一段时间**所有用户收藏夹顺序错乱**；
- `ADD COLUMN ... NOT NULL DEFAULT 0` 是 SQLite 的**短路径**（只改 schema，不重写表），这一点安全；但**加唯一索引**会全表重建索引 —— 若表很大（`plugin_favorites` 每条收藏一行，属用户增长线性），迁移事务会**持写锁**，期间 `migrate` 是独立容器、web/worker 都等它（`docker/compose.yaml:27-42`），停机窗口 = 该表规模 × 索引构建时间。

**③ 建议**：
- **一份迁移**做完三件事：建两列 → `UPDATE` 按 `folder_id + created_at DESC` 回填连续 `position` → 建 `(user_id, folder_id, position)` 唯一索引；
- 迁移里加最后一层断言：回填后 `SELECT COUNT(*) FROM (SELECT 1 FROM plugin_favorites GROUP BY user_id, folder_id, position HAVING COUNT(*)>1)` 必须为 0，否则 `RAISE(ABORT)`；
- 在发布文档里写明**停机/慢迁移预估**（按当前收藏总行数量级给数字），并把`备份在跑迁移前完成`写成前置条件（`deploy/dsh-review-backup.service:26` 已具备能力）。

---

## P1-4 重试逻辑把 SQLite 的`忙等`放大成风暴：单进程已经独占写锁

**① 哪部分**：§2/§3 的`读→改→重试`循环。

**② 后果**：
- 实测两个进程同时跑：各自 300 轮共 1503 次尝试，其中只有 **3 次** 撞到 CAS 冲突，**0 次** `SQLITE_BUSY` —— 说明 WAL + `busy_timeout=5000`（`src/server/platform/db.ts:52-56`）已经把写串行化得很好，**冲突率极低**；方案为此专门引入`无界重试`，是在解决一个几乎不存在的问题，却引入了 P0-1 的死循环；
- 真正的`冲突`来自前端`每次拖拽一个请求`（§背景）：同一用户连拖 10 下 = 10 个并发请求，每个都在写同一批行。把`并发`交给服务端重试，只是把`竞态`换成了`忙等 + 无意义写入`；
- 更糟的是方案示例**没有包事务**：读与写之间没有 `BEGIN IMMEDIATE`，多行更新之间也不原子，中途崩溃会留下`position` 的**半成品分布**（比`乱序`更难修）。

**③ 建议**：
- 写入统一走 `withTransaction`（`src/server/platform/tx.ts:37-52`），**整批`position` 在一个事务里一次性落定**，不要每行一个 CAS；
- 前端改成**合并/防抖**：拖拽结束发一条`整段顺序`请求（携带`上一版顺序的 version`），服务端`整批校验`后一次提交；冲突时返回 409，由前端**重新拉取并提示**，而不是让服务端空转；
- 若沿用 CAS，把`busy_timeout` 与重试次数一起写进方案：现网是 `5000ms`（`db.ts:56`），重试叠加后单请求最坏耗时会远超 nginx 的 `proxy_read_timeout 60s`（`docker/nginx/snippets/proxy-common.conf:41`）。

---

## P1-5 「用户感知不到冲突」意味着错误被吞：409 通道存在却没用

**① 哪部分**：§4 第三条预期「用户感知不到冲突」。

**② 后果**：
- 吞掉冲突的两种实现都坏：重试成功后**用户看到的是别人的顺序**（前端本地状态与服务端不一致，下次刷新跳变）；重试耗尽后如果没有明确错误码，就会落到 `internal`（`src/packages/common/errors.ts:97`）→ 500 + 一条 `unhandled_error` 日志（`src/server/platform/errors-http.ts:120-127`），把`并发冲突`误报成`服务器故障`；
- 本仓库**已经有** `version_conflict` 这个错误码，注释写明用途是「草稿 save_version、提交 state_version」`（src/packages/common/errors.ts:17-18`），排序冲突完全属于同一类；不用它等于另起一套隐式语义；
- 从运维看：没有 409 就没有`冲突率`指标。一旦上线用户反馈`顺序乱跳`，日志里只有`重试`成功，**无法复现、无法定量**。

**③ 建议**：
- 冲突**必须可见**：超限后 `throw err.conflict('收藏夹顺序已被其他操作修改，请重试。')` → 409，前端收到后重新拉取列表；
- 埋一个计数器（哪怕是 `log.info` 一条带上 `attempts`），让`冲突率/重试次数`可观测；
- 把 §4 的预期改写为可验收口径：「同一用户的排序请求串行化，冲突时返回 409 且前端重新拉取；P95 < 200ms；无 500」。

---

## P2-6 方案缺运维面：没有可观测性、没有回滚、没有单用户配额

**① 哪部分**：§1-§4 全是实现细节，`预期`里没有任何运维承诺。

**② 后果**：
- 现有慢请求观测只有一个阈值日志（`server.mjs:31`、`server.mjs:66-80` 的 `slow` 字段）；空转 15k 次/秒的循环**不会**触发 `slow`，因为请求根本没结束、没有 `finish` 事件 —— 也就是说这类故障在现有可观测体系里**完全隐形**；
- 排序请求本身是`无鉴权频控`的高频写：现有频控规则按业务动作计（`src/app/api/plugins/route.ts:67-73` 用 `enforceRateLimit`），方案没有给出对`排序接口`的配额，拖拽刷屏会直接打满写事务；
- 没有回滚预案：位置数据一旦错乱，只能手工 `UPDATE`；而迁移那次回填是唯一一次`干净的基线`，方案里应当显式保留`重建`能力。

**③ 建议**：
- 给排序接口加`单用户频控`（如 30 次/分钟），规则走 `RATE_LIMIT_RULES` 既有机制（`src/app/api/plugins/route.ts:72` 是现成写法）；
- 提供一个`重建`入口（管理脚本）：按 `created_at DESC` 重新生成`position`，用于事故后恢复 —— 这也是`迁移不可回滚`的唯一补偿手段；
- 明确`请求超时/中止`：客户端断开后服务端不应继续重试（`res.on('close')` 时中止循环），否则一次刷新会留下一个后台空转的循环。

---

## P2-7 与既有读路径/其他写路径的交互没有交代

**① 哪部分**：§1 只加列，没有说明既有代码如何继续工作。

**② 后果**：
- 现有读取`listFolderFavorites`（`src/server/modules/interactions/index.ts:892-910`）与`searchFavorites`（`:949-961`）都按 `created_at DESC` 排序，与新的`position` 口径**不一致**，需要一起改，否则`拖拽后的顺序`在列表页和收藏页表现不同；
- 现有写入路径`addFavorite`（`src/server/modules/interactions/index.ts:648-650` 的 INSERT）与批量移动（`:1114-1119`）都不会写`position`，新条目全部拿 `DEFAULT 0` → 立刻造成 P0-2 的并列；
- 批量移动`targetFolderId` 时若沿用旧`position`，会把目标收藏夹里已有的位置**整段覆盖**，同样无声。

**③ 建议**：
- 方案里列出**所有`plugin_favorites` 的写入口**（新增收藏、删除、批量移动、文件夹删除级联）并逐一说明`position` 的取值规则：新条目追加到`max(position)+步长`，移动时重新分配目标夹尾部；
- 读取路径**同一口径**：统一 `ORDER BY position ASC, plugin_id ASC`，并加回归测试钉住`拖拽后列表顺序与收藏页一致`。

---

## 附：实测数据一览（可直接作为验收基准）

| 实验 | 结果 |
|---|---|
| `changes` 恒为 0 时的 `while(true)` | 1 秒 **15,189** 次空转，单核占满 |
| 双进程 × 300 轮 × 5 行 CAS | 各 1503 次尝试、**3 次** CAS 冲突、**0 次** SQLITE_BUSY |
| 双进程把同一批行写成同一位置 | 5 行**全部** `position = 299`，1 组 5 行并列，无任何报错 |
| 两行 `DEFAULT 0`（未参与拖拽的行） | `a(0), b(0), c(2)` → 已并列 |
| 查 `undefined` 行再取 `.version` | 静默 `undefined`（外层 catch 后即成死循环） |

## 附：可直接复用的既有约定

| 方案薄弱点 | 现成参照 |
|---|---|
| 冲突错误码 | `src/packages/common/errors.ts:17-18`、:87-88（`err.conflict`） |
| 事务纪律 | `src/server/platform/tx.ts:37-52` |
| 同步驱动 / 短事务约束 | `src/server/platform/db.ts:1-11` |
| busy_timeout 现值 | `src/server/platform/db.ts:52-56` |
| 排序键必须唯一 | `src/server/modules/catalog/service.ts:790-791` |
| 迁移向前/事务内纪律 | `docs/HANDOFF.md:130`、`src/server/platform/migrate.ts:64-128` |
| 频控写法 | `src/app/api/plugins/route.ts:67-73` |
| 健康检查与依赖顺序 | `docker/web.Dockerfile:76-77`、`docker/compose.yaml:44-49` |