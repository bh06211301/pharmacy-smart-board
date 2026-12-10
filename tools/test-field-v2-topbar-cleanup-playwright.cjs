// 2026-12-10：field-v2 頂端清理回歸測試——使用者反饋手機截圖裡狀態列下方有一條灰色「正式」
// 標籤區塊，下面接一條黑色細條，把「12 月 10 日」標題往下推。查證結果：
//   - 黑色細條（#dev-switch）：原本 CSS 沒有預設 display:none，JS 只在 ?dev=1 時把它設成
//     flex 並塞按鈕進去，從未把「不是 dev 模式」的狀態設回隱藏，導致一條空的黑色 bar 永遠顯示。
//   - 灰色「正式」標籤（#fv2-prod-badge）：原本正式模式會特意顯示它。使用者選 A：正式模式
//     不顯示任何標籤，只有 ?test=1 才顯示醒目的測試橫幅。
// 這裡驗證：
//   1. 正式模式（無 query）：沒有黑色細條、沒有「正式」標籤，標題頂端比修正前明顯上移。
//   2. ?test=1：測試橫幅存在且可見、不遮擋標題，標題頂端仍在首屏內。
//   3. ?dev=1：開發切換列仍然正常顯示、按鈕數量不變（確認沒有順手弄壞開發工具）。
// 用 .cjs 是因為本機沒有本地安裝 playwright，只有 npx 快取裡那份，要帶 NODE_PATH 指到那個快取
// 目錄：NODE_PATH="<npx 快取的 node_modules>" node tools/test-field-v2-topbar-cleanup-playwright.cjs
const { chromium } = require('playwright');
const http = require('node:http');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 3183; // 跟既有測試用的 3177~3182 錯開
const WORKER_HOST = 'https://still-meadow-0efd.bh06211301.workers.dev';
const VISIT_WORKER_HOST = 'https://weathered-hall-88a0.bh06211301.workers.dev';
const TODAY_DATE = new Date().toISOString().slice(0, 10);

const MIME_ = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8' };
function startServer() {
  const server = http.createServer((req, res) => {
    const file = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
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

const PHARMACIES = [
  { id: 'P2', name: '乙藥局', lat: 25.01, lng: 121.01, address: '台北市測試路2號' },
];
function freshTodayRows() {
  return [
    { date: TODAY_DATE, seq: 1, storeId: 'P2', name: '乙藥局', address: '', types: [], purposes: ['例行拜訪'], purposeNote: '', autoTask: '', amount: '', stayMin: 20, stayManual: false, arrival: '09:00', source: '選區', confirmed: false, status: '待去', note: '', updatedAt: TODAY_DATE + 'T08:00:00.000+08:00' },
  ];
}

async function withMockedApis(page, qs) {
  await page.addInitScript(() => {
    try {
      localStorage.setItem('smartroute_access_key', 'test-key');
      sessionStorage.setItem('smartroute_access_login_dismissed', '1');
    } catch (e) {}
  });
  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = req.url();
    if (url.includes('/access-check')) {
      return route.fulfill({ status: 200, headers: { 'X-Access-Guard': 'ok' }, contentType: 'application/json', body: '{}' });
    }
    if (!url.startsWith(WORKER_HOST) && !url.startsWith(VISIT_WORKER_HOST)) return route.continue();
    if (url.includes('/api/today-plan') && req.method() === 'GET') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, date: TODAY_DATE, rows: freshTodayRows() }) });
    }
    if (url.includes('/pharmacies')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ pharmacies: PHARMACIES }) });
    if (url.includes('/api/plan')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, recommended: [], todayPlanRemovedIds: [], savedDepartMin: 480, config: { visitPurposes: [{ key: '例行拜訪', stayMin: 20 }] } }) });
    }
    if (url.includes('/dad-pharmacies')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ids: [] }) });
    if (url.includes('/todos-v2')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ todos: [] }) });
    if (url.includes('/api/followups')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ followups: [] }) });
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });
  await page.goto(`http://localhost:${PORT}/field-v2.html${qs}`);
  await page.waitForFunction(() => typeof FV2 !== 'undefined' && FV2.loaded === true);
  await page.waitForTimeout(200);
}

async function main() {
  const server = await startServer();
  const browser = await chromium.launch();
  try {
    // ---- 1. 正式模式（無 query）：沒有黑條、沒有「正式」標籤，標題上移 ----
    {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const page = await context.newPage();
      await withMockedApis(page, '');
      const info = await page.evaluate(() => {
        const devSwitch = document.getElementById('dev-switch');
        const prodBadge = document.getElementById('fv2-prod-badge');
        const testBanner = document.getElementById('fv2-test-banner');
        const title = document.getElementById('home-date');
        return {
          devSwitchDisplay: devSwitch ? getComputedStyle(devSwitch).display : null,
          prodBadgeExists: !!prodBadge,
          testBannerVisible: testBanner ? getComputedStyle(testBanner).display !== 'none' : false,
          titleTop: title ? title.getBoundingClientRect().top : null,
        };
      });
      assertTrue('正式模式：#dev-switch 預設是 display:none（黑色細條不顯示）', info.devSwitchDisplay === 'none');
      assertTrue('正式模式：#fv2-prod-badge（灰色「正式」標籤）已整個移除，不存在於畫面中', info.prodBadgeExists === false);
      assertTrue('正式模式：測試橫幅不可見', info.testBannerVisible === false);
      // 修正前實測：390x844 下 titleTop = 63px（灰色正式標籤 31px + 黑色細條 16px + topbar padding）。
      // 修正後只剩 topbar 自己的 padding，應該落在 20px 以內。
      assertTrue(`正式模式：標題頂端明顯上移，不再被黑條/正式標籤往下推（實測 titleTop=${info.titleTop}px）`, info.titleTop !== null && info.titleTop < 20);
      await context.close();
    }

    // ---- 2. ?test=1：測試橫幅存在且可見、不遮擋標題 ----
    {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const page = await context.newPage();
      await withMockedApis(page, '?test=1');
      const info = await page.evaluate(() => {
        const banner = document.getElementById('fv2-test-banner');
        const title = document.getElementById('home-date');
        const bannerRect = banner ? banner.getBoundingClientRect() : null;
        const titleRect = title ? title.getBoundingClientRect() : null;
        return {
          bannerVisible: banner ? getComputedStyle(banner).display !== 'none' : false,
          bannerText: banner ? banner.textContent : null,
          bannerBottom: bannerRect ? bannerRect.bottom : null,
          titleTop: titleRect ? titleRect.top : null,
        };
      });
      assertTrue('測試模式：測試橫幅可見', info.bannerVisible === true);
      assertTrue('測試模式：測試橫幅文字提示寫入 _TEST 分頁', !!info.bannerText && info.bannerText.includes('測試模式'));
      assertTrue(
        `測試模式：標題頂端不被測試橫幅遮擋（橫幅底部=${info.bannerBottom}px, 標題頂端=${info.titleTop}px）`,
        info.titleTop !== null && info.bannerBottom !== null && info.titleTop >= info.bannerBottom - 1
      );
      await context.close();
    }

    // ---- 3. ?dev=1：開發切換列仍正常顯示（確認沒有順手弄壞開發工具）----
    {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const page = await context.newPage();
      await withMockedApis(page, '?dev=1');
      const info = await page.evaluate(() => {
        const el = document.getElementById('dev-switch');
        return { display: el ? getComputedStyle(el).display : null, buttonCount: el ? el.querySelectorAll('button').length : 0 };
      });
      assertTrue('?dev=1：#dev-switch 仍會顯示（display:flex）', info.display === 'flex');
      assertTrue('?dev=1：切換按鈕仍正常產生', info.buttonCount > 0);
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
