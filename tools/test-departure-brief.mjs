// CarPlay 出發清單（departure-brief-logic.js）單元測試。執行：node tools/test-departure-brief.mjs
import assert from 'node:assert/strict';
import { buildDepartureBrief_ } from '../departure-brief-logic.js';

const row = (o) => ({ storeId: '', name: '', types: [], purposes: [], autoTask: '', purposeNote: '', amount: '', arrival: '', status: '待去', ...o });

// 1. 沒排清單
assert.equal(buildDepartureBrief_({ date: '2026-12-07', rows: [], followups: [], rules: {} }).text, '今天還沒有排今日清單。');

// 2. 全部做完
assert.match(buildDepartureBrief_({ date: 'd', rows: [row({ name: 'A藥局', status: '完成' })], followups: [], rules: {} }).text, /都跑完了/);

// 3. 一般情境
const rows = [
  row({ storeId: 'C001', name: '熊羽藥局', status: '完成' }),
  row({ storeId: 'C127', name: '熊羽健保藥局', types: ['客戶', '送貨'], purposes: ['送貨'], amount: '3200', arrival: '14:05', autoTask: '送貨 $3,200' }),
  row({ storeId: 'C034', name: '松江健保藥局', types: ['客戶', '寄賣對帳'], purposes: ['對帳請款'], arrival: '14:40', autoTask: '對帳 3 張 $28,450', purposeNote: '帶新品試用包' }),
  row({ storeId: 'C116', name: '仁愛藥局', types: ['客戶'], purposes: ['例行拜訪'], arrival: '15:20', autoTask: '帳單還老爸' }),
  row({ name: '新開的店', types: ['新店'], purposes: ['新店開發'], arrival: '15:50' }),
];
const followups = [
  { storeId: 'C127', item: '確認退貨\n第二行不要' },
  { storeId: 'C034', item: '對帳 3 張 $28,450' }, // 跟要做的事重複 → 不重列
  { storeId: 'C999', item: '不在今天清單' },
];
const rules = { C116: { status: '擋住', rules: ['週一公休'] } };
const b = buildDepartureBrief_({ date: '2026-12-07', rows, followups, rules });
console.log(b.text + '\n---');
assert.equal(b.total, 5);
assert.equal(b.remaining, 4);
assert.match(b.text, /^還剩 4 站（共 5），第一站 熊羽健保藥局（14:05）/);
assert.match(b.text, /要帶：送貨 熊羽 \$3,200；對帳單 松江；老爸的帳 仁愛/);
assert.match(b.text, /2\. 松江健保藥局 14:40｜對帳 3 張 \$28,450；帶新品試用包/);
assert.match(b.text, /3\. ⚠️仁愛藥局/);
assert.match(b.text, /・熊羽：確認退貨$/m);
assert.ok(!b.text.includes('第二行不要'));
assert.ok(!b.text.includes('・松江：對帳'));
assert.ok(!b.text.includes('不在今天清單'));
assert.match(b.text, /店家提醒：\n・仁愛：週一公休/);

// 4. 全部待去 → 標題用「今天 N 站」
assert.match(buildDepartureBrief_({ date: 'd', rows: [row({ name: 'B藥局' })], followups: [], rules: {} }).text, /^今天 1 站，第一站 B藥局$/m);

console.log('test-departure-brief: all passed');
