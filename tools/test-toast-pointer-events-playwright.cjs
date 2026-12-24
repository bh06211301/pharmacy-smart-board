// 2026-12-08：fv2Toast_／fv2ToastUndo_ 淡出後仍擋住底下點擊的修法驗證（根因：opacity 淡出
// 沒有同步關掉 pointer-events，固定定位的 toast div 永遠留在 DOM、永遠佔著同一個螢幕位置）。
// 全程不連真正的 Worker，純粹驗證 field-v2.html 本身的 DOM/樣式行為。
// 執行：NODE_PATH="<npx 快取的 node_modules>" node tools/test-toast-pointer-events-playwright.cjs
const { chromium } = require('playwright');
const http = require('node:http');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 3180;
const MIME_ = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
function startServer() {
  const server = http.createServer((req, res) => {
    const file = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
    try {
      const body = readFileSync(file);
      const ext = path.extname(file);
      res.writeHead(200, { 'Content-Type': MIME_[ext] || 'application/octet-stream' });
      res.end(body);
    } catch { res.writeHead(404); res.end('not found'); }
  });
  return new Promise(resolve => server.listen(PORT, () => resolve(server)));
}

let total = 0, passed = 0;
function assertTrue(name, cond) {
  total++;
  if (cond) { passed++; console.log(`✓ ${name}`); }
  else console.error(`✗ ${name}`);
}

async function main() {
  const server = await startServer();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.route('**/*', route => {
      const url = route.request().url();
      if (url.startsWith('https://still-meadow') || url.startsWith('https://weathered-hall')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, pharmacies: [], ids: [], todos: [], followups: [], rows: [] }) });
      }
      return route.continue();
    });
    await page.goto(`http://localhost:${PORT}/field-v2.html`);
    await page.waitForTimeout(300);
    const laterBtn = page.locator('button[data-act="later"]');
    if (await laterBtn.count()) await laterBtn.click();

    // ---- fv2Toast_：顯示中擋得住（預期行為，不是 bug），淡出後要能點到底下 ----
    await page.evaluate(() => fv2Toast_('測試提示'));
    const duringShow = await page.evaluate(() => {
      const el = document.getElementById('fv2-toast');
      const r = el.getBoundingClientRect();
      return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === el;
    });
    assertTrue('toast 顯示期間，該座標點擊會命中 toast 本身（預期如此，不是 bug）', duringShow === true);

    // 等淡出真的結束，再確認同一位置點擊能穿透到底下元素。
    // 2026-12-25 修：原本固定等 2800ms，剛好等於「2600ms 後開始淡出＋0.2s transition」，沒有餘裕，
    // 常在動畫最後一格讀到 2e-8 這種還沒歸零的 opacity。改成等 opacity 到 0；5 秒內沒淡完就放行，
    // 由下面的斷言判定失敗（不是略過）。
    await page.waitForFunction(() => getComputedStyle(document.getElementById('fv2-toast')).opacity === '0',
      null, { timeout: 5000 }).catch(() => {});
    const afterFade = await page.evaluate(() => {
      const el = document.getElementById('fv2-toast');
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return { opacity: getComputedStyle(el).opacity, pointerEvents: getComputedStyle(el).pointerEvents, hitIsToast: hit === el };
    });
    assertTrue('淡出後 opacity 確實變 0', afterFade.opacity === '0');
    assertTrue('淡出後 pointer-events 變 none（這次的修法）', afterFade.pointerEvents === 'none');
    assertTrue('淡出後同一位置點擊不再命中 toast（可以點到底下元素）', afterFade.hitIsToast === false);

    // ---- 實際驗證：記錄拜訪畫面，toast 蓋住儲存按鈕時淡出後仍可按 ----
    await page.evaluate(() => {
      FV2.pharmacies = [{ id: 'S1', name: '甲藥局', owner: '我' }];
      FV2.todayRows = [{ storeId: 'S1', name: '甲藥局', status: '已到', purposes: ['例行拜訪'], types: [] }];
      FV2.currentFollowups = [];
      fv2DoRecord_('S1');
      fv2Toast_('已儲存'); // 模擬存檔後蓋住按鈕的情境（截圖裡看到的那個）
    });
    await page.waitForTimeout(2800);
    let saveClicked = false;
    page.once('console', () => {}); // no-op，避免未使用變數警告工具誤判
    await page.locator('#record-customer-save').click({ timeout: 5000 }).then(() => { saveClicked = true; }).catch(() => {});
    assertTrue('toast 淡出後，被蓋住過的儲存按鈕可以正常點擊（不再卡住）', saveClicked === true);

    // ---- fv2ToastUndo_：顯示期間還原按鈕仍可點（確認沒有被這次修改破壞）----
    let undoClicked = false;
    await page.evaluate(() => { window.__undoCalled = false; fv2ToastUndo_('已移除某一站', async () => { window.__undoCalled = true; }); });
    await page.waitForTimeout(100);
    await page.locator('#fv2-toast-undo button').click({ timeout: 3000 }).then(() => { undoClicked = true; }).catch(() => {});
    await page.waitForTimeout(100);
    const undoCalled = await page.evaluate(() => window.__undoCalled);
    assertTrue('還原提示條顯示期間，還原按鈕可以點擊', undoClicked === true);
    assertTrue('還原按鈕點擊後，傳入的 onUndo callback 真的被呼叫', undoCalled === true);

    console.log(`\n${passed}/${total} passed`);
    if (passed !== total) process.exitCode = 1;
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch(e => { console.error(e); process.exit(1); });
