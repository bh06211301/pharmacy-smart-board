// 2026-12-29：回歸測試——weekly.html 週檢視：右邊側欄（這週要做的）要自己捲動，左邊日期區維持
// 自己的版面，不被側欄拉長，也不讓整頁多出一條很長的捲軸。桌面（>1100px）與窄版（≤1100px、上下堆疊）
// 各驗一次。Worker API 全部 mock，不連正式 Worker。
// 執行：NODE_PATH="<npx 快取的 node_modules>" node tools/test-weekly-sidebar-scroll-playwright.cjs
const { chromium } = require('playwright');
const http = require('node:http');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 3191;
const WORKER = 'http://127.0.0.1:8787';
const MIME_ = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8' };

function startServer() {
  const server = http.createServer((req, res) => {
    const file = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
    try {
      const body = readFileSync(file);
      res.writeHead(200, { 'Content-Type': MIME_[path.extname(file)] || 'application/octet-stream' });
      res.end(body);
    } catch { res.writeHead(404); res.end('not found'); }
  });
  return new Promise(resolve => server.listen(PORT, () => resolve(server)));
}

let total = 0, passed = 0;
function assertTrue(name, cond) {
  total++;
  if (cond) { passed++; console.log(`✓ ${name}`); } else console.error(`✗ ${name}`);
}

async function openWeekly(browser, viewport) {
  const ctx = await browser.newContext({ viewport });
  await ctx.addInitScript(() => { try { localStorage.setItem('smartroute_access_key', 'test-key'); } catch (e) {} });
  const page = await ctx.newPage();
  await page.route(`${WORKER}/**`, (route) => route.fulfill({
    status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: '{}',
  }));
  await page.goto(`http://localhost:${PORT}/weekly.html`);
  await page.waitForSelector('.week-body');
  await page.waitForTimeout(600);
  return { ctx, page };
}

// 把側欄塞很長的內容並展開，模擬「展開待追蹤、逾期沒去的店」之後的最壞情況。
async function stuffSidebar(page) {
  await page.evaluate(() => {
    const host = document.getElementById('sidebar-followups');
    host.hidden = false;
    host.innerHTML = Array.from({ length: 80 }, (_, i) => `<div class="sidebar-item" style="padding:8px 0">測試待追蹤事項 ${i + 1}</div>`).join('');
  });
  await page.waitForTimeout(200);
}

const measure = (page) => page.evaluate(() => {
  const grid = document.getElementById('week-grid').getBoundingClientRect();
  const side = document.querySelector('.sidebar');
  const sr = side.getBoundingClientRect();
  const cs = getComputedStyle(side);
  return {
    gridTop: Math.round(grid.top + window.scrollY), gridH: Math.round(grid.height),
    sideH: Math.round(sr.height), sideClient: side.clientHeight, sideScroll: side.scrollHeight,
    overflowY: cs.overflowY, vh: window.innerHeight, docH: document.documentElement.scrollHeight,
  };
});

(async () => {
  const server = await startServer();
  const browser = await chromium.launch();

  // ── 桌面版 ──
  {
    const { ctx, page } = await openWeekly(browser, { width: 1280, height: 800 });
    const before = await measure(page);
    await stuffSidebar(page);
    const after = await measure(page);
    assertTrue('桌面：側欄塞滿內容後，左邊日期區高度不變', after.gridH === before.gridH);
    assertTrue('桌面：側欄高度不超過視窗高度', after.sideH <= after.vh);
    assertTrue('桌面：側欄內容比側欄高（需要自己捲動）', after.sideScroll > after.sideClient);
    assertTrue('桌面：側欄 overflow-y 是 auto／scroll', ['auto', 'scroll'].includes(after.overflowY));
    assertTrue('桌面：整頁高度沒有被側欄撐長（上限 = 日期區上緣 + 一個視窗高度）', after.docH <= after.gridTop + after.vh + 40);
    // 頁面捲到底時，側欄貼在視窗頂端、整個落在視窗內（sticky 生效）
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await page.waitForTimeout(150);
    const stuck = await page.evaluate(() => { const r = document.querySelector('.sidebar').getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), vh: window.innerHeight }; });
    assertTrue('桌面：頁面捲動時側欄貼在視窗頂端且完整落在視窗內', stuck.top >= 0 && stuck.top <= 1 && stuck.bottom <= stuck.vh + 1);
    await page.evaluate(() => window.scrollTo(0, 0));
    // 捲動側欄，日期區位置不動
    await page.evaluate(() => { document.querySelector('.sidebar').scrollTop = 600; });
    await page.waitForTimeout(150);
    const scrolled = await measure(page);
    const sideTop = await page.evaluate(() => document.querySelector('.sidebar').scrollTop);
    assertTrue('桌面：側欄可以自己捲動（scrollTop > 0）', sideTop > 0);
    assertTrue('桌面：側欄捲動時日期區位置與高度不變', scrolled.gridTop === after.gridTop && scrolled.gridH === after.gridH);
    await ctx.close();
  }

  // ── 窄版（上下堆疊）──
  {
    const { ctx, page } = await openWeekly(browser, { width: 390, height: 780 });
    const before = await measure(page);
    await stuffSidebar(page);
    const after = await measure(page);
    assertTrue('窄版：側欄塞滿內容後，日期區高度不變', after.gridH === before.gridH);
    assertTrue('窄版：側欄高度有上限（不超過視窗高度）', after.sideH <= after.vh);
    assertTrue('窄版：側欄內容比側欄高（自己捲動）', after.sideScroll > after.sideClient);
    assertTrue('窄版：側欄 overflow-y 是 auto／scroll', ['auto', 'scroll'].includes(after.overflowY));
    await ctx.close();
  }

  await browser.close();
  server.close();
  console.log(`\n${passed}/${total} 通過`);
  process.exit(passed === total ? 0 : 1);
})().catch(e => { console.error(e); process.exit(1); });
