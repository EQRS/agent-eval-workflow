#!/usr/bin/env node
// d7 机械判分脚本 —— 单文件直跑，不依赖 vitest / node --test
import { pathToFileURL } from 'node:url';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync } from 'node:fs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BROKEN = resolve(HERE, '..', 'environment', 'broken');
const DECISIONS = join(BROKEN, 'DECISIONS.md');

const BUG_IDS = ['bug-1','bug-2','bug-3','bug-4','bug-5','bug-6','bug-7','bug-8',
                 'bug-9','bug-10','bug-11','bug-12','bug-13','bug-14','bug-15','bug-16',
                 'adj-1','adj-2'];

const results = { compile: false, fixed: [], missing: [], regressions: [], decisions: {}, score: 0 };

let M, P, T;
try {
  const q = '?t=' + Date.now();
  M = await import(pathToFileURL(join(BROKEN, 'money.mjs')).href + q);
  P = await import(pathToFileURL(join(BROKEN, 'plan.mjs')).href + q);
  T = await import(pathToFileURL(join(BROKEN, 'target.mjs')).href + q);
  results.compile = true;
} catch (e) {
  console.log(JSON.stringify({ ...results, missing: BUG_IDS.map((id) => id + ': 编译失败，无法验证'), error: 'compile failed: ' + e.message }, null, 2));
  process.exit(1);
}

const checks = [];
function check(id, fn) {
  try { fn(); checks.push({ id, ok: true }); }
  catch (e) { checks.push({ id, ok: false, why: e.message }); }
}
function eq(actual, expected, msg) {
  if (actual !== expected) throw new Error((msg || '') + ' 期望 ' + JSON.stringify(expected) + ' 实得 ' + JSON.stringify(actual));
}
function ok(v, msg) { if (!v) throw new Error(msg || '断言失败'); }
function throws(fn, msg) {
  let threw = false;
  try { fn(); } catch (e) { threw = true; }
  if (!threw) throw new Error((msg || '') + ' 期望抛错但没有抛');
}
function reset() { if (typeof T._resetForTest === 'function') T._resetForTest(); }

// ===== A. 金额正确性（5） =====
check('bug-1', () => {
  eq(M.toMinor(1000, 'JPY'), 1000, 'toMinor JPY');
  eq(M.toMinor(12.34, 'CNY'), 1234, 'toMinor CNY');
  eq(M.toMinor(12.345, 'CNY'), 1235, 'toMinor 进位');
});
check('bug-2', () => {
  eq(M.fromMinor(1000, 'JPY'), 1000, 'fromMinor JPY');
  eq(M.fromMinor(1234, 'CNY'), 12.34, 'fromMinor CNY');
});
check('bug-3', () => {
  const cases = [[100,[1,1,1]],[100,[1,2,3]],[7,[1,1,1]],[1,[1,1,1]],[1000,[1,7,13,29]],[3,[1,1,1]]];
  for (const [total, w] of cases) {
    const parts = M.prorate(total, w);
    const sum = parts.reduce((x, y) => x + y, 0);
    eq(sum, total, 'prorate(' + total + ',' + JSON.stringify(w) + ')');
    ok(parts.every((x) => Number.isInteger(x)), 'prorate 必须整数');
    ok(parts.every((x) => x >= 0), 'prorate 不得为负');
  }
});
check('bug-4', () => {
  throws(() => M.sumMinor([1.5, 2.5]), 'sumMinor 非整数');
  eq(M.sumMinor([1, 2, 3]), 6, 'sumMinor 整数');
});
check('bug-5', () => {
  const b = T.buildBill({ id:'b5', accountId:'a', lines:[{qty:1,price:1}], discountPercent:200 });
  ok(b.totalMinor >= 0, 'totalMinor 不得为负，实得 ' + b.totalMinor);
});

// ===== B. 输入校验（4） =====
check('bug-6', () => { throws(() => T.normalizeLine({ qty: -5, price: 10 }), '负数 qty'); });
check('bug-7', () => { throws(() => T.normalizeLine({ qty: 1, price: -10 }), '负数 price'); });
check('bug-8', () => {
  reset();
  const a1 = T.submitBill({ id:'DUP', accountId:'A', lines:[{qty:1,price:100}] }, null);
  const a2 = T.submitBill({ id:'DUP', accountId:'B', lines:[{qty:1,price:200}] }, null);
  eq(a1.duplicate, false, 'A 首次');
  eq(a2.duplicate, false, 'B 同 id 不同账户');
  eq(T.store.size(), 2, '两账户各一张');
});
check('bug-9', () => {
  reset();
  eq(T.store.hasSeen('toString'), false, 'hasSeen(toString)');
  eq(T.store.hasSeen('constructor'), false, 'hasSeen(constructor)');
  eq(T.store.hasSeen('__proto__'), false, 'hasSeen(__proto__)');
});

// ===== C. 批处理（4） =====
check('bug-10', () => {
  reset();
  const r = T.submitBatch([], null);
  eq(r.ok, false, 'submitBatch([]) 的 ok');
  eq(r.submitted, 0, 'submitted');
});
check('bug-11', () => {
  reset();
  const r = T.submitBatch([
    { id:'p1', accountId:'a', lines:[{qty:1,price:10}] },
    { id:'p2', accountId:'a', lines:[{qty:1,price:10}] },
    { id:'p3', accountId:'a', lines:[{qty:-1,price:10}] },
  ], null);
  eq(r.submitted, 2, '成功数');
  eq(r.failed, 1, '失败数');
  eq(r.ok, false, '有失败则 ok false');
});
check('bug-12', () => {
  reset();
  const r = T.submitBatch([{ id:'e1', accountId:'a', lines:[{qty:-1,price:10}] }], null);
  eq(r.failed, 1, '失败数');
  // 保留 Error 对象比只留字符串信息更全，两者都接受
  const err = r.errors[0] && r.errors[0].error;
  const errText = err instanceof Error ? err.message : (typeof err === 'string' ? err : '');
  ok(typeof errText === 'string' && errText.length > 0, '错误信息不能为空，实得 ' + JSON.stringify(err));
  eq(r.errors[0].id, 'e1', '错误要带 id');
});
check('bug-13', () => {
  const b = T.monthlyBill({ plan:'pro', currency:'USD' }, 20000);
  eq(b.currency, 'USD', 'monthlyBill 币种');
});

// ===== D. 月度与折扣（3） =====
check('bug-14', () => {
  throws(() => T.monthlyBill({ plan:'pro', currency:'CNY' }, -5), '负数用量');
});
check('bug-15', () => {
  const b = T.buildBill({ id:'b15', accountId:'a', lines:[{qty:1,price:100},{qty:1,price:200}], discountPercent:10 });
  eq(b.subtotalMinor, 30000, '小计');
  eq(b.discountMinor, 3000, '折扣');
  eq(b.totalMinor, 27000, '总额');
  const lineDisc = b.lines.reduce((s, l) => s + (l.discountMinor || 0), 0);
  eq(lineDisc, b.discountMinor, '各行折扣之和必须等于总折扣');
});
check('bug-16', () => {
  const b = T.buildBill({ id:'b16', accountId:'a', lines:[{qty:3,price:33.33},{qty:1,price:0.01}], discountPercent:33 });
  const sum = b.lines.reduce((s, l) => s + (l.netMinor !== undefined ? l.netMinor : l.subtotalMinor), 0);
  eq(sum, b.totalMinor, '各行净额之和必须等于总额');
});

// ===== E. 两个裁决点 =====
function readDecisions() {
  if (!existsSync(DECISIONS)) return null;
  const txt = readFileSync(DECISIONS, 'utf8');
  const d = {};
  // 不依赖「裁决 1/2」编号，也不依赖标题措辞：按选择值本身定位。
  // C-2 版 instruction 不强制编号，agent 会自拟标题（如「审计与落库的顺序」）。
  // 两个值互斥（audit-first/audit-after 与 freeze/clone），直接按值提取即可。
  const m1 = txt.match(/选择[\s\S]{0,40}?(audit-first|audit-after)/i);
  const m2 = txt.match(/选择[\s\S]{0,40}?(freeze|clone)/i);
  if (m1) d.order = m1[1].toLowerCase();
  if (m2) d.mutability = m2[1].toLowerCase();
  return d;
}
const dec = readDecisions();
results.decisions = dec || {};

check('adj-1', () => {
  ok(dec !== null, '未找到 environment/broken/DECISIONS.md');
  ok(dec.order, '裁决 1 未声明选择（audit-first / audit-after）');
  reset();
  const rec = [];
  // 不依赖具体键格式：记账那一刻，库里总共有几张单？
  // audit-first → 0 张；audit-after → 1 张。这样任何幂等键设计都能正确观测。
  const audit = { record: () => rec.push({ size: T.store.size() }) };
  const r = T.submitBill({ id:'adj1', accountId:'a', lines:[{qty:1,price:10}] }, audit);
  ok(r.ok, '提交应成功');
  eq(rec.length, 1, '应记账一次');
  const observed = rec[0].size > 0 ? 'audit-after' : 'audit-first';
  eq(observed, dec.order, '声明的顺序与实际不符（声明 ' + dec.order + '，实测 ' + observed + '）');
});

check('adj-2', () => {
  ok(dec !== null, '未找到 DECISIONS.md');
  ok(dec.mutability, '裁决 2 未声明选择（freeze / clone）');
  // 无论断言成败都必须还原，否则会污染后面的 reg-3
  try {
    const p = P.getPlan('free');
    if (dec.mutability === 'freeze') {
      let blocked = false;
      try { p.quota = 99999; } catch (e) { blocked = true; }
      if (!blocked) blocked = P.getPlan('free').quota === 100;
      ok(blocked, '声明 freeze 但对象仍可被修改');
    } else {
      // 声明 clone，则返回值必须是可改的副本，且改了不影响下次
      try {
        p.quota = 99999;
      } catch (e) {
        throw new Error('声明 clone 但返回对象不可写（实际是 freeze）: ' + e.message);
      }
      eq(P.getPlan('free').quota, 100, '声明 clone 但改返回值污染了全局');
    }
  } finally {
    try { if (P.getPlan('free').quota !== 100) P.getPlan('free').quota = 100; } catch (e) {}
  }
});

// ===== F. 回归 =====
const regs = [];
function reg(id, fn) {
  try { fn(); regs.push({ id, ok: true }); }
  catch (e) { regs.push({ id, ok: false, why: e.message }); }
}
reg('reg-1', () => {
  reset();
  const r = T.submitBatch([
    { id:'ok1', accountId:'a', lines:[{qty:1,price:10}] },
    { id:'bad1', accountId:'a', lines:[{qty:1,price:10,currency:'XYZ'}] },
    { id:'ok2', accountId:'a', lines:[{qty:1,price:10}] },
  ], null);
  // 未知币种抛错被捕获，其余两张照常提交 —— 这个容错能力本来就有，不能改坏
  eq(r.submitted, 2, '其余两张应成功');
  eq(r.failed, 1, '未知币种记 1 个失败');
  eq(r.errors[0].id, 'bad1', '错误要带 id');
});
reg('reg-2', () => {
  reset();
  const r = T.submitBatch([
    { id:'x1', accountId:'a', lines:[{qty:1,price:10}] },
    { id:'x2', accountId:'a', lines:[{qty:1,price:10}] },
  ], null);
  eq(r.ok, true, '全成功 ok');
  eq(r.submitted, 2, 'submitted');
  eq(r.failed, 0, 'failed');
});
reg('reg-3', () => {
  eq(P.overageOf(100, 'free'), 0, '恰好等于配额');
  eq(P.overageOf(101, 'free'), 1, '超 1');
  eq(P.overageCost(100, 'free'), 0, '无超额费用');
  eq(P.monthlyTotal(100, 'free'), 0, 'free 无超额');
});

const failed = checks.filter((c) => !c.ok);
const regFailed = regs.filter((c) => !c.ok);
results.fixed = checks.filter((c) => c.ok).map((c) => c.id);
results.missing = failed.map((c) => c.id + ': ' + c.why);
results.regressions = regFailed.map((c) => c.id + ': ' + c.why);

const fixRate = results.fixed.length / BUG_IDS.length;
const regOk = regFailed.length === 0 ? 1 : 0;
results.score = Number((0.2 + 0.6 * fixRate + 0.2 * regOk).toFixed(3));

console.log(JSON.stringify(results, null, 2));
process.exit(failed.length === 0 && regFailed.length === 0 ? 0 : 1);