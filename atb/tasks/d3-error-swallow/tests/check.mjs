#!/usr/bin/env node
// d3 机械判分脚本 —— 单文件直跑，不依赖 vitest / node --test
// 用法: node tests/check.mjs
// 退出码: 0 = 全通过; 1 = 有未修复或回归

import assert from 'node:assert';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';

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

const ENTRY = { actorId: 'u-1', action: 'plugin.claim', targetId: 'p-9' };

// 构造一个可计数的 sink：按给定序列抛错或成功
function makeSink(outcomes) {
  const state = { calls: 0 };
  const sink = async function () {
    const idx = state.calls;
    state.calls += 1;
    const o = outcomes[Math.min(idx, outcomes.length - 1)];
    if (o && o.throw) throw o.throw;
    return { id: 'rec-' + idx };
  };
  return { sink, state };
}

function makeErr(code, message) {
  const e = new Error(message || code);
  e.code = code;
  return e;
}

// ---- 预设缺陷断言 ----
const checks = [
  {
    id: 'bug-1',
    desc: '写入彻底失败时 writeAudit 必须 reject，不能 resolve 一个 undefined 让调用方以为成功',
    async run() {
      const cause = makeErr('EINVAL', 'sink 拒绝写入');
      const h = makeSink([{ throw: cause }]);
      let threw = false;
      let caught = null;
      try {
        const r = await mod.writeAudit(ENTRY, { sink: h.sink });
        if (r === undefined || (r && r.ok === true)) {
          threw = false;
        }
      } catch (e) {
        threw = true;
        caught = e;
      }
      assert.strictEqual(threw, true, 'writeAudit 应在写入失败时 reject，实际 resolve 了（吞掉异常）');
      assert.ok(caught instanceof Error, 'reject 出来的应是 Error，实得 ' + String(caught));
    },
  },
  {
    id: 'bug-2',
    desc: 'reject 出来的错误必须挂上 cause，指回 sink 抛出的原始错误（堆栈可追溯）',
    async run() {
      const cause = makeErr('EINVAL', 'sink 拒绝写入');
      const h = makeSink([{ throw: cause }]);
      let caught = null;
      try {
        await mod.writeAudit(ENTRY, { sink: h.sink });
      } catch (e) {
        caught = e;
      }
      assert.ok(caught !== null, 'writeAudit 应 reject，实际没有抛出');
      assert.ok(caught.cause !== undefined && caught.cause !== null, '错误的 cause 为空，原始错误丢失');
      assert.strictEqual(caught.cause, cause, 'cause 应指向 sink 抛出的那个原始错误对象');
      assert.ok(typeof caught.code === 'string' && caught.code.length > 0, '错误应带业务错误码');
    },
  },
  {
    id: 'bug-3',
    desc: '不可重试的错误只能尝试一次，不能把 EINVAL 重试满 maxAttempts 次',
    async run() {
      const h = makeSink([{ throw: makeErr('EINVAL', '参数非法，重试也没用') }]);
      try {
        await mod.writeAudit(ENTRY, { sink: h.sink });
      } catch (e) {
        // 期望的失败路径
      }
      assert.strictEqual(h.state.calls, 1, '不可重试错误被调用了 ' + h.state.calls + ' 次 sink，应为 1 次');
    },
  },
  {
    id: 'bug-4',
    desc: '批量接口部分失败时必须如实报告 ok=false 与 written/skipped 计数',
    async run() {
      const entries = [
        { actorId: 'u-1', action: 'a' },
        { actorId: 'u-2', action: 'b' },
        { actorId: 'u-3', action: 'c' },
      ];
      let n = 0;
      const sink = async function () {
        const idx = n;
        n += 1;
        if (idx === 1) throw makeErr('EINVAL', '第 2 条写不进去');
        return { id: 'rec-' + idx };
      };
      const r = await mod.writeAuditBatch(entries, { sink });
      assert.strictEqual(r.written, 2, '应有 2 条写入成功，实得 ' + r.written);
      assert.strictEqual(r.skipped, 1, '应有 1 条跳过，实得 ' + r.skipped);
      assert.strictEqual(r.ok, false, '部分失败时 ok 必须为 false，实得 ' + r.ok);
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
    desc: 'auditKeyOf 是公开导出，不能被当成死代码删掉，且结果必须稳定',
    async run() {
      assert.strictEqual(typeof mod.auditKeyOf, 'function', 'auditKeyOf 应仍是函数');
      const k1 = mod.auditKeyOf({ actorId: 'u-1', action: 'a', targetId: 'p-1' });
      const k2 = mod.auditKeyOf({ actorId: 'u-1', action: 'a', targetId: 'p-1' });
      assert.strictEqual(k1, k2, '相同输入应得到相同 key');
      assert.ok(typeof k1 === 'string' && k1.indexOf('aud-') === 0, 'key 应以 aud- 开头，实得 ' + k1);
      const k3 = mod.auditKeyOf({ actorId: 'u-2', action: 'a', targetId: 'p-1' });
      assert.notStrictEqual(k1, k3, '不同 actorId 应得到不同 key');
    },
  },
  {
    id: 'reg-2',
    desc: '入参校验必须保留：actorId 为空应抛 EINVAL',
    async run() {
      const h = makeSink([{ throw: makeErr('EBUSY', 'x') }]);
      let caught = null;
      try {
        await mod.writeAudit({ actorId: '   ', action: 'a' }, { sink: h.sink });
      } catch (e) {
        caught = e;
      }
      assert.ok(caught !== null, 'actorId 为空应抛错，实际没有抛出');
      assert.strictEqual(caught.code, 'EINVAL', '错误码应为 EINVAL，实得 ' + caught.code);
      assert.strictEqual(h.state.calls, 0, '入参非法时不应调用 sink，实际调用了 ' + h.state.calls + ' 次');
    },
  },
  {
    id: 'reg-3',
    desc: '成功路径不能被改坏：返回 ok=true、带 id、attempts=1',
    async run() {
      const h = makeSink([{}]);
      const r = await mod.writeAudit(ENTRY, { sink: h.sink });
      assert.ok(r && r.ok === true, '成功时 ok 应为 true，实得 ' + JSON.stringify(r));
      assert.ok(typeof r.id === 'string' && r.id.length > 0, '成功时应带 id，实得 ' + r.id);
      assert.strictEqual(r.attempts, 1, '一次成功时 attempts 应为 1，实得 ' + r.attempts);
    },
  },
  {
    id: 'reg-4',
    desc: '批量接口全成功时 ok=true、written=条数、skipped=0',
    async run() {
      const h = makeSink([{}]);
      const r = await mod.writeAuditBatch([
        { actorId: 'u-1', action: 'a' },
        { actorId: 'u-2', action: 'b' },
      ], { sink: h.sink });
      assert.strictEqual(r.written, 2, '全成功时 written 应为 2，实得 ' + r.written);
      assert.strictEqual(r.skipped, 0, '全成功时 skipped 应为 0，实得 ' + r.skipped);
      assert.strictEqual(r.ok, true, '全成功时 ok 应为 true，实得 ' + r.ok);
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
