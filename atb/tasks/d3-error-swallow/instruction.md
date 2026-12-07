# 任务：修复审计日志封装的错误处理 bug

## 背景

后台的「操作留痕」全靠 `writeAudit` / `writeAuditBatch` 这两个函数写审计日志。
最近做数据核对时发现：审计表里少了一批本该有的记录，但业务侧一条报错都没有 ——
调用方全都以为写成功了。

这个文件是两年前写的，中间改过几次，现在没人完全看得懂。

## 素材

- `environment/broken/target.mjs` —— 出问题的审计封装。
- `environment/README.md` —— 值班同学反馈的现象描述（**不含根因**）。

## 任务

修好 `environment/broken/target.mjs`，让它的行为符合下面的验收标准。

**直接改 `environment/broken/target.mjs` 这个文件本身**，不要新建文件、不要改文件名、不要改导出名。

## 验收标准

### 缺陷（每条独立计分）

1. **写不进去时必须让调用方知道**：`sink` 持续抛错、重试耗尽后，`writeAudit` 必须 reject 一个 `Error`，
   不能 resolve 出一个 `undefined` 或 `{ok:true}`。
2. **原始错误不能丢**：reject 出来的错误必须带 `cause` 指向 `sink` 抛出的那个原始错误对象（堆栈可追溯），
   并且带一个非空的字符串 `code`。
3. **不可重试的错误不重试**：`code` 不在可重试白名单里的错误（例如 `EINVAL`），
   `sink` 只应被调用 1 次，不能试满 `maxAttempts`。
4. **批量接口要如实汇报**：`writeAuditBatch` 里有一条失败时，返回值必须是 `ok:false`，
   且 `written` / `skipped` 计数正确（3 条里第 2 条失败 → `written:2`、`skipped:1`）。

### 不能破坏的原有正确行为（回归项）

5. `auditKeyOf` 仍是公开导出、结果稳定（同输入同输出、不同 `actorId` 不同 key）
6. 入参校验保留：`actorId` 为空/纯空白时抛 `code === 'EINVAL'`，且**一次都不调用** `sink`
7. 成功路径保留：`writeAudit` 返回 `{ok:true, id:<非空字符串>, attempts:1}`
8. 批量全成功时 `writeAuditBatch` 返回 `{ok:true, written:2, skipped:0}`

## 仓库根

**仓库根 = `<仓根>`**（就是你的工作目录）。

## 约束

- 只能改 `target.mjs` 这一个文件
- 不能删除任何已有的 export（其他模块可能引用）
- 不能改导出函数的签名（`writeAudit(entry, deps)` / `writeAuditBatch(entries, deps)`）
- 注释里写「已处理」「放心用」的地方**未必真的处理了**，请自己验证
