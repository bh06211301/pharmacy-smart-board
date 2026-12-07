// CarPlay 出發清單（departure-brief-logic.js）單元測試。執行：node tools/test-departure-brief.mjs
// 2026-12-07 v2：口語版＋mode（all/next/bring）。2026-12-07 晚再補：demo 模式（DEMO_BRIEF_INPUT_）。
import assert from 'node:assert/strict';
import { buildDepartureBrief_, timeSpeech_, speechify_, DEMO_BRIEF_INPUT_ } from '../departure-brief-logic.js';

const row = (o) => ({ storeId: '', name: '', types: [], purposes: [], autoTask: '', purposeNote: '', amount: '', arrival: '', status: '待去', ...o });
const b = (rows, extra = {}) => buildDepartureBrief_({ date: '2026-12-07', rows, followups: [], rules: {}, ...extra });

// 小工具
assert.equal(timeSpeech_('16:22'), '下午4點22分');
assert.equal(timeSpeech_('13:30'), '下午1點30分');
assert.equal(timeSpeech_('12:00'), '中午12點');
assert.equal(timeSpeech_('04:22'), '凌晨4點22分');
assert.equal(timeSpeech_(''), '');
assert.equal(speechify_('對帳 3 張 $28,450'), '對帳 3 張 28450元');

// 空清單／全部完成（三個 mode 都一樣）
for (const mode of ['all', 'next', 'bring']) {
  assert.equal(b([], { mode }).text, '今天還沒有排今日清單。');
  assert.equal(b([row({ name: 'A', status: '完成' })], { mode }).text, '今天1站都跑完了，收工！');
}

// 使用者實際情境：只剩光唯一站，例行拜訪，沒有要做的事
const kw = [row({ name: '牧風藥局', status: '完成' }), row({ storeId: 'C050', name: '光唯藥局', purposes: ['例行拜訪'], arrival: '16:22' })];
const all1 = b(kw).text;
console.log('[all/光唯]\n' + all1 + '\n');
assert.equal(all1, '今天還剩1站。\n第一站光唯藥局，預計下午4點22分到，這次是例行拜訪。\n就這些，路上小心。');
assert.ok(!/[｜（）]|\d\.\s/.test(all1), '口語版不能出現條列符號');
assert.equal(b(kw, { mode: 'next' }).text, '下一站，光唯藥局，預計下午4點22分到，這次是例行拜訪。\n這是今天最後一站了。');
assert.equal(b(kw, { mode: 'bring' }).text, '今天還剩1站。\n今天不用特別帶東西。\n第一站是光唯藥局，預計下午4點22分到。');

// 多站情境
const rows = [
  row({ storeId: 'C127', name: '熊羽健保藥局', types: ['客戶', '送貨'], purposes: ['送貨'], amount: '3200', arrival: '14:05', autoTask: '送貨 $3,200' }),
  row({ storeId: 'C034', name: '松江健保藥局', types: ['寄賣對帳'], purposes: ['對帳請款'], arrival: '14:40', autoTask: '對帳 3 張 $28,450', purposeNote: '帶新品試用包' }),
  row({ storeId: 'C116', name: '仁愛藥局', purposes: ['例行拜訪'], arrival: '15:20', autoTask: '帳單還老爸' }),
];
const followups = [{ storeId: 'C127', item: '確認退貨\n第二行不要' }, { storeId: 'C034', item: '對帳 3 張 $28,450' }];
const rules = { C116: { status: '擋住', rules: ['週一公休'] } };
const x = { followups, rules };

const all = b(rows, x).text;
console.log('[all/多站]\n' + all + '\n');
assert.match(all, /^今天有3站。\n記得帶熊羽要送的貨，3200元、松江的對帳單、仁愛要給老爸的帳，還有松江那邊要帶新品試用包。/);
assert.match(all, /第一站熊羽健保藥局，預計下午2點5分到。送貨 3200元。還要追蹤確認退貨。/);
assert.match(all, /第二站松江健保藥局，預計下午2點40分到。對帳 3 張 28450元。帶新品試用包。/);
assert.ok(!all.includes('第二行不要'));
assert.ok(!all.includes('還要追蹤對帳'));
assert.match(all, /第三站仁愛藥局.*帳單還老爸。要注意，週一公休。/);

const next = b(rows, { ...x, mode: 'next' }).text;
console.log('[next]\n' + next + '\n');
assert.match(next, /^下一站，熊羽健保藥局，預計下午2點5分到/);
assert.match(next, /這家跑完，後面還有2站。$/);
assert.ok(!next.includes('松江'));

const bring = b(rows, { ...x, mode: 'bring' }).text;
console.log('[bring]\n' + bring + '\n');
assert.match(bring, /出門前確認一下，要帶熊羽要送的貨/);
assert.match(bring, /第一站是熊羽健保藥局，預計下午2點5分到。$/);

// 不認得的 mode → all
assert.equal(b(kw, { mode: 'xxx' }).mode, 'all');

// demo 模式：第一站（牧風）已完成不唸，熊羽/松江/仁愛送貨／對帳／老爸＋待追蹤／目的備註／店家規則齊全
const demoAll = buildDepartureBrief_({ date: '2026-12-07', ...DEMO_BRIEF_INPUT_, mode: 'all', demo: true });
console.log('[demo/all]\n' + demoAll.text + '\n');
assert.equal(demoAll.demo, true);
assert.equal(demoAll.remaining, 3);
assert.match(demoAll.text, /^這是測試資料。\n今天還剩3站。/);
assert.ok(!demoAll.text.includes('牧風'), 'demo 第一站已完成，不該出現在清單');
assert.match(demoAll.text, /記得帶熊羽要送的貨，3200元、松江的對帳單、仁愛要給老爸的帳，還有松江那邊要帶新品試用包。/);
assert.match(demoAll.text, /第一站熊羽健保藥局，預計下午2點5分到。送貨 3200元。還要追蹤確認退貨。/);
assert.match(demoAll.text, /第二站松江健保藥局，預計下午2點40分到。對帳 3 張 28450元。帶新品試用包。/);
assert.match(demoAll.text, /第三站仁愛藥局.*帳單還老爸。提醒你，拜訪前先打電話。/);

const demoNext = buildDepartureBrief_({ date: '2026-12-07', ...DEMO_BRIEF_INPUT_, mode: 'next', demo: true });
console.log('[demo/next]\n' + demoNext.text + '\n');
assert.match(demoNext.text, /^這是測試資料。\n下一站，熊羽健保藥局，預計下午2點5分到/);

const demoBring = buildDepartureBrief_({ date: '2026-12-07', ...DEMO_BRIEF_INPUT_, mode: 'bring', demo: true });
console.log('[demo/bring]\n' + demoBring.text + '\n');
assert.match(demoBring.text, /^這是測試資料。\n今天還剩3站。\n出門前確認一下，要帶熊羽要送的貨/);

console.log('test-departure-brief: all passed');
