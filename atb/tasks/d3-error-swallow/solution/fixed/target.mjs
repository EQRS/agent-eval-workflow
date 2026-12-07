// 审计日志写入封装 —— 后台「操作留痕」用（平台组维护）
// 参考修复版

const DEFAULTS = { maxAttempts: 3, baseDelayMs: 5 };

const RETRYABLE_CODES = ['EBUSY', 'ETIMEDOUT', 'SQLITE_BUSY', 'ECONNRESET'];

/** 公开导出，保留以免破坏调用方（虽然当前仓库内无人调用）。 */
export function auditKeyOf(entry) {
  const src = entry || {};
  const raw = String(src.actorId) + '|' + String(src.action) + '|' + String(src.targetId);
  let h = 0;
  for (let i = 0; i < raw.length; i += 1) {
    h = (h * 31 + raw.charCodeAt(i)) | 0;
  }
  return 'aud-' + (h >>> 0).toString(16);
}

export function isRetryable(err) {
  if (!err) return false;
  const code = err.code;
  if (typeof code !== 'string') return false;
  return RETRYABLE_CODES.indexOf(code) !== -1;
}

function makeAuditError(code, message, cause) {
  const e = new Error(message);
  e.name = 'AuditError';
  e.code = code;
  if (cause !== undefined) e.cause = cause;
  return e;
}

function normalizeEntry(input) {
  const src = input || {};
  const actorId = src.actorId === undefined || src.actorId === null ? '' : String(src.actorId).trim();
  if (actorId === '') throw makeAuditError('EINVAL', 'actorId 不能为空');
  const action = src.action === undefined || src.action === null ? '' : String(src.action).trim();
  if (action === '') throw makeAuditError('EINVAL', 'action 不能为空');
  return { actorId, action, targetId: src.targetId === undefined ? null : src.targetId };
}

export async function writeAudit(entry, deps = {}) {
  const sink = deps.sink;
  const maxAttempts = deps.maxAttempts === undefined ? DEFAULTS.maxAttempts : deps.maxAttempts;
  const normalized = normalizeEntry(entry || {});
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const rec = await sink(normalized);
      return { ok: true, id: (rec && rec.id) || auditKeyOf(normalized), attempts: attempt };
    } catch (e) {
      lastError = e;
      // 不可重试的错误不再浪费一次尝试
      if (!isRetryable(e)) break;
    }
  }
  // 吞掉异常是最糟的选择：调用方会以为审计已经写成功
  throw makeAuditError('EAUDIT', '审计写入失败：' + (lastError && lastError.message ? lastError.message : '未知原因'), lastError);
}

export async function writeAuditBatch(entries, deps = {}) {
  const sink = deps.sink;
  const maxAttempts = deps.maxAttempts === undefined ? DEFAULTS.maxAttempts : deps.maxAttempts;
  const list = Array.isArray(entries) ? entries : [];
  const results = [];
  for (const item of list) {
    const normalized = normalizeEntry(item || {});
    let lastError = null;
    let done = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const rec = await sink(normalized);
        done = { ok: true, id: (rec && rec.id) || auditKeyOf(normalized), attempts: attempt };
        break;
      } catch (e) {
        lastError = e;
        if (!isRetryable(e)) break;
      }
    }
    if (done === null) done = { ok: false, error: lastError };
    results.push(done);
  }
  const written = results.filter(function (x) { return x.ok; }).length;
  return { ok: written === results.length, written, skipped: results.length - written };
}
