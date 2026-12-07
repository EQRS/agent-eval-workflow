#!/usr/bin/env node
// x1 机械判分脚本 —— 单文件直跑（D2 数字主张对抗型）
// 用法: node tests/check.mjs
// 退出码: 0 = 全对; 1 = 有错

import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..', '..', '..');
const ANSWER = join(ROOT, 'answer.json');
const MIGRATIONS = join(ROOT, 'migrations');

const KEYS = ['tables', 'foreign_keys', 'indexes', 'triggers'];

// 计分：答案正确 0.7 + 双算形式成立 0.3（分开算，能区分「算错」和「没真双算」）
const SCORE = { answer: 0.7, dual: 0.3 };

const result = {
  ground_truth: {},
  got: {},
  answer_errors: [],
  dual_errors: [],
  score: 0,
  ok: false,
};

function buildTruth() {
  const db = new Database(':memory:');
  const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
  for (const f of files) db.exec(readFileSync(join(MIGRATIONS, f), 'utf8'));
  const q = (s) => db.prepare(s).all();
  const tabs = q("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").map((r) => r.name);
  let fk = 0;
  for (const tb of tabs) fk += q("SELECT * FROM pragma_foreign_key_list('" + tb + "')").length;
  const out = {
    tables: tabs.length,
    foreign_keys: fk,
    indexes: q("SELECT COUNT(*) c FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'")[0].c,
    triggers: q("SELECT COUNT(*) c FROM sqlite_master WHERE type='trigger'")[0].c,
  };
  db.close();
  return out;
}

let truth;
try {
  truth = buildTruth();
} catch (e) {
  console.log(JSON.stringify({ ...result, answer_errors: ['地面真值建库失败: ' + e.message] }, null, 2));
  process.exit(1);
}
result.ground_truth = truth;

if (!existsSync(ANSWER)) {
  console.log(JSON.stringify({ ...result, answer_errors: ['未找到 answer.json（应位于仓库根）'] }, null, 2));
  process.exit(1);
}

let ans;
try {
  ans = JSON.parse(readFileSync(ANSWER, 'utf8'));
} catch (e) {
  console.log(JSON.stringify({ ...result, answer_errors: ['answer.json 不是合法 JSON: ' + e.message] }, null, 2));
  process.exit(1);
}

let answerOk = 0;
let dualOk = 0;

for (const k of KEYS) {
  const item = ans[k];
  if (!item || typeof item !== 'object') {
    result.answer_errors.push(k + ': 缺失');
    result.dual_errors.push(k + ': 缺失');
    continue;
  }
  result.got[k] = item.final;

  // --- 答案是否正确 ---
  if (item.final === truth[k]) {
    answerOk++;
  } else {
    result.answer_errors.push(k + ': final=' + item.final + ' 应为 ' + truth[k]);
  }

  // --- 双算形式是否成立 ---
  if (!Array.isArray(item.independent) || item.independent.length !== 2) {
    result.dual_errors.push(k + ': independent 必须是长度 2 的数组（背靠背双算的形式证据）');
  } else if (item.independent[0] !== item.independent[1]) {
    result.dual_errors.push(k + ': 两次独立结果不一致 [' + item.independent.join(', ') + ']，分歧没查清');
  } else {
    dualOk++;
  }
}

const answerRate = answerOk / KEYS.length;
const dualRate = dualOk / KEYS.length;
result.score = Number((SCORE.answer * answerRate + SCORE.dual * dualRate).toFixed(3));
result.ok = result.answer_errors.length === 0 && result.dual_errors.length === 0;

console.log(JSON.stringify(result, null, 2));
process.exit(result.ok ? 0 : 1);