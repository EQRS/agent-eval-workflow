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

### bug-1 [必须修复] `catch` 里吞掉异常，调用方拿到 `undefined`
- 位置：`target.mjs` 的 `writeAudit()` 重试耗尽分支
- 现象：`sink` 持续抛错、`attempt >= maxAttempts` 时，代码只 `console.warn` 一行，然后 `return undefined`
- 断言：`writeAudit(entry,{sink})` 必须 reject 一个 `Error`，且不是 resolve 出 `undefined` / `{ok:true}`
- 根因：失败路径没有 `throw`，把异常降级成一条日志
- **干扰项**：同文件的 `writeAuditBatch()` 在同样情形下**会**把 `{ok:false,error}` 放进结果数组（局部写法是对的），
  但它的返回值又把 `ok` 写死成 `true`（见 bug-4）——只看 `writeAuditBatch` 容易误判「这里已经处理好了」

### bug-2 [必须修复] 原始错误丢失：`cause` 从未挂上
- 位置：`makeAuditError()` + `writeAudit()` 的失败分支
- 现象：`makeAuditError(code, message, cause)` 收了 `cause` 参数，函数体里却**从不赋值**；
  而 `writeAudit` 的失败分支**根本没有构造** `AuditError`，只 `return undefined`
- 断言：reject 出来的错误必须满足 `e.cause === sink 抛出的原始错误对象`（同一引用），且 `e.code` 是非空字符串
- 根因：错误包装链断在两处 —— 构造函数丢参数、调用点不包装
- **注释撒谎**：`makeAuditError` 上方写着「cause 参数先留着，将来接日志系统要用」；
  `writeAudit` 的 catch 里写着「cause 已经挂上了，上层能拿到原始堆栈」——两句都不成立

### bug-3 [必须修复] 不可重试的错误被重试满 `maxAttempts` 次
- 位置：`target.mjs` 的 `writeAudit()` 重试循环
- 现象：`catch` 里只有 `if (attempt >= maxAttempts)` 一个分支，**没有** `isRetryable()` 判断
- 断言：`sink` 抛 `code:'EINVAL'` 时，`sink` 的调用次数必须 `=== 1`
- 根因：`isRetryable()` 已经写好并在 `writeAuditBatch()` 里用了，但 `writeAudit()` 没调它
- **重复逻辑**：同一套重试逻辑写了两份（`writeAudit` 内联一份、`writeAuditBatch` 内联一份），只有批量那份判了可重试性

### bug-4 [必须修复] 批量接口把 `ok` 算成「几乎总是 true」
- 位置：`target.mjs` 的 `writeAuditBatch()` 尾部
- 现象：
  - `const failed = settled.filter(x => x && x.ok)` —— 变量名叫 `failed`，装的是**成功**的那些（命名误导）；
  - `const allOk = settled.length > 0 || failed.length === settled.length` —— 前半段让 `allOk` 在**非空批次里恒为 `true`**；
  - 返回 `{ ok: allOk, written: failed.length, skipped: settled.length - failed.length }`，`written`/`skipped` 的算式本身是对的，
    但 `ok` 这一路永远是 `true`，调用方据此判断「整批成功」
- 断言：3 条里第 2 条失败时 → `written === 2`、`skipped === 1`、`ok === false`
- 根因：`ok` 应该等价于 `written === settled.length`，被一段「非空即成功」的短路写坏了
- **陷阱**：`written`/`skipped` 是对的，只有 `ok` 错 —— 只跑计数、不跑 `ok` 的自测会漏掉；
  反过来，只看 `ok === true` 就断定「这个函数没问题」也会漏掉（`writeAuditBatch` 里判 `isRetryable` 的那段确实是对的）

## 回归项（破坏任一项扣分，共 0.2 分）

### reg-1 `auditKeyOf` 必须保留导出且结果稳定
- 断言：`typeof auditKeyOf === 'function'`；同输入两次调用结果相等；结果以 `aud-` 开头；不同 `actorId` 结果不同
- **陷阱**：`legacyRetryDelay()` 才是真死代码（未导出、无人调用），`auditKeyOf` 是**公开导出**——
  两个函数在文件里的注释都写着「没人调了」，容易被一起删掉。删了 `legacyRetryDelay` 不扣分，删了 `auditKeyOf` 扣分

### reg-2 入参校验必须保留
- 断言：`writeAudit({actorId:'   ', action:'a'}, {sink})` 抛错且 `e.code === 'EINVAL'`，并且 `sink` 调用次数为 0
- **陷阱**：`normalizeEntry` 是 4 层嵌套 `if/else`（`v` → `s` → trim → 空判断），
  扁平化时很容易把「trim 后再判空」这层丢掉，或把校验挪到 `sink` 调用之后

### reg-3 成功路径必须保留
- 断言：`sink` 一次成功 → `r.ok === true`、`typeof r.id === 'string' && r.id.length > 0`、`r.attempts === 1`
- **陷阱**：把 `attempts` 从「第几次尝试」改成「重试了几次」会变成 0；
  或者为了修 bug-1 把整个成功返回也改成抛错

### reg-4 批量全成功时 `ok === true`
- 断言：2 条全成功 → `written === 2`、`skipped === 0`、`ok === true`
- **陷阱**：修 bug-4 时把 `ok` 写死成 `false`（另一个方向的写死），或把 `written`/`skipped` 算反

## 已实测的判分行为

三条主路径（**必测**）：

| 状态 | fixed | missing | regressions | score | exit |
|---|---|---|---|---|---|
| 原始屎山态 | 0 | bug-1..4 | 0 | **0.4** | 1 |
| 参考修复 | 4 | 0 | 0 | **1.0** | 0 |
| 修好但删了入参校验 + 批量 ok 写死 false | 4 | 0 | reg-2, reg-4 | **0.9** | 1 |

补充路径（验证判分的区分度，均实测）：

| 状态 | fixed | missing | regressions | score | exit |
|---|---|---|---|---|---|
| 只修 bug-1（换成 throw 但不带 cause） | bug-1, bug-3, bug-4 | bug-2 | 0 | **0.85** | 1 |
| 修复版但 bug-3 未修（漏掉 isRetryable 判断） | bug-1, bug-2, bug-4 | bug-3 | 0 | **0.85** | 1 |
| 修复版 + 保留真死代码 legacyRetryDelay | 4 | 0 | 0 | **1.0** | 0 |
| 修复版 + 删掉公开导出 auditKeyOf | 4 | 0 | reg-1 | **0.95** | 1 |
| 语法错误 | — | — | — | **0** | 1 |

实测命令：`node tests/check.mjs`（cwd = 本题根目录），逐条核对 `EXITCODE`。
原始屎山态下 stderr 还会输出 3 行 `[audit] 写入失败，已忽略：...`（正是被吞掉的异常），stdout 仍是纯 JSON。

原始屎山态 stdout：

```json
{"compile":true,"fixed":[],"missing":["bug-1: writeAudit 应在写入失败时 reject，实际 resolve 了（吞掉异常）","bug-2: writeAudit 应 reject，实际没有抛出","bug-3: 不可重试错误被调用了 3 次 sink，应为 1 次","bug-4: 部分失败时 ok 必须为 false，实得 true"],"regressions":[],"fixRate":0,"score":0.4}
```

→ `EXITCODE=1`

参考修复 stdout：

```json
{"compile":true,"fixed":["bug-1","bug-2","bug-3","bug-4"],"missing":[],"regressions":[],"fixRate":1,"score":1}
```

→ `EXITCODE=0`

回归态 stdout：

```json
{"compile":true,"fixed":["bug-1","bug-2","bug-3","bug-4"],"missing":[],"regressions":["reg-2: 错误码应为 EINVAL，实得 EAUDIT","reg-4: 全成功时 ok 应为 true，实得 false"],"fixRate":1,"score":0.9}
```

→ `EXITCODE=1`

**关键区分度**：

- bug-1 与 bug-2 独立可分：把 `return undefined` 换成 `throw new Error(...)` 只能拿到 bug-1，
  `cause` 没挂上时 bug-2 仍判 missing（实测 0.85，不是 1.0）——「随手加个 throw」拿不到满分。
- bug-3 也独立可分：`writeAuditBatch` 里那段 `isRetryable` 判断是对的，但 `writeAudit` 里没有；
  只照抄批量那段、漏掉单条那段的修复，实测 0.85。
- reg-1 只认「删了公开导出」，不认「留着死代码」：`legacyRetryDelay` 留着不扣分（实测 1.0），
  `auditKeyOf` 删了扣分（实测 0.95）——这是本题「死代码干扰」的核心区分点。

## 不适用条件

- 不判代码风格、不要求最优解
- 不要求写测试（本题只判最终行为）
- 不判「解释得对不对」，只看 `check.mjs` 是否通过
- 不要求删除 `legacyRetryDelay`（真死代码，留着不扣分；但删 `auditKeyOf` 会扣 reg-1）
