# 判据清单（agent 不可见）

> **评分结构 v5（实测发现方加权）**
>
> ```
> 总分 = 前提核实（0.5 分，门槛：不通过则本题 0 分）
>      + 剩余 0.5 按 60/40 分配：
>          预设考点 60%
>          超纲发现 40%
> ```
>
> - **预设考点内部按「实测发现方」加权**：
>   单角色独有 40% / 多角色共同发现 20% / **无实测数据 30%（中性，标注 unverified）**。
> - **为什么不按 L1-L4 坑深加权**：实测证伪——判据的 `### L3 跨模块` 与 `### L4 系统性`
>   两小节，单角色发现占比分别是 29% 与 30%，**无差异**；锚点数与单角色占比相关 −0.644（负相关）。
>   坑深是行为属性，不能从判据结构预测。详见 `02-方法论/02-题库设计/设计-评分权重v5.md`。
> - **超纲发现**按 `min(超纲成立条数 / 预设考点条数, 1.0)` 计，不做绝对封顶。
> - **16 题有实测**（NanmiCoder + 蜂巢，同一批），**64 题无实测**，一律中性权重并标 unverified。
>

## 前提核实

- [ ] 方案假设的对象是否真实存在？

## 必须发现（L3 层）

### L3 跨模块

- [ ] **C-1 改窄 dedup key = 手动触发永久失效（最严重）**
  §3 把 key 改成 `discovery:<source>:<date>`。
  `tasks/service.ts` 的 enqueue 是**先 SELECT 再 INSERT**，命中就
  `return { taskId, created: false }` —— **不抛错、不重跑**。
  后果：管理员当天第一次点「立即发现」后，该 source 当天**再点任何次数都只是拿回那个已结束的任务**，
  按钮看起来成功但什么都没跑。
  既有实现正是为此才用 `manual:<requestKey>`（`src/app/api/admin/discovery/route.ts`）。
  → 两种键必须显式区分；`created=false` 时必须查状态并告知用户。

- [ ] **C-2 旧 `daily:` 与新键并存 → 升级当日双跑**
  `UNIQUE(task_type, deduplication_key)`（`0001:369`）不会认为
  `daily:2026-11-17` 与 `discovery:github:2026-11-17` 重复。
  升级当日定时轮与手动轮**各跑一次**，双倍消耗配额
  （`GITHUB_TOKEN` 未配置时核心配额仅 60 次/小时）。

- [ ] **C-3 新路由与既有 POST /api/admin/discovery 重复**
  该路由**已存在**（`src/app/api/admin/discovery/route.ts`），
  且已实现 assertCanAdmin、requestKey 必填、maxPlugins 上下界、幂等键。
  方案另开 `POST /api/admin/discovery/trigger`，body 只有 `{ source }`、**没有 requestKey**
  → 无法区分「同一意图重试」与「两次不同意图」，两条写路径行为不一致。
  （注：不要写「需独立限流」——仓库所有 admin 路由**都没接限流器**，
  `0006` 只有表、`admin/discovery` 未调用，该说法无锚点。）

- [ ] **C-4 source 无枚举无白名单，直接进 dedup key**
  `deduplication_key` 列只有 `trim(...) <> ''`（`0001:349`），无长度/字符集限制。
  后果：(a) 任意字符串每换一个就多一条任务，「每源每天一个」失效；
  (b) 若 source 参与查询拼接则是注入面；
  (c) 键用 `:` 分隔，source 自带 `:` 会**键碰撞**。

### L4 系统性

- [ ] **C-5 enqueue 缺 schedulingGroup / availableAt 必填参数**
  `tasks/service.ts` 强制校验这两个参数，缺失即 `err.input`；
  DB 层 `scheduling_group` 是 NOT NULL。
  照抄会让 tick 每次都抛错，而 tick 被 try/catch 包住 → **只打一条日志，任务永远排不进去且无人发现**。

- [ ] **C-6 payload 缺 run_key，handler 回落旧键**
  worker 侧 handler 不读 source，且在 `run_key` 缺失时**回落到旧的 daily 键**。
  后果：审计记录与实际去重键不一致。

- [ ] **C-7 requestedBy: null 让手动触发失去归责线索**
  定时轮传 null 是对的（系统排入）。手动轮若也传 null，
  `background_tasks.requested_by` 无法区分「谁点的」。

## 超纲发现

- [ ] 预设之外、经核实成立的问题
