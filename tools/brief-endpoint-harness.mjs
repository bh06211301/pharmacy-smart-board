// arrival-brief／departure-brief 端點測試共用的假環境：直接 import worker.js 呼叫它的 fetch()，
// 但 globalThis.fetch 整支換成假試算表，不連正式 Worker、不連 Google。任何沒列在假資料裡的網址
// 一律丟錯；KV 是記憶體假物件，會記錄 put/delete 次數（驗證「唯讀」用）。
import { registerHooks } from 'node:module';

// quote-appsheet-map-data.js 含成本、已 gitignore，乾淨的 checkout 沒有這個檔，測試用空資料代替。
registerHooks({
  resolve(spec, ctx, next) {
    if (spec.endsWith('quote-appsheet-map-data.js')) {
      return { url: 'data:text/javascript,export const QUOTE_APPSHEET_GROUPS = [];', shortCircuit: true };
    }
    return next(spec, ctx);
  },
});
const { default: worker } = await import('../worker.js');

export const DATE = '2026-12-09';
const quiet = fn => async (...a) => {
  const saved = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = () => {};
  try { return await fn(...a); } finally { Object.assign(console, saved); }
};

function gviz(rows, cols) {
  const labels = cols || [...new Set(rows.flatMap(r => Object.keys(r)))];
  return `/*O_o*/\ngoogle.visualization.Query.setResponse(${JSON.stringify({
    table: { cols: labels.map(label => ({ label })), rows: rows.map(r => ({ c: labels.map(l => (r[l] === undefined ? null : { v: r[l] })) })) },
  })});`;
}

// sheets：{ plan, followups, rules, orders, visits, customers }，每個都是「欄位名稱→值」的列陣列；
// customers 給 'FAIL' 代表客戶表讀取失敗。
export function makeEnv(sheets = {}, { kvSeed = {}, ...extra } = {}) {
  const kv = { store: { ...kvSeed }, puts: 0, deletes: 0 };
  const env = {
    SHEET_PLANNER: 'PLANNER', SHEET_ORDER_MASTER: 'ORDERS', SHEET_VISIT: 'VISIT', SHEET_PHARMACY: 'CUST',
    TODOS_KV: {
      get: async k => (k in kv.store ? structuredClone(kv.store[k]) : null),
      put: async (k, v) => { kv.puts++; kv.store[k] = JSON.parse(v); },
      delete: async k => { kv.deletes++; delete kv.store[k]; },
    },
    ...extra,
  };
  return { env, kv, sheets };
}

export const call = quiet(async ({ env, sheets }, pathAndQuery, { headers = {}, method = 'GET' } = {}) => {
  const realFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input));
    if (init && init.method && init.method !== 'GET') throw new Error('測試禁止非 GET 對外請求');
    urls.push(u.href);
    const id = u.pathname.split('/')[3];
    const tab = u.searchParams.get('sheet');
    if (u.pathname.endsWith('/export')) return new Response('', { status: 404 }); // 讓訂單主檔退回 gviz
    const rows = id === 'PLANNER' ? { 今日行程: sheets.plan, 待追蹤: sheets.followups, 店家規則: sheets.rules }[tab]
      : id === 'ORDERS' ? sheets.orders : id === 'VISIT' ? sheets.visits : id === 'CUST' ? sheets.customers : null;
    if (rows === 'FAIL' || rows === null) throw new Error('假試算表讀取失敗');
    return new Response(gviz(rows || []));
  };
  const pending = [];
  try {
    const res = await worker.fetch(new Request('https://worker.test' + pathAndQuery, { headers, method }), env, { waitUntil: p => pending.push(p) });
    await Promise.all(pending);
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, urls, json: () => JSON.parse(text) };
  } finally { globalThis.fetch = realFetch; }
});

// ---- 假資料：5 站（依順序 甲乙丙丁戊），座標沿一條線排開 ----
export const planRow = (seq, id, name, o = {}) => ({
  日期: DATE, 順序: String(seq), 店家代號: id, 店名: name, 地址: '台北市中山區測試路' + seq + '號',
  類型: '客戶', 拜訪目的: '例行拜訪', 要做的事: '', 目的備註: '', 狀態: '待去', 預計到達: '14:03', ...o,
});
export const basePlan = (statuses = []) => [
  planRow(1, 'T1', '甲藥局', { 類型: '寄賣對帳', 拜訪目的: '例行拜訪、對帳請款', 要做的事: '對帳 5 張 $10,260' }),
  planRow(2, 'T2', '乙健保藥局', { 類型: '送貨', 拜訪目的: '送貨', 要做的事: '送貨 $3,200', 目的備註: '帶新品試用包' }),
  planRow(3, 'T3', '丙藥局', { 要做的事: '帳單還老爸、收款交老爸' }),
  planRow(4, 'T4', '丁藥局', { 拜訪目的: '介紹新品' }),
  planRow(5, 'T5', '戊藥局'),
].map((r, i) => ({ ...r, 狀態: statuses[i] || '待去' }));
export const baseSheets = (o = {}) => ({
  plan: basePlan(),
  followups: [
    { 店家代號: 'T2', 事項: '確認退貨', 狀態: '未完成', 期限類型: '下次經過' },
    { 店家代號: 'T3', 事項: '已結案的事', 狀態: '已完成', 期限類型: '下次經過' },
  ],
  rules: [{ 店家代號: 'T3', 說明: '拜訪前先打電話', 狀態: '有效', 排程處理: '提醒' }],
  orders: [
    { 店名: 'T2', 貨運公司: '業務親送', 訂單日期: 'Date(2026,11,9)' },
    { 店名: 'T2', 貨運公司: '業務親送', 訂單日期: 'Date(2026,11,9)' },
  ],
  visits: [{ 店名: 'T1', 拜訪日期: 'Date(2026,10,20)', 拜訪內容: '聊新品\n下次要記得：整理帳單 下週來整理' }],
  customers: [
    { Customer_ID: 'T1', 店名: '甲藥局', 緯度: 25.05, 經度: 121.50, 稱呼: '王藥師', 'Key Man': '藥師' },
    { Customer_ID: 'T2', 店名: '乙健保藥局', 緯度: 25.05, 經度: 121.52 },
    { Customer_ID: 'T3', 店名: '丙藥局', 緯度: 25.05, 經度: 121.54 },
    { Customer_ID: 'T4', 店名: '丁藥局', 緯度: 25.05, 經度: 121.56 },
    { Customer_ID: 'T5', 店名: '戊藥局' },
  ],
  ...o,
});

// departure-brief 快照情境：有行程時，每種 mode／format 的輸出都要跟 2026-12-24 修改前逐字相同。
export async function departureSnapshot() {
  const visitedToday = baseSheets();
  visitedToday.visits = [...visitedToday.visits, { 店名: '甲藥局', 拜訪日期: 'Date(2026,11,9)', 拜訪內容: '今天去過' }];
  const scenarios = {
    全部待去: baseSheets(),
    途中: baseSheets({ plan: basePlan(['完成', '已到']) }),
    含跳過與移除: baseSheets({ plan: basePlan(['跳過', '移除', '待去']) }),
    只剩已到: baseSheets({ plan: basePlan(['完成', '完成', '完成', '完成', '已到']) }),
    全部完成: baseSheets({ plan: basePlan(['完成', '完成', '完成', '跳過', '完成']) }),
    今天已有拜訪紀錄: visitedToday,
  };
  const out = {};
  for (const [name, sheets] of Object.entries(scenarios)) {
    for (const mode of ['', 'all', 'next', 'bring', 'xxx']) {
      for (const format of ['', 'text']) {
        const r = await call(makeEnv(sheets), `/api/departure-brief?date=${DATE}&mode=${mode}&format=${format}`);
        const key = `${name}|mode=${mode}|format=${format}`;
        out[key] = { status: r.status, contentType: r.headers.get('Content-Type'), body: r.text.replace(/,\s*"cachedAt":\s*\d+/, '') };
      }
    }
  }
  for (const format of ['', 'text']) {
    const r = await call(makeEnv(), `/api/departure-brief?demo=1&date=${DATE}&mode=next&format=${format}`);
    out[`demo|format=${format}`] = { status: r.status, contentType: r.headers.get('Content-Type'), body: r.text };
  }
  return out;
}
