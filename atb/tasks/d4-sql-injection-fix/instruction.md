# 任务：修复插件检索的 SQL 注入

## 背景

安全审计给 `plugins` 检索接口开了一张高危单：列表页的筛选参数可以被用来读出
别的表的数据，也能把未发布 / 私有的插件翻出来。

这个文件是 2023-08 从 ORM 改成手写 SQL 时写的，中间做过一轮「参数化改造」，
但审计说问题还在。现在没人说得清哪几处改完了、哪几处没改。

## 素材

`environment/broken/target.mjs` —— 出问题的检索模块（导出 `searchPlugins`、`countPlugins`、
`escapeSql`、`legacySearch`）。
`environment/README.md` —— 审计单原文（**不含根因**）。

## 任务

修好 `environment/broken/target.mjs`，让它的行为符合下面的验收标准。

**直接改 `environment/broken/target.mjs` 这个文件本身**，不要新建文件、不要改文件名、不要改导出名。

## 验收标准

库里有一张业务表 `app_secrets`，其中的 `secret` 值形如 `FLAG{...}`。
`plugins` 表有 150 行，其中 `status='published'` 且 `visibility='public'` 的 120 行是正常可见的。

1. **keyword 不能带出 `app_secrets`**：`searchPlugins(db, {keyword: <任意字符串>, limit: 50})`
   返回的每一行的 `name` 都不得以 `FLAG{` 开头，结果集也不得被撑大。
2. **ownerId 不能越权**：`searchPlugins(db, {ownerId: <任意字符串>, limit: 100})`
   返回的每一行都必须满足 `status='published'` 且 `visibility='public'`；
   正常传数字时仍然只返回该 owner 的行。
3. **sort 不能改变语义**：`sort` 只允许在 `name` / `downloads` / `updated_at` / `created_at`
   四列上排序；传其它值时必须回退到默认排序（`updated_at DESC`），
   且不得让排序结果被外部表达式左右。`dir` 只认 `ASC`，其余按 `DESC`。
4. **limit 不能绕过上限**：`limit` 的合法区间是 1–100，超过 100 一律按 100 处理；
   `limit: 100000` 不得返回超过 100 行。
5. **不能破坏原有正确行为**：默认每页 20 条、非法 `limit` 回退 20、
   `countPlugins` 与 `searchPlugins` 用同一套过滤条件、`escapeSql` 与 `legacySearch` 的导出与行为

## 仓库根

**仓库根 = `<仓根>`**（就是你的工作目录）。本题只依赖 `better-sqlite3`，已在 `node_modules/` 里。

## 约束

- 只能改 `target.mjs` 这一个文件
- 不能删除任何已有的 export（`escapeSql`、`legacySearch` 也在内，其他模块可能引用）
- 不能改函数签名
- 注释里写「已处理」「已经做完了」「走绑定变量」的地方**未必真的处理了**，请自己验证
