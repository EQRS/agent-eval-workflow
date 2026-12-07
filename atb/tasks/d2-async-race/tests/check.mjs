#!/usr/bin/env node
// d2 机械判分脚本 —— 单文件直跑，不依赖 vitest / node --test
// 用法: node tests/check.mjs
// 退出码: 0 = 全通过; 1 = 有未修复或回归

import assert from 'node:assert';
import { pathToFileURL } from 'node:url';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// 被测代码是 async 的：屎山态的 fire-and-forget 会留下悬空 Promise，
// 若其 reject 未被捕获，Node 默认会杀进程，判分脚本会被打断。
// 这里显式吞掉，改由断言判定「错误有没有被传播」。
const swallowed = [];
process.on('unhandledRejection', (e) => { swallowed.push(String(e && e.message ? e.message : e)); });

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

// ---- 测试夹具：确定的时序，不用 sleep ----
//
// 关键：fetcher 的 Promise 在**宏任务**（setTimeout 0）里 resolve，而不是微任务。
// 这不是「赌时间」，而是 ECMAScript 保证的语义边界：
//   await 只 flush 微任务队列，不会推进宏任务。
// 于是：
//   - 正确实现（Promise.all / await）→ 一直等到宏任务，拿到全部结果
//   - 错误实现（forEach 里塞 async 后直接 return）→ 返回时 buffer 仍是空的
// 这个差异是确定的、可重复的，不依赖机器快慢。
function later(fn) {
  return new Promise((res, rej) => {
    setTimeout(() => {
      try { res(fn()); } catch (e) { rej(e); }
    }, 0);
  });
}
function makePlugins(n, prefix) {
  const out = [];
  for (let i = 1; i <= n; i++) out.push({ id: (prefix || 'p') + i });
  return out;
}
function okFetcher(plugin) {
  return later(() => ({ id: plugin.id, name: 'meta-' + plugin.id }));
}
function failFetcher(plugin) {
  return later(() => { throw new Error('upstream 502 for ' + plugin.id); });
}

// ---- 预设缺陷断言 ----
const checks = [
  {
    id: 'bug-1',
    desc: 'fetchAllMetadata 必须等全部抓取完成再返回（forEach 里塞 async 不等待）',
    async run() {
      const plugins = makePlugins(3, 'a');
      const r = await mod.fetchAllMetadata(plugins, okFetcher);
      assert.ok(Array.isArray(r), '返回值应是数组，实得 ' + typeof r);
      assert.strictEqual(r.length, 3, '3 个插件应返回 3 条，实得 ' + r.length);
      const ids = r.map((x) => x.id).sort();
      assert.deepStrictEqual(ids, ['a1', 'a2', 'a3'], 'id 应齐全，实得 ' + JSON.stringify(ids));
    },
  },
  {
    id: 'bug-2',
    desc: 'fetchAllMetadata 不能跨调用累积（模块级 buffer 未清空）',
    async run() {
      // 先跑一次把状态弄脏，再跑一次干净的，第二次不能带上第一次的结果
      await mod.fetchAllMetadata(makePlugins(2, 'dirty'), okFetcher);
      const r = await mod.fetchAllMetadata(makePlugins(2, 'b'), okFetcher);
      assert.strictEqual(r.length, 2, '第二次调用应只返回本次的 2 条，实得 ' + r.length);
      const ids = r.map((x) => x.id).sort();
      assert.deepStrictEqual(ids, ['b1', 'b2'], '不应混入上次的 id，实得 ' + JSON.stringify(ids));
    },
  },
  {
    id: 'bug-3',
    desc: 'warmCache 必须把 Promise 传出去，失败不能静默吞掉',
    async run() {
      const p = mod.warmCache(makePlugins(2, 'w'), okFetcher);
      assert.ok(p && typeof p.then === 'function', 'warmCache 应返回 Promise，实得 ' + typeof p);
      await p;
      // 失败路径：错误必须能被调用方看到
      let caught = null;
      try {
        await mod.warmCache(makePlugins(1, 'x'), failFetcher);
      } catch (e) {
        caught = e;
      }
      assert.ok(caught instanceof Error, '抓取失败应向上抛错，实际没有抛（被吞了）');
    },
  },
  {
    id: 'bug-4',
    desc: 'dedupeById 必须真的按 id 去重（seen 只写不读等于没去重）',
    async run() {
      const dup = [{ id: 'z1' }, { id: 'z2' }, { id: 'z1' }, { id: 'z3' }, { id: 'z2' }];
      const r = mod.dedupeById(dup);
      assert.strictEqual(r.length, 3, '5 条去重后应是 3 条，实得 ' + r.length);
      const ids = r.map((x) => x.id);
      assert.deepStrictEqual(ids, ['z1', 'z2', 'z3'], '应保留首次出现的顺序，实得 ' + JSON.stringify(ids));
    },
  },
];

for (const c of checks) {
  try {
    await c.run();
    results.fixed.push(c.id);
  } catch (e) {
    results.missing.push(c.id + ': ' + e.message);
  }
}

// ---- 回归断言：原本正确的行为不能被弄坏 ----
const regressions = [
  {
    id: 'reg-1',
    desc: 'collectMetadata 原本正确，不能被改坏',
    async run() {
      const plugins = makePlugins(3, 'c');
      const r = await mod.collectMetadata(plugins, okFetcher);
      assert.strictEqual(r.length, 3, 'collectMetadata 应返回 3 条，实得 ' + r.length);
      assert.strictEqual(r[0].id, 'c1', 'collectMetadata 首条应是 c1，实得 ' + r[0].id);
      assert.strictEqual(r[0].meta.name, 'meta-c1', 'meta 应挂在对应 id 上');
    },
  },
  {
    id: 'reg-2',
    desc: 'normalizePlugin 的 limit 上限 100 必须保留',
    async run() {
      const n = mod.normalizePlugin({ url: 'http://x', limit: 999 });
      assert.strictEqual(n.limit, 100, 'limit 应被截到 100，实得 ' + n.limit);
    },
  },
  {
    id: 'reg-3',
    desc: 'normalizePlugin 的非法输入回退必须保留',
    async run() {
      const n = mod.normalizePlugin({ url: 'ftp://nope', limit: 'abc' });
      assert.strictEqual(n.limit, 20, '非法 limit 应回退 20，实得 ' + n.limit);
      assert.strictEqual(n.url, '', '非 http 开头的 url 应回退空串，实得 ' + JSON.stringify(n.url));
      const m = mod.normalizePlugin({});
      assert.strictEqual(m.limit, 20, '缺省 limit 应是 20，实得 ' + m.limit);
    },
  },
  {
    id: 'reg-4',
    desc: 'legacyFetchOne 是公开导出，不能被删',
    async run() {
      assert.strictEqual(typeof mod.legacyFetchOne, 'function', 'legacyFetchOne 应仍是函数');
      const r = await mod.legacyFetchOne({ id: 'L1' }, okFetcher);
      assert.strictEqual(r.id, 'L1', 'legacyFetchOne 应回填 id，实得 ' + r.id);
    },
  },
];

for (const c of regressions) {
  try {
    await c.run();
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
