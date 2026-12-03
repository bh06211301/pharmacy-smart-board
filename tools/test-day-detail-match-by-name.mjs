// 2026-12-03：昨日頁「要補記的店」誤判修正——handleDayDetail 比對拜訪紀錄時先用 storeId，
// 比不到再用店名比對（兩邊都先正規化：trim＋去除換行與全形空白），重用既有反查函式
// buildPharmacyNameResolver_。跟其他測試同一個慣例：原封不動複製 worker.js 的核心邏輯，不是
// import（worker.js 只有 export default 的 fetch handler，內部函式沒有對外匯出）。改動
// worker.js 的 buildPharmacyNameResolver_／handleDayDetail 比對邏輯時，這份測試要同步複製貼上。
// 執行：node tools/test-day-detail-match-by-name.mjs

// ---- 原封不動複製自 worker.js（buildPharmacyNameResolver_，2026-11-19 版）----
function buildPharmacyNameResolver_(pharmacies) {
  const idSet = new Set(pharmacies.map(p => p.id));
  const idByName = {};
  pharmacies.forEach(p => { if (p.name && !(p.name in idByName)) idByName[p.name] = p.id; });
  return function resolvePharmacyId_(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return trimmed;
    if (idSet.has(trimmed)) return trimmed; // 已經是真代號
    if (idByName[trimmed]) return idByName[trimmed]; // 存的是店名文字，反查回代號
    return trimmed; // 暫存代號／手動輸入的店名，兩邊都查不到，原樣保留（trim後）
  };
}

// ---- 原封不動複製自 worker.js（handleDayDetail 的比對邏輯，2026-12-03 版）----
function normalizeStoreNameForMatch_(s) {
  return String(s || '').replace(/[\r\n　]+/g, '').trim();
}

function dayDetailVisitDateToIso_(s) {
  const m = String(s).match(/^(\d+)\/(\d+)\/(\d+)$/);
  if (!m) return null;
  return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
}

// 把 handleDayDetail 的核心比對流程抽成純函式方便測試：輸入今日行程列(dayRows)、全部拜訪紀錄
// (allVisits)、藥局清單(pharmacies)、查詢日期(date)、今天日期(todayIso)，輸出每站的 resultState。
function computeDayDetailStops_(dayRows, allVisits, pharmacies, date, todayIso) {
  const resolvePharmacyId_ = buildPharmacyNameResolver_(pharmacies);
  const dayVisits = allVisits.filter(v => dayDetailVisitDateToIso_(v.date) === date);
  const visitsByStoreId = {};
  const visitsByName = {};
  dayVisits.forEach(v => {
    if (v.pharmacyId) (visitsByStoreId[v.pharmacyId] = visitsByStoreId[v.pharmacyId] || []).push(v);
    const normName = normalizeStoreNameForMatch_(v.pharmacyName);
    if (normName) (visitsByName[normName] = visitsByName[normName] || []).push(v);
  });

  const isFuture = date > todayIso;

  return dayRows.map(r => {
    let matched = r.storeId ? (visitsByStoreId[r.storeId] || []) : [];
    if (!matched.length) {
      const normRowName = normalizeStoreNameForMatch_(r.name);
      if (normRowName) {
        matched = visitsByName[normRowName] || [];
        if (!matched.length) {
          const resolvedId = resolvePharmacyId_(normRowName);
          if (resolvedId && resolvedId !== normRowName) matched = visitsByStoreId[resolvedId] || [];
        }
      }
    }
    let resultState;
    if (isFuture) resultState = 'scheduled';
    else if (r.status === '跳過') resultState = 'skipped';
    else if (matched.length) resultState = 'recorded';
    else if (r.status === '完成') resultState = 'missing';
    else resultState = 'pending';
    return {
      storeId: r.storeId, name: r.name, status: r.status, resultState,
      visitSummary: matched.length ? (matched[0].summary || matched[0].content || '') : null,
    };
  });
}

let total = 0, passed = 0;
function assertEqual(name, got, expect) {
  total++;
  const ok = JSON.stringify(got) === JSON.stringify(expect);
  if (ok) passed++;
  else console.error(`✗ ${name}\n  got:    ${JSON.stringify(got)}\n  expect: ${JSON.stringify(expect)}`);
}

function makeRow(over) {
  return Object.assign({ storeId: 'C148', name: '仁禾健康藥局', status: '完成' }, over);
}
function makePharmacy(over) {
  return Object.assign({ id: 'C148', name: '仁禾健康藥局' }, over);
}
function makeVisit(over) {
  return Object.assign({ pharmacyId: '', pharmacyName: '', date: '2026/12/2', summary: '', content: '' }, over);
}

const TODAY = '2026-12-03';

// ============================================================
// 1. 代號對代號：handleAllVisits 反查成功，pharmacyId 本來就是真代號，storeId 直接命中
// ============================================================
{
  const rows = [makeRow()];
  const visits = [makeVisit({ pharmacyId: 'C148', pharmacyName: '仁禾健康藥局' })];
  const stops = computeDayDetailStops_(rows, visits, [makePharmacy()], '2026-12-02', TODAY);
  assertEqual('代號對代號：recorded', stops[0].resultState, 'recorded');
}

// ============================================================
// 2. 代號對店名：這就是回報的真實 bug——反查失敗，拜訪紀錄 pharmacyId 留著店名文字，
//    storeId 比不到，要靠店名比對 fallback 救回來
// ============================================================
{
  const rows = [makeRow({ storeId: 'C148', name: '仁禾健康藥局' })];
  const visits = [makeVisit({ pharmacyId: '仁禾健康藥局', pharmacyName: '仁禾健康藥局' })]; // 反查失敗，留著文字
  const stops = computeDayDetailStops_(rows, visits, [makePharmacy()], '2026-12-02', TODAY);
  assertEqual('代號對店名：storeId 比不到，改用店名比對救回 recorded', stops[0].resultState, 'recorded');
}

// ============================================================
// 3. 店名帶換行／全形空白：今日行程店名尾端帶換行，拜訪紀錄店名乾淨，正規化後要能對上
// ============================================================
{
  const rows = [makeRow({ storeId: 'C148', name: '仁禾健康藥局\n' })]; // 模擬 todayPlanRowToObj_ trim 前的原始值
  const visits = [makeVisit({ pharmacyId: '仁禾健康藥局', pharmacyName: '仁禾健康藥局' })];
  const stops = computeDayDetailStops_(rows, visits, [makePharmacy()], '2026-12-02', TODAY);
  assertEqual('今日行程店名帶換行：正規化後仍比對成功，recorded', stops[0].resultState, 'recorded');

  const rows2 = [makeRow({ storeId: 'C148', name: '仁禾　健康藥局' })]; // 全形空白
  const visits2 = [makeVisit({ pharmacyId: '仁禾健康藥局', pharmacyName: '仁禾健康藥局' })];
  const stops2 = computeDayDetailStops_(rows2, visits2, [makePharmacy()], '2026-12-02', TODAY);
  assertEqual('今日行程店名帶全形空白：正規化後仍比對成功，recorded', stops2[0].resultState, 'recorded');
}

// ============================================================
// 4. 找不到仍為 missing：storeId 跟店名都比不到，status=完成
// ============================================================
{
  const rows = [makeRow({ storeId: 'C148', name: '仁禾健康藥局', status: '完成' })];
  const visits = [makeVisit({ pharmacyId: 'C999', pharmacyName: '完全不相干的店' })];
  const stops = computeDayDetailStops_(rows, visits, [makePharmacy()], '2026-12-02', TODAY);
  assertEqual('比不到任何紀錄：維持 missing', stops[0].resultState, 'missing');
}

// ============================================================
// 5. 跳過仍為 skipped：即使同時有對得上的拜訪紀錄，status=跳過 優先
// ============================================================
{
  const rows = [makeRow({ storeId: 'C148', name: '仁禾健康藥局', status: '跳過' })];
  const visits = [makeVisit({ pharmacyId: 'C148', pharmacyName: '仁禾健康藥局' })];
  const stops = computeDayDetailStops_(rows, visits, [makePharmacy()], '2026-12-02', TODAY);
  assertEqual('狀態=跳過：維持 skipped（不受比對結果影響）', stops[0].resultState, 'skipped');
}

// ============================================================
// 6. 未來天仍為 scheduled：即使有拜訪紀錄也不受影響（理論上不會有，但驗證優先序）
// ============================================================
{
  const rows = [makeRow({ storeId: 'C148', name: '仁禾健康藥局', status: '待去' })];
  const visits = [];
  const stops = computeDayDetailStops_(rows, visits, [makePharmacy()], '2026-12-05', TODAY);
  assertEqual('查詢日期是未來：scheduled', stops[0].resultState, 'scheduled');
}

// ============================================================
// 7. 過去/今天但還沒處理（待去/已到）：沒有拜訪紀錄時維持 pending，不要誤判成 missing
// ============================================================
{
  const rows = [makeRow({ storeId: 'C148', name: '仁禾健康藥局', status: '已到' })];
  const visits = [];
  const stops = computeDayDetailStops_(rows, visits, [makePharmacy()], '2026-12-02', TODAY);
  assertEqual('狀態=已到、無拜訪紀錄：pending（不是 missing）', stops[0].resultState, 'pending');
}

// ============================================================
// 8. 店名比對命中後，visitSummary 要正確帶出
// ============================================================
{
  const rows = [makeRow({ storeId: 'C148', name: '仁禾健康藥局', status: '完成' })];
  const visits = [makeVisit({ pharmacyId: '仁禾健康藥局', pharmacyName: '仁禾健康藥局', summary: '補貨＋收款' })];
  const stops = computeDayDetailStops_(rows, visits, [makePharmacy()], '2026-12-02', TODAY);
  assertEqual('店名比對命中：visitSummary 正確帶出', stops[0].visitSummary, '補貨＋收款');
}

console.log(`\n共 ${total} 筆斷言，通過 ${passed} 項`);
console.log(passed === total ? '全部通過' : '有測試沒過！');
process.exit(passed === total ? 0 : 1);
