// 2026-12-09：首頁進度條「填色寬度為 0」修正（P2），瀏覽器實測，iPhone 尺寸 390×844。
// 跟 tools/test-home-row-remove-x-playwright.cjs 同一套慣例：page.route 擋下 WORKER host
// 自己回假資料，不打正式環境、不連 wrangler dev。
// 關鍵：只檢查 el.style.width 字串無法抓到這個 bug（JS 本來就有正確寫入 style.width），
// 一定要用 getBoundingClientRect()/getComputedStyle() 量「實際算出來的像素寬度」。
// 執行：NODE_PATH="<本機 playwright 安裝>" node tools/test-home-progress-fill-playwright.cjs
const { chromium } = require('playwright');
const http = require('node:http');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 3180;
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

let total = 0, passed = 0;
function assertTrue(name, cond) {
  total++;
  if (cond) { passed++; console.log(`✓ ${name}`); }
  else console.error(`✗ ${name}`);
}

// 7 站，1 站「完成」，其餘「待去」——跟查證報告 P2 重現時同一組假資料（1/7 已處理）
const todayRows = [
  { storeId: 's1', name: '店1', status: '完成', seq: 1, purposes: ['送貨'] },
  { storeId: 's2', name: '店2', status: '待去', seq: 2, arrival: '14:00' },
  { storeId: 's3', name: '店3', status: '待去', seq: 3, arrival: '14:30' },
  { storeId: 's4', name: '店4', status: '待去', seq: 4, arrival: '15:00' },
  { storeId: 's5', name: '店5', status: '待去', seq: 5, arrival: '15:30' },
  { storeId: 's6', name: '店6', status: '待去', seq: 6, arrival: '16:00' },
  { storeId: 's7', name: '店7', status: '待去', seq: 7, arrival: '16:30' },
];

async function main() {
  const server = await startServer();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.route(`${WORKER_HOST}/**`, async (route) => {
      const url = route.request().url();
      if (route.request().method() === 'POST') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, row: {} }) });
      if (url.includes('/api/today-plan')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, rows: todayRows, savedDepartMin: 8 * 60 }) });
      if (url.includes('/pharmacies')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ pharmacies: [] }) });
      if (url.includes('/api/plan')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, recommended: [], todayPlanRemovedIds: [], savedDepartMin: 8 * 60 }) });
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, ids: [], todos: [], followups: [] }) });
    });
    page.on('dialog', async (d) => { await d.dismiss(); });

    await page.goto(`http://localhost:${PORT}/field-v2.html?test=1`);
    await page.waitForTimeout(600);
    const laterBtn = page.locator('button[data-act="later"]');
    if (await laterBtn.count()) await laterBtn.click();
    await page.waitForTimeout(300);

    const text = await page.locator('#home-progress-text').textContent();
    assertTrue('進度文字正確顯示「1 / 7 站已處理」', text.includes('1 / 7'));

    const box = await page.locator('#home-progress-fill').evaluate((el) => {
      const track = el.parentElement;
      const elRect = el.getBoundingClientRect();
      const trackRect = track.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return { elRectWidth: elRect.width, trackRectWidth: trackRect.width, cssDisplay: cs.display, styleWidthPct: parseFloat(el.style.width) };
    });
    console.log('量測結果：', JSON.stringify(box));
    assertTrue('修正後 .progress-fill 的 computed display 不是 inline（inline 會讓 width 被忽略）', box.cssDisplay !== 'inline');
    assertTrue('修正後 getBoundingClientRect().width > 0（不是只有 style.width 字串對，實際畫面真的有填色）', box.elRectWidth > 0);
    const expectedWidth = box.trackRectWidth * (box.styleWidthPct / 100);
    assertTrue(
      `填色實際寬度 ${box.elRectWidth.toFixed(1)}px 約等於軌道寬度 × ${box.styleWidthPct}%（預期 ${expectedWidth.toFixed(1)}px，誤差 <1.5px）`,
      Math.abs(box.elRectWidth - expectedWidth) < 1.5
    );

    // ---- 確認 #shelf-expiry-progress-fill（同一個 class，另一個畫面）不受影響：本來就是 <div>，
    // display:block 對它是 no-op，量出來應該維持原本行為（有寬度就是有寬度，不會變成 0 或爆版）。
    const shelfTag = await page.evaluate(() => {
      const el = document.getElementById('shelf-expiry-progress-fill');
      return el ? el.tagName : null;
    });
    assertTrue('#shelf-expiry-progress-fill 仍是 <div>（修正只動 CSS，沒有動到這個畫面的 HTML）', shelfTag === 'DIV');
    const shelfDisplay = await page.evaluate(() => {
      const el = document.getElementById('shelf-expiry-progress-fill');
      return el ? getComputedStyle(el).display : null;
    });
    assertTrue('#shelf-expiry-progress-fill 的 computed display 仍是 block（div 預設值，沒有被改壞）', shelfDisplay === 'block');

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'home-progress-fill-after-fix.png') });
  } finally {
    await browser.close();
    server.close();
  }

  console.log(`\n共 ${total} 筆斷言，通過 ${passed} 項`);
  console.log(passed === total ? '全部通過' : '有測試沒過！');
  process.exit(passed === total ? 0 : 1);
}

main();
