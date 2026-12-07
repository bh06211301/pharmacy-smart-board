// 2026-12-07（分支 feature/shelf-expiry-confirm-ui）：驗證店端效期畫面「整批確認／整批送出」
// 的純邏輯——pending（已確認未送出）清單的新增/覆蓋/移除/查找、待送出筆數計算、localStorage
// 存取格式的序列化/還原（含壞資料防護）、排序（未確認／已確認未送出／已送出或已記錄 三層）。
// 直接 import shelf-expiry-logic.js（這是這幾個函式唯一的來源，field-v2.html 那邊是複製貼上
// 的版本，跟 tools/test-shelf-expiry-reminder.mjs 的既有慣例一致）。
// 執行：node tools/test-shelf-expiry-confirm-ui.mjs

import {
  pendingStorageKey,
  upsertPendingConfirm,
  removePendingConfirm,
  findPendingConfirm,
  pendingNeedsSendCount,
  serializePendingForStorage,
  parsePendingFromStorage,
  sortShelfExpiryRowsWithPending,
} from '../shelf-expiry-logic.js';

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

// ==================== localStorage key ====================
assertEqual('key 含店家代號與日期', pendingStorageKey('C037', '2026-12-07'), 'fv2ShelfExpiryPending:C037:2026-12-07');
assertEqual('缺店家代號不拋錯', pendingStorageKey(undefined, '2026-12-07'), 'fv2ShelfExpiryPending::2026-12-07');
assertEqual('缺日期不拋錯', pendingStorageKey('C037', undefined), 'fv2ShelfExpiryPending:C037:');

// ==================== 新增/覆蓋 ====================
{
  const list = upsertPendingConfirm([], { productId: 'P1', yearMonth: '28/05', source: '實看' });
  assertEqual('空清單新增一筆，status預設pending', list, [{ productId: 'P1', yearMonth: '28/05', source: '實看', status: 'pending' }]);
}
{
  const list1 = upsertPendingConfirm([], { productId: 'P1', yearMonth: '28/05' });
  const list2 = upsertPendingConfirm(list1, { productId: 'P1', yearMonth: '29/01' });
  assertEqual('同一產品再選一次：覆蓋不是疊加', list2.length, 1);
  assertEqual('覆蓋後值是最新那次', list2[0].yearMonth, '29/01');
}
{
  const list1 = upsertPendingConfirm([], { productId: 'P1', yearMonth: '28/05' });
  const list2 = upsertPendingConfirm(list1, { productId: 'P2', yearMonth: '29/01' });
  assertEqual('不同產品各自獨立累積', list2.map(e => e.productId).sort(), ['P1', 'P2']);
}
{
  const list = upsertPendingConfirm([], { productId: 'P1', yearMonth: '28/05', status: 'sent' });
  assertEqual('明確帶status時不被預設值覆蓋', list[0].status, 'sent');
}

// ==================== 取消確認／查找 ====================
{
  const list = [{ productId: 'P1', yearMonth: '28/05' }, { productId: 'P2', yearMonth: '29/01' }];
  assertEqual('移除指定productId', removePendingConfirm(list, 'P1').map(e => e.productId), ['P2']);
  assertEqual('移除不存在的productId不拋錯、不變動', removePendingConfirm(list, 'P999').length, 2);
  assertEqual('空清單移除不拋錯', removePendingConfirm([], 'P1'), []);
  assertEqual('undefined清單移除不拋錯', removePendingConfirm(undefined, 'P1'), []);
}
{
  const list = [{ productId: 'P1', yearMonth: '28/05' }];
  assertEqual('找得到時回傳該筆', findPendingConfirm(list, 'P1').yearMonth, '28/05');
  assertEqual('找不到時回傳null', findPendingConfirm(list, 'P999'), null);
  assertEqual('空清單找不到回傳null', findPendingConfirm([], 'P1'), null);
}

// ==================== 待送出筆數 ====================
{
  const list = [
    { productId: 'P1', status: 'pending' },
    { productId: 'P2', status: 'failed' },
    { productId: 'P3', status: 'sending' },
    { productId: 'P4', status: 'sent' },
  ];
  assertEqual('pending+failed才算待送出，sending/sent不算', pendingNeedsSendCount(list), 2);
  assertEqual('空清單是0', pendingNeedsSendCount([]), 0);
  assertEqual('undefined不拋錯', pendingNeedsSendCount(undefined), 0);
}

// ==================== localStorage 序列化（存檔前過濾） ====================
{
  const list = [
    { productId: 'P1', yearMonth: '28/05', status: 'pending' },
    { productId: 'P2', yearMonth: '28/06', status: 'sent' },
    { productId: 'P3', yearMonth: '28/07', status: 'failed', errorMsg: '網路錯誤' },
    { productId: 'P4', yearMonth: '28/08', status: 'sending' },
  ];
  const serialized = serializePendingForStorage(list);
  assertEqual('只留pending/failed，sent和sending不存', serialized.map(e => e.productId).sort(), ['P1', 'P3']);
  assertEqual('failed存回去時正規化成pending', serialized.find(e => e.productId === 'P3').status, 'pending');
  assertEqual('failed的errorMsg存檔時清掉', serialized.find(e => e.productId === 'P3').errorMsg, undefined);
}
assertEqual('空清單序列化成空陣列', serializePendingForStorage([]), []);
assertEqual('undefined不拋錯', serializePendingForStorage(undefined), []);

// ==================== localStorage 還原（讀檔防護） ====================
{
  const raw = JSON.stringify([{ productId: 'P1', yearMonth: '28/05', status: 'pending' }]);
  const parsed = parsePendingFromStorage(raw);
  assertEqual('正常JSON還原成功', parsed.length, 1);
  assertEqual('還原後的status一律是pending', parsed[0].status, 'pending');
}
assertEqual('null/undefined/空字串回空陣列', parsePendingFromStorage(null), []);
assertEqual('空字串回空陣列', parsePendingFromStorage(''), []);
assertEqual('壞掉的JSON不拋錯，回空陣列', parsePendingFromStorage('{not valid json'), []);
assertEqual('JSON合法但不是陣列（物件）回空陣列', parsePendingFromStorage('{"a":1}'), []);
assertEqual('JSON是陣列但內容不是物件時過濾掉', parsePendingFromStorage('[null, "str", 123]'), []);
assertEqual('陣列裡缺productId的項目過濾掉', parsePendingFromStorage('[{"yearMonth":"28/05"}]'), []);
{
  // XSS/惡意字串：原樣當資料存取，不做任何HTML解析或執行，只驗證不崩潰、不特別處理。
  const raw = JSON.stringify([{ productId: '<script>alert(1)</script>', yearMonth: '28/05' }]);
  const parsed = parsePendingFromStorage(raw);
  assertEqual('productId帶script標籤原樣取出字串，不拋錯', parsed[0].productId, '<script>alert(1)</script>');
}

// ==================== 排序：三層（未確認／已確認未送出／已送出或已記錄） ====================
{
  const rows = [
    { productId: 'P1', isRecorded: false, lastOrderDate: '2026-10-01', currentExpiry: null },
    { productId: 'P2', isRecorded: false, lastOrderDate: '2026-11-01', currentExpiry: null },
    { productId: 'P3', isRecorded: true, lastOrderDate: '2026-01-01', currentExpiry: '29/06' },
    { productId: 'P4', isRecorded: true, lastOrderDate: '2026-01-01', currentExpiry: '28/01' },
  ];
  const pendingByProduct = {
    P2: { productId: 'P2', status: 'pending' }, // P2本來該在tier0（未記錄），但有pending → 移到tier1
  };
  const sorted = sortShelfExpiryRowsWithPending(rows, pendingByProduct);
  assertEqual('tier0（未確認）只剩P1，依最近叫貨日排序', sorted.slice(0, 1).map(r => r.productId), ['P1']);
  assertEqual('tier1（已確認未送出）是P2，排在P1後面、P3/P4前面', sorted[1].productId, 'P2');
  assertEqual('tier2（已送出/已記錄）是P3/P4，依效期排序（P4效期較近排前面）', sorted.slice(2).map(r => r.productId), ['P4', 'P3']);
}
{
  // sent狀態的pending項目歸tier2（跟已記錄同一層，依效期排序），不是tier1
  const rows = [
    { productId: 'P1', isRecorded: false, lastOrderDate: '2026-10-01', currentExpiry: '28/03' },
    { productId: 'P2', isRecorded: false, lastOrderDate: '2026-09-01', currentExpiry: '27/01' },
  ];
  const pendingByProduct = {
    P1: { productId: 'P1', status: 'sent' },
    P2: { productId: 'P2', status: 'pending' },
  };
  const sorted = sortShelfExpiryRowsWithPending(rows, pendingByProduct);
  assertEqual('sent歸在tier2（已送出/已記錄），pending歸tier1，所以pending排前面', sorted.map(r => r.productId), ['P2', 'P1']);
}
{
  // sending/failed都歸tier1（跟pending一樣沉底但排在已送出之前）
  const rows = [
    { productId: 'P1', isRecorded: false, lastOrderDate: '2026-10-01' },
    { productId: 'P2', isRecorded: false, lastOrderDate: '2026-10-01' },
  ];
  assertEqual('sending歸tier1', sortShelfExpiryRowsWithPending(rows, { P1: { status: 'sending' } }).map(r => r.productId)[1], 'P1');
  assertEqual('failed歸tier1', sortShelfExpiryRowsWithPending(rows, { P2: { status: 'failed' } }).map(r => r.productId)[1], 'P2');
}
assertEqual('空rows回空陣列', sortShelfExpiryRowsWithPending([], {}), []);
assertEqual('沒有pendingByProduct時維持跟原規則一樣的tier0/tier2分法', sortShelfExpiryRowsWithPending([
  { productId: 'P1', isRecorded: false, lastOrderDate: '2026-10-01' },
  { productId: 'P2', isRecorded: true, currentExpiry: '28/01' },
], undefined).map(r => r.productId), ['P1', 'P2']);

console.log(`\n共 ${total} 項斷言，通過 ${passed} 項`);
console.log(passed === total ? '全部通過' : '有測試沒過！');
process.exit(passed === total ? 0 : 1);
