// 2026-12-09：field-v2.html「重新排剩餘站點」純邏輯測試。跟 tools/test-home-progress-eta.mjs
// 同一個慣例：複製貼上 field-v2.html 的純邏輯函式，不是 import。改動 field-v2.html 的
// fv2BuildReorderedRows_／fv2ReorderPreviewDiff_／fv2RenumberSeq_ 時，這份測試也要同步複製貼上。
// 執行：node tools/test-field-v2-reorder.mjs

// ---- 原封不動複製自 field-v2.html（2026-12-09 版）----
function minutesToHHMM_(totalMin) {
  const h = Math.floor(totalMin / 60) % 24, m = Math.round(totalMin % 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}
function fv2NumOrNull_(v) {
  if (v === '' || v === null || v === undefined) return null;
  const n = Number(v);
  return isNaN(n) ? null : n;
}
function fv2RenumberSeq_(rows) {
  return rows.map((r, i) => ({ ...r, seq: i + 1 }));
}
function fv2BuildReorderedRows_(todayRows, newOrderIds, legs, baselineMin) {
  const keyOf = r => r.storeId || r.address;
  const pendingSlotIdx = todayRows.map((r, i) => (newOrderIds.indexOf(keyOf(r)) >= 0 ? i : -1)).filter(i => i >= 0);
  const byKey = {}; todayRows.forEach(r => { byKey[keyOf(r)] = r; });
  const rows = todayRows.map(r => ({ ...r }));
  let cum = baselineMin;
  newOrderIds.forEach((key, i) => {
    const slot = pendingSlotIdx[i];
    const row = { ...byKey[key] };
    cum += legs[i];
    row.arrival = minutesToHHMM_(cum);
    cum += (fv2NumOrNull_(row.stayMin) || 0);
    rows[slot] = row;
  });
  return { rows: fv2RenumberSeq_(rows), finishMin: cum };
}
function fv2ReorderPreviewDiff_(oldPendingRows, newPendingRows, oldFinishMin, newFinishMin) {
  return {
    oldOrder: oldPendingRows.map(r => r.name),
    newOrder: newPendingRows.map(r => r.name),
    oldFinishMin, newFinishMin,
    deltaMin: (newFinishMin !== null && oldFinishMin !== null) ? Math.round(newFinishMin - oldFinishMin) : null,
  };
}

// ---- assert helper ----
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
function row(seq, name, status, arrival, stayMin, id) {
  return { seq, name, storeId: id || ('s' + seq), address: '', status, arrival, stayMin };
}

// ============================================================
// 1. 基本重排：3 家待去站依新順序重新算 arrival，seq 連續整數
// ============================================================
{
  const todayRows = [row(1, 'A', '待去', '09:00', 20), row(2, 'B', '待去', '10:00', 20), row(3, 'C', '待去', '11:00', 20)];
  const newOrderIds = ['s3', 's1', 's2']; // 新順序：C、A、B
  const legs = [15, 20, 25]; // 目前位置→C(15)，C→A(20)，A→B(25)
  const baselineMin = 8 * 60; // 08:00 出發
  const { rows, finishMin } = fv2BuildReorderedRows_(todayRows, newOrderIds, legs, baselineMin);
  assertEqual('重排後名稱順序：C、A、B', rows.map(r => r.name), ['C', 'A', 'B']);
  assertEqual('seq連續整數1..3', rows.map(r => r.seq), [1, 2, 3]);
  assertEqual('C的arrival=baseline(08:00)+leg(15)=08:15', rows[0].arrival, '08:15');
  assertEqual('A的arrival=C離店(08:15+20=08:35)+leg(20)=08:55', rows[1].arrival, '08:55');
  assertEqual('B的arrival=A離店(08:55+20=09:15)+leg(25)=09:40', rows[2].arrival, '09:40');
  assertEqual('finishMin=B離店時間=09:40+20=10:00=600分', finishMin, 600);
}

// ============================================================
// 2. 已完成/已到/跳過的列原封不動，且保留在它們原本的絕對位置（不是整批推到最前面或最後面）
// ============================================================
{
  const todayRows = [
    row(1, '已完成店', '完成', '08:00', 10),
    row(2, 'A', '待去', '09:00', 20),
    row(3, '已到店（正在拜訪）', '已到', '09:30', 15),
    row(4, 'B', '待去', '10:00', 20),
    row(5, 'C', '待去', '11:00', 20),
  ];
  const newOrderIds = ['s5', 's2', 's4']; // 把A/B/C重排成 C、A、B
  const legs = [10, 10, 10];
  const baselineMin = 9 * 60 + 35; // 09:35（已到店離店之後才能出發去下一家）
  const { rows } = fv2BuildReorderedRows_(todayRows, newOrderIds, legs, baselineMin);
  assertEqual('已完成店留在原本的絕對位置(index0)、內容不變', rows[0], { ...todayRows[0], seq: 1 });
  assertEqual('已到店留在原本的絕對位置(index2)、內容不變（即使它夾在兩個待去列中間）', rows[2], { ...todayRows[2], seq: 3 });
  assertEqual('重排後的待去列依新順序填回原本「待去列」所在的槓位(index1,3,4)', [rows[1].name, rows[3].name, rows[4].name], ['C', 'A', 'B']);
  assertEqual('seq仍是連續整數1..5', rows.map(r => r.seq), [1, 2, 3, 4, 5]);
}

// ============================================================
// 2b.（合併前驗證 Check C）「待去」但沒有座標快取的站，跟已完成/已到同一個道理——不在
//    newOrderIds 裡，維持在原本的絕對位置不動，不會被排到最前面或最後面；有座標的站彼此之間
//    照樣正確重排。
// ============================================================
{
  const todayRows = [
    row(1, 'A', '待去', '09:00', 20),
    row(2, 'N（沒座標）', '待去', '09:30', 10),
    row(3, 'B', '待去', '10:00', 20),
    row(4, 'C', '待去', '11:00', 20),
  ];
  const newOrderIds = ['s4', 's1', 's3']; // 把A/B/C（有座標的）重排成 C、A、B，N不在這個陣列裡
  const legs = [10, 10, 10];
  const baselineMin = 8 * 60;
  const { rows } = fv2BuildReorderedRows_(todayRows, newOrderIds, legs, baselineMin);
  assertEqual('N（沒座標）維持在原本絕對位置(index1)、內容完全不變', rows[1], { ...todayRows[1], seq: 2 });
  assertEqual('有座標的A/B/C依新順序填回原本槓位(index0,2,3)：C、A、B', [rows[0].name, rows[2].name, rows[3].name], ['C', 'A', 'B']);
}

// ============================================================
// 3. 預覽差異：收工時間推後/提早/不變，以及首頁資料不全時不硬比較
// ============================================================
{
  const oldRows = [{ name: 'A' }, { name: 'B' }];
  const newRows = [{ name: 'B' }, { name: 'A' }];
  assertEqual('推後5分', fv2ReorderPreviewDiff_(oldRows, newRows, 1000, 1005).deltaMin, 5);
  assertEqual('提早8分', fv2ReorderPreviewDiff_(oldRows, newRows, 1000, 992).deltaMin, -8);
  assertEqual('不變', fv2ReorderPreviewDiff_(oldRows, newRows, 1000, 1000).deltaMin, 0);
  assertEqual('舊的收工時間本身無法計算時，deltaMin回null（不硬比較）', fv2ReorderPreviewDiff_(oldRows, newRows, null, 1000).deltaMin, null);
  assertEqual('新舊順序名稱陣列正確', fv2ReorderPreviewDiff_(oldRows, newRows, 1000, 1005).oldOrder, ['A', 'B']);
}

// ============================================================
// 4. 套用後還原：還原＝用套用前的完整快照重新整批覆蓋（fv2SaveFullDayPlan_ 本身的職責，
//    這裡驗證「套用」跟「還原」用的都是同一支 fv2RenumberSeq_，兩邊都會重編成連續整數，
//    且還原後的內容跟原始快照逐欄位相等（不是只有順序對，時間/狀態等欄位也要完全還原））
// ============================================================
{
  const original = [row(1, 'A', '待去', '09:00', 20), row(2, 'B', '待去', '10:00', 20), row(3, 'C', '待去', '11:00', 20)];
  const snapshot = original.map(r => ({ ...r })); // 套用前存一份快照（還原用）
  const { rows: applied } = fv2BuildReorderedRows_(original, ['s3', 's1', 's2'], [10, 10, 10], 8 * 60);
  assertTrue('套用後確實跟原始不同（seq對應的店不一樣）', JSON.stringify(applied.map(r => r.name)) !== JSON.stringify(original.map(r => r.name)));
  // 還原：直接把快照重編順序送出（跟 fv2SaveFullDayPlan_ 的 fv2RenumberSeq_ 同一支）
  const restored = fv2RenumberSeq_(snapshot);
  assertEqual('還原後跟套用前的快照完全一致（含seq、arrival、stayMin等所有欄位）', restored, snapshot);
  assertEqual('還原後的seq仍是連續整數1..3', restored.map(r => r.seq), [1, 2, 3]);
}

console.log(`\n共 ${total} 筆斷言，通過 ${passed} 項`);
if (passed !== total) {
  console.error('有斷言失敗');
  process.exit(1);
}
console.log('全部通過');
