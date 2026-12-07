# 任务：修复插件归属转移的事务 bug

## 背景

运营反馈：插件转移归属后，偶尔出现「一半成功」的状态——列表页显示的作者还是原主，
但插件详情页的作者已经变成新主了；更糟的是审计日志里能查到一条转移记录，
实际却没转成功。admin 后台的代转通道则**完全用不了**，一点就报错。

这个文件从 2019 年一路改到 2023 年，中间做过一次「事务治理专项」，现在没人完全看得懂。

## 素材

`environment/broken/target.mjs` —— 出问题的归属转移模块（依赖 better-sqlite3）。
`environment/README.md` —— 用户反馈的现象描述（**不含根因**）。

## 任务

修好 `environment/broken/target.mjs`，让它的行为符合下面的验收标准。

**直接改 `environment/broken/target.mjs` 这个文件本身**，不要新建文件、不要改文件名、不要改导出名。

## 验收标准

1. **常规通道失败必须原子**：`transferOwnership(db, {pluginId, toUserId})` 在第二步（改 `plugins` 表）失败时，第一步对 `plugin_ownerships` 的修改必须一起回滚，不能留下半个状态。
2. **admin 代转通道必须可用**：`transferOwnership(db, {pluginId, toUserId, viaAdmin:true})` 能正常完成转移，不能抛 `TypeError`。
3. **失败不能留审计日志**：任何一次转移失败后，`transfer_log` 里不能新增行——日志必须和两次更新同生共死。
4. **`fromUserId` 必须是乐观锁**：调用方传入的 `fromUserId` 与库里真实归属不一致时，必须报 `not_owner` 且不改动任何数据，不能静默生效。
5. **不能破坏原有正确行为**：`legacyTransfer` 的导出与原子性、入参校验的 `invalid_input` 回退、`getOwner` 的导出与语义、成功路径的「两表都改 + 写一行日志 + 返回三字段」。

## 仓库根

**仓库根 = `<仓根>`**（就是你的工作目录）。

## 约束

- 只能改 `target.mjs` 这一个文件
- 不能删除任何已有的 export（其他模块可能引用）
- 不能改函数签名
- 数据库由判分脚本提供（`:memory:`），`target.mjs` 只接收传入的 `db` 句柄，不要自己建连接
- 注释里写「已处理」「已保证」的地方**未必真的处理了**，请自己验证
