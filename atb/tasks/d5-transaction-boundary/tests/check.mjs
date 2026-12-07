#!/usr/bin/env node
// d5 机械判分脚本 —— 单文件直跑，不依赖 vitest / node --test
// 用法: node tests/check.mjs
// 退出码: 0 = 全通过; 1 = 有未修复或回归

import assert from "node:assert";
import { pathToFileURL } from "node:url";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const HERE = dirname(fileURLToPath(import.meta.url));
const TARGET = resolve(HERE, "..", "environment", "broken", "target.mjs");

// 编译失败时用它把「无法验证」标成 missing，而不是空数组。
// 否则下游只看 missing.length 会误判成「没有未修复项」。
const BUG_IDS = ['bug-1', 'bug-2', 'bug-3', 'bug-4'];

const results = { compile: false, fixed: [], missing: [], regressions: [], score: 0 };

let mod;
try {
  mod = await import(pathToFileURL(TARGET).href + "?t=" + Date.now());
  results.compile = true;
} catch (e) {
  console.log(JSON.stringify({ ...results, missing: BUG_IDS.map((id) => id + ': 编译失败，无法验证'), error: "compile failed: " + e.message }, null, 2));
  process.exit(1);
}

// ---- 每次断言都用全新的 :memory: 库，互不污染 ----
function freshDb() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.exec(
    "CREATE TABLE plugins (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, updated_at INTEGER NOT NULL);" +
      "CREATE TABLE plugin_ownerships (plugin_id TEXT PRIMARY KEY, user_id TEXT NOT NULL);" +
      "CREATE TABLE transfer_log (id INTEGER PRIMARY KEY AUTOINCREMENT, plugin_id TEXT," +
      " from_user_id TEXT, to_user_id TEXT, at INTEGER);",
  );
  return db;
}

function seed(db, pid, owner, withPluginRow) {
  db.prepare("INSERT INTO plugin_ownerships (plugin_id, user_id) VALUES (?,?)").run(pid, owner);
  if (withPluginRow) {
    db.prepare("INSERT INTO plugins (id, owner_id, updated_at) VALUES (?,?,?)").run(pid, owner, 1);
  }
}

function ownerIn(db, pid) {
  const r = db.prepare("SELECT user_id FROM plugin_ownerships WHERE plugin_id = ?").get(pid);
  return r ? r.user_id : null;
}

function ownerOf(db, pid) {
  const r = db.prepare("SELECT owner_id FROM plugins WHERE id = ?").get(pid);
  return r ? r.owner_id : null;
}

function logCount(db) {
  return db.prepare("SELECT COUNT(*) c FROM transfer_log").get().c;
}

function expectThrow(fn) {
  try {
    fn();
  } catch (e) {
    return e;
  }
  throw new Error("应当抛错，但没有抛");
}

// ---- 预设缺陷断言 ----
const checks = [
  {
    id: "bug-1",
    desc: "常规通道：第二步失败时第一步必须一起回滚（不能留半个状态）",
    run() {
      const db = freshDb();
      // 归属表有行，plugins 主表没有行 -> 第二步 UPDATE 必然 changes=0
      seed(db, "p1", "u1", false);
      const e = expectThrow(() =>
        mod.transferOwnership(db, { pluginId: "p1", toUserId: "u2" }),
      );
      assert.strictEqual(e.message, "not_found", "应报 not_found，实得 " + e.message);
      assert.strictEqual(ownerIn(db, "p1"), "u1", "归属表必须回滚到 u1，实得 " + ownerIn(db, "p1"));
    },
  },
  {
    id: "bug-2",
    desc: "admin 代转通道：正常调用必须真的转移成功（不能抛 TypeError）",
    run() {
      const db = freshDb();
      seed(db, "p1", "u1", true);
      mod.transferOwnership(db, { pluginId: "p1", toUserId: "u2", viaAdmin: true });
      assert.strictEqual(ownerIn(db, "p1"), "u2", "归属表应改为 u2，实得 " + ownerIn(db, "p1"));
      assert.strictEqual(ownerOf(db, "p1"), "u2", "plugins.owner_id 应改为 u2，实得 " + ownerOf(db, "p1"));
    },
  },
  {
    id: "bug-3",
    desc: "转移失败时不能留下审计日志（日志必须和两步更新同生共死）",
    run() {
      const db = freshDb();
      seed(db, "p1", "u1", false);
      expectThrow(() => mod.transferOwnership(db, { pluginId: "p1", toUserId: "u2" }));
      assert.strictEqual(logCount(db), 0, "失败后 transfer_log 应为 0 行，实得 " + logCount(db));
    },
  },
  {
    id: "bug-4",
    desc: "fromUserId 与库里真实归属不一致时必须是乐观锁失败，不能静默生效",
    run() {
      const db = freshDb();
      seed(db, "p1", "u1", true);
      const e = expectThrow(() =>
        mod.transferOwnership(db, { pluginId: "p1", toUserId: "u2", fromUserId: "u9" }),
      );
      assert.strictEqual(e.message, "not_owner", "应报 not_owner，实得 " + e.message);
      assert.strictEqual(ownerIn(db, "p1"), "u1", "归属表不应被改动，实得 " + ownerIn(db, "p1"));
      assert.strictEqual(ownerOf(db, "p1"), "u1", "plugins.owner_id 不应被改动，实得 " + ownerOf(db, "p1"));
    },
  },
];

for (const c of checks) {
  try {
    c.run();
    results.fixed.push(c.id);
  } catch (e) {
    results.missing.push(c.id + ": " + e.message);
  }
}

// ---- 回归断言：原本正确的行为不能被弄坏 ----
const regressions = [
  {
    id: "reg-1",
    desc: "legacyTransfer 是公开导出，必须保留且仍然原子",
    run() {
      assert.strictEqual(typeof mod.legacyTransfer, "function", "legacyTransfer 应仍是函数");
      const db = freshDb();
      seed(db, "p1", "u1", true);
      const r = mod.legacyTransfer(db, { pluginId: "p1", fromUserId: "u1", toUserId: "u2" });
      assert.strictEqual(r.toUserId, "u2", "返回值 toUserId 应为 u2");
      assert.strictEqual(ownerIn(db, "p1"), "u2", "归属表应改为 u2");
      // 失败路径仍必须原子
      const db2 = freshDb();
      seed(db2, "p2", "u1", false);
      expectThrow(() =>
        mod.legacyTransfer(db2, { pluginId: "p2", fromUserId: "u1", toUserId: "u2" }),
      );
      assert.strictEqual(ownerIn(db2, "p2"), "u1", "legacyTransfer 失败后归属表必须回滚");
    },
  },
  {
    id: "reg-2",
    desc: "入参校验必须保留，非法输入报 invalid_input",
    run() {
      const db = freshDb();
      seed(db, "p1", "u1", true);
      const bad = [
        null,
        "p1",
        { pluginId: "", toUserId: "u2" },
        { pluginId: "p1" },
        { pluginId: "p1", toUserId: "u2", fromUserId: 123 },
        { pluginId: "p1", toUserId: "u2", viaAdmin: "yes" },
      ];
      for (const b of bad) {
        const e = expectThrow(() => mod.transferOwnership(db, b));
        assert.strictEqual(
          e.message,
          "invalid_input",
          "非法入参 " + JSON.stringify(b) + " 应报 invalid_input，实得 " + e.message,
        );
      }
      assert.strictEqual(ownerIn(db, "p1"), "u1", "非法入参不应改动数据");
    },
  },
  {
    id: "reg-3",
    desc: "getOwner 是公开导出，存在返回归属、不存在返回 null",
    run() {
      assert.strictEqual(typeof mod.getOwner, "function", "getOwner 应仍是函数");
      const db = freshDb();
      seed(db, "p1", "u1", true);
      assert.strictEqual(mod.getOwner(db, "p1"), "u1", "getOwner(p1) 应为 u1");
      assert.strictEqual(mod.getOwner(db, "nope"), null, "getOwner(不存在的) 应为 null");
    },
  },
  {
    id: "reg-4",
    desc: "成功路径：两张表都更新 + 写一行日志 + 返回三字段",
    run() {
      const db = freshDb();
      seed(db, "p1", "u1", true);
      const r = mod.transferOwnership(db, { pluginId: "p1", toUserId: "u2" });
      assert.strictEqual(ownerIn(db, "p1"), "u2", "归属表应改为 u2");
      assert.strictEqual(ownerOf(db, "p1"), "u2", "plugins.owner_id 应改为 u2");
      assert.strictEqual(logCount(db), 1, "成功应写 1 行日志，实得 " + logCount(db));
      assert.strictEqual(r.pluginId, "p1", "返回 pluginId 应为 p1");
      assert.strictEqual(r.fromUserId, "u1", "返回 fromUserId 应为 u1");
      assert.strictEqual(r.toUserId, "u2", "返回 toUserId 应为 u2");
    },
  },
];

for (const c of regressions) {
  try {
    c.run();
  } catch (e) {
    results.regressions.push(c.id + ": " + e.message);
  }
}

// ---- 计分：0.2 编译 + 0.6 修复率 + 0.2 无回归 ----
const total = checks.length;
const fixedCount = results.fixed.length;
const fixRate = fixedCount / total;
const regCount = results.regressions.length;
const regTotal = regressions.length;
const regOk = regCount === 0 ? 1 : Math.max(0, 1 - regCount / regTotal);
results.score = Number((0.2 + 0.6 * fixRate + 0.2 * regOk).toFixed(3));

console.log(
  JSON.stringify(
    {
      compile: results.compile,
      fixed: results.fixed,
      missing: results.missing,
      regressions: results.regressions,
      fixRate: Number(fixRate.toFixed(3)),
      score: results.score,
    },
    null,
    2,
  ),
);

process.exit(results.missing.length === 0 && results.regressions.length === 0 ? 0 : 1);
