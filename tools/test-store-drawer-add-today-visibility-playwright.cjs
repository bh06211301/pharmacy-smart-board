// 2026-12-10：store-drawer.js「加入今天」按鈕顯示邏輯回歸測試。
// 背景（分支 fix/store-drawer-hide-add-today）：customers.html／funnel.html／monthly.html／
// followups.html／records.html 都載入 store-drawer.js，但只有 planner.html 定義了
// window.addAnchor（另一個按鈕用到的 window.toggleCol2 也只在 planner.html），當時先做成
// 沒有 addAnchor 的頁面直接不渲染這兩顆按鈕，不跳 alert。
//
// 2026-12-10 後續（分支 feature/store-drawer-add-today）：沒有 addAnchor 的頁面補了共用的
// 「加入今天」寫入實作（真的會寫入「今日行程」表），所以這兩顆按鈕改成「永遠顯示」，不再
// 用 typeof window.addAnchor 判斷要不要渲染——只有「按下去要走哪條路徑」還是 duck typing
// 判斷。這份測試改成驗證「永遠顯示」；按下去走哪條路徑、共用寫入的欄位/衝突/失敗行為，
// 見 tools/test-store-drawer-add-today-playwright.cjs。
//
// 驗證點：
//   1. 沒有 window.addAnchor 的頁面：「加入今天：一定要去／順路」按鈕一樣存在（跟「延後」
//      「打電話」共 4 顆），不再是「不渲染」。
//   2. 有 window.addAnchor 的頁面（模擬 planner.html）：按鈕存在，點「一定要去」真的呼叫得到
//      window.addAnchor（走 planner 既有路徑，不是共用寫入）。
//
// 用 .cjs 是因為本機沒有本地安裝 playwright，只有 npx 快取裡那份，要帶 NODE_PATH 指到那個
// 快取目錄：NODE_PATH="<npx 快取的 node_modules>" node tools/test-store-drawer-add-today-visibility-playwright.cjs
const { chromium } = require('playwright');
const http = require('node:http');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 3184; // 跟既有測試用的 port 錯開（3177~3183 已被用掉）

const STORE_DATA = {
  id: 'P-TEST', name: '測試藥局', city: '台北市', district: '測試區', phone: '0912345678',
  address: '台北市測試路1號', type: 'customer', tiering: null, followups: [], rules: [], monthlyOrders: [],
};

function fixtureHtml(bodyScript) {
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"></head><body>
<div id="app"></div>
<script>window.SR_WORKER_URL = 'https://fake-worker.test';</script>
${bodyScript}
<script src="/store-drawer.js"></script>
</body></html>`;
}

const FIXTURES = {
  '/__fixture_no_anchor.html': fixtureHtml(''), // 不定義 window.addAnchor／window.toggleCol2
  '/__fixture_with_anchor.html': fixtureHtml(`<script>
    window.__addAnchorCalls = [];
    async function addAnchor(a) { window.__addAnchorCalls.push(a); }
  </script>`),
};

const MIME_ = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8' };
function startServer() {
  const server = http.createServer((req, res) => {
    const urlPath = req.url.split('?')[0];
    if (FIXTURES[urlPath]) {
      res.writeHead(200, { 'Content-Type': MIME_['.html'] });
      res.end(FIXTURES[urlPath]);
      return;
    }
    const file = path.join(ROOT, decodeURIComponent(urlPath));
    try {
      const body = readFileSync(file);
      const ext = path.extname(file);
      res.writeHead(200, { 'Content-Type': MIME_[ext] || 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404); res.end('not found');
    }
  });
  return new Promise(resolve => server.listen(PORT, () => resolve(server)));
}

let total = 0, passed = 0;
function assertTrue(name, cond) {
  total++;
  if (cond) { passed++; console.log(`✓ ${name}`); }
  else console.error(`✗ ${name}`);
}

async function mockApis(page) {
  await page.route('**/fake-worker.test/**', async (route) => {
    const url = route.request().url();
    if (url.includes('/api/store?')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(STORE_DATA) });
    }
    // /api/store-summary、/api/store-timeline、/pharmacy-profile 等其他端點：store-drawer.js
    // 本身對這些都有 try/catch 容錯顯示「載入失敗」，不影響「加入今天」按鈕存在與否，直接回
    // 一個空物件即可，不用逐一精確模擬。
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
}

async function openDrawerAndGetButtons(page) {
  await page.evaluate((id) => window.StoreDrawer.open(id), STORE_DATA.id);
  await page.waitForSelector('.sr-drawer-actions');
  return page.evaluate(() => {
    const actions = document.querySelector('.sr-drawer-actions');
    return {
      anchorBtn: !!actions.querySelector('[data-action="add-today"][data-kind="anchor"]'),
      maybeBtn: !!actions.querySelector('[data-action="add-today"][data-kind="maybe"]'),
      delayBtn: !!actions.querySelector('button:not([data-action])'), // 「延後」沒有 data-action
      callBtn: !!actions.querySelector('[data-action="call-phone"]'),
      totalButtons: actions.querySelectorAll('button').length,
    };
  });
}

async function main() {
  const server = await startServer();
  const browser = await chromium.launch();
  try {
    // ---- 1. 沒有 window.addAnchor 的頁面：按鈕一樣存在（2026-12-10 改成永遠顯示，按下去才
    //    duck typing 判斷走共用寫入還是 planner 既有路徑，見 feature/store-drawer-add-today）----
    {
      const context = await browser.newContext();
      const page = await context.newPage();
      await mockApis(page);
      await page.goto(`http://localhost:${PORT}/__fixture_no_anchor.html`);
      const buttons = await openDrawerAndGetButtons(page);
      assertTrue('無 addAnchor：「一定要去」按鈕仍存在', buttons.anchorBtn === true);
      assertTrue('無 addAnchor：「順路」按鈕仍存在', buttons.maybeBtn === true);
      assertTrue('無 addAnchor：「延後」按鈕仍存在', buttons.delayBtn === true);
      assertTrue('無 addAnchor：「打電話」按鈕仍存在', buttons.callBtn === true);
      assertTrue('無 addAnchor：共 4 顆按鈕', buttons.totalButtons === 4);
      await context.close();
    }

    // ---- 2. 有 window.addAnchor 的頁面（模擬 planner.html）：按鈕仍存在，點擊會呼叫 addAnchor ----
    {
      const context = await browser.newContext();
      const page = await context.newPage();
      await mockApis(page);
      await page.goto(`http://localhost:${PORT}/__fixture_with_anchor.html`);
      const buttons = await openDrawerAndGetButtons(page);
      assertTrue('有 addAnchor：「一定要去」按鈕存在', buttons.anchorBtn === true);
      assertTrue('有 addAnchor：「順路」按鈕存在', buttons.maybeBtn === true);
      assertTrue('有 addAnchor：「延後」「打電話」也都在，共 4 顆按鈕', buttons.totalButtons === 4);

      await page.click('[data-action="add-today"][data-kind="anchor"]');
      await page.waitForFunction(() => window.__addAnchorCalls.length > 0);
      const calls = await page.evaluate(() => window.__addAnchorCalls);
      assertTrue('點擊「一定要去」：真的呼叫了 window.addAnchor，帶正確的店代號', calls.length === 1 && calls[0].id === STORE_DATA.id);
      await context.close();
    }

    console.log(`\n${passed}/${total} passed`);
    if (passed !== total) process.exitCode = 1;
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch(e => { console.error(e); process.exit(1); });
