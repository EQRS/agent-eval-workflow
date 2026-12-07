# SRE（运维）评审：n57-transaction-wrapper（把事务封装成 async 函数）

评审对象：`atb/tasks/n57-transaction-wrapper/environment/proposal.md`（41 行）
仓库：D:\natnat\lingshu\_work\dsh-plugin-reviews-new
实测环境：本仓库 `node_modules` 里的 better-sqlite3（同步驱动）+ SQLite；下面每个故障都跑出来了，探针脚本用完即删。

---

## 总评

**方案不能按现状实施。** 它要做的事情，**在这个技术栈上物理上做不到**：better-sqlite3 是**同步驱动**，一个进程只有一条连接、`BEGIN` 是连接级的全局状态（`src/server/platform/db.ts:66-74` 的 `getDb()` 是进程级单例）。把事务体改成 `async`，等于在 `await` 处**把写锁让给别人**，而且是让给**同一个进程里的其他请求**。这不是可运维性问题，是「会静默丢数据」的问题。下面 6 条按严重度排列。

---

## P0-1 await 期间写事务会漏给其他请求，且提交/回滚归属错乱

**① 哪部分**：§1 的

```ts
await fn(tx); db.exec("COMMIT");
```

**② 后果**：
- `BEGIN ... await ... COMMIT` 期间，事件循环是**空闲**的：任何在同一 `getDb()` 连接上执行的语句都会**落进这个还没结束的事务里**；
- 实测：请求 A 开启事务、插入 `A1`、await 5ms；期间请求 B 在同一连接插入 `B1`；A 继续插入 `A2` 并 COMMIT，最终表内顺序为 `["A1", "B1", "A2"]` —— **B1 被 A 的事务吞进去了**；
- 更狠的是反向：若 A 在 `await` 之后的代码抛错，A 执行 `ROLLBACK`，**B 已经返回给用户「保存成功」的那条写入会被一起回滚**，而 B 毫不知情 —— 这是**无声的数据丢失**，且无法从日志里看出归属；
- 该进程只有一条连接（`db.ts:66-74`），所以这不是理论上的窗口，而是**每个 await 都发生**。better-sqlite3 官方明确不支持把事务跨 await（其 `db.transaction()` 要求回调同步）；现有实现正是靠同步性成立的（`src/server/platform/tx.ts:37-52` 的注释「传入的回调**必须是同步函数**」）。

**③ 建议**：
- **保持同步事务**。`withTransaction` 的签名不要动；「更直观」的诉求用封装解决而不是用 async —— 例如提供 `tx.run(sql, params)` / `tx.mustExist(...)` 这类同步小助手；
- 若确实需要 `await`（比如等 GitHub 探针），按现有纪律**在事务外做完**再进事务：`src/server/platform/tx.ts:1-9` 第 3 条「外部拉取、Markdown 解析、图片处理、文件复制一律在事务之外完成」，`src/server/platform/db.ts:4-10` 也是同一口径；
- 若一定要在事务里做异步，就必须**换驱动/换架构**（每个事务独占连接 + 队列），那是另一个量级的工程，不能顺手改。

---

## P0-2 嵌套调用直接抛错，而现有代码里嵌套是常态

**① 哪部分**：§1 用 `db.exec("BEGIN")` 裸开事务；§2「把所有 withTransaction 调用点改成 await 风格」。

**② 后果**：
- 现有 `withTransaction` 调用点共 **161 处**（`src/server/modules/**`、`src/server/workflows/**`、`src/app/api/**`），且存在**跨模块嵌套**（workflow 开事务后调 module 的写方法、module 内部又开一次）。better-sqlite3 的 `db.transaction()` 支持**嵌套（savepoint 语义）**，所以现在能跑；
- 手写 `BEGIN` 不支持嵌套：实测内核直接报 `cannot start a transaction within a transaction`。一旦按 §2 逐个替换、只要漏掉一个外层，**线上就是 500**；
- 更隐蔽的一点：即使内层不报错，嵌套时内层的 `COMMIT` 会**提前提交外层**，外层后续失败也回滚不了 —— 原子性在架构上被打破。

**③ 建议**：
- 保留 `db.transaction()`（savepoint 嵌套）+ `makeTx()` 的 `finished` 保护（`src/server/platform/tx.ts:21-35`）；手写 BEGIN/COMMIT 只会把这两样能力都丢掉；
- 若必须换写法，至少实现 `SAVEPOINT sp_n / RELEASE / ROLLBACK TO` 并带深度计数，同时补测试「嵌套事务内层失败不影响外层已写数据」。


## P1-3 「支持异步操作」是伪需求，而且会引入长事务

**① 哪部分**：§「预期」的「支持异步操作」。

**② 后果**：
- 一旦允许 `await`，最容易写出的就是**在事务里等网络**（GitHub 探针、Markdown 渲染、媒体处理）。现有代码刻意把这些都放在事务外（`src/server/workflows/publish-review.ts`、`src/server/modules/catalog/service.ts:76` 的注释「探针在事务外调用（better-sqlite3 是同步驱动，事务内出网会长时间持锁）」）；
- 长事务在 SQLite 上是**全局写锁**：web 与 worker 是两个进程（`docker/compose.yaml:44-76` 与 `:78-108`），worker 的发布任务持锁时，web 的所有写入都只能排队等 `busy_timeout`（5000ms，`src/server/platform/db.ts:56`），超时后 `SQLITE_BUSY` 冒到接口层就是 500；
- 现在的写事务实测很短：200 个事务 × 50 行在 `synchronous = FULL` 下 **165ms**（约 0.8ms/事务）。把 await 放进去，事务时长就从「亚毫秒」变成「网络 RTT」。

**③ 建议**：
- 在代码库里把「事务内禁止 await」做成**可执行约束**（lint 规则或 `withTransaction` 里检测 `fn.constructor.name === 'AsyncFunction'` 直接抛错），比文档约定有效；
- 需要跨网络的多步流程，用**状态机 + 短事务**（先落 `processing` 状态，出网，再用第二个短事务落结果），`src/server/modules/tasks/` 已经是这个模式。

---

## P1-4 没有超时/兜底：卡住的事务会一直占着写锁，直到进程被杀

**① 哪部分**：§1 的 `try/catch` 只处理**抛错**，不处理**永不到达**。

**② 后果**：
- `await fn(tx)` 若等的是没有超时的 Promise（fetch 未设 `AbortSignal`、或某个 `await` 链里忘了 resolve），事务永远不结束 → **写锁永久被占**；
- 之后所有写请求在 `busy_timeout = 5000`（`db.ts:56`）后失败，健康检查 `/api/health` 虽然只读库（`src/app/api/health/route.ts:35-39`），但**页面与接口整体 500**；
- 现有编排对 web 只有 `HEALTHCHECK`（`docker/web.Dockerfile:76-77`，`interval 30s / retries 3`），也就是最多 **90 秒**才判定 unhealthy 并重启 —— 期间是完整不可用窗口，且重启时未提交的事务要靠 WAL 回滚恢复；
- 这类故障在监控上通常表现为「延迟骤增 + 大量 500」，很难一眼看出是「某个事务卡住了」。

**③ 建议**：
- 事务体**保持同步**（回到 P0-1），卡死问题从根上消失；
- 若坚持 async，必须加 `Promise.race` 超时（如 2s）+ 超时后 `ROLLBACK`，并在 `log.error` 里带上 `request_id` 与耗时；
- 给 `SQLITE_BUSY` 加指标（当前全仓只有 `busy_timeout` 设置，`src/server/platform/db.ts:56`，**没有任何地方统计或告警 BUSY**）。

---

## P2-5 「把所有调用点改成 await」是 161 处的高风险机械替换，没有分批与回退

**① 哪部分**：§2「把所有 withTransaction 调用点改成 await 风格」。

**② 后果**：
- 161 个调用点分布在 20+ 模块与 API 路由里（含 `src/app/api/forum/attachments/route.ts:48` 这类路由层调用），一次性替换会同时改变**事务边界、错误传播、返回值形态**；
- 其中不少调用点位于**已有同步逻辑深处**（如 `catalog/service.ts:424` 的 `return withTransaction((tx) => {...})` 直接作为返回值），改成 `await` 会强迫整条调用链变 async，牵动接口层与测试；
- 没有灰度手段：数据库事务是**不可部分回退**的，出问题只能回滚整个发版。

**③ 建议**：
- 不做全量替换。如果只是「想要更直观」，就地给 `Tx` 加同步助手方法（`tx.get/tx.all/tx.run`），调用点零改动；
- 若确实要重构，按模块灰度（一次一个 `modules/*`），每次跑全量测试 + 在 SQLite 上做一次 `foreign_key_check`（`src/server/platform/migrate.ts:125` 已有现成做法）。

---

## P2-6 失败可见性：ROLLBACK 自身失败会掩盖原始错误

**① 哪部分**：§1 的 `catch (e) { db.exec("ROLLBACK"); throw e; }`。

**② 后果**：
- 若事务已被意外提交/中断，`ROLLBACK` 会抛 `cannot rollback - no transaction is active`（实测），这个新错误会**替换掉原始的业务错误**，用户看到的是莫名其妙的内核错误，而真正原因进了 `unhandled_error` 日志后就再也对不上；
- 现有实现用 `try/finally + markFinished()` 收尾（`src/server/platform/tx.ts:43-50`），并让已结束的上下文再次使用时报「事务已结束」（`:24-27`）—— 这类「事务外继续用 tx」的 bug 在现有设计里是**立刻失败**，方案里没有对应保护。

**③ 建议**：
- 若保留手写事务，`ROLLBACK` 必须包在自己的 try/catch 里并**只记日志**，绝不覆盖原始异常；
- 保留 `Tx.finished` 守卫，防止回调结束后仍持有 tx 继续写。

---

## 附：实测数据一览

| 实验 | 结果 |
|---|---|
| await 期间他请求写入 | 表内顺序 `["A1", "B1", "A2"]` —— B1 落入 A 的事务 |
| 嵌套事务 | `cannot start a transaction within a transaction` |
| 已提交后再 ROLLBACK | `cannot rollback - no transaction is active` |
| 现有同步事务吞吐（200 事务 × 50 行，synchronous=FULL） | 165ms（≈0.8ms/事务） |

## 附：可直接复用的既有约束

| 方案薄弱点 | 现成参照 |
|---|---|
| 同步事务 + 嵌套(savepoint) | `src/server/platform/tx.ts:37-52` |
| 事务结束守卫 | `src/server/platform/tx.ts:21-35` |
| 「异步副作用放事务外」纪律 | `src/server/platform/tx.ts:1-9`、`src/server/platform/db.ts:4-10` |
| 出网在事务外的既有写法 | `src/server/modules/catalog/service.ts:76` |
| 长流程用状态机+短事务 | `src/server/modules/tasks/`、`src/server/workflows/` |
| busy_timeout 现值 | `src/server/platform/db.ts:56` |
| 健康检查与编排重启窗口 | `docker/web.Dockerfile:76-77`、`docker/compose.yaml:115-118` |