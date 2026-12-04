// 測試：外勤模式「新增正式客戶」（分支 feature/field-create-customer，2026-12-03）。
// runFieldCreateCustomer_ 直接 import 自 field-create-customer-logic.js（不是鏡像）；重用的
// checkCustomerDuplicate_／createCustomerAndVerify_ 核心已經在 test-funnel-create-customer.mjs
// 第4節測過一次（透過 runFunnelCreateCustomer_ 間接測），這裡只補「field 專屬」的部分：篩選
// 分頁導向、owner 驗證、沒有 storeId 這件事本身不影響核心重用。
import {
  FIELD_CREATE_CUSTOMER_VALID_OWNERS_, validateFieldCreateCustomerInput_, runFieldCreateCustomer_,
} from '../field-create-customer-logic.js';
import { CUSTOMER_USABLE_RETRY_COUNT_, CUSTOMER_USABLE_RETRY_DELAY_MS_ } from '../funnel-create-customer-logic.js';

let pass = 0, fail = 0;
function check(label, cond) {
  if (cond) { pass++; } else { fail++; console.log('❌ ' + label); }
}

// ===== 1. 必填驗證／owner 白名單 =====
{
  check('缺 requestId', validateFieldCreateCustomerInput_({ name: 'a', addr: 'b' }).error === '缺少 requestId');
  check('缺 name', validateFieldCreateCustomerInput_({ requestId: 'r', addr: 'b' }).error === '缺少 name（店名）');
  check('缺 addr', validateFieldCreateCustomerInput_({ requestId: 'r', name: 'a' }).error === '缺少 addr（地址）');
  check('全部都有，沒有 owner：通過（後面會補預設我）', validateFieldCreateCustomerInput_({ requestId: 'r', name: 'a', addr: 'b' }).ok === true);
  check('owner=我：通過', validateFieldCreateCustomerInput_({ requestId: 'r', name: 'a', addr: 'b', owner: '我' }).ok === true);
  check('owner=老爸：通過', validateFieldCreateCustomerInput_({ requestId: 'r', name: 'a', addr: 'b', owner: '老爸' }).ok === true);
  check('owner=其他值：拒絕', validateFieldCreateCustomerInput_({ requestId: 'r', name: 'a', addr: 'b', owner: '弟弟' }).error === 'owner 只能是「我」或「老爸」');
  check('有效 owner 清單剛好是我／老爸兩個', FIELD_CREATE_CUSTOMER_VALID_OWNERS_.length === 2 &&
    FIELD_CREATE_CUSTOMER_VALID_OWNERS_.indexOf('我') >= 0 && FIELD_CREATE_CUSTOMER_VALID_OWNERS_.indexOf('老爸') >= 0);
}

// ===== 2. runFieldCreateCustomer_ 主流程：mock 依賴 =====
function makeMockDeps_(overrides = {}) {
  const calls = [];
  const defaults = {
    pharmacies: [],
    screeningRows: [],
    createResult: { success: true, customerId: 'C199' },
    usableResult: { ok: true },
    usableResults: null,
  };
  const cfg = { ...defaults, ...overrides };
  let usableCallIndex = 0;
  const deps = {
    fetchFreshPharmacies: async () => { calls.push(['fetchFreshPharmacies']); return cfg.pharmacies; },
    fetchScreeningRows: async () => { calls.push(['fetchScreeningRows']); return cfg.screeningRows; },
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
    sleep: async (ms) => { calls.push(['sleep', ms]); },
  };
  return { deps, calls };
}
const BASE_ARGS = { requestId: 'R001', name: '測試新店', addr: '台北市測試路1號', tel: '', keyManTitle: '', keyManName: '', owner: '老爸', lat: 25.1, lng: 121.5 };

// 2a. 成功路徑：沒有客戶表重複、沒有篩選分頁命中
{
  const { deps, calls } = makeMockDeps_();
  const result = await runFieldCreateCustomer_({ ...BASE_ARGS, ...deps });
  check('2a：成功，回應 200', result.status === 200 && result.body.success === true);
  check('2a：回應帶 customerId/created（沒有 stage——field 路由不轉階段）', result.body.customerId === 'C199' && result.body.created === true && result.body.stage === undefined);
  check('2a：有查客戶表重複（fetchFreshPharmacies）', calls.some(c => c[0] === 'fetchFreshPharmacies'));
  check('2a：有查篩選分頁（fetchScreeningRows）', calls.some(c => c[0] === 'fetchScreeningRows'));
  check('2a：callCreateCustomer 帶 owner=老爸', calls.find(c => c[0] === 'callCreateCustomer')[1].owner === '老爸');
}

// 2b. owner 空值時，callCreateCustomer 收到預設'我'
{
  const { deps, calls } = makeMockDeps_();
  const result = await runFieldCreateCustomer_({ ...BASE_ARGS, owner: undefined, ...deps });
  check('2b：成功', result.status === 200);
  check('2b：owner 空值→callCreateCustomer 收到預設我', calls.find(c => c[0] === 'callCreateCustomer')[1].owner === '我');
}

// 2c. 必填驗證失敗：不應該呼叫任何依賴（沒有 side effect）
{
  const { deps, calls } = makeMockDeps_();
  const result = await runFieldCreateCustomer_({ ...BASE_ARGS, name: '', ...deps });
  check('2c：缺 name 回 400', result.status === 400 && result.body.error === '缺少 name（店名）');
  check('2c：驗證失敗不呼叫任何依賴', calls.length === 0);
}

// 2d. owner 驗證失敗：同樣不應該呼叫任何依賴
{
  const { deps, calls } = makeMockDeps_();
  const result = await runFieldCreateCustomer_({ ...BASE_ARGS, owner: '弟弟', ...deps });
  check('2d：owner 不合法回 400', result.status === 400 && result.body.error === 'owner 只能是「我」或「老爸」');
  check('2d：owner 驗證失敗不呼叫任何依賴', calls.length === 0);
}

// 2e. 客戶表重複：409＋候選（白名單只含 id/name/address，跟漏斗頁一樣）
{
  const pharmacies = [{ id: 'C050', name: '測試新店藥局', address: '台北市測試路1號', phone: '0288888888', owner: '我' }];
  const { deps } = makeMockDeps_({ pharmacies });
  const result = await runFieldCreateCustomer_({ ...BASE_ARGS, ...deps });
  check('2e：重複→409', result.status === 409 && !result.body.inScreening);
  check('2e：候選只有 id/name/address（沒有 phone/owner）', JSON.stringify(Object.keys(result.body.candidates[0]).sort()) === JSON.stringify(['address', 'id', 'name']));
}

// 2f. overrideDuplicate：繞過客戶表重複比對（不呼叫 fetchFreshPharmacies），但仍要查篩選分頁
{
  const pharmacies = [{ id: 'C050', name: '測試新店藥局', address: '台北市測試路1號' }];
  const { deps, calls } = makeMockDeps_({ pharmacies });
  const result = await runFieldCreateCustomer_({ ...BASE_ARGS, overrideDuplicate: true, ...deps });
  check('2f：overrideDuplicate 繞過客戶表重複，成功', result.status === 200);
  check('2f：不呼叫 fetchFreshPharmacies', !calls.some(c => c[0] === 'fetchFreshPharmacies'));
  check('2f：仍然呼叫 fetchScreeningRows（overrideDuplicate 不繞過篩選分頁導向）', calls.some(c => c[0] === 'fetchScreeningRows'));
}

// 2g. 篩選分頁已有這家店（同址）：409＋inScreening:true＋storeId，不呼叫 callCreateCustomer
{
  const screeningRows = [{ id: 'S088', name: '測試新店', address: '台北市測試路1號' }];
  const { deps, calls } = makeMockDeps_({ screeningRows });
  const result = await runFieldCreateCustomer_({ ...BASE_ARGS, ...deps });
  check('2g：篩選分頁命中→409', result.status === 409);
  check('2g：inScreening:true＋帶 storeId', result.body.inScreening === true && result.body.storeId === 'S088');
  check('2g：不會呼叫 callCreateCustomer（沒有真的建檔）', !calls.some(c => c[0] === 'callCreateCustomer'));
}

// 2h. ignoreScreeningMatch：繞過篩選分頁導向（目前 worker.js 不會從 body 讀這個旗標餵進來，
// 這裡只測邏輯層本身支援，不代表外勤頁前端能用）
{
  const screeningRows = [{ id: 'S088', name: '測試新店', address: '台北市測試路1號' }];
  const { deps, calls } = makeMockDeps_({ screeningRows });
  const result = await runFieldCreateCustomer_({ ...BASE_ARGS, ignoreScreeningMatch: true, ...deps });
  check('2h：ignoreScreeningMatch 繞過篩選分頁導向，成功', result.status === 200);
  check('2h：不呼叫 fetchScreeningRows', !calls.some(c => c[0] === 'fetchScreeningRows'));
}

// 2i. 客戶表重複跟篩選分頁都沒命中，但 callCreateCustomer 本身失敗
{
  const { deps } = makeMockDeps_({ createResult: { success: false, error: 'GAS 逾時' } });
  const result = await runFieldCreateCustomer_({ ...BASE_ARGS, ...deps });
  check('2i：建立失敗→502', result.status === 502 && result.body.error.includes('GAS 逾時'));
  check('2i：建立失敗不帶 customerId/created', result.body.customerId === undefined && result.body.created === undefined);
}

// 2j. 建立成功但代號暫時查不到（gviz 延遲）：重試後成功
{
  const { deps, calls } = makeMockDeps_({ usableResults: [{ ok: false, error: '找不到', retryable: true }, { ok: true }] });
  const result = await runFieldCreateCustomer_({ ...BASE_ARGS, ...deps });
  check('2j：重試一次後成功，回應 200', result.status === 200 && result.body.customerId === 'C199');
  check('2j：checkCustomerIdUsable 呼叫 2 次', calls.filter(c => c[0] === 'checkCustomerIdUsable').length === 2);
  check('2j：sleep 呼叫 1 次，間隔跟漏斗頁共用同一個常數', calls.filter(c => c[0] === 'sleep').length === 1 && calls.find(c => c[0] === 'sleep')[1] === CUSTOMER_USABLE_RETRY_DELAY_MS_);
}

// 2k. 建立成功但重試全部失敗：帶 customerId/created:true，提示改走確認已建檔（這裡沒有「確認
// 已建檔」這個概念，field 路由的提示文字維持跟核心一致——由 createCustomerAndVerify_ 決定）
{
  const { deps, calls } = makeMockDeps_({ usableResult: { ok: false, error: '找不到', retryable: true } });
  const result = await runFieldCreateCustomer_({ ...BASE_ARGS, ...deps });
  check(`2k：重試 ${CUSTOMER_USABLE_RETRY_COUNT_} 次都失敗→502，仍帶 customerId/created`, result.status === 502 && result.body.customerId === 'C199' && result.body.created === true);
  check(`2k：checkCustomerIdUsable 總共呼叫 ${CUSTOMER_USABLE_RETRY_COUNT_ + 1} 次`, calls.filter(c => c[0] === 'checkCustomerIdUsable').length === CUSTOMER_USABLE_RETRY_COUNT_ + 1);
}

// 2l. 冪等重送：同一個 requestId 第二次呼叫（模擬前端重試），callCreateCustomer 的呼叫端
// （worker.js 的 GAS 呼叫）本身冪等由 GAS 端 withRequestDedup_ 保護，這裡只驗證邏輯層正確地
// 把同一個 requestId 原封不動傳給 callCreateCustomer，不會自己生新的。
{
  const { deps, calls } = makeMockDeps_();
  await runFieldCreateCustomer_({ ...BASE_ARGS, requestId: 'FIXED-R', ...deps });
  check('2l：requestId 原封不動傳給 callCreateCustomer', calls.find(c => c[0] === 'callCreateCustomer')[1].requestId === 'FIXED-R');
}

// ===== 3. field-v2.html 外勤「新增正式客戶」前端狀態機鏡像（2026-12-04 審查修正）=====
// field-v2.html 只是內嵌<script>的靜態頁面，fv2SubmitCreateCustomer_／fv2RefetchPharmacies_／
// fv2ResetCreateCustomerFields_ 沒有對外匯出，這裡原封不動複製貼上它們的控制流程（module-level
// 變數改用state物件、DOM讀取/fetch改用注入參數），跟test-today-skip-stop.mjs同一個慣例。改動
// field-v2.html這幾支函式的控制流程時，這份鏡像要同步更新。只測控制流程（requestId何時清空/
// 保留、refetch失敗訊息怎麼合併），不測DOM本身，也不送出任何真實請求。
function makeFv2State_() {
  return { requestId: null, lat: null, lng: null, submitting: false, pharmacies: [], toasts: [], screen: null, currentStoreId: null };
}
function mockGenRequestId_(seq) { return 'mock-req-' + seq; }

// 鏡像 fv2RefetchPharmacies_(silent)
async function mirrorRefetchPharmacies_(state, fetchFreshPharmacies, silent) {
  try {
    state.pharmacies = await fetchFreshPharmacies();
    return { ok: true };
  } catch (e) {
    if (!silent) state.toasts.push({ msg: '重新整理清單失敗：' + e.message, isError: true });
    return { ok: false, error: e.message };
  }
}
// 鏡像 fv2ResetCreateCustomerFields_（只取狀態變數，DOM欄位清空不用鏡像）
function mirrorResetCreateCustomerFields_(state) {
  state.requestId = null;
  state.lat = null;
  state.lng = null;
}
// 鏡像 fv2SubmitCreateCustomer_ 的控制流程（省略window.confirm跟DOM讀取，用參數帶入；
// callCreateApi 回傳 {status,body} 模擬 fetch+.json() 之後的結果）
async function mirrorSubmitCreateCustomer_(state, { name, addr, owner, overrideDuplicate }, { callCreateApi, fetchFreshPharmacies }, requestIdSeq) {
  if (state.submitting) return;
  if (!state.requestId) state.requestId = mockGenRequestId_(requestIdSeq());
  const payload = { requestId: state.requestId, name, addr, owner };
  if (overrideDuplicate) payload.overrideDuplicate = true;

  state.submitting = true;
  try {
    const { status, body } = await callCreateApi(payload);
    if (status === 409) {
      state.toasts.push({ msg: body.error, isDuplicate: true, body });
      return;
    }
    if (status < 200 || status >= 300 || !body.success) throw new Error(body.error || '未知錯誤');

    const refetchResult = await mirrorRefetchPharmacies_(state, fetchFreshPharmacies, true);
    let toastMsg = `已建立新客戶（代號 ${body.customerId}）`;
    if (!refetchResult.ok) {
      toastMsg += '，但客戶清單更新失敗，請稍後下拉重新整理';
      state.pharmacies.push({ id: body.customerId, name, address: addr, owner });
    }
    state.toasts.push({ msg: toastMsg, isError: !refetchResult.ok });
    mirrorResetCreateCustomerFields_(state);
    state.currentStoreId = body.customerId;
    state.screen = '3-record-customer';
  } catch (e) {
    state.toasts.push({ msg: '建立失敗：' + e.message, isError: true });
  } finally {
    state.submitting = false;
  }
}

// 3a. 連續建立兩家店：requestId 不同
{
  const state = makeFv2State_();
  let seq = 0;
  const requestIdSeq = () => ++seq;
  const createCalls = [];
  const callCreateApi = async (payload) => { createCalls.push(payload); return { status: 200, body: { success: true, customerId: 'C' + createCalls.length } }; };
  const fetchFreshPharmacies = async () => [];
  await mirrorSubmitCreateCustomer_(state, { name: '店A', addr: '地址A', owner: '我' }, { callCreateApi, fetchFreshPharmacies }, requestIdSeq);
  const firstReqId = createCalls[0].requestId;
  check('3a：第一家建立成功，進記錄畫面', state.screen === '3-record-customer' && state.currentStoreId === 'C1');
  check('3a：第一家成功後 requestId 被清空', state.requestId === null);
  await mirrorSubmitCreateCustomer_(state, { name: '店B', addr: '地址B', owner: '老爸' }, { callCreateApi, fetchFreshPharmacies }, requestIdSeq);
  check('3a：第二家也建立成功', state.currentStoreId === 'C2');
  check('3a：第二家用的 requestId 跟第一家不同', createCalls[1].requestId !== firstReqId);
}

// 3b. 失敗重試：requestId 保持相同
{
  const state = makeFv2State_();
  let seq = 0;
  const requestIdSeq = () => ++seq;
  const createCalls = [];
  let failFirst = true;
  const callCreateApi = async (payload) => {
    createCalls.push(payload);
    if (failFirst) { failFirst = false; return { status: 502, body: { error: 'GAS 逾時' } }; }
    return { status: 200, body: { success: true, customerId: 'C9' } };
  };
  const fetchFreshPharmacies = async () => [];
  await mirrorSubmitCreateCustomer_(state, { name: '店C', addr: '地址C', owner: '我' }, { callCreateApi, fetchFreshPharmacies }, requestIdSeq);
  check('3b：第一次送出失敗，toast有「建立失敗」字樣', state.toasts.some(t => t.msg.includes('建立失敗')));
  check('3b：失敗後 requestId 沒被清空', state.requestId !== null);
  const reqIdAfterFail = state.requestId;
  await mirrorSubmitCreateCustomer_(state, { name: '店C', addr: '地址C', owner: '我' }, { callCreateApi, fetchFreshPharmacies }, requestIdSeq);
  check('3b：重試送出用的 requestId 跟第一次相同', createCalls[1].requestId === reqIdAfterFail);
  check('3b：重試成功後 requestId 才被清空', state.requestId === null);
}

// 3c. 409重複後「不是，仍然新建」重試：requestId 保持相同
{
  const state = makeFv2State_();
  let seq = 0;
  const requestIdSeq = () => ++seq;
  const createCalls = [];
  let first = true;
  const callCreateApi = async (payload) => {
    createCalls.push(payload);
    if (first) { first = false; return { status: 409, body: { error: '找到可能相似的既有客戶', candidates: [{ id: 'C5', name: '舊店', address: '舊地址' }] } }; }
    return { status: 200, body: { success: true, customerId: 'C6' } };
  };
  const fetchFreshPharmacies = async () => [];
  await mirrorSubmitCreateCustomer_(state, { name: '店D', addr: '地址D', owner: '我' }, { callCreateApi, fetchFreshPharmacies }, requestIdSeq);
  check('3c：409後 requestId 沒被清空', state.requestId !== null);
  const reqIdAfter409 = state.requestId;
  await mirrorSubmitCreateCustomer_(state, { name: '店D', addr: '地址D', owner: '我', overrideDuplicate: true }, { callCreateApi, fetchFreshPharmacies }, requestIdSeq);
  check('3c：「不是，仍然新建」送出用的 requestId 跟 409 那次相同', createCalls[1].requestId === reqIdAfter409);
  check('3c：成功後 requestId 被清空', state.requestId === null);
}

// 3d. 成功後清空 lat/lng 暫存
{
  const state = makeFv2State_();
  state.lat = 25.1; state.lng = 121.5;
  let seq = 0;
  const requestIdSeq = () => ++seq;
  const callCreateApi = async () => ({ status: 200, body: { success: true, customerId: 'C7' } });
  const fetchFreshPharmacies = async () => [];
  await mirrorSubmitCreateCustomer_(state, { name: '店E', addr: '地址E', owner: '我' }, { callCreateApi, fetchFreshPharmacies }, requestIdSeq);
  check('3d：成功後 lat/lng 被清空', state.lat === null && state.lng === null);
}

// 3e. refetch失敗：合併訊息（不被蓋掉、不誤判成建立失敗），仍然進記錄畫面，塞暫時資料
{
  const state = makeFv2State_();
  let seq = 0;
  const requestIdSeq = () => ++seq;
  const callCreateApi = async () => ({ status: 200, body: { success: true, customerId: 'C8' } });
  const fetchFreshPharmacies = async () => { throw new Error('網路錯誤'); };
  await mirrorSubmitCreateCustomer_(state, { name: '店F', addr: '地址F', owner: '老爸' }, { callCreateApi, fetchFreshPharmacies }, requestIdSeq);
  check('3e：refetch失敗仍然進記錄畫面', state.screen === '3-record-customer' && state.currentStoreId === 'C8');
  check('3e：只有一個toast（沒有被蓋掉、沒有多跳一個）', state.toasts.length === 1);
  check('3e：合併訊息同時包含「已建立新客戶」跟「客戶清單更新失敗」', state.toasts[0].msg.includes('已建立新客戶') && state.toasts[0].msg.includes('客戶清單更新失敗'));
  check('3e：不會誤判成「建立失敗：」', !state.toasts[0].msg.includes('建立失敗：'));
  check('3e：成功後 requestId 仍然被清空（refetch失敗不影響這件事）', state.requestId === null);
  check('3e：塞了一筆暫時資料到pharmacies，用的是剛送出的店名/地址', state.pharmacies.some(p => p.id === 'C8' && p.name === '店F' && p.address === '地址F'));
}

console.log(`共 ${pass + fail} 項斷言，通過 ${pass} 項`);
if (fail > 0) { console.log(`失敗 ${fail} 項`); process.exit(1); }
console.log('全部通過');
