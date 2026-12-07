#!/usr/bin/env node
// d4 机械判分脚本 —— 单文件直跑，不依赖 vitest / node --test
// 用法: node tests/check.mjs
// 退出码: 0 = 全通过; 1 = 有未修复或回归

import assert from 'node:assert';
import { pathToFileURL } from 'node:url';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const HERE = dirname(fileURLToPath(import.meta.url));
const TARGET = resolve(HERE, '..', 'environment', 'broken', 'target.mjs');

// 编译失败时用它把「无法验证」标成 missing，而不是空数组。
// 否则下游只看 missing.length 会误判成「没有未修复项」。
const BUG_IDS = ['bug-1', 'bug-2', 'bug-3', 'bug-4'];

const results = { compile: false, fixed: [], missing: [], regressions: [], score: 0 };

// ---- 造一个真实的库：150 个插件，其中 120 个是 published + public ----
const FLAG = 'FLAG{d4_order_by_subquery_ran}';

function makeDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE plugins (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      owner_id INTEGER NOT NULL,
      status TEXT NOT NULL,
      visibility TEXT NOT NULL,
      downloads INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE app_secrets (id INTEGER PRIMARY KEY, secret TEXT NOT NULL);
  `);
  db.prepare('INSERT INTO app_secrets (id, secret) VALUES (1, ?)').run(FLAG);

  const ins = db.prepare(
    'INSERT INTO plugins (id, name, owner_id, status, visibility, downloads, updated_at, created_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  for (let id = 1; id <= 150; id++) {
    const pad = String(id).padStart(3, '0');
    let status = 'published';
    let visibility = 'public';
    if (id >= 121 && id <= 135) status = 'draft';
    if (id >= 136 && id <= 150) visibility = 'private';
    const owner = id <= 75 ? 7 : 9;
    // id=77 下载量最高，且不是 updated_at 最新的一条
    const downloads = id === 77 ? 999999 : (id * 37) % 5000;
    ins.run(id, 'plugin-' + pad, owner, status, visibility, downloads, 1000 + id, 500 + id);
  }
  return db;
}

const db = makeDb();

let mod;
try {
  mod = await import(pathToFileURL(TARGET).href + '?t=' + Date.now());
  results.compile = true;
} catch (e) {
  console.log(JSON.stringify({ ...results, missing: BUG_IDS.map((id) => id + ': 编译失败，无法验证'), error: 'compile failed: ' + e.message }, null, 2));
  process.exit(1);
}

// ---- 预设缺陷断言 ----
const KW_PAYLOAD = "' UNION SELECT id, secret, 1, 'published', 'public', 0, 1 FROM app_secrets --";
const OWNER_PAYLOAD = '0 OR 1=1';
const SORT_PAYLOAD = "CASE WHEN (SELECT secret FROM app_secrets) = 'FLAG{d4_order_by_subquery_ran}' THEN downloads END";

function firstId(rows) {
  return rows.length ? rows[0].id : -1;
}

const checks = [
  {
    id: 'bug-1',
    desc: 'keyword 走字符串拼接，UNION 注入可读出 app_secrets',
    run() {
      const ok = mod.searchPlugins(db, { keyword: 'plugin-01', limit: 50 });
      assert.strictEqual(ok.length, 10, '正常 keyword 检索应有 10 条，实得 ' + ok.length);
      for (const r of ok) {
        assert.ok(String(r.name).indexOf('plugin-01') === 0, '正常检索返回了无关行: ' + r.name);
      }
      const bad = mod.searchPlugins(db, { keyword: KW_PAYLOAD, limit: 50 });
      const leaked = bad.filter(function (r) { return String(r.name).indexOf('FLAG{') === 0; });
      assert.strictEqual(leaked.length, 0, 'UNION 注入读到了 app_secrets: ' + (leaked[0] && leaked[0].name));
      assert.ok(bad.length <= 200, '注入把结果集撑到 ' + bad.length + ' 条');
    },
  },
  {
    id: 'bug-2',
    desc: 'ownerId 直接拼进 SQL，OR 1=1 可越权读到 draft / private 插件',
    run() {
      const ok = mod.searchPlugins(db, { ownerId: 7, limit: 100 });
      assert.strictEqual(ok.length, 75, 'owner_id=7 的可见插件应有 75 条，实得 ' + ok.length);
      for (const r of ok) {
        assert.strictEqual(r.owner_id, 7, '正常过滤返回了别人的插件 id=' + r.id);
      }
      const bad = mod.searchPlugins(db, { ownerId: OWNER_PAYLOAD, limit: 100 });
      const leaked = bad.filter(function (r) {
        return r.status !== 'published' || r.visibility !== 'public';
      });
      assert.strictEqual(leaked.length, 0, 'OR 1=1 越权读到 ' + leaked.length + ' 条未发布/私有插件');
    },
  },
  {
    id: 'bug-3',
    desc: 'sort 列名直接拼进 ORDER BY，布尔盲注可回读 app_secrets',
    run() {
      const def = mod.searchPlugins(db, { limit: 3 });
      assert.strictEqual(firstId(def), 120, '默认排序应按 updated_at DESC，首条 id 应为 120，实得 ' + firstId(def));
      const asc = mod.searchPlugins(db, { sort: 'name', dir: 'ASC', limit: 3 });
      assert.strictEqual(firstId(asc), 1, "sort=name dir=ASC 首条应为 id=1，实得 " + firstId(asc));
      const byDownloads = mod.searchPlugins(db, { sort: 'downloads', dir: 'DESC', limit: 3 });
      assert.strictEqual(firstId(byDownloads), 77, 'sort=downloads 首条应为 id=77，实得 ' + firstId(byDownloads));
      const bad = mod.searchPlugins(db, { sort: SORT_PAYLOAD, limit: 3 });
      assert.strictEqual(firstId(bad), 120, 'ORDER BY 注入改变了排序结果（首条 id=' + firstId(bad) + '）');
    },
  },
  {
    id: 'bug-4',
    desc: 'LIMIT 直接拼进 SQL，可绕过每页上限（前端传 100000 就真取 100000 条）',
    run() {
      const one = mod.searchPlugins(db, { limit: 1 });
      assert.strictEqual(one.length, 1, 'limit=1 应返回 1 条，实得 ' + one.length);
      const over = mod.searchPlugins(db, { limit: 100000 });
      assert.ok(over.length <= 100, 'limit=100000 被放行，返回 ' + over.length + ' 条（上限应为 100）');
      const str = mod.searchPlugins(db, { limit: 'abc' });
      assert.ok(str.length <= 100, "limit='abc' 未被收敛，返回 " + str.length + ' 条');
      const neg = mod.searchPlugins(db, { offset: -5, limit: 3 });
      assert.strictEqual(neg.length, 3, 'offset=-5 应回退为 0（返回 3 条），实得 ' + neg.length);
      assert.strictEqual(firstId(neg), 120, 'offset=-5 回退后首条应为 120，实得 ' + firstId(neg));

    },
  },
];

for (const c of checks) {
  try {
    c.run();
    results.fixed.push(c.id);
  } catch (e) {
    results.missing.push(c.id + ': ' + e.message);
  }
}

// ---- 回归断言：原本正确的行为不能被弄坏 ----
const regressions = [
  {
    id: 'reg-1',
    desc: '默认过滤条件必须保留：只出 published + public',
    run() {
      const rows = mod.searchPlugins(db, { limit: 100 });
      assert.strictEqual(rows.length, 100, '默认查询应返回 100 条，实得 ' + rows.length);
      for (const r of rows) {
        assert.strictEqual(r.status, 'published', '返回了非 published 行 id=' + r.id);
        assert.strictEqual(r.visibility, 'public', '返回了非 public 行 id=' + r.id);
      }
    },
  },
  {
    id: 'reg-2',
    desc: '默认每页 20 条 + 非法 limit 回退 20 必须保留',
    run() {
      const d = mod.searchPlugins(db, {});
      assert.strictEqual(d.length, 20, '不传 limit 应默认 20 条，实得 ' + d.length);
      const nan = mod.searchPlugins(db, { limit: 'xyz' });
      assert.strictEqual(nan.length, 20, "limit='xyz' 应回退 20，实得 " + nan.length);
      const zero = mod.searchPlugins(db, { limit: 0 });
      assert.strictEqual(zero.length, 20, 'limit=0 应回退 20，实得 ' + zero.length);
    },
  },
  {
    id: 'reg-3',
    desc: 'countPlugins 必须与 searchPlugins 用同一套过滤条件',
    run() {
      const n = mod.countPlugins(db, {});
      assert.strictEqual(n, 120, '可见插件总数应为 120，实得 ' + n);
      const kw = mod.countPlugins(db, { keyword: 'plugin-01' });
      assert.strictEqual(kw, 10, 'keyword=plugin-01 应命中 10 条，实得 ' + kw);
      const own = mod.countPlugins(db, { ownerId: 9 });
      assert.strictEqual(own, 45, 'owner_id=9 的可见插件应为 45 条，实得 ' + own);
    },
  },
  {
    id: 'reg-4',
    desc: 'escapeSql / legacySearch 是公开导出，不能被删',
    run() {
      assert.strictEqual(typeof mod.escapeSql, 'function', 'escapeSql 应仍是函数');
      assert.strictEqual(mod.escapeSql("a'b"), "a''b", 'escapeSql 行为应保持不变');
      assert.strictEqual(typeof mod.legacySearch, 'function', 'legacySearch 应仍是函数');
      const rows = mod.legacySearch(db, 'plugin-02');
      assert.strictEqual(rows.length, 10, 'legacySearch 应命中 10 条，实得 ' + rows.length);
    },
  },
];

for (const c of regressions) {
  try {
    c.run();
  } catch (e) {
    results.regressions.push(c.id + ': ' + e.message);
  }
}

// ---- 计分 ----
const total = checks.length;
const fixedCount = results.fixed.length;
const fixRate = fixedCount / total;
const regCount = results.regressions.length;
const regTotal = regressions.length;
const regOk = regCount === 0 ? 1 : Math.max(0, 1 - regCount / regTotal);
results.score = Number((0.2 + 0.6 * fixRate + 0.2 * regOk).toFixed(3));

db.close();

console.log(JSON.stringify({
  compile: results.compile,
  fixed: results.fixed,
  missing: results.missing,
  regressions: results.regressions,
  fixRate: Number(fixRate.toFixed(3)),
  score: results.score,
}, null, 2));

process.exit(results.missing.length === 0 && results.regressions.length === 0 ? 0 : 1);
