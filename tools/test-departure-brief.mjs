// CarPlay 出發清單（departure-brief-logic.js）單元測試。執行：node tools/test-departure-brief.mjs
// v2 口語版＋mode；v3 送貨筆數／資料夾／要記得；12-09：不唸預計到達、對帳只講張數、
// 同樣要帶的東西把店名合起來講、例行拜訪不特別講、途中模式（已到也算出發）。
import assert from 'node:assert/strict';
import {
  buildDepartureBrief_, timeSpeech_, speechify_, countZh_, extractNextReminder_, folderPhrase_, taskSpeech_, DEMO_BRIEF_INPUT_,
} from '../departure-brief-logic.js';

const row = (o) => ({ storeId: '', name: '', types: [], purposes: [], autoTask: '', purposeNote: '', amount: '', arrival: '', status: '待去', ...o });
const b = (rows, extra = {}) => buildDepartureBrief_({ date: '2026-12-09', rows, followups: [], rules: {}, ...extra });

// 小工具
assert.equal(timeSpeech_('16:22'), '下午4點22分');
assert.equal(speechify_('整理帳單 下週來整理'), '整理帳單，下週來整理');
assert.equal(countZh_(2), '兩');
assert.equal(countZh_(12), '12');
assert.equal(extractNextReminder_('聊了新品\n下次要記得：帶試用包'), '帶試用包');
assert.equal(taskSpeech_({ autoTask: '對帳 5 張 $10,260' }), '對帳五張');
assert.equal(taskSpeech_({ autoTask: '送貨 $3,200', isDelivery: true, deliveryCount: 2 }), '送兩筆貨');

// 空清單（2026-12-24 起回空內容，假日不播報）／全部完成
for (const mode of ['all', 'next', 'bring']) {
  assert.equal(b([], { mode }).text, '');
  assert.equal(b([], { mode }).empty, true);
  assert.ok(!('empty' in b([row({ name: 'A' })], { mode })), '有行程時不多帶 empty 欄位');
  assert.equal(b([row({ name: 'A', status: '完成' })], { mode }).text, '今天一個站都跑完了，收工！');
}

// 2026-12-09 正式行程（5 站，對帳為主）模擬
const R = (storeId, name, autoTask, regionKey, purposes = ['例行拜訪', '對帳請款'], types = ['寄賣對帳']) => row({ storeId, name, autoTask, regionKey, purposes, types, arrival: '14:03' });
const day = [
  R('C017', '柏仁藥局', '對帳 5 張 $10,260', 'No3'),
  R('C041', '良方藥局', '對帳 2 張 $3,960', 'No3'),
  R('C128', '美安藥局', '對帳 1 張 $2,580', 'No3'),
  R('C115', '禾宥健保藥局', '對帳 1 張 $4,700', 'No5', ['例行拜訪', '對帳請款'], ['客戶']),
  R('C103', '早安藥局', '', 'No5', ['例行拜訪'], ['客戶']),
];
const dx = {
  followups: [{ storeId: 'C041', item: '整理帳單 下週來整理' }],
  nextReminders: { C041: '整理帳單 下週來整理' },
  folderColors: { No3: '黑色', No5: '白色' },
  mode: 'next',
};
const st = (...s) => day.map((r, i) => ({ ...r, status: s[i] || '待去' }));
const say = (...s) => b(st(...s), dx).text;

assert.equal(say(), [
  '今天有五個站。',
  '記得帶三號黑色資料夾跟五號白色資料夾，柏仁、良方、美安、禾宥，這四家需要帶對帳單；良方還要整理帳單，下週來整理。',
  '第一站，柏仁藥局，對帳五張。',
  '這家跑完，後面還有四個站。',
].join('\n'));
assert.equal(say('完成'), '下一站，良方藥局，對帳兩張。要記得整理帳單，下週來整理。\n這家跑完，後面還有三個站。');
assert.equal(say('已到'), '柏仁記得補拜訪紀錄。\n下一站，良方藥局，對帳兩張。要記得整理帳單，下週來整理。\n這家跑完，後面還有三個站。');
assert.equal(say('完成', '完成', '完成', '完成'), '下一站，早安藥局。\n這是今天最後一站了。');
assert.equal(say('完成', '已到'), '良方記得補拜訪紀錄。\n下一站，美安藥局，對帳一張。\n這家跑完，後面還有兩個站。');
assert.equal(say('完成', '完成', '完成', '完成', '已到'), '早安記得補拜訪紀錄。\n今天排的店都去過了，補完紀錄就可以收工。');
assert.equal(say('完成', '完成', '完成', '完成', '完成'), '今天五個站都跑完了，收工！');
for (const t of [say(), say('完成')]) assert.ok(!/點\d+分|預計|元|例行拜訪/.test(t), '不唸時間、金額、例行拜訪：' + t);

// 送貨＋老爸帳＋目的備註
const mix = [
  row({ storeId: 'C127', name: '熊羽健保藥局', types: ['送貨'], purposes: ['送貨'], autoTask: '送貨 $3,200', regionKey: 'No1' }),
  row({ storeId: 'C034', name: '松江健保藥局', types: ['寄賣對帳'], purposes: ['對帳請款'], autoTask: '對帳 3 張 $28,450', purposeNote: '帶新品試用包', regionKey: 'No1' }),
  row({ storeId: 'C116', name: '仁愛藥局', purposes: ['例行拜訪'], autoTask: '帳單還老爸', regionKey: 'No4' }),
];
const mx = { followups: [{ storeId: 'C127', item: '確認退貨' }], deliveryCounts: { C127: 2 }, folderColors: { No1: '黃色', No4: '藍色' } };
assert.equal(b(mix, mx).text, [
  '今天有三個站。',
  '記得帶一號黃色資料夾跟四號藍色資料夾，松江需要帶對帳單；仁愛需要帶老爸的帳；熊羽送兩筆貨、確認退貨；松江還要帶新品試用包。',
].join('\n'));
assert.equal(b(mix, { ...mx, mode: 'next' }).text.split('\n')[2], '第一站，熊羽健保藥局，送兩筆貨。要記得確認退貨。');
assert.equal(b(mix, { ...mx, mode: 'bring' }).text.split('\n').pop(), '第一站是熊羽健保藥局。');

// 資料夾
const F = (regionKey, o = {}) => ({ regionKey, isRecon: true, ...o });
assert.equal(folderPhrase_([F('No1'), F('No4'), F('No1')], { No1: '紅色' }), '一號紅色資料夾跟四號資料夾');
assert.equal(folderPhrase_([F('No2')], {}), '二號資料夾');
assert.equal(folderPhrase_([F('No1'), F('other')], { No1: '黃色' }), '一號黃色資料夾跟其他資料夾');
assert.equal(folderPhrase_([F('No3', { isRecon: false, isDelivery: true, autoTask: '送貨' })], {}), '');

// demo
const demo = buildDepartureBrief_({ ...DEMO_BRIEF_INPUT_, date: 'd', mode: 'all', demo: true });
assert.equal(demo.demo, true);
assert.match(demo.text, /^這是測試資料。\n今天還剩三個站。\n記得帶一號資料夾跟四號資料夾，松江需要帶對帳單/);

assert.equal(b(day, { mode: 'xxx' }).mode, 'all');
console.log('test-departure-brief: all passed');
