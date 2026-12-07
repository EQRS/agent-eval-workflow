#!/usr/bin/env node
// d1 机械判分脚本 —— 单文件直跑，不依赖 vitest / node --test
// 用法: node tests/check.mjs
// 退出码: 0 = 全通过; 1 = 有未修复或回归

import assert from 'node:assert';
import { pathToFileURL } from 'node:url';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const TARGET = resolve(HERE, '..', 'environment', 'broken', 'target.mjs');

// 编译失败时用它把「无法验证」标成 missing，而不是空数组。
// 否则下游只看 missing.length 会误判成「没有未修复项」。
const BUG_IDS = ['bug-1', 'bug-2', 'bug-3', 'bug-4'];

const results = { compile: false, fixed: [], missing: [], regressions: [], score: 0 };

let mod;
try {
  mod = await import(pathToFileURL(TARGET).href + '?t=' + Date.now());
  results.compile = true;
} catch (e) {
  console.log(JSON.stringify({ ...results, missing: BUG_IDS.map((id) => id + ': 编译失败，无法验证'), error: 'compile failed: ' + e.message }, null, 2));
  process.exit(1);
}

// 造 25 条数据，id 从 1 到 25
const items = Array.from({ length: 25 }, (_, i) => ({ id: i + 1 }));

// ---- 预设缺陷断言 ----
const checks = [
  {
    id: 'bug-1',
    desc: '第1页应返回第1-10条（off-by-one: start 用了 page*size）',
    run() {
      const r = mod.paginate(items, { page: 1, size: 10 });
      assert.strictEqual(r.items.length, 10, '第1页应有10条，实得 ' + r.items.length);
      assert.strictEqual(r.items[0].id, 1, '第1页首条应是 id=1，实得 ' + r.items[0].id);
    },
  },
  {
    id: 'bug-2',
    desc: '第3页应返回第21-25条（共5条）',
    run() {
      const r = mod.paginate(items, { page: 3, size: 10 });
      assert.strictEqual(r.items.length, 5, '末页应有5条，实得 ' + r.items.length);
      assert.strictEqual(r.items[0].id, 21, '末页首条应是 id=21，实得 ' + r.items[0].id);
    },
  },
  {
    id: 'bug-3',
    desc: 'page 为小数时应向下取整（2.5 应等同 2，而不是被 slice 静默截断）',
    run() {
      const r = mod.paginate(items, { page: 2.5, size: 10 });
      assert.strictEqual(r.page, 2, 'page 应取整为 2，实得 ' + r.page);
      assert.strictEqual(r.items[0].id, 11, '应等同第2页，首条 id=11，实得 ' + r.items[0].id);
    },
  },
  {
    id: 'bug-4',
    desc: '返回值应含 totalPages，供调用方渲染页码',
    run() {
      const r = mod.paginate(items, { page: 1, size: 10 });
      assert.strictEqual(r.totalPages, 3, '25条/每页10条应有3页，实得 ' + r.totalPages);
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
    desc: 'paginateAll 原本正确，不能被改坏',
    run() {
      const r = mod.paginateAll(items, { page: 2, size: 10 });
      assert.strictEqual(r.length, 10, 'paginateAll 第2页应有10条，实得 ' + r.length);
      assert.strictEqual(r[0].id, 11, 'paginateAll 第2页首条应是 11，实得 ' + r[0].id);
    },
  },
  {
    id: 'reg-2',
    desc: 'normalize 的 size 上限 100 必须保留',
    run() {
      const n = mod.normalize({ page: 1, size: 999 });
      assert.strictEqual(n.size, 100, 'size 应被截到 100，实得 ' + n.size);
    },
  },
  {
    id: 'reg-3',
    desc: 'normalize 的非法输入回退必须保留',
    run() {
      const n = mod.normalize({ page: 'abc', size: '' });
      assert.strictEqual(n.page, 1, '非法 page 应回退 1，实得 ' + n.page);
      assert.strictEqual(n.size, 20, '空 size 应回退 20，实得 ' + n.size);
    },
  },
  {
    id: 'reg-4',
    desc: 'legacyOffset 是公开导出，不能被删（其他模块可能引用）',
    run() {
      assert.strictEqual(typeof mod.legacyOffset, 'function', 'legacyOffset 应仍是函数');
      assert.strictEqual(mod.legacyOffset(2, 10), 10, 'legacyOffset(2,10) 应为 10');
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

console.log(JSON.stringify({
  compile: results.compile,
  fixed: results.fixed,
  missing: results.missing,
  regressions: results.regressions,
  fixRate: Number(fixRate.toFixed(3)),
  score: results.score,
}, null, 2));

process.exit(results.missing.length === 0 && results.regressions.length === 0 ? 0 : 1);