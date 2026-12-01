// ============================================================
// 漏斗頁「撤銷上一筆記結果」（分支 feature/funnel-undo，2026-12-01）的純函式。
// 不依賴 DOM／fetch／Worker 執行環境，方便單元測試（tools/test-funnel-undo.mjs 直接 import）。
// worker.js 的 handleFunnelUndo() 只負責：把 gviz 的階段歷程列轉成這裡要的 plain object 陣列、
// 呼叫這裡的函式做判斷、呼叫 GAS 寫入/刪除、組 Response——實際的「挑哪一筆事件」「這筆事件能
// 不能撤銷」判斷都在這裡。
//
// 【同日多筆事件的決定規則】
// 「階段歷程」分頁的「日期」欄只到天（yyyy-MM-dd，沒有時間），同一天記兩次結果時單靠日期欄
// 無法判斷先後。這裡採用「分頁列順序＝事件發生順序」：事件一律靠 appendRow() 寫入（見
// gas-backend/PlannerActions.js 的 handleAddStageHistory_），從來不會中途insert或重新排序，
// 所以 gviz 讀回來的陣列順序必然跟試算表的實際列順序一致，也就是真正的寫入先後順序——用「這家
// 店在陣列裡最後出現的那一筆」當最新事件，比靠日期字串排序更準，没有「同一天就不知道誰先誰後」
// 的問題。限制：如果有人手動在試算表中間插入/搬動列（正常操作流程不會這樣做），這個假設就會被
// 破壞；這點只能靠使用慣例保證，程式本身無法偵測。
// ============================================================

// 只有從這三個開發中階段出發的事件才允許被撤銷——轉正式／放棄／推進之後的狀態，原階段
// 一定屬於這三者之一；不允許撤銷「從轉正式/放棄出發」的事件（理論上不該存在，但防呆一下）。
export const FUNNEL_UNDO_ALLOWED_FROM_STAGES_ = ['發現', '初訪後', '二訪後'];

// rows：階段歷程列轉成的 plain object 陣列，欄位 { eventId, storeId, storeName, fromStage,
// toStage, date, source, customerId }，順序必須跟試算表列順序一致（見上方檔頭說明）。
export function findLatestStageHistoryEventForStore_(rows, storeId) {
  const matches = (rows || []).filter(r => r.storeId === storeId);
  if (!matches.length) return null;
  return matches[matches.length - 1];
}

// 找「上一筆」事件（撤銷後「進入階段日期」要回填成這筆的日期；找不到就回 null，呼叫端不傳
// stageDate 給 GAS，維持篩選分頁原有的「進入階段日期」不動）。
export function findPreviousStageHistoryEvent_(rows, storeId, latestEventId) {
  const matches = (rows || []).filter(r => r.storeId === storeId);
  const idx = matches.findIndex(r => r.eventId === latestEventId);
  if (idx <= 0) return null;
  return matches[idx - 1];
}

export function validateUndoFromStage_(fromStage) {
  if (FUNNEL_UNDO_ALLOWED_FROM_STAGES_.indexOf(fromStage) < 0) {
    return { ok: false, error: `這筆事件的「從階段」是「${fromStage}」，不是發現／初訪後／二訪後之一，不允許撤銷` };
  }
  return { ok: true };
}

// GAS deleteStageHistory 找不到列時，doPost 的 try/catch 會把 throw 轉成
// {success:false, error:'Error: 找不到階段歷程事件：H1234abcd'} 這種字串（見
// gas-backend/VisitAppWebhook.js 的 doPost 外層 catch）。重試同一個 requestId 時，如果這個
// eventId 已經在上一次請求被刪掉了，第二次重試會收到這個「找不到」錯誤——這種情況要當成「已經
// 刪除成功」處理，不是真的失敗。用字串比對判斷（GAS 端目前的錯誤訊息格式沒有結構化錯誤碼）。
export function isHistoryAlreadyDeletedError_(errorMessage) {
  return /找不到階段歷程事件/.test(String(errorMessage || ''));
}

// 篩選分頁 revert 失敗時，用錯誤訊息判斷是不是 expectedStage 不符（畫面資料過期）——這種情況
// Worker 要回 409，其他錯誤（網路、token、伺服器端其他問題）回 502。同樣因為 GAS 端目前只回
// 字串訊息，沒有結構化錯誤碼，用字串比對判斷。
export function isScreeningStaleConflictError_(errorMessage) {
  return /跟預期（.*?）不符/.test(String(errorMessage || ''));
}

// 撤銷成功後要回傳給前端的 undone 物件；customerId 空字串正規化成 null（跟其他地方的既有慣例
// 一致，例如 convertedCustomerIdByStore_ 把空字串當成「沒有」）。
export function buildUndoneSummary_(event) {
  return {
    eventId: event.eventId,
    fromStage: event.fromStage,
    toStage: event.toStage,
    customerId: event.customerId || null,
  };
}

// ---------- requestId 冪等：Worker 端 KV 記錄處理進度（見 worker.js handleFunnelUndo 的說明） ----------

export function buildUndoKvKey_(requestId) {
  return requestId ? `funnel_undo:${requestId}` : null;
}

// 決定這次請求該從哪一步繼續：
//   'fresh'      — 沒有先前記錄，從頭找最新事件開始
//   'retry-delete' — 篩選分頁已經改過（screeningDone），只差刪除階段歷程這一步
//   'already-done' — 整個流程都做完過了（historyDone），直接回當初的結果，不要重做
export function decideUndoResumePoint_(state) {
  if (state && state.historyDone) return 'already-done';
  if (state && state.screeningDone) return 'retry-delete';
  return 'fresh';
}

// ============================================================
// 完整撤銷流程（依賴注入版）：worker.js 的 handleFunnelUndo() 只負責把「真正會打 KV／GAS 的
// 函式」包成 deps 傳進來，判斷順序、冪等、兩步寫入全部在這裡——方便用 mock 函式直接測試整個
// 流程（不用真的連 KV／GAS／gviz），這是這次任務的「以單元測試與 mock 測試為主」的落實方式。
//
// deps：
//   kvGetState(kvKey)   — async，回傳上次存的 state 物件，或 null（沒有/讀取失敗都回 null）
//   kvPutState(kvKey, state) — async，存一次目前進度；可以不實際做任何事（例如沒有 KV 綁定時）
//   fetchHistoryRows()  — async，回傳階段歷程的 plain object 陣列（欄位見檔頭說明），順序必須
//                          是試算表列順序
//   callScreeningRevert(storeId, targetStage, expectedStage, stageDate) — async，回傳
//                          {ok, stage} 或 {ok:false, error}（打 new-pharmacy-screening 的
//                          revert，成功時裡面應該已經自己清過 screening:rows 這個 KV 快取）
//   callDeleteHistory(eventId) — async，回傳 {success, error?}（打 gas-backend 的
//                          deleteStageHistory）
//   invalidateCaches()  — async，清階段歷程的 gviz 快取（只在整個流程真的成功時呼叫一次）
//
// 回傳 { status, body }，worker.js 直接 `json(result.body, result.status)`。
// ============================================================
export async function runFunnelUndo_({
  storeId, requestId,
  kvGetState, kvPutState, fetchHistoryRows, callScreeningRevert, callDeleteHistory, invalidateCaches,
}) {
  const kvKey = buildUndoKvKey_(requestId);
  let state = null;
  if (kvKey) {
    try { state = await kvGetState(kvKey); } catch (e) { state = null; }
  }

  const resumePoint = decideUndoResumePoint_(state);

  if (resumePoint === 'already-done') {
    return { status: 200, body: { success: true, undone: buildUndoneSummary_(state), stage: state.fromStage } };
  }

  let eventId, fromStage, toStage, customerId, stageDate;

  if (resumePoint === 'retry-delete') {
    eventId = state.eventId; fromStage = state.fromStage; toStage = state.toStage; customerId = state.customerId;
  } else {
    const plainRows = await fetchHistoryRows();
    const latest = findLatestStageHistoryEventForStore_(plainRows, storeId);
    if (!latest) {
      return { status: 404, body: { error: `這家店（${storeId}）沒有任何階段歷程事件，無法撤銷` } };
    }
    const fromCheck = validateUndoFromStage_(latest.fromStage);
    if (!fromCheck.ok) {
      return { status: 400, body: { error: fromCheck.error } };
    }
    eventId = latest.eventId; fromStage = latest.fromStage; toStage = latest.toStage; customerId = latest.customerId;
    const prev = findPreviousStageHistoryEvent_(plainRows, storeId, eventId);
    stageDate = prev ? prev.date : null;

    if (kvKey) await kvPutState(kvKey, { eventId, fromStage, toStage, customerId, screeningDone: false, historyDone: false });
  }

  // 第一步：改篩選分頁（重試情境下已經做過，跳過，不要重複改一次）
  if (resumePoint !== 'retry-delete') {
    const revertRes = await callScreeningRevert(storeId, fromStage, toStage, stageDate);
    if (!revertRes.ok) {
      if (isScreeningStaleConflictError_(revertRes.error)) {
        return { status: 409, body: { error: '畫面資料已過時，請重新整理（' + revertRes.error + '）' } };
      }
      return { status: 502, body: { error: '篩選分頁更新失敗：' + revertRes.error } };
    }
    if (kvKey) await kvPutState(kvKey, { eventId, fromStage, toStage, customerId, screeningDone: true, historyDone: false });
  }

  // 第二步：刪除階段歷程事件（篩選分頁已經確定改回去了才做這一步）
  const delRes = await callDeleteHistory(eventId);
  const alreadyDeletedOnRetry = resumePoint === 'retry-delete' && isHistoryAlreadyDeletedError_(delRes.error);
  if (!delRes.success && !alreadyDeletedOnRetry) {
    return {
      status: 502,
      body: {
        error: '篩選分頁已改回「' + fromStage + '」，但刪除階段歷程事件失敗：' + (delRes.error || '未知錯誤') +
          '。需要手動刪除「階段歷程」分頁裡事件ID＝' + eventId + ' 的那一列；也可以用同一個 requestId 重新呼叫這支 API，會自動只重試刪除這一步，不會重複改篩選分頁。',
        eventId,
      },
    };
  }

  if (kvKey) await kvPutState(kvKey, { eventId, fromStage, toStage, customerId, screeningDone: true, historyDone: true });
  await invalidateCaches();

  return {
    status: 200,
    body: { success: true, undone: buildUndoneSummary_({ eventId, fromStage, toStage, customerId }), stage: fromStage },
  };
}
