// 分页工具 —— 插件列表用
// 参考修复版

const DEFAULTS = { page: 1, size: 20 };

// 历史遗留：早期用 offset 算，保留导出以免破坏调用方
export function legacyOffset(page, size) {
  return (page - 1) * size;
}

export function normalize(input) {
  const src = input || {};
  let page = Number(src.page);
  if (!Number.isFinite(page) || page < 1) page = DEFAULTS.page;
  // bug-3: 页码必须是整数
  page = Math.floor(page);

  let size = Number(src.size);
  if (!Number.isFinite(size) || size < 1) size = DEFAULTS.size;
  size = Math.floor(size);
  if (size > 100) size = 100;

  return { page, size };
}

export function paginate(items, input) {
  const { page, size } = normalize(input);
  // bug-1: 用 (page - 1) * size
  const start = (page - 1) * size;
  const end = start + size;
  // bug-4: 补 totalPages
  const totalPages = Math.ceil(items.length / size);
  return {
    items: items.slice(start, end),
    page,
    size,
    total: items.length,
    totalPages,
  };
}

export function paginateAll(items, input) {
  const { page, size } = normalize(input);
  const start = (page - 1) * size;
  const end = start + size;
  return items.slice(start, end);
}