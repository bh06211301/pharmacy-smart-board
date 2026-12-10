// 2026-12-10：回歸測試——field-v2.html 進任何填寫畫面時，上方出現一整個螢幕高度空白＋逃逸的
// 「加入今日行程」按鈕列（根因：1a-add-stop 區塊一個多餘的 </div> 讓瀏覽器把 .phone 容器整個
// 提前關閉，後面所有畫面都被解析成 <body> 直接子元素，不再被 .phone 的 min-height/置中限寬包住）。
// 這裡用兩層斷言防止這個 class 的 bug 再發生：
//   1. 結構層：每個 .screen 都必須是 .phone 的子孫（closest('.phone') 不是 null）——
//      就算以後其他地方又手滑多一個 </div>，這條會直接抓到，不用等真的重現出空白才發現。
//   2. 行為層：實際導到一個「不是 1-home/1a-add-stop」的畫面時，量 getBoundingClientRect／
//      scrollY，確認第一個表單元素的 top 落在首屏內、跟 .phone 頂端距離很小，不是隔了一整個
//      螢幕高度的空白。
// 用 .cjs 是因為本機沒有本地安裝 playwright，只有 npx 快取裡那份，要帶 NODE_PATH 指到那個快取
// 目錄：NODE_PATH="<npx 快取的 node_modules>" node tools/test-field-v2-screen-nesting-playwright.cjs
const { chromium } = require('playwright');
const http = require('node:http');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 3182; // 跟既有測試用的 3177/3178/3179/3181 錯開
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

async function withMockedApis(page) {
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
    if (url.includes('/api/store')) {
      const idMatch = decodeURIComponent(url).match(/id=([^&]+)/);
      const id = idMatch ? idMatch[1] : '';
      const p = PHARMACIES.find(x => x.id === id);
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, id, name: p ? p.name : id, city: '台北市', district: '測試區', phone: '', followups: [], rules: [], tiering: null, excludeReason: '不列入分級（排除規則）' }) });
    }
    if (url.includes('/visits/')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ visits: [] }) });
    if (url.includes('/dad-pharmacies')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ids: [] }) });
    if (url.includes('/todos-v2')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ todos: [] }) });
    if (url.includes('/api/followups')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ followups: [] }) });
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });
  await page.goto(`http://localhost:${PORT}/field-v2.html?test=1`);
  await page.waitForFunction(() => typeof FV2 !== 'undefined' && FV2.loaded === true);
}

async function main() {
  const server = await startServer();
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    await withMockedApis(page);

    // ---- 結構層：每個 .screen 都必須在 .phone 底下（防止同一 class 的巢狀逃逸再發生）----
    const nestingInfo = await page.evaluate(() => {
      return Array.from(document.querySelectorAll('.screen')).map(s => ({
        id: s.dataset.screen,
        insidePhone: !!s.closest('.phone'),
      }));
    });
    for (const s of nestingInfo) {
      assertTrue(`.screen[data-screen="${s.id}"] 在 .phone 容器內`, s.insidePhone);
    }

    // ---- 行為層：導到「我到了」（2-arrive，不是首頁/1a加一站）時，表單頂端沒有大空白 ----
    await page.evaluate(() => fv2DoArrive_('P2'));
    await page.waitForTimeout(300);
    const arriveInfo = await page.evaluate(() => {
      const active = document.querySelector('.screen.active');
      const topbar = active ? active.querySelector('.topbar') : null;
      const phone = document.querySelector('.phone');
      return {
        screenId: active ? active.dataset.screen : null,
        topbarTop: topbar ? topbar.getBoundingClientRect().top : null,
        phoneTop: phone ? phone.getBoundingClientRect().top : null,
        scrollY: window.scrollY,
      };
    });
    assertTrue('導到 2-arrive（不在今日行程相關測試用其他店時一樣要過）', arriveInfo.screenId === '2-arrive');
    // 「一大片空白」的量化判準：topbar 距離 .phone 頂端不應該超過一個小常數（原 bug 實測是 300px 以上）
    assertTrue(
      `topbar 緊貼 .phone 頂端，不是隔了一大片空白（實測差距 ${Math.abs(arriveInfo.topbarTop - arriveInfo.phoneTop)}px）`,
      Math.abs(arriveInfo.topbarTop - arriveInfo.phoneTop) < 10
    );

    // ---- 行為層：1a-add-stop 自己的「加入今日行程」按鈕仍在它自己的 .screen 裡，沒有逃逸到 body ----
    await page.evaluate(() => showScreen('1a-add-stop'));
    await page.waitForTimeout(100);
    const addStopBtnInfo = await page.evaluate(() => {
      const btn = document.getElementById('add-stop-submit');
      const screen = btn ? btn.closest('.screen') : null;
      return { hasScreenAncestor: !!screen, dataScreen: screen ? screen.dataset.screen : null };
    });
    assertTrue('「加入今日行程」按鈕仍在 1a-add-stop 畫面內（沒有逃逸成 body 直接子元素）', addStopBtnInfo.hasScreenAncestor && addStopBtnInfo.dataScreen === '1a-add-stop');

    console.log(`\n${passed}/${total} passed`);
    if (passed !== total) process.exitCode = 1;
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch(e => { console.error(e); process.exit(1); });
