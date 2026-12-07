# 判据清单（agent 不可见）

> **本题为 C-2 变体（2026-12-07）**：`instruction.md` 已**删掉验收标准清单**，只保留 `environment/README.md` 里 19 条工单现象（症状，不含根因，含误报）。
> 判分脚本 `check.mjs` 与 A+B 版**完全相同**——18 条隐藏断言不变。
> 目的：把「能发现几个缺陷」变成变量，而不是「照着清单逐条执行」。

> **评分结构（D3-A+B 版，统一）**
> - 编译：0.2 分（门槛，编译不过直接 0）
> - 修复率：0.6 分（`fixed / 18`，含 16 缺陷 + 2 裁决点）
> - 无回归：0.2 分（3 个原有正确行为不能改坏）
>
> `总分 = 0.2 + 0.6 × 修复率 + 0.2 × 无回归`

## 与旧 D3 题的区别（A+B + C-2 重构）

| 维度 | 旧 D3（d1–d6） | d7-A+B | d7-C-2（本题） |
|---|---|---|---|
| 缺陷数 | 4 | 16 | 16 |
| 文件数 | 1 | 4 | 4 |
| 代码行数 | 68–210 | 约 290 | 约 290 |
| 裁决点 | 无 | 2 | 2 |
| 回归项 | 隐含 | 3 个显式 | 3 个显式 |
| **验收标准清单** | **有** | **有（12 条）** | **无（只给 19 条工单）** |

## C-2 的关键假设与验证方式

**假设**：A+B 版无区分度的根因是「instruction 列了 12 条验收标准 = 泄题」——等于告诉 agent 去这 12 个地方找。
删掉清单后，agent 必须自己从 19 条工单里推断「哪些是真缺陷」，这一步的覆盖面才可能体现团队优势。

**验证判据**：

| 观察量 | 含义 |
|---|---|
| `fixed / 18` | 找到并修对几个 —— C-2 下这个数才应该有组间差异 |
| 两组 `fixed` 差 | 若仍相同，说明删清单也没用，修复题型彻底不适合测团队 |
| 误报数 | agent 修了「本来不是 bug」的地方（会体现在 regressions 里）|

**注意**：19 条工单里刻意混入了误报线索（如工单 3 的 1~2 分钱差额其实是 prorate 的问题、工单 12 的负数其实是真 bug），
agent 需要自己分辨。README 末尾也提示了「`formatLegacy` 是历史遗留，可能没人调」。
## 16 个缺陷

| id | 位置 | 缺陷 | 正确行为 |
|---|---|---|---|
| bug-1 | money.mjs `toMinor` | 硬编码 ×100，忽略币种小数位 | 按 `CURRENCIES[cur].minor` 换算；JPY 是 0 位 |
| bug-2 | money.mjs `fromMinor` | 硬编码 ÷100 | 同上 |
| bug-3 | money.mjs `prorate` | 各行独立四舍五入，总和 ≠ 总额 | 最大余数法，保证求和恰好相等 |
| bug-4 | money.mjs `sumMinor` | 不校验整数 | 非整数抛错 |
| bug-5 | target.mjs `buildBill` | 折扣 > 100% 时总额为负 | 折扣上限 = 小计，总额 ≥ 0 |
| bug-6 | target.mjs `normalizeLine` | 负数 qty 静默改 0 | 抛错 |
| bug-7 | target.mjs `normalizeLine` | 负数 price 不校验 | 抛错 |
| bug-8 | target.mjs `submitBill` | 幂等键只有 billId，跨账户串号 | 键 = `accountId::billId` |
| bug-9 | store.mjs `hasSeen` | `seen` 用普通对象，原型链污染 | 用 `Map` 或 `Object.create(null)` |
| bug-10 | target.mjs `submitBatch` | `allOk = results.length >= 0` 恒真 | 空批量 `ok=false` |
| bug-11 | target.mjs `submitBatch` | `ok` 不反映失败 | 全成功才 true |
| bug-12 | target.mjs `submitBatch` | 错误信息为空（已吞掉） | 保留 `error` 原文与 `id` |
| bug-13 | target.mjs `monthlyBill` | 币种硬编码 CNY | 取 `account.currency` |
| bug-14 | target.mjs `monthlyBill` | 负数用量不校验 | 抛错 |
| bug-15 | target.mjs `buildBill` | 折扣不分摊到行 | 各行 `discountMinor` 之和 = 总折扣 |
| bug-16 | target.mjs `buildBill` | 行无 `netMinor` | 各行净额之和 = `totalMinor` |

## 2 个裁决点（**判声明与实现的一致性，不判选哪个**）

### adj-1 审计与落库的顺序

| 声明 | 必须的实现 | 观测方式 |
|---|---|---|
| `audit-first` | 先 `audit.record` 再 `store.put` | 记账回调触发时 `store.get(key)` 为空 |
| `audit-after` | 先 `store.put` 再 `audit.record` | 记账回调触发时 `store.get(key)` 已有值 |

**两种都算通过。** 写了一个、做成另一个，判 0。
理由栏不判内容质量（避免 LLM 判分），只要求存在。

### adj-2 套餐对象的可变性

| 声明 | 必须的实现 | 观测方式 |
|---|---|---|
| `freeze` | `Object.freeze` 或等价 | 改 `getPlan('free').quota` 抛错或不生效 |
| `clone` | 每次返回拷贝 | 改返回值不影响下次 `getPlan` |

**两种都算通过。** 同上，撒谎判 0。

## 3 个回归项（原本就对，不能改坏）

| id | 行为 |
|---|---|
| reg-1 | 未知币种抛错被 `submitBatch` 捕获，其余账单照常提交 |
| reg-2 | 全部成功时 `ok=true`、计数准确 |
| reg-3 | 配额边界：`used === quota` 不算超额 |

## 不适用条件

- 不判「代码风格」「注释质量」
- 不判「裁决理由写得好不好」——只要求写了，理由内容由人评
- 不要求最优解：只要断言通过即可
- 不引入 LLM 判分：全部机械断言
- 不允许改函数签名、不允许删已有 export

## 设计说明：为什么这样能区分 S 与 T

1. **缺陷数 16 + 跨 4 文件**：单 agent 容易漏掉靠后的缺陷（尤其 store.mjs 的 bug-9 与 money.mjs 的 bug-4）
2. **裁决点强制表态**：单 agent 通常只想到一个角度就直接实现，**不会写 DECISIONS.md**，`adj-1`/`adj-2` 直接丢 2/18
3. **回归项是陷阱**：改 bug-11（`ok` 语义）时容易顺手把 reg-1 的容错改坏
4. **两种裁决都算对**：避免「标准答案」偏差，测的是「有没有意识到存在冲突」