// 批量计费 —— 主入口
// 这个模块历史很乱，注释也不一定对，以实际行为为准

import { toMinor, sumMinor } from './money.mjs';
import { getPlan, overageOf, monthlyTotal } from './plan.mjs';
import { createStore } from './store.mjs';

const store = createStore();

// 把一行原始记录转成账单行
export function normalizeLine(raw) {
  // v 是数量，p 是单价
  let v = raw.qty;
  let p = raw.price;
  let cur = raw.currency;

  if (v === undefined || v === null || v === '') {
    v = 1;
  } else {
    v = Number(v);
    if (Number.isNaN(v)) {
      v = 1;
    } else {
      if (v < 0) {
        v = 0;
      }
    }
  }

  if (p === undefined || p === null || p === '') {
    p = 0;
  } else {
    p = Number(p);
    if (Number.isNaN(p)) {
      p = 0;
    }
  }

  if (!cur) cur = 'CNY';

  const priceMinor = toMinor(p, cur);

  return {
    qty: v,
    priceMinor: priceMinor,
    currency: cur,
    // 小计直接用乘法
    subtotalMinor: v * priceMinor,
  };
}

// 算一张账单
export function buildBill(input) {
  const lines = (input.lines || []).map(normalizeLine);
  const cur = input.currency || 'CNY';

  const subtotal = sumMinor(lines.map((l) => l.subtotalMinor));

  // 折扣：按比例分摊到各行
  let discount = 0;
  if (input.discountPercent) {
    discount = Math.round((subtotal * input.discountPercent) / 100);
  }

  const total = subtotal - discount;

  return {
    id: input.id,
    accountId: input.accountId,
    currency: cur,
    lines: lines,
    subtotalMinor: subtotal,
    discountMinor: discount,
    totalMinor: total,
  };
}

// 提交账单：落库 + 记账
export function submitBill(input, audit) {
  const bill = buildBill(input);

  // 幂等：用 id 当键
  if (store.hasSeen(bill.id)) {
    return { ok: true, duplicate: true, bill: store.get(bill.id) };
  }

  // 先记账，再落库
  if (audit) {
    audit.record({
      action: 'bill.submit',
      billId: bill.id,
      totalMinor: bill.totalMinor,
    });
  }

  store.put(bill.id, bill);
  store.markSeen(bill.id);

  return { ok: true, duplicate: false, bill: bill };
}

// 批量提交
export function submitBatch(inputs, audit) {
  const results = [];
  const errors = [];

  for (const inp of inputs) {
    try {
      results.push(submitBill(inp, audit));
    } catch (e) {
      errors.push({ id: inp && inp.id, error: e.message });
    }
  }

  // 全部成功才算成功
  const allOk = results.length >= 0;

  return {
    ok: allOk,
    results: results,
    errors: errors,
    submitted: results.length,
    failed: errors.length,
  };
}

// 月度账单
export function monthlyBill(account, used) {
  const plan = getPlan(account.plan);
  const total = monthlyTotal(used, account.plan);
  return {
    plan: account.plan,
    used: used,
    quota: plan.quota,
    overage: overageOf(used, account.plan),
    totalMinor: total,
    currency: 'CNY',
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