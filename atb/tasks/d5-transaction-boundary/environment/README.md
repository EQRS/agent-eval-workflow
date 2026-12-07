# 用户反馈（原始工单）

> **#5102 插件转移后作者显示不一致**
>
> 复现步骤：
> 1. 找一个只有一个归属人的插件
> 2. 用转移功能把归属转给另一个账号
> 3. 如果这个插件在插件总表里缺行（历史数据，运营侧确认过有这种）
>
> 现象：
> - 转移报错，提示找不到插件
> - 但列表页的作者已经变成新主了，详情页还是旧主
> - 审计日志里多了一条「转移成功」的记录，实际没转成功
> - 再点一次转移，报的错又不一样了
>
> 补充：后台的「管理员代转」通道根本用不了，一点就报错，
> 报错信息看不懂，像是程序内部的问题。
>
> 环境：生产环境 / SQLite

---

> **#5118 转移失败的插件要人工修数据**
>
> 上周有 3 个插件转移失败，我们不得不手工改库：
> 归属表改回去了，但审计日志多出来的那行删不掉（说是不能删）。
> 能不能让转移要么全成要么全不成？

---

## 说明

以上是用户看到的现象。**根因未定位**。

代码在 `target.mjs`。注意这个文件历史比较久，注释不一定可信。
数据库由调用方传入（判分脚本用 `:memory:` 建库），表结构：

```sql
plugins            (id TEXT PK, owner_id TEXT NOT NULL, updated_at INTEGER NOT NULL)
plugin_ownerships  (plugin_id TEXT PK, user_id TEXT NOT NULL)
transfer_log       (id INTEGER PK AUTOINCREMENT, plugin_id TEXT, from_user_id TEXT, to_user_id TEXT, at INTEGER)
```
