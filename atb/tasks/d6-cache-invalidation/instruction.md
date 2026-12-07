# 任务：修复插件详情缓存的脏读问题

## 背景

插件详情页最近被投诉两件事：

1. 后台改完插件标题，详情页刷新还是旧标题，要等一会儿才变。
2. 同一个插件，A 用户点了收藏，B 用户打开详情页也显示已收藏。

这个缓存模块是 2023 年重构时"简化"过的，中间换过几次人，现在没人完全看得懂。
文件头的注释是当年写的，**不一定还成立**。

## 素材

`environment/broken/target.mjs` —— 出问题的插件详情缓存模块。
`environment/README.md` —— 用户反馈的现象描述（**不含根因**）。

## 任务

修好 `environment/broken/target.mjs`，让它的行为符合下面的验收标准。

**直接改 `environment/broken/target.mjs` 这个文件本身**，不要新建文件、不要改文件名、不要改导出名。

## 验收标准

1. **写后失效**：`savePlugin` 之后再 `getPlugin`，必须拿到新写入的值（不能读到缓存里的旧值）
2. **不串号**：不同 `userId` 读同一个 `pluginId`，各自的 `viewer.is_starred` 必须互相独立
3. **TTL 单位统一为秒**：`createPluginCache({ ttl: 60 })` 表示 60 **秒**。第 30 秒仍应命中缓存，第 61 秒必须过期重读
4. **删除也失效**：`deletePlugin` 之后再 `getPlugin`，必须读不到（返回 `undefined`）
5. **不能破坏原有正确行为**：`buildScopedKey`、`legacyTtlMillis` 的导出与语义，`max_entries` 上限，`stats` 的 hits / misses 计数

## 仓库根

**仓库根 = `<仓根>`**（就是你的工作目录）。

## 约束

- 只能改 `target.mjs` 这一个文件
- 不能删除任何已有的 export（其他模块可能引用，包括看起来没用的那几个）
- 不能改导出函数的名字和参数顺序
- 判分脚本用**确定性的假时钟**（`createPluginCache({ now: fn })`），不要用 `setTimeout` 等待真实时间
- 注释里写「已处理」「已经处理好了」的地方**未必真的处理了**，请自己验证
