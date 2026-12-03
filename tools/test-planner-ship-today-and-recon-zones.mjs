// 2026-12-03：planner.html「今天有出貨」＋「建議加入併進區卡片」純邏輯測試。
// 跟 test-today-skip-stop.mjs 同一個慣例：複製貼上 planner.html 的純邏輯片段，不是 import
// （planner.html 只是一份內嵌 <script> 的靜態頁面，沒有對外匯出）。改動 planner.html 的
// consignmentVisibleForPlanDate_／groupCandidatesByRegion_／todayIsoTaipei_／
// filterShipTodayOrders_ 時，這份測試要同步複製貼上。
// 執行：node tools/test-planner-ship-today-and-recon-zones.mjs

// ---- 原封不動複製自 planner.html（2026-12-03 版）----
function consignmentVisibleForPlanDate_(planDateStr) {
  const day = parseInt(String(planDateStr).split('-')[2], 10);
  return day <= 10;
}
function groupCandidatesByRegion_(candidates) {
  const map = {};
  candidates.forEach(c => {
    const key = c.item.region || 'other';
    (map[key] = map[key] || []).push(c);
  });
  return map;
}
function todayIsoTaipei_(nowMs) {
  const taipei = new Date((nowMs === undefined ? Date.now() : nowMs) + 8 * 3600000);
  return `${taipei.getUTCFullYear()}-${String(taipei.getUTCMonth() + 1).padStart(2, '0')}-${String(taipei.getUTCDate()).padStart(2, '0')}`;
}
function filterShipTodayOrders_(orders, canMailOrderNos, excludeStoreIds, ownerByStoreId) {
  return orders.filter(o => {
    if (excludeStoreIds.has(o.storeCode)) return false;
    if (!canMailOrderNos.has(o.orderNo)) return false;
    if ((ownerByStoreId[o.storeCode] || null) === '老爸') return false;
    return true;
  });
}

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
  else console.error(`✗ ${name}（條件不成立）`);
}

// ============================================================
// 1. 建議加入併進區卡片：每月 1~10 號顯示判斷（consignmentVisibleForPlanDate_）
// ============================================================
assertTrue('1 號顯示', consignmentVisibleForPlanDate_('2026-11-01'));
assertTrue('10 號顯示（邊界，含）', consignmentVisibleForPlanDate_('2026-11-10'));
assertTrue('11 號不顯示（邊界，不含）', !consignmentVisibleForPlanDate_('2026-11-11'));
assertTrue('月底 31 號不顯示', !consignmentVisibleForPlanDate_('2026-10-31'));
assertTrue('跨月：10/31 不顯示、11/1 顯示，兩個月份字串各自獨立判斷，不會互相影響',
  !consignmentVisibleForPlanDate_('2026-10-31') && consignmentVisibleForPlanDate_('2026-11-01'));
assertTrue('2 月只有 28 天時，2 號一樣算 1~10 號', consignmentVisibleForPlanDate_('2027-02-02'));

// ============================================================
// 2. 台北時區「今天」換算邊界（todayIsoTaipei_）——10/31 23:59 與 11/1 00:00 台北時間
// ============================================================
{
  // 台北 2026-10-31 23:59 = UTC 2026-10-31 15:59
  const taipei20261031_2359 = Date.UTC(2026, 9, 31, 15, 59, 0);
  assertEqual('台北 10/31 23:59 算出來還是 10/31', todayIsoTaipei_(taipei20261031_2359), '2026-10-31');
}
{
  // 台北 2026-11-01 00:00 = UTC 2026-10-31 16:00
  const taipei20261101_0000 = Date.UTC(2026, 9, 31, 16, 0, 0);
  assertEqual('台北 11/1 00:00 算出來是 11/1（跨到新的一天）', todayIsoTaipei_(taipei20261101_0000), '2026-11-01');
}
{
  // 這段時間 UTC 當下其實還是 10/31（UTC 15:59~23:59），但台北已經是 11/1 的早上——驗證
  // todayIsoTaipei_ 不是直接用 UTC 的年月日（那樣會算成 10/31，跟實際台北日期差一天）。
  const utcStill20261031_but_taipei_20261101_0800 = Date.UTC(2026, 9, 31, 23, 59, 0); // 台北 11/1 07:59
  assertEqual('UTC 還是 10/31 23:59，但台北已經是 11/1，不能用 UTC 年月日判斷', todayIsoTaipei_(utcStill20261031_but_taipei_20261101_0800), '2026-11-01');
}

// ============================================================
// 3. 候選清單依區分桶（groupCandidatesByRegion_）
// ============================================================
{
  const candidates = [
    { item: { id: 'C001', region: 'north' } },
    { item: { id: 'C002', region: 'north' } },
    { item: { id: 'C003', region: 'south' } },
    { item: { id: 'C004', region: 'other' } },
    { item: { id: 'C005', region: null } },       // 查不到 region
    { item: { id: 'C006' } },                      // 沒有 region 欄位
  ];
  const map = groupCandidatesByRegion_(candidates);
  assertEqual('north 區 2 家', map.north.map(c => c.item.id), ['C001', 'C002']);
  assertEqual('south 區 1 家', map.south.map(c => c.item.id), ['C003']);
  assertEqual('沒歸到任何區的店（region=other／null／缺欄位）全部歸進 other', map.other.map(c => c.item.id), ['C004', 'C005', 'C006']);
}
assertEqual('空清單分桶後是空物件', groupCandidatesByRegion_([]), {});

// ============================================================
// 4. 今天出貨清單：去重／排除邏輯（filterShipTodayOrders_）
// ============================================================
{
  const orders = [
    { orderNo: 'O1', storeCode: 'C001', storeName: '甲店' },
    { orderNo: 'O2', storeCode: 'C002', storeName: '乙店' },
    { orderNo: 'O3', storeCode: 'C003', storeName: '丙店（老爸）' },
    { orderNo: 'O4', storeCode: 'C004', storeName: '丁店（已在今天行程）' },
    { orderNo: 'O5', storeCode: 'C005', storeName: '戊店（已歸位，不在canMail）' },
  ];
  const canMailOrderNos = new Set(['O1', 'O2', 'O3', 'O4']); // O5 不在 canMail（已經有歸還日期或已比對到送貨拜訪）
  const excludeStoreIds = new Set(['C004']); // 已經加入今天行程
  const ownerByStoreId = { C003: '老爸' };
  const result = filterShipTodayOrders_(orders, canMailOrderNos, excludeStoreIds, ownerByStoreId);
  assertEqual('只剩甲店、乙店：老爸的店/已加入今天的店/不在canMail的單都排除', result.map(o => o.orderNo), ['O1', 'O2']);
}
{
  // 去重：同一家店已經在 excludeStoreIds（不管是透過自送按鈕新加的錨點，還是本來就自動帶進①的
  // 送貨錨點），即使訂單還在 canMail，也不能再出現在「今天有出貨」清單裡。
  const orders = [{ orderNo: 'O9', storeCode: 'C009', storeName: '己店' }];
  const result = filterShipTodayOrders_(orders, new Set(['O9']), new Set(['C009']), {});
  assertEqual('已加入今天行程的店不重複列出', result, []);
}
{
  // 沒有查到負責人（ownerByStoreId 裡沒有這家店）不該被誤判成老爸的店而被排除。
  const orders = [{ orderNo: 'O10', storeCode: 'C010', storeName: '庚店' }];
  const result = filterShipTodayOrders_(orders, new Set(['O10']), new Set(), {});
  assertEqual('查不到負責人的店正常列出，不會被誤判成老爸的店', result.map(o => o.orderNo), ['O10']);
}

console.log(`\n共 ${total} 筆斷言，通過 ${passed} 項`);
console.log(passed === total ? '全部通過' : '有測試沒過！');
process.exit(passed === total ? 0 : 1);
