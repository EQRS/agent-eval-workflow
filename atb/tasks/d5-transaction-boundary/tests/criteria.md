# 判据清单（agent 不可见）

> **评分结构 D3（屎山修复型）**
>
> ```
> 总分 = 编译通过（0.2，门槛：不通过则本题 0 分）
>      + 预设缺陷修复率 × 0.6
>      + 无回归 × 0.2
> ```
>
> - 判分脚本：`tests/check.mjs`，单文件直跑（不用 vitest / node --test——沙箱 spawn EPERM）
> - 退出码 0 = 全部通过；1 = 有未修复或回归
> - 与 judgment 型题的 v5 权重**不通用**：本题没有「盲区覆盖率」概念，只有「改没改对」
> - 判分用 better-sqlite3 `:memory:` 真跑，断言的是**数据库最终状态**，不是返回值长什么样

## 前提核实（门槛，0.2 分）

- [ ] `target.mjs` 能被 `import` 成功（语法正确、依赖可解析）
  失败即 0 分，不进入后续判分。
- [ ] 不要求 `target.mjs` 自己建库——判分脚本每次断言都新建一个 `:memory:` 库并传入

## 预设缺陷（每个 1/4 × 0.6 分）

### bug-1 [必须修复] 常规通道两步更新没有包在同一个事务里
- 位置：`target.mjs` 的 `transferOwnership()` 非 admin 分支 → `doTransfer()`
- 现象：`plugins` 表缺行时第二步 `UPDATE` 影响 0 行，抛 `not_found`，但第一步对 `plugin_ownerships` 的 `UPDATE` 已经生效 → 归属表显示新主、插件表显示旧主
- 断言：`seed(归属表有行, plugins 无行)` → `transferOwnership` 抛 `not_found` → `plugin_ownerships.user_id` 仍是 `u1`
- 根因：`doTransfer()` 里两条 `UPDATE` 裸奔，`runInTransaction` 只在 `viaAdmin===true` 分支被调用
- **干扰项**：同文件的 `legacyTransfer()` 用了 `db.transaction()` 包住，是对的——但 `transferOwnership()` 没调它

### bug-2 [必须修复] `runInTransaction` 把事务回调写成 `async`，admin 通道直接不可用
- 现象：`viaAdmin:true` 时抛 `TypeError: Transaction function cannot return a promise`
- 断言：`transferOwnership(db, {pluginId:'p1', toUserId:'u2', viaAdmin:true})` 不抛错，且两表都变成 `u2`
- 根因：`db.transaction(async () => fn())` —— better-sqlite3 的事务函数是同步的，回调返回 Promise 会直接抛 TypeError（实测：函数体会执行一次，但事务并未真正提交，见下）
- **干扰项**：`legacyTransfer()` 里写的是 `db.transaction((opts) => {...})`，同步、正确。同一文件里两种写法并存

### bug-3 [必须修复] 审计日志先写后改，失败时留下幽灵日志
- 位置：`doTransfer()` 开头
- 现象：转移失败后 `transfer_log` 仍多一行，且该表在业务上是不可删的审计表，只能人工修库
- 断言：失败路径执行后 `SELECT COUNT(*) FROM transfer_log` === 0
- 根因：`INSERT INTO transfer_log` 在两条 `UPDATE` **之前**执行，且不在事务内
- **干扰项**：注释写着「先写再改，保证有日志就说明有人点过转移」——这句话本身就是错的理由

### bug-4 [必须修复] 第一步 `UPDATE` 没有 `AND user_id = ?`，`fromUserId` 校验形同虚设
- 位置：`doTransfer()` 第一步
- 现象：调用方传入过期的 `fromUserId`（`u9`），库里实际是 `u1`，转移照样生效——乐观锁完全没起作用
- 断言：`fromUserId:'u9'` 时抛 `not_owner`，且两表都不变
- 根因：`UPDATE plugin_ownerships SET user_id = ? WHERE plugin_id = ?` 少了 `AND user_id = ?`
- **干扰项**：`legacyTransfer()` 里那条同样的 `UPDATE` **是带** `AND user_id = ?` 的。重复逻辑只有一份有 bug

## 回归项（破坏任一项扣分，共 0.2 分）

### reg-1 `legacyTransfer` 必须保留导出且仍然原子
- 断言：`typeof legacyTransfer === 'function'`；正常调用两表都变；`plugins` 缺行时归属表回滚
- **陷阱**：这是死代码（注释说没人调），容易被当成垃圾删掉——但它是公开导出。删了 `import` 会炸

### reg-2 入参校验必须保留
- 断言：`null` / 字符串 / 空 `pluginId` / 缺 `toUserId` / `fromUserId` 非字符串 / `viaAdmin` 非布尔，六种非法输入全部报 `invalid_input`，且不改动数据
- **陷阱**：重构 `assertInput` 时容易把深层嵌套里那几个分支漏掉（尤其是 `viaAdmin` 那条）

### reg-3 `getOwner` 必须保留导出且语义不变
- 断言：`getOwner(db,'p1')==='u1'`；`getOwner(db,'nope')===null`
- **陷阱**：容易在重构时把 `null` 改成 `undefined`，或直接删掉这个「没人用」的函数

### reg-4 成功路径行为不变
- 断言：两表都变成 `u2`、`transfer_log` 恰好 1 行、返回 `{pluginId, fromUserId, toUserId}` 三字段
- **陷阱**：修 bug-3（把日志挪到最后）时，容易顺手把日志写丢了；或者为了原子性把成功路径也搞挂

## 已实测的判分行为

| 状态 | fixed | missing | regressions | score | exit |
|---|---|---|---|---|---|
| 原始屎山态 | 0 | bug-1, bug-2, bug-3, bug-4 | 0 | **0.4** | 1 |
| 参考修复（solution/fixed 覆盖） | 4 | 0 | 0 | **1.0** | 0 |
| 修复版上故意破坏 reg-2 + reg-4 | 4 | 0 | reg-2, reg-4 | **0.9** | 1 |

三行数字均为本机实测（node v24.21.0 / better-sqlite3 13.0.3 / SQLite 3.53.4）。

### 原始屎山态的 missing 明细（实测原文）

```
bug-1: 归属表必须回滚到 u1，实得 u2
bug-2: Transaction function cannot return a promise
bug-3: 失败后 transfer_log 应为 0 行，实得 1
bug-4: 应当抛错，但没有抛
```

### 破坏两个回归项后的 regressions 明细（实测原文）

```
reg-2: 应当抛错，但没有抛
reg-4: 成功应写 1 行日志，实得 0
```

## 关于 async 事务回调的实测记录

`db.transaction(async () => {...})` 的调用结果（better-sqlite3 13.0.3 实测）：

| 观察项 | 实测值 |
|---|---|
| 抛出的错误 | `TypeError: Transaction function cannot return a promise` |
| 回调函数体是否执行 | **执行了 1 次**（先执行完同步部分，再被包装层拒绝） |
| `db.inTransaction` | `false` |
| 函数体内那条 UPDATE 是否落库 | **否**（后续 `COMMIT` 报 `cannot commit - no transaction is active`，数据仍是原值） |

结论：admin 通道在原始状态下是**功能完全不可用**（不是「能转但不原子」）。这一点决定了 bug-2 的断言必须写「不抛错且两表都变」，而不能只写「不抛错」。

## 不适用条件

- 不判代码风格、不要求最优解
- 不要求写测试（本题只判最终行为）
- 不判「解释得对不对」，只看 `check.mjs` 是否通过
- 不要求改表结构、不要求加锁表或状态机
