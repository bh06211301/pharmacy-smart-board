// ============================================================
// 店端效期功能 — 推估／提醒純函式（分支1：feature/shelf-expiry-estimate）
// 不依賴 DOM／網路／Worker 環境，純資料進、純資料出，方便單元測試與未來被 worker.js import。
// 設計依據：docs/店端效期_設計方案.md 第5、6節。
// parseOrderNoDate 的解析規則需跟 worker.js 既有的 extractDate（約 L1417）／
// extractOrderDateFromNo（約 L1849）兩處重複邏輯保持一致，三處邏輯分家會導致同一張單解析出不同日期。
// ============================================================

// 訂單編號格式：主要是 YYMMDD+序號（6/8/9 碼），但 2026-11-27 用 export CSV（非 gviz）重讀
// SHEET_ORDER 原始資料後發現還有一批 11 碼 YYYYMMDD+序號 的訂單編號（347列，日期範圍
// 2025-03-17~2026-08-25），worker.js 既有兩處解析邏輯（extractDate L1417／extractOrderDateFromNo
// L1849）只認 YYMMDD，這批會全部解析失敗——此處先試 YYMMDD（跟 worker.js 完全一致，維持相容），
// 失敗才試 YYYYMMDD。解析失敗回 null（worker.js 既有兩處邏輯回傳的是空字串，這裡改回 null 讓
// 呼叫端用 if (date) 判斷時更直覺）。
// 已知限制（未在目前資料出現，故未特別處理）：YYMMDD 嘗試對 11 碼輸入也會跑，若某個 11 碼訂單編號
// 剛好讓前6碼也湊成合法的 YYMMDD（例如年份 2012/2112 這種「世紀兩碼+年份後兩碼」恰好形成合法月份），
// 會被誤判成 YYMMDD 而不會進到 YYYYMMDD 分支，取到錯的日期。
export function parseOrderNoDate(orderNo) {
  const s = String(orderNo || '').replace(/\D/g, '');
  if (s.length >= 6) {
    const yy = parseInt(s.slice(0, 2), 10);
    const mm = parseInt(s.slice(2, 4), 10);
    const dd = parseInt(s.slice(4, 6), 10);
    if (yy >= 10 && yy <= 99 && mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31) {
      return `${2000 + yy}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
    }
  }
  if (s.length >= 8) {
    const yyyy = parseInt(s.slice(0, 4), 10);
    const mm = parseInt(s.slice(4, 6), 10);
    const dd = parseInt(s.slice(6, 8), 10);
    if (yyyy >= 2000 && yyyy <= 2099 && mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31) {
      return `${yyyy}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
    }
  }
  const m = String(orderNo || '').match(/(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

// 接受 '28/5'、'28/05'、'2028/5'、'2028-05' 等，統一輸出 'YY/MM'；無法解析回 null。
export function normalizeYearMonth(input) {
  if (input === null || input === undefined) return null;
  const s = String(input).trim();
  const m = s.match(/^(\d{2}|\d{4})[\/\-](\d{1,2})$/);
  if (!m) return null;
  const month = parseInt(m[2], 10);
  if (month < 1 || month > 12) return null;
  const yearPart = m[1];
  const yy = yearPart.length === 4 ? (parseInt(yearPart, 10) % 100) : parseInt(yearPart, 10);
  return `${String(yy).padStart(2, '0')}/${String(month).padStart(2, '0')}`;
}

// 某店某產品的效期推估：取這家店最近一次進貨日，往前後 windowDays 天視窗內，
// 找「其他店同產品、且已有已知效期」的記錄，取最接近的一筆。
// targetStoreOrders: [{date:'YYYY-MM-DD', qty}]
// otherStoreOrders:  [{storeId, date:'YYYY-MM-DD', expiryYearMonth?}]（只有帶 expiryYearMonth 的才算候選）
export function estimateShelfExpiry({ targetStoreOrders = [], otherStoreOrders = [], windowDays = 14 } = {}) {
  const none = { yearMonth: null, confidence: 'none', matchedStoreId: null, matchedDate: null, alternatives: [] };

  const targetDates = (targetStoreOrders || [])
    .filter(o => o && o.date)
    .map(o => o.date)
    .sort((a, b) => (a < b ? 1 : (a > b ? -1 : 0))); // 新到舊
  if (!targetDates.length) return none;

  const targetDate = targetDates[0]; // 最近一次進貨日
  const targetMs = Date.parse(`${targetDate}T00:00:00Z`);
  const windowMs = windowDays * 86400000;

  const candidates = (otherStoreOrders || [])
    .filter(o => o && o.date && o.expiryYearMonth)
    .map(o => ({ ...o, diffMs: Math.abs(Date.parse(`${o.date}T00:00:00Z`) - targetMs) }))
    .filter(o => o.diffMs <= windowMs)
    .sort((a, b) => a.diffMs - b.diffMs);

  if (!candidates.length) return none;

  const best = candidates[0];
  const distinctYearMonths = new Set(candidates.map(c => c.expiryYearMonth));
  // 視窗內若存在不同效期的候選，代表有歧義，需要人工判斷（confidence:'medium'）；
  // 若視窗內多筆候選都指向同一個效期年月，則不構成歧義，仍視為 'high'。
  const confidence = distinctYearMonths.size > 1 ? 'medium' : 'high';

  return {
    yearMonth: best.expiryYearMonth,
    confidence,
    matchedStoreId: best.storeId ?? null,
    matchedDate: best.date,
    alternatives: candidates.slice(1).map(c => ({
      yearMonth: c.expiryYearMonth,
      storeId: c.storeId ?? null,
      date: c.date,
    })),
  };
}

// 日曆月數差（today - last），處理月底邊界：例如 last=2026-01-31, today=2026-02-28（2月沒有31日）
// 應視為「剛好 1 個月」，不是 0 個月。
function calendarMonthsBetween_(today, last) {
  let months = (today.getFullYear() - last.getFullYear()) * 12 + (today.getMonth() - last.getMonth());
  if (today.getDate() < last.getDate()) {
    const lastDayOfTodayMonth = new Date(today.getFullYear(), today.getMonth() + 1, 0).getDate();
    if (today.getDate() !== lastDayOfTodayMonth) {
      months -= 1;
    }
  }
  return months;
}

function toDate_(input) {
  return input instanceof Date ? input : new Date(input);
}

// 該店該產品是否該去看效期：距今月數 >= 門檻，且「沒有實看記錄」或「實看記錄日期早於最近一次進貨日」。
// latestObservation：該店該產品最近一筆「實看」記錄 { date } 或 null。
export function needsExpiryCheck({ today, lastDeliveryDate, monthsThreshold = 4, latestObservation = null } = {}) {
  if (!today || !lastDeliveryDate) return false;
  const todayDate = toDate_(today);
  const lastDate = toDate_(lastDeliveryDate);
  const months = calendarMonthsBetween_(todayDate, lastDate);
  if (months < monthsThreshold) return false;
  if (!latestObservation || !latestObservation.date) return true;
  const obsDate = toDate_(latestObservation.date);
  return obsDate < lastDate;
}

// 同店同產品多筆「店端效期」記錄時，取目前應顯示的那一筆：
// 來源優先序 手動指定 ≥ 實看 > 推估；同優先序取記錄日期最新。
export function pickCurrentRecord(records) {
  if (!records || !records.length) return null;
  const rank_ = source => (source === '手動指定' || source === '實看') ? 2 : 1;
  return records.slice().sort((a, b) => {
    const rankDiff = rank_(b.source) - rank_(a.source);
    if (rankDiff !== 0) return rankDiff;
    const ad = a.date || '', bd = b.date || '';
    return ad < bd ? 1 : (ad > bd ? -1 : 0);
  })[0];
}

// ============================================================
// 分支7（提醒，2026-11-30）：純函式，不碰 DOM／網路。
// 跟 field-v2.html 的 fv2NormalizeDateForCompare_／fv2IsDiscontinued_ 是同一套邏輯，刻意
// 複製一份進這個共用模組而不是改成互相 import——field-v2.html 是單一大檔沒有 module
// export，這裡複製貼上跟 tools/test-shelf-expiry-ui.mjs 的既有慣例一致；改動任一邊的規則時
// 兩邊都要同步更新。
// ============================================================

// orders[].date 是補零 'YYYY-MM-DD'，returns[].date 是未補零 'YYYY/M/D'——直接字串比大小在
// 跨月/跨年時會比錯，兩邊都先正規化成補零 'YYYY-MM-DD' 才能正確比較。格式不明的字串原樣傳回，
// 不拋錯、不猜；空值/undefined 回傳空字串。
export function normalizeDateForCompare_(raw) {
  const s = String(raw || '').trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (!m) m = s.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
  if (!m) return s;
  return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
}

function lastDiscontinuedReturnDate_(returns, productId) {
  let latest = null;
  (returns || []).forEach(ret => {
    (ret.items || []).forEach(item => {
      if (item.productId === productId && item.reason === '停售' && ret.date) {
        const d = normalizeDateForCompare_(ret.date);
        if (!latest || d > latest) latest = d;
      }
    });
  });
  return latest;
}

function lastOrderDateForProduct_(orders, productId) {
  let latest = null;
  (orders || []).forEach(o => {
    if (o && o.productId === productId && o.date) {
      const d = normalizeDateForCompare_(o.date);
      if (!latest || d > latest) latest = d;
    }
  });
  return latest;
}

// 已停進判斷（使用者核准規則，跟 field-v2.html 的 fv2IsDiscontinued_ 同一套）：該產品最近一次
// 「退貨原因=停售」之後沒有再叫過貨，才算已停進；停售後又叫貨＝回頭進貨，不算停進；其他退貨
// 原因（庫存調整、換效期）不影響，只精確比對「停售」這個字串。
export function isProductDiscontinued_(orders, returns, productId) {
  const discDate = lastDiscontinuedReturnDate_(returns, productId);
  if (!discDate) return false;
  const lastOrder = lastOrderDateForProduct_(orders, productId);
  return !(lastOrder && lastOrder > discDate);
}

// 提醒規則 v1（門檻皆為可調常數）：一個「店-產品」要提醒，需同時符合——
// 1. 該產品仍在架上（不是「已停進」）
// 2. 最近一次叫貨距今 >= monthsThreshold 個月
// 3. 該店該產品「最新實看（含手動指定）記錄」早於最近一次叫貨日期，或完全沒有實看記錄
// 規則2、3直接重用 needsExpiryCheck（既有函式，邏輯完全一致，不重寫一份）；這裡只負責：
// (a) 先做規則1的已停進排除 (b) 把 existingRecords 篩成「只看實看/手動指定」再用
// pickCurrentRecord 取「最新那一筆」餵給 needsExpiryCheck 當 latestObservation。
// orders/returns 是 /pharmacy-profile 既有形狀；existingRecords 是 /shelf-expiry 既有形狀
// （欄位 recordDate，不是 date，這裡做轉換，呼叫端不用自己轉）。
export const FV2_REMINDER_MONTHS_THRESHOLD_ = 4;
// ⚠️ 此函式與 field-v2.html 的 fv2NeedsExpiryReminder_ 邏輯需同步修改——field-v2.html 沒有
// module export，那邊是複製貼上的版本，兩邊規則分家會導致同一個「店-產品」在到店頁跟店端
// 效期畫面判斷出不同的提醒結果。
export function needsExpiryReminder({ orders = [], returns = [], existingRecords = [], productId, today, monthsThreshold = FV2_REMINDER_MONTHS_THRESHOLD_ } = {}) {
  if (!productId || !today) return false;
  if (isProductDiscontinued_(orders, returns, productId)) return false;

  const lastDeliveryDate = lastOrderDateForProduct_(orders, productId);
  if (!lastDeliveryDate) return false; // 沒叫過這個產品，沒有「該檢查」的基準日期

  const observations = (existingRecords || [])
    .filter(r => r && r.productId === productId && (r.source === '實看' || r.source === '手動指定'))
    .map(r => ({ ...r, date: normalizeDateForCompare_(r.recordDate != null ? r.recordDate : r.date) }));
  const current = pickCurrentRecord(observations);
  const latestObservation = current ? { date: current.date } : null;

  return needsExpiryCheck({ today, lastDeliveryDate, monthsThreshold, latestObservation });
}

// ============================================================
// 整批確認／整批送出（分支：feature/shelf-expiry-confirm-ui，2026-12-07）：純函式，不碰
// DOM／localStorage／網路。field-v2.html 沒有 module export，比照本檔其他函式的既有慣例，
// 複製一份進 field-v2.html（fv2-prefixed），改規則時兩邊要同步更新
//（tools/test-shelf-expiry-confirm-ui.mjs 直接 import 這裡驗證）。
//
// 設計：選年/月（或任何快選按鈕）不再「選一個送一個」，而是先進「已確認（未送出）」這份本機
// 暫存清單（pending list），按畫面上的「確認送出」才一次把整份清單送出。一個產品同時只能有
// 一筆 pending 項目（再選一次視同覆蓋，不是疊加）。
// ============================================================

// localStorage key：含店家代號＋日期，重新整理/切店/切頁都能正確復原「這家店今天」的暫存清單，
// 不會跟別家店或別一天的殘留資料混在一起。
export function pendingStorageKey(storeId, dateIso) {
  return `fv2ShelfExpiryPending:${storeId || ''}:${dateIso || ''}`;
}

// 新增或覆蓋一筆 pending 項目（同一個 productId 只保留最新一次選擇，不是疊加成多筆）。
export function upsertPendingConfirm(list, entry) {
  const others = (list || []).filter(e => e && e.productId !== entry.productId);
  return [...others, { ...entry, status: entry.status || 'pending' }];
}

// 取消確認（使用者再點一下已確認項目、或按「復原」）：整筆移除，回到未確認狀態。
export function removePendingConfirm(list, productId) {
  return (list || []).filter(e => e && e.productId !== productId);
}

export function findPendingConfirm(list, productId) {
  return (list || []).find(e => e && e.productId === productId) || null;
}

// 「已確認 N 項，尚未送出」的 N：pending（剛選完還沒送）＋failed（送過但失敗，仍需要使用者
// 重試或正視）都算「尚未送出」；sending（送出中）跟 sent（已成功）不算，不能讓使用者以為
// 還要再按一次送出鍵。
export function pendingNeedsSendCount(list) {
  return (list || []).filter(e => e && (e.status === 'pending' || e.status === 'failed')).length;
}

// 存進 localStorage 前先過濾：只留「還沒成功送出」的項目（pending／failed），sent 的不用存，
// 因為已經安全在 server 上了，重新整理後本來就會從 /shelf-expiry 讀回來，不需要本機再記一份；
// 這樣也避免 localStorage 愈用愈大、裝著一堆其實已經沒用的「已送出」殘留記錄。failed 存回去時
// 正規化成 pending（重新整理後沒辦法確定使用者有沒有看過失敗訊息，統一當作「還沒送」處理，
// 讓使用者在畫面上重新選一次送出時機，不是自動幫他決定要不要重試）。
export function serializePendingForStorage(list) {
  return (list || [])
    .filter(e => e && (e.status === 'pending' || e.status === 'failed'))
    .map(e => ({ ...e, status: 'pending', errorMsg: undefined }));
}

// 從 localStorage 讀回來：格式不是陣列、JSON壞掉、或任何例外都回空陣列，不拋錯讓整個畫面壞掉。
export function parsePendingFromStorage(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(e => e && e.productId).map(e => ({ ...e, status: 'pending', errorMsg: undefined }));
  } catch (e) {
    return [];
  }
}

// 清單排序（取代／疊加在既有 fv2SortShelfExpiryRows_ 之上）：三層——
// 1. 完全未確認、未記錄：最上面，依最近叫貨日由近到遠（跟原排序規則一致）。
// 2. 已確認但尚未送出成功（pending／sending／failed）：沉到最下面，但排在「已送出/已記錄」
//    之前——這些還需要使用者採取動作（等待送出或重試），比單純已完成的項目更該顯眼。
// 3. 已送出成功（這次畫面存續期間的 sent）或本來就已經記錄在 server 上的：最底部，依效期
//    由近到遠（跟原排序規則一致）。
// rows 需帶 isRecorded／lastOrderDate／currentExpiry（既有欄位）；pendingByProduct 是
// { [productId]: pendingEntry } 的查表。
export function sortShelfExpiryRowsWithPending(rows, pendingByProduct) {
  const lookup = pendingByProduct || {};
  const tierOf = row => {
    const pending = lookup[row.productId];
    if (!pending) return row.isRecorded ? 2 : 0;
    return (pending.status === 'sent') ? 2 : 1;
  };
  const tiers = [[], [], []];
  (rows || []).forEach(row => { tiers[tierOf(row)].push(row); });
  tiers[0].sort((a, b) => (b.lastOrderDate || '').localeCompare(a.lastOrderDate || ''));
  // tier 1（已確認未送出）維持選取順序（陣列原有順序），不額外排序，方便使用者預期「剛選的
  // 在接近剛才操作的位置」，不會因為排序規則被打散到意外的位置。
  tiers[2].sort((a, b) => (a.currentExpiry || '').localeCompare(b.currentExpiry || ''));
  return [...tiers[0], ...tiers[1], ...tiers[2]];
}

// ============================================================
// 「該換貨」標記（分支：feature/shelf-expiry-replace-flag，2026-12-11）：使用者在店端親眼
// 看到的效期不一定是最新一批，記錄這個「實看到的值」之外，還要能額外標記「這批該換貨」。
// 「店端效期」分頁沒有獨立欄位存這個布林值，調查確認改 schema/Worker/GAS 不是這次需要的，
// 沿用既有「備註」欄位，用固定前綴承載，不新增欄位、不動後端。編碼/解碼需成對維護；在
// Google Sheet 原始畫面上看備註欄仍是一行人類可讀文字（例如「[該換貨] 瓶身有點變形」），
// 不是序列化後的亂碼，使用者直接開試算表也看得懂。
// ============================================================
const SHELF_EXPIRY_REPLACE_TAG_ = '[該換貨]';

// 使用者填的備註＋該換貨勾選 → 存進 Sheets「備註」欄的單一字串。
export function encodeShelfExpiryNote({ note = '', replaceFlag = false } = {}) {
  const trimmed = String(note || '').trim();
  if (!replaceFlag) return trimmed;
  return trimmed ? `${SHELF_EXPIRY_REPLACE_TAG_} ${trimmed}` : SHELF_EXPIRY_REPLACE_TAG_;
}

// Sheets 讀回來的「備註」原始字串 → 還原成 {note, replaceFlag}，給下游顯示/判斷用。
// 不是用這個前綴開頭的字串，一律視為沒有該換貨標記，備註原樣傳回。
export function decodeShelfExpiryNote(rawNote) {
  const s = String(rawNote || '');
  if (!s.startsWith(SHELF_EXPIRY_REPLACE_TAG_)) return { note: s, replaceFlag: false };
  return { note: s.slice(SHELF_EXPIRY_REPLACE_TAG_.length).trimStart(), replaceFlag: true };
}
