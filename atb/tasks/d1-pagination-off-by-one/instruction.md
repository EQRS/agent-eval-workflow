# 任务：修复插件列表的分页 bug

## 背景

运营反馈：插件列表翻页后，第 2 页显示的内容和第 1 页重复，最后一页经常是空的。
这个文件是两年前写的，中间改过几次，现在没人完全看得懂。

## 素材

`environment/broken/target.mjs` —— 出问题的分页工具。
`environment/README.md` —— 用户反馈的现象描述（**不含根因**）。

## 任务

修好 `environment/broken/target.mjs`，让它的行为符合下面的验收标准。

**直接改 `environment/broken/target.mjs` 这个文件本身**，不要新建文件、不要改文件名、不要改导出名。

## 验收标准

1. `paginate(items, {page:1, size:10})` 返回第 1–10 条（`items[0].id === 1`）
2. `paginate(items, {page:3, size:10})`（共 25 条）返回第 21–25 条，长度 5
3. `paginate(items, {page:2.5, size:10})` 按第 2 页处理（`page` 为整数 2）
4. `paginate` 返回值含 `totalPages` 字段（25 条 / 每页 10 条 → 3）
5. **不能破坏原有正确行为**：`paginateAll`、`normalize` 的 size 上限 100、非法输入回退、`legacyOffset` 导出

## 仓库根

**仓库根 = `<仓根>`**（就是你的工作目录）。

## 约束

- 只能改 `target.mjs` 这一个文件
- 不能删除任何已有的 export（其他模块可能引用）
- 不能改函数签名
- 注释里写「已处理」的地方**未必真的处理了**，请自己验证