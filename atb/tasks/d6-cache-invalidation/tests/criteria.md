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
> - **全程确定性假时钟**：所有时间推进靠 `createPluginCache({ now: fn })` 注入的时钟函数手动加减，不 sleep、不依赖真实时间，同一份代码在任何机器上结果完全一致

## 前提核实（门槛，0.2 分）

- [ ] `target.mjs` 能被 `import` 成功（语法正确、依赖可解析）
  失败即 0 分，不进入后续判分。

## 预设缺陷（每个 1/4 × 0.6 分）

### bug-1 [必须修复] 写后不失效（脏读）
- 位置：`target.mjs` 的 `savePlugin()`
- 现象：`savePlugin` 只更新了 `rows`，**没有清缓存**，后续 `getPlugin` 仍从 `store` 返回旧对象
- 断言：先 `savePlugin({title:'旧标题'})` 并读一次预热，再 `savePlugin({title:'新标题'})`，紧接着 `getPlugin` 必须拿到 `'新标题'`
- 根因：`savePlugin` 里应调 `bustOne(pluginId)`
- **干扰项**：同文件里 `bustOne()` 是存在的、而且实现正确，`setStar()` 也确实调了它——只有 `savePlugin` 和 `deletePlugin` 没调。注释「缓存那边的失效在 setStar 里已经统一处理了，这里不用重复」是**撒谎**

### bug-2 [必须修复] 缓存 key 缺用户维度（串号）
- 位置：`target.mjs` 的 `buildKey()`
- 现象：`buildKey(pluginId)` 只拼 `'p:' + pluginId`，所有用户共用同一条缓存；alice 收藏后 bob 读到 `is_starred: true`
- 断言：`savePlugin('alice','p1')` → `getPlugin('alice','p1')` → `setStar('alice','p1',true)` → `getPlugin('alice','p1').viewer.is_starred === true` 且 `getPlugin('bob','p1').viewer.is_starred === false`
- 根因：`buildKey` 必须带上 `userId`（同文件里那个"没有调用点"的 `buildScopedKey(userId, pluginId)` 就是正确写法）
- **干扰项**：`buildScopedKey` 完整实现了两级 key，但注释说它「现在没有调用点，留着是因为有外部脚本 import 它」——很容易被当成死代码跳过

### bug-3 [必须修复] TTL 单位混用（秒 vs 毫秒）
- 位置：`target.mjs` 的 `setPlugin()`
- 现象：`ttl` 默认 60（**秒**，`CACHE_DEFAULTS.ttl = 60` 且注释写「缓存存活时间（秒）」），但 `expiresAt = now + ttl` 把它当成毫秒用 → 实际只活 60 ms
- 断言：假时钟起点 1000000，`ttl: 60`，预热后推进 **30000 ms**（30 秒）→ 必须命中；再推进 **31000 ms**（累计 61 秒）→ 必须过期并记 miss
- 根因：`expiresAt` 应为 `now + ttl * 1000`
- **干扰项**：同文件的 `legacyTtlMillis(ttlSeconds)` 就是 `ttlSeconds * 1000`，换算逻辑明明在文件里，却没被用上；文件头注释「TTL 单位是毫秒，别再改了」是**撒谎**

### bug-4 [必须修复] 删除不失效
- 位置：`target.mjs` 的 `deletePlugin()`
- 现象：函数体只有 `return true`，既不删 `rows` 也不清缓存；删除后 `getPlugin` 仍返回完整对象
- 断言：`savePlugin('u1','p1')` → 预热读 → `deletePlugin('u1','p1')` → `getPlugin('u1','p1')` 必须 `=== undefined`
- 根因：`deletePlugin` 里应 `rows.delete(pluginId)` + `bustOne(pluginId)`
- **干扰项**：注释「删库走 service 层，这里只负责把结果回给调用方（缓存失效 save 已经处理了，删除同理）」——把"不做"包装成"分工如此"

## 回归项（破坏任一项扣分，共 0.2 分）

### reg-1 `buildScopedKey` 是公开导出，拼接规则不能改
- 断言：`buildScopedKey('u1','p9') === 'u:u1:p:p9'`
- **陷阱**：修 bug-2 时最自然的动作就是"把 buildKey 改成带 userId"——顺手把 `buildScopedKey` 的返回值格式改了（加前缀、改分隔符），外部脚本立刻坏
- **实测提示**：若把前缀改成 `'user:' / 'plugin:'`，`bustOne` 的后缀匹配（`key.endsWith(':p:' + pluginId)`）会一起失效，**bug-2 会连带失败**——回归项与缺陷项会互相干扰，这是刻意的

### reg-2 `legacyTtlMillis` 是公开导出，秒→毫秒换算不能改
- 断言：`legacyTtlMillis(60) === 60000`
- **陷阱**：修 bug-3 时如果改成「直接把 CACHE_DEFAULTS.ttl 当成毫秒」，会顺手把这个换算函数也改掉

### reg-3 `max_entries` 上限必须仍然生效
- 断言：`max_entries: 3` 时连续 `setPlugin` 10 条，`size() <= 3`
- **陷阱**：重写 `setPlugin` 修 bug-3 时，很容易把后面的 `evictIfNeeded()` 调用漏掉

### reg-4 `stats` 的 hits / misses 计数必须仍然工作
- 断言：预热读一次 → `misses === 1`；再读一次 → `hits === 1`
- **陷阱**：修 bug-1 / bug-2 时如果直接在 `getPlugin` 里加失效或绕过缓存，计数会乱

## 已实测的判分行为

> 三条路径均由 `node tests/check.mjs` 单文件直跑实测，机器：Windows / Node v24.21.0 / better-sqlite3 无关（本题不碰库）。

| 状态 | compile | fixed | missing | regressions | fixRate | score | exit |
|---|---|---|---|---|---|---|---|
| a) 原始屎山态 | true | `[]` | `bug-1, bug-2, bug-3, bug-4` | `[]` | 0 | **0.4** | **1** |
| b) 用 `solution/fixed/` 覆盖 `environment/broken/` | true | `bug-1, bug-2, bug-3, bug-4` | `[]` | `[]` | 1 | **1.0** | **0** |
| c) 修复版上故意破坏 2 个回归项 | true | `bug-1, bug-2, bug-3, bug-4` | `[]` | `reg-1, reg-3` | 1 | **0.9** | **1** |

状态 c 的破坏方式（可复现）：在参考修复版上把 `buildScopedKey` 的返回值前缀从 `'u:'` 改成 `'v2:u:'`（破坏 reg-1），并把 `const limit = cfg.max_entries === undefined ? CACHE_DEFAULTS.max_entries : cfg.max_entries;` 改成 `const limit = 1000000;`（破坏 reg-3）。

实测中发现的额外行为（已写进 reg-1 的陷阱说明）：若把 `buildScopedKey` 改成 `'user:' + userId + ':plugin:' + pluginId` 这种**改变分隔符**的写法，`bustOne` 的 `endsWith(':p:' + pluginId)` 会一起失效，导致 `bug-2` 也失败。实测该状态为 fixed=`[bug-3]` / regressions=`[reg-1]` / fixRate=0.25 / **score 0.5** / exit 1；若同时再把 `max_entries` 上限去掉，则 regressions=`[reg-1, reg-3]` / **score 0.45**。这说明回归项与缺陷项存在真实耦合，不是各自独立的假题。

**测试完成后 `environment/broken/target.mjs` 已还原为屎山态**：三条路径跑完后先把修复版内容覆盖掉的 `target.mjs` 还原为原始屎山文本（第一轮用 `.bak` 备份还原，第二轮改为在内存里保存原文后整体重写，两种方式都不在交付目录留下 `.bak`），再跑一次确认。交付时磁盘上的 `node tests/check.mjs` 输出即状态 a（`fixed: []` / `missing: bug-1..4` / `regressions: []` / `fixRate: 0` / **score 0.4** / **exit 1**），且目录内无任何 `.bak` / `.tmp` / `.orig` 残留。

## 不适用条件

- 不判代码风格、不要求最优解
- 不要求写测试（本题只判最终行为）
- 不判「解释得对不对」，只看 `check.mjs` 是否通过
- 不测真实时间语义（不用 `setTimeout` / 真实 `Date.now()` 推进）——全部走注入的假时钟
- 不测多进程 / 多实例缓存一致性（本题是单进程内存缓存，分布式失效不在范围内）
