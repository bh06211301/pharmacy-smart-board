// 2026-11-28／2026-11-29（分支4）：驗證店端效期獨立畫面（field-v2.html）的純邏輯——
// 效期年月輸入正規化、每產品取「目前有效」一筆、冪等識別、送出 payload 組裝（含
// expiryKey）、品名＋特徵合併顯示與搜尋、效期庫批次的資料品質分類與依產品篩選排序、
// ?shelf=1&pharmacy= 捷徑參數解析（含惡意字串）、worker.js 讀取產品效期庫的 export CSV
// 解析與欄位對不上時的退回行為。
// field-v2.html 部分：跟實作保持同一份邏輯（複製貼上，不是 import——field-v2.html 沒有對外
// 匯出函式，比照 test-tag-followup-rules.mjs／test-shelf-expiry-write.mjs 的既有慣例）。
// worker.js 的 CSV 解析部分：通用轉換函式（parseExportCsv_ 等）直接 import 真實模組
// order-csv-reader.js（跟 tools/test-order-csv-reader.mjs 同作法），只有 worker.js 裡
// EXPIRY_BANK_COLUMN_TYPES_／parseExpiryBankCsv_ 這兩個效期庫專屬的部分複製貼上（worker.js
// 不是獨立模組，沒辦法直接 import）。
// 執行：node tools/test-shelf-expiry-ui.mjs

import { parseExportCsv_, validateCsvHeader_, exportRowsToGvizShape_ } from '../order-csv-reader.js';

// ---- 複製自 field-v2.html 的 fv2ConfirmStepDecide_／fv2ConfirmBatchHintText_ ----
// （2026-11-29「指定目前批次」兩段式確認，取代原本的瀏覽器 confirm() 對話框）
function fv2ConfirmStepDecide_(armedUntil, now) {
  return !!armedUntil && now < armedUntil;
}
function fv2ConfirmBatchHintText_(label, ymText, source) {
  return `將寫入：${label}　${ymText}　來源：${source}`;
}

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

// ==================== 「指定目前批次」兩段式確認 ====================
// fv2ConfirmStepDecide_：第一次點擊（沒武裝過）不送出，第二次點擊（時限內）才送出，逾時要
// 自動復原成「沒武裝」狀態，連點（時限內多次點）不會變成重複送出（第2次就已經走送出分支，
// 實際 DOM 行為裡送出分支會立刻 disabled 按鈕，純函式這裡只驗證「時限內永遠判定為確認」這個
// 不受「點了幾次」影響的性質，點擊節流/防重送交給 DOM 層的 disabled 檢查）。
assertEqual('第一次點擊（armedUntil=0，從未武裝）不是確認步驟', fv2ConfirmStepDecide_(0, 1000), false);
assertEqual('第一次點擊（armedUntil=undefined）不是確認步驟', fv2ConfirmStepDecide_(undefined, 1000), false);
assertEqual('時限內的第二次點擊是確認步驟（武裝到期時間=1000+3000，現在是1000+500）', fv2ConfirmStepDecide_(1000 + 3000, 1000 + 500), true);
assertEqual('剛好在到期時間那一刻不算確認（now要嚴格小於armedUntil）', fv2ConfirmStepDecide_(2000, 2000), false);
assertEqual('超過3秒逾時後視為沒武裝，等同第一次點擊', fv2ConfirmStepDecide_(1000, 1000 + 3001), false);
assertEqual('時限內再點第三次仍判定為確認（連點不影響，防重送交給DOM disabled）', fv2ConfirmStepDecide_(1000 + 3000, 1000 + 2999), true);

assertEqual('提示文字固定格式：品名　年月　來源', fv2ConfirmBatchHintText_('諾力維他鈣（籃底黑人）', '2028 年 1 月', '手動指定'), '將寫入：諾力維他鈣（籃底黑人）　2028 年 1 月　來源：手動指定');
assertEqual('品名為空時仍組出格式一致的提示文字（不拋錯）', fv2ConfirmBatchHintText_('', '28/05', '手動指定'), '將寫入：　28/05　來源：手動指定');

console.log(`\n共 ${total} 項斷言，通過 ${passed} 項`);
console.log(passed === total ? '全部通過' : '有測試沒過！');
process.exit(passed === total ? 0 : 1);
