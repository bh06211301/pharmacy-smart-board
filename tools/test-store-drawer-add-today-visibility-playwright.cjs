// 2026-12-10：store-drawer.js「加入今天」按鈕顯示邏輯回歸測試（分支
// fix/store-drawer-hide-add-today）。背景：customers.html／funnel.html／monthly.html／
// followups.html／records.html 都載入 store-drawer.js，但只有 planner.html 定義了
// window.addAnchor（另一個按鈕用到的 window.toggleCol2 也只在 planner.html），之前沒有
// addAnchor 的頁面按「加入今天：一定要去／順路」只會跳開發者說明 alert。使用者選項A：
// 沒有 addAnchor 的頁面直接不渲染這兩顆按鈕，不跳 alert。
//
// 驗證點（對應 renderDrawer 裡 `${typeof window.addAnchor === 'function' ? ... : ''}`）：
//   1. 沒有 window.addAnchor 的頁面：抽屜裡沒有「加入今天：一定要去／順路」按鈕，但「延後」
//      「打電話」仍然存在（其他按鈕不受影響，版面不留空洞）。
//   2. 有 window.addAnchor 的頁面（模擬 planner.html）：兩顆按鈕仍存在，點「一定要去」真的
//      呼叫得到 window.addAnchor。
//   3. DOM 載入後才（晚於 store-drawer.js 執行）定義 window.addAnchor 的情境：第一次開抽屜
//      時沒有按鈕（因為檢查是在渲染當下做的，不是 store-drawer.js 載入時一次性檢查），定義完
//      addAnchor 後，重新開一次抽屜，按鈕就出現了——避免因為載入順序誤判成不支援。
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
  '/__fixture_late_anchor.html': fixtureHtml(''), // 跟 no_anchor 一樣，稍後測試裡動態補定義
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

async function closeDrawer(page) {
  await page.evaluate(() => window.StoreDrawer.close());
}

async function main() {
  const server = await startServer();
  const browser = await chromium.launch();
  try {
    // ---- 1. 沒有 window.addAnchor 的頁面：不渲染「加入今天」按鈕，其他按鈕不受影響 ----
    {
      const context = await browser.newContext();
      const page = await context.newPage();
      await mockApis(page);
      await page.goto(`http://localhost:${PORT}/__fixture_no_anchor.html`);
      const buttons = await openDrawerAndGetButtons(page);
      assertTrue('無 addAnchor：「一定要去」按鈕不存在', buttons.anchorBtn === false);
      assertTrue('無 addAnchor：「順路」按鈕不存在', buttons.maybeBtn === false);
      assertTrue('無 addAnchor：「延後」按鈕仍存在', buttons.delayBtn === true);
      assertTrue('無 addAnchor：「打電話」按鈕仍存在', buttons.callBtn === true);
      assertTrue('無 addAnchor：版面沒留空洞，.sr-drawer-actions 剛好剩 2 顆按鈕', buttons.totalButtons === 2);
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

    // ---- 3. 先開抽屜時沒有 addAnchor（不渲染按鈕），之後才定義 addAnchor，下一次開抽屜按鈕才出現
    //    ——確認檢查是在「每次渲染時」做，不是 store-drawer.js 載入時一次性判斷 ----
    {
      const context = await browser.newContext();
      const page = await context.newPage();
      await mockApis(page);
      await page.goto(`http://localhost:${PORT}/__fixture_late_anchor.html`);

      const firstOpen = await openDrawerAndGetButtons(page);
      assertTrue('定義 addAnchor 之前第一次開抽屜：沒有「加入今天」按鈕', firstOpen.anchorBtn === false && firstOpen.maybeBtn === false);

      await closeDrawer(page);
      await page.evaluate(() => {
        window.__addAnchorCalls = [];
        window.addAnchor = async (a) => { window.__addAnchorCalls.push(a); };
      });
      const secondOpen = await openDrawerAndGetButtons(page);
      assertTrue('之後才定義 addAnchor，重新開抽屜：按鈕出現了', secondOpen.anchorBtn === true && secondOpen.maybeBtn === true);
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
