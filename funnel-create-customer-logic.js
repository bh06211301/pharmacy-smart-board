// 漏斗頁「建立正式客戶並轉正式」（2026-12-02）：純邏輯模組，依賴注入外部呼叫（GAS/快取/
// 篩選分頁寫入），讓 worker.js 的 handleFunnelCreateCustomer 只負責接 HTTP 與組裝真正的
// fetch/KV 實作，這支負責整個流程的判斷與順序——跟 funnel-undo-logic.js 的 runFunnelUndo_
// 同一種設計，為了讓 tools/test-funnel-create-customer.mjs 能直接 import 真正的邏輯測試，
// 不用像 worker.js 其他內部函式那樣另外複製一份鏡像。

export const CREATE_CUSTOMER_ALLOWED_STAGES_ = ['發現', '初訪後', '二訪後'];

// 2026-12-02（審查修正）：建立客戶後立刻檢查代號可不可用，讀的是新客戶資料表 gviz，即使
// invalidatePharmacyCache 已經清掉 KV，gviz 本身（Google 那一端）仍可能有短暫的讀取延遲，
// 導致剛建好的代號還讀不到、誤判成「找不到代號」。只對「找不到代號」這種暫時性狀況重試，
// 「代號已被其他店使用」是確定性的衝突，重試沒有意義，不重試。
export const CUSTOMER_USABLE_RETRY_COUNT_ = 3;
export const CUSTOMER_USABLE_RETRY_DELAY_MS_ = 1500;

export function validateCreateCustomerInput_(body) {
  if (!body || !body.storeId) return { ok: false, error: '缺少 storeId' };
  if (!body.name) return { ok: false, error: '缺少 name（店名）' };
  if (!body.addr) return { ok: false, error: '缺少 addr（地址）' };
  if (!body.requestId) return { ok: false, error: '缺少 requestId' };
  return { ok: true };
}

// ===== 以下跟 funnel.html 的 CITY_PREFIXES_/normalizeForMatch_/suggestCustomerMatches_ 是同一套
// 規則複製貼上（2026-11-11 候選比對邏輯，funnel.html 給「確認已建檔」用，這裡給建立客戶前的
// 重複檢查用）。改規則要兩邊同步改，不要只改一邊。=====
export const CITY_PREFIXES_ = ['台北市', '新北市', '桃園市', '台中市', '台南市', '高雄市', '基隆市', '新竹市',
  '新竹縣', '苗栗縣', '彰化縣', '南投縣', '雲林縣', '嘉義市', '嘉義縣', '屏東縣', '宜蘭縣', '花蓮縣',
  '台東縣', '澎湖縣', '金門縣', '連江縣'];

export function normalizeForMatch_(s) {
  let t = String(s || '').replace(/臺/g, '台');
  t = t.replace(/[！-～]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)); // 全形轉半形
  t = t.replace(/[()（）]/g, ''); // 括號本身拿掉，裡面文字留著繼續比對
  t = t.replace(/\d+樓|\d+F/gi, ''); // 樓層描述
  t = t.replace(/\s|　/g, ''); // 一般空白＋全形空白
  for (const city of CITY_PREFIXES_) {
    if (t.indexOf(city) === 0) { t = t.slice(city.length); break; }
  }
  return t;
}

export function suggestCustomerMatches_(storeName, storeAddress, pharmacies) {
  const nameQ = normalizeForMatch_(storeName);
  const addrQ = normalizeForMatch_(storeAddress);
  const scored = (pharmacies || []).map(p => {
    const pName = normalizeForMatch_(p.name);
    const pAddr = normalizeForMatch_(p.address);
    let score = 0;
    if (addrQ && pAddr) {
      if (addrQ === pAddr) score += 100;
      else if (pAddr.indexOf(addrQ) >= 0 || addrQ.indexOf(pAddr) >= 0) score += 40;
    }
    if (nameQ && pName) {
      if (nameQ === pName) score += 60;
      else if (pName.indexOf(nameQ) >= 0 || nameQ.indexOf(pName) >= 0) score += 25;
    }
    return { p, score };
  }).filter(x => x.score > 0);
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 3).map(x => x.p);
}
// ===== 複製貼上區段結束 =====

// 建客戶核心：客戶表重複比對。overrideDuplicate===true 時完全跳過，不呼叫 fetchFreshPharmacies。
// 抽成獨立函式（2026-12-03，field-create-customer-logic.js 的 runFieldCreateCustomer_ 重用），
// 跟 runFunnelCreateCustomer_ 原本的行為完全一樣，只是抽出來。回傳 null 表示沒有重複、可以繼續；
// 回傳 {status,body} 表示要直接把這個結果回給前端（409）。
export async function checkCustomerDuplicate_({ name, addr, overrideDuplicate, fetchFreshPharmacies }) {
  if (overrideDuplicate === true) return null;
  const pharmacies = await fetchFreshPharmacies();
  const similar = suggestCustomerMatches_(name, addr, pharmacies);
  if (!similar.length) return null;
  return {
    status: 409,
    body: {
      error: '找到可能相似的既有客戶，請確認是不是同一家店',
      candidates: similar.map(p => ({ id: p.id, name: p.name, address: p.address })),
    },
  };
}

// 建客戶核心：呼叫 GAS newPharmacy，清快取，短重試確認代號可見（gviz 短暫讀取延遲，見上面
// CUSTOMER_USABLE_RETRY_COUNT_ 的註解）。不含輸入驗證、不含重複比對——呼叫端自己先做完那兩步。
// 抽成獨立函式（2026-12-03），runFunnelCreateCustomer_／runFieldCreateCustomer_ 共用這一步，
// 行為跟原本寫在 runFunnelCreateCustomer_ 裡面時完全一樣。
export async function createCustomerAndVerify_({
  name, addr, tel, keyManTitle, keyManName, owner, lat, lng, requestId,
  callCreateCustomer, invalidatePharmacyCache, checkCustomerIdUsable, sleep,
}) {
  const createRes = await callCreateCustomer({ requestId, name, addr, tel, keyManTitle, keyManName, owner, lat, lng });
  if (!createRes.success) {
    return { status: 502, body: { error: '建立正式客戶失敗：' + (createRes.error || '未知錯誤') } };
  }
  const customerId = createRes.customerId;

  await invalidatePharmacyCache();

  // 只對「找不到代號」（reason/retryable 由呼叫端的 checkCustomerIdUsable 判斷）重試，最多
  // CUSTOMER_USABLE_RETRY_COUNT_ 次，每次間隔 CUSTOMER_USABLE_RETRY_DELAY_MS_、重試前先清一次
  // 快取（可能剛好介於上一次清除跟這次檢查之間又被別的請求讀暖了）。「代號已被其他店使用」
  // 這類確定性錯誤（usable.retryable !== true）不重試，直接走失敗分支。
  let usable = await checkCustomerIdUsable(customerId);
  for (let attempt = 0; attempt < CUSTOMER_USABLE_RETRY_COUNT_ && !usable.ok && usable.retryable; attempt++) {
    await sleep(CUSTOMER_USABLE_RETRY_DELAY_MS_);
    await invalidatePharmacyCache();
    usable = await checkCustomerIdUsable(customerId);
  }
  if (!usable.ok) {
    return {
      status: 502,
      body: {
        error: '客戶已建立（代號 ' + customerId + '），但轉正式前的檢查沒通過：' + usable.error +
          '。請改用「確認已建檔」並填入此代號，不要重新建立客戶。',
        customerId, created: true,
      },
    };
  }
  return { status: 200, body: { success: true, customerId, created: true } };
}

// 主流程。所有外部效果都用注入函式，方便 mock 測試；worker.js 的 handleFunnelCreateCustomer
// 負責組出這些注入函式的真正實作（真正的 fetch/KV）。
//
// 參數：
//   storeId/requestId/name/addr/tel/keyManTitle/keyManName/owner/lat/lng/overrideDuplicate — 來自 body
//   fetchScreeningRow()            → Promise<{id,name,stage,...}|null>
//   fetchFreshPharmacies()         → Promise<[{id,name,address}]>（必須是跳過快取的即時資料）
//   callCreateCustomer({...})      → Promise<{success,customerId,error}>（呼叫 GAS newPharmacy）
//   invalidatePharmacyCache()      → Promise<void>
//   checkCustomerIdUsable(id)      → Promise<{ok:true}|{ok:false,error}>（代號存在性＋重複使用防呆）
//   callAddStageHistory({...})     → Promise<{success,eventId,error}>
//   invalidateHistoryCache()       → Promise<void>
//   writeScreeningStage({...})     → Promise<{status,body:{success,stage,...}}>
//
// 失敗模式（第4步 callCreateCustomer 成功之後任何一步失敗）：一律回應帶 customerId 跟
// created:true，並在 error 文字裡明確指示「改用確認已建檔，不要重新建立客戶」——不自動重試
// 建立客戶（GAS 的 requestId 冪等只保護「同一個 requestId 不重複 appendRow」，換 requestId
// 重試等於又建一筆）。
//
// 2026-12-03：建客戶核心（客戶表重複比對、呼叫 newPharmacy、清快取、短重試）已抽成
// checkCustomerDuplicate_／createCustomerAndVerify_，這支只保留「漏斗轉正式」專屬的部分（篩選
// 分頁階段檢查、階段歷程、寫篩選分頁），跟 field-create-customer-logic.js 的
// runFieldCreateCustomer_ 共用同一套核心，行為不變。
export async function runFunnelCreateCustomer_({
  storeId, requestId, name, addr, tel, keyManTitle, keyManName, owner, lat, lng, overrideDuplicate,
  fetchScreeningRow, fetchFreshPharmacies, callCreateCustomer, invalidatePharmacyCache,
  checkCustomerIdUsable, callAddStageHistory, invalidateHistoryCache, writeScreeningStage,
  sleep,
}) {
  const inputCheck = validateCreateCustomerInput_({ storeId, name, addr, requestId });
  if (!inputCheck.ok) return { status: 400, body: { error: inputCheck.error } };

  const row = await fetchScreeningRow();
  if (!row) return { status: 404, body: { error: `篩選分頁找不到這家店：${storeId}` } };
  const fromStage = row.stage;
  if (CREATE_CUSTOMER_ALLOWED_STAGES_.indexOf(fromStage) < 0) {
    return { status: 400, body: { error: '目前階段不允許建立正式客戶並轉正式（必須是發現～二訪後之一）' } };
  }

  const dupCheck = await checkCustomerDuplicate_({ name, addr, overrideDuplicate, fetchFreshPharmacies });
  if (dupCheck) return dupCheck;

  const createResult = await createCustomerAndVerify_({
    name, addr, tel, keyManTitle, keyManName, owner, lat, lng, requestId,
    callCreateCustomer, invalidatePharmacyCache, checkCustomerIdUsable, sleep,
  });
  if (createResult.status !== 200) return createResult;
  const customerId = createResult.body.customerId;

  const historyRes = await callAddStageHistory({ storeId, storeName: row.name, fromStage, toStage: '轉正式', customerId, requestId });
  if (!historyRes.success) {
    return {
      status: 502,
      body: {
        error: '客戶已建立（代號 ' + customerId + '），但階段歷程寫入失敗：' + (historyRes.error || '未知錯誤') +
          '。請改用「確認已建檔」並填入此代號，不要重新建立客戶。',
        customerId, created: true,
      },
    };
  }
  await invalidateHistoryCache();

  const stepResult = await writeScreeningStage({ storeId, fromStage, toStage: '轉正式', historyEventId: historyRes.eventId, customerId });
  if (!stepResult.body.success) {
    return {
      status: stepResult.status,
      body: {
        ...stepResult.body,
        error: '客戶已建立（代號 ' + customerId + '）。' + stepResult.body.error +
          '（若階段歷程已回滾，可改用「確認已建檔」並填入此代號重新轉正式；不要重新建立客戶。）',
        customerId, created: true,
      },
    };
  }

  return { status: 200, body: { success: true, customerId, stage: stepResult.body.stage, created: true } };
}
