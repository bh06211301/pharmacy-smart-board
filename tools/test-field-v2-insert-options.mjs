// 2026-12-09：field-v2.html「臨時加一站」枚舉插入位置／套用邏輯的純函式測試。
// 跟 tools/test-home-progress-eta.mjs 同一個慣例：複製貼上 field-v2.html 的純邏輯函式，不是
// import（field-v2.html 只是一份內嵌 <script> 的靜態頁面，沒有對外匯出）。改動 field-v2.html 的
// fv2BuildInsertOptions_／fv2ApplyInsert_／fv2RenumberSeq_ 時，這份測試也要同步複製貼上。
// 執行：node tools/test-field-v2-insert-options.mjs

// ---- 原封不動複製自 field-v2.html（2026-12-09 版）----
function minutesToHHMM_(totalMin) {
  const h = Math.floor(totalMin / 60) % 24, m = Math.round(totalMin % 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}
function fv2HHMMToMin_(hhmm) {
  const m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})$/);
  return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : null;
}
function fv2NumOrNull_(v) {
  if (v === '' || v === null || v === undefined) return null;
  const n = Number(v);
  return isNaN(n) ? null : n;
}
function fv2RenumberSeq_(rows) {
  return rows.map((r, i) => ({ ...r, seq: i + 1 }));
}
function fv2BuildInsertOptions_(remaining, legsByPosition, baseMin, homeFinishMin, stayCandidate) {
  const n = remaining.length;
  const enumerated = legsByPosition.map((leg, p) => ({ position: p, deltaMin: Math.round(leg.totalMin - baseMin), legToCandidate: leg.legToCandidate }));
  let smart = enumerated[0];
  enumerated.forEach(e => { if (e.deltaMin < smart.deltaMin) smart = e; });
  const next = enumerated[0];
  const last = enumerated[n];
  function placeLabel(p) {
    if (p === 0) return '最前面（馬上去）';
    if (p === n) return '最後面';
    return `插在「${remaining[p - 1].row.name}」之後`;
  }
  function build(key, e, labelText) {
    const pushBackMin = e.deltaMin + stayCandidate;
    const finishMin = homeFinishMin === null ? null : homeFinishMin + pushBackMin;
    let sameAsLabel = '';
    if (key === 'smart') {
      if (e.position === next.position) sameAsLabel = '與「馬上去」相同';
      else if (e.position === last.position) sameAsLabel = '與「最後一站」相同';
    }
    return {
      key, label: labelText, position: e.position, deltaMin: e.deltaMin, stayCandidate,
      pushBackMin, finishMin, placeLabel: placeLabel(e.position), sameAsLabel, legToCandidate: e.legToCandidate,
    };
  }
  return [
    build('smart', smart, '最順路的位置'),
    build('next', next, '馬上去（下一站）'),
    build('last', last, '最後一站'),
  ];
}
function fv2ApplyInsert_(todayRows, remainingStops, position, candidateRow, option, homeBaselineMin) {
  const keyOf = r => r.storeId || r.address;
  const remainingKeys = remainingStops.map(s => keyOf(s.row));
  const remainingIdxInFull = todayRows.map((r, i) => (remainingKeys.indexOf(keyOf(r)) >= 0 ? i : -1)).filter(i => i >= 0);
  const insertAtFullIdx = position === 0 ? remainingIdxInFull[0] : remainingIdxInFull[position - 1] + 1;
  const newRows = todayRows.map(r => ({ ...r }));
  const prevArrivalBase = position === 0
    ? homeBaselineMin
    : (fv2HHMMToMin_(newRows[remainingIdxInFull[position - 1]].arrival) + (fv2NumOrNull_(newRows[remainingIdxInFull[position - 1]].stayMin) || 0));
  const candidate = {
    ...candidateRow,
    stayMin: option.stayCandidate,
    stayManual: false,
    arrival: (prevArrivalBase !== null && prevArrivalBase !== undefined) ? minutesToHHMM_(prevArrivalBase + option.legToCandidate) : '',
    status: '待去',
  };
  newRows.splice(insertAtFullIdx, 0, candidate);
  const shiftMin = option.deltaMin + option.stayCandidate;
  for (let i = position; i < remainingIdxInFull.length; i++) {
    const idx = remainingIdxInFull[i] + 1;
    const row = newRows[idx];
    const m = fv2HHMMToMin_(row.arrival);
    if (m !== null) row.arrival = minutesToHHMM_(m + shiftMin);
  }
  return fv2RenumberSeq_(newRows);
}

// ---- assert helper（跟既有測試同一套慣例） ----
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

function stop(name, seq) { return { row: { name, storeId: 's' + seq, address: '' } }; }
function row(seq, name, status, arrival, stayMin) {
  return { seq, name, storeId: 's' + seq, address: '', status, arrival, stayMin };
}

// ============================================================
// 1. 枚舉：最順路＝車程增加最少的位置，非信任 Google 全域 optimize 黑箱
// ============================================================
{
  const remaining = [stop('A', 1), stop('B', 2), stop('C', 3)];
  // 4 個位置（0..3）各自的總車程：位置2（插在B之後）最短
  const legsByPosition = [
    { totalMin: 130, legToCandidate: 20 }, // p0 最前面
    { totalMin: 125, legToCandidate: 15 }, // p1 插在A之後
    { totalMin: 110, legToCandidate: 10 }, // p2 插在B之後（最短，應該被選為「最順路」）
    { totalMin: 140, legToCandidate: 30 }, // p3 最後面
  ];
  const baseMin = 100;
  const options = fv2BuildInsertOptions_(remaining, legsByPosition, baseMin, 1000, 20);
  const smart = options.find(o => o.key === 'smart');
  const next = options.find(o => o.key === 'next');
  const last = options.find(o => o.key === 'last');
  assertEqual('最順路選中車程增加最少的位置（p2）', smart.position, 2);
  assertEqual('最順路的說明文字指出插在哪一站之後', smart.placeLabel, '插在「B」之後');
  assertEqual('馬上去固定是位置0', next.position, 0);
  assertEqual('最後一站固定是位置3（n）', last.position, 3);
  assertEqual('最順路跟馬上去/最後一站不同位置時，不顯示相同說明', smart.sameAsLabel, '');
  assertEqual('馬上去的deltaMin', next.deltaMin, 30); // 130-100
  assertEqual('最順路的deltaMin', smart.deltaMin, 10); // 110-100
}

// ============================================================
// 2. 最順路剛好跟「馬上去」撞到同一個位置時，要明講「與馬上去相同」
// ============================================================
{
  const remaining = [stop('A', 1), stop('B', 2)];
  const legsByPosition = [
    { totalMin: 100, legToCandidate: 10 }, // p0（全域最小，也是馬上去）
    { totalMin: 120, legToCandidate: 20 },
    { totalMin: 130, legToCandidate: 25 }, // p2 最後面
  ];
  const options = fv2BuildInsertOptions_(remaining, legsByPosition, 100, null, 20);
  const smart = options.find(o => o.key === 'smart');
  assertEqual('最順路跟馬上去同一位置', smart.position, 0);
  assertEqual('最順路標註「與馬上去相同」，不是沉默地顯示兩個一樣的選項', smart.sameAsLabel, '與「馬上去」相同');
}
// 最順路剛好跟「最後一站」撞到同一個位置時，要明講「與最後一站相同」
{
  const remaining = [stop('A', 1), stop('B', 2)];
  const legsByPosition = [
    { totalMin: 130, legToCandidate: 25 },
    { totalMin: 120, legToCandidate: 20 },
    { totalMin: 100, legToCandidate: 10 }, // p2（全域最小，也是最後一站）
  ];
  const options = fv2BuildInsertOptions_(remaining, legsByPosition, 100, null, 20);
  const smart = options.find(o => o.key === 'smart');
  assertEqual('最順路跟最後一站同一位置', smart.position, 2);
  assertEqual('最順路標註「與最後一站相同」', smart.sameAsLabel, '與「最後一站」相同');
}

// ============================================================
// 3. 推後分鐘＝車程增加量＋候選店停留時間（不是只有車程，也不是現在時間+總車程）
// ============================================================
{
  const remaining = [stop('A', 1)];
  const legsByPosition = [
    { totalMin: 110, legToCandidate: 15 },
    { totalMin: 120, legToCandidate: 20 },
  ];
  const options = fv2BuildInsertOptions_(remaining, legsByPosition, 100, 600, 25); // stayCandidate=25
  const next = options.find(o => o.key === 'next'); // deltaMin = 110-100 = 10
  assertEqual('推後分鐘＝deltaMin(10)+停留(25)=35', next.pushBackMin, 35);
  assertEqual('預估收工＝首頁目前預估收工(600)+推後分鐘(35)=635', next.finishMin, 635);
}
// 首頁本身資料不全（homeFinishMin為null）時，不硬算一個假的絕對時間
{
  const remaining = [stop('A', 1)];
  const legsByPosition = [{ totalMin: 110, legToCandidate: 15 }, { totalMin: 120, legToCandidate: 20 }];
  const options = fv2BuildInsertOptions_(remaining, legsByPosition, 100, null, 20);
  assertTrue('首頁資料不全時，三個選項的finishMin都是null，不是瞎猜的數字', options.every(o => o.finishMin === null));
}

// ============================================================
// 4. 套用：插在最前面（馬上去）——候選店的 arrival 用 homeBaselineMin + legToCandidate，
//    其後所有列的 arrival 平移 deltaMin+stayCandidate，之前沒有列可平移
// ============================================================
{
  const todayRows = [
    row(1, '已完成店', '完成', '08:30', 15),
    row(2, 'A店', '待去', '09:00', 20),
    row(3, 'B店', '待去', '10:00', 20),
  ];
  const remainingStops = [{ row: todayRows[1] }, { row: todayRows[2] }]; // A、B 是「remaining」
  const option = { position: 0, deltaMin: 10, stayCandidate: 20, legToCandidate: 15 };
  const homeBaselineMin = 8 * 60; // 08:00
  const candidateRow = { storeId: 'new1', name: '候選店', address: '', purposes: ['例行拜訪'], source: '錨點' };
  const newRows = fv2ApplyInsert_(todayRows, remainingStops, 0, candidateRow, option, homeBaselineMin);
  assertEqual('插入後總共4列，seq連續整數1..4', newRows.map(r => r.seq), [1, 2, 3, 4]);
  assertEqual('已完成店維持原位置、原arrival不變', newRows[0], { ...todayRows[0], seq: 1 });
  assertEqual('候選店排在已完成店後面、A店前面', newRows[1].name, '候選店');
  assertEqual('候選店的arrival = baseline(08:00)+legToCandidate(15) = 08:15', newRows[1].arrival, '08:15');
  assertEqual('候選店的stayMin是這次選的停留分鐘', newRows[1].stayMin, 20);
  // A店原本09:00，平移 deltaMin(10)+stayCandidate(20)=30分 → 09:30
  assertEqual('A店arrival平移30分：09:00→09:30', newRows[2].arrival, '09:30');
  assertEqual('B店arrival平移30分：10:00→10:30', newRows[3].arrival, '10:30');
}

// ============================================================
// 5. 套用：插在中間（某一站之後），只有插入點之後的列被平移，之前的列完全不動
// ============================================================
{
  const todayRows = [row(1, 'A店', '待去', '09:00', 20), row(2, 'B店', '待去', '10:00', 20), row(3, 'C店', '待去', '11:00', 20)];
  const remainingStops = [{ row: todayRows[0] }, { row: todayRows[1] }, { row: todayRows[2] }];
  const option = { position: 1, deltaMin: 5, stayCandidate: 20, legToCandidate: 12 }; // 插在A之後
  const candidateRow = { storeId: 'new1', name: '候選店', address: '', purposes: [], source: '錨點' };
  const newRows = fv2ApplyInsert_(todayRows, remainingStops, 1, candidateRow, option, null);
  assertEqual('最終順序：A、候選店、B、C', newRows.map(r => r.name), ['A店', '候選店', 'B店', 'C店']);
  assertEqual('A店的arrival完全不變（插入點之前）', newRows[0].arrival, '09:00');
  // 候選店 arrival = A店arrival(09:00)+A店stayMin(20) + legToCandidate(12) = 09:32
  assertEqual('候選店arrival = A店離店時間+legToCandidate = 09:32', newRows[1].arrival, '09:32');
  assertEqual('B店平移 deltaMin(5)+stayCandidate(20)=25分：10:00→10:25', newRows[2].arrival, '10:25');
  assertEqual('C店同樣平移25分：11:00→11:25', newRows[3].arrival, '11:25');
}

// ============================================================
// 5b.（合併前驗證 Check C）缺座標的待去/已到站不在 remainingStops（路線試算排除它）。驗證套用
// 後它不會被擠到清單最前面或最後面——它跟著緊鄰在它前面那個「有座標的remaining站」後面移動
// （因為insertAtFullIdx是用remainingStops的絕對index算的，插入點剛好等於缺座標站當下所在的
// 絕對index時，缺座標站會被推後一位、排在新插入的候選店之後，但還是緊跟著同一個「前一站」，
// 不會整個跳到清單的另一端）；它自己的 arrival/stayMin 等欄位完全不被這次異動碰到。
// ============================================================
{
  // 清單：A(有座標)、N(沒座標，被排除)、B(有座標)、C(有座標)。remainingStops只包含A/B/C。
  const todayRows = [
    row(1, 'A店', '待去', '09:00', 20),
    row(2, 'N店（沒座標）', '待去', '09:30', 10),
    row(3, 'B店', '待去', '10:00', 20),
    row(4, 'C店', '待去', '11:00', 20),
  ];
  const remainingStops = [{ row: todayRows[0] }, { row: todayRows[2] }, { row: todayRows[3] }]; // 只有A/B/C
  const option = { position: 1, deltaMin: 5, stayCandidate: 20, legToCandidate: 12 }; // 插在remainingStops裡的A(position0)之後
  const candidateRow = { storeId: 'new1', name: '候選店', address: '', purposes: [], source: '錨點' };
  const newRows = fv2ApplyInsert_(todayRows, remainingStops, 1, candidateRow, option, null);
  // 插入點（A之後）剛好是N原本的絕對位置，候選店插進去頂替那個槓位，N被推後一位，
  // 最終順序＝A、候選店、N、B、C——N沒有被丟到最前面或最後面，還是緊跟在A/候選店後面、B之前。
  assertEqual('N店（沒座標）沒被丟到最前/最後，還是緊鄰在同一群站之間：A、候選店、N、B、C', newRows.map(r => r.name), ['A店', '候選店', 'N店（沒座標）', 'B店', 'C店']);
  assertEqual('N店（沒座標）的arrival完全不受影響（沒被排進路線試算，也沒被平移邏輯碰到）', newRows[2].arrival, '09:30');
  assertEqual('N店（沒座標）的其他欄位（stayMin等）也原封不動', newRows[2].stayMin, 10);
  assertEqual('候選店、B店、C店的計算不受N店干擾（照舊正確）', [newRows[1].arrival, newRows[3].arrival, newRows[4].arrival], ['09:32', '10:25', '11:25']);
}

// ============================================================
// 6. 套用：選「最後一站」，插在最後面，其後沒有列需要平移
// ============================================================
{
  const todayRows = [row(1, 'A店', '待去', '09:00', 20), row(2, 'B店', '待去', '10:00', 20)];
  const remainingStops = [{ row: todayRows[0] }, { row: todayRows[1] }];
  const option = { position: 2, deltaMin: 8, stayCandidate: 20, legToCandidate: 18 };
  const candidateRow = { storeId: 'new1', name: '候選店', address: '', purposes: [], source: '錨點' };
  const newRows = fv2ApplyInsert_(todayRows, remainingStops, 2, candidateRow, option, null);
  assertEqual('候選店排最後', newRows.map(r => r.name), ['A店', 'B店', '候選店']);
  assertEqual('A店arrival不變', newRows[0].arrival, '09:00');
  assertEqual('B店arrival不變（候選店在它後面，不影響它）', newRows[1].arrival, '10:00');
  // 候選店 arrival = B店離店時間(10:00+20=10:20) + legToCandidate(18) = 10:38
  assertEqual('候選店arrival = B店離店時間+legToCandidate = 10:38', newRows[2].arrival, '10:38');
}

// ============================================================
// 7. 一致性驗證：fv2ApplyInsert_ 套用後最後一列的「離店時間」要等於
//    fv2BuildInsertOptions_ 算出的 finishMin（同一套規則算兩次要對得起來）
// ============================================================
{
  const remaining = [stop('A', 1), stop('B', 2)];
  const baseMin = 100;
  // 插在最後面（p===n）時 totalMin（實際上是 workMin，不含回家那段，見 field-v2.html
  // fv2ComputeRouteLegs_ 的註解）一定剛好等於 baseMin+legToCandidate——插在最後面只是在工作
  // 路段尾端多接一段「原最後一站→候選店」的 leg，其他工作路段完全不變，這是 Routes API 回應
  // 結構本身的代數關係，不是巧合；p===n 那筆必須照這個關係填，否則這筆假資料本身就不合法
  // （物理上不可能真的從 Routes API 量到）。p<n 的位置沒有這個限制，deltaMin 本身就是獨立量到的。
  const legsByPosition = [
    { totalMin: 110, legToCandidate: 15 },      // p0
    { totalMin: 118, legToCandidate: 10 },      // p1
    { totalMin: baseMin + 30, legToCandidate: 30 }, // p2===n，totalMin必須=baseMin+legToCandidate
  ];
  // 首頁目前預估收工要跟 todayRows 的實際資料一致（B是現有最後一站：16:00到+20分停留=16:20
  // 離店），否則下面比對「套用後」跟「fv2BuildInsertOptions_算出的finishMin」會變成拿兩個
  // 互相矛盾的「現況」比，對不起來不代表程式錯，是測試資料本身就兜不起來。
  const todayRows = [row(1, 'A', '待去', '15:00', 20), row(2, 'B', '待去', '16:00', 20)];
  const homeFinishMin = fv2HHMMToMin_(todayRows[1].arrival) + todayRows[1].stayMin; // 16:20=980
  const options = fv2BuildInsertOptions_(remaining, legsByPosition, baseMin, homeFinishMin, 20);
  const remainingStops = [{ row: todayRows[0] }, { row: todayRows[1] }];
  ['smart', 'next', 'last'].forEach(key => {
    const option = options.find(o => o.key === key);
    const candidateRow = { storeId: 'new1', name: '候選店', address: '', purposes: [], source: '錨點' };
    const homeBaselineMin = 14 * 60; // 只有position===0時才會用到，跟finishMin的一致性無關
    const newRows = fv2ApplyInsert_(todayRows, remainingStops, option.position, candidateRow, option, homeBaselineMin);
    const lastRow = newRows[newRows.length - 1];
    const actualFinishMin = fv2HHMMToMin_(lastRow.arrival) + fv2NumOrNull_(lastRow.stayMin);
    assertEqual(`[${key}] 套用後最後一列離店時間與fv2BuildInsertOptions_算出的finishMin一致`, actualFinishMin, option.finishMin);
  });
}

console.log(`\n共 ${total} 筆斷言，通過 ${passed} 項`);
if (passed !== total) {
  console.error('有斷言失敗');
  process.exit(1);
}
console.log('全部通過');
