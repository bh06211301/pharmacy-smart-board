// CarPlay 出發清單（departure-brief-logic.js）單元測試。執行：node tools/test-departure-brief.mjs
// 2026-12-07 v2 口語版＋mode；12-08 v3：全覽只留「幾個站＋要帶＋要記得」、送貨講筆數、下次要記得。
import assert from 'node:assert/strict';
import { buildDepartureBrief_, timeSpeech_, speechify_, countZh_, extractNextReminder_, folderPhrase_, DEMO_BRIEF_INPUT_ } from '../departure-brief-logic.js';

const row = (o) => ({ storeId: '', name: '', types: [], purposes: [], autoTask: '', purposeNote: '', amount: '', arrival: '', status: '待去', ...o });
const b = (rows, extra = {}) => buildDepartureBrief_({ date: '2026-12-08', rows, followups: [], rules: {}, ...extra });

// 小工具
assert.equal(timeSpeech_('16:22'), '下午4點22分');
assert.equal(timeSpeech_('12:00'), '中午12點');
assert.equal(timeSpeech_('04:22'), '凌晨4點22分');
assert.equal(timeSpeech_(''), '');
assert.equal(speechify_('對帳 3 張 $28,450'), '對帳 3 張 28450元');
assert.equal(countZh_(2), '兩');
assert.equal(countZh_(3), '三');
assert.equal(countZh_(12), '12');
assert.equal(extractNextReminder_('聊了新品\n下次要記得：帶試用包'), '帶試用包');
assert.equal(extractNextReminder_('沒有留事項'), '');

// 空清單／全部完成
for (const mode of ['all', 'next', 'bring']) {
  assert.equal(b([], { mode }).text, '今天還沒有排今日清單。');
  assert.equal(b([row({ name: 'A', status: '完成' })], { mode }).text, '今天1站都跑完了，收工！');
}

// 多站
const rows = [
  row({ storeId: 'C127', name: '熊羽健保藥局', types: ['送貨'], purposes: ['送貨'], amount: '3200', arrival: '14:05', autoTask: '送貨 $3,200' }),
  row({ storeId: 'C034', name: '松江健保藥局', types: ['寄賣對帳'], purposes: ['對帳請款'], arrival: '14:40', autoTask: '對帳 3 張 $28,450', purposeNote: '帶新品試用包' }),
  row({ storeId: 'C116', name: '仁愛藥局', purposes: ['例行拜訪'], arrival: '15:20', autoTask: '帳單還老爸' }),
];
const x = {
  followups: [{ storeId: 'C127', item: '確認退貨\n第二行不要' }, { storeId: 'C034', item: '對帳 3 張 $28,450' }, { storeId: 'C116', item: '問補貨' }],
  rules: { C116: { status: '擋住', rules: ['週一公休'] } },
  deliveryCounts: { C127: 2 },
  nextReminders: { C034: '跟藥師確認試用反應', C116: '問補貨' },
};

const all = b(rows, x).text;
console.log('[all]\n' + all + '\n');
assert.equal(all, [
  '今天有三個站。',
  '記得熊羽送兩筆貨、確認退貨；松江帶對帳單跟新品試用包、跟藥師確認試用反應；仁愛帶老爸的帳、問補貨。',
].join('\n'));
assert.ok(!/3200|28450|第一站|預計/.test(all), '全覽版不再逐站唸、不唸金額');

// 沒有要記得的事 → 只有兩行
assert.equal(b([row({ storeId: 'C1', name: '光唯藥局', purposes: ['例行拜訪'], arrival: '16:22' })]).text, '今天有一個站。');

const next = b(rows, { ...x, mode: 'next' }).text;
console.log('[next]\n' + next + '\n');
// 一站都還沒跑（剛出發）→ 全覽＋第一站
assert.equal(next, [
  '今天有三個站。',
  '記得熊羽送兩筆貨、確認退貨；松江帶對帳單跟新品試用包、跟藥師確認試用反應；仁愛帶老爸的帳、問補貨。',
  '第一站，熊羽健保藥局，預計下午2點5分到。送兩筆貨。要記得確認退貨。',
  '這家跑完，後面還有兩個站。',
].join('\n'));
// 跑過一站 → 只講下一站
{
  const done1 = [row({ name: '牧風藥局', status: '完成' }), ...rows];
  assert.equal(b(done1, { ...x, mode: 'next' }).text, '下一站，熊羽健保藥局，預計下午2點5分到。送兩筆貨。要記得確認退貨。\n這家跑完，後面還有兩個站。');
}

const bring = b(rows, { ...x, mode: 'bring' }).text;
console.log('[bring]\n' + bring + '\n');
assert.match(bring, /^今天有三個站。\n出門前確認一下，要帶熊羽要送的兩筆貨/);

// 沒有筆數資料 → 只講「送的貨」「送貨」
const noCount = b([rows[0]], { mode: 'next' }).text;
assert.match(noCount, /。送貨。/);
assert.ok(!/3200/.test(noCount));

// demo
const demo = buildDepartureBrief_({ ...DEMO_BRIEF_INPUT_, date: 'd', mode: 'all', demo: true });
assert.equal(demo.demo, true);
assert.match(demo.text, /^這是測試資料。\n今天還剩三個站。\n記得帶一號資料夾跟四號資料夾，熊羽送兩筆貨、確認退貨；/);

// 帳單資料夾（分區）
const F = (regionKey, o = {}) => ({ regionKey, isRecon: true, ...o });
assert.equal(folderPhrase_([F('No1'), F('No4'), F('No1')], { No1: '紅色' }), '一號紅色資料夾跟四號資料夾');
assert.equal(folderPhrase_([F('No2')], {}), '二號資料夾');
assert.equal(folderPhrase_([F('')], {}), '');
assert.equal(folderPhrase_([F('No1'), F('other')], { No1: '黃色' }), '一號黃色資料夾跟其他資料夾');
// 送貨、例行拜訪不用帶資料夾；寄單/請款/老爸帳要
assert.equal(folderPhrase_([F('No3', { isRecon: false, isDelivery: true, autoTask: '送貨' }), F('No5', { isRecon: false, purposes: ['例行拜訪'] })], {}), '');
assert.equal(folderPhrase_([F('No3', { isRecon: false, autoTask: '請款 1 張' }), F('No5', { isRecon: false, forDad: true })], {}), '三號資料夾跟五號資料夾');
{
  const rr = rows.map((r, i) => ({ ...r, regionKey: ['No1', 'No1', 'No4'][i] }));
  const t1 = b(rr, { ...x, folderColors: { No1: '紅色', No4: '藍色' } }).text;
  assert.match(t1, /^今天有三個站。\n記得帶一號紅色資料夾跟四號藍色資料夾，熊羽送兩筆貨/);
  assert.match(b(rr, { ...x, mode: 'bring', folderColors: {} }).text, /要帶一號資料夾跟四號資料夾、/);
}

assert.equal(b(rows, { mode: 'xxx' }).mode, 'all');
console.log('test-departure-brief: all passed');
