// 2026-11-28~30（分支4/5）：驗證店端效期獨立畫面（field-v2.html）的純邏輯——
// 效期年月輸入正規化、每產品取「目前有效」一筆、冪等識別、送出 payload 組裝（含
// expiryKey）、品名＋特徵合併顯示與搜尋同品名分組、效期庫批次的資料品質分類與依產品篩選
// 排序、?shelf=1&pharmacy= 捷徑參數解析（含惡意字串）、worker.js 讀取產品效期庫的 export
// CSV 解析與欄位對不上時的退回行為、在架/已停進判斷、快到期判斷、延遲送出＋復原佇列（可
// 注入時間來源，不用真的等5秒）、年份月份快選、條碼正規化與對應。
// field-v2.html 部分：跟實作保持同一份邏輯（複製貼上，不是 import——field-v2.html 沒有對外
// 匯出函式，比照 test-tag-followup-rules.mjs／test-shelf-expiry-write.mjs 的既有慣例）。
// worker.js 的 CSV 解析部分：通用轉換函式（parseExportCsv_ 等）直接 import 真實模組
// order-csv-reader.js（跟 tools/test-order-csv-reader.mjs 同作法），只有 worker.js 裡
// EXPIRY_BANK_COLUMN_TYPES_／parseExpiryBankCsv_ 這兩個效期庫專屬的部分複製貼上（worker.js
// 不是獨立模組，沒辦法直接 import）。
// 執行：node tools/test-shelf-expiry-ui.mjs

import { parseExportCsv_, validateCsvHeader_, exportRowsToGvizShape_ } from '../order-csv-reader.js';

// ---- 複製自 worker.js 的 EXPIRY_BANK_COLUMN_TYPES_／parseExpiryBankCsv_ ----
const EXPIRY_BANK_COLUMN_TYPES_ = {
  '效期ID': 'string',
  '產品編號': 'string',
  '效期日期': 'date',
  '批號': 'string',
  '備註': 'string',
  '效期照片': 'string',
  '掃描輸入器': 'string',
};
function parseExpiryBankCsv_(text) {
  if (/accounts\.google\.com|ServiceLogin/.test(text) || /^<!DOCTYPE html|^<html/i.test(text.trim())) {
    return { ok: false, reason: 'export CSV 回應是登入頁（分頁未開放「知道連結的人可檢視」或gid不對）' };
  }
  const table = parseExportCsv_(text);
  const header = table[0] || [];
  if (!header.length) return { ok: false, reason: 'export CSV 沒有標題列' };
  const headerCheck = validateCsvHeader_(header, EXPIRY_BANK_COLUMN_TYPES_);
  if (!headerCheck.ok) return { ok: false, reason: `CSV標題列跟schema不符，不信任這份資料：${headerCheck.reason}` };
  const dataRows = table.slice(1).filter(r => !(r.length === 1 && r[0] === ''));
  const shape = exportRowsToGvizShape_(header, dataRows, EXPIRY_BANK_COLUMN_TYPES_);
  return { ok: true, rows: shape.rows, colMap: shape.colMap };
}

// ---- 複製自 field-v2.html 的 fv2NormalizeExpiryInput_ ----
function fv2NormalizeExpiryInput_(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return { ok: false, error: '請輸入效期年月' };
  let yy, mm, m;
  if ((m = s.match(/^(\d{4})\/(\d{1,2})$/))) { yy = m[1].slice(2); mm = m[2]; }
  else if ((m = s.match(/^(\d{2})\/(\d{1,2})$/))) { yy = m[1]; mm = m[2]; }
  else if ((m = s.match(/^(\d{4})$/))) { yy = s.slice(0, 2); mm = s.slice(2, 4); }
  else return { ok: false, error: '看不懂的格式，請用「28/05」或「2805」這種寫法' };
  const mmNum = parseInt(mm, 10);
  if (!mmNum || mmNum < 1 || mmNum > 12) return { ok: false, error: '月份要在 1~12 之間' };
  const yearMonth = `${yy.padStart(2, '0')}/${String(mmNum).padStart(2, '0')}`;
  const displayText = `20${yy.padStart(2, '0')} 年 ${mmNum} 月`;
  return { ok: true, yearMonth, displayText };
}

// ---- 複製自 field-v2.html 的 fv2PickCurrentShelfExpiryRecords_ ----
const FV2_SHELF_EXPIRY_SOURCE_PRIORITY_ = { '手動指定': 3, '實看': 2, '推估': 1 };
function fv2PickCurrentShelfExpiryRecords_(records) {
  const byProduct = {};
  (records || []).forEach(r => {
    const existing = byProduct[r.productId];
    if (!existing) { byProduct[r.productId] = r; return; }
    const pNew = FV2_SHELF_EXPIRY_SOURCE_PRIORITY_[r.source] || 0;
    const pOld = FV2_SHELF_EXPIRY_SOURCE_PRIORITY_[existing.source] || 0;
    if (pNew > pOld) { byProduct[r.productId] = r; return; }
    if (pNew === pOld && String(r.recordDate || '') > String(existing.recordDate || '')) {
      byProduct[r.productId] = r;
    }
  });
  return byProduct;
}

// ---- 複製自 field-v2.html 的 fv2EnsureIdempotentId_ ----
function fv2EnsureIdempotentId_(currentId, generator) { return currentId || generator(); }

// ---- 複製自 field-v2.html 的 fv2ShelfExpiryPayload_ ----
function fv2ShelfExpiryPayload_({ recordId, storeId, productId, expiryYearMonth, source, outOfStock, note, recordDate, sheetName, expiryKey }) {
  return {
    recordId, storeId, productId, expiryYearMonth, source,
    outOfStock: !!outOfStock, note: note || '', recordDate, sheetName,
    expiryKey: expiryKey || '',
  };
}

// ---- 複製自 field-v2.html 的 fv2ProductDisplayLabel_ ----
function fv2ProductDisplayLabel_(name, feature) {
  const n = name || '';
  const f = (feature || '').trim();
  return (f && f !== n) ? `${n}（${f}）` : n;
}

// ---- 複製自 field-v2.html 的 fv2ShelfExpiryFilterProducts_ ----
function fv2ShelfExpiryFilterProducts_(all, q) {
  if (!q) return all;
  return all.filter(p => (p.productName || '').indexOf(q) >= 0 || (p.feature || '').indexOf(q) >= 0);
}

// ---- 複製自 field-v2.html 的 fv2ClassifyExpiryBankBatch_ ----
function fv2ClassifyExpiryBankBatch_(batch, validProductIds) {
  const pid = (batch.productId || '').trim();
  let dataIssue = null;
  if (!pid) dataIssue = '產品編號空白';
  else if (validProductIds && !validProductIds.has(pid)) dataIssue = '產品編號不在產品清單內';
  return { ...batch, dataIssue };
}

// ---- 複製自 field-v2.html 的 fv2GroupExpiryBankForProduct_ ----
function fv2GroupExpiryBankForProduct_(batches, productId, todayIso) {
  const matched = (batches || []).filter(b => !b.dataIssue && b.productId === productId);
  const valid = matched.filter(b => !b.expiryDateIso || b.expiryDateIso >= todayIso)
    .sort((a, b) => (a.expiryDateIso || '').localeCompare(b.expiryDateIso || ''));
  const expired = matched.filter(b => b.expiryDateIso && b.expiryDateIso < todayIso)
    .sort((a, b) => (b.expiryDateIso || '').localeCompare(a.expiryDateIso || ''));
  return { valid, expired };
}

// ---- 複製自 field-v2.html 的 fv2ParseShelfShortcut_ ----
function fv2ParseShelfShortcut_(search) {
  const params = new URLSearchParams(search);
  return { shelf: params.get('shelf') === '1', pharmacy: params.get('pharmacy') || '' };
}

// ---- 複製自 field-v2.html 的快到期判斷 ----
const FV2_NEAR_EXPIRY_MONTHS_ = 6;
function fv2MonthsUntilExpiry_(yearMonth, todayIso) {
  const m = String(yearMonth || '').match(/^(\d{2})\/(\d{2})$/);
  if (!m || !todayIso) return null;
  const expYear = 2000 + parseInt(m[1], 10), expMonth = parseInt(m[2], 10);
  const td = new Date(todayIso + 'T00:00:00');
  if (isNaN(td.getTime())) return null;
  return (expYear - td.getFullYear()) * 12 + (expMonth - (td.getMonth() + 1));
}
function fv2IsNearExpiry_(yearMonth, todayIso, monthsThreshold) {
  const months = fv2MonthsUntilExpiry_(yearMonth, todayIso);
  if (months === null) return false;
  return months <= (monthsThreshold == null ? FV2_NEAR_EXPIRY_MONTHS_ : monthsThreshold);
}

// ---- 複製自 field-v2.html 的已停進判斷 ----
// 2026-11-30：orders[].date 是補零 'YYYY-MM-DD'，returns[].date 是 parseGvizDate() 吐出的
// 未補零 'YYYY/M/D'，兩邊格式不一樣，字串直接比大小在跨月/跨年時會比錯，手動驗證時發現，
// 兩邊都要先正規化才能正確比較。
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

// ---- 複製自 field-v2.html 的提醒規則（分支7：feature/shelf-expiry-reminder）----
const FV2_REMINDER_MONTHS_THRESHOLD_ = 4;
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
  const threshold = monthsThreshold == null ? FV2_REMINDER_MONTHS_THRESHOLD_ : monthsThreshold;
  if (fv2CalendarMonthsBetween_(todayIso, lastOrderDate) < threshold) return false;
  const obsDate = fv2LatestObservationDate_(existingRecords, productId);
  if (!obsDate) return true;
  return obsDate < lastOrderDate;
}

// ---- 複製自 field-v2.html 的同品名分組 ----
function fv2GroupProductsByName_(products) {
  const byName = {};
  (products || []).forEach(p => {
    const key = p.productName || p.productId;
    byName[key] = byName[key] || [];
    byName[key].push(p);
  });
  const result = [];
  Object.keys(byName).forEach(name => {
    const members = byName[name];
    if (members.length >= 2) result.push({ type: 'group', name, members });
    else result.push({ type: 'single', row: members[0] });
  });
  return result;
}

// ---- 複製自 field-v2.html 的「今天是否已記錄」判斷：進度/排序/篩選用的是「今天」，不是
// 「有沒有記過」；跟 fv2PickCurrentShelfExpiryRecords_ 挑的「目前有效」是分開的兩件事 ----
function fv2HasRecordToday_(records, productId, todayIso) {
  return (records || []).some(r => r.productId === productId && fv2NormalizeDateForCompare_(r.recordDate) === todayIso);
}
// ---- 複製自 field-v2.html 的清單組裝／排序／篩選／進度 ----
function fv2BuildShelfExpiryRows_(products, orders, returns, existingRecords, todayIso) {
  const pickedByProduct = fv2PickCurrentShelfExpiryRecords_(existingRecords);
  const orderedIds = new Set((orders || []).map(o => o.productId).filter(Boolean));
  const active = [], discontinued = [];
  (products || []).forEach(p => {
    if (!orderedIds.has(p.productId)) return;
    const current = pickedByProduct[p.productId] || null;
    const row = {
      productId: p.productId, productName: p.productName, feature: p.feature || '',
      lastOrderDate: fv2LastOrderDate_(orders, p.productId),
      isRecorded: fv2HasRecordToday_(existingRecords, p.productId, todayIso),
      lastRecord: current,
      currentExpiry: current ? current.expiryYearMonth : null,
      isNearExpiry: current ? fv2IsNearExpiry_(current.expiryYearMonth, todayIso) : false,
      needsCheck: fv2NeedsExpiryReminder_(orders, returns, existingRecords, p.productId, todayIso),
    };
    (fv2IsDiscontinued_(orders, returns, p.productId) ? discontinued : active).push(row);
  });
  const others = (products || []).filter(p => !orderedIds.has(p.productId))
    .map(p => ({ productId: p.productId, productName: p.productName, feature: p.feature || '' }));
  return { active, discontinued, others };
}
function fv2SortShelfExpiryRows_(rows) {
  const unrecorded = rows.filter(r => !r.isRecorded).sort((a, b) => (b.lastOrderDate || '').localeCompare(a.lastOrderDate || ''));
  const recorded = rows.filter(r => r.isRecorded).sort((a, b) => (a.currentExpiry || '').localeCompare(b.currentExpiry || ''));
  return [...unrecorded, ...recorded];
}
function fv2ApplyShelfExpiryFilter_(rows, filter) {
  if (filter === 'unrecorded') return rows.filter(r => !r.isRecorded);
  if (filter === 'recorded') return rows.filter(r => r.isRecorded);
  if (filter === 'nearexpiry') return rows.filter(r => !!r.lastRecord && r.isNearExpiry);
  if (filter === 'needcheck') return rows.filter(r => r.needsCheck);
  return rows;
}
function fv2ShelfExpiryProgress_(rows) {
  const total = rows.length;
  const done = rows.filter(r => r.isRecorded).length;
  return { done, total, pct: total ? Math.round(done / total * 100) : 0 };
}

// ---- 複製自 field-v2.html 的延遲送出佇列（時間來源可注入） ----
function fv2CreateDeferredQueue_(flushFn) {
  const pending = new Map();
  let seq = 0;
  return {
    enqueue(item, delayMs, timerApi) {
      timerApi = timerApi || { setTimeout, clearTimeout };
      const id = 'dq' + (++seq);
      const timer = timerApi.setTimeout(() => { pending.delete(id); flushFn(item); }, delayMs);
      pending.set(id, { item, timer, clear: timerApi.clearTimeout });
      return id;
    },
    undo(id) {
      const entry = pending.get(id);
      if (!entry) return false;
      entry.clear(entry.timer);
      pending.delete(id);
      return true;
    },
    flushAll() {
      const items = [];
      pending.forEach(entry => { entry.clear(entry.timer); items.push(entry.item); });
      pending.clear();
      items.forEach(flushFn);
    },
    size() { return pending.size; },
  };
}

// ---- 複製自 field-v2.html 的年份快選／年月轉換 ----
function fv2ManualYearOptions_(thisYear) {
  const years = []; for (let i = 0; i < 7; i++) years.push(thisYear + i);
  return years;
}
function fv2YearMonthToPayload_(year, month) {
  if (!year || !month) return null;
  return `${String(year % 100).padStart(2, '0')}/${String(month).padStart(2, '0')}`;
}

// ---- 複製自 field-v2.html 的條碼正規化／索引／比對 ----
function fv2NormalizeBarcode_(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  return digits.length === 12 ? '0' + digits : digits;
}
function fv2BuildBarcodeIndex_(pairsArrays) {
  const index = {};
  (pairsArrays || []).forEach(pairs => {
    (pairs || []).forEach(p => {
      const code = fv2NormalizeBarcode_(p.barcode != null ? p.barcode : p.scanCode);
      const pid = (p.productId || '').trim();
      if (!code || !pid) return;
      index[code] = index[code] || new Set();
      index[code].add(pid);
    });
  });
  return index;
}
function fv2MatchBarcode_(rawCode, index) {
  const code = fv2NormalizeBarcode_(rawCode);
  if (!code || !index[code]) return [];
  return Array.from(index[code]);
}

let total = 0;
let passed = 0;
function assertEqual(name, got, expect) {
  total++;
  const gotStr = JSON.stringify(got);
  const expectStr = JSON.stringify(expect);
  const pass = gotStr === expectStr;
  if (pass) passed++;
  console.log(`${pass ? 'PASS' : 'FAIL'} - ${name}: got=${gotStr} expect=${expectStr}`);
}

// ==================== 效期年月正規化 ====================
assertEqual('28/05 → 28/05', fv2NormalizeExpiryInput_('28/05'), { ok: true, yearMonth: '28/05', displayText: '2028 年 5 月' });
assertEqual('28/5 → 28/05', fv2NormalizeExpiryInput_('28/5'), { ok: true, yearMonth: '28/05', displayText: '2028 年 5 月' });
assertEqual('2805 → 28/05', fv2NormalizeExpiryInput_('2805'), { ok: true, yearMonth: '28/05', displayText: '2028 年 5 月' });
assertEqual('2028/05 → 28/05', fv2NormalizeExpiryInput_('2028/05'), { ok: true, yearMonth: '28/05', displayText: '2028 年 5 月' });
assertEqual('2028/5 → 28/05', fv2NormalizeExpiryInput_('2028/5'), { ok: true, yearMonth: '28/05', displayText: '2028 年 5 月' });
assertEqual('前後有空白會先trim', fv2NormalizeExpiryInput_('  28/05  '), { ok: true, yearMonth: '28/05', displayText: '2028 年 5 月' });
assertEqual('月初 28/01', fv2NormalizeExpiryInput_('28/01'), { ok: true, yearMonth: '28/01', displayText: '2028 年 1 月' });
assertEqual('月底 28/12', fv2NormalizeExpiryInput_('28/12'), { ok: true, yearMonth: '28/12', displayText: '2028 年 12 月' });

const invalid2813 = fv2NormalizeExpiryInput_('2813');
assertEqual('2813（4位數但月份=13）不合法', invalid2813.ok, false);
assertEqual('2813 錯誤訊息是月份範圍', invalid2813.error, '月份要在 1~12 之間');

const invalid0 = fv2NormalizeExpiryInput_('0');
assertEqual('單獨 "0" 不合法', invalid0.ok, false);

const invalidBlank = fv2NormalizeExpiryInput_('   ');
assertEqual('空白（純空格）不合法', invalidBlank.ok, false);
assertEqual('空白錯誤訊息', invalidBlank.error, '請輸入效期年月');

const invalidEmpty = fv2NormalizeExpiryInput_('');
assertEqual('空字串不合法', invalidEmpty.ok, false);

const invalidUndef = fv2NormalizeExpiryInput_(undefined);
assertEqual('undefined 不合法，不拋錯', invalidUndef.ok, false);

const invalidMonth00 = fv2NormalizeExpiryInput_('28/00');
assertEqual('28/00 月份=0 不合法', invalidMonth00.ok, false);

const invalidGarbage = fv2NormalizeExpiryInput_('不是日期');
assertEqual('亂字串不合法，不拋錯', invalidGarbage.ok, false);
assertEqual('亂字串錯誤訊息是格式不明', invalidGarbage.error, '看不懂的格式，請用「28/05」或「2805」這種寫法');

const invalid5digit = fv2NormalizeExpiryInput_('28051');
assertEqual('5位數字不合法', invalid5digit.ok, false);

// ==================== 每產品取目前記錄：優先級 + 同級取最新 ====================
{
  const records = [
    { productId: 'P1', source: '推估', recordDate: '2026-11-01' },
    { productId: 'P1', source: '實看', recordDate: '2026-10-01' },
  ];
  const picked = fv2PickCurrentShelfExpiryRecords_(records);
  assertEqual('實看優先於推估（即使推估日期更新）', picked.P1.source, '實看');
}
{
  const records = [
    { productId: 'P1', source: '實看', recordDate: '2026-10-01' },
    { productId: 'P1', source: '手動指定', recordDate: '2026-09-01' },
  ];
  const picked = fv2PickCurrentShelfExpiryRecords_(records);
  assertEqual('手動指定優先於實看（即使實看日期更新）', picked.P1.source, '手動指定');
}
{
  const records = [
    { productId: 'P1', source: '實看', recordDate: '2026-10-01' },
    { productId: 'P1', source: '實看', recordDate: '2026-11-15' },
    { productId: 'P1', source: '實看', recordDate: '2026-10-20' },
  ];
  const picked = fv2PickCurrentShelfExpiryRecords_(records);
  assertEqual('同級（都實看）取最新記錄日期', picked.P1.recordDate, '2026-11-15');
}
{
  const records = [
    { productId: 'P1', source: '實看', recordDate: '2026-10-01' },
    { productId: 'P2', source: '推估', recordDate: '2026-10-01' },
  ];
  const picked = fv2PickCurrentShelfExpiryRecords_(records);
  assertEqual('不同產品各自獨立分組', Object.keys(picked).sort(), ['P1', 'P2']);
}
assertEqual('空陣列回傳空物件', fv2PickCurrentShelfExpiryRecords_([]), {});
assertEqual('undefined 不拋錯，回傳空物件', fv2PickCurrentShelfExpiryRecords_(undefined), {});

// ==================== 冪等識別 ====================
{
  let calls = 0;
  const gen = () => { calls++; return 'new-id-' + calls; };
  const first = fv2EnsureIdempotentId_(null, gen);
  assertEqual('沒有現有ID時呼叫產生器', first, 'new-id-1');
  const second = fv2EnsureIdempotentId_(first, gen);
  assertEqual('已有ID時沿用，不重新產生（同一次送出重試不會變兩筆）', second, 'new-id-1');
  assertEqual('產生器只被呼叫過一次', calls, 1);
}

// ==================== 送出 payload 組裝 ====================
{
  const payload = fv2ShelfExpiryPayload_({
    recordId: 'rec-1', storeId: 'C001', productId: 'P1', expiryYearMonth: '28/05',
    source: '手動指定', outOfStock: true, note: '測試備註', recordDate: '2026-11-28',
    sheetName: '店端效期_TEST', expiryKey: 'E12345',
  });
  assertEqual('payload 欄位齊全（含效期庫Key）', payload, {
    recordId: 'rec-1', storeId: 'C001', productId: 'P1', expiryYearMonth: '28/05',
    source: '手動指定', outOfStock: true, note: '測試備註', recordDate: '2026-11-28',
    sheetName: '店端效期_TEST', expiryKey: 'E12345',
  });
}
{
  const payload = fv2ShelfExpiryPayload_({
    recordId: 'rec-2', storeId: 'C001', productId: 'P1', expiryYearMonth: '28/05',
    source: '實看', outOfStock: undefined, note: undefined, recordDate: '2026-11-28', sheetName: undefined,
  });
  assertEqual('outOfStock 沒給時正規化成 false', payload.outOfStock, false);
  assertEqual('note 沒給時正規化成空字串', payload.note, '');
  assertEqual('sheetName 沒給時維持 undefined（正式模式，Worker決定分頁）', payload.sheetName, undefined);
  assertEqual('expiryKey 沒給時正規化成空字串（手動輸入，沒從效期庫挑）', payload.expiryKey, '');
}

// ==================== 品名＋特徵合併顯示 ====================
assertEqual('品名+特徵不同時合併顯示', fv2ProductDisplayLabel_('諾力維他鈣', '籃底黑人'), '諾力維他鈣（籃底黑人）');
assertEqual('特徵為空時只顯示品名', fv2ProductDisplayLabel_('諾力維他鈣', ''), '諾力維他鈣');
assertEqual('特徵跟品名相同時不重複顯示', fv2ProductDisplayLabel_('諾力維他鈣', '諾力維他鈣'), '諾力維他鈣');
assertEqual('特徵只有空白字元時視同沒有特徵', fv2ProductDisplayLabel_('諾力維他鈣', '   '), '諾力維他鈣');
assertEqual('品名為空時回傳空字串', fv2ProductDisplayLabel_('', '籃底黑人'), '（籃底黑人）');

// ==================== 搜尋同時比對品名與特徵 ====================
{
  const products = [
    { productId: 'P1', productName: '諾力維他鈣', feature: '籃底黑人' },
    { productId: 'P2', productName: '諾力維他鈣', feature: '單車黃色紅背景' },
    { productId: 'P3', productName: '新勇力優鈣', feature: '藍綠色背景' },
  ];
  assertEqual('沒有搜尋字串時回傳全部', fv2ShelfExpiryFilterProducts_(products, ''), products);
  assertEqual('搜尋品名文字比對到2筆', fv2ShelfExpiryFilterProducts_(products, '諾力').map(p => p.productId), ['P1', 'P2']);
  assertEqual('搜尋特徵文字（包裝描述）比對到1筆', fv2ShelfExpiryFilterProducts_(products, '籃底黑人').map(p => p.productId), ['P1']);
  assertEqual('搜尋不到任何品名或特徵時回傳空陣列', fv2ShelfExpiryFilterProducts_(products, '不存在的字串'), []);
}

// ==================== 效期庫批次：資料品質分類 ====================
{
  const validIds = new Set(['P1', 'P2']);
  assertEqual('產品編號正常時沒有dataIssue', fv2ClassifyExpiryBankBatch_({ productId: 'P1' }, validIds).dataIssue, null);
  assertEqual('產品編號空白標示「產品編號空白」', fv2ClassifyExpiryBankBatch_({ productId: '' }, validIds).dataIssue, '產品編號空白');
  assertEqual('產品編號只有空白字元也算空白', fv2ClassifyExpiryBankBatch_({ productId: '   ' }, validIds).dataIssue, '產品編號空白');
  assertEqual('產品編號不在清單內標示對應訊息', fv2ClassifyExpiryBankBatch_({ productId: 'P99' }, validIds).dataIssue, '產品編號不在產品清單內');
  assertEqual('沒有validProductIds時不判斷「不在清單內」（只檢查空白）', fv2ClassifyExpiryBankBatch_({ productId: 'P99' }, null).dataIssue, null);
}

// ==================== 效期庫批次：依產品篩選、已過期排除、排序 ====================
{
  const today = '2026-11-29';
  const batches = [
    fv2ClassifyExpiryBankBatch_({ expiryId: 'E1', productId: 'P1', expiryDateIso: '2028-01-03' }, new Set(['P1'])),
    fv2ClassifyExpiryBankBatch_({ expiryId: 'E2', productId: 'P1', expiryDateIso: '2027-06-27' }, new Set(['P1'])),
    fv2ClassifyExpiryBankBatch_({ expiryId: 'E3', productId: 'P1', expiryDateIso: '2025-06-27' }, new Set(['P1'])), // 已過期
    fv2ClassifyExpiryBankBatch_({ expiryId: 'E4', productId: 'P1', expiryDateIso: '2024-01-01' }, new Set(['P1'])), // 已過期（更早）
    fv2ClassifyExpiryBankBatch_({ expiryId: 'E5', productId: 'P2', expiryDateIso: '2028-01-01' }, new Set(['P1', 'P2'])), // 別的產品
    fv2ClassifyExpiryBankBatch_({ expiryId: 'E6', productId: '', expiryDateIso: '2028-01-01' }, new Set(['P1'])), // 資料待整理，不該出現
  ];
  const { valid, expired } = fv2GroupExpiryBankForProduct_(batches, 'P1', today);
  assertEqual('未過期批次只有P1的2筆，依日期由近到遠排序', valid.map(b => b.expiryId), ['E2', 'E1']);
  assertEqual('已過期批次只有P1的2筆，依日期由近到遠（最近過期排前面）', expired.map(b => b.expiryId), ['E3', 'E4']);
  assertEqual('沒有符合的產品時valid/expired都是空陣列', fv2GroupExpiryBankForProduct_(batches, 'P999', today).valid, []);
}

// ==================== ?shelf=1&pharmacy= 捷徑參數解析 ====================
assertEqual('shelf=1 且有pharmacy', fv2ParseShelfShortcut_('?shelf=1&pharmacy=C037'), { shelf: true, pharmacy: 'C037' });
assertEqual('沒有shelf參數時shelf為false', fv2ParseShelfShortcut_('?pharmacy=C037'), { shelf: false, pharmacy: 'C037' });
assertEqual('shelf=0不算開啟', fv2ParseShelfShortcut_('?shelf=0&pharmacy=C037'), { shelf: false, pharmacy: 'C037' });
assertEqual('shelf=true（非字串1）不算開啟', fv2ParseShelfShortcut_('?shelf=true&pharmacy=C037'), { shelf: false, pharmacy: 'C037' });
assertEqual('空字串時都是預設值', fv2ParseShelfShortcut_(''), { shelf: false, pharmacy: '' });
{
  // 惡意字串：只當成查表用的字串值，不拋錯、不做任何HTML解析——URLSearchParams本身就是
  // 安全的查詢字串解析器，不會把值當成HTML/JS執行，這裡只驗證「原樣取出字串、不崩潰」。
  const xssAttempt = fv2ParseShelfShortcut_('?shelf=1&pharmacy=' + encodeURIComponent('<script>alert(1)</script>'));
  assertEqual('pharmacy 帶 <script> 標籤時原樣取出字串（呼叫端只拿去查表，不插入innerHTML）', xssAttempt.pharmacy, '<script>alert(1)</script>');
  const quoteAttempt = fv2ParseShelfShortcut_('?shelf=1&pharmacy=' + encodeURIComponent(`C001"onclick="alert(1)`));
  assertEqual('pharmacy 帶引號/屬性注入字樣時原樣取出字串，不拋錯', quoteAttempt.pharmacy, 'C001"onclick="alert(1)');
  const encodedAttempt = fv2ParseShelfShortcut_('?shelf=1&pharmacy=%3Cimg%20src%3Dx%20onerror%3Dalert(1)%3E');
  assertEqual('pharmacy 帶編碼過的img onerror字樣時原樣取出字串，不拋錯', encodedAttempt.pharmacy, '<img src=x onerror=alert(1)>');
}

// ==================== worker.js 讀取效期庫的 export CSV 解析 ====================
const EXPIRY_BANK_HEADER_ = '效期ID,產品編號,效期日期,批號,備註,效期照片,掃描輸入器';
{
  const good = parseExpiryBankCsv_(
    `${EXPIRY_BANK_HEADER_}\n` +
    `e37a30c7,12A,2028/1/3,,,產品效期庫_Images/x.jpg,4711200680379\n`
  );
  assertEqual('正常CSV解析成功', good.ok, true);
  assertEqual('正常CSV解析出1列', good.rows.length, 1);
  assertEqual('colMap對應到正確欄位索引', good.colMap['產品編號'], 1);
}
{
  // 短列：有些列的尾端空欄在 export CSV 裡會被省略（例如只有「效期ID,產品編號,效期日期」
  // 3個值，後面4欄完全不出現，不是4個空字串）。exportRowsToGvizShape_ 本身就靠 rowArr[i]
  // 存取超出陣列長度時得到 undefined、exportCellToGvizValue_ 用 `raw ?? ''` 轉成空字串，
  // 不需要額外補程式碼——這裡驗證這個既有行為真的涵蓋短列情境，不是我自己假設。
  const shortRow = parseExpiryBankCsv_(`${EXPIRY_BANK_HEADER_}\n084f4b02,6CS,2029/3/29\n`);
  assertEqual('短列（只有3個值）解析不拋錯', shortRow.ok, true);
  assertEqual('短列解析出1列', shortRow.rows.length, 1);
  assertEqual('短列缺的欄位（批號）正規化成空值(null)', shortRow.rows[0].c[3], null);
  assertEqual('短列缺的欄位（掃描輸入器）正規化成空值(null)', shortRow.rows[0].c[6], null);
  assertEqual('短列裡仍有值的欄位（效期ID）正常讀到', shortRow.rows[0].c[0].v, '084f4b02');
}
{
  // 完全空白列（跟 order-csv-reader.js 的 isBlankCsvRow_ 同規則）要被跳過，不當成一筆空資料。
  const withBlank = parseExpiryBankCsv_(`${EXPIRY_BANK_HEADER_}\ne37a30c7,12A,2028/1/3,,,,\n,,,,,,\n`);
  assertEqual('完全空白列被跳過，只剩1筆真資料', withBlank.rows.length, 1);
}
{
  // 含引號、欄內逗號的欄位（例如備註寫了「有效期限,請注意」）要正確解析成一個欄位值，
  // 不會被欄內逗號拆成兩欄。
  const withQuote = parseExpiryBankCsv_(`${EXPIRY_BANK_HEADER_}\ne37a30c7,12A,2028/1/3,,"有效期限,請注意",,\n`);
  assertEqual('含引號+欄內逗號的備註解析成一個欄位', withQuote.ok, true);
  assertEqual('備註欄值正確（逗號沒被誤判成分欄）', withQuote.rows[0].c[4].v, '有效期限,請注意');
}
{
  // 效期日期轉成 gviz Date(...) 字面值，跟其他表的 date 型態欄位一致。
  const dateRow = parseExpiryBankCsv_(`${EXPIRY_BANK_HEADER_}\ne1,P1,2028/1/3,,,,\n`);
  assertEqual('效期日期轉成 Date(y,m0,d) 字面值（月份0起算）', dateRow.rows[0].c[2].v, 'Date(2028,0,3)');
}
{
  // 標題列跟 schema 對不上（少一欄）要整份退回，不挑著信一部分。
  const badHeader = parseExpiryBankCsv_('效期ID,產品編號,效期日期,批號,備註,效期照片\ne1,P1,2028/1/3,,,\n');
  assertEqual('標題列欄位數不符時整份不可信', badHeader.ok, false);
  assertEqual('不可信時說明原因', badHeader.reason.indexOf('不符') >= 0, true);
}
{
  const noHeader = parseExpiryBankCsv_('');
  assertEqual('空白內容（沒有標題列）回報不可信', noHeader.ok, false);
}
{
  const loginPage = parseExpiryBankCsv_('<!DOCTYPE html><html>accounts.google.com ServiceLogin</html>');
  assertEqual('回應是登入頁時判定不可信（分頁權限/gid問題）', loginPage.ok, false);
}

// ==================== 快到期判斷（邊界） ====================
assertEqual('剛好6個月內算快到期（邊界：等於門檻）', fv2IsNearExpiry_('29/05', '2028-11-30'), true);
assertEqual('7個月後不算快到期', fv2IsNearExpiry_('29/06', '2028-11-30'), false);
assertEqual('已過期也算快到期（更急迫）', fv2IsNearExpiry_('28/01', '2028-11-30'), true);
assertEqual('格式不明回傳false，不拋錯', fv2IsNearExpiry_('不是年月', '2028-11-30'), false);
assertEqual('可自訂門檻（3個月）', fv2IsNearExpiry_('29/02', '2028-11-30', 3), true);
assertEqual('可自訂門檻（3個月，超過3個月不算）', fv2IsNearExpiry_('29/03', '2028-11-30', 3), false);

// ==================== 在架／已停進判斷 ====================
{
  // 停售後無再叫貨 → 已停進
  const orders = [{ productId: 'P1', date: '2026-01-01' }];
  const returns = [{ date: '2026-06-01', items: [{ productId: 'P1', reason: '停售' }] }];
  assertEqual('停售後無再叫貨 → 已停進', fv2IsDiscontinued_(orders, returns, 'P1'), true);
}
{
  // 停售後又叫貨 → 回頭進貨，不算停進
  const orders = [{ productId: 'P1', date: '2026-01-01' }, { productId: 'P1', date: '2026-08-01' }];
  const returns = [{ date: '2026-06-01', items: [{ productId: 'P1', reason: '停售' }] }];
  assertEqual('停售後又叫貨 → 不算已停進', fv2IsDiscontinued_(orders, returns, 'P1'), false);
}
{
  // 多次退貨取最近一次停售：第一次停售後有叫貨(不算停進)，但之後又停售一次且無再叫貨 → 應判定已停進
  const orders = [{ productId: 'P1', date: '2026-03-01' }];
  const returns = [
    { date: '2026-01-01', items: [{ productId: 'P1', reason: '停售' }] },
    { date: '2026-06-01', items: [{ productId: 'P1', reason: '停售' }] },
  ];
  assertEqual('多次退貨取最近一次停售日期判斷', fv2IsDiscontinued_(orders, returns, 'P1'), true);
}
{
  // 退貨原因空白 → 不影響，不算已停進
  const orders = [{ productId: 'P1', date: '2026-01-01' }];
  const returns = [{ date: '2026-06-01', items: [{ productId: 'P1', reason: '' }] }];
  assertEqual('退貨原因空白 → 不算已停進', fv2IsDiscontinued_(orders, returns, 'P1'), false);
}
{
  // 庫存調整（非停售原因） → 不影響
  const orders = [{ productId: 'P1', date: '2026-01-01' }];
  const returns = [{ date: '2026-06-01', items: [{ productId: 'P1', reason: '庫存調整' }] }];
  assertEqual('庫存調整原因 → 不算已停進', fv2IsDiscontinued_(orders, returns, 'P1'), false);
}
{
  // 換效期（非停售原因） → 不影響
  const orders = [{ productId: 'P1', date: '2026-01-01' }];
  const returns = [{ date: '2026-06-01', items: [{ productId: 'P1', reason: '換效期' }] }];
  assertEqual('換效期原因 → 不算已停進', fv2IsDiscontinued_(orders, returns, 'P1'), false);
}
{
  // 從未退貨過 → 不算已停進
  assertEqual('從未退貨過 → 不算已停進', fv2IsDiscontinued_([{ productId: 'P1', date: '2026-01-01' }], [], 'P1'), false);
}
{
  // 2026-11-30 實測發現的格式混用迴歸測試：orders用補零'YYYY-MM-DD'，returns用未補零
  // 'YYYY/M/D'（例如'2026/9/1'）。若直接字串比大小，'2026/9/1' 字串會被誤判比
  // '2026-10-15' 新（因為'9'>'1'），導致「停售後又叫貨」的回頭進貨被誤判成「還是已停進」。
  // 兩邊正規化後才能正確判斷：9月1日退貨停售，10月15日又叫貨（真的晚於退貨）→ 不算已停進。
  const orders = [{ productId: 'P1', date: '2026-10-15' }];
  const returns = [{ date: '2026/9/1', items: [{ productId: 'P1', reason: '停售' }] }];
  assertEqual('退貨日2026/9/1（未補零）vs 叫貨日2026-10-15（補零），正規化後正確判斷為回頭進貨', fv2IsDiscontinued_(orders, returns, 'P1'), false);
}
{
  // 反向情境：退貨在10月、叫貨在9月（更早），即使字串'9'<'10'看起來"比較小"，正規化後
  // 2026-09-05 確實早於 2026-10-01，應判定已停進（沒有回頭進貨）。
  const orders = [{ productId: 'P1', date: '2026-09-05' }];
  const returns = [{ date: '2026/10/1', items: [{ productId: 'P1', reason: '停售' }] }];
  assertEqual('叫貨日早於退貨日（正規化後比較），判定已停進', fv2IsDiscontinued_(orders, returns, 'P1'), true);
}
assertEqual('日期正規化：補零YYYY-MM-DD原樣保留', fv2NormalizeDateForCompare_('2026-01-05'), '2026-01-05');
assertEqual('日期正規化：未補零YYYY/M/D轉成補零YYYY-MM-DD', fv2NormalizeDateForCompare_('2026/1/5'), '2026-01-05');
assertEqual('日期正規化：格式不明原樣傳回，不拋錯', fv2NormalizeDateForCompare_('不是日期'), '不是日期');
assertEqual('日期正規化：空值回傳空字串', fv2NormalizeDateForCompare_(''), '');

// ==================== 「已記錄」＝今天已記錄（不是曾經記過） ====================
{
  const todayIso = '2026-11-30';
  assertEqual('今天已記錄 → true', fv2HasRecordToday_([{ productId: 'P1', recordDate: '2026-11-30' }], 'P1', todayIso), true);
  assertEqual('昨天記過、今天沒記 → false', fv2HasRecordToday_([{ productId: 'P1', recordDate: '2026-11-29' }], 'P1', todayIso), false);
  assertEqual('從未記錄 → false', fv2HasRecordToday_([], 'P1', todayIso), false);
  assertEqual('同一天多筆只要有一筆符合就算true', fv2HasRecordToday_([
    { productId: 'P1', recordDate: '2026-11-28' },
    { productId: 'P1', recordDate: '2026-11-30' },
  ], 'P1', todayIso), true);
  assertEqual('只比對同一個productId，別的產品今天記錄不算這個產品已記錄', fv2HasRecordToday_([{ productId: 'P2', recordDate: '2026-11-30' }], 'P1', todayIso), false);
  // recordDate 跟 todayIso 格式不一致（未補零 vs 補零）也要能正確比對
  assertEqual('recordDate未補零格式（YYYY/M/D）正規化後仍能比對出今天', fv2HasRecordToday_([{ productId: 'P1', recordDate: '2026/11/30' }], 'P1', todayIso), true);
}
{
  // 整合進 fv2BuildShelfExpiryRows_：今天記過 → isRecorded=true，lastRecord仍是「目前有效」那筆
  const products = [{ productId: 'P1', productName: 'A', feature: '' }, { productId: 'P2', productName: 'B', feature: '' }];
  const orders = [{ productId: 'P1', date: '2026-01-01' }, { productId: 'P2', date: '2026-01-01' }];
  const returns = [];
  const todayIso = '2026-11-30';
  const existing = [
    { productId: 'P1', source: '實看', expiryYearMonth: '27/03', recordDate: '2026-11-30' }, // P1 今天記過
    { productId: 'P2', source: '實看', expiryYearMonth: '27/05', recordDate: '2026-11-29' }, // P2 昨天記過，今天沒記
  ];
  const { active } = fv2BuildShelfExpiryRows_(products, orders, returns, existing, todayIso);
  const p1 = active.find(r => r.productId === 'P1');
  const p2 = active.find(r => r.productId === 'P2');
  assertEqual('今天記過的 isRecorded=true', p1.isRecorded, true);
  assertEqual('昨天記過、今天沒記的 isRecorded=false（仍算未記錄）', p2.isRecorded, false);
  assertEqual('P2 雖然今天未記錄，lastRecord仍保留昨天那筆（目前有效的效期）', p2.lastRecord.expiryYearMonth, '27/05');
  assertEqual('P2 currentExpiry 用 lastRecord（不受今天有沒有記影響）', p2.currentExpiry, '27/05');
}
{
  // 同日多筆：同一天記了兩筆（例如先記一個效期又改記另一個），isRecorded 仍是 true，不會被
  // 「本來有一筆今天的記錄又被另一筆蓋掉」誤判成 false。
  const products = [{ productId: 'P1', productName: 'A', feature: '' }];
  const orders = [{ productId: 'P1', date: '2026-01-01' }];
  const existing = [
    { productId: 'P1', source: '實看', expiryYearMonth: '27/03', recordDate: '2026-11-30' },
    { productId: 'P1', source: '手動指定', expiryYearMonth: '27/04', recordDate: '2026-11-30' },
  ];
  const { active } = fv2BuildShelfExpiryRows_(products, orders, [], existing, '2026-11-30');
  assertEqual('同日多筆仍判定今天已記錄', active[0].isRecorded, true);
  assertEqual('同日多筆時 lastRecord 取優先級較高者（手動指定）', active[0].lastRecord.source, '手動指定');
}

// ==================== 同品名分組 ====================
{
  const products = [
    { productId: 'P1', productName: '諾力維他鈣', feature: 'A' },
    { productId: 'P2', productName: '諾力維他鈣', feature: 'B' },
    { productId: 'P3', productName: '單一產品', feature: '' },
  ];
  const grouped = fv2GroupProductsByName_(products);
  assertEqual('共2組（1個群組+1個單一）', grouped.length, 2);
  const group = grouped.find(g => g.type === 'group');
  assertEqual('群組名稱正確', group.name, '諾力維他鈣');
  assertEqual('群組成員數=2', group.members.length, 2);
  const single = grouped.find(g => g.type === 'single');
  assertEqual('單一SKU維持單列', single.row.productId, 'P3');
}
assertEqual('空陣列回傳空陣列', fv2GroupProductsByName_([]), []);

// ==================== 清單排序：未記錄優先排序、已記錄沉底 ====================
{
  const rows = [
    { productId: 'P1', isRecorded: false, lastOrderDate: '2026-10-01' },
    { productId: 'P2', isRecorded: false, lastOrderDate: '2026-11-01' },
    { productId: 'P3', isRecorded: true, currentExpiry: '29/06' },
    { productId: 'P4', isRecorded: true, currentExpiry: '28/01' },
  ];
  const sorted = fv2SortShelfExpiryRows_(rows);
  assertEqual('未記錄在前，依最近叫貨日由近到遠（新到舊）', sorted.slice(0, 2).map(r => r.productId), ['P2', 'P1']);
  assertEqual('已記錄沉到下方，依效期由近到遠（快到期優先）', sorted.slice(2).map(r => r.productId), ['P4', 'P3']);
}

// ==================== 篩選：未記錄／已記錄／快到期 ====================
// 2026-11-30 改：isRecorded＝「今天」有沒有記，不是「有沒有記過」；快到期篩選改成看
// lastRecord（目前有效的效期）近不近，跟今天有沒有動作無關（昨天記的快到期品項，今天
// 還沒動作，也要能在快到期分頁看到）。
{
  const rows = [
    { productId: 'P1', isRecorded: false, lastRecord: null, isNearExpiry: false },
    { productId: 'P2', isRecorded: true, lastRecord: { expiryYearMonth: '26/12' }, isNearExpiry: true },
    { productId: 'P3', isRecorded: true, lastRecord: { expiryYearMonth: '29/06' }, isNearExpiry: false },
    { productId: 'P4', isRecorded: false, lastRecord: { expiryYearMonth: '27/01' }, isNearExpiry: true },
  ];
  assertEqual('未記錄篩選（今天沒記，即使之前記過快到期的也算未記錄）', fv2ApplyShelfExpiryFilter_(rows, 'unrecorded').map(r => r.productId), ['P1', 'P4']);
  assertEqual('已記錄篩選（今天記的）', fv2ApplyShelfExpiryFilter_(rows, 'recorded').map(r => r.productId), ['P2', 'P3']);
  assertEqual('快到期篩選：看目前有效效期近不近，跟今天有沒有記無關（P4今天沒記但快到期也要出現）', fv2ApplyShelfExpiryFilter_(rows, 'nearexpiry').map(r => r.productId), ['P2', 'P4']);
}

// ==================== 「該檢查」篩選（分支7，提醒）＋ fv2BuildShelfExpiryRows_ 整合 ====================
{
  const rows = [
    { productId: 'P1', needsCheck: false },
    { productId: 'P2', needsCheck: true },
    { productId: 'P3', needsCheck: true },
  ];
  assertEqual('該檢查篩選只留needsCheck=true', fv2ApplyShelfExpiryFilter_(rows, 'needcheck').map(r => r.productId), ['P2', 'P3']);
}
{
  const products = [{ productId: 'P1', productName: 'A', feature: '' }, { productId: 'P2', productName: 'B', feature: '' }];
  const orders = [
    { productId: 'P1', date: '2026-01-01' }, // 超過門檻月數、沒有記錄 → 該檢查
    { productId: 'P2', date: '2026-11-20' }, // 剛叫貨 → 不該檢查
  ];
  const { active } = fv2BuildShelfExpiryRows_(products, orders, [], [], '2026-11-30');
  const p1 = active.find(r => r.productId === 'P1');
  const p2 = active.find(r => r.productId === 'P2');
  assertEqual('fv2BuildShelfExpiryRows_整合：超過門檻且沒記錄的 needsCheck=true', p1.needsCheck, true);
  assertEqual('fv2BuildShelfExpiryRows_整合：剛叫貨的 needsCheck=false', p2.needsCheck, false);
}

// ==================== 進度 ====================
assertEqual('進度：已記錄/總數/百分比', fv2ShelfExpiryProgress_([{ isRecorded: true }, { isRecorded: false }, { isRecorded: true }, { isRecorded: false }]), { done: 2, total: 4, pct: 50 });
assertEqual('空清單進度為0/0，百分比0不拋錯', fv2ShelfExpiryProgress_([]), { done: 0, total: 0, pct: 0 });

// ==================== 延遲送出＋復原（用假時鐘，不用真的等5秒） ====================
{
  const flushed = [];
  const queue = fv2CreateDeferredQueue_(item => flushed.push(item));
  let capturedFn = null;
  const fakeTimer = { setTimeout: (fn, ms) => { capturedFn = fn; return 'timer1'; }, clearTimeout: () => {} };
  const qid = queue.enqueue({ label: 'A' }, 5000, fakeTimer);
  assertEqual('5秒內沒到期，佇列裡還有1筆（尚未送出）', queue.size(), 1);
  assertEqual('5秒內還沒呼叫flushFn', flushed.length, 0);
  capturedFn(); // 模擬5秒到了，計時器觸發
  assertEqual('5秒後送出，佇列清空', queue.size(), 0);
  assertEqual('5秒後flushFn被呼叫1次', flushed.length, 1);
}
{
  // 5秒內復原：不送出
  const flushed = [];
  const queue = fv2CreateDeferredQueue_(item => flushed.push(item));
  let cleared = false;
  const fakeTimer = { setTimeout: () => 'timer1', clearTimeout: () => { cleared = true; } };
  const qid = queue.enqueue({ label: 'A' }, 5000, fakeTimer);
  const undone = queue.undo(qid);
  assertEqual('復原成功', undone, true);
  assertEqual('復原時清掉計時器', cleared, true);
  assertEqual('復原後佇列清空，不會送出', queue.size(), 0);
  assertEqual('復原後flushFn沒被呼叫', flushed.length, 0);
}
{
  // 離開畫面立即送出：flushAll() 不等計時器，立刻送出所有排隊中的項目
  const flushed = [];
  const queue = fv2CreateDeferredQueue_(item => flushed.push(item));
  const fakeTimer = { setTimeout: () => 'timer1', clearTimeout: () => {} };
  queue.enqueue({ label: 'A' }, 5000, fakeTimer);
  queue.enqueue({ label: 'B' }, 5000, fakeTimer);
  queue.flushAll();
  assertEqual('flushAll 立刻送出全部排隊項目', flushed.map(i => i.label).sort(), ['A', 'B']);
  assertEqual('flushAll 後佇列清空', queue.size(), 0);
}
{
  // 連續記錄兩筆：第二筆入列前應該先把第一筆flush掉（實際UI邏輯是enqueue前呼叫flushAll），
  // 這裡驗證佇列本身支援「先flushAll再enqueue下一筆」能讓兩筆都送出、不遺漏。
  const flushed = [];
  const queue = fv2CreateDeferredQueue_(item => flushed.push(item));
  const fakeTimer = { setTimeout: () => 'timer1', clearTimeout: () => {} };
  queue.enqueue({ label: 'A' }, 5000, fakeTimer);
  queue.flushAll(); // 連續記錄下一筆前，先把上一筆送出
  queue.enqueue({ label: 'B' }, 5000, fakeTimer);
  queue.flushAll(); // 畫面關閉/背景化時再把最後這筆也送出
  assertEqual('連續記錄兩筆都送出，不遺漏', flushed.map(i => i.label), ['A', 'B']);
}
{
  // undo 一個不存在/已經flush過的id → 回傳false，不拋錯
  const queue = fv2CreateDeferredQueue_(() => {});
  assertEqual('undo不存在的id回傳false', queue.undo('not-exist'), false);
}

// ==================== 送出：keepalive（切背景/關分頁時flushAll仍能送出） ====================
// 複製自 field-v2.html 的 fv2ShelfExpirySubmitPayload_，用假 fetch 記錄呼叫參數，不碰真網路。
async function fv2ShelfExpirySubmitPayload_(payload, fetchImpl) {
  try {
    const res = await fetchImpl(`FAKE_WORKER/shelf-expiry`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), keepalive: true,
    }).then(r => r.json());
    if (!res.ok && !res.success) throw new Error(res.error || '未知錯誤');
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
{
  const calls = [];
  const fakeFetch = (url, init) => { calls.push({ url, init }); return Promise.resolve({ json: () => Promise.resolve({ ok: true }) }); };
  await fv2ShelfExpirySubmitPayload_({ recordId: 'r1' }, fakeFetch);
  assertEqual('送出請求帶 keepalive:true', calls[0].init.keepalive, true);
  assertEqual('送出請求仍是 POST', calls[0].init.method, 'POST');
}
{
  // access-key-client.js 的 fetch patch 用 {...init, headers} 組出 patchedInit：驗證 keepalive
  // 這種跟 headers 平行的欄位會被原封不動帶過去，不會因為加了 X-Access-Key 標頭就被吃掉。
  const buildMergedHeaders_ = (init, key) => { const h = new Headers(init.headers || {}); if (key) h.set('X-Access-Key', key); return h; };
  const init = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', keepalive: true };
  const patchedInit = { ...init, headers: buildMergedHeaders_(init, 'secret-key') };
  assertEqual('access-key-client.js 的 fetch patch 不會丟掉 keepalive', patchedInit.keepalive, true);
  assertEqual('同時仍附上 X-Access-Key', patchedInit.headers.get('X-Access-Key'), 'secret-key');
}
{
  // 整合：enqueue 的 flushFn 改成真正呼叫 submitPayload（帶假 fetch），flushAll 送出時
  // 單筆只打一次 fetch，復原（undo）則完全不會打到 fetch——確認 keepalive 不影響既有防重複送出邏輯。
  const calls = [];
  const fakeFetch = (url, init) => { calls.push(init); return Promise.resolve({ json: () => Promise.resolve({ ok: true }) }); };
  const queue = fv2CreateDeferredQueue_(async (item) => { await fv2ShelfExpirySubmitPayload_(item.payload, fakeFetch); });
  const fakeTimer = { setTimeout: () => 'timer1', clearTimeout: () => {} };
  const qid = queue.enqueue({ payload: { recordId: 'r1' } }, 5000, fakeTimer);
  queue.flushAll();
  await Promise.resolve(); // 讓 flushFn 裡的 await 跑完
  assertEqual('flushAll 觸發的送出只打一次 fetch', calls.length, 1);
  assertEqual('該次送出帶 keepalive:true', calls[0].keepalive, true);
}
{
  // 復原（undo）在flushAll之前取消，完全不應該碰到fetch——即使之後又flushAll，佇列已空。
  const calls = [];
  const fakeFetch = (url, init) => { calls.push(init); return Promise.resolve({ json: () => Promise.resolve({ ok: true }) }); };
  const queue = fv2CreateDeferredQueue_(async (item) => { await fv2ShelfExpirySubmitPayload_(item.payload, fakeFetch); });
  const fakeTimer = { setTimeout: () => 'timer1', clearTimeout: () => {} };
  const qid = queue.enqueue({ payload: { recordId: 'r1' } }, 5000, fakeTimer);
  queue.undo(qid);
  queue.flushAll();
  await Promise.resolve();
  assertEqual('undo後flushAll不會再觸發送出（0次fetch）', calls.length, 0);
}
{
  // 連續記兩筆（實際UI：enqueue前先flushAll上一筆）：兩筆各自只送一次，不會因為keepalive或
  // 共用同一個fakeFetch而互相重複/合併送出。
  const calls = [];
  const fakeFetch = (url, init) => { calls.push(JSON.parse(init.body).recordId); return Promise.resolve({ json: () => Promise.resolve({ ok: true }) }); };
  const queue = fv2CreateDeferredQueue_(async (item) => { await fv2ShelfExpirySubmitPayload_(item.payload, fakeFetch); });
  const fakeTimer = { setTimeout: () => 'timer1', clearTimeout: () => {} };
  queue.enqueue({ payload: { recordId: 'r1' } }, 5000, fakeTimer);
  queue.flushAll();
  queue.enqueue({ payload: { recordId: 'r2' } }, 5000, fakeTimer);
  queue.flushAll();
  await Promise.resolve();
  assertEqual('連續兩筆各送一次，recordId不重複不遺漏', calls.sort(), ['r1', 'r2']);
}

// ==================== 年份快選／月份快選轉年月 ====================
assertEqual('年份快選：今年起7年', fv2ManualYearOptions_(2026), [2026, 2027, 2028, 2029, 2030, 2031, 2032]);
assertEqual('年月轉換：2028年5月 → 28/05', fv2YearMonthToPayload_(2028, 5), '28/05');
assertEqual('年月轉換：2028年12月 → 28/12', fv2YearMonthToPayload_(2028, 12), '28/12');
assertEqual('年月轉換：缺年份回傳null', fv2YearMonthToPayload_(null, 5), null);
assertEqual('年月轉換：缺月份回傳null', fv2YearMonthToPayload_(2028, null), null);

// ==================== 條碼正規化與對應 ====================
assertEqual('13碼EAN-13原樣保留', fv2NormalizeBarcode_('4711200680379'), '4711200680379');
assertEqual('12碼UPC-A補0成13碼', fv2NormalizeBarcode_('123456789012'), '0123456789012');
assertEqual('去除非數字字元（空白/破折號）', fv2NormalizeBarcode_('471 1200-680379'), '4711200680379');
assertEqual('空字串回傳空字串', fv2NormalizeBarcode_(''), '');
assertEqual('undefined回傳空字串，不拋錯', fv2NormalizeBarcode_(undefined), '');
{
  const index = fv2BuildBarcodeIndex_([
    [{ productId: 'P1', barcode: '4711200680379' }],
    [{ productId: 'P1', scanCode: '4711200680379' }, { productId: 'P2', scanCode: '123456789012' }],
  ]);
  assertEqual('12碼/13碼一致：UPC-A補0後跟EAN-13比對一致', fv2MatchBarcode_('123456789012', index), ['P2']);
  assertEqual('單一產品的條碼對應到該產品', fv2MatchBarcode_('4711200680379', index), ['P1']);
  assertEqual('找不到的條碼回傳空陣列', fv2MatchBarcode_('0000000000000', index), []);
}
{
  // 一碼對多產品
  const index = fv2BuildBarcodeIndex_([[{ productId: 'P1', barcode: '4562298392398' }, { productId: 'P2', barcode: '4562298392398' }]]);
  const matches = fv2MatchBarcode_('4562298392398', index);
  assertEqual('一個條碼對應到多個產品編號', matches.sort(), ['P1', 'P2']);
}

console.log(`\n共 ${total} 項斷言，通過 ${passed} 項`);
console.log(passed === total ? '全部通過' : '有測試沒過！');
process.exit(passed === total ? 0 : 1);
