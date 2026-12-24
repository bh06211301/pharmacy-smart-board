// 到站播報 GET /api/arrival-brief ＋ departure-brief「沒行程回空、有行程不變」端點測試。
// 全部走假試算表與假 KV（見 brief-endpoint-harness.mjs），不連正式 Worker、不連 Google。
// 執行：node tools/test-arrival-brief.mjs
// 快照檔 fixtures/departure-brief-snapshot.json 是 2026-12-24 用「修改前」的 worker.js 產生的，不要用新程式重產。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DATE, call, makeEnv, baseSheets, basePlan, planRow, departureSnapshot } from './brief-endpoint-harness.mjs';
import { buildArrivalBrief_, parseMaxKm_, parsePosition_, storeCoord_, stripAmounts_ } from '../departure-brief-logic.js';

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log('✓ ' + name); };
const near = lng => `&lat=25.05&lng=${lng}`; // T1=121.50 T2=.52 T3=.54 T4=.56 T5=沒座標
const arrive = async (sheets, q = '', opts) => (await call(makeEnv(sheets), `/api/arrival-brief?date=${DATE}${q}`, opts)).json();
const FALLBACK = '沒辦法確認你在哪一家，先講下一站，';

await test('沒有行程：arrival／departure 所有 mode 都回 200＋空內容', async () => {
  // 別天有行程、今天全部移除，也都算沒有行程
  for (const plan of [[], [planRow(1, 'T1', '甲藥局', { 日期: '2026-12-08' })], basePlan(Array(5).fill('移除'))]) {
    const sheets = baseSheets({ plan });
    for (const p of ['arrival-brief?x=1' + near(121.5), 'departure-brief?mode=', 'departure-brief?mode=all', 'departure-brief?mode=next', 'departure-brief?mode=bring']) {
      const t = await call(makeEnv(sheets), `/api/${p}&date=${DATE}&format=text`);
      assert.equal(t.status, 200); assert.equal(t.text, '', p);
      const j = (await call(makeEnv(sheets), `/api/${p}&date=${DATE}`)).json();
      assert.equal(j.ok, true); assert.equal(j.empty, true); assert.equal(j.text, '');
    }
  }
});

await test('全部完成：departure 照舊「收工」，arrival 回空', async () => {
  const sheets = baseSheets({ plan: basePlan(['完成', '完成', '跳過', '完成', '完成']) });
  assert.equal((await call(makeEnv(sheets), `/api/departure-brief?date=${DATE}&mode=next&format=text`)).text, '今天五個站都跑完了，收工！');
  const j = await arrive(sheets, near(121.5));
  assert.deepEqual([j.empty, j.text, j.storeId, j.name], [true, '', '', '']);
  assert.equal((await call(makeEnv(sheets), `/api/arrival-brief?date=${DATE}&format=text`)).text, '');
});

await test('有座標：挑最近的一家，format=text 跟 JSON 同一段文字', async () => {
  const j = await arrive(baseSheets(), near(121.521));
  assert.deepEqual([j.storeId, j.name, j.pickedBy, j.empty], ['T2', '乙健保藥局', 'nearest', false]);
  assert.ok(j.distanceKm > 0.09 && j.distanceKm < 0.12, String(j.distanceKm));
  assert.equal(j.text, '乙健保藥局，送兩筆貨。帶新品試用包。要記得確認退貨。');
  assert.equal((await call(makeEnv(baseSheets()), `/api/arrival-brief?date=${DATE}&format=text${near(121.521)}`)).text, j.text);
});

await test('稱呼有才念，用「稱呼」欄不是 Key Man；規則提醒、例行拜訪不念', async () => {
  assert.equal((await arrive(baseSheets(), near(121.5))).text, '甲藥局，藥師稱呼王藥師，對帳五張。要記得整理帳單，下週來整理。');
  assert.equal((await arrive(baseSheets(), near(121.54))).text, '丙藥局，帳單還老爸、收款交老爸。提醒你，拜訪前先打電話。');
  assert.equal((await arrive(baseSheets(), near(121.56))).text, '丁藥局，這次是介紹新品。');
});

await test('校正座標優先於概算座標', async () => {
  const sheets = baseSheets();
  // 丁的概算座標在 .56，現場校正其實在 .50 旁邊
  Object.assign(sheets.customers[3], { 確認緯度: 25.05, 確認經度: 121.4999 });
  assert.equal((await arrive(sheets, near(121.4998))).storeId, 'T4');
  assert.deepEqual(storeCoord_({ confirmedLat: 1, lat: 25, lng: 121 }), { lat: 25, lng: 121 }); // 校正值不成對就不混用
  assert.equal(storeCoord_({ lat: null, lng: null }), null);
});

await test('最近的店已完成／跳過／今天已有拜訪紀錄：改挑次近；已到仍會挑', async () => {
  assert.equal((await arrive(baseSheets({ plan: basePlan(['待去', '完成']) }), near(121.525) + '&maxKm=5')).storeId, 'T3');
  assert.equal((await arrive(baseSheets({ plan: basePlan(['待去', '跳過']) }), near(121.525) + '&maxKm=5')).storeId, 'T3');
  const visited = baseSheets({ visits: [{ 店名: '乙健保藥局', 拜訪日期: 'Date(2026,11,9)', 拜訪內容: 'x' }] });
  assert.equal((await arrive(visited, near(121.525) + '&maxKm=5')).storeId, 'T3');
  assert.equal((await arrive(baseSheets({ plan: basePlan(['待去', '已到']) }), near(121.525))).storeId, 'T2');
});

await test('距離上限：剛好等於仍播、超過就跟沒行程一樣回空（純函式，精準邊界）', () => {
  const at = (km, maxKm) => buildArrivalBrief_({
    date: DATE, rows: [{ storeId: 'A', name: '甲藥局', status: '待去' }], stores: { A: { lat: 25, lng: 121 } },
    position: { lat: 25, lng: 121 }, distanceKm: () => km, maxKm,
  });
  assert.equal(at(0.99).text, '甲藥局。');
  assert.equal(at(1).text, '甲藥局。');
  assert.deepEqual(at(1.0001), { date: DATE, demo: false, empty: true, storeId: '', name: '', pickedBy: '', distanceKm: null, text: '' });
  assert.equal(at(1.0001, 1.5).empty, false);
  assert.equal(at(0.5, 0.3).empty, true);
  for (const bad of [null, '', 'abc', '0', '-2']) assert.equal(parseMaxKm_(bad), 1, String(bad));
  assert.equal(parseMaxKm_('0.5'), 0.5);
});

await test('距離上限：端點預設 1 公里、maxKm 自訂、缺定位／沒座標不受影響', async () => {
  // 甲在 121.50，往西 0.009 度約 0.91 公里、0.011 度約 1.11 公里
  assert.equal((await arrive(baseSheets(), near(121.491))).storeId, 'T1');
  assert.equal((await arrive(baseSheets(), near(121.489))).empty, true);
  const text = await call(makeEnv(baseSheets()), `/api/arrival-brief?date=${DATE}&format=text${near(121.489)}`);
  assert.deepEqual([text.status, text.text], [200, '']);
  assert.equal((await arrive(baseSheets(), near(121.489) + '&maxKm=2')).storeId, 'T1');
  assert.equal((await arrive(baseSheets(), near(121.491) + '&maxKm=0.5')).empty, true);
  assert.equal((await arrive(baseSheets(), '&maxKm=0.1')).pickedBy, 'order');
  const noCoord = baseSheets({ plan: basePlan(['完成', '完成', '完成', '完成', '待去']) });
  assert.equal((await arrive(noCoord, near(121.5) + '&maxKm=0.1')).storeId, 'T5');
});

await test('人在沒座標的店（戊）：別家都在 1 公里外就安靜，1 公里內有別家仍會念成別家', async () => {
  assert.equal((await arrive(baseSheets(), near(121.6))).empty, true);
  assert.equal((await arrive(baseSheets(), near(121.565))).storeId, 'T4');
});

await test('缺 lat/lng 或格式不對：退回行程順序第一個待去站，並說明不確定位置', async () => {
  const sheets = baseSheets({ plan: basePlan(['完成', '已到']) });
  for (const q of ['', '&lat=&lng=', '&lat=25.05', '&lat=abc&lng=121.5', '&lat=0&lng=0', '&lat=125&lng=121']) {
    const j = await arrive(sheets, q);
    assert.deepEqual([j.storeId, j.pickedBy, j.distanceKm], ['T3', 'order', null], q);
    assert.ok(j.text.startsWith(FALLBACK + '丙藥局，'), j.text);
  }
  const only = await arrive(baseSheets({ plan: basePlan(['完成', '完成', '完成', '完成', '已到']) }));
  assert.equal(only.storeId, 'T5'); // 只剩已到的站也有東西可講
  assert.deepEqual(parsePosition_('25.05', '121.5'), { lat: 25.05, lng: 121.5 });
});

await test('剩餘站點都沒座標／客戶表讀不到：有定位也退回順序，不假裝知道位置', async () => {
  const j = await arrive(baseSheets({ plan: basePlan(['完成', '完成', '完成', '完成', '待去']) }), near(121.5));
  assert.deepEqual([j.storeId, j.pickedBy, j.text], ['T5', 'order', FALLBACK + '戊藥局。']);
  const f = await arrive(baseSheets({ customers: 'FAIL' }), near(121.56));
  assert.deepEqual([f.storeId, f.pickedBy], ['T1', 'order']);
});

await test('文字不含金額、不含預計到達時間', async () => {
  const plan = basePlan();
  plan[0] = { ...plan[0], 要做的事: '對帳 $28,450、收款 NT$ 1,200 元', 目的備註: '收現金 3,500元' };
  const sheets = baseSheets({
    plan,
    followups: [{ 店家代號: 'T1', 事項: '補收尾款 $900', 狀態: '未完成', 期限類型: '下次經過' }],
    rules: [{ 店家代號: 'T1', 說明: '滿2000元才送', 狀態: '有效', 排程處理: '提醒' }],
    visits: [{ 店名: 'T1', 拜訪日期: 'Date(2026,10,20)', 拜訪內容: '下次要記得：收 1.5萬元 支票' }],
  });
  const { text } = await arrive(sheets, near(121.5));
  assert.equal(text, '甲藥局，藥師稱呼王藥師，對帳、收款。收現金。要記得收，支票，還有補收尾款。提醒你，滿才送。');
  for (const lng of [121.5, 121.52, 121.54, 121.56]) {
    assert.ok(!/[$＄]|元|\d+點|預計/.test((await arrive(baseSheets(), near(lng))).text));
  }
  assert.equal(stripAmounts_('對帳 5 張 $10,260、送貨'), '對帳 5 張、送貨');
  assert.equal(stripAmounts_('帶 3 盒試用包'), '帶 3 盒試用包'); // 數量不受影響
});

await test('待追蹤很多：只念 2 項，下次要記得優先，再來是期限最急的', async () => {
  const fu = (事項, 期限類型, 期限, 店家代號 = 'T1') => ({ 店家代號, 事項, 狀態: '未完成', 期限類型, 期限 });
  const followups = [fu('順便問陳列', '下次經過'), fu('月底前換架', '指定日期前', 'Date(2026,11,30)'), fu('退貨單簽名', '指定日期前', 'Date(2026,11,10)'), fu('補型錄', '下次經過')];
  const a = await arrive(baseSheets({ followups }), near(121.5));
  assert.ok(a.text.includes('要記得整理帳單，下週來整理，還有退貨單簽名。'), a.text);
  assert.ok(!/陳列|換架|型錄/.test(a.text));
  const b = await arrive(baseSheets({ followups, visits: [] }), near(121.5));
  assert.equal(b.text, '甲藥局，藥師稱呼王藥師，對帳五張。要記得退貨單簽名，還有順便問陳列。');
});

await test('唯讀：不寫 KV；過期快取不採用、新鮮快取照用；只接受 GET', async () => {
  const cold = makeEnv(baseSheets());
  const r = await call(cold, `/api/arrival-brief?date=${DATE}${near(121.5)}`);
  assert.equal(r.status, 200);
  assert.ok(r.urls.length > 0 && r.urls.every(u => u.startsWith('https://docs.google.com/')), '只讀試算表');
  assert.deepEqual([cold.kv.puts, cold.kv.deletes], [0, 0]);
  const cachedPlan = age => ({ 'gviz:PLANNER:今日行程': { data: { rows: [], colMap: {} }, cachedAt: Date.now() - age } });
  const stale = makeEnv(baseSheets(), { kvSeed: cachedPlan(10 * 60000) });
  assert.equal((await call(stale, `/api/arrival-brief?date=${DATE}`)).json().empty, false, '過期快取要即時重抓');
  assert.deepEqual([stale.kv.puts, stale.kv.deletes], [0, 0]);
  const fresh = makeEnv(baseSheets(), { kvSeed: cachedPlan(60000) });
  assert.equal((await call(fresh, `/api/arrival-brief?date=${DATE}`)).json().empty, true, '新鮮快取直接用');
  assert.equal((await call(makeEnv(baseSheets()), '/api/arrival-brief', { method: 'POST' })).status, 404);
  assert.equal((await call(makeEnv(baseSheets()), '/api/arrival-brief?date=12/09')).status, 400);
});

await test('存取保護：enforce 時缺／錯金鑰都是 401，正確才放行', async () => {
  const guard = { ACCESS_GUARD_MODE: 'enforce', ACCESS_KEY: 'test-key' };
  const go = headers => call(makeEnv(baseSheets(), guard), `/api/arrival-brief?date=${DATE}`, { headers });
  assert.equal((await go({})).status, 401);
  assert.equal((await go({ 'X-Access-Key': 'nope' })).status, 401);
  assert.equal((await go({ 'X-Access-Key': 'test-key' })).status, 200);
});

await test('demo=1：不讀任何試算表', async () => {
  const r = await call(makeEnv({}), '/api/arrival-brief?demo=1&format=text' + near(121.5));
  assert.equal(r.urls.length, 0);
  assert.equal(r.text, '這是測試資料。\n' + FALLBACK + '熊羽健保藥局，送兩筆貨。要記得確認退貨。');
});

await test('departure-brief 有行程時跟修改前的快照逐字相同', async () => {
  const before = JSON.parse(readFileSync(new URL('./fixtures/departure-brief-snapshot.json', import.meta.url), 'utf8'));
  const after = await departureSnapshot();
  assert.equal(Object.keys(before).length, 62);
  assert.deepEqual(after, before);
});

console.log(`test-arrival-brief: ${n} passed`);
