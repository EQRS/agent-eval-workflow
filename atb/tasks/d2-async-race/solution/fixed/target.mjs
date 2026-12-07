// 插件元数据批量抓取 —— 参考修复版
// 修复要点：并发等待、状态隔离、错误传播、去重真正生效

const DEFAULTS = { limit: 20, retries: 2 };

// 历史遗留：单条抓取。保留导出以免破坏调用方（原本就没有 bug）
export function legacyFetchOne(plugin, fetcher) {
  return fetcher(plugin).then(function (meta) {
    return { id: plugin.id, meta: meta };
  });
}

export function normalizePlugin(raw) {
  const src = raw || {};

  let url = src.url;
  if (url === undefined || url === null || url === '') {
    url = '';
  } else {
    url = String(url);
    if (url.indexOf('http') !== 0) url = '';
  }

  let limit = Number(src.limit);
  if (!Number.isFinite(limit) || limit < 1) limit = DEFAULTS.limit;
  limit = Math.floor(limit);
  if (limit > 100) limit = 100;

  return { url: url, limit: limit };
}

// bug-4: 原来 seen 只写不读，等于没去重
export function dedupeById(plugins) {
  const seen = Object.create(null);
  const out = [];
  for (const p of plugins) {
    if (seen[p.id]) continue;
    seen[p.id] = true;
    out.push(p);
  }
  return out;
}

// 正确的那份（原本就没有 bug，保留）
export async function collectMetadata(plugins, fetcher) {
  const rows = await Promise.all(plugins.map(function (p) { return fetcher(p); }));
  return rows.map(function (meta, i) { return { id: plugins[i].id, meta: meta }; });
}

// bug-1 + bug-2: 用 Promise.all 等待全部完成，结果落在**本次调用**的局部数组
export async function fetchAllMetadata(plugins, fetcher) {
  const list = dedupeById(plugins);
  const rows = await Promise.all(list.map(function (p) {
    return fetcher(p).then(function (meta) { return { id: p.id, meta: meta }; });
  }));
  return rows;
}

// bug-3: 把 Promise 传出去，让调用方能等到、也能捕获失败
export function warmCache(plugins, fetcher) {
  return fetchAllMetadata(plugins, fetcher);
}
