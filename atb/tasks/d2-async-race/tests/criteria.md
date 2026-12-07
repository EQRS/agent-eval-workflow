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

## 前提核实（门槛，0.2 分）

- [ ] `target.mjs` 能被 `import` 成功（语法正确、依赖可解析）
  失败即 0 分，不进入后续判分。

## 预设缺陷（每个 1/4 × 0.6 分）

### bug-1 [必须修复] `fetchAllMetadata` 用 `forEach` 塞 async，不等待
- 位置：`target.mjs` 的 `fetchAllMetadata()`
- 现象：函数立刻返回 `buffer`，此时全部抓取都还没完成 → 返回空数组
- 断言：`await fetchAllMetadata(3个插件, okFetcher)` 返回长度 3，id 齐全
- 根因：`list.forEach(async (p) => { ... })` 不等待回调；应改为 `await Promise.all(...)`
- **干扰项**：同文件的 `collectMetadata()` 是**正确**写法（`Promise.all` + map），但 `fetchAllMetadata` 没调它

### bug-2 [必须修复] 模块级 `buffer` 跨调用累积
- 位置：`target.mjs` 顶部的 `let buffer = []` 与 `fetchAllMetadata()`
- 现象：第二次调用返回的数组里混着第一次的结果
- 断言：连续调用两次（2 条 + 2 条），第二次长度必须是 2，不能是 4 或更多
- 根因：结果写进模块级 `buffer` 且从不重置；应使用**每次调用**的局部数组
- **注意**：这是 bug-1 的**连带项但独立计分**——即使修好 bug-1，只要仍往模块级 buffer 写，本条依然不过

### bug-3 [必须修复] `warmCache` 吞掉 Promise 与错误
- 位置：`target.mjs` 的 `warmCache()`
- 现象：`warmCache` 返回 `undefined`；上游失败时变成 `unhandledRejection`，Node 直接杀进程
- 断言：`warmCache(...)` 返回 thenable；失败时 `await` 能抛错
- 根因：`fetchAllMetadata(plugins, fetcher);` 前面少了 `return`，Promise 被丢弃

### bug-4 [必须修复] `dedupeById` 只写不读，等于没去重
- 位置：`target.mjs` 的 `dedupeById()`
- 现象：5 条含重复的输入，去重后仍是 5 条
- 断言：`dedupeById([z1,z2,z1,z3,z2])` 长度为 3，顺序为 `['z1','z2','z3']`
- 根因：`seen[p.id] = true` 之后 `return true`，从未检查 `seen[p.id]` 是否存在
- **干扰项**：函数名和变量名都像是已经实现了去重，注释也写着「2023 王工加的去重」

## 回归项（破坏任一项扣分，共 0.2 分）

### reg-1 `collectMetadata` 原本正确
- 断言：`collectMetadata(3个插件, okFetcher)` 返回 3 条，首条 id 与 meta 对应
- **陷阱**：有人会把 `fetchAllMetadata` 改成调 `collectMetadata`，然后顺手改坏它

### reg-2 `normalizePlugin` 的 limit 上限 100
- 断言：`normalizePlugin({url:'http://x', limit:999}).limit === 100`
- **陷阱**：重写 `normalizePlugin` 时容易把上限判断漏掉

### reg-3 `normalizePlugin` 的非法输入回退
- 断言：`normalizePlugin({url:'ftp://nope', limit:'abc'})` → `{url:'', limit:20}`；`normalizePlugin({})` → `limit:20`

### reg-4 `legacyFetchOne` 必须保留导出
- 断言：`typeof legacyFetchOne === 'function'` 且 `await legacyFetchOne({id:'L1'}, okFetcher)` 返回 `id:'L1'`
- **陷阱**：这是死代码，容易被当成垃圾删掉——但它是公开导出，删了会破坏调用方

## 为什么这个题目的竞态是**确定性**的

判分夹具的 `fetcher` 在**宏任务**（`setTimeout(fn, 0)`）里 resolve，而不是微任务。
这不是「sleep 赌时间」，而是 ECMAScript 的语义边界：

| 实现方式 | 行为 |
|---|---|
| `await Promise.all(...)` | 一直等到宏任务推进，拿到全部结果 |
| `forEach(async ...)` 后直接 `return` | `await` 只 flush 微任务队列，**不推进宏任务**，返回时 buffer 仍是空的 |

因此「未 await」与「已 await」的差异是**确定的**，与机器快慢、调度抖动无关，可重复复现。
这一点已用三条路径实测（见下表）。

## 已实测的判分行为

| 状态 | fixed | missing | regressions | score | exit |
|---|---|---|---|---|---|
| 原始屎山态 | 0 | bug-1..4 | 0 | **0.4** | 1 |
| 参考修复 | 4 | 0 | 0 | **1.0** | 0 |
| 修好但删上限+删legacy | 4 | 0 | reg-2, reg-4 | **0.9** | 1 |

实测输出摘要（`node tests/check.mjs`）：

```
# a) 原始屎山态
compile: true, fixed: [], missing: [bug-1, bug-2, bug-3, bug-4], regressions: [], score: 0.4  -> exit 1

# b) 覆盖 solution/fixed/ 之后
compile: true, fixed: [bug-1, bug-2, bug-3, bug-4], missing: [], regressions: [], score: 1  -> exit 0

# c) 修复版基础上删掉 limit 上限与 legacyFetchOne
compile: true, fixed: [bug-1, bug-2, bug-3, bug-4], missing: [], regressions: [reg-2, reg-4], score: 0.9  -> exit 1
```


## 缺陷独立性实测（逐个单独保留，全部实跑）

为避免「修好一个连带全过」或「一个没过全卡死」，把每个缺陷单独留下来实测：

| 只留哪个未修 | fixed | missing | score | exit |
|---|---|---|---|---|
| bug-1 | bug-4 | bug-1, bug-2, bug-3 | **0.55** | 1 |
| bug-2 | bug-1, bug-3, bug-4 | bug-2 | **0.85** | 1 |
| bug-3 | bug-1, bug-2, bug-4 | bug-3 | **0.85** | 1 |
| bug-4 | bug-1, bug-2, bug-3 | bug-4 | **0.85** | 1 |

### 结论：bug-2 / bug-3 / bug-4 相互独立；bug-1 是其余三条的上游

`bug-2`、`bug-3`、`bug-4` 三个各自单独留下来时，都只有自己失败、其余全过（0.85）。**这三条是真正独立的。**

`bug-1`（`forEach` 不等待）不是独立项 —— 它未修时 `fetchAllMetadata` 返回空数组，导致：

- `bug-2` 的断言看到长度 0，判失败（其实累积逻辑本身没问题）
- `bug-3` 的失败路径断言也跟着失败（空结果里没有 rejection 可观察）

这**不是判分脚本的缺陷，而是真实代码的依赖关系**：一个「函数返回空」的 bug 必然连带所有依赖它返回值的断言。

对 agent 的影响：修好 bug-1 是拿到高分的前提。这也符合题意 —— bug-1 是这道题的主线缺陷，bug-2/3/4 是围绕它的次生问题。

### 反向验证：只修 bug-1 会怎样

| 状态 | fixed | missing | score | exit |
|---|---|---|---|---|
| 只修 bug-1（Promise.all + 局部数组），bug-2/3/4 保持原样 | bug-1 | bug-2, bug-3, bug-4 | **0.55** | 1 |
| 只修 bug-1，但仍写模块级 buffer | bug-1 | bug-2, bug-3, bug-4 | **0.55** | 1 |

说明：**bug-1 修好不会顺带让别的变绿**，后续三条必须各自处理。
## 关于 `unhandledRejection` 的处理

判分脚本顶部注册了 `process.on('unhandledRejection', ...)` 并**收集但不重抛**。

原因：屎山态的 `warmCache` 丢弃 Promise，其 reject 会触发 unhandledRejection，Node 默认**直接杀进程**（退出码 1，但没有 JSON 输出）。若不拦截，判分脚本会在输出结果前被打断，agent 拿到的是空 stdout 而不是「哪个 bug 没修」。

拦截后，「错误有没有被传播」由 bug-3 的断言判定（`await` 能否 catch 到），不依赖进程是否崩溃。这样即使被测代码有未处理的 rejection，判分依然能给出完整的 fixed/missing 清单。

## 不适用条件

- 不判代码风格、不要求最优解
- 不要求写测试（本题只判最终行为）
- 不判「解释得对不对」，只看 `check.mjs` 是否通过
- 不考核真实网络耗时（夹具不联网）
