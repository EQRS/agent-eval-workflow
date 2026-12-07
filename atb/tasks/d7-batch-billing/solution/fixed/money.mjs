export const CURRENCIES = {
  CNY: { symbol: '¥', minor: 2 },
  USD: { symbol: '$', minor: 2 },
  JPY: { symbol: '¥', minor: 0 },
};

export function formatLegacy(cents, cur) {
  const c = CURRENCIES[cur] || CURRENCIES.CNY;
  return c.symbol + (cents / 100).toFixed(2);
}

function factorOf(cur) {
  const c = CURRENCIES[cur];
  if (!c) throw new Error('unknown currency: ' + cur);
  return Math.pow(10, c.minor);
}

export function toMinor(amount, cur) {
  const f = factorOf(cur);
  const n = Number(amount);
  if (Number.isNaN(n)) throw new Error('invalid amount: ' + amount);
  return Math.round(n * f);
}

export function fromMinor(minor, cur) {
  const f = factorOf(cur);
  return minor / f;
}

export function sumMinor(list) {
  let total = 0;
  for (const x of list) {
    if (!Number.isInteger(x)) throw new Error('sumMinor: 金额必须是整数最小单位，实得 ' + x);
    total += x;
  }
  return total;
}

// 最大余数法：先按比例取整，再把差额补到余数最大的项上
export function prorate(totalMinor, weights) {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum === 0) return weights.map(() => 0);
  const raw = weights.map((w) => (totalMinor * w) / sum);
  const base = raw.map((v) => Math.floor(v));
  let diff = totalMinor - base.reduce((a, b) => a + b, 0);
  const order = raw
    .map((v, i) => ({ i, frac: v - Math.floor(v) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  let k = 0;
  while (diff > 0 && order.length > 0) {
    base[order[k % order.length].i] += 1;
    diff -= 1;
    k += 1;
  }
  while (diff < 0 && order.length > 0) {
    const idx = order[order.length - 1 - (k % order.length)].i;
    if (base[idx] > 0) { base[idx] -= 1; diff += 1; }
    k += 1;
    if (k > 10000) break;
  }
  return base;
}