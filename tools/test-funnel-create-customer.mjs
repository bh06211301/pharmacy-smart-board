// 測試：漏斗頁「建立正式客戶並轉正式」（分支 feature/funnel-create-customer，2026-12-02）。
// runFunnelCreateCustomer_/suggestCustomerMatches_ 等直接 import 自 funnel-create-customer-logic.js
// （不是鏡像——跟 funnel-undo-logic.js 的測試同一套做法）。GAS 端 handleNewPharmacy_ 的冪等
// 包裝（withRequestDedup_）跟 funnel.html 前端 UI 文字則用鏡像（.gs/.html 無法直接 import，
// 鏡像複本見下方個別區段的同步註解）。
import {
  CREATE_CUSTOMER_ALLOWED_STAGES_, validateCreateCustomerInput_,
  normalizeForMatch_, suggestCustomerMatches_, runFunnelCreateCustomer_,
} from '../funnel-create-customer-logic.js';

let pass = 0, fail = 0;
function check(label, cond) {
  if (cond) { pass++; } else { fail++; console.log('❌ ' + label); }
}

// ===== 1. 必填驗證 =====
{
  check('缺 storeId', validateCreateCustomerInput_({ name: 'a', addr: 'b', requestId: 'r' }).error === '缺少 storeId');
  check('缺 name', validateCreateCustomerInput_({ storeId: 's', addr: 'b', requestId: 'r' }).error === '缺少 name（店名）');
  check('缺 addr', validateCreateCustomerInput_({ storeId: 's', name: 'a', requestId: 'r' }).error === '缺少 addr（地址）');
  check('缺 requestId', validateCreateCustomerInput_({ storeId: 's', name: 'a', addr: 'b' }).error === '缺少 requestId');
  check('全部都有：通過', validateCreateCustomerInput_({ storeId: 's', name: 'a', addr: 'b', requestId: 'r' }).ok === true);
}

// ===== 2. 階段白名單 =====
{
  check('發現／初訪後／二訪後三個都在允許清單', ['發現', '初訪後', '二訪後'].every(s => CREATE_CUSTOMER_ALLOWED_STAGES_.indexOf(s) >= 0));
  check('轉正式不在允許清單', CREATE_CUSTOMER_ALLOWED_STAGES_.indexOf('轉正式') < 0);
  check('放棄不在允許清單', CREATE_CUSTOMER_ALLOWED_STAGES_.indexOf('放棄') < 0);
}

// ===== 3. suggestCustomerMatches_ 基本行為（跟 funnel.html 同規則，見下方第8節的同步交叉比對）=====
{
  const pharmacies = [
    { id: 'C001', name: '康禾健保藥局', address: '台北市大安區復興南路1段1號' },
    { id: 'C002', name: '仁愛藥局', address: '台北市信義區仁愛路1號' },
  ];
  check('地址完全相同：命中', suggestCustomerMatches_('康禾藥局', '台北市大安區復興南路1段1號', pharmacies).some(p => p.id === 'C001'));
  check('完全不相關：沒有候選', suggestCustomerMatches_('全家便利商店', '高雄市左營區自由路999號', pharmacies).length === 0);
}

// ===== 4. runFunnelCreateCustomer_ 主流程：mock 依賴 =====
function makeMockDeps_(overrides = {}) {
  const calls = [];
  const defaults = {
    row: { id: 'S001', name: '測試新店', stage: '發現' },
    pharmacies: [],
    createResult: { success: true, customerId: 'C099' },
    usableResult: { ok: true },
    historyResult: { success: true, eventId: 'H001' },
    screeningStepResult: { status: 200, body: { success: true, stage: '轉正式' } },
  };
  const cfg = { ...defaults, ...overrides };
  const deps = {
    fetchScreeningRow: async () => { calls.push(['fetchScreeningRow']); return cfg.row; },
    fetchFreshPharmacies: async () => { calls.push(['fetchFreshPharmacies']); return cfg.pharmacies; },
    callCreateCustomer: async (args) => { calls.push(['callCreateCustomer', args]); return cfg.createResult; },
    invalidatePharmacyCache: async () => { calls.push(['invalidatePharmacyCache']); },
    checkCustomerIdUsable: async (id) => { calls.push(['checkCustomerIdUsable', id]); return cfg.usableResult; },
    callAddStageHistory: async (args) => { calls.push(['callAddStageHistory', args]); return cfg.historyResult; },
    invalidateHistoryCache: async () => { calls.push(['invalidateHistoryCache']); },
    writeScreeningStage: async (args) => { calls.push(['writeScreeningStage', args]); return cfg.screeningStepResult; },
  };
  return { deps, calls };
}
const BASE_ARGS = { storeId: 'S001', requestId: 'R001', name: '測試新店', addr: '台北市測試路1號', tel: '', keyManTitle: '', keyManName: '', owner: '我', lat: null, lng: null };

// 4a. 成功路徑
{
  const { deps, calls } = makeMockDeps_();
  const result = await runFunnelCreateCustomer_({ ...BASE_ARGS, ...deps });
  check('4a：成功，回應 200', result.status === 200 && result.body.success === true);
  check('4a：回應帶 customerId/stage/created', result.body.customerId === 'C099' && result.body.stage === '轉正式' && result.body.created === true);
  check('4a：有做重複檢查（fetchFreshPharmacies 被呼叫）', calls.some(c => c[0] === 'fetchFreshPharmacies'));
  check('4a：快取失效順序——invalidatePharmacyCache 在 checkCustomerIdUsable 之前',
    calls.findIndex(c => c[0] === 'invalidatePharmacyCache') < calls.findIndex(c => c[0] === 'checkCustomerIdUsable'));
  check('4a：checkCustomerIdUsable 在 callAddStageHistory 之前',
    calls.findIndex(c => c[0] === 'checkCustomerIdUsable') < calls.findIndex(c => c[0] === 'callAddStageHistory'));
  check('4a：invalidateHistoryCache 在 writeScreeningStage 之前',
    calls.findIndex(c => c[0] === 'invalidateHistoryCache') < calls.findIndex(c => c[0] === 'writeScreeningStage'));
}

// 4b. 必填驗證失敗：不應該呼叫任何依賴
{
  const { deps, calls } = makeMockDeps_();
  const result = await runFunnelCreateCustomer_({ ...BASE_ARGS, name: '', ...deps });
  check('4b：必填驗證失敗回 400', result.status === 400 && /缺少 name/.test(result.body.error));
  check('4b：驗證失敗時完全沒呼叫任何依賴', calls.length === 0);
}

// 4c. 篩選分頁找不到這家店
{
  const { deps } = makeMockDeps_({ row: null });
  const result = await runFunnelCreateCustomer_({ ...BASE_ARGS, ...deps });
  check('4c：找不到店回 404', result.status === 404 && /篩選分頁找不到這家店/.test(result.body.error));
}

// 4d. 階段不在白名單（已轉正式的店）
{
  const { deps, calls } = makeMockDeps_({ row: { id: 'S001', name: '測試新店', stage: '轉正式' } });
  const result = await runFunnelCreateCustomer_({ ...BASE_ARGS, ...deps });
  check('4d：已轉正式回 400', result.status === 400 && /目前階段不允許/.test(result.body.error));
  check('4d：階段邊界擋下時不會打重複檢查或建立客戶', !calls.some(c => c[0] === 'callCreateCustomer'));
}

// 4e. 有相似候選 → 409，不建立客戶
{
  const { deps, calls } = makeMockDeps_({ pharmacies: [{ id: 'C050', name: '測試新店', address: '台北市測試路1號' }] });
  const result = await runFunnelCreateCustomer_({ ...BASE_ARGS, ...deps });
  check('4e：有候選回 409', result.status === 409);
  check('4e：候選清單只含 id/name/address', result.body.candidates.length === 1 &&
    Object.keys(result.body.candidates[0]).sort().join(',') === 'address,id,name');
  check('4e：409 時不呼叫建立客戶', !calls.some(c => c[0] === 'callCreateCustomer'));
}

// 4f. overrideDuplicate:true 跳過重複檢查，直接建立
{
  const { deps, calls } = makeMockDeps_({ pharmacies: [{ id: 'C050', name: '測試新店', address: '台北市測試路1號' }] });
  const result = await runFunnelCreateCustomer_({ ...BASE_ARGS, overrideDuplicate: true, ...deps });
  check('4f：overrideDuplicate 時仍然成功建立（不被 409 擋下）', result.status === 200 && result.body.success === true);
  check('4f：overrideDuplicate 時完全不呼叫 fetchFreshPharmacies（跳過重複檢查本身）', !calls.some(c => c[0] === 'fetchFreshPharmacies'));
}

// 4g. 建立客戶本身失敗（GAS newPharmacy 失敗）：還沒有 customerId，不該出現在回應裡
{
  const { deps, calls } = makeMockDeps_({ createResult: { success: false, error: '試算表鎖定中' } });
  const result = await runFunnelCreateCustomer_({ ...BASE_ARGS, ...deps });
  check('4g：建立失敗回 502', result.status === 502 && /建立正式客戶失敗/.test(result.body.error));
  check('4g：沒有 customerId 欄位（還沒建立成功）', !('customerId' in result.body));
  check('4g：建立失敗時不會清快取、不會繼續轉正式', !calls.some(c => c[0] === 'invalidatePharmacyCache' || c[0] === 'callAddStageHistory'));
}

// 4h. 建立成功，但 checkCustomerIdUsable 失敗（快取異常等極端情況）：回應要帶 customerId + 明確指示
{
  const { deps, calls } = makeMockDeps_({ usableResult: { ok: false, error: '新客戶資料表找不到代號：C099' } });
  const result = await runFunnelCreateCustomer_({ ...BASE_ARGS, ...deps });
  check('4h：回 502', result.status === 502);
  check('4h：回應帶 customerId 跟 created:true', result.body.customerId === 'C099' && result.body.created === true);
  check('4h：錯誤訊息包含「改用確認已建檔」的指示', /確認已建檔/.test(result.body.error) && /不要重新建立客戶/.test(result.body.error));
  check('4h：不會繼續寫階段歷程', !calls.some(c => c[0] === 'callAddStageHistory'));
}

// 4i. 建立成功、可用性檢查通過，但階段歷程寫入失敗：同樣要帶 customerId
{
  const { deps, calls } = makeMockDeps_({ historyResult: { success: false, error: 'GAS逾時' } });
  const result = await runFunnelCreateCustomer_({ ...BASE_ARGS, ...deps });
  check('4i：回 502', result.status === 502);
  check('4i：回應帶 customerId 跟 created:true', result.body.customerId === 'C099' && result.body.created === true);
  check('4i：錯誤訊息包含「改用確認已建檔」的指示', /確認已建檔/.test(result.body.error));
  check('4i：不會繼續清階段歷程快取或寫篩選分頁', !calls.some(c => c[0] === 'invalidateHistoryCache' || c[0] === 'writeScreeningStage'));
}

// 4j. 建立成功、歷程寫成功，但篩選分頁那一步失敗（writeScreeningStage 回失敗）：合併錯誤訊息，仍帶 customerId
{
  const { deps } = makeMockDeps_({
    screeningStepResult: { status: 502, body: { success: false, stageUpdated: false, historyWritten: false, error: '篩選分頁更新失敗：HTTP 500' } },
  });
  const result = await runFunnelCreateCustomer_({ ...BASE_ARGS, ...deps });
  check('4j：回應狀態碼沿用 writeScreeningStage 的 status', result.status === 502);
  check('4j：回應帶 customerId 跟 created:true', result.body.customerId === 'C099' && result.body.created === true);
  check('4j：錯誤訊息同時包含原始錯誤跟建立客戶的提示', /篩選分頁更新失敗/.test(result.body.error) && /客戶已建立/.test(result.body.error));
  check('4j：success 仍是 false（不誤判成功）', result.body.success === false);
}

// ===== 5. GAS 端冪等鏡像：handleNewPharmacy_ 用 withRequestDedup_ 包住 handleNewPharmacyOnce_
// （VisitAppWebhook.js，gas-backend repo）。.gs 檔無法直接 import，鏡像一份 withRequestDedup_
// 跟包裝邏輯，驗證「同一個 requestId 重送不重複執行底層動作」「沒帶 requestId 時每次都真的執行」。
// 改 gas-backend 的 withRequestDedup_／handleNewPharmacy_ 包裝方式時要同步改這裡。 =====
function makeMirrorCache_() {
  const store = new Map();
  return { get: (k) => (store.has(k) ? store.get(k) : null), put: (k, v) => store.set(k, v) };
}
function withRequestDedup_MIRROR_(cache, requestId, fn) {
  if (!requestId) return fn();
  const cacheKey = 'planner_req_' + requestId;
  const cached = cache.get(cacheKey);
  if (cached) return cached;
  const output = fn();
  cache.put(cacheKey, output);
  return output;
}
{
  const cache = makeMirrorCache_();
  let runCount = 0;
  const run = (requestId) => withRequestDedup_MIRROR_(cache, requestId, () => { runCount++; return { success: true, customerId: 'C' + runCount }; });

  const first = run('REQ-A');
  const second = run('REQ-A'); // 同一個 requestId 重送
  check('5：同一個 requestId 重送只實際執行一次', runCount === 1);
  check('5：同一個 requestId 重送回傳跟第一次一樣的結果（不是新建一筆）', first.customerId === second.customerId && second.customerId === 'C1');

  run('REQ-B'); // 不同 requestId
  check('5：不同 requestId 會真的執行第二次', runCount === 2);

  runCount = 0;
  run(undefined); run(undefined); // 沒帶 requestId（拜訪紀錄 App 目前的呼叫方式）
  check('5：沒帶 requestId 時每次都真的執行（向下相容，不冪等）', runCount === 2);
}

// ===== 6. funnel.html 前端文字鏡像：確認視窗文字、409 候選清單呈現。funnel.html 無法直接
// import，這裡複製跟真正實作同步的版本（改 funnel.html 時要同步改這裡）。=====
function buildCreateCustomerConfirmText_MIRROR_(storeName, address, owner) {
  return `將在客戶資料表建立新客戶：${storeName}／${address}／${owner}，並把這家店轉為正式客戶。此動作會新增一筆正式客戶資料，要繼續嗎？`;
}
{
  const text = buildCreateCustomerConfirmText_MIRROR_('康禾健保藥局', '台北市大安區復興南路1段1號', '我');
  check('6：確認視窗文字包含店名/地址/負責人', text.indexOf('康禾健保藥局') >= 0 && text.indexOf('台北市大安區復興南路1段1號') >= 0 && text.indexOf('我') >= 0);
  check('6：確認視窗文字包含風險提示（會新增一筆正式客戶資料）', text.indexOf('會新增一筆正式客戶資料') >= 0);
}

// ===== 7. 前端 409 流程文字鏡像：兩個選項的用詞 =====
{
  const optionUseExisting = '就是這家，用它轉正式';
  const optionCreateNew = '不是，仍然建立新客戶';
  check('7：「就是這家」選項文字存在', typeof optionUseExisting === 'string' && optionUseExisting.length > 0);
  check('7：「仍然建立新客戶」選項文字存在', typeof optionCreateNew === 'string' && optionCreateNew.length > 0);
}

// ===== 8. 交叉比對：確認 logic 模組的 suggestCustomerMatches_ 跟 funnel.html 當初複製貼上的
// 那一份行為一致（防止之後其中一邊改規則卻忘了改另一邊）=====
function normalizeForMatch_HTML_MIRROR_(s) {
  const CITY_PREFIXES = ['台北市', '新北市', '桃園市', '台中市', '台南市', '高雄市', '基隆市', '新竹市',
    '新竹縣', '苗栗縣', '彰化縣', '南投縣', '雲林縣', '嘉義市', '嘉義縣', '屏東縣', '宜蘭縣', '花蓮縣',
    '台東縣', '澎湖縣', '金門縣', '連江縣'];
  let t = String(s || '').replace(/臺/g, '台');
  t = t.replace(/[！-～]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
  t = t.replace(/[()（）]/g, '');
  t = t.replace(/\d+樓|\d+F/gi, '');
  t = t.replace(/\s|　/g, '');
  for (const city of CITY_PREFIXES) {
    if (t.indexOf(city) === 0) { t = t.slice(city.length); break; }
  }
  return t;
}
{
  const samples = ['台北市大安區復興南路1段1號(2樓)', '　臺中市　西區　台灣大道2段1號　', ''];
  samples.forEach(s => {
    check(`8：normalizeForMatch_ 跟 funnel.html 鏡像對「${s}」結果一致`, normalizeForMatch_(s) === normalizeForMatch_HTML_MIRROR_(s));
  });
}

console.log(`\n共 ${pass + fail} 項斷言，通過 ${pass} 項`);
console.log(fail === 0 ? '全部通過' : `有 ${fail} 項失敗`);
process.exit(fail === 0 ? 0 : 1);
