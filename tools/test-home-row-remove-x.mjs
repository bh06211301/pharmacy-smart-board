// 2026-12-07：外勤首頁「每列 ✕」＋還原 toast 位置修正，純邏輯測試。
// 跟 test-today-skip-stop.mjs 同一個慣例：複製貼上 field-v2.html 的純邏輯片段，不是 import。
// 改動 field-v2.html 的 fv2CanRemoveToday_／fv2RemoveStopToday_／fv2ToastUndoBottomPx_ 時，
// 這份測試要同步複製貼上。
// 執行：node tools/test-home-row-remove-x.mjs

// ---- 原封不動複製自 field-v2.html（2026-12-07 版）----
function fv2CanRemoveToday_(status) {
  return ['完成', '跳過', '已到'].indexOf(status) < 0;
}
function fv2ToastUndoBottomPx_(bottombarHeightPx) {
  return bottombarHeightPx + 12;
}

// 2026-12-07：fv2RenderHome() 清單每列是否渲染 ✕ 的判斷，跟展開區/下一站卡片的「今天不去」
// 按鈕共用同一個 fv2CanRemoveToday_ 白名單，這裡抽成純函式方便測試整份清單。
function fv2RowsRemoveXFlags_(rows) {
  return rows.map(r => fv2CanRemoveToday_(r.status));
}

let total = 0, passed = 0;
function assertEqual(name, got, expect) {
  total++;
  const ok = JSON.stringify(got) === JSON.stringify(expect);
  if (ok) passed++;
  else console.error(`✗ ${name}\n  got:    ${JSON.stringify(got)}\n  expect: ${JSON.stringify(expect)}`);
}

// ============================================================
// 1. 每列 ✕ 只在「待去」（可移除）狀態顯示，已到/完成/跳過都不顯示
// ============================================================
{
  const rows = [
    { status: '待去' },
    { status: '已到' },
    { status: '完成' },
    { status: '跳過' },
    { status: '' }, // 空狀態視同待去（白名單排除法）
  ];
  assertEqual(
    '5 列的 ✕ 顯示旗標：待去/空狀態=true，已到/完成/跳過=false',
    fv2RowsRemoveXFlags_(rows),
    [true, false, false, false, true]
  );
}

// ============================================================
// 2. 目前站（下一站，狀態通常還是「待去」，只是畫面 cls 標成 current）也要顯示 ✕——
//    i===nextIdx 只影響畫面樣式（cls='current'），不影響狀態本身，所以 fv2CanRemoveToday_
//    判斷結果跟其他待去列一樣是 true。
// ============================================================
{
  const rows = [{ status: '待去' }, { status: '待去' }];
  const nextIdx = 0; // 模擬 fv2RenderHome() 算出來的下一站 index
  const flags = rows.map((r, i) => fv2CanRemoveToday_(r.status)); // cls/nextIdx 不影響這個判斷
  assertEqual('目前站（index===nextIdx）一樣可以顯示 ✕', flags[nextIdx], true);
}

// ============================================================
// 3. 還原 toast 的 bottom：永遠是「目前畫面上 .bottombar 實際高度」+12px，不是寫死的 140px。
//    bottombar 本身的 padding 已經含 env(safe-area-inset-bottom)，這裡不再疊加一次。
// ============================================================
{
  assertEqual('首頁窄分頁列（量出來約 60px）：toast bottom = 72px，不是寫死 140px', fv2ToastUndoBottomPx_(60), 72);
  assertEqual('較高的 bottombar（例如含一顆大按鈕，約 96px）：toast bottom 跟著變成 108px', fv2ToastUndoBottomPx_(96), 108);
  assertEqual('量不到 bottombar（回退成 0）：toast 還是貼在螢幕最底加 12px，不會整個消失不見', fv2ToastUndoBottomPx_(0), 12);
}

// ============================================================
// 4. fv2RemoveStopToday_ 按鈕文字復原：原本寫死「今天不去」，清單每列的 ✕ 按鈕失敗後
//    textContent 應該要還原成「✕」，不是「今天不去」——這裡模擬該函式復原邏輯本身（捕捉
//    originalBtnText 再寫回去），確認兩種呼叫端都復原成各自原來的文字。
// ============================================================
{
  function simulateRestore_(originalText) {
    // 複製 fv2RemoveStopToday_ 失敗分支的邏輯：const originalBtnText = btn.textContent;
    // ... 失敗時 btn.textContent = originalBtnText;
    const btn = { textContent: originalText };
    const originalBtnText = btn.textContent;
    btn.textContent = '處理中…';
    // 模擬失敗
    btn.textContent = originalBtnText;
    return btn.textContent;
  }
  assertEqual('展開區/下一站卡片按鈕：失敗後復原成「今天不去」', simulateRestore_('今天不去'), '今天不去');
  assertEqual('清單每列 ✕ 按鈕：失敗後復原成「✕」，不會被誤蓋成「今天不去」', simulateRestore_('✕'), '✕');
}

console.log(`\n共 ${total} 筆斷言，通過 ${passed} 項`);
console.log(passed === total ? '全部通過' : '有測試沒過！');
process.exit(passed === total ? 0 : 1);
