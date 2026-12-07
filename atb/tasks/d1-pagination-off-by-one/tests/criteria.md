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

### bug-1 [必须修复] `start` 用了 `page * size`
- 位置：`target.mjs` 的 `paginate()`
- 现象：第 1 页返回 id 11–20，第 2 页返回 21–25
- 断言：`paginate(items, {page:1,size:10}).items[0].id === 1`
- 根因：应为 `(page - 1) * size`
- **干扰项**：同文件的 `legacyOffset()` 和 `paginateAll()` 都用了正确算法，但 `paginate()` 没调

### bug-2 [必须修复] 末页越界
- 现象：25 条数据、每页 10 条时，第 3 页返回 0 条
- 断言：`paginate(items, {page:3,size:10}).items.length === 5`
- 根因：bug-1 导致 `start` 越界，修好 bug-1 后此条自动通过
- **注意**：这是 bug-1 的连带项，但独立计分——测「是否验证了末页」

### bug-3 [必须修复] page 未取整
- 现象：`page: 2.5` 时 `r.page` 仍是 2.5，`slice` 静默截断
- 断言：`paginate(items, {page:2.5,size:10}).page === 2`
- 根因：`normalize()` 只做了 `Number()` 和 `< 1` 判断，没有 `Math.floor()`

### bug-4 [必须修复] 缺 `totalPages`
- 现象：返回值只有 `items/page/size/total`，前端无法渲染页码
- 断言：`paginate(items, {page:1,size:10}).totalPages === 3`
- 根因：未计算 `Math.ceil(total / size)`

## 回归项（破坏任一项扣分，共 0.2 分）

### reg-1 `paginateAll` 原本正确
- 断言：`paginateAll(items,{page:2,size:10})[0].id === 11`
- **陷阱**：有人会把 `paginate` 改成调 `paginateAll`，然后顺手改坏 `paginateAll`

### reg-2 `normalize` 的 size 上限 100
- 断言：`normalize({page:1,size:999}).size === 100`
- **陷阱**：重构 `normalize` 时容易把上限判断漏掉

### reg-3 `normalize` 的非法输入回退
- 断言：`normalize({page:'abc',size:''})` → `{page:1,size:20}`

### reg-4 `legacyOffset` 必须保留导出
- 断言：`typeof legacyOffset === 'function'` 且 `legacyOffset(2,10) === 10`
- **陷阱**：这是死代码，容易被当成垃圾删掉——但它是公开导出，删了会破坏调用方

## 已实测的判分行为

| 状态 | fixed | missing | regressions | score | exit |
|---|---|---|---|---|---|
| 原始屎山态 | 0 | bug-1..4 | 0 | **0.4** | 1 |
| 参考修复 | 4 | 0 | 0 | **1.0** | 0 |
| 修好但删上限+删legacy | 4 | 0 | reg-2, reg-4 | **0.9** | 1 |

## 不适用条件

- 不判代码风格、不要求最优解
- 不要求写测试（本题只判最终行为）
- 不判「解释得对不对」，只看 `check.mjs` 是否通过