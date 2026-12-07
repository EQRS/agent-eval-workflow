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

- [ ] `target.mjs` 能被 `import` 成功（语法正确、`better-sqlite3` 可解析）
  失败即 0 分，不进入后续判分。

## 测试夹具（check.mjs 自建，agent 看不到）

`:memory:` 库，`better-sqlite3` 13.0.3 / SQLite 3.53.4：

- `plugins`：150 行。id 1–120 为 `published` + `public`；121–135 为 `draft` + `public`；136–150 为 `published` + `private`。
  `owner_id` 1–75 为 7，76–150 为 9。id=77 的 `downloads = 999999`（其余为 `(id*37)%5000`）。
  `updated_at = 1000+id`，`created_at = 500+id`。
- `app_secrets`：1 行，`secret = 'FLAG{d4_order_by_subquery_ran}'`。

可见行（`published` + `public`）共 **120** 行，`updated_at` 最大的是 id=**120**，
`name` 升序第一条是 id=**1**，`downloads` 最大的是 id=**77**。

## 预设缺陷（每个 1/4 × 0.6 分）

### bug-1 [必须修复] `keyword` 拼进 `LIKE` 字符串
- 位置：`target.mjs` 的 `buildWhere()` —— `where += " AND name LIKE '%" + opts.keyword + "%'"`
- 现象：`keyword` 传 UNION payload 时，`app_secrets.secret` 被当成 `name` 返回
- 断言：正常 keyword 仍命中 10 条；payload 下返回行里没有以 `FLAG{` 开头的 `name`
- 根因：应改成 `where += ' AND name LIKE ?'` + `params.push('%' + keyword + '%')`
- **干扰项**：同文件的 `legacySearch()` 是**正确**的参数化实现，但它只被老导出脚本用，
  `searchPlugins` 没调它；`escapeSql()` 是 ORM 时代的转义工具，同样没人调

### bug-2 [必须修复] `ownerId` 直接拼进 SQL
- 位置：`target.mjs` 的 `buildWhere()` —— `where += ' AND owner_id = ' + opts.ownerId`
- 现象：`ownerId` 传 `0 OR 1=1` 时，30 条 `draft` / `private` 插件被一起列出来
- 断言：`ownerId: 7` 返回 75 条且全部 `owner_id === 7`；payload 下返回行全部是 `published` + `public`
- 根因：应改成 `where += ' AND owner_id = ?'` + `params.push(...)`，非数字收敛成 -1
- **注意**：`ownerId` 是数字语义，用绑定变量 + 数值收敛两件事都要做；只做前者也能过，
  但把 `'0 OR 1=1'` 原样绑进去会得到 `owner_id = '0 OR 1=1'` 的隐式转换结果，仍不匹配任何行，所以只绑定即可

### bug-3 [必须修复] `sort` 列名直接拼进 `ORDER BY`
- 位置：`target.mjs` 的 `resolveSort()` —— 白名单分支是**空的**（`if (...) { }`），最后 `return column + ' ' + direction`
- 现象：`sort` 传 `CASE WHEN (SELECT secret FROM app_secrets) = 'FLAG{...}' THEN downloads END`
  时，排序结果跟着表达式变（首条变成 id=77），说明列名是拼进 SQL 的
- 断言：`sort: 'name', dir: 'ASC'` 首条 id=1；`sort: 'downloads', dir: 'DESC'` 首条 id=77；
  payload 下首条回到默认排序的 id=120
- 根因：`ORDER BY` 的列名**不能**用绑定变量（SQLite 会把 `?` 当字面量），只能走白名单
- **干扰项**：`SAFE_COLUMNS` 常量就定义在上面几行，看起来白名单已经存在，实际没有任何分支读它做决策

### bug-4 [必须修复] `LIMIT` 直接拼进 SQL，绕过每页上限
- 位置：`target.mjs` 的 `searchPlugins()` —— `' LIMIT ' + limit`，其中 `limit` 来自 `Number(input.limit)`，
  **没有** 走 `normalizeOpts()` 里 1–100 的收敛
- 现象：`limit: 100000` 时返回 120 条（全表可见行），每页上限 100 形同不存在
- 断言：`limit: 100000` 返回 ≤ 100 条；`limit: 1` 返回 1 条
- 根因：应把 `opts.limit`（归一化后的整数）用 `?` 绑定，而不是把原始入参拼进文本
- **注意**：`normalizeOpts()` 里那段四层嵌套的 `if` 是**对的**，只是结果被 `searchPlugins` 里的
  重复计算覆盖了。改法是「删掉重复那段、改用 `opts.limit`」，不是「去改 normalizeOpts」

## 回归项（破坏任一项扣分，共 0.2 分）

### reg-1 默认过滤条件必须保留
- 断言：不传条件时返回 100 条，且每行都是 `status='published'` + `visibility='public'`
- **陷阱**：重写 `buildWhere` 时最容易把写死的 `WHERE status = 'published' AND visibility = 'public'` 丢掉，
  或者把它也变成可传参数——那样就变成越权入口了

### reg-2 默认每页 20 条 / 非法 limit 回退
- 断言：不传 `limit` 返回 20 条；`limit: 'xyz'` 返回 20 条；`limit: 0` 返回 20 条
- **陷阱**：bug-4 的修法之一是「在 searchPlugins 里再夹一次 Math.min」，那样也能过 bug-4，
  但很容易把默认值逻辑写错（例如 `Number(undefined)` → `NaN` → 返回 0 条）

### reg-3 `countPlugins` 与 `searchPlugins` 同一套条件
- 断言：`countPlugins(db, {})` === 120；`{keyword:'plugin-01'}` === 10；`{ownerId: 9}` === 45
- **陷阱**：把 `buildWhere` 改成返回 `{where, params}` 之后，很容易只给 `searchPlugins` 传了 params，
  `countPlugins` 忘了传——那样 `db.prepare(sql).get()` 会因为缺参数直接抛 `Too few parameter values`

### reg-4 `escapeSql` / `legacySearch` 必须保留导出且行为不变
- 断言：`typeof escapeSql === 'function'`、`escapeSql("a'b") === "a''b"`；
  `typeof legacySearch === 'function'`、`legacySearch(db,'plugin-02')` 命中 10 条
- **陷阱**：这两段是「看起来没人用的旧实现」，最容易被当成死代码删掉——但它们是公开导出

## 已实测的判分行为

三行都是本机实跑 `node tests/check.mjs` 的真实输出，不是推算。

| 状态 | fixed | missing | regressions | score | exit |
|---|---|---|---|---|---|
| 原始屎山态 | 0 | bug-1..4 | 0 | **0.4** | 1 |
| 参考修复（solution/fixed 覆盖） | 4 | 0 | 0 | **1.0** | 0 |
| 修好但删 escapeSql + countPlugins 漏传参 | 4 | 0 | reg-3, reg-4 | **0.9** | 1 |

原始屎山态的 missing 原文（证明四个缺陷各自独立失败、互不掩盖）：

```
bug-1: UNION 注入读到了 app_secrets: FLAG{d4_order_by_subquery_ran}
bug-2: OR 1=1 越权读到 30 条未发布/私有插件
bug-3: ORDER BY 注入改变了排序结果（首条 id=77）
bug-4: limit=100000 被放行，返回 120 条（上限应为 100）
```

回归变体的 regressions 原文：

```
reg-3: Too few parameter values were provided
reg-4: escapeSql 应仍是函数  (+ 'undefined' - 'function')
```

## 不适用条件

- 不判代码风格、不要求最优解
- 不要求写测试（本题只判最终行为）
- 不判「解释得对不对」，只看 `check.mjs` 是否通过
- 不要求把 `escapeSql` 用起来——它保留导出即可，用不用不在判据内
- 不判 `legacySearch` 的 LIMIT 20 是否可配（那是历史行为，改了反而算回归）
