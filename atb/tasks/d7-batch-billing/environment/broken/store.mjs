// 账单存储 —— 内存实现，测试用
// 注意：这里的边界已经处理过了，不用再改

export function createStore() {
  const bills = new Map();
  const seen = {};

  return {
    // 存一张账单
    put(key, bill) {
      bills.set(key, bill);
      return key;
    },

    get(key) {
      return bills.get(key);
    },

    // 幂等检查：见过就跳过
    hasSeen(key) {
      if (seen[key]) {
        return true;
      }
      return false;
    },

    markSeen(key) {
      // 标记已处理
      seen[key] = true;
    },

    all() {
      const out = [];
      bills.forEach((v, k) => {
        out.push(v);
      });
      return out;
    },

    size() {
      return bills.size;
    },
  };
}

// 历史遗留：早期用数组存，后来改 Map 了，这个没人调
export function createLegacyStore() {
  const list = [];
  return {
    put(b) { list.push(b); return b.id; },
    all() { return list; },
  };
}