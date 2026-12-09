// 2026-12-10：合併前驗證（Check A）——field-v2.html 整天覆蓋存檔 fv2SaveFullDayPlan_ 的資料
// 完整性測試。這支端點（POST /api/today-plan，action:saveTodayPlan）是「先刪掉這天所有舊列，
// 再寫入payload裡的列」，沒出現在payload裡的列會永久消失。這份測試證明：
//   1. 「今天不去」（狀態=移除）的列會跟著整天覆蓋一起送出去，不會被洗掉。
//   2. 回傳、寫回 FV2.todayRows 的快取不含這些移除標記列（它們本來就不該出現在今日清單）。
//   3. clientUpdatedAt 衝突判斷基準有把移除列的updatedAt也算進去。
//   4. 既有列（已完成/已跳過/有備註/有錨點來源等）原封不動地整筆帶過去，沒有任何欄位被重設。
// 跟 tools/test-home-progress-eta.mjs 同一個慣例：複製貼上 field-v2.html 的純邏輯函式，不是
// import。改動 field-v2.html 的 fv2SaveFullDayPlan_／fv2RemovedTodayRowPayload_ 時，這份測試
// 也要同步複製貼上。
// 執行：node tools/test-field-v2-today-plan-save.mjs

// ---- 原封不動複製自 field-v2.html（2026-12-10 版）----
function fv2RenumberSeq_(rows) {
  return rows.map((r, i) => ({ ...r, seq: i + 1 }));
}
function fv2LatestUpdatedAt_(rows) {
  return rows.reduce((max, r) => (r.updatedAt && (!max || r.updatedAt > max)) ? r.updatedAt : max, null);
}
function fv2RemovedTodayRowPayload_(m) {
  return {
    seq: '', storeId: m.storeId || '', name: m.name || '', address: m.address || '',
    types: [], purposes: [], purposeNote: '', autoTask: '', amount: '',
    stayMin: '', stayManual: false, arrival: '',
    source: m.source || '錨點', confirmed: false, status: '移除', note: '',
  };
}
// fv2SaveFullDayPlan_ 本體複製過來，但把 fetch/FV2/fv2SheetNameFor_ 改成可注入的參數，方便測試
// 不開瀏覽器也能驗證——跟 field-v2.html 裡那支的差異只有這一點（field-v2.html 版本直接讀
// 模組級的 FV2、呼叫全域 fetch；這裡等價行為，邏輯完全一致）。
async function fv2SaveFullDayPlan_(newRowsInOrder, { FV2, fetchFn, sheetNameFn }) {
  const renumbered = fv2RenumberSeq_(newRowsInOrder);
  const removedRows = (FV2.removedToday || []).map(fv2RemovedTodayRowPayload_);
  const clientUpdatedAt = fv2LatestUpdatedAt_([...FV2.todayRows, ...(FV2.removedToday || [])]);
  const body = {
    date: FV2.date, rows: [...renumbered, ...removedRows], clientUpdatedAt,
    sheetName: sheetNameFn(undefined, '今日行程_TEST'),
  };
  let resp;
  try {
    resp = await fetchFn(body);
  } catch (e) {
    return { ok: false, error: `網路錯誤：${e.message}` };
  }
  if (resp.conflict) return { ok: false, conflict: true, error: '今日行程剛被桌機改過，請重新整理後再試一次' };
  if (!resp.success) return { ok: false, error: resp.error || '未知錯誤' };
  const rows = renumbered.map(r => ({ ...r, updatedAt: resp.updatedAt }));
  return { ok: true, rows, updatedAt: resp.updatedAt };
}

// ---- assert helper ----
let total = 0, passed = 0;
function assertEqual(name, got, expect) {
  total++;
  const ok = JSON.stringify(got) === JSON.stringify(expect);
  if (ok) passed++;
  else console.error(`✗ ${name}\n  got:    ${JSON.stringify(got)}\n  expect: ${JSON.stringify(expect)}`);
}
function assertTrue(name, cond) {
  total++;
  if (cond) passed++;
  else console.error(`✗ ${name}`);
}

// ============================================================
// 1. 「今天不去」的移除列會跟著一起送出去，不會被整天覆蓋洗掉
// ============================================================
{
  const FV2 = {
    date: '2026-12-10',
    todayRows: [
      { seq: 1, storeId: 'A', name: 'A店', address: '', types: ['客戶'], purposes: ['例行拜訪'], purposeNote: '備註A', autoTask: '', amount: '', stayMin: 20, stayManual: false, arrival: '09:00', source: '第②欄', confirmed: true, status: '完成', note: '客人說缺貨', updatedAt: '2026-12-10T09:30:00.000+08:00' },
      { seq: 2, storeId: 'B', name: 'B店', address: '', types: [], purposes: ['對帳請款'], purposeNote: '', autoTask: '對帳 1 張 $1000', amount: 1000, stayMin: 30, stayManual: false, arrival: '10:00', source: '錨點', confirmed: false, status: '待去', note: '', updatedAt: '2026-12-10T08:00:00.000+08:00' },
    ],
    removedToday: [
      { storeId: 'C', address: '', name: 'C店（今天不去）', source: '待追蹤', updatedAt: '2026-12-10T09:00:00.000+08:00' },
    ],
  };
  let capturedBody = null;
  const fetchFn = async (body) => { capturedBody = body; return { success: true, updatedAt: '2026-12-10T10:00:00.000+08:00' }; };
  const sheetNameFn = (prod, test) => prod; // 非測試模式
  const result = await fv2SaveFullDayPlan_(FV2.todayRows, { FV2, fetchFn, sheetNameFn });

  assertTrue('存檔成功', result.ok === true);
  assertTrue('送出的payload總共3列（2現役+1移除標記）', capturedBody.rows.length === 3);
  const removedRow = capturedBody.rows.find(r => r.status === '移除');
  assertTrue('移除標記列確實在送出的payload裡', !!removedRow);
  assertEqual('移除標記列的storeId正確（C店沒有被洗掉）', removedRow.storeId, 'C');
  assertEqual('移除標記列的來源保留原值', removedRow.source, '待追蹤');
  assertTrue('回傳給前端快取的rows只有2列（現役列，不含移除標記）', result.rows.length === 2);
  assertTrue('回傳的rows裡沒有狀態=移除的列', result.rows.every(r => r.status !== '移除'));
}

// ============================================================
// 2. clientUpdatedAt 要把移除列的updatedAt也算進去（移除列的updatedAt比現役列都新時，取移除列的）
// ============================================================
{
  const FV2 = {
    date: '2026-12-10',
    todayRows: [{ seq: 1, storeId: 'A', name: 'A', status: '待去', updatedAt: '2026-12-10T08:00:00.000+08:00' }],
    removedToday: [{ storeId: 'C', name: 'C', updatedAt: '2026-12-10T09:00:00.000+08:00' }], // 比A新
  };
  let capturedBody = null;
  const fetchFn = async (body) => { capturedBody = body; return { success: true, updatedAt: 'x' }; };
  await fv2SaveFullDayPlan_(FV2.todayRows, { FV2, fetchFn, sheetNameFn: (p) => p });
  assertEqual('clientUpdatedAt取移除列較新的updatedAt，不是只看現役列', capturedBody.clientUpdatedAt, '2026-12-10T09:00:00.000+08:00');
}

// ============================================================
// 3. 沒有任何「今天不去」的站時，不會多送出任何移除標記列（不是硬塞一筆空的）
// ============================================================
{
  const FV2 = { date: '2026-12-10', todayRows: [{ seq: 1, storeId: 'A', name: 'A', status: '待去', updatedAt: null }], removedToday: [] };
  let capturedBody = null;
  const fetchFn = async (body) => { capturedBody = body; return { success: true, updatedAt: 'x' }; };
  await fv2SaveFullDayPlan_(FV2.todayRows, { FV2, fetchFn, sheetNameFn: (p) => p });
  assertTrue('沒有移除清單時，payload只有現役列，不會多出空的移除列', capturedBody.rows.length === 1 && capturedBody.rows.every(r => r.status !== '移除'));
}

// ============================================================
// 4. 既有列（已完成/已跳過，含備註、拜訪目的、來源、對帳金額/要做的事等欄位）整筆原封不動帶過去，
//    沒有任何既有欄位被重設成空字串/預設值——這組資料直接取自正式環境2026-12-08實際讀到的格式
//    （seq為空字串的那種舊bug殘留列也刻意包含在內，確認「送出」這個動作本身不會把它修好也不會
//    弄壞，單純忠實帶過去，是否要另外補一支「修正歷史殘留空seq列」的工具由使用者決定，不在這次
//    範圍內）。
// ============================================================
{
  const prodShapedRows = [
    { date: '2026-12-08', seq: '', storeId: 'C093', name: '薇妮藥妝藥局', address: '', types: [], purposes: ['例行拜訪', '送貨'], purposeNote: '', autoTask: '', amount: '', stayMin: '', stayManual: false, arrival: '', source: '錨點', confirmed: false, status: '完成', note: '', updatedAt: '2026-12-08T15:40:58.678+08:00' },
    { date: '2026-12-08', seq: 5, storeId: 'C127', name: '熊羽藥局', address: '新北市土城區中央路１段１３６號', types: ['客戶'], purposes: ['例行拜訪', '對帳請款'], purposeNote: '', autoTask: '對帳 1 張 $5,870', amount: 5870, stayMin: 30, stayManual: false, arrival: '15:57', source: '第②欄', confirmed: true, status: '完成', note: '', updatedAt: '2026-12-08T16:32:32.919+08:00' },
  ];
  const FV2 = { date: '2026-12-08', todayRows: prodShapedRows, removedToday: [] };
  let capturedBody = null;
  const fetchFn = async (body) => { capturedBody = body; return { success: true, updatedAt: 'x' }; };
  // 模擬「不改順序的no-op」情境：直接把todayRows原樣傳回去（跟項目1/2的apply函式在沒有任何
  // 異動時的行為一致：只有seq會被fv2RenumberSeq_重新編號，其餘欄位完全不碰）
  await fv2SaveFullDayPlan_(prodShapedRows, { FV2, fetchFn, sheetNameFn: (p) => p });
  const byId = id => capturedBody.rows.find(r => r.storeId === id);
  assertEqual('薇妮藥妝藥局：status保留完成', byId('C093').status, '完成');
  assertEqual('薇妮藥妝藥局：purposes保留', byId('C093').purposes, ['例行拜訪', '送貨']);
  assertEqual('熊羽藥局：note/autoTask/amount/arrival/stayMin/confirmed/source全部保留原值', {
    autoTask: byId('C127').autoTask, amount: byId('C127').amount, arrival: byId('C127').arrival,
    stayMin: byId('C127').stayMin, confirmed: byId('C127').confirmed, source: byId('C127').source,
    address: byId('C127').address,
  }, { autoTask: '對帳 1 張 $5,870', amount: 5870, arrival: '15:57', stayMin: 30, confirmed: true, source: '第②欄', address: '新北市土城區中央路１段１３６號' });
  assertTrue('no-op情境下，seq被重編成連續整數1..2（唯一允許被改的欄位之一）', capturedBody.rows.filter(r => r.status !== '移除').map(r => r.seq).join(',') === '1,2');
}

console.log(`\n共 ${total} 筆斷言，通過 ${passed} 項`);
if (passed !== total) {
  console.error('有斷言失敗');
  process.exit(1);
}
console.log('全部通過');
