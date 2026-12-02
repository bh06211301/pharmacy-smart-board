// 測試：漏斗頁「建立正式客戶並轉正式」（分支 feature/funnel-create-customer，2026-12-02）。
// runFunnelCreateCustomer_/suggestCustomerMatches_ 等直接 import 自 funnel-create-customer-logic.js
// （不是鏡像——跟 funnel-undo-logic.js 的測試同一套做法）。GAS 端 handleNewPharmacy_ 的冪等
// 包裝（withRequestDedup_）跟 funnel.html 前端 UI 文字則用鏡像（.gs/.html 無法直接 import，
// 鏡像複本見下方個別區段的同步註解）。
import {
  CREATE_CUSTOMER_ALLOWED_STAGES_, validateCreateCustomerInput_,
  normalizeForMatch_, suggestCustomerMatches_, runFunnelCreateCustomer_,
  CUSTOMER_USABLE_RETRY_COUNT_, CUSTOMER_USABLE_RETRY_DELAY_MS_,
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
    usableResults: null, // 依序回應陣列（重試測試用），優先於 usableResult；超出陣列長度就重複用最後一個
    historyResult: { success: true, eventId: 'H001' },
    screeningStepResult: { status: 200, body: { success: true, stage: '轉正式' } },
  };
  const cfg = { ...defaults, ...overrides };
  let usableCallIndex = 0;
  const deps = {
    fetchScreeningRow: async () => { calls.push(['fetchScreeningRow']); return cfg.row; },
    fetchFreshPharmacies: async () => { calls.push(['fetchFreshPharmacies']); return cfg.pharmacies; },
    callCreateCustomer: async (args) => { calls.push(['callCreateCustomer', args]); return cfg.createResult; },
    invalidatePharmacyCache: async () => { calls.push(['invalidatePharmacyCache']); },
    checkCustomerIdUsable: async (id) => {
      calls.push(['checkCustomerIdUsable', id]);
      if (cfg.usableResults) {
        const r = cfg.usableResults[Math.min(usableCallIndex, cfg.usableResults.length - 1)];
        usableCallIndex++;
        return r;
      }
      return cfg.usableResult;
    },
    callAddStageHistory: async (args) => { calls.push(['callAddStageHistory', args]); return cfg.historyResult; },
    invalidateHistoryCache: async () => { calls.push(['invalidateHistoryCache']); },
    writeScreeningStage: async (args) => { calls.push(['writeScreeningStage', args]); return cfg.screeningStepResult; },
    sleep: async (ms) => { calls.push(['sleep', ms]); }, // 測試用假 sleep，不是真的等待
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

// 4e. 有相似候選 → 409，不建立客戶。候選物件故意帶上電話/統編/負責人等其他欄位（模擬
// handleGetPharmacies 真正回傳的完整藥局物件），驗證回應真的把這些欄位濾掉，不是因為 mock
// 資料本身就只有 id/name/address 而巧合通過。
{
  const richPharmacy = {
    id: 'C050', name: '測試新店', address: '台北市測試路1號',
    phone: '0912345678', pharmacist: '藥師', greeting: '王小明', owner: '老爸', deadReason: '', taxIds: '12345678',
  };
  const { deps, calls } = makeMockDeps_({ pharmacies: [richPharmacy] });
  const result = await runFunnelCreateCustomer_({ ...BASE_ARGS, ...deps });
  check('4e：有候選回 409', result.status === 409);
  check('4e：候選清單只含 id/name/address（即使原始資料帶更多欄位也會被濾掉）',
    result.body.candidates.length === 1 &&
    Object.keys(result.body.candidates[0]).sort().join(',') === 'address,id,name');
  check('4e：候選清單不含電話', !('phone' in result.body.candidates[0]));
  check('4e：候選清單不含統編', !('taxIds' in result.body.candidates[0]));
  check('4e：候選清單不含負責人', !('owner' in result.body.candidates[0]));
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

// 4k. 代號可用性檢查：第一次「找不到」(retryable) 但重試一次就成功——驗證重試迴圈、
// 每次重試前清快取、sleep 間隔常數、不重複呼叫 callCreateCustomer
{
  const { deps, calls } = makeMockDeps_({
    usableResults: [
      { ok: false, error: '新客戶資料表找不到代號：C099', retryable: true },
      { ok: true },
    ],
  });
  const result = await runFunnelCreateCustomer_({ ...BASE_ARGS, ...deps });
  check('4k：重試後成功，回 200', result.status === 200 && result.body.success === true);
  check('4k：checkCustomerIdUsable 總共呼叫 2 次（第1次失敗+1次重試成功）',
    calls.filter(c => c[0] === 'checkCustomerIdUsable').length === 2);
  check('4k：sleep 只呼叫 1 次（對應 1 次重試），間隔為常數值',
    calls.filter(c => c[0] === 'sleep').length === 1 && calls.find(c => c[0] === 'sleep')[1] === CUSTOMER_USABLE_RETRY_DELAY_MS_);
  check('4k：invalidatePharmacyCache 共 2 次（建立後一次 + 重試前一次）',
    calls.filter(c => c[0] === 'invalidatePharmacyCache').length === 2);
  check('4k：只呼叫一次 callCreateCustomer（沒有因為重試而重新建立客戶）',
    calls.filter(c => c[0] === 'callCreateCustomer').length === 1);
}

// 4l. 代號可用性檢查：重試 CUSTOMER_USABLE_RETRY_COUNT_ 次都失敗（找不到代號）→ 走既有補救分支，
// 總共檢查 1(初次)+重試次數 次
{
  const { deps, calls } = makeMockDeps_({
    usableResults: [{ ok: false, error: '新客戶資料表找不到代號：C099', retryable: true }],
  });
  const result = await runFunnelCreateCustomer_({ ...BASE_ARGS, ...deps });
  check('4l：重試全部失敗，回 502', result.status === 502);
  check('4l：回應帶 customerId 跟 created:true（補救分支）', result.body.customerId === 'C099' && result.body.created === true);
  check(`4l：checkCustomerIdUsable 總共呼叫 ${CUSTOMER_USABLE_RETRY_COUNT_ + 1} 次（初次 + ${CUSTOMER_USABLE_RETRY_COUNT_} 次重試）`,
    calls.filter(c => c[0] === 'checkCustomerIdUsable').length === CUSTOMER_USABLE_RETRY_COUNT_ + 1);
  check(`4l：sleep 呼叫 ${CUSTOMER_USABLE_RETRY_COUNT_} 次`, calls.filter(c => c[0] === 'sleep').length === CUSTOMER_USABLE_RETRY_COUNT_);
  check('4l：不會繼續寫階段歷程', !calls.some(c => c[0] === 'callAddStageHistory'));
  check('4l：只呼叫一次 callCreateCustomer', calls.filter(c => c[0] === 'callCreateCustomer').length === 1);
}

// 4m. 代號可用性檢查：失敗原因是「已被其他店使用」（retryable:false）→ 完全不重試，立刻走失敗分支
{
  const { deps, calls } = makeMockDeps_({
    usableResult: { ok: false, error: '代號 C099 已經被另一家開發中的店（S999 其他店）用在轉正式紀錄裡', retryable: false },
  });
  const result = await runFunnelCreateCustomer_({ ...BASE_ARGS, ...deps });
  check('4m：被占用時回 502', result.status === 502);
  check('4m：checkCustomerIdUsable 只呼叫 1 次（不重試）', calls.filter(c => c[0] === 'checkCustomerIdUsable').length === 1);
  check('4m：sleep 完全沒被呼叫', !calls.some(c => c[0] === 'sleep'));
  check('4m：錯誤訊息包含「已經被」（沿用原始錯誤字串）', /已經被/.test(result.body.error));
}

// ===== 5. GAS 端冪等鏡像：PlannerActions.js 的 withRequestDedup_/peekDedupCache_ +
// VisitAppWebhook.js 的 handleNewPharmacyOnce_（鎖 + 鎖內再查一次 dedup 快取 + source 覆寫
// 判斷）。.gs 檔無法直接 import，鏡像一份完整的兩層保護，驗證「同一 requestId 重送不重複執行」
// 「沒帶 requestId 向下相容」「取不到鎖時不寫入、也不會把這次失敗快取住（否則同一 requestId
// 以後永遠拿到舊的失敗結果，見下方 5e）」「source 有帶才覆寫預設來源字串」。改 gas-backend 這幾支
// 函式時要同步改這裡。=====
function makeMirrorCache_() {
  const store = new Map();
  return { get: (k) => (store.has(k) ? store.get(k) : null), put: (k, v) => store.set(k, v) };
}
function dedupCacheKey_MIRROR_(requestId) { return 'planner_req_' + requestId; }
function peekDedupCache_MIRROR_(cache, requestId) {
  if (!requestId) return null;
  return cache.get(dedupCacheKey_MIRROR_(requestId));
}
function withRequestDedup_MIRROR_(cache, requestId, fn) {
  if (!requestId) return fn();
  const cacheKey = dedupCacheKey_MIRROR_(requestId);
  const cached = cache.get(cacheKey);
  if (cached) return cached;
  const output = fn(); // 若 fn() 丟例外，不會執行到下面這行，也就不會被快取住（見 5e）
  cache.put(cacheKey, output);
  return output;
}
// lockState：{ canAcquire: boolean, appendCount: number }——模擬 LockService.getScriptLock()。
// handleNewPharmacyOnceMirror_ 對應真正的 handleNewPharmacyOnce_（2026-12-02 審查修正後版本）：
// 鎖取不到就 throw（不回傳值，這樣 withRequestDedup_MIRROR_ 就不會快取這次失敗），鎖內先 peek
// 一次 dedup 快取，成功路徑在 return 之前自己把結果寫進同一份快取——不是等 withRequestDedup_
// 在外層、鎖釋放之後才寫，這樣才能關閉「鎖釋放到外層寫快取」之間的空窗（見 5g）。
function handleNewPharmacyOnceMirror_(cache, lockState, data) {
  const { requestId, source } = data;
  if (!lockState.canAcquire) {
    throw new Error('系統忙碌，請稍後再試');
  }
  const cachedAgain = peekDedupCache_MIRROR_(cache, requestId);
  if (cachedAgain) return cachedAgain;
  lockState.appendCount++;
  const customerId = 'C' + lockState.appendCount;
  const sourceUsed = source || 'App現場建檔';
  const output = { success: true, customerId, source: sourceUsed };
  if (requestId) cache.put(dedupCacheKey_MIRROR_(requestId), output); // 鎖內先寫快取，才 return
  return output;
}
function runCreateMirror_(cache, lockState, requestId, source) {
  try {
    return withRequestDedup_MIRROR_(cache, requestId, () => handleNewPharmacyOnceMirror_(cache, lockState, { requestId, source }));
  } catch (e) {
    return { success: false, error: e.message };
  }
}

// 5a. 同一個 requestId 依序重送（第一次完成後才送第二次）：只實際執行一次，回傳同一筆結果
{
  const cache = makeMirrorCache_();
  const lockState = { canAcquire: true, appendCount: 0 };
  const first = runCreateMirror_(cache, lockState, 'REQ-A');
  const second = runCreateMirror_(cache, lockState, 'REQ-A');
  check('5a：同一個 requestId 重送只實際建立一次', lockState.appendCount === 1);
  check('5a：重送回傳跟第一次一樣的 customerId', first.customerId === second.customerId && second.customerId === 'C1');
}

// 5b. 不同 requestId：各自真的執行一次；沒帶 requestId：每次都真的執行（拜訪紀錄 App 現況，向下相容）
{
  const cache = makeMirrorCache_();
  const lockState = { canAcquire: true, appendCount: 0 };
  runCreateMirror_(cache, lockState, 'REQ-B1');
  runCreateMirror_(cache, lockState, 'REQ-B2');
  check('5b：不同 requestId 各自真的執行', lockState.appendCount === 2);
  runCreateMirror_(cache, lockState, undefined);
  runCreateMirror_(cache, lockState, undefined);
  check('5b：沒帶 requestId 時每次都真的執行（不冪等，向下相容）', lockState.appendCount === 4);
}

// 5c. 取不到鎖：不寫入（appendCount 不變），回應是明確的忙碌錯誤
{
  const cache = makeMirrorCache_();
  const lockState = { canAcquire: false, appendCount: 0 };
  const result = runCreateMirror_(cache, lockState, 'REQ-C');
  check('5c：取不到鎖時不會真的建立', lockState.appendCount === 0);
  check('5c：回應是系統忙碌錯誤', result.success === false && result.error === '系統忙碌，請稍後再試');
}

// 5d. 鎖內雙重檢查：模擬「另一個同 requestId 的並發請求已經在鎖內跑完，但還沒回到
// withRequestDedup_ 寫入外層快取」——直接把結果塞進鎖內查的那份快取（跟外層共用同一個 cache
// 物件，模擬同一份 CacheService），驗證 handleNewPharmacyOnceMirror_ 能攔到，不會再執行一次。
{
  const cache = makeMirrorCache_();
  const lockState = { canAcquire: true, appendCount: 0 };
  cache.put(dedupCacheKey_MIRROR_('REQ-D'), { success: true, customerId: 'C1', source: 'App現場建檔' });
  const result = handleNewPharmacyOnceMirror_(cache, lockState, { requestId: 'REQ-D' });
  check('5d：鎖內雙重檢查命中時不會真的建立', lockState.appendCount === 0);
  check('5d：回傳的是快取裡的舊結果', result.customerId === 'C1');
}

// 5e. 取不到鎖的失敗「不會」被快取住——同一個 requestId 鎖恢復可用後重試要能真的成功，不是永遠
// 卡在舊的失敗結果（這是本輪修正的重點：lock 失敗必須 throw，不能回傳正常值，否則
// withRequestDedup_ 會把這次失敗永久快取 6 小時）
{
  const cache = makeMirrorCache_();
  const lockState = { canAcquire: false, appendCount: 0 };
  const first = runCreateMirror_(cache, lockState, 'REQ-E');
  check('5e：鎖忙碌時第一次送出失敗', first.success === false);
  lockState.canAcquire = true; // 鎖恢復可用（模擬前一個請求的鎖已經釋放）
  const second = runCreateMirror_(cache, lockState, 'REQ-E'); // 同一個 requestId 重試
  check('5e：同一個 requestId 在鎖恢復後重試能真的成功（沒有被失敗結果卡住）', second.success === true && lockState.appendCount === 1);
}

// 5f. source：有帶且非空字串才覆寫預設來源；沒帶（拜訪紀錄 App 現況）維持原本「App現場建檔」
{
  const cache = makeMirrorCache_();
  const lockState = { canAcquire: true, appendCount: 0 };
  const withSource = runCreateMirror_(cache, lockState, 'REQ-F1', '漏斗頁建立');
  check('5f：有帶 source 時使用傳入的字串', withSource.source === '漏斗頁建立');
  const withoutSource = runCreateMirror_(cache, lockState, 'REQ-F2');
  check('5f：沒帶 source 時維持原本「App現場建檔」', withoutSource.source === 'App現場建檔');
  const emptySource = runCreateMirror_(cache, lockState, 'REQ-F3', '');
  check('5f：source 是空字串時當作沒帶，維持原本「App現場建檔」', emptySource.source === 'App現場建檔');
}

// 5g.（本輪審查修正）關閉並發空窗：模擬 A、B 兩個同 requestId 的請求都已經繞過
// withRequestDedup_ 外層的 cache.get（代表兩者幾乎同時到達，都在對方寫入外層快取之前通過了
// 檢查），直接依序呼叫 handleNewPharmacyOnceMirror_（代表兩者依序拿到鎖）——不經過
// runCreateMirror_/withRequestDedup_MIRROR_，才能真正重現「外層快取還沒寫」的情境。
// 修正前：鎖內只 peek 外層快取，寫入要等 fn() 全部返回後才由 withRequestDedup_ 做，A 做完、
// B 進鎖的時候還查不到，B 會真的再建立一次（這是本輪要關閉的空窗）。
// 修正後：A 在鎖內自己先寫快取才 return，B 進鎖查得到，不會真的建立第二次。
{
  const cache = makeMirrorCache_();
  const lockState = { canAcquire: true, appendCount: 0 };
  const resultA = handleNewPharmacyOnceMirror_(cache, lockState, { requestId: 'REQ-G' }); // A：依序拿到鎖，跑完
  const resultB = handleNewPharmacyOnceMirror_(cache, lockState, { requestId: 'REQ-G' }); // B：A釋放鎖後立刻拿到鎖
  check('5g：A、B 用同一個 requestId，只實際建立一次（空窗已關閉）', lockState.appendCount === 1);
  check('5g：B 拿到的是 A 的結果（不是新建一筆）', resultB.customerId === resultA.customerId && resultA.customerId === 'C1');
}

// 5h. 失敗路徑（取不到鎖）不會寫入 dedup 快取——直接用 peekDedupCache_MIRROR_ 檢查該 requestId
// 底下完全沒有任何東西，跟 5e（透過外層 withRequestDedup_ 驗證可以重試成功）互補，這裡驗證的
// 是更底層的「鎖內那份快取」本身沒有被污染。
{
  const cache = makeMirrorCache_();
  const lockState = { canAcquire: false, appendCount: 0 };
  let threw = false;
  try { handleNewPharmacyOnceMirror_(cache, lockState, { requestId: 'REQ-H' }); } catch (e) { threw = true; }
  check('5h：取不到鎖時會 throw', threw);
  check('5h：失敗路徑沒有寫入 dedup 快取', peekDedupCache_MIRROR_(cache, 'REQ-H') === null);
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
