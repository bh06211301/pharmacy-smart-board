// 店端效期「提醒」純函式單元測試（分支7：feature/shelf-expiry-reminder）。
// 直接 import ../shelf-expiry-logic.js（真實模組，不是複製貼上），改動該檔時這份測試會跟著跑真邏輯。
// 執行：node tools/test-shelf-expiry-reminder.mjs

import {
  normalizeDateForCompare_,
  isProductDiscontinued_,
  needsExpiryReminder,
  FV2_REMINDER_MONTHS_THRESHOLD_,
} from '../shelf-expiry-logic.js';

let total = 0, passed = 0;
function assertEqual(name, got, expect) {
  total++;
  const ok = JSON.stringify(got) === JSON.stringify(expect);
  if (ok) passed++;
  else console.error(`✗ ${name}\n  got:    ${JSON.stringify(got)}\n  expect: ${JSON.stringify(expect)}`);
}

// ==================== normalizeDateForCompare_ ====================
assertEqual('補零 YYYY-MM-DD 原樣保留', normalizeDateForCompare_('2026-01-05'), '2026-01-05');
assertEqual('未補零 YYYY/M/D 轉成補零 YYYY-MM-DD', normalizeDateForCompare_('2026/1/5'), '2026-01-05');
assertEqual('格式不明原樣傳回，不拋錯', normalizeDateForCompare_('不是日期'), '不是日期');
assertEqual('空值回傳空字串', normalizeDateForCompare_(''), '');
assertEqual('undefined 不拋錯，回傳空字串', normalizeDateForCompare_(undefined), '');

// ==================== 常數 ====================
assertEqual('預設門檻常數=4個月', FV2_REMINDER_MONTHS_THRESHOLD_, 4);

// ==================== isProductDiscontinued_（已停進判斷）====================
assertEqual('停售後沒再叫貨 → 已停進',
  isProductDiscontinued_(
    [{ productId: 'P1', date: '2026-01-01' }],
    [{ date: '2026/6/1', items: [{ productId: 'P1', reason: '停售' }] }],
    'P1'
  ), true);

assertEqual('停售後又叫貨（回頭進貨） → 不算已停進',
  isProductDiscontinued_(
    [{ productId: 'P1', date: '2026-07-01' }],
    [{ date: '2026/6/1', items: [{ productId: 'P1', reason: '停售' }] }],
    'P1'
  ), false);

assertEqual('退貨原因是庫存調整（非停售） → 不算已停進',
  isProductDiscontinued_(
    [{ productId: 'P1', date: '2026-01-01' }],
    [{ date: '2026/6/1', items: [{ productId: 'P1', reason: '庫存調整' }] }],
    'P1'
  ), false);

assertEqual('從未退貨過 → 不算已停進', isProductDiscontinued_([{ productId: 'P1', date: '2026-01-01' }], [], 'P1'), false);

// ==================== needsExpiryReminder（組合規則）====================
{
  // 已停進排除：即使超過門檻且沒有記錄，已停進的產品也不提醒
  const got = needsExpiryReminder({
    orders: [{ productId: 'P1', date: '2026-01-01' }],
    returns: [{ date: '2026/1/5', items: [{ productId: 'P1', reason: '停售' }] }],
    existingRecords: [],
    productId: 'P1', today: '2026-11-30',
  });
  assertEqual('已停進的產品不提醒（即使超過門檻、沒有任何記錄）', got, false);
}
{
  // 剛叫貨不提醒：距今不到4個月
  const got = needsExpiryReminder({
    orders: [{ productId: 'P1', date: '2026-10-01' }],
    returns: [], existingRecords: [],
    productId: 'P1', today: '2026-11-30',
  });
  assertEqual('剛叫貨（不到門檻月數）不提醒', got, false);
}
{
  // 有較新實看不提醒：實看記錄日期晚於最近一次叫貨日
  const got = needsExpiryReminder({
    orders: [{ productId: 'P1', date: '2026-01-01' }],
    returns: [],
    existingRecords: [{ productId: 'P1', source: '實看', recordDate: '2026-06-01' }],
    productId: 'P1', today: '2026-11-30',
  });
  assertEqual('實看記錄晚於最近叫貨日 → 不提醒', got, false);
}
{
  // 手動指定也算「實看」同等級，一樣能擋掉提醒
  const got = needsExpiryReminder({
    orders: [{ productId: 'P1', date: '2026-01-01' }],
    returns: [],
    existingRecords: [{ productId: 'P1', source: '手動指定', recordDate: '2026-06-01' }],
    productId: 'P1', today: '2026-11-30',
  });
  assertEqual('手動指定記錄晚於最近叫貨日 → 不提醒', got, false);
}
{
  // 實看記錄早於最近叫貨日（叫貨之後沒再看過）→ 仍要提醒
  const got = needsExpiryReminder({
    orders: [{ productId: 'P1', date: '2026-07-01' }],
    returns: [],
    existingRecords: [{ productId: 'P1', source: '實看', recordDate: '2026-01-01' }],
    productId: 'P1', today: '2026-11-30',
  });
  assertEqual('實看記錄早於最近叫貨日（叫貨後沒再看過） → 要提醒', got, true);
}
{
  // 沒有記錄會提醒：完全沒有任何實看/手動指定記錄，且已超過門檻
  const got = needsExpiryReminder({
    orders: [{ productId: 'P1', date: '2026-01-01' }],
    returns: [], existingRecords: [],
    productId: 'P1', today: '2026-11-30',
  });
  assertEqual('完全沒有記錄，且超過門檻 → 要提醒', got, true);
}
{
  // 推估記錄不算「實看」，不能擋掉提醒
  const got = needsExpiryReminder({
    orders: [{ productId: 'P1', date: '2026-01-01' }],
    returns: [],
    existingRecords: [{ productId: 'P1', source: '推估', recordDate: '2026-10-01' }],
    productId: 'P1', today: '2026-11-30',
  });
  assertEqual('推估記錄不算實看，不能擋掉提醒（跟完全沒記錄一樣要提醒）', got, true);
}
{
  // 日期格式：orders用補零'YYYY-MM-DD'，returns用未補零'YYYY/M/D'，混用時仍要正確判斷
  const got = needsExpiryReminder({
    orders: [{ productId: 'P1', date: '2026-01-01' }],
    returns: [{ date: '2026/1/5', items: [{ productId: 'P1', reason: '停售' }] }], // 停售在叫貨之後
    existingRecords: [],
    productId: 'P1', today: '2026-11-30',
  });
  assertEqual('日期格式混用（補零orders vs 未補零returns）仍正確判斷為已停進，不提醒', got, false);
}
{
  // 門檻邊界值：剛好等於門檻月數 → 應該提醒（>=門檻）
  const got = needsExpiryReminder({
    orders: [{ productId: 'P1', date: '2026-07-30' }], // 到2026-11-30剛好4個月
    returns: [], existingRecords: [],
    productId: 'P1', today: '2026-11-30', monthsThreshold: 4,
  });
  assertEqual('剛好等於門檻月數（4個月整）→ 要提醒', got, true);
}
{
  // 門檻邊界值：不到門檻月數（差幾天不滿4個月）→ 不提醒
  const got = needsExpiryReminder({
    orders: [{ productId: 'P1', date: '2026-08-01' }], // 到2026-11-30只有3個月多
    returns: [], existingRecords: [],
    productId: 'P1', today: '2026-11-30', monthsThreshold: 4,
  });
  assertEqual('不滿4個月（3個月多）→ 不提醒', got, false);
}
{
  // 自訂門檻：3個月門檻下，距今3個月整就該提醒（比預設4個月更敏感）
  const got = needsExpiryReminder({
    orders: [{ productId: 'P1', date: '2026-08-30' }],
    returns: [], existingRecords: [],
    productId: 'P1', today: '2026-11-30', monthsThreshold: 3,
  });
  assertEqual('自訂門檻3個月：剛好3個月整 → 要提醒', got, true);
}
{
  // 沒叫過這個產品 → 不提醒（沒有基準日期）
  const got = needsExpiryReminder({
    orders: [], returns: [], existingRecords: [],
    productId: 'P1', today: '2026-11-30',
  });
  assertEqual('沒叫過這個產品 → 不提醒', got, false);
}
assertEqual('缺 productId 不拋錯，回傳false', needsExpiryReminder({ orders: [], today: '2026-11-30' }), false);
assertEqual('缺 today 不拋錯，回傳false', needsExpiryReminder({ orders: [], productId: 'P1' }), false);
assertEqual('完全沒給參數不拋錯，回傳false', needsExpiryReminder(), false);

// ============================================================
// 以下複製自 field-v2.html（沒有 module export，跟 test-shelf-expiry-ui.mjs 同一套慣例）：
// fv2NeedsExpiryReminder_ 跟上面 import 的 needsExpiryReminder 邏輯完全一致，只是欄位命名跟
// 日期正規化函式名稱是field-v2.html自己的版本（fv2NormalizeDateForCompare_等），改動任一邊的
// 規則時兩邊都要同步更新。這裡額外測「該檢查」篩選跟排序（UI層專屬邏輯，shelf-expiry-logic.js
// 沒有這兩個，純粹是畫面篩選/排序，不需要放進共用模組）。
// ============================================================
function fv2NormalizeDateForCompare_(raw) {
  const s = String(raw || '').trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (!m) m = s.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
  if (!m) return s;
  return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
}
function fv2LastDiscontinuedReturnDate_(returns, productId) {
  let latest = null;
  (returns || []).forEach(ret => {
    (ret.items || []).forEach(item => {
      if (item.productId === productId && item.reason === '停售' && ret.date) {
        const d = fv2NormalizeDateForCompare_(ret.date);
        if (!latest || d > latest) latest = d;
      }
    });
  });
  return latest;
}
function fv2LastOrderDate_(orders, productId) {
  let latest = null;
  (orders || []).forEach(o => {
    if (o.productId === productId && o.date) {
      const d = fv2NormalizeDateForCompare_(o.date);
      if (!latest || d > latest) latest = d;
    }
  });
  return latest;
}
function fv2IsDiscontinued_(orders, returns, productId) {
  const discDate = fv2LastDiscontinuedReturnDate_(returns, productId);
  if (!discDate) return false;
  const lastOrder = fv2LastOrderDate_(orders, productId);
  return !(lastOrder && lastOrder > discDate);
}
const FV2_COPY_REMINDER_MONTHS_THRESHOLD_ = 4;
function fv2CalendarMonthsBetween_(todayIso, lastDateIso) {
  const today = new Date(todayIso + 'T00:00:00');
  const last = new Date(lastDateIso + 'T00:00:00');
  let months = (today.getFullYear() - last.getFullYear()) * 12 + (today.getMonth() - last.getMonth());
  if (today.getDate() < last.getDate()) {
    const lastDayOfTodayMonth = new Date(today.getFullYear(), today.getMonth() + 1, 0).getDate();
    if (today.getDate() !== lastDayOfTodayMonth) months -= 1;
  }
  return months;
}
function fv2LatestObservationDate_(existingRecords, productId) {
  let latest = null;
  (existingRecords || []).forEach(r => {
    if (r.productId === productId && (r.source === '實看' || r.source === '手動指定')) {
      const d = fv2NormalizeDateForCompare_(r.recordDate);
      if (!latest || d > latest) latest = d;
    }
  });
  return latest;
}
function fv2NeedsExpiryReminder_(orders, returns, existingRecords, productId, todayIso, monthsThreshold) {
  if (fv2IsDiscontinued_(orders, returns, productId)) return false;
  const lastOrderDate = fv2LastOrderDate_(orders, productId);
  if (!lastOrderDate) return false;
  const threshold = monthsThreshold == null ? FV2_COPY_REMINDER_MONTHS_THRESHOLD_ : monthsThreshold;
  if (fv2CalendarMonthsBetween_(todayIso, lastOrderDate) < threshold) return false;
  const obsDate = fv2LatestObservationDate_(existingRecords, productId);
  if (!obsDate) return true;
  return obsDate < lastOrderDate;
}
function fv2ApplyShelfExpiryFilter_(rows, filter) {
  if (filter === 'unrecorded') return rows.filter(r => !r.isRecorded);
  if (filter === 'recorded') return rows.filter(r => r.isRecorded);
  if (filter === 'nearexpiry') return rows.filter(r => !!r.lastRecord && r.isNearExpiry);
  if (filter === 'needcheck') return rows.filter(r => r.needsCheck);
  return rows;
}

// ==================== field-v2.html 複本：fv2NeedsExpiryReminder_ 跟 import 的版本行為一致 ====================
assertEqual('field-v2複本：已停進不提醒',
  fv2NeedsExpiryReminder_(
    [{ productId: 'P1', date: '2026-01-01' }],
    [{ date: '2026/6/1', items: [{ productId: 'P1', reason: '停售' }] }],
    [], 'P1', '2026-11-30'
  ), false);
assertEqual('field-v2複本：沒有記錄且超過門檻要提醒',
  fv2NeedsExpiryReminder_([{ productId: 'P1', date: '2026-01-01' }], [], [], 'P1', '2026-11-30'), true);
assertEqual('field-v2複本：有較新實看不提醒',
  fv2NeedsExpiryReminder_(
    [{ productId: 'P1', date: '2026-01-01' }], [],
    [{ productId: 'P1', source: '實看', recordDate: '2026-06-01' }],
    'P1', '2026-11-30'
  ), false);
assertEqual('field-v2複本：日期格式(YYYY-MM-DD訂單 vs YYYY/M/D退貨)混用仍正確判斷',
  fv2NeedsExpiryReminder_(
    [{ productId: 'P1', date: '2026-01-01' }],
    [{ date: '2026/1/5', items: [{ productId: 'P1', reason: '停售' }] }],
    [], 'P1', '2026-11-30'
  ), false);

// ==================== 「該檢查」篩選＋排序（UI層）====================
{
  const rows = [
    { productId: 'P1', needsCheck: false, lastOrderDate: '2026-01-01' },
    { productId: 'P2', needsCheck: true, lastOrderDate: '2026-03-01' },
    { productId: 'P3', needsCheck: true, lastOrderDate: '2026-01-15' },
  ];
  assertEqual('該檢查篩選只留needsCheck=true', fv2ApplyShelfExpiryFilter_(rows, 'needcheck').map(r => r.productId), ['P2', 'P3']);
}
{
  // 排序邏輯跟 fv2RenderRowList_ 裡的一致：依最近叫貨時間由舊到新（最久沒叫貨、最需要檢查的在前）
  const rows = [
    { productId: 'P1', needsCheck: true, lastOrderDate: '2026-03-01' },
    { productId: 'P2', needsCheck: true, lastOrderDate: '2026-01-01' },
    { productId: 'P3', needsCheck: true, lastOrderDate: '2026-02-01' },
  ];
  const sorted = rows.slice().sort((a, b) => (a.lastOrderDate || '').localeCompare(b.lastOrderDate || ''));
  assertEqual('該檢查依最近叫貨時間由舊到新排序（最久沒叫貨排最前面）', sorted.map(r => r.productId), ['P2', 'P3', 'P1']);
}

console.log(`${passed}/${total} passed`);
if (passed !== total) process.exit(1);
