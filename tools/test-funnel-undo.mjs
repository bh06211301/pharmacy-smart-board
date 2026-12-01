// 漏斗頁「撤銷上一筆記結果」單元測試＋mock測試（分支 feature/funnel-undo，2026-12-01）。
// 直接 import 真實的 funnel-undo-logic.js；worker.js 的 handleFunnelUndo() 只是把這裡的
// runFunnelUndo_() 包上真正的 KV/fetch，本檔用 mock 函式餵給 runFunnelUndo_() 測整個流程
// （兩步寫入順序、冪等、重試、快取失效），不用連真的 Worker/KV/GAS。
// 執行：node tools/test-funnel-undo.mjs

import {
  FUNNEL_UNDO_ALLOWED_FROM_STAGES_,
  findLatestStageHistoryEventForStore_,
  findPreviousStageHistoryEvent_,
  validateUndoFromStage_,
  isHistoryAlreadyDeletedError_,
  isScreeningStaleConflictError_,
  parseStageConflictCurrentStage_,
  buildUndoneSummary_,
  buildUndoKvKey_,
  decideUndoResumePoint_,
  runFunnelUndo_,
} from '../funnel-undo-logic.js';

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
  else console.error(`✗ ${name}`);
}

// ============================================================
// 1. 最新事件選擇（含同日多筆）
// ============================================================
{
  const rows = [
    { eventId: 'H1', storeId: 'S1', fromStage: '發現', toStage: '初訪後', date: '2026-11-01', customerId: '' },
    { eventId: 'H2', storeId: 'S2', fromStage: '發現', toStage: '初訪後', date: '2026-11-02', customerId: '' },
    { eventId: 'H3', storeId: 'S1', fromStage: '初訪後', toStage: '二訪後', date: '2026-11-10', customerId: '' },
    // 同一天（2026-11-10）S1 又記了一次結果，日期欄跟 H3 完全一樣，只能靠陣列順序（append順序）分先後
    { eventId: 'H4', storeId: 'S1', fromStage: '二訪後', toStage: '轉正式', date: '2026-11-10', customerId: 'C999' },
  ];
  assertEqual('單一店：取最新一筆（陣列中最後一筆屬於這家店的）', findLatestStageHistoryEventForStore_(rows, 'S1').eventId, 'H4');
  assertEqual('不同店互不干擾', findLatestStageHistoryEventForStore_(rows, 'S2').eventId, 'H2');
  assertEqual('找不到這家店回null', findLatestStageHistoryEventForStore_(rows, 'S999'), null);
  assertEqual('空陣列回null', findLatestStageHistoryEventForStore_([], 'S1'), null);

  // 上一筆事件（撤銷後「進入階段日期」要回填用）
  assertEqual('找上一筆：H4的上一筆是H3', findPreviousStageHistoryEvent_(rows, 'S1', 'H4').eventId, 'H3');
  assertEqual('找上一筆：最早一筆(H1)沒有上一筆，回null', findPreviousStageHistoryEvent_(rows, 'S1', 'H1'), null);
  assertEqual('找上一筆：不存在的eventId回null', findPreviousStageHistoryEvent_(rows, 'S1', 'H999'), null);
}

// ============================================================
// 2. 從階段不合法拒絕
// ============================================================
assertEqual('允許清單固定是發現/初訪後/二訪後', FUNNEL_UNDO_ALLOWED_FROM_STAGES_, ['發現', '初訪後', '二訪後']);
assertTrue('從階段=發現：允許', validateUndoFromStage_('發現').ok);
assertTrue('從階段=初訪後：允許', validateUndoFromStage_('初訪後').ok);
assertTrue('從階段=二訪後：允許', validateUndoFromStage_('二訪後').ok);
assertTrue('從階段=轉正式：拒絕（理論上不該出現，防呆）', !validateUndoFromStage_('轉正式').ok);
assertTrue('從階段=放棄：拒絕', !validateUndoFromStage_('放棄').ok);
assertTrue('從階段=空字串：拒絕', !validateUndoFromStage_('').ok);
assertTrue('拒絕時有錯誤訊息', !!validateUndoFromStage_('轉正式').error);

// ============================================================
// 3. 字串比對：expectedStage 不符／歷程已刪除 的判斷
// ============================================================
assertTrue('isScreeningStaleConflictError_: 符合GAS端錯誤格式', isScreeningStaleConflictError_('目前階段（轉正式）跟預期（初訪後）不符，可能已被其他操作改動，拒絕覆蓋'));
assertTrue('isScreeningStaleConflictError_: 其他錯誤不算', !isScreeningStaleConflictError_('缺少 SCREENING_API_TOKEN'));
assertTrue('isScreeningStaleConflictError_: undefined不算', !isScreeningStaleConflictError_(undefined));
assertTrue('isHistoryAlreadyDeletedError_: 符合GAS端錯誤格式', isHistoryAlreadyDeletedError_('Error: 找不到階段歷程事件：H1234abcd'));
assertTrue('isHistoryAlreadyDeletedError_: 其他錯誤不算', !isHistoryAlreadyDeletedError_('缺少事件ID'));

// parseStageConflictCurrentStage_（修正輪 Fix 1：從GAS錯誤訊息解析「目前階段」的值，用於半途
// 失敗自癒判斷）
assertEqual('parseStageConflictCurrentStage_: 正常解析出目前階段',
  parseStageConflictCurrentStage_('目前階段（二訪後）跟預期（轉正式）不符，可能已被其他操作改動，拒絕覆蓋'), '二訪後');
assertEqual('parseStageConflictCurrentStage_: 格式不符回null', parseStageConflictCurrentStage_('缺少 SCREENING_API_TOKEN'), null);
assertEqual('parseStageConflictCurrentStage_: undefined回null', parseStageConflictCurrentStage_(undefined), null);
assertEqual('parseStageConflictCurrentStage_: 空字串回null', parseStageConflictCurrentStage_(''), null);

// ============================================================
// 4. buildUndoneSummary_ / buildUndoKvKey_ / decideUndoResumePoint_
// ============================================================
assertEqual('buildUndoneSummary_: customerId有值', buildUndoneSummary_({ eventId: 'H1', fromStage: '二訪後', toStage: '轉正式', customerId: 'C148' }),
  { eventId: 'H1', fromStage: '二訪後', toStage: '轉正式', customerId: 'C148' });
assertEqual('buildUndoneSummary_: customerId空字串正規化成null', buildUndoneSummary_({ eventId: 'H1', fromStage: '初訪後', toStage: '放棄', customerId: '' }).customerId, null);

assertEqual('buildUndoKvKey_: 有requestId', buildUndoKvKey_('req-123'), 'funnel_undo:req-123');
assertEqual('buildUndoKvKey_: 沒有requestId回null', buildUndoKvKey_(''), null);
assertEqual('buildUndoKvKey_: undefined回null', buildUndoKvKey_(undefined), null);

assertEqual('decideUndoResumePoint_: 沒有記錄→fresh', decideUndoResumePoint_(null), 'fresh');
assertEqual('decideUndoResumePoint_: screeningDone=true,historyDone=false→retry-delete', decideUndoResumePoint_({ screeningDone: true, historyDone: false }), 'retry-delete');
assertEqual('decideUndoResumePoint_: historyDone=true→already-done（優先判斷，即使screeningDone也是true）', decideUndoResumePoint_({ screeningDone: true, historyDone: true }), 'already-done');
assertEqual('decideUndoResumePoint_: 都是false→fresh', decideUndoResumePoint_({ screeningDone: false, historyDone: false }), 'fresh');

// ============================================================
// 5. runFunnelUndo_ 完整流程（mock測試）：兩步寫入順序、expectedStage不符(409)、
//    刪除失敗補救與重試、冪等、快取失效
// ============================================================

// 建立一組可控的 mock deps，呼叫順序/參數都記錄下來方便斷言
function makeMockDeps_(overrides) {
  const calls = [];
  const kvStore = new Map();
  const deps = {
    kvGetState: async (key) => { calls.push(['kvGetState', key]); return kvStore.has(key) ? kvStore.get(key) : null; },
    kvPutState: async (key, state) => { calls.push(['kvPutState', key, state]); kvStore.set(key, state); },
    fetchHistoryRows: async () => { calls.push(['fetchHistoryRows']); return [
      { eventId: 'H1', storeId: 'S1', fromStage: '二訪後', toStage: '轉正式', date: '2026-11-15', customerId: 'C148' },
    ]; },
    callScreeningRevert: async (storeId, targetStage, expectedStage, stageDate) => {
      calls.push(['callScreeningRevert', storeId, targetStage, expectedStage, stageDate]);
      return { ok: true, stage: targetStage };
    },
    callDeleteHistory: async (eventId) => { calls.push(['callDeleteHistory', eventId]); return { success: true }; },
    invalidateCaches: async () => { calls.push(['invalidateCaches']); },
    ...overrides,
  };
  return { deps, calls, kvStore };
}

// 5a. 全新流程：成功時兩步順序正確（先 callScreeningRevert 才 callDeleteHistory），快取只在最後清一次
{
  const { deps, calls } = makeMockDeps_({});
  const result = await runFunnelUndo_({ storeId: 'S1', requestId: 'req-A', ...deps });
  assertEqual('5a. 成功：status=200', result.status, 200);
  assertEqual('5a. 成功：undone內容正確', result.body.undone, { eventId: 'H1', fromStage: '二訪後', toStage: '轉正式', customerId: 'C148' });
  assertEqual('5a. 成功：stage回傳fromStage（改回去的階段）', result.body.stage, '二訪後');
  const order = calls.map(c => c[0]);
  const idxRevert = order.indexOf('callScreeningRevert');
  const idxDelete = order.indexOf('callDeleteHistory');
  const idxInvalidate = order.indexOf('invalidateCaches');
  assertTrue('5a. 兩步寫入順序：callScreeningRevert 在 callDeleteHistory 之前', idxRevert >= 0 && idxDelete >= 0 && idxRevert < idxDelete);
  assertTrue('5a. 快取失效：invalidateCaches 在 callDeleteHistory 之後（確定刪除成功才清）', idxInvalidate > idxDelete);
  assertEqual('5a. 快取失效：整個流程只呼叫一次 invalidateCaches', order.filter(o => o === 'invalidateCaches').length, 1);
  assertEqual('5a. callScreeningRevert 參數：targetStage=fromStage、expectedStage=toStage', calls.find(c => c[0] === 'callScreeningRevert').slice(1), ['S1', '二訪後', '轉正式', null]);
  assertEqual('5a. callScreeningRevert 的stageDate：沒有上一筆事件時是null（只有一筆歷程）', calls.find(c => c[0] === 'callScreeningRevert')[4], null);
}

// 5b. stageDate：有「上一筆」事件時，要把它的日期傳給 callScreeningRevert
{
  const { deps, calls } = makeMockDeps_({
    fetchHistoryRows: async () => [
      { eventId: 'H0', storeId: 'S1', fromStage: '發現', toStage: '二訪後', date: '2026-10-01', customerId: '' },
      { eventId: 'H1', storeId: 'S1', fromStage: '二訪後', toStage: '轉正式', date: '2026-11-15', customerId: 'C148' },
    ],
  });
  await runFunnelUndo_({ storeId: 'S1', requestId: 'req-B', ...deps });
  assertEqual('5b. 有上一筆事件：stageDate=上一筆的日期', calls.find(c => c[0] === 'callScreeningRevert')[4], '2026-10-01');
}

// 5c. 找不到事件 → 404
{
  const { deps } = makeMockDeps_({ fetchHistoryRows: async () => [] });
  const result = await runFunnelUndo_({ storeId: 'S1', requestId: 'req-C', ...deps });
  assertEqual('5c. 找不到事件：status=404', result.status, 404);
  assertTrue('5c. 找不到事件：有錯誤訊息', !!result.body.error);
}

// 5d. 從階段不合法 → 400，且不會去呼叫 callScreeningRevert（第一步都不該做）
{
  const { deps, calls } = makeMockDeps_({
    fetchHistoryRows: async () => [{ eventId: 'H1', storeId: 'S1', fromStage: '轉正式', toStage: '放棄', date: '2026-11-15', customerId: '' }],
  });
  const result = await runFunnelUndo_({ storeId: 'S1', requestId: 'req-D', ...deps });
  assertEqual('5d. 從階段不合法：status=400', result.status, 400);
  assertTrue('5d. 從階段不合法：不會呼叫callScreeningRevert', !calls.some(c => c[0] === 'callScreeningRevert'));
}

// 5e. expectedStage 不符（畫面資料過期）→ 409，且不會往下做刪除那一步
{
  const { deps, calls } = makeMockDeps_({
    callScreeningRevert: async () => ({ ok: false, error: '目前階段（轉正式）跟預期（二訪後）不符，可能已被其他操作改動，拒絕覆蓋' }),
  });
  const result = await runFunnelUndo_({ storeId: 'S1', requestId: 'req-E', ...deps });
  assertEqual('5e. expectedStage不符：status=409', result.status, 409);
  assertTrue('5e. 409錯誤訊息含「畫面資料已過時，請重新整理」', result.body.error.includes('畫面資料已過時，請重新整理'));
  assertTrue('5e. 409時不會呼叫callDeleteHistory', !calls.some(c => c[0] === 'callDeleteHistory'));
  assertTrue('5e. 409時不會清快取', !calls.some(c => c[0] === 'invalidateCaches'));
}

// 5e-bis. 修正輪 Fix 1：半途失敗自癒——GAS 衝突錯誤裡的「目前階段」剛好等於這次要撤銷成的
// fromStage，代表篩選分頁其實已經改回去了（上次只差刪事件沒成功），不該回409，要直接往下做
// 刪除，成功後回應帶 note 說明；不會重複呼叫 callScreeningRevert 第二次。
{
  const { deps, calls } = makeMockDeps_({
    callScreeningRevert: async (...args) => { calls.push(['callScreeningRevert', ...args]); return { ok: false, error: '目前階段（二訪後）跟預期（轉正式）不符，可能已被其他操作改動，拒絕覆蓋' }; },
  });
  const result = await runFunnelUndo_({ storeId: 'S1', requestId: 'req-E2', ...deps });
  assertEqual('5e-bis. 自癒：status=200（不是409）', result.status, 200);
  assertTrue('5e-bis. 自癒：回應帶note說明只刪除了歷程事件', !!result.body.note && result.body.note.includes('只刪除了歷程事件'));
  assertTrue('5e-bis. 自癒：note提到正確的階段（二訪後）', result.body.note.includes('二訪後'));
  assertEqual('5e-bis. 自癒：undone內容仍然正確', result.body.undone, { eventId: 'H1', fromStage: '二訪後', toStage: '轉正式', customerId: 'C148' });
  assertTrue('5e-bis. 自癒：有呼叫callDeleteHistory（跳過重複改篩選分頁，直接刪事件）', calls.some(c => c[0] === 'callDeleteHistory'));
  assertEqual('5e-bis. 自癒：callScreeningRevert只被呼叫一次（不會因為自癒又重打一次）', calls.filter(c => c[0] === 'callScreeningRevert').length, 1);
  assertTrue('5e-bis. 自癒成功後：有清快取', calls.some(c => c[0] === 'invalidateCaches'));
}

// 5e-ter. 目前階段「既不等於到階段也不等於從階段」（完全不相關的值）→ 一樣409，不會誤判成自癒
{
  const { deps, calls } = makeMockDeps_({
    callScreeningRevert: async () => ({ ok: false, error: '目前階段（放棄）跟預期（轉正式）不符，可能已被其他操作改動，拒絕覆蓋' }),
  });
  const result = await runFunnelUndo_({ storeId: 'S1', requestId: 'req-E3', ...deps });
  assertEqual('5e-ter. 完全不相關的目前階段：status=409', result.status, 409);
  assertTrue('5e-ter. 不會誤判成自癒而去呼叫callDeleteHistory', !calls.some(c => c[0] === 'callDeleteHistory'));
}

// 5f. 篩選分頁其他錯誤（非過期衝突）→ 502，訊息不含「畫面資料已過時」
{
  const { deps } = makeMockDeps_({ callScreeningRevert: async () => ({ ok: false, error: '缺少 SCREENING_API_TOKEN' }) });
  const result = await runFunnelUndo_({ storeId: 'S1', requestId: 'req-F', ...deps });
  assertEqual('5f. 其他篩選分頁錯誤：status=502', result.status, 502);
  assertTrue('5f. 502訊息不含「畫面資料已過時」', !result.body.error.includes('畫面資料已過時'));
}

// 5g. 刪除階段歷程失敗（篩選分頁已改好）→ 502，訊息包含 eventId 與手動刪除說明，且記錄進度供重試
{
  const { deps, kvStore } = makeMockDeps_({ callDeleteHistory: async () => ({ success: false, error: '網路逾時' }) });
  const result = await runFunnelUndo_({ storeId: 'S1', requestId: 'req-G', ...deps });
  assertEqual('5g. 刪除失敗：status=502', result.status, 502);
  assertTrue('5g. 錯誤訊息含eventId', result.body.error.includes('H1'));
  assertTrue('5g. 錯誤訊息含「需要手動刪除」說明', result.body.error.includes('需要手動刪除'));
  assertEqual('5g. eventId欄位也有帶', result.body.eventId, 'H1');
  const state = kvStore.get('funnel_undo:req-G');
  assertTrue('5g. KV記錄：screeningDone已經是true（篩選分頁真的改好了）', state.screeningDone === true);
  assertTrue('5g. KV記錄：historyDone仍是false（刪除還沒成功）', state.historyDone === false);
}

// 5h. 接續 5g：同一個 requestId 重試，只重試刪除，不會再呼叫 callScreeningRevert 或 fetchHistoryRows
{
  const { deps, kvStore, calls } = makeMockDeps_({});
  // 模擬上一次請求已經把篩選分頁改好、只差刪除這一步的狀態
  kvStore.set('funnel_undo:req-G', { eventId: 'H1', fromStage: '二訪後', toStage: '轉正式', customerId: 'C148', screeningDone: true, historyDone: false });
  const result = await runFunnelUndo_({ storeId: 'S1', requestId: 'req-G', ...deps });
  assertEqual('5h. 重試成功：status=200', result.status, 200);
  assertTrue('5h. 重試：不會重新呼叫fetchHistoryRows（不重新查最新事件）', !calls.some(c => c[0] === 'fetchHistoryRows'));
  assertTrue('5h. 重試：不會重新呼叫callScreeningRevert（篩選分頁已經改過，不重做）', !calls.some(c => c[0] === 'callScreeningRevert'));
  assertTrue('5h. 重試：有呼叫callDeleteHistory', calls.some(c => c[0] === 'callDeleteHistory'));
  assertTrue('5h. 重試成功後：有清快取', calls.some(c => c[0] === 'invalidateCaches'));
}

// 5i. 重試時 GAS 回「找不到階段歷程事件」（代表上一次其實已經刪成功了）→ 視為成功，不是失敗
{
  const { deps, kvStore } = makeMockDeps_({ callDeleteHistory: async () => ({ success: false, error: 'Error: 找不到階段歷程事件：H1' }) });
  kvStore.set('funnel_undo:req-H', { eventId: 'H1', fromStage: '二訪後', toStage: '轉正式', customerId: 'C148', screeningDone: true, historyDone: false });
  const result = await runFunnelUndo_({ storeId: 'S1', requestId: 'req-H', ...deps });
  assertEqual('5i. 重試時「找不到」視為成功：status=200', result.status, 200);
  assertTrue('5i. 成功回應裡有undone', !!result.body.undone);
}
// 5i-bis：同樣的「找不到階段歷程事件」錯誤，如果不是重試情境（第一次全新流程），不能被當成成功
// ——那代表eventId本身就是錯的/從沒建立過，是真的失敗，不是「已經刪過」。
{
  const { deps } = makeMockDeps_({ callDeleteHistory: async () => ({ success: false, error: 'Error: 找不到階段歷程事件：H1' }) });
  const result = await runFunnelUndo_({ storeId: 'S1', requestId: 'req-I', ...deps });
  assertEqual('5i-bis. 全新流程時「找不到」仍視為失敗：status=502', result.status, 502);
}

// 5j. 冪等：historyDone=true 時直接回當初結果，不會重新查/重新呼叫任何外部依賴
{
  const { deps, kvStore, calls } = makeMockDeps_({});
  kvStore.set('funnel_undo:req-J', { eventId: 'H1', fromStage: '二訪後', toStage: '轉正式', customerId: 'C148', screeningDone: true, historyDone: true });
  const result = await runFunnelUndo_({ storeId: 'S1', requestId: 'req-J', ...deps });
  assertEqual('5j. 冪等：status=200', result.status, 200);
  assertEqual('5j. 冪等：undone跟當初記錄一致', result.body.undone, { eventId: 'H1', fromStage: '二訪後', toStage: '轉正式', customerId: 'C148' });
  assertEqual('5j. 冪等：完全沒有呼叫任何外部依賴（只有kvGetState）', calls.map(c => c[0]), ['kvGetState']);
}

// 5k. 沒有 requestId：一律視為全新流程，不查KV、不寫KV
{
  const { deps, calls } = makeMockDeps_({});
  const result = await runFunnelUndo_({ storeId: 'S1', requestId: undefined, ...deps });
  assertEqual('5k. 沒有requestId：仍然成功', result.status, 200);
  assertTrue('5k. 沒有requestId：不會呼叫kvGetState/kvPutState', !calls.some(c => c[0] === 'kvGetState' || c[0] === 'kvPutState'));
}

// 5l. 修正輪 Fix 2：「維持」事件（從階段＝到階段）撤銷時完全不呼叫 callScreeningRevert，
// 只刪事件＋清快取
{
  const { deps, calls } = makeMockDeps_({
    fetchHistoryRows: async () => [
      { eventId: 'H5', storeId: 'S1', fromStage: '初訪後', toStage: '初訪後', date: '2026-11-20', customerId: '' },
    ],
  });
  const result = await runFunnelUndo_({ storeId: 'S1', requestId: 'req-L', ...deps });
  assertEqual('5l. 維持事件：status=200', result.status, 200);
  assertEqual('5l. 維持事件：undone的fromStage=toStage=初訪後', result.body.undone, { eventId: 'H5', fromStage: '初訪後', toStage: '初訪後', customerId: null });
  assertTrue('5l. 維持事件：完全不呼叫callScreeningRevert', !calls.some(c => c[0] === 'callScreeningRevert'));
  assertTrue('5l. 維持事件：有呼叫callDeleteHistory', calls.some(c => c[0] === 'callDeleteHistory'));
  assertTrue('5l. 維持事件：成功後有清快取', calls.some(c => c[0] === 'invalidateCaches'));
  assertTrue('5l. 維持事件：回應沒有note欄位（不是自癒情境）', !result.body.note);
}

// 5m. 維持事件+刪除失敗時的重試：跟一般事件一樣可以用同一個requestId重試，重試時仍然不會
// 呼叫callScreeningRevert
{
  const { deps, calls, kvStore } = makeMockDeps_({
    fetchHistoryRows: async () => { calls.push(['fetchHistoryRows']); return [{ eventId: 'H6', storeId: 'S1', fromStage: '發現', toStage: '發現', date: '2026-11-21', customerId: '' }]; },
    callDeleteHistory: async () => ({ success: false, error: '網路逾時' }),
  });
  const first = await runFunnelUndo_({ storeId: 'S1', requestId: 'req-M', ...deps });
  assertEqual('5m. 維持事件第一次刪除失敗：status=502', first.status, 502);
  assertTrue('5m. 維持事件第一次：screeningDone已標記true（維持事件視同篩選分頁步驟已完成）', kvStore.get('funnel_undo:req-M').screeningDone === true);

  deps.callDeleteHistory = async () => { calls.push(['callDeleteHistory-retry']); return { success: true }; };
  const second = await runFunnelUndo_({ storeId: 'S1', requestId: 'req-M', ...deps });
  assertEqual('5m. 重試成功：status=200', second.status, 200);
  assertTrue('5m. 重試：不會呼叫callScreeningRevert', !calls.some(c => c[0] === 'callScreeningRevert'));
  assertTrue('5m. 重試：不會重新呼叫fetchHistoryRows', calls.filter(c => c[0] === 'fetchHistoryRows').length === 1);
}

// ============================================================
// 6. funnel.html 的確認視窗文字（formatUndoConfirmText_ 的鏡像副本——純函式定義在 funnel.html
//    的 <script> 裡，這個專案沒有共用模組機制給純前端頁面用，照既有慣例（shelf-expiry-logic.js
//    與 field-v2.html 的 needsExpiryReminder 雙邊各一份＋同步註解）複製一份測試，兩邊改規則時
//    要同步修改，不要只改一邊）
// ============================================================
// 2026-12-01 修正輪 Fix 2：維持事件（fromStage===toStage）文案改成「撤銷這筆『維持』記錄」，
// 不講「改回」。跟 funnel.html 的正式版同步修改。
function formatUndoConfirmText_MIRROR_(card) {
  const ev = card.lastEvent;
  if (ev.fromStage === ev.toStage) {
    return `${card.name}：撤銷這筆「維持」記錄（階段維持在 ${ev.fromStage}，只是刪除這筆記錄），要撤銷嗎？`;
  }
  const customerPart = ev.customerId ? `（正式代號：${ev.customerId}）` : '';
  return `${card.name}：${ev.fromStage} → ${ev.toStage}${customerPart}，要撤銷並改回 ${ev.fromStage} 嗎？`;
}
assertEqual('確認視窗文字：有正式代號',
  formatUndoConfirmText_MIRROR_({ name: '康禾健保藥局', lastEvent: { fromStage: '二訪後', toStage: '轉正式', customerId: 'C148' } }),
  '康禾健保藥局：二訪後 → 轉正式（正式代號：C148），要撤銷並改回 二訪後 嗎？');
assertEqual('確認視窗文字：沒有正式代號(放棄情境)不顯示那段括號',
  formatUndoConfirmText_MIRROR_({ name: '測試藥局', lastEvent: { fromStage: '初訪後', toStage: '放棄', customerId: null } }),
  '測試藥局：初訪後 → 放棄，要撤銷並改回 初訪後 嗎？');
assertEqual('確認視窗文字：開發中階段推進(無正式代號)',
  formatUndoConfirmText_MIRROR_({ name: '測試藥局2', lastEvent: { fromStage: '發現', toStage: '初訪後', customerId: null } }),
  '測試藥局2：發現 → 初訪後，要撤銷並改回 發現 嗎？');
assertEqual('確認視窗文字：維持事件(從階段=到階段)用專屬文案，不講「改回」',
  formatUndoConfirmText_MIRROR_({ name: '測試藥局3', lastEvent: { fromStage: '初訪後', toStage: '初訪後', customerId: null } }),
  '測試藥局3：撤銷這筆「維持」記錄（階段維持在 初訪後，只是刪除這筆記錄），要撤銷嗎？');

// ============================================================
// 7. 無事件不顯示按鈕——lastEvent 為 null 時，funnel.html 的 cardHtml() 不會產生撤銷按鈕
// （按鈕存在與否完全取決於 c.lastEvent 真假值，這裡驗證 lastEvent 來源：
//  findLatestStageHistoryEventForStore_ 找不到時回 null，buildUndoneSummary_ 不會被呼叫，
//  worker.js 端 lastEvent 就是 null，前端自然不顯示）
// ============================================================
assertEqual('無歷程事件的店：findLatestStageHistoryEventForStore_回null→lastEvent會是null', findLatestStageHistoryEventForStore_([], 'S-NO-HISTORY'), null);

// ============================================================
// 8. Apps Script computeRevertStage_ 的鏡像副本（Code.gs 是 Apps Script，不能直接在 Node
//    import；照既有慣例複製一份＋同步註解，兩邊改規則要同步修改）
// ============================================================
function computeRevertStage_MIRROR_(currentStage, targetStage, expectedStage) {
  if (['發現', '初訪後', '二訪後'].indexOf(targetStage) < 0) {
    return { error: '只能改回發現／初訪後／二訪後' };
  }
  if (currentStage !== expectedStage) {
    return { error: '目前階段（' + currentStage + '）跟預期（' + expectedStage + '）不符，可能已被其他操作改動，拒絕覆蓋' };
  }
  return { stage: targetStage };
}
assertEqual('computeRevertStage_：轉正式→二訪後成功', computeRevertStage_MIRROR_('轉正式', '二訪後', '轉正式'), { stage: '二訪後' });
assertEqual('computeRevertStage_：放棄→初訪後成功', computeRevertStage_MIRROR_('放棄', '初訪後', '放棄'), { stage: '初訪後' });
assertTrue('computeRevertStage_：targetStage不合法時拒絕', !!computeRevertStage_MIRROR_('轉正式', '放棄', '轉正式').error);
assertTrue('computeRevertStage_：expectedStage不符時拒絕', !!computeRevertStage_MIRROR_('轉正式', '二訪後', '初訪後').error);
assertTrue('isScreeningStaleConflictError_ 跟 computeRevertStage_ 鏡像副本的錯誤訊息格式吻合（迴歸測試：確保worker.js判斷409用的regex真的對得上GAS端的錯誤文字）',
  isScreeningStaleConflictError_(computeRevertStage_MIRROR_('轉正式', '二訪後', '初訪後').error));

console.log(`${passed}/${total} passed`);
if (passed !== total) process.exit(1);
