// 2026-12-11（分支 feature/shelf-expiry-replace-flag）：店端效期手動輸入面板新增「該換貨」
// 切換——使用者看到的效期不一定是最新一批，記錄完這個值之外可以額外標記「該換貨」，隨整批
// 確認一起送出。沿用 test-shelf-expiry-confirm-ui-playwright.cjs 同一套 harness（page.route
// 擋掉正式 Worker，純驗證 field-v2.html 本身）；獨立開一支新測試檔，不擴充那支既有的大型
// 情境測試，避免改動它既有的序列狀態。
// 執行：NODE_PATH="<npx 快取的 node_modules>" node tools/test-shelf-expiry-replace-flag-playwright.cjs
const { chromium } = require('playwright');
const http = require('node:http');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 3179; // 跟 3177/3178（既有兩支相關 playwright 測試）錯開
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

async function main() {
  const server = await startServer();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });

    const shelfExpiryPostBodies = []; // 記錄每一次 POST /shelf-expiry 的 body，驗證送出 payload 內容

    await page.route(`${WORKER_HOST}/**`, async (route) => {
      const req = route.request();
      const url = req.url();
      if (req.method() === 'POST' && url.includes('/shelf-expiry')) {
        shelfExpiryPostBodies.push(JSON.parse(req.postData() || '{}'));
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
      }
      if (req.method() === 'POST') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, row: {} }) });
      }
      if (url.includes('/pharmacy-profile')) {
        return route.fulfill({
          status: 200, contentType: 'application/json',
          body: JSON.stringify({ orders: [{ productId: 'P1', orderDate: '2026-11-01' }, { productId: 'P2', orderDate: '2026-11-01' }], returns: [] }),
        });
      }
      if (url.includes('/shelf-expiry')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ records: [] }) });
      }
      if (url.includes('/product-catalog')) {
        return route.fulfill({
          status: 200, contentType: 'application/json',
          body: JSON.stringify({ products: [
            { productId: 'P1', productName: '測試產品A', feature: '10粒裝' },
            { productId: 'P2', productName: '測試產品B', feature: '20粒裝' },
          ] }),
        });
      }
      if (url.includes('/expiry-bank')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ batches: [] }) });
      }
      if (url.includes('/return-barcodes')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ pairs: [] }) });
      }
      if (url.includes('/api/today-plan')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, rows: [], savedDepartMin: null }) });
      }
      if (url.includes('/api/plan')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, todayPlanRows: [], todayPlanRemovedIds: [], recommended: [], anchors: [], savedDepartMin: null }) });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, pharmacies: [], ids: [], todos: [], followups: [] }) });
    });

    page.on('dialog', async (d) => { await d.dismiss(); });

    await page.goto(`http://localhost:${PORT}/field-v2.html?test=1`);
    await page.waitForTimeout(400);

    const laterBtn = page.locator('button[data-act="later"]');
    if (await laterBtn.count()) await laterBtn.click();

    await page.evaluate(() => {
      FV2.pharmacies = [{ id: 'S1', name: '甲藥局' }];
      fv2OpenShelfExpiry_('S1');
    });
    await page.waitForTimeout(500);

    // ---- 情境1：打開手動輸入面板，「該換貨」預設關 ----
    await page.click('[data-manual-expiry="P1"]');
    await page.waitForTimeout(100);
    const initialReplaceChecked = await page.locator('#shelf-expiry-manual-replace').isChecked();
    assertTrue('手動面板打開時，「該換貨」切換預設是關的', initialReplaceChecked === false);

    // ---- 情境2：勾選「該換貨」＋填備註＋選效期，記錄後進 pending，顯示文字要帶「該換貨」 ----
    await page.check('#shelf-expiry-manual-replace');
    // 備註輸入框收在 <details class="fixed-info"><summary>更多</summary> 底下，預設收合，
    // 要先展開才能填值（跟「該換貨」切換獨立，不受收合狀態影響的是切換本身，只有備註欄位要展開）。
    await page.locator('#shelf-expiry-manual-note').locator('xpath=ancestor::details[1]/summary').click();
    await page.fill('#shelf-expiry-manual-note', '瓶身有點變形');
    await page.click('#shelf-expiry-manual-year-chips .chip:first-child');
    await page.click('#shelf-expiry-manual-month-chips .chip:first-child');
    await page.waitForTimeout(50);
    await page.click('#shelf-expiry-manual-confirm-btn');
    await page.waitForTimeout(100);

    const pendingBtnText = await page.locator('[data-cancel-pending="P1"]').textContent();
    assertTrue('已確認（未送出）按鈕文字帶「該換貨」提示', pendingBtnText.includes('該換貨'));

    // ---- 情境3：重新整理還原——replaceFlag 要跟著 localStorage 草稿一起還原 ----
    await page.reload();
    await page.waitForTimeout(500);
    const laterBtn2 = page.locator('button[data-act="later"]');
    if (await laterBtn2.count()) await laterBtn2.click();
    await page.evaluate(() => {
      FV2.pharmacies = [{ id: 'S1', name: '甲藥局' }];
      fv2OpenShelfExpiry_('S1');
    });
    await page.waitForTimeout(500);
    const pendingBtnTextAfterReload = await page.locator('[data-cancel-pending="P1"]').textContent();
    assertTrue('重新整理後，草稿還原的「已確認」項目仍帶「該換貨」提示', pendingBtnTextAfterReload.includes('該換貨'));
    const restoredReplaceFlag = await page.evaluate(() => {
      const list = JSON.parse(localStorage.getItem(fv2PendingStorageKey_('S1', (new Date()).toISOString().slice(0, 10))) || '[]');
      const entry = list.find(e => e.productId === 'P1');
      return entry ? entry.replaceFlag : null;
    });
    assertTrue('localStorage 草稿本身存著 replaceFlag:true（不是只有畫面文字巧合顯示）', restoredReplaceFlag === true);

    // ---- 情境4：整批送出——payload 的備註要編碼成「[該換貨] 瓶身有點變形」，不是另開新欄位 ----
    await page.click('#shelf-expiry-submit-btn');
    await page.waitForTimeout(300);
    const sentPayload = shelfExpiryPostBodies.find(b => b.productId === 'P1');
    assertTrue('送出的 payload 確實有這一筆（productId=P1）', !!sentPayload);
    assertTrue('payload.note 是編碼後的字串「[該換貨] 瓶身有點變形」', !!sentPayload && sentPayload.note === '[該換貨] 瓶身有點變形');
    assertTrue('payload.expiryYearMonth 是使用者選的效期值，不受該換貨影響', !!sentPayload && /^\d{2}\/\d{2}$/.test(sentPayload.expiryYearMonth));
    assertTrue('payload 沒有多出一個獨立的換貨欄位（沒改 schema，確認沒有 replaceFlag/該換貨 鍵混進去）',
      !!sentPayload && sentPayload.replaceFlag === undefined && sentPayload['該換貨'] === undefined);

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'shelf-expiry-replace-flag.png') });

    // ---- 情境5：不勾該換貨、也沒填備註 → payload.note 應該是空字串，不會莫名其妙帶標記 ----
    await page.click('[data-manual-expiry="P2"]');
    await page.waitForTimeout(100);
    await page.click('#shelf-expiry-manual-year-chips .chip:first-child');
    await page.click('#shelf-expiry-manual-month-chips .chip:nth-child(6)');
    await page.waitForTimeout(50);
    await page.click('#shelf-expiry-manual-confirm-btn');
    await page.waitForTimeout(100);
    await page.click('#shelf-expiry-submit-btn');
    await page.waitForTimeout(300);
    const sentPayloadP2 = shelfExpiryPostBodies.find(b => b.productId === 'P2');
    assertTrue('沒勾該換貨、沒填備註時，payload.note 是空字串', !!sentPayloadP2 && sentPayloadP2.note === '');

  } finally {
    await browser.close();
    server.close();
  }

  console.log(`\n共 ${total} 筆斷言，通過 ${passed} 項`);
  console.log(passed === total ? '全部通過' : '有測試沒過！');
  process.exit(passed === total ? 0 : 1);
}

main();
