// 2026-12-07：外勤模式首頁進度條「跑不跑得完」純邏輯測試。
// 跟 tools/test-anchor-time-budget.mjs 同一個慣例：複製貼上 field-v2.html 的純邏輯函式，不是
// import（field-v2.html 只是一份內嵌 <script> 的靜態頁面，沒有對外匯出）。改動 field-v2.html 的
// fv2WalkRemaining_／fv2HomeProgress_／fv2EtaLevel_／fv2EtaMessage_ 時，這份測試也要同步複製貼上。
// 執行：node tools/test-home-progress-eta.mjs

// ---- 原封不動複製自 field-v2.html（2026-12-07 版）----
const TODAY_PLAN_DONE_STATUSES_ = ['完成', '跳過'];

function fv2HHMMToMin_(hhmm) {
  const m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})$/);
  return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : null;
}
function fv2NumOrNull_(v) {
  if (v === '' || v === null || v === undefined) return null;
  const n = Number(v);
  return isNaN(n) ? null : n;
}
function minutesToHHMM_(totalMin) {
  const h = Math.floor(totalMin / 60) % 24, m = Math.round(totalMin % 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function fv2WalkRemaining_(rows, nowMin, departMin, onPendingRow) {
  const isDone = r => TODAY_PLAN_DONE_STATUSES_.indexOf(r.status) >= 0;
  const firstPendingIdx = rows.findIndex(r => !isDone(r));
  if (firstPendingIdx < 0) return { dataIncomplete: false, allDone: true, baseline: null, finishMin: null };

  let baselineMin = null;
  if (firstPendingIdx === 0) {
    baselineMin = departMin;
  } else {
    const prev = rows[firstPendingIdx - 1];
    const prevArrival = fv2HHMMToMin_(prev.arrival);
    const prevStay = fv2NumOrNull_(prev.stayMin);
    baselineMin = (prevArrival !== null && prevStay !== null) ? prevArrival + prevStay : null;
  }
  if (baselineMin === null) return { dataIncomplete: true, allDone: false, baseline: null, finishMin: null };

  const baseline = Math.max(nowMin, baselineMin);
  let cum = baseline;
  for (let i = firstPendingIdx; i < rows.length; i++) {
    const row = rows[i];
    if (isDone(row)) continue;
    const arrival = fv2HHMMToMin_(row.arrival);
    const stay = fv2NumOrNull_(row.stayMin);
    let legMin = null;
    if (i === 0) {
      legMin = (arrival !== null && departMin !== null) ? arrival - departMin : null;
    } else {
      const prevArrival = fv2HHMMToMin_(rows[i - 1].arrival);
      const prevStay = fv2NumOrNull_(rows[i - 1].stayMin);
      legMin = (arrival !== null && prevArrival !== null && prevStay !== null) ? arrival - prevArrival - prevStay : null;
    }
    if (legMin === null || stay === null) return { dataIncomplete: true, allDone: false, baseline: null, finishMin: null };
    const cost = legMin + stay;
    cum += cost;
    if (onPendingRow) onPendingRow(row, cost);
  }
  return { dataIncomplete: false, allDone: false, baseline, finishMin: cum };
}

const FV2_ETA_SLACK_WARN_MIN_ = 15;
const FV2_ETA_SLACK_DANGER_MIN_ = -30;
function fv2EtaLevel_(slackMin) {
  if (slackMin === null || slackMin === undefined) return null;
  if (slackMin <= FV2_ETA_SLACK_DANGER_MIN_) return 'atrisk';
  if (slackMin < FV2_ETA_SLACK_WARN_MIN_) return 'tight';
  return null;
}
function fv2HomeProgress_(rows, nowMin, departMin, workEndMin) {
  const total = rows.length;
  const doneCount = rows.filter(r => TODAY_PLAN_DONE_STATUSES_.indexOf(r.status) >= 0).length;
  const skippedCount = rows.filter(r => r.status === '跳過').length;
  const pct = total ? Math.round(doneCount / total * 100) : 0;
  const proj = fv2WalkRemaining_(rows, nowMin, departMin);
  if (proj.dataIncomplete || proj.allDone) {
    return { total, doneCount, skippedCount, pct, finishMin: null, slackMin: null, level: null };
  }
  const finishMin = proj.finishMin;
  const slackMin = workEndMin - finishMin;
  return { total, doneCount, skippedCount, pct, finishMin, slackMin, level: fv2EtaLevel_(slackMin) };
}
function fv2EtaMessage_(level, finishMin, workEndMin) {
  if (!level) return '';
  const hhmm = minutesToHHMM_(finishMin);
  const overMin = Math.round(finishMin - workEndMin);
  if (level === 'atrisk') return `預估 ${hhmm} 收工，超過 ${Math.max(overMin, 0)} 分鐘，預估明顯超時，建議大幅減少站數`;
  if (overMin > 0) return `預估 ${hhmm} 收工，超過 ${overMin} 分鐘，考慮減少站數`;
  return `預估 ${hhmm} 收工，只剩 ${-overMin} 分鐘餘裕，考慮減少站數`;
}

// ---- assert helper（跟 tools/test-anchor-time-budget.mjs 同一套慣例） ----
let total = 0, passed = 0;
function assertEqual(name, got, expect) {
  total++;
  const ok = JSON.stringify(got) === JSON.stringify(expect);
  if (ok) passed++;
  else console.error(`✗ ${name}\n  got:    ${JSON.stringify(got)}\n  expect: ${JSON.stringify(expect)}`);
}

// 小工具：建一列今日行程資料
function row(seq, status, arrival, stayMin) {
  return { seq, name: `店${seq}`, source: '一般', status, arrival, stayMin };
}

// ============================================================
// 1. 全部待去（沒有任何完成/跳過）
// ============================================================
{
  const rows = [row(1, '待去', '09:00', 30), row(2, '待去', '10:00', 20)];
  // 現在 08:30，出發 08:00；09:00 到第1站(30分)，接著到第2站(排定10:00，但以累加為準＝09:30+legMin)
  // leg1 = 09:00-08:00=60, leg2 = 10:00-09:00-30=30 → finish = baseline(08:30跟08:00取大=08:30起算)
  // 其實 baseline 用 departMin（因為 firstPendingIdx===0），baseline=max(nowMin, departMin)
  const prog = fv2HomeProgress_(rows, 8 * 60 + 30, 8 * 60, 17 * 60 + 30);
  assertEqual('全部待去：已處理數為0', prog.doneCount, 0);
  assertEqual('全部待去：總數為2', prog.total, 2);
  assertEqual('全部待去：百分比為0', prog.pct, 0);
  // baseline = max(510, 480) = 510；leg1=60,stay=30→cum=600；leg2=30,stay=20→cum=650 → 10:50
  assertEqual('全部待去：預估收工10:50', minutesToHHMM_(prog.finishMin), '10:50');
  assertEqual('全部待去：餘裕遠>15不特別上色', prog.level, null);
}

// ============================================================
// 2. 有完成（部分完成，口徑只算完成不含跳過時的對照）
// ============================================================
{
  const rows = [row(1, '完成', '09:00', 30), row(2, '待去', '10:00', 20)];
  const prog = fv2HomeProgress_(rows, 9 * 60 + 40, 8 * 60, 17 * 60 + 30);
  assertEqual('有完成：已處理數為1', prog.doneCount, 1);
  assertEqual('有完成：百分比為50', prog.pct, 50);
}

// ============================================================
// 3. 有跳過（跳過也算已處理，這是本次修正的口徑）
// ============================================================
{
  const rows = [row(1, '跳過', '09:00', 30), row(2, '待去', '10:00', 20)];
  const prog = fv2HomeProgress_(rows, 9 * 60 + 40, 8 * 60, 17 * 60 + 30);
  assertEqual('有跳過：已處理數為1（含跳過）', prog.doneCount, 1);
  assertEqual('有跳過：skippedCount為1', prog.skippedCount, 1);
  assertEqual('有跳過：百分比為50', prog.pct, 50);
}

// ============================================================
// 4. 全部處理完（100%，不再提示）
// ============================================================
{
  const rows = [row(1, '完成', '09:00', 30), row(2, '跳過', '10:00', 20)];
  const prog = fv2HomeProgress_(rows, 10 * 60 + 30, 8 * 60, 17 * 60 + 30);
  assertEqual('全部處理完：已處理數為2', prog.doneCount, 2);
  assertEqual('全部處理完：百分比為100', prog.pct, 100);
  assertEqual('全部處理完：finishMin為null', prog.finishMin, null);
  assertEqual('全部處理完：level為null（不再提示）', prog.level, null);
  assertEqual('全部處理完：訊息為空字串', fv2EtaMessage_(prog.level, prog.finishMin, 17 * 60 + 30), '');
}

// ============================================================
// 5. 遲到導致順延（現在時間晚於計畫，後面站順延同樣分鐘數）
// ============================================================
{
  const rows = [row(1, '待去', '09:00', 30), row(2, '待去', '10:00', 20)];
  // 原計畫09:00到站1，但現在已經10:00了（晚了1小時）；baseline=max(600,480)=600
  // leg1(從出發算)=60, stay=30 → cum=690；leg2=10:00-09:00-30=30, stay=20 → cum=740 → 12:20
  // 對照「沒遲到」情境（案例1，finish=10:50＝650分），遲到60分鐘，收工應該整整晚60分鐘＝740分＝12:20
  const prog = fv2HomeProgress_(rows, 10 * 60, 8 * 60, 17 * 60 + 30);
  assertEqual('遲到：預估收工順延為12:20', minutesToHHMM_(prog.finishMin), '12:20');
}

// ============================================================
// 6. 剛好卡門檻：餘裕15分鐘（邊界，level應為null＝維持原色，因為判斷是 < 15 才算tight）
// ============================================================
{
  // workEndMin - finishMin = 15 → slackMin=15，不小於15，level=null
  const rows = [row(1, '待去', '09:00', 0)];
  const workEndMin = 9 * 60 + 15; // finish=09:00, workEnd=09:15 → slack=15
  const prog = fv2HomeProgress_(rows, 8 * 60, 8 * 60, workEndMin);
  assertEqual('餘裕剛好15分鐘：finish為09:00', minutesToHHMM_(prog.finishMin), '09:00');
  assertEqual('餘裕剛好15分鐘：slackMin為15', prog.slackMin, 15);
  assertEqual('餘裕剛好15分鐘：level為null（邊界不算tight）', prog.level, null);
}

// ============================================================
// 7. 剛好卡門檻：餘裕0分鐘（slack=0 < 15 → tight橘色）
// ============================================================
{
  const rows = [row(1, '待去', '09:00', 0)];
  const workEndMin = 9 * 60; // finish=09:00, workEnd=09:00 → slack=0
  const prog = fv2HomeProgress_(rows, 8 * 60, 8 * 60, workEndMin);
  assertEqual('餘裕0分鐘：slackMin為0', prog.slackMin, 0);
  assertEqual('餘裕0分鐘：level為tight（橘色）', prog.level, 'tight');
  assertEqual('餘裕0分鐘：訊息顯示剩0分鐘餘裕', fv2EtaMessage_(prog.level, prog.finishMin, workEndMin), '預估 09:00 收工，只剩 0 分鐘餘裕，考慮減少站數');
}

// ============================================================
// 8. 剛好卡門檻：餘裕-30分鐘（slack=-30 <= -30 → atrisk紅色邊界）
// ============================================================
{
  const rows = [row(1, '待去', '09:00', 0)];
  const workEndMin = 8 * 60 + 30; // finish=09:00, workEnd=08:30 → slack=-30
  const prog = fv2HomeProgress_(rows, 8 * 60, 8 * 60, workEndMin);
  assertEqual('餘裕-30分鐘：slackMin為-30', prog.slackMin, -30);
  assertEqual('餘裕-30分鐘：level為atrisk（紅色邊界）', prog.level, 'atrisk');
  assertEqual('餘裕-30分鐘：訊息語氣明確超時', fv2EtaMessage_(prog.level, prog.finishMin, workEndMin), '預估 09:00 收工，超過 30 分鐘，預估明顯超時，建議大幅減少站數');
}

// ============================================================
// 9. 沒有路線資料（缺 arrival/stayMin，dataIncomplete，不亮燈、不顯示預估）
// ============================================================
{
  const rows = [row(1, '待去', null, null), row(2, '待去', '10:00', 20)];
  const prog = fv2HomeProgress_(rows, 8 * 60, 8 * 60, 17 * 60 + 30);
  assertEqual('沒有路線資料：finishMin為null', prog.finishMin, null);
  assertEqual('沒有路線資料：level為null（不亮燈）', prog.level, null);
  assertEqual('沒有路線資料：百分比仍正常計算（不受影響）', prog.pct, 0);
}

console.log(`共 ${total} 筆斷言，通過 ${passed} 項`);
if (passed !== total) {
  console.error('有斷言失敗');
  process.exit(1);
}
console.log('全部通過');
