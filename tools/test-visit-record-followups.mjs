// 2026-12-08：field-v2.html「記錄拜訪」畫面顯示該店待追蹤＋勾選結案的純邏輯函式——
// fv2FollowupPayloadFromState_／fv2ClassifyFollowupEntries_／fv2FollowupConfirmMessage_。
// 跟 field-v2.html 裡的實作保持同一份邏輯（複製貼上，不是 import，因為 field-v2.html 沒有對外匯出函式，
// 比照 test-tag-followup-rules.mjs 的既有慣例）。
// 執行：node tools/test-visit-record-followups.mjs

function fv2PlusDaysIso_(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// 「已處理」＝原本的「完成」，「不做了」＝原本的「取消」——寫入欄位/值跟原本 5 選項 chip 版的
// API 呼叫完全一樣，只是入口改成勾選。
function fv2FollowupPayloadFromState_(state, visitId) {
  const { followupId, done, cancel, secondary, partialText, rescheduleChoice, rescheduleDate } = state;
  if (done) return { resolve: true, followupId, resolvedFrom: visitId };
  if (cancel) return { resolve: true, followupId, resolvedFrom: '取消' };
  if (secondary === 'partial') {
    const text = String(partialText || '').trim();
    if (!text) return { warn: '部分完成沒有填寫剩下的部分，這筆待追蹤先不動' };
    return { action: 'update', followupId, patch: { item: text } };
  }
  if (secondary === 'reschedule') {
    if (rescheduleChoice === 'next-pass' || !rescheduleChoice) return { action: 'update', followupId, patch: { deadlineType: '下次經過', deadline: '' } };
    if (rescheduleChoice === 'next-week') return { action: 'update', followupId, patch: { deadlineType: '指定日期前', deadline: fv2PlusDaysIso_(7) } };
    if (!rescheduleDate) return { warn: '改期沒有選日期，這筆待追蹤先不動' };
    return { action: 'update', followupId, patch: { deadlineType: '指定日期前', deadline: rescheduleDate } };
  }
  return null;
}

function fv2ClassifyFollowupEntries_(entries) {
  const doneItems = [], cancelItems = [], changedItems = [];
  (entries || []).forEach(({ item, payload }) => {
    if (!payload || payload.warn) return;
    if (payload.resolve) {
      (payload.resolvedFrom === '取消' ? cancelItems : doneItems).push(item);
    } else if (payload.action === 'update') {
      changedItems.push(item);
    }
  });
  return { doneItems, cancelItems, changedItems };
}

function fv2FollowupConfirmMessage_(classified) {
  const { doneItems, cancelItems, changedItems } = classified;
  const resolveCount = doneItems.length + cancelItems.length;
  if (!resolveCount) return null;
  const parts = [];
  if (doneItems.length) parts.push(`完成：${doneItems.join('、')}`);
  if (cancelItems.length) parts.push(`取消：${cancelItems.join('、')}`);
  let msg = `將結案 ${resolveCount} 項（${parts.join('；')}）`;
  if (changedItems.length) msg += `\n另外 ${changedItems.length} 項會改期／改內容：${changedItems.join('、')}`;
  return msg;
}

let total = 0;
let passed = 0;
function assertEqual(name, got, expect) {
  total++;
  const gotStr = JSON.stringify(got);
  const expectStr = JSON.stringify(expect);
  const pass = gotStr === expectStr;
  if (pass) passed++;
  console.log(`${pass ? 'PASS' : 'FAIL'} - ${name}: got=${gotStr} expect=${expectStr}`);
}

// ---- fv2FollowupPayloadFromState_：已處理→完成，不做了→取消，欄位跟原本 chip 版一致 ----
assertEqual(
  '勾了已處理 → resolve:true，resolvedFrom 是這次拜訪的 visitId（跟原「完成」一樣）',
  fv2FollowupPayloadFromState_({ followupId: 'F1', done: true, cancel: false, secondary: 'none' }, 'V123'),
  { resolve: true, followupId: 'F1', resolvedFrom: 'V123' }
);
assertEqual(
  '勾了不做了 → resolve:true，resolvedFrom 是「取消」（跟原「取消」一樣）',
  fv2FollowupPayloadFromState_({ followupId: 'F1', done: false, cancel: true, secondary: 'none' }, 'V123'),
  { resolve: true, followupId: 'F1', resolvedFrom: '取消' }
);
assertEqual(
  '已處理優先於不做了（正常不會同時為 true，但函式要有定義的行為）',
  fv2FollowupPayloadFromState_({ followupId: 'F1', done: true, cancel: true, secondary: 'none' }, 'V1'),
  { resolve: true, followupId: 'F1', resolvedFrom: 'V1' }
);
assertEqual(
  '勾了已處理時，次要選項即使有選也被忽略',
  fv2FollowupPayloadFromState_({ followupId: 'F1', done: true, cancel: false, secondary: 'reschedule', rescheduleChoice: 'next-week' }, 'V1'),
  { resolve: true, followupId: 'F1', resolvedFrom: 'V1' }
);

// ---- 都沒勾＋次要選項「沒變化」(預設) → 不送出 ----
assertEqual(
  '都沒勾、次要選項沒變化 → null（不送出）',
  fv2FollowupPayloadFromState_({ followupId: 'F1', done: false, cancel: false, secondary: 'none' }, 'V1'),
  null
);

// ---- 次要選項「部分完成」：不結案，改寫事項內容 ----
assertEqual(
  '部分完成有填文字 → action update，patch.item 是剩下的部分',
  fv2FollowupPayloadFromState_({ followupId: 'F2', done: false, cancel: false, secondary: 'partial', partialText: '剩下要送效期單' }, 'V1'),
  { action: 'update', followupId: 'F2', patch: { item: '剩下要送效期單' } }
);
assertEqual(
  '部分完成沒填文字 → warn，不送出，這筆繼續留著',
  fv2FollowupPayloadFromState_({ followupId: 'F2', done: false, cancel: false, secondary: 'partial', partialText: '  ' }, 'V1'),
  { warn: '部分完成沒有填寫剩下的部分，這筆待追蹤先不動' }
);

// ---- 次要選項「改期」：不結案，只改期限 ----
assertEqual(
  '改期選「下次經過」→ deadlineType 下次經過、deadline 清空',
  fv2FollowupPayloadFromState_({ followupId: 'F3', done: false, cancel: false, secondary: 'reschedule', rescheduleChoice: 'next-pass' }, 'V1'),
  { action: 'update', followupId: 'F3', patch: { deadlineType: '下次經過', deadline: '' } }
);
assertEqual(
  '改期選「指定日期」但沒選日期 → warn，不送出',
  fv2FollowupPayloadFromState_({ followupId: 'F3', done: false, cancel: false, secondary: 'reschedule', rescheduleChoice: 'custom', rescheduleDate: '' }, 'V1'),
  { warn: '改期沒有選日期，這筆待追蹤先不動' }
);
assertEqual(
  '改期選「指定日期」且選了日期 → patch.deadline 是選的日期',
  fv2FollowupPayloadFromState_({ followupId: 'F3', done: false, cancel: false, secondary: 'reschedule', rescheduleChoice: 'custom', rescheduleDate: '2026-12-25' }, 'V1'),
  { action: 'update', followupId: 'F3', patch: { deadlineType: '指定日期前', deadline: '2026-12-25' } }
);

// ---- fv2ClassifyFollowupEntries_：依 payload 分成完成/取消/改期改內容三類 ----
assertEqual(
  '完成跟取消各自分類，改期歸入 changedItems',
  fv2ClassifyFollowupEntries_([
    { item: 'A', payload: { resolve: true, followupId: 'F1', resolvedFrom: 'V1' } },
    { item: 'B', payload: { resolve: true, followupId: 'F2', resolvedFrom: '取消' } },
    { item: 'C', payload: { action: 'update', followupId: 'F3', patch: { deadlineType: '下次經過', deadline: '' } } },
    { item: 'D', payload: null },
    { item: 'E', payload: { warn: '沒填' } },
  ]),
  { doneItems: ['A'], cancelItems: ['B'], changedItems: ['C'] }
);
assertEqual('全部都沒動作 → 三個分類都是空陣列', fv2ClassifyFollowupEntries_([{ item: 'A', payload: null }]), { doneItems: [], cancelItems: [], changedItems: [] });

// ---- fv2FollowupConfirmMessage_：送出前確認視窗文字 ----
assertEqual('沒有要結案的項目 → null，不跳確認視窗', fv2FollowupConfirmMessage_({ doneItems: [], cancelItems: [], changedItems: [] }), null);
assertEqual(
  '只有不做了沒有已處理 → 仍要跳確認視窗，只列取消',
  fv2FollowupConfirmMessage_({ doneItems: [], cancelItems: ['B'], changedItems: [] }),
  '將結案 1 項（取消：B）'
);
assertEqual(
  '完成跟取消都有 → 分號隔開分開列',
  fv2FollowupConfirmMessage_({ doneItems: ['A'], cancelItems: ['B'], changedItems: [] }),
  '將結案 2 項（完成：A；取消：B）'
);
assertEqual(
  '有改期/部分完成項目 → 另外一行列出，但不計入「將結案」的項數',
  fv2FollowupConfirmMessage_({ doneItems: ['A'], cancelItems: [], changedItems: ['C', 'D'] }),
  '將結案 1 項（完成：A）\n另外 2 項會改期／改內容：C、D'
);
assertEqual(
  '只有改期/部分完成、沒有要結案的 → 仍回傳 null（不用跳確認視窗）',
  fv2FollowupConfirmMessage_({ doneItems: [], cancelItems: [], changedItems: ['C'] }),
  null
);

console.log(`\n共 ${total} 項斷言，通過 ${passed} 項`);
console.log(passed === total ? '全部通過' : '有測試沒過！');
process.exit(passed === total ? 0 : 1);
