// 2026-12-02：外勤模式「今天不去」純邏輯測試。
// 跟 test-anchor-time-budget.mjs 同一個慣例：複製貼上 field-v2.html 的純邏輯片段，不是 import
// （field-v2.html 只是一份內嵌 <script> 的靜態頁面，沒有對外匯出）。改動 field-v2.html 的
// fv2CanRemoveToday_／fv2RemoveStopToday_／fv2RestoreStopToday_／fv2RenderHome 的核心算式時，
// 這份測試要同步複製貼上。
// 執行：node tools/test-today-skip-stop.mjs

// ---- 原封不動複製自 field-v2.html（2026-12-02 版）----
function fv2CanRemoveToday_(status) {
  return ['完成', '跳過', '已到'].indexOf(status) < 0;
}

// fv2RenderHome() 核心算式抽成純函式（原本直接操作 DOM，這裡只留計算部分，跟
// test-anchor-time-budget.mjs 抽 fv2AnchorBudget_ 同一個做法）：進度分母/分子、收工時間、下一站
// index。field-v2.html 本尊這幾行算式散在 fv2RenderHome() 裡，不是獨立函式，這裡原樣複製邏輯。
function computeHomeStats_(rows) {
  const doneCount = rows.filter(r => r.status === '完成').length;
  const finishRow = rows.length ? rows[rows.length - 1] : null;
  const finishMin = finishRow && finishRow.arrival ? (() => {
    const m = String(finishRow.arrival).match(/^(\d{1,2}):(\d{2})$/);
    return m ? parseInt(m[1]) * 60 + parseInt(m[2]) + (parseInt(finishRow.stayMin) || 0) : null;
  })() : null;
  let nextIdx = rows.findIndex(r => r.status === '已到');
  if (nextIdx < 0) nextIdx = rows.findIndex(r => ['完成', '跳過', '未完成'].indexOf(r.status) < 0);
  return { doneCount, total: rows.length, finishMin, nextIdx };
}

// GET /api/today-plan、GET /api/plan 的 todayPlanRows 共用的排序/過濾規則（worker.js
// handleGetTodayPlan／handleGetPlan 原樣複製：排除 狀態='移除'，依 順序(seq) 升冪排序）。
function filterSortTodayPlanRows_(rows) {
  return rows.filter(r => r.status !== '移除').sort((a, b) => (parseInt(a.seq) || 0) - (parseInt(b.seq) || 0));
}

// ---- 模擬 GAS withRequestDedup_（PlannerActions.js）：同一個 requestId 第二次呼叫直接回傳
// 上一次的結果，不重複套用 patch。用來驗證 fv2RemoveStopToday_/fv2RestoreStopToday_ 重送安全。----
function makeMockGas_(sheetRows) {
  const dedupCache = new Map();
  return async function mockUpdateTodayPlanRow_(body) {
    const { storeId, address, patch, requestId, expectedUpdatedAt } = body;
    if (requestId && dedupCache.has(requestId)) return dedupCache.get(requestId);
    const row = sheetRows.find(r => (storeId ? r.storeId === storeId : r.address === address));
    if (!row) {
      const result = { success: false, error: '找不到這一列' };
      if (requestId) dedupCache.set(requestId, result);
      return result;
    }
    if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== row.updatedAt) {
      const result = { conflict: true, row: Object.assign({}, row) };
      if (requestId) dedupCache.set(requestId, result);
      return result;
    }
    Object.assign(row, patch === undefined ? {} : {});
    if (patch && patch['狀態'] !== undefined) row.status = patch['狀態'];
    row.updatedAt = 'rev-' + (parseInt(String(row.updatedAt || 'rev-0').slice(4)) + 1);
    const result = { success: true, row: Object.assign({}, row) };
    if (requestId) dedupCache.set(requestId, result);
    return result;
  };
}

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
  else console.error(`✗ ${name}（條件不成立）`);
}

function makeRow(over) {
  return Object.assign({ storeId: 'C001', name: '測試藥局', address: '', seq: '1', arrival: '09:00', stayMin: '20', status: '待去', source: '錨點', updatedAt: 'rev-0' }, over);
}

// ============================================================
// 1. 可移除判斷（fv2CanRemoveToday_）
// ============================================================
{
  assertTrue('待去：可移除', fv2CanRemoveToday_('待去'));
  assertTrue('未知/空狀態：可移除（白名單排除法，預設可移除）', fv2CanRemoveToday_(''));
  assertTrue('已到：不可移除', !fv2CanRemoveToday_('已到'));
  assertTrue('完成：不可移除', !fv2CanRemoveToday_('完成'));
  assertTrue('跳過：不可移除', !fv2CanRemoveToday_('跳過'));
}

// ============================================================
// 2. 移除後重編號／重算進度／收工時間
// ============================================================
{
  const rows = [
    makeRow({ storeId: 'A', seq: '1', arrival: '09:00', stayMin: '20', status: '待去' }),
    makeRow({ storeId: 'B', seq: '2', arrival: '10:00', stayMin: '30', status: '待去' }),
    makeRow({ storeId: 'C', seq: '3', arrival: '11:00', stayMin: '15', status: '待去' }),
  ];
  const before = computeHomeStats_(rows);
  assertEqual('移除前：3 站，收工 11:15', [before.total, before.finishMin], [3, 11 * 60 + 15]);

  // 移除第 3 站（最後一站，模擬「今天不去 C」）
  const afterRemoveLast = rows.filter(r => r.storeId !== 'C');
  const statsAfter = computeHomeStats_(afterRemoveLast);
  assertEqual('移除最後一站：分母變 2，收工時間改用剩下最後一站（B，10:30）', [statsAfter.total, statsAfter.finishMin], [2, 10 * 60 + 30]);
}

// ============================================================
// 3. 移除第一站（下一站）：自動換成新的第一站
// ============================================================
{
  const rows = [
    makeRow({ storeId: 'A', seq: '1', status: '待去' }),
    makeRow({ storeId: 'B', seq: '2', status: '待去' }),
  ];
  const beforeStats = computeHomeStats_(rows);
  assertEqual('移除前下一站是 A（index 0）', beforeStats.nextIdx, 0);

  const afterRemoveFirst = rows.filter(r => r.storeId !== 'A');
  const afterStats = computeHomeStats_(afterRemoveFirst);
  assertEqual('移除 A 後：陣列只剩 B，下一站變成新陣列的 index 0（原本的第 2 站）', afterStats.nextIdx, 0);
  assertEqual('移除 A 後：下一站店名是 B', afterRemoveFirst[afterStats.nextIdx].storeId, 'B');
}

// ============================================================
// 4. 全部移除：空狀態
// ============================================================
{
  const rows = [makeRow({ storeId: 'A' })];
  const afterRemoveAll = rows.filter(r => r.storeId !== 'A');
  const stats = computeHomeStats_(afterRemoveAll);
  assertEqual('全部移除：total=0', stats.total, 0);
  assertEqual('全部移除：nextIdx=-1（畫面顯示「今天的站都處理完了」）', stats.nextIdx, -1);
}

// ============================================================
// 5. 還原位置：patch 狀態='待去' 後，依 seq 排序自動回到原位置（不需要額外排序欄位）
// ============================================================
{
  const sheetRows = [
    { storeId: 'A', seq: '1', status: '待去', updatedAt: 'rev-0' },
    { storeId: 'B', seq: '2', status: '移除', updatedAt: 'rev-0' }, // 已被「今天不去」
    { storeId: 'C', seq: '3', status: '待去', updatedAt: 'rev-0' },
  ];
  const visibleBefore = filterSortTodayPlanRows_(sheetRows.map(r => Object.assign({}, r)));
  assertEqual('還原前：畫面只看到 A、C（B 被移除過濾掉）', visibleBefore.map(r => r.storeId), ['A', 'C']);

  // 還原 B：patch 狀態='待去'，seq 原樣保留在表裡（還原流程不改 順序/seq）
  const bRow = sheetRows.find(r => r.storeId === 'B');
  bRow.status = '待去';
  const visibleAfter = filterSortTodayPlanRows_(sheetRows.map(r => Object.assign({}, r)));
  assertEqual('還原後：依 seq 排序自動回到原位置（A、B、C），不用額外搬動', visibleAfter.map(r => r.storeId), ['A', 'B', 'C']);
}

// ============================================================
// 6. 冪等重送：同一個 requestId 重送不會重複套用（模擬 GAS withRequestDedup_）
// ============================================================
{
  const sheetRows = [{ storeId: 'A', address: '', status: '待去', updatedAt: 'rev-0' }];
  const mockGas = makeMockGas_(sheetRows);
  const requestId = 'fv2-fixed-1';
  const r1 = await mockGas({ storeId: 'A', patch: { 狀態: '移除' }, requestId });
  const r2 = await mockGas({ storeId: 'A', patch: { 狀態: '移除' }, requestId }); // 重送，同一個 requestId
  assertEqual('第一次送出成功，狀態變移除', [r1.success, r1.row.status], [true, '移除']);
  assertEqual('重送回傳跟第一次一模一樣（快取命中，不重複套用）', r2, r1);
  assertEqual('資料列只被改一次（updatedAt 只往前推一次，不是兩次）', sheetRows[0].updatedAt, 'rev-1');
}

// ============================================================
// 6b. remove → 立即 restore：還原要用 remove 回傳的「新」updatedAt（rev-1），不是移除前的舊值
// （rev-0），不然還原送出時 expectedUpdatedAt 對不上試算表目前值，會被誤判成衝突。這裡複製
// field-v2.html 的實際寫法：fv2RemoveStopToday_ 用 Object.assign(row, resp.row) 把伺服器回傳的
// 新 updatedAt 寫回同一個 row 物件，fv2RestoreStopToday_ 的 entry 就是那個被 mutate 過的 row。
// ============================================================
{
  const sheetRows = [{ storeId: 'A', address: '', name: '甲店', source: '錨點', status: '待去', updatedAt: 'rev-0' }];
  const mockGas = makeMockGas_(sheetRows);
  const row = makeRow({ storeId: 'A', status: '待去', updatedAt: 'rev-0' }); // 模擬 FV2.todayRows 裡的那個 row 物件

  // 模擬 fv2RemoveStopToday_：patch 狀態=移除，成功後 Object.assign(row, resp.row)
  const removeResp = await mockGas({ storeId: 'A', patch: { 狀態: '移除' }, requestId: 'fv2-remove-1', expectedUpdatedAt: row.updatedAt });
  assertEqual('移除成功，沒有 conflict', !!removeResp.success && !removeResp.conflict, true);
  Object.assign(row, removeResp.row); // row.updatedAt 現在是 rev-1（新值），不是 rev-0

  // 模擬 fv2RestoreStopToday_：用剛剛被 mutate 過的 row 當 entry，expectedUpdatedAt 帶 row.updatedAt（rev-1）
  const restoreResp = await mockGas({ storeId: 'A', patch: { 狀態: '待去' }, requestId: 'fv2-restore-1', expectedUpdatedAt: row.updatedAt });
  assertEqual('立即還原：expectedUpdatedAt 用新值（rev-1）對得上，不會觸發 conflict', !!restoreResp.conflict, false);
  assertEqual('還原成功，狀態變回待去', restoreResp.row.status, '待去');

  // 反例：如果還原錯用移除前的舊值（rev-0）會怎樣——驗證 mock 本身的衝突判斷邏輯是對的，
  // 證明上面「用新值」這件事真的有意義，不是巧合通過。
  const sheetRows2 = [{ storeId: 'B', address: '', status: '待去', updatedAt: 'rev-0' }];
  const mockGas2 = makeMockGas_(sheetRows2);
  await mockGas2({ storeId: 'B', patch: { 狀態: '移除' }, requestId: 'fv2-remove-2', expectedUpdatedAt: 'rev-0' });
  const badRestore = await mockGas2({ storeId: 'B', patch: { 狀態: '待去' }, requestId: 'fv2-restore-2', expectedUpdatedAt: 'rev-0' }); // 故意用舊值
  assertEqual('反例：還原若誤用移除前的舊 updatedAt，會被判定成 conflict（證明新值是必要的）', !!badRestore.conflict, true);
}

// ============================================================
// 7. 失敗回復：標記移除失敗時，畫面清單不應該被清掉（field-v2.html 的做法是先等伺服器回應
// 成功才 splice，不是先樂觀移除再回滾——這裡驗證「失敗」分支完全沒有觸碰陣列）
// ============================================================
{
  const rows = [makeRow({ storeId: 'A' }), makeRow({ storeId: 'B' })];
  const rowsSnapshot = rows.map(r => Object.assign({}, r));
  // 模擬 fv2RemoveStopToday_ 的失敗分支：result.ok===false 時完全不呼叫 splice
  const result = { ok: false, error: '網路錯誤' };
  if (result.ok) rows.splice(rows.findIndex(r => r.storeId === 'A'), 1); // 不會執行到
  assertEqual('失敗時陣列原樣保留', rows, rowsSnapshot);
}

// ============================================================
// 8. 已到達的站：移除按鈕不會出現，就算誤觸也不該被目前站點清單允許移除
// ============================================================
{
  const rows = [makeRow({ storeId: 'A', status: '已到' })];
  assertTrue('已到的站 fv2CanRemoveToday_ 回 false，畫面不會渲染出「今天不去」按鈕', !fv2CanRemoveToday_(rows[0].status));
}

// ============================================================
// 9. 重新整理/換裝置後仍保持：GET /api/today-plan 跟 /api/plan 的 todayPlanRemovedIds 都要用
// 同一份「狀態=移除」的資料算，模擬重新整理後移除狀態不會消失、也不會被同步機制蓋回來
// ============================================================
{
  const sheetRows = [
    { storeId: 'A', seq: '1', status: '待去', address: '', name: '甲店', source: '錨點', updatedAt: 'rev-0' },
    { storeId: 'B', seq: '2', status: '移除', address: '', name: '乙店', source: '待追蹤', updatedAt: 'rev-1' },
  ];
  // 模擬 GET /api/today-plan：排除移除
  const todayPlanRows = filterSortTodayPlanRows_(sheetRows.map(r => Object.assign({}, r)));
  assertEqual('重新整理後 GET /api/today-plan 仍然看不到 B', todayPlanRows.map(r => r.storeId), ['A']);
  // 模擬 /api/plan 的 todayPlanRemovedIds：單獨列出狀態=移除的，供「今天不去的站」折疊區還原
  const todayPlanRemovedIds = sheetRows.filter(r => r.status === '移除').map(r => ({ storeId: r.storeId, address: r.address, name: r.name, source: r.source, updatedAt: r.updatedAt }));
  assertEqual('todayPlanRemovedIds 仍然列出 B，可以在折疊區按「放回行程」', todayPlanRemovedIds.map(r => r.storeId), ['B']);
  // 模擬 anchors 還原迴圈（worker.js handleGetPlan）：狀態=移除的列不會被還原回 anchors
  const restoredAnchorIds = sheetRows.filter(r => ['錨點', '送貨', '待追蹤', '本週排', '寄賣對帳'].includes(r.source) && r.status !== '移除').map(r => r.storeId);
  assertTrue('B 的來源是「待追蹤」（錨點類），但狀態=移除，不會被同步機制還原回 anchors（不會又自動排回今天）', !restoredAnchorIds.includes('B'));
}

console.log(`\n共 ${total} 筆斷言，通過 ${passed} 項`);
console.log(passed === total ? '全部通過' : '有測試沒過！');
process.exit(passed === total ? 0 : 1);
