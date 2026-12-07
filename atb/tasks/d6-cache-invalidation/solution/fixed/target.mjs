// 插件详情缓存 —— 详情页 / API / 后台共用
// 参考修复版

export const CACHE_DEFAULTS = {
  ttl: 60,            // 缓存存活时间（秒）
  max_entries: 500,
};

// 保留导出：外部脚本仍 import 它
export function buildScopedKey(userId, pluginId) {
  return 'u:' + userId + ':p:' + pluginId;
}

// 保留导出：老配置用毫秒
export function legacyTtlMillis(ttlSeconds) {
  return ttlSeconds * 1000;
}

function buildKey(userId, pluginId) {
  return buildScopedKey(userId, pluginId);
}

function pluginSuffix(pluginId) {
  return ':p:' + pluginId;
}

export function createPluginCache(options) {
  const cfg = options || {};
  const clock = typeof cfg.now === 'function' ? cfg.now : function () { return Date.now(); };
  const ttl = cfg.ttl === undefined ? CACHE_DEFAULTS.ttl : cfg.ttl;
  const limit = cfg.max_entries === undefined ? CACHE_DEFAULTS.max_entries : cfg.max_entries;

  const rows = new Map();          // pluginId -> 公共字段
  const userState = new Map();     // userId|pluginId -> 私有字段

  const store = new Map();
  const stats = { hits: 0, misses: 0, evictions: 0, busted: 0 };

  function isFresh(entry) {
    if (entry === undefined || entry === null) return false;
    if (entry.expiresAt === undefined) return true;
    return entry.expiresAt > clock();
  }

  function evictIfNeeded() {
    if (store.size <= limit) return;
    let oldestKey = null;
    let oldestAt = Infinity;
    for (const pair of store) {
      if (pair[1].storedAt < oldestAt) {
        oldestAt = pair[1].storedAt;
        oldestKey = pair[0];
      }
    }
    if (oldestKey !== null) {
      store.delete(oldestKey);
      stats.evictions += 1;
    }
  }

  // 失效一个插件的全部用户视图（公共字段变了，所有用户都受影响）
  function bustOne(pluginId) {
    const suffix = pluginSuffix(pluginId);
    const doomed = [];
    for (const key of store.keys()) {
      if (key.endsWith(suffix)) doomed.push(key);
    }
    for (const key of doomed) store.delete(key);
    stats.busted += 1;
  }

  function setPlugin(userId, pluginId, value) {
    const now = clock();
    store.set(buildKey(userId, pluginId), {
      value: value,
      storedAt: now,
      expiresAt: now + ttl * 1000,
    });
    evictIfNeeded();
    return value;
  }

  function setStar(userId, pluginId, on) {
    const k = userId + '|' + pluginId;
    const state = userState.get(k) || {};
    state.is_starred = on === true;
    userState.set(k, state);
    bustOne(pluginId);
    return state.is_starred;
  }

  function getPlugin(userId, pluginId) {
    const entry = store.get(buildKey(userId, pluginId));
    if (isFresh(entry)) {
      stats.hits += 1;
      return entry.value;
    }
    stats.misses += 1;
    const row = rows.get(pluginId);
    if (row === undefined) return undefined;
    const state = userState.get(userId + '|' + pluginId) || {};
    const view = {
      id: row.id,
      title: row.title,
      viewer: { is_starred: state.is_starred === true },
    };
    setPlugin(userId, pluginId, view);
    return view;
  }

  function savePlugin(userId, pluginId, value) {
    rows.set(pluginId, { id: pluginId, title: value && value.title });
    bustOne(pluginId);
    return value;
  }

  function deletePlugin(userId, pluginId) {
    rows.delete(pluginId);
    bustOne(pluginId);
    return true;
  }

  function size() {
    return store.size;
  }

  return {
    getPlugin: getPlugin,
    setPlugin: setPlugin,
    setStar: setStar,
    savePlugin: savePlugin,
    deletePlugin: deletePlugin,
    size: size,
    stats: stats,
  };
}
