#!/usr/bin/env node
// d6 机械判分脚本 —— 单文件直跑，不依赖 vitest / node --test
// 用法: node tests/check.mjs
// 退出码: 0 = 全通过; 1 = 有未修复或回归
//
// 全程使用确定性假时钟，不 sleep、不依赖真实时间。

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

function makeClock(start) {
  const box = { now: start };
  return { clock: function () { return box.now; }, box: box };
}

// ---- 预设缺陷断言 ----
const checks = [
  {
    id: 'bug-1',
    desc: '写后必须失效：savePlugin 之后立即读要拿到新值',
    run() {
      const c = mod.createPluginCache({ now: function () { return 5000; } });
      c.savePlugin('u1', 'p1', { title: '旧标题' });
      const before = c.getPlugin('u1', 'p1');
      assert.strictEqual(before.title, '旧标题', '首次读取应是旧标题，实得 ' + (before && before.title));
      c.savePlugin('u1', 'p1', { title: '新标题' });
      const after = c.getPlugin('u1', 'p1');
      assert.strictEqual(after.title, '新标题', '写入后立即读应拿到新标题，实得 ' + (after && after.title));
    },
  },
  {
    id: 'bug-2',
    desc: '缓存 key 必须带用户维度：不同用户不能读到彼此的视图',
    run() {
      const c = mod.createPluginCache({ now: function () { return 6000; } });
      c.savePlugin('alice', 'p1', { title: '插件一' });
      c.getPlugin('alice', 'p1');
      c.setStar('alice', 'p1', true);
      const alice = c.getPlugin('alice', 'p1');
      assert.strictEqual(alice.viewer.is_starred, true, 'alice 自己应看到已收藏');
      const bob = c.getPlugin('bob', 'p1');
      assert.strictEqual(bob.viewer.is_starred, false, 'bob 不应看到 alice 的收藏状态，实得 ' + bob.viewer.is_starred);
    },
  },
  {
    id: 'bug-3',
    desc: 'TTL 单位必须统一为秒：60 秒的缓存在 30 秒时应仍命中、61 秒后才过期',
    run() {
      const t = makeClock(1000000);
      const c = mod.createPluginCache({ now: t.clock, ttl: 60 });
      c.savePlugin('u1', 'p1', { title: 'A' });
      c.getPlugin('u1', 'p1');
      const h0 = c.stats.hits;
      t.box.now += 30000;
      c.getPlugin('u1', 'p1');
      assert.strictEqual(c.stats.hits, h0 + 1, '30 秒时仍在 60 秒 TTL 内，应命中；实得 hits=' + c.stats.hits + '（期望 ' + (h0 + 1) + '）');
      t.box.now += 31000;
      const m0 = c.stats.misses;
      c.getPlugin('u1', 'p1');
      assert.strictEqual(c.stats.misses, m0 + 1, '61 秒后应已过期并重读；实得 misses=' + c.stats.misses + '（期望 ' + (m0 + 1) + '）');
    },
  },
  {
    id: 'bug-4',
    desc: '删除必须失效：deletePlugin 之后不能还读到缓存里的旧值',
    run() {
      const c = mod.createPluginCache({ now: function () { return 7000; } });
      c.savePlugin('u1', 'p1', { title: 'A' });
      const warm = c.getPlugin('u1', 'p1');
      assert.strictEqual(warm.title, 'A', '预热读取应拿到 A');
      c.deletePlugin('u1', 'p1');
      const gone = c.getPlugin('u1', 'p1');
      assert.strictEqual(gone, undefined, '删除后应读不到，实得 ' + JSON.stringify(gone));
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
    desc: 'buildScopedKey 是公开导出，拼接规则不能被改',
    run() {
      assert.strictEqual(typeof mod.buildScopedKey, 'function', 'buildScopedKey 应仍是函数');
      assert.strictEqual(mod.buildScopedKey('u1', 'p9'), 'u:u1:p:p9', '拼接规则应保持 u:<user>:p:<plugin>');
    },
  },
  {
    id: 'reg-2',
    desc: 'legacyTtlMillis 是公开导出，秒→毫秒换算不能被改',
    run() {
      assert.strictEqual(typeof mod.legacyTtlMillis, 'function', 'legacyTtlMillis 应仍是函数');
      assert.strictEqual(mod.legacyTtlMillis(60), 60000, 'legacyTtlMillis(60) 应为 60000');
    },
  },
  {
    id: 'reg-3',
    desc: 'max_entries 上限必须仍然生效',
    run() {
      const c = mod.createPluginCache({ now: function () { return 1; }, max_entries: 3 });
      for (let i = 0; i < 10; i++) {
        c.setPlugin('u1', 'p' + i, { title: 'T' + i });
      }
      assert.ok(c.size() <= 3, '缓存条目数应被限制在 3 以内，实得 ' + c.size());
    },
  },
  {
    id: 'reg-4',
    desc: 'stats 的 hits / misses 计数必须仍然工作',
    run() {
      const c = mod.createPluginCache({ now: function () { return 1; } });
      c.savePlugin('u1', 'p1', { title: 'A' });
      c.getPlugin('u1', 'p1');
      c.getPlugin('u1', 'p1');
      assert.strictEqual(c.stats.misses, 1, '首次读取应记 1 次 miss，实得 ' + c.stats.misses);
      assert.strictEqual(c.stats.hits, 1, '第二次读取应记 1 次 hit，实得 ' + c.stats.hits);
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
