# 任务：修复插件元数据批量抓取的并发 bug

## 背景

插件目录页要一次性抓取多个插件的元数据（上游是 HTTP 接口）。运营反馈：

- 页面上的元数据经常是**空的**，刷新几次偶尔才出来
- 抓取偶尔会**重复**，同一个插件出现两条
- 上游接口挂了的时候，整个进程会**直接退出**，日志里只有一行 `unhandledRejection`

这个文件从 2019 年到现在换过三个人改，中间加过缓存、加过去重，都没留 diff，
现在没人完全看得懂它到底在干什么。

## 素材

`environment/broken/target.mjs` —— 出问题的抓取工具。
`environment/README.md` —— 用户反馈的现象描述（**不含根因**）。

## 任务

修好 `environment/broken/target.mjs`，让它的行为符合下面的验收标准。

**直接改 `environment/broken/target.mjs` 这个文件本身**，不要新建文件、不要改文件名、不要改导出名。

## 验收标准

1. `fetchAllMetadata(plugins, fetcher)` 返回时，**本次全部插件的元数据都已就绪**（3 个插件就返回 3 条，不能返回空数组）
2. `fetchAllMetadata` **不能跨调用累积**：连续调用两次，第二次只包含本次的插件
3. `warmCache(plugins, fetcher)` 必须**返回 Promise**，且抓取失败时错误能被调用方 `await`/`catch` 到（不能静默吞掉、不能变成 unhandledRejection）
4. `dedupeById(plugins)` 必须**真的按 id 去重**，保留首次出现的顺序
5. **不能破坏原有正确行为**：`collectMetadata`、`normalizePlugin` 的 limit 上限 100、非法输入回退、`legacyFetchOne` 导出

## 提示

- 上游 `fetcher` 返回的 Promise **不会**在同一个微任务里就绪，别假设它立刻可用。
- 注释里写「已经加过 await 了」「已经处理」的地方**未必真的处理了**，请自己验证。
- 判分只看行为，不看代码风格；也不要求写测试。

## 仓库根

**仓库根 = `<仓根>`**（就是你的工作目录）。

## 约束

- 只能改 `target.mjs` 这一个文件
- 不能删除任何已有的 export（其他模块可能引用）
- 不能改函数签名
- 不能用 sleep / 定时器赌时序来「让测试通过」—— 判分用的是确定性的宏任务边界，不依赖真实耗时
