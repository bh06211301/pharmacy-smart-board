// 2026-12-03：planner.html「今天有出貨」（修正版：借出日期＝今天）＋「建議加入併進區卡片」
// 純邏輯測試。跟 test-today-skip-stop.mjs 同一個慣例：複製貼上 planner.html 的純邏輯片段，
// 不是 import（planner.html 只是一份內嵌 <script> 的靜態頁面，沒有對外匯出）。改動 planner.html
// 的 consignmentVisibleForPlanDate_／groupCandidatesByRegion_／todayIsoTaipei_／
// isoDateDiffDays_／isWithinRecentCalendarDays_／groupShipTodayByStore_ 時，這份測試要同步複製貼上。
// 執行：node tools/test-planner-ship-today-and-recon-zones.mjs

// ---- 原封不動複製自 planner.html（2026-12-03 修正版）----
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
function isoDateDiffDays_(fromIso, toIso) {
  const toMs = s => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d, 12); };
  return Math.round((toMs(toIso) - toMs(fromIso)) / 86400000);
}
function isWithinRecentCalendarDays_(dateIso, todayIso, days) {
  if (!dateIso) return false;
  const diff = isoDateDiffDays_(dateIso, todayIso);
  return diff >= 0 && diff < days;
}
function groupShipTodayByStore_(canMailOrders, todayIso, days) {
  const mainOrders = canMailOrders.filter(o => o.borrowDate === todayIso);
  const fallbackOrders = canMailOrders.filter(o => !o.borrowDate && isWithinRecentCalendarDays_(o.orderDate, todayIso, days));
  const byStore = {};
  mainOrders.forEach(o => {
    const g = byStore[o.storeId] || (byStore[o.storeId] = { storeId: o.storeId, storeName: o.storeName, orders: [], totalAmount: 0 });
    g.orders.push(o);
    g.totalAmount += o.totalAmount || 0;
  });
  return { main: Object.values(byStore), fallback: fallbackOrders };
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

// ============================================================
// 2. 台北時區「今天」換算邊界（todayIsoTaipei_）——10/31 23:59 與 11/1 00:00 台北時間
// ============================================================
{
  const taipei20261031_2359 = Date.UTC(2026, 9, 31, 15, 59, 0); // 台北 10/31 23:59
  assertEqual('台北 10/31 23:59 算出來還是 10/31', todayIsoTaipei_(taipei20261031_2359), '2026-10-31');
}
{
  const taipei20261101_0000 = Date.UTC(2026, 9, 31, 16, 0, 0); // 台北 11/1 00:00
  assertEqual('台北 11/1 00:00 算出來是 11/1（跨到新的一天）', todayIsoTaipei_(taipei20261101_0000), '2026-11-01');
}
{
  // UTC 還是 10/31 23:59，但台北已經是 11/1 早上 7:59——驗證不是用 UTC 年月日判斷。
  const utc20261031_2359 = Date.UTC(2026, 9, 31, 23, 59, 0);
  assertEqual('UTC 還是 10/31，但台北已經是 11/1，不能用 UTC 年月日判斷', todayIsoTaipei_(utc20261031_2359), '2026-11-01');
}
{
  // 台北凌晨最早一刻：00:00（= UTC 前一天 16:00）跟台北深夜最後一刻 23:59（= UTC 當天 15:59）
  // 都要落在同一個台北日期，不能因為剛好卡在日期字串邊界附近就算錯一天。
  const taipeiMidnight = Date.UTC(2026, 11, 3, 16, 0, 0);     // 台北 12/4 00:00
  const taipeiLateNight = Date.UTC(2026, 11, 3, 15, 59, 0);   // 台北 12/3 23:59
  assertEqual('台北凌晨 00:00 是新的一天', todayIsoTaipei_(taipeiMidnight), '2026-12-04');
  assertEqual('台北深夜 23:59 還是當天', todayIsoTaipei_(taipeiLateNight), '2026-12-03');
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
    { item: { id: 'C005', region: null } },
    { item: { id: 'C006' } },
  ];
  const map = groupCandidatesByRegion_(candidates);
  assertEqual('north 區 2 家', map.north.map(c => c.item.id), ['C001', 'C002']);
  assertEqual('south 區 1 家', map.south.map(c => c.item.id), ['C003']);
  assertEqual('沒歸到任何區的店（region=other／null／缺欄位）全部歸進 other', map.other.map(c => c.item.id), ['C004', 'C005', 'C006']);
}
assertEqual('空清單分桶後是空物件', groupCandidatesByRegion_([]), {});

// ============================================================
// 4. 今天出貨分組（groupShipTodayByStore_）——借出日期＝今天、歸還空白（canMail 本身保證）
// ============================================================
const TODAY = '2026-12-03';
{
  // 真實案例改編（2026-12-03 用 gviz 唯讀查證）：躍獅芳心藥局 C112 訂單日期 12/2、借出日期
  // 12/3（今天）、歸還空白、canMail（還沒比對到送貨拜訪）——這就是主清單要抓到的正例。
  const orders = [
    { orderNo: 'O1', storeId: 'C112', storeName: '躍獅芳心藥局', orderDate: '2026-12-02', borrowDate: '2026-12-03', totalAmount: 1000 },
  ];
  const { main, fallback } = groupShipTodayByStore_(orders, TODAY, 3);
  assertEqual('借出日期＝今天的單進主清單', main.map(g => g.storeId), ['C112']);
  assertEqual('主清單不含備援清單的單', fallback, []);
}
{
  // 真實案例改編：天杏藥局 C076 訂單日期 12/2、借出日期還空白、canMail——這是備援清單的正例
  // （還沒印帳單，近3個日曆日內建立）。
  const orders = [
    { orderNo: 'O2', storeId: 'C076', storeName: '天杏藥局', orderDate: '2026-12-02', borrowDate: null, totalAmount: 500 },
  ];
  const { main, fallback } = groupShipTodayByStore_(orders, TODAY, 3);
  assertEqual('借出日期空白但在3個日曆日內的單進備援清單', fallback.map(o => o.storeId), ['C076']);
  assertEqual('不會出現在主清單', main, []);
}
{
  // 借出日期空白但訂單日期超過3個日曆日（備援視窗以外）——兩邊都不列，不是系統能自動抓到的範圍。
  const orders = [
    { orderNo: 'O3', storeId: 'C999', storeName: '太舊了', orderDate: '2026-11-25', borrowDate: null, totalAmount: 300 },
  ];
  const { main, fallback } = groupShipTodayByStore_(orders, TODAY, 3);
  assertEqual('超過備援視窗的單兩邊都不列', { main, fallback }, { main: [], fallback: [] });
}
{
  // 借出日期是「之前」某一天（不是今天）、也不是空白——例如昨天就印過單但還沒比對到送貨拜訪，
  // 這種不該出現在今天的主清單（今天沒印新帳單），也不該進備援清單（已經印過，不是「尚未印」）。
  const orders = [
    { orderNo: 'O4', storeId: 'C888', storeName: '昨天印過', orderDate: '2026-12-01', borrowDate: '2026-12-02', totalAmount: 200 },
  ];
  const { main, fallback } = groupShipTodayByStore_(orders, TODAY, 3);
  assertEqual('借出日期是過去某天（非今天、非空白）兩邊都不列', { main, fallback }, { main: [], fallback: [] });
}
{
  // 多單合併：同一家店今天印了兩張帳單，合併成一列，張數跟金額要加總，不是分開列兩筆。
  const orders = [
    { orderNo: 'O5', storeId: 'C500', storeName: '合併店', orderDate: '2026-12-03', borrowDate: '2026-12-03', totalAmount: 1200 },
    { orderNo: 'O6', storeId: 'C500', storeName: '合併店', orderDate: '2026-12-02', borrowDate: '2026-12-03', totalAmount: 800 },
  ];
  const { main } = groupShipTodayByStore_(orders, TODAY, 3);
  assertEqual('合併成一列', main.length, 1);
  assertEqual('兩張單都在同一列的 orders 裡', main[0].orders.map(o => o.orderNo).sort(), ['O5', 'O6']);
  assertEqual('金額合計正確', main[0].totalAmount, 2000);
}
{
  // 備援清單邊界：days=3 代表今天、昨天、前天共3個日曆日，差距剛好3天（例如今天12/3看訂單
  // 11/30）要被排除在備援視窗外。
  assertTrue('差距0天（今天）在3日內', isWithinRecentCalendarDays_('2026-12-03', TODAY, 3));
  assertTrue('差距2天（前天）在3日內', isWithinRecentCalendarDays_('2026-12-01', TODAY, 3));
  assertTrue('差距3天不在3日內（邊界，不含）', !isWithinRecentCalendarDays_('2026-11-30', TODAY, 3));
  assertTrue('空字串/null 一律不算在範圍內', !isWithinRecentCalendarDays_(null, TODAY, 3) && !isWithinRecentCalendarDays_('', TODAY, 3));
}

// ============================================================
// 5. 老爸的店：handleRedSlips 伺服端已經排除，不會出現在 canMail 清單裡，分組函式不用再處理
// （這裡驗證「輸入裡本來就沒有老爸的店」這個假設成立時，輸出自然也不會有，不用額外濾一次）。
// ============================================================
{
  const orders = [
    { orderNo: 'O7', storeId: 'C999', storeName: '一般客戶', orderDate: '2026-12-03', borrowDate: TODAY, totalAmount: 100 },
  ]; // 若老爸的店混進來，這裡的輸入就不會是乾淨的——伺服端排除發生在更上游，不是這支函式的職責
  const { main } = groupShipTodayByStore_(orders, TODAY, 3);
  assertEqual('乾淨輸入（已排除老爸）照常分組', main.map(g => g.storeId), ['C999']);
}

console.log(`\n共 ${total} 筆斷言，通過 ${passed} 項`);
console.log(passed === total ? '全部通過' : '有測試沒過！');
process.exit(passed === total ? 0 : 1);
