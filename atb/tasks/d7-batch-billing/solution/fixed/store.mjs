export function createStore() {
  const bills = new Map();
  // 用 Map 存幂等标记，避免原型链污染
  const seen = new Map();

  return {
    put(key, bill) {
      if (key === undefined || key === null || key === '') {
        throw new Error('store.put: key 不能为空');
      }
      bills.set(key, bill);
      return key;
    },

    get(key) {
      return bills.get(key);
    },

    hasSeen(key) {
      return seen.has(key);
    },

    markSeen(key) {
      seen.set(key, true);
    },

    all() {
      const out = [];
      bills.forEach((v) => out.push(v));
      return out;
    },

    size() {
      return bills.size;
    },
  };
}

export function createLegacyStore() {
  const list = [];
  return {
    put(b) { list.push(b); return b.id; },
    all() { return list; },
  };
}