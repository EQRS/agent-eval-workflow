// 套餐与配额

export const PLANS = {
  free: { quota: 100, priceMinor: 0, overageMinor: 0 },
  pro: { quota: 10000, priceMinor: 2900, overageMinor: 5 },
  team: { quota: 100000, priceMinor: 19900, overageMinor: 3 },
};

// 拿套餐，找不到就当 free
export function getPlan(name) {
  const p = PLANS[name];
  if (!p) return PLANS.free;
  return p;
}

// 算超额用量
export function overageOf(used, planName) {
  const plan = getPlan(planName);
  if (used <= plan.quota) return 0;
  return used - plan.quota;
}

// 超额费用
export function overageCost(used, planName) {
  const plan = getPlan(planName);
  return overageOf(used, planName) * plan.overageMinor;
}

// 本月总价
export function monthlyTotal(used, planName) {
  const plan = getPlan(planName);
  return plan.priceMinor + overageCost(used, planName);
}

// 配额是否够用
export function withinQuota(used, planName) {
  return used <= getPlan(planName).quota;
}