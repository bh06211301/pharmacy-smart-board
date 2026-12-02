// 外勤模式「新增正式客戶」（分支 feature/field-create-customer，2026-12-03）：純邏輯模組，
// 跟 funnel-create-customer-logic.js 的 runFunnelCreateCustomer_ 同一種設計（依賴注入外部
// 呼叫，讓 worker.js 的 handleCreateFieldCustomer 只負責接 HTTP 與組裝真正的 fetch/KV 實作）。
//
// 跟漏斗頁「建立正式客戶並轉正式」的差異：這裡的店完全不在篩選分頁（新店開發）流程裡——站在
// 老爸的店門口、或臨時遇到的新店，連 storeId 都沒有。所以重用 funnel-create-customer-logic.js
// 的 checkCustomerDuplicate_／createCustomerAndVerify_（建客戶核心：客戶表重複比對、呼叫
// newPharmacy、清快取、短重試確認代號可見），不重寫；但不寫階段歷程、不動篩選分頁——那是
// 漏斗轉正式才要做的事。另外多一個漏斗頁沒有的檢查：如果這家店其實已經在篩選分頁裡（同名或
// 同地址），要擋下來導向漏斗頁，不要在這裡重複建檔產生兩邊不同步。
import {
  checkCustomerDuplicate_, createCustomerAndVerify_, suggestCustomerMatches_,
} from './funnel-create-customer-logic.js';

export const FIELD_CREATE_CUSTOMER_VALID_OWNERS_ = ['我', '老爸'];

export function validateFieldCreateCustomerInput_(body) {
  if (!body || !body.requestId) return { ok: false, error: '缺少 requestId' };
  if (!body.name) return { ok: false, error: '缺少 name（店名）' };
  if (!body.addr) return { ok: false, error: '缺少 addr（地址）' };
  if (body.owner && FIELD_CREATE_CUSTOMER_VALID_OWNERS_.indexOf(body.owner) < 0) {
    return { ok: false, error: 'owner 只能是「我」或「老爸」' };
  }
  return { ok: true };
}

// 參數：
//   name/addr/tel/keyManTitle/keyManName/owner/lat/lng/requestId/overrideDuplicate — 來自 body，
//     owner 空值時 createCustomerAndVerify_ 會收到 '我'（預設）
//   ignoreScreeningMatch — 故意不給前端用的旗標（繞過篩選分頁導向），只有未來真的需要時才開放，
//     目前 worker.js 的 handleCreateFieldCustomer 不會讀這個 body 欄位餵進來
//   fetchFreshPharmacies()   → Promise<[{id,name,address}]>（客戶表重複比對用，跳過快取）
//   fetchScreeningRows()     → Promise<[{id,name,address}]>（篩選分頁比對用，跟上面同格式）
//   callCreateCustomer({...}) → Promise<{success,customerId,error}>（呼叫 GAS newPharmacy）
//   invalidatePharmacyCache() → Promise<void>
//   checkCustomerIdUsable(id) → Promise<{ok:true}|{ok:false,error,retryable}>
//
// 流程：驗證輸入 → 客戶表重複比對（409＋候選，overrideDuplicate 可繞過）→ 篩選分頁比對（同名
// 或同地址命中就 409＋inScreening:true＋storeId，ignoreScreeningMatch 才可繞過；overrideDuplicate
// 不會繞過這一步，兩個旗標的作用範圍不一樣）→ 建立客戶＋短重試確認代號可見。
export async function runFieldCreateCustomer_({
  name, addr, tel, keyManTitle, keyManName, owner, lat, lng, requestId, overrideDuplicate, ignoreScreeningMatch,
  fetchFreshPharmacies, fetchScreeningRows, callCreateCustomer, invalidatePharmacyCache,
  checkCustomerIdUsable, sleep,
}) {
  const inputCheck = validateFieldCreateCustomerInput_({ name, addr, requestId, owner });
  if (!inputCheck.ok) return { status: 400, body: { error: inputCheck.error } };

  const dupCheck = await checkCustomerDuplicate_({ name, addr, overrideDuplicate, fetchFreshPharmacies });
  if (dupCheck) return dupCheck;

  if (ignoreScreeningMatch !== true) {
    const screeningRows = await fetchScreeningRows();
    const screeningMatches = suggestCustomerMatches_(name, addr, screeningRows);
    if (screeningMatches.length) {
      const m = screeningMatches[0];
      return {
        status: 409,
        body: {
          error: '這家已經在新店開發裡（篩選分頁），請改用漏斗頁「建立正式客戶並轉正式」，不要在這裡重複建立',
          inScreening: true,
          storeId: m.id,
          storeName: m.name,
        },
      };
    }
  }

  return await createCustomerAndVerify_({
    name, addr, tel, keyManTitle, keyManName, owner: owner || '我', lat, lng, requestId,
    callCreateCustomer, invalidatePharmacyCache, checkCustomerIdUsable, sleep,
  });
}
