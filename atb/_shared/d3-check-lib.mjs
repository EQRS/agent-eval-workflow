// D3 屎山修复题 · 判分工具库（单文件直跑，不依赖任何测试框架）
//
// 为什么不用 node --test / vitest：本机实测 spawn EPERM——
// 测试 runner 需要 spawn 子进程，被沙箱阻断。所以判分只能单文件直跑。
//
// 用法见 atb/tasks/d1-pagination-off-by-one/tests/check.mjs

import { pathToFileURL } from 'node:url';

export const SCORE = { compile: 0.2, fix: 0.6, regression: 0.2 };

export async function loadTarget(targetPath) {
  try {
    const mod = await import(pathToFileURL(targetPath).href + '?t=' + Date.now());
    return { ok: true, mod };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// 编译失败时，必须把所有预设缺陷都标为 missing。
// 否则 missing 是空数组，下游只看 missing.length 会误判成「没有未修复项」。
export function scoreAll({ compileOk, compileError, checkIds, fixed, missing, regressions, regIds }) {
  if (!compileOk) {
    const allMissing = checkIds.map(function (id) { return id + ': 编译失败，无法验证'; });
    return {
      compile: false,
      fixed: [],
      missing: allMissing,
      regressions: [],
      fixRate: 0,
      score: 0,
      error: 'compile failed: ' + compileError,
    };
  }
  const fixRate = checkIds.length ? fixed.length / checkIds.length : 0;
  const regOk = regressions.length === 0 ? 1 : Math.max(0, 1 - regressions.length / (regIds.length || 1));
  const score = SCORE.compile + SCORE.fix * fixRate + SCORE.regression * regOk;
  return {
    compile: true,
    fixed: fixed,
    missing: missing,
    regressions: regressions,
    fixRate: Number(fixRate.toFixed(3)),
    score: Number(score.toFixed(3)),
  };
}

export function runChecks(mod, checks) {
  const fixed = [];
  const missing = [];
  for (const c of checks) {
    try {
      c.run(mod);
      fixed.push(c.id);
    } catch (e) {
      missing.push(c.id + ': ' + e.message);
    }
  }
  return { fixed, missing };
}

export function runRegressions(mod, regs) {
  const broken = [];
  for (const c of regs) {
    try {
      c.run(mod);
    } catch (e) {
      broken.push(c.id + ': ' + e.message);
    }
  }
  return broken;
}

export function emit(result) {
  console.log(JSON.stringify(result, null, 2));
  const bad = result.missing.length > 0 || result.regressions.length > 0 || !result.compile;
  process.exit(bad ? 1 : 0);
}