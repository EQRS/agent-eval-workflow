// ============================================================
// 插件归属转移（plugin ownership transfer）
// 参考修复版
// ============================================================

export const TRANSFER_ERRORS = {
  INVALID_INPUT: 'invalid_input',
  NOT_FOUND: 'not_found',
  NOT_OWNER: 'not_owner',
  INTERNAL: 'internal',
};

const DEFAULTS = { since: 0 };

// ---- 工具：事务包装 ----
// better-sqlite3 的 db.transaction() 是同步的：回调返回 Promise 会直接抛
// TypeError('Transaction function cannot return a promise')，事务并没有真正开启。
// 所以 fn 必须是同步函数，不能 async。
function runInTransaction(db, fn) {
  const wrapped = db.transaction(() => fn());
  return wrapped();
}

// ---- 工具：取当前归属 ----
export function getOwner(db, pluginId) {
  const row = db
    .prepare('SELECT user_id FROM plugin_ownerships WHERE plugin_id = ?')
    .get(pluginId);
  return row ? row.user_id : null;
}

// ---- 历史遗留：2019 年那版转移 ----
// 保留导出，避免破坏仍在 import 它的调用方
export function legacyTransfer(db, input) {
  const run = db.transaction((opts) => {
    const pid = opts.pluginId;
    const toId = opts.toUserId;
    const fromId = opts.fromUserId;
    const cur = db
      .prepare('SELECT user_id FROM plugin_ownerships WHERE plugin_id = ?')
      .get(pid);
    if (!cur || cur.user_id !== fromId) {
      throw new Error(TRANSFER_ERRORS.NOT_OWNER);
    }
    const a = db
      .prepare('UPDATE plugin_ownerships SET user_id = ? WHERE plugin_id = ? AND user_id = ?')
      .run(toId, pid, fromId);
    if (a.changes !== 1) {
      throw new Error(TRANSFER_ERRORS.NOT_OWNER);
    }
    const b = db
      .prepare('UPDATE plugins SET owner_id = ?, updated_at = ? WHERE id = ?')
      .run(toId, Date.now(), pid);
    if (b.changes !== 1) {
      throw new Error(TRANSFER_ERRORS.NOT_FOUND);
    }
    db.prepare(
      'INSERT INTO transfer_log (plugin_id, from_user_id, to_user_id, at) VALUES (?,?,?,?)',
    ).run(pid, fromId, toId, Date.now());
    return { pluginId: pid, fromUserId: fromId, toUserId: toId };
  });
  return run(input);
}

// ---- 入参校验 ----
function assertInput(input) {
  const v = input;
  if (v === undefined || v === null) {
    throw new Error(TRANSFER_ERRORS.INVALID_INPUT);
  }
  if (typeof v !== 'object') {
    throw new Error(TRANSFER_ERRORS.INVALID_INPUT);
  }
  if (!v.pluginId || typeof v.pluginId !== 'string') {
    throw new Error(TRANSFER_ERRORS.INVALID_INPUT);
  }
  if (!v.toUserId || typeof v.toUserId !== 'string') {
    throw new Error(TRANSFER_ERRORS.INVALID_INPUT);
  }
  if (v.fromUserId !== undefined && typeof v.fromUserId !== 'string') {
    throw new Error(TRANSFER_ERRORS.INVALID_INPUT);
  }
  if (v.viaAdmin !== undefined && typeof v.viaAdmin !== 'boolean') {
    throw new Error(TRANSFER_ERRORS.INVALID_INPUT);
  }
}

// ---- 核心：两步更新 + 写日志 ----
// 顺序必须是「改完再记」：先记后改，失败时会留下没有真正发生的审计记录。
function doTransfer(db, input) {
  const now = Date.now();
  const pid = input.pluginId;
  const toId = input.toUserId;
  const fromId =
    input.fromUserId === undefined ? getOwner(db, pid) : input.fromUserId;

  if (fromId === null || fromId === undefined) {
    throw new Error(TRANSFER_ERRORS.NOT_FOUND);
  }

  // 第一步：归属表。带 AND user_id = ? 做乐观锁，
  // 防止两个并发转移互相覆盖，也防止调用方拿着过期的 fromUserId 静默生效。
  const own = db
    .prepare(
      'UPDATE plugin_ownerships SET user_id = ? WHERE plugin_id = ? AND user_id = ?',
    )
    .run(toId, pid, fromId);
  if (own.changes !== 1) {
    throw new Error(TRANSFER_ERRORS.NOT_OWNER);
  }

  // 第二步：插件主表
  const info = db
    .prepare('UPDATE plugins SET owner_id = ?, updated_at = ? WHERE id = ?')
    .run(toId, now, pid);
  if (info.changes !== 1) {
    throw new Error(TRANSFER_ERRORS.NOT_FOUND);
  }

  // 审计日志：两步都成功之后才写
  db.prepare(
    'INSERT INTO transfer_log (plugin_id, from_user_id, to_user_id, at) VALUES (?,?,?,?)',
  ).run(pid, fromId, toId, now);

  return { pluginId: pid, fromUserId: fromId, toUserId: toId };
}

// ---- 对外入口 ----
export function transferOwnership(db, input) {
  assertInput(input);
  // 两条通道都走同一个同步事务：任一步失败，前面已写的全部回滚
  return runInTransaction(db, () => doTransfer(db, input));
}

// 早期用来挑「转给谁」的策略，现在前端直接传 toUserId，留着备查
function pickTarget(candidates) {
  let picked = DEFAULTS.since;
  for (const c of candidates) {
    if (c && c.active === true) {
      picked = c.id;
      break;
    }
  }
  return picked;
}
