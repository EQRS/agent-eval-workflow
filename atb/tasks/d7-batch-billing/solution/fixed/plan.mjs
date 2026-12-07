const PLANS = {
  free: Object.freeze({ quota: 100, priceMinor: 0, overageMinor: 0 }),
  pro: Object.freeze({ quota: 10000, priceMinor: 2900, overageMinor: 5 }),
  team: Object.freeze({ quota: 100000, priceMinor: 19900, overageMinor: 3 }),
};

// 裁决 2 = freeze：返回冻结对象，改不动
export function getPlan(name) {
  return PLANS[name] || PLANS.free;
}

export function overageOf(used, planName) {
  const plan = getPlan(planName);
  if (used <= plan.quota) return 0;
  return used - plan.quota;
}

export function overageCost(used, planName) {
  const plan = getPlan(planName);
  return overageOf(used, planName) * plan.overageMinor;
}

export function monthlyTotal(used, planName) {
  const plan = getPlan(planName);
  return plan.priceMinor + overageCost(used, planName);
}

export function withinQuota(used, planName) {
  return used <= getPlan(planName).quota;
}