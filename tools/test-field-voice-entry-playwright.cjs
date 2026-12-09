// 2026-12-09：field-v2.html ?voice=1 定位建議卡片修正（已完成/已跳過的店不該再被建議）
// 瀏覽器實測，iPhone 尺寸 390×844。跟 tools/test-home-row-remove-x-playwright.cjs 同一套慣例：
// 用 page.route 把 WORKER（still-meadow）host 擋下來自己回假資料，不打正式環境、不連 wrangler
// dev；navigator.geolocation 用 addInitScript 在頁面腳本跑之前就覆蓋掉，固定回同一組座標。
// 執行：NODE_PATH="<npx 快取或本機安裝的 node_modules>" node tools/test-field-voice-entry-playwright.cjs
const { chromium } = require('playwright');
const http = require('node:http');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 3178;
const SCREENSHOT_DIR = process.env.SCREENSHOT_DIR || ROOT;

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

const WORKER_HOST = 'https://still-meadow-0efd.bh06211301.workers.dev';

// 使用者實際定位：固定在這個座標，S1（已完成）明顯比 S2（待去）近
const GEO = { lat: 25.000, lng: 121.500 };
const PHARMACIES = [
  { id: 'S1', confirmedLat: 25.0001, confirmedLng: 121.5001 }, // 距離 ~0.02km，最近，但狀態「完成」
  { id: 'S2', confirmedLat: 25.05, confirmedLng: 121.55 }, // 距離 ~7km，較遠，狀態「待去」
];

let total = 0, passed = 0;
function assertTrue(name, cond) {
  total++;
  if (cond) { passed++; console.log(`✓ ${name}`); }
  else console.error(`✗ ${name}`);
}

function mockRoutes(page, todayRows) {
  return page.route(`${WORKER_HOST}/**`, async (route) => {
    const url = route.request().url();
    if (route.request().method() === 'POST') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, row: {} }) });
    }
    if (url.includes('/api/today-plan')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, rows: todayRows, savedDepartMin: null }) });
    }
    if (url.includes('/pharmacies')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ pharmacies: PHARMACIES }) });
    }
    if (url.includes('/api/plan')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, recommended: [], todayPlanRemovedIds: [], savedDepartMin: null }) });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, ids: [], todos: [], followups: [] }) });
  });
}

async function withPage(browser, fn) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  // 在 field-v2.html 自己的 <script> 跑之前就覆蓋 navigator.geolocation，固定回同一組座標成功結果，
  // 不經過真正的瀏覽器定位權限流程（跟真機行為一致：拿到座標就立刻呼叫 success callback）。
  await page.addInitScript((geo) => {
    // navigator.geolocation 在 Chromium 是 Navigator.prototype 上不可配置的 accessor，
    // 直接賦值會被靜默忽略（非嚴格模式下不丟錯）——改用 defineProperty 覆蓋整個屬性。
    Object.defineProperty(window.navigator, 'geolocation', {
      configurable: true,
      value: { getCurrentPosition: (success) => success({ coords: { latitude: geo.lat, longitude: geo.lng } }) },
    });
  }, GEO);
  page.on('dialog', async (d) => { await d.dismiss(); });
  await fn(page);
  await page.close();
}

async function main() {
  const server = await startServer();
  const browser = await chromium.launch();
  try {
    // ---- 情境A（修正前會重現的 bug）：S1 最近但已「完成」，S2 較遠但「待去」----
    // 修正後應該建議 S2，不是已經處理完的 S1。
    await withPage(browser, async (page) => {
      await mockRoutes(page, [
        { storeId: 'S1', name: '茂德中西藥局', status: '完成', seq: '1' },
        { storeId: 'S2', name: '康禾健保藥局', status: '待去', seq: '2' },
      ]);
      await page.goto(`http://localhost:${PORT}/field-v2.html?voice=1`);
      await page.waitForTimeout(600);
      const laterBtn = page.locator('button[data-act="later"]');
      if (await laterBtn.count()) await laterBtn.click();
      await page.waitForTimeout(300);

      const cardHidden = await page.evaluate(() => document.getElementById('voice-suggest-card').hidden);
      const suggestName = await page.evaluate(() => document.getElementById('voice-suggest-name').textContent);
      assertTrue('情境A：卡片有顯示建議（還有待去的店可建議）', cardHidden === false);
      assertTrue('情境A：建議的是「待去」的康禾健保藥局，不是已完成的茂德中西藥局（P1 根因修正）', suggestName === '康禾健保藥局');

      await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'voice-suggest-excludes-done.png') });
    });

    // ---- 情境B：所有有座標的店都已完成/跳過 ----
    // 設計選擇：卡片維持隱藏，不跳出「全部完成」的訊息；首頁「下一站」區塊本來就會顯示
    // 「今天的站都處理完了」，不需要重複提示（見查證報告 P1 回報）。
    await withPage(browser, async (page) => {
      await mockRoutes(page, [
        { storeId: 'S1', name: '茂德中西藥局', status: '完成', seq: '1' },
        { storeId: 'S2', name: '康禾健保藥局', status: '跳過', seq: '2' },
      ]);
      await page.goto(`http://localhost:${PORT}/field-v2.html?voice=1`);
      await page.waitForTimeout(600);
      const laterBtn = page.locator('button[data-act="later"]');
      if (await laterBtn.count()) await laterBtn.click();
      await page.waitForTimeout(300);

      const cardHidden = await page.evaluate(() => document.getElementById('voice-suggest-card').hidden);
      assertTrue('情境B：所有有座標的店都已完成/跳過時，卡片維持隱藏（不建議任何一家）', cardHidden === true);

      await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'voice-suggest-all-done.png') });
    });
  } finally {
    await browser.close();
    server.close();
  }

  console.log(`\n共 ${total} 筆斷言，通過 ${passed} 項`);
  console.log(passed === total ? '全部通過' : '有測試沒過！');
  process.exit(passed === total ? 0 : 1);
}

main();
