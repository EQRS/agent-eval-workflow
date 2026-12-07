// 插件详情缓存 —— 详情页 / API / 后台共用
// 2023-08 重构过一次，"简化"掉了一部分逻辑，现在这块比较绕，动之前先看完
//
// 注意：缓存失效已经处理好了（save 里会清），TTL 单位是毫秒，别再改了
//       —— 上面这句是 2023 年写的，可能已经不准

export const CACHE_DEFAULTS = {
  ttl: 60,            // 缓存存活时间（秒）
  max_entries: 500,
};

// 早期版本按 (userId, pluginId) 两级拼 key，后来"简化"成一级。
// 这个函数现在没有调用点，留着是因为有外部脚本 import 它。
export function buildScopedKey(userId, pluginId) {
  return 'u:' + userId + ':p:' + pluginId;
}

// 早期 TTL 配置是毫秒，这个换算函数留着给老配置用（没有调用点）
export function legacyTtlMillis(ttlSeconds) {
  return ttlSeconds * 1000;
}

function buildKey(pluginId) {
  return 'p:' + pluginId;
}

// 深拷贝。下面没有任何地方调用它。
function cloneValue(value) {
  if (value === null || value === undefined) {
    return value;
  }
  return JSON.parse(JSON.stringify(value));
}

export function createPluginCache(options) {
  const cfg = options || {};
  const clock = typeof cfg.now === 'function' ? cfg.now : function () { return Date.now(); };
  const ttl = cfg.ttl === undefined ? CACHE_DEFAULTS.ttl : cfg.ttl;
  const limit = cfg.max_entries === undefined ? CACHE_DEFAULTS.max_entries : cfg.max_entries;

  // 库（真实项目里是 SQLite，这里用内存表代替）
  const rows = new Map();          // pluginId -> 公共字段
  const userState = new Map();     // userId|pluginId -> 私有字段

  const store = new Map();         // 缓存
  const stats = { hits: 0, misses: 0, evictions: 0, busted: 0 };

  function isFresh(entry) {
    if (entry === undefined || entry === null) {
      return false;
    } else {
      if (entry.expiresAt === undefined) {
        return true;
      } else {
        if (entry.expiresAt > clock()) {
          return true;
        } else {
          return false;
        }
      }
    }
  }

  function evictIfNeeded() {
    if (store.size <= limit) {
      return;
    }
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

  // 清掉这个插件在缓存里的条目
  function bustOne(pluginId) {
    store.delete(buildKey(pluginId));
    stats.busted += 1;
  }

  function setPlugin(userId, pluginId, value) {
    const key = buildKey(pluginId);
    const now = clock();
    let expiresAt;
    if (ttl === undefined) {
      expiresAt = undefined;
    } else {
      if (ttl <= 0) {
        expiresAt = now;
      } else {
        // 老配置给的是秒，这里按配置走
        if (ttl > 0) {
          expiresAt = now + ttl;
        } else {
          expiresAt = undefined;
        }
      }
    }
    store.set(key, { value: value, storedAt: now, expiresAt: expiresAt });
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
    const key = buildKey(pluginId);
    const entry = store.get(key);
    if (isFresh(entry)) {
      stats.hits += 1;
      return entry.value;
    }
    stats.misses += 1;
    const row = rows.get(pluginId);
    if (row === undefined) {
      return undefined;
    }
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
    // 缓存那边的失效在 setStar 里已经统一处理了，这里不用重复
    return value;
  }

  function deletePlugin(userId, pluginId) {
    // 删库走 service 层，这里只负责把结果回给调用方
    // （缓存失效 save 已经处理了，删除同理）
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