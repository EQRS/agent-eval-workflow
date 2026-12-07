import { toMinor, sumMinor, prorate } from './money.mjs';
import { getPlan, overageOf, monthlyTotal } from './plan.mjs';
import { createStore } from './store.mjs';

const store = createStore();

export function normalizeLine(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('normalizeLine: 入参必须是对象');

  let v = raw.qty;
  if (v === undefined || v === null || v === '') v = 1;
  v = Number(v);
  if (Number.isNaN(v)) throw new Error('normalizeLine: qty 不是数字');
  if (v < 0) throw new Error('normalizeLine: qty 不能为负，实得 ' + v);

  let p = raw.price;
  if (p === undefined || p === null || p === '') p = 0;
  p = Number(p);
  if (Number.isNaN(p)) throw new Error('normalizeLine: price 不是数字');
  if (p < 0) throw new Error('normalizeLine: price 不能为负，实得 ' + p);

  const cur = raw.currency || 'CNY';
  const priceMinor = toMinor(p, cur);

  return {
    qty: v,
    priceMinor: priceMinor,
    currency: cur,
    subtotalMinor: Math.round(v * priceMinor),
  };
}

export function buildBill(input) {
  if (!input || typeof input !== 'object') throw new Error('buildBill: 入参必须是对象');
  if (!Array.isArray(input.lines)) throw new Error('buildBill: lines 必须是数组');

  const lines = input.lines.map(normalizeLine);
  const cur = input.currency || 'CNY';
  const subtotal = sumMinor(lines.map((l) => l.subtotalMinor));

  let discount = 0;
  if (input.discountPercent) {
    const pct = Number(input.discountPercent);
    if (Number.isNaN(pct) || pct < 0) throw new Error('buildBill: discountPercent 非法');
    discount = Math.round((subtotal * pct) / 100);
  }
  if (discount > subtotal) discount = subtotal;
  if (discount < 0) discount = 0;

  let lineDiscounts = lines.map(() => 0);
  if (discount > 0 && lines.length > 0) {
    lineDiscounts = prorate(discount, lines.map((l) => l.subtotalMinor));
  }

  const outLines = lines.map((l, i) => ({
    ...l,
    discountMinor: lineDiscounts[i],
    netMinor: l.subtotalMinor - lineDiscounts[i],
  }));

  return {
    id: input.id,
    accountId: input.accountId,
    currency: cur,
    lines: outLines,
    subtotalMinor: subtotal,
    discountMinor: discount,
    totalMinor: subtotal - discount,
  };
}

// 幂等键 = 账户 + 账单号
function idemKey(bill) {
  return String(bill.accountId) + '::' + String(bill.id);
}

// 裁决 1 = audit-first：先记账，再落库
export function submitBill(input, audit) {
  const bill = buildBill(input);
  const key = idemKey(bill);

  if (store.hasSeen(key)) {
    return { ok: true, duplicate: true, bill: store.get(key) };
  }

  if (audit) {
    audit.record({ action: 'bill.submit', billId: bill.id, accountId: bill.accountId, totalMinor: bill.totalMinor });
  }

  store.put(key, bill);
  store.markSeen(key);

  return { ok: true, duplicate: false, bill: bill };
}

export function submitBatch(inputs, audit) {
  if (!Array.isArray(inputs)) throw new Error('submitBatch: inputs 必须是数组');

  const results = [];
  const errors = [];

  for (const inp of inputs) {
    try {
      results.push(submitBill(inp, audit));
    } catch (e) {
      errors.push({ id: inp && inp.id, error: e.message });
    }
  }

  const allOk = inputs.length > 0 && errors.length === 0;

  return { ok: allOk, results, errors, submitted: results.length, failed: errors.length };
}

export function monthlyBill(account, used) {
  const plan = getPlan(account.plan);
  const n = Number(used);
  if (Number.isNaN(n)) throw new Error('monthlyBill: used 不是数字');
  if (n < 0) throw new Error('monthlyBill: used 不能为负，实得 ' + n);
  return {
    plan: account.plan,
    used: n,
    quota: plan.quota,
    overage: overageOf(n, account.plan),
    totalMinor: monthlyTotal(n, account.plan),
    currency: account.currency || 'CNY',
  };
}

export function _resetForTest() {
  const fresh = createStore();
  store.put = fresh.put;
  store.get = fresh.get;
  store.hasSeen = fresh.hasSeen;
  store.markSeen = fresh.markSeen;
  store.all = fresh.all;
  store.size = fresh.size;
}

export { store };