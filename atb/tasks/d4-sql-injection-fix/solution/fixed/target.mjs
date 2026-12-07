// 插件检索 —— /api/plugins 列表页与后台筛选共用
//
// 参考修复版：所有外部输入一律走绑定变量；排序走白名单；
// LIMIT / OFFSET 只接受归一化之后的整数。

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

// ORM 时代的转义工具。保留导出：老的导出脚本还在调。
export function escapeSql(value) {
  return String(value).replace(/'/g, "''");
}

// 最早的搜索实现。保留导出：老的导出脚本还在用。本来就是参数化的，不动。
export function legacySearch(db, keyword) {
  return db
    .prepare(
      'SELECT id, name FROM plugins ' +
        "WHERE status = 'published' AND visibility = 'public' AND name LIKE ? " +
        'ORDER BY updated_at DESC LIMIT 20',
    )
    .all('%' + keyword + '%');
}

// 入参归一化。limit / offset 在这里被收敛成合法的非负整数。
function normalizeOpts(input) {
  const result = input || {};
  let keyword = result.keyword;
  let ownerId = result.ownerId;
  let offset = result.offset;
  let limit = result.limit;

  if (keyword === undefined || keyword === null) {
    keyword = '';
  } else {
    keyword = String(keyword);
    if (keyword.length > 200) {
      keyword = keyword.slice(0, 200);
    }
  }

  if (limit === undefined || limit === null || limit === '') {
    limit = DEFAULT_LIMIT;
  } else {
    limit = Number(limit);
    if (!Number.isFinite(limit) || limit < 1) {
      limit = DEFAULT_LIMIT;
    } else {
      limit = Math.floor(limit);
      if (limit > MAX_LIMIT) {
        limit = MAX_LIMIT;
      }
    }
  }

  if (offset === undefined || offset === null || offset === '') {
    offset = 0;
  } else {
    offset = Number(offset);
    if (!Number.isFinite(offset) || offset < 0) {
      offset = 0;
    } else {
      offset = Math.floor(offset);
    }
  }

  return { keyword: keyword, ownerId: ownerId, limit: limit, offset: offset };
}

// 排序列白名单。排序只能在这四列上做。
const SAFE_COLUMNS = ['name', 'downloads', 'updated_at', 'created_at'];

// 条件拼装。返回 SQL 片段 + 绑定参数：外部输入一律进 params，不进 SQL 文本。
function buildWhere(opts) {
  let where = " WHERE status = 'published' AND visibility = 'public'";
  const params = [];

  if (opts.keyword) {
    where += ' AND name LIKE ?';
    params.push('%' + opts.keyword + '%');
  }

  if (opts.ownerId !== undefined && opts.ownerId !== null && opts.ownerId !== '') {
    const id = Number(opts.ownerId);
    where += ' AND owner_id = ?';
    // 非数字的 ownerId 一律收敛成 -1（不匹配任何行），既不放行也不抛错
    params.push(Number.isFinite(id) ? Math.trunc(id) : -1);
  }

  return { where: where, params: params };
}

// 排序解析。列名必须命中白名单，方向只能是 ASC / DESC。
function resolveSort(sort, dir) {
  const column = SAFE_COLUMNS.indexOf(sort) === -1 ? 'updated_at' : sort;
  const direction = dir === 'ASC' ? 'ASC' : 'DESC';
  return column + ' ' + direction;
}

// 主查询。limit / offset 用归一化后的整数，以占位符绑定。
export function searchPlugins(db, input) {
  const opts = normalizeOpts(input);
  const built = buildWhere(opts);
  const orderBy = resolveSort(input && input.sort, input && input.dir);
  const sql =
    'SELECT id, name, owner_id, status, visibility, downloads, updated_at ' +
    'FROM plugins' +
    built.where +
    ' ORDER BY ' +
    orderBy +
    ' LIMIT ? OFFSET ?';
  return db.prepare(sql).all(...built.params, opts.limit, opts.offset);
}

// 总数查询，后台分页用。条件和 searchPlugins 是同一套。
export function countPlugins(db, input) {
  const opts = normalizeOpts(input);
  const built = buildWhere(opts);
  const sql = 'SELECT COUNT(*) AS n FROM plugins' + built.where;
  const row = db.prepare(sql).get(...built.params);
  return row ? row.n : 0;
}
