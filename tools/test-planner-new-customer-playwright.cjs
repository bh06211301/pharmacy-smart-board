// 2026-12-31：planner 新增客戶面板（老爸還沒建檔的客戶）。Worker 全部 mock，不碰正式資料。
// 驗證：必填檢查不送出／送出內容（owner、requestId、不帶 overrideDuplicate）／失敗重試沿用同一個
// requestId／成功後新客戶搜得到且可加入清單／409 候選點選直接加入且不再建立／「不是，仍然新建」帶
// overrideDuplicate 且同一個 requestId／篩選分頁導向不提供仍然新建／?test=1 完全不送／搜尋不到時
// 的快捷按鈕會預填店名。
const { chromium } = require('playwright');
const http = require('node:http');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '..');
const PORT = 3194;
const WORKER = 'http://127.0.0.1:8787';
const MIME_ = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
function startServer() {
  const server = http.createServer((req, res) => {
    const file = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
    try { const body = readFileSync(file); res.writeHead(200, { 'Content-Type': MIME_[path.extname(file)] || 'application/octet-stream' }); res.end(body); }
    catch { res.writeHead(404); res.end('nf'); }
  });
  return new Promise(r => server.listen(PORT, () => r(server)));
}
let total = 0, passed = 0;
const ok = (n, c) => { total++; if (c) { passed++; console.log('✓ ' + n); } else console.error('✗ ' + n); };

const FAKE_GMAPS = `window.google={maps:{Map:class{fitBounds(){}setCenter(){}setZoom(){}},Marker:class{setMap(){}addListener(){}},InfoWindow:class{},LatLngBounds:class{extend(){}},Circle:class{},Polyline:class{},Size:class{},Point:class{},SymbolPath:{CIRCLE:0}}};`;
const BASE = [{ id: 'C1', name: '既有一號藥局', address: '台北市某路1號', lat: 25.05, lng: 121.6, owner: '我' }];

async function newPage(browser, query, handler) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { try { localStorage.setItem('smartroute_access_key', 'test-key'); } catch (e) {} });
  const page = await ctx.newPage();
  await page.addInitScript(FAKE_GMAPS);
  const state = { creates: [], pharmacies: BASE.slice(), createHandler: handler };
  await page.route(`${WORKER}/**`, async (route) => {
    const req = route.request(); const url = req.url();
    const hdr = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': '*' };
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: hdr });
    if (url.includes('/api/customers/create')) {
      const body = JSON.parse(req.postData() || '{}'); state.creates.push(body);
      const r = state.createHandler(body, state);
      return route.fulfill({ status: r.status, headers: hdr, contentType: 'application/json', body: JSON.stringify(r.body) });
    }
    const body = url.includes('/pharmacies') ? { pharmacies: state.pharmacies }
      : url.includes('/api/plan') ? { ok: true, anchors: [], recommended: [], todayPlanRows: [], todayPlanRemovedIds: [], config: {}, cachedAt: Date.now() }
      : {};
    return route.fulfill({ status: 200, headers: hdr, contentType: 'application/json', body: JSON.stringify(body) });
  });
  page.on('dialog', d => d.accept());
  await page.goto(`http://localhost:${PORT}/planner.html${query}`);
  await page.waitForFunction(() => typeof openNewCustomerModal_ === 'function' && typeof anchors !== 'undefined');
  return { page, state, ctx };
}
const fill = async (page, o) => {
  for (const [k, v] of Object.entries(o)) await page.fill('#' + k, v);
};

(async () => {
  const server = await startServer();
  const browser = await chromium.launch();

  // --- 1 主流程 ---
  {
    const { page, state, ctx } = await newPage(browser, '', (b, st) => {
      st.pharmacies.push({ id: 'C900', name: b.name, address: b.addr, owner: b.owner });
      return { status: 200, body: { success: true, customerId: 'C900' } };
    });
    ok('頁面有「新增客戶」按鈕', await page.locator('#nc-open-btn').count() === 1);
    await page.click('#nc-open-btn');
    ok('點按鈕開出面板', await page.locator('#nc-overlay').count() === 1);
    await page.click('#nc-submit');
    ok('店名沒填：顯示錯誤、不送出', (await page.locator('#nc-err').innerText()).includes('店名') && state.creates.length === 0);
    await fill(page, { 'nc-name': '新建藥局', 'nc-tel': '02-1234' });
    await page.click('#nc-submit');
    ok('地址沒填：顯示錯誤、不送出', (await page.locator('#nc-err').innerText()).includes('地址') && state.creates.length === 0);
    await fill(page, { 'nc-addr': '新北市汐止區某路9號', 'nc-kt': '藥師', 'nc-kn': '王' });
    await page.check('#nc-dad');
    await page.click('#nc-submit');
    await page.waitForSelector('#nc-add-today');
    const c = state.creates[0];
    ok('送出一次，內容正確（店名／地址／老爸／職稱姓名）', state.creates.length === 1 && c.name === '新建藥局' && c.addr === '新北市汐止區某路9號' && c.owner === '老爸' && c.keyManTitle === '藥師' && c.keyManName === '王' && c.tel === '02-1234');
    ok('有 requestId、沒有 overrideDuplicate', !!c.requestId && !('overrideDuplicate' in c));
    ok('成功畫面顯示新代號', (await page.locator('#nc-done').innerText()).includes('C900'));
    ok('新客戶已進搜尋清單', await page.evaluate(() => allPharmaciesCache.some(p => p.id === 'C900')));
    await page.click('#nc-add-today');
    await page.waitForFunction(() => !document.getElementById('nc-overlay'));
    ok('按「加入」後新客戶進入錨點、面板關閉', await page.evaluate(() => anchors.some(a => a.id === 'C900')));
    await ctx.close();
  }

  // --- 2 失敗重試沿用同一個 requestId；成功後再開新面板換新 requestId ---
  {
    let n = 0;
    const { page, state, ctx } = await newPage(browser, '', (b, st) => (++n === 1 ? { status: 500, body: { error: 'GAS 逾時' } } : { status: 200, body: { success: true, customerId: 'C901' } }));
    await page.click('#nc-open-btn');
    await fill(page, { 'nc-name': '重試店', 'nc-addr': '某地址' });
    await page.click('#nc-submit');
    await page.waitForFunction(() => !document.getElementById('nc-err').hidden);
    ok('失敗：顯示錯誤並可重試', (await page.locator('#nc-err').innerText()).includes('GAS 逾時') && await page.locator('#nc-submit').isEnabled());
    await page.click('#nc-submit');
    await page.waitForSelector('#nc-add-today');
    ok('重試沿用同一個 requestId', state.creates.length === 2 && state.creates[0].requestId === state.creates[1].requestId);
    await page.click('#nc-close');
    await page.click('#nc-open-btn');
    await fill(page, { 'nc-name': '第二家', 'nc-addr': '另一個地址' });
    await page.click('#nc-submit');
    await page.waitForSelector('#nc-add-today');
    ok('下一家店換新的 requestId', state.creates.length === 3 && state.creates[2].requestId !== state.creates[0].requestId);
    await ctx.close();
  }

  // --- 3 409 重複：點候選直接加入；不是 → 仍然新建 ---
  {
    const { page, state, ctx } = await newPage(browser, '', (b, st) => b.overrideDuplicate
      ? { status: 200, body: { success: true, customerId: 'C902' } }
      : { status: 409, body: { error: '找到可能相似的既有客戶', candidates: [{ id: 'C1', name: '既有一號藥局', address: '台北市某路1號' }] } });
    await page.click('#nc-open-btn');
    await fill(page, { 'nc-name': '既有一號', 'nc-addr': '台北市某路1號' });
    await page.click('#nc-submit');
    await page.waitForSelector('[data-nc-cand]');
    await page.click('[data-nc-cand="C1"]');
    await page.waitForFunction(() => !document.getElementById('nc-overlay'));
    ok('409：點候選＝直接加入清單、不再建立', state.creates.length === 1 && await page.evaluate(() => anchors.some(a => a.id === 'C1')));
    await page.click('#nc-open-btn');
    await fill(page, { 'nc-name': '既有一號', 'nc-addr': '台北市某路1號' });
    await page.click('#nc-submit');
    await page.waitForSelector('#nc-not-dup');
    await page.click('#nc-not-dup');
    await page.waitForSelector('#nc-add-today');
    const [a, b] = state.creates.slice(-2);
    ok('「不是，仍然新建」帶 overrideDuplicate 且同一個 requestId', b.overrideDuplicate === true && a.requestId === b.requestId);
    await ctx.close();
  }

  // --- 4 篩選分頁導向：不給仍然新建 ---
  {
    const { page, ctx } = await newPage(browser, '', () => ({ status: 409, body: { error: '這家已在新店開發裡', inScreening: true, storeId: 'S1' } }));
    await page.click('#nc-open-btn');
    await fill(page, { 'nc-name': '開發中店', 'nc-addr': '某地址' });
    await page.click('#nc-submit');
    await page.waitForSelector('#nc-dup a');
    ok('篩選分頁已有：給漏斗頁連結、沒有「仍然新建」', await page.locator('#nc-not-dup').count() === 0 && (await page.locator('#nc-dup').innerText()).includes('漏斗頁'));
    await ctx.close();
  }

  // --- 5 測試模式不送 ---
  {
    const { page, state, ctx } = await newPage(browser, '?test=1', () => ({ status: 200, body: { success: true, customerId: 'CX' } }));
    await page.click('#nc-open-btn');
    await fill(page, { 'nc-name': '測試店', 'nc-addr': '測試地址' });
    await page.click('#nc-submit');
    await page.waitForTimeout(300);
    ok('?test=1：不送出任何建立請求', state.creates.length === 0 && (await page.locator('#nc-overlay').count()) === 1);
    await ctx.close();
  }

  // --- 6 搜尋不到 → 快捷按鈕預填店名 ---
  {
    const { page, ctx } = await newPage(browser, '', () => ({ status: 200, body: { success: true, customerId: 'C903' } }));
    await page.fill('#manual-add-input', '不存在的藥局');
    await page.waitForSelector('#manual-add-results [data-action="nc-open"]');
    await page.click('#manual-add-results [data-action="nc-open"]');
    ok('搜尋不到：快捷按鈕開面板並預填店名', await page.inputValue('#nc-name') === '不存在的藥局');
    await ctx.close();
  }

  await browser.close(); server.close();
  console.log(`\n${passed}/${total} 通過`);
  process.exit(passed === total ? 0 : 1);
})().catch(e => { console.error(e); process.exit(1); });
