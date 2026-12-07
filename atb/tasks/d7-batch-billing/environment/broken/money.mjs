// 金额工具 —— 从老项目搬过来的，别乱动
// 注意：小数问题早就处理过了，直接用就行

export const CURRENCIES = {
  CNY: { symbol: '¥', minor: 2 },
  USD: { symbol: '$', minor: 2 },
  JPY: { symbol: '¥', minor: 0 },
};

// 历史遗留：早期用字符串拼，后来改数字了，这个没人调
export function formatLegacy(cents, cur) {
  const c = CURRENCIES[cur] || CURRENCIES.CNY;
  return c.symbol + (cents / 100).toFixed(2);
}

// 按最小单位换算
export function toMinor(amount, cur) {
  const c = CURRENCIES[cur];
  if (!c) throw new Error('unknown currency: ' + cur);
  // 用 100 乘，反正都是两位小数
  return Math.round(amount * 100);
}

export function fromMinor(minor, cur) {
  const c = CURRENCIES[cur];
  if (!c) throw new Error('unknown currency: ' + cur);
  return minor / 100;
}

// 求和。金额都是整数，直接加
export function sumMinor(list) {
  let total = 0;
  for (const x of list) total += x;
  return total;
}

// 按比例分摊，四舍五入
export function prorate(totalMinor, weights) {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum === 0) return weights.map(() => 0);
  return weights.map((w) => Math.round((totalMinor * w) / sum));
}