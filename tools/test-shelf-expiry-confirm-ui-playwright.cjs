// 2026-12-07（分支 feature/shelf-expiry-confirm-ui，rebase 後驗證）：店端效期「整批確認／整批
// 送出」瀏覽器實測。全程用 page.route 擋下打到正式 Worker（still-meadow）的請求自己回假資料，
// 不打正式環境、不連 wrangler dev，純粹驗證 field-v2.html 本身的渲染/點擊/localStorage 邏輯。
// 用 .cjs（CommonJS require）是因為本機沒有本地安裝 playwright、只有 npx 快取裡那份，ESM
// import 不吃 NODE_PATH，CJS require 吃，所以用這個殼執行時要帶 NODE_PATH 指到那個快取目錄：
// 執行：NODE_PATH="<npx 快取的 node_modules>" node tools/test-shelf-expiry-confirm-ui-playwright.cjs
const { chromium } = require('playwright');
const http = require('node:http');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 3178; // 跟 test-home-row-remove-x-playwright.cjs 的 3177 錯開，避免同時跑互相搶 port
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

    // 送出失敗/重試情境用的開關：第一次 POST /shelf-expiry 故意回失敗，之後都回成功——
    // 用來驗證「送出失敗重試」跟「離線」（fetch 被擋＝等同離線）兩種情境共用同一條錯誤路徑
    // （fv2ShelfExpirySubmitPayload_ 的 try/catch）。
    let shelfExpiryPostCount = 0;
    let forcePostFailureTimes = 0; // 接下來 N 次 POST /shelf-expiry 要失敗
    let abortPostInstead = false; // true 時用 route.abort() 模擬真的離線（fetch 直接 reject）

    await page.route(`${WORKER_HOST}/**`, async (route) => {
      const req = route.request();
      const url = req.url();
      if (req.method() === 'POST' && url.includes('/shelf-expiry')) {
        shelfExpiryPostCount++;
        if (forcePostFailureTimes > 0) {
          forcePostFailureTimes--;
          if (abortPostInstead) return route.abort('failed');
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, error: '模擬寫入失敗' }) });
        }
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

    page.on('dialog', async (d) => {
      // 這支測試會主動觸發「離開提醒」的 confirm()，用全域旗標記住要接受還是取消，不是
      // 一律 dismiss（跟 test-home-row-remove-x-playwright.cjs 不同，那支測試預期完全不出現
      // confirm，這支測試的「離開提醒」情境本來就預期會跳出來）。
      if (global.__nextDialogAction === 'accept') await d.accept();
      else await d.dismiss();
      global.__lastDialogMessage = d.message();
    });

    await page.goto(`http://localhost:${PORT}/field-v2.html?test=1`);
    await page.waitForTimeout(400);

    const laterBtn = page.locator('button[data-act="later"]');
    if (await laterBtn.count()) await laterBtn.click();

    // 灌一家店，直接呼叫 fv2OpenShelfExpiry_ 進店端效期畫面（跳過整個外勤流程，這支測試只
    // 關心店端效期畫面本身）。
    await page.evaluate(() => {
      FV2.pharmacies = [{ id: 'S1', name: '甲藥局' }];
      fv2OpenShelfExpiry_('S1');
    });
    await page.waitForTimeout(500); // 等 fv2RenderShelfExpiryData_ 的 fetch 全部 resolve

    assertTrue('進入店端效期畫面後標題正確', await page.locator('#shelf-expiry-title').textContent().then(t => t.includes('甲藥局')));

    const rowCount = await page.locator('#shelf-expiry-list .shelf-row, #shelf-expiry-list details.card').count();
    assertTrue('主清單至少渲染出 1 筆產品（P1/P2 都在 orders 裡，應該都顯示）', rowCount >= 1);

    // ---- 情境1：只按年份快選 ----
    await page.click('[data-manual-expiry="P1"]');
    await page.waitForTimeout(100);
    assertTrue('手動輸入面板已開啟（非 hidden）', await page.locator('#shelf-expiry-manual-panel').isHidden().then(h => !h));

    await page.click('#shelf-expiry-manual-year-chips .chip:first-child');
    await page.waitForTimeout(50);
    const afterYearOnly = await page.evaluate(() => ({
      yearSelected: document.querySelector('#shelf-expiry-manual-year-chips .chip.selected') != null,
      monthSelected: document.querySelector('#shelf-expiry-manual-month-chips .chip.selected') != null,
      confirmText: document.getElementById('shelf-expiry-manual-confirm').textContent,
      btnDisabled: document.getElementById('shelf-expiry-manual-confirm-btn').disabled,
    }));
    assertTrue('只按年份：年份 chip 有選取視覺回饋', afterYearOnly.yearSelected === true);
    assertTrue('只按年份：月份 chip 沒有被誤選', afterYearOnly.monthSelected === false);
    assertTrue('只按年份：確認文字仍是空的、記錄按鈕仍 disabled（不能只靠年份送出）', afterYearOnly.confirmText === '' && afterYearOnly.btnDisabled === true);

    // ---- 情境2：只按月份快選（重開面板，從乾淨狀態開始，避免延續上面的年份選取）----
    await page.click('#shelf-expiry-manual-cancel');
    await page.waitForTimeout(50);
    await page.click('[data-manual-expiry="P1"]');
    await page.waitForTimeout(100);
    await page.click('#shelf-expiry-manual-month-chips .chip:nth-child(3)'); // 3月
    await page.waitForTimeout(50);
    const afterMonthOnly = await page.evaluate(() => ({
      yearSelected: document.querySelector('#shelf-expiry-manual-year-chips .chip.selected') != null,
      monthSelected: document.querySelector('#shelf-expiry-manual-month-chips .chip.selected') != null,
      confirmText: document.getElementById('shelf-expiry-manual-confirm').textContent,
      btnDisabled: document.getElementById('shelf-expiry-manual-confirm-btn').disabled,
    }));
    assertTrue('只按月份：月份 chip 有選取視覺回饋', afterMonthOnly.monthSelected === true);
    assertTrue('只按月份：年份 chip 沒有被誤選', afterMonthOnly.yearSelected === false);
    assertTrue('只按月份：確認文字仍是空的、記錄按鈕仍 disabled', afterMonthOnly.confirmText === '' && afterMonthOnly.btnDisabled === true);

    // ---- 情境3：年月都選，記錄按鈕變可按，文字顯示正確年月 ----
    await page.click('#shelf-expiry-manual-year-chips .chip:first-child');
    await page.waitForTimeout(50);
    const afterBoth = await page.evaluate(() => ({
      confirmText: document.getElementById('shelf-expiry-manual-confirm').textContent,
      btnDisabled: document.getElementById('shelf-expiry-manual-confirm-btn').disabled,
    }));
    assertTrue('年月都選：確認文字顯示「X 年 3 月（...）」', /年 3 月/.test(afterBoth.confirmText));
    assertTrue('年月都選：記錄按鈕變成可按', afterBoth.btnDisabled === false);

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'shelf-expiry-manual-year-month.png') });

    // 按下「記錄」：應該變成「已確認（未送出）」，面板關閉，底部出現「已記錄：」toast
    await page.click('#shelf-expiry-manual-confirm-btn');
    await page.waitForTimeout(100);
    const afterConfirmP1 = await page.evaluate(() => ({
      panelHidden: document.getElementById('shelf-expiry-manual-panel').hidden,
      pendingBtnText: document.querySelector('[data-cancel-pending="P1"]')?.textContent || null,
      undoText: document.getElementById('shelf-expiry-undo-text').textContent,
      undoBarHidden: document.getElementById('shelf-expiry-undo-bar').hidden,
    }));
    assertTrue('記錄後面板自動關閉', afterConfirmP1.panelHidden === true);
    assertTrue('記錄後該產品顯示「✓ 已確認（未送出）」可取消按鈕', !!afterConfirmP1.pendingBtnText && afterConfirmP1.pendingBtnText.includes('已確認（未送出）'));
    assertTrue('底部出現「已記錄：產品名 年/月」說明文字', afterConfirmP1.undoBarHidden === false && /^已記錄：/.test(afterConfirmP1.undoText) && /\d{4}\s*年\s*\d+\s*月/.test(afterConfirmP1.undoText));

    // ---- 情境4：取消已確認（點已確認按鈕本身，應該要回到未確認狀態，不是送出）----
    await page.click('[data-cancel-pending="P1"]');
    await page.waitForTimeout(100);
    const afterCancelP1 = await page.evaluate(() => ({
      stillPending: document.querySelector('[data-cancel-pending="P1"]') != null,
      manualBtnBack: document.querySelector('[data-manual-expiry="P1"]') != null,
    }));
    assertTrue('取消已確認後，該產品的「已確認」按鈕消失', afterCancelP1.stillPending === false);
    assertTrue('取消已確認後，產品退回可以重新選效期的狀態', afterCancelP1.manualBtnBack === true);

    // ---- 情境5：整批確認／整批送出——P1、P2 都確認，一次送出 ----
    await page.click('[data-manual-expiry="P1"]');
    await page.waitForTimeout(80);
    await page.click('#shelf-expiry-manual-year-chips .chip:first-child');
    await page.click('#shelf-expiry-manual-month-chips .chip:first-child');
    await page.waitForTimeout(50);
    await page.click('#shelf-expiry-manual-confirm-btn');
    await page.waitForTimeout(80);

    await page.click('[data-manual-expiry="P2"]');
    await page.waitForTimeout(80);
    await page.click('#shelf-expiry-manual-year-chips .chip:first-child');
    await page.click('#shelf-expiry-manual-month-chips .chip:nth-child(6)');
    await page.waitForTimeout(50);
    await page.click('#shelf-expiry-manual-confirm-btn');
    await page.waitForTimeout(80);

    const pendingBarText = await page.locator('#shelf-expiry-pending-text').textContent();
    assertTrue('底部「已確認 N 項，尚未送出」條顯示 2 項', pendingBarText.includes('已確認 2 項'));

    await page.click('#shelf-expiry-submit-btn');
    await page.waitForTimeout(300);
    const afterBatchSubmit = await page.evaluate(() => ({
      p1Sent: !!document.querySelector('.shelf-sent-tag'),
      pendingBarHidden: document.getElementById('shelf-expiry-pending-bar').hidden,
    }));
    assertTrue('整批送出成功後，產品顯示「已送出」標籤', afterBatchSubmit.p1Sent === true);
    assertTrue('整批送出成功後，「尚未送出」條收起', afterBatchSubmit.pendingBarHidden === true);

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'shelf-expiry-batch-submit-done.png') });

    // ---- 情境6：送出失敗重試——P1 取消已送出狀態不可行（sent 不能取消），改用新產品流程：
    // 先把下一次 POST 設定成失敗，確認一筆新選擇，整批送出，應該顯示失敗＋可重試按鈕；
    // 再把失敗開關關掉，點重試，應該變成送出成功。此處沒有第三個產品，重用 P1 但 P1 已經
    // sent——改成直接取消 P2 的 sent 不可行一樣，所以退回從「上次」按鈕重新確認 P1（已送出的
    // 產品可以再記一次新的效期，屬於今天第二次動作，不受第一次已送出狀態影響，因為
    // isRecorded 判斷用的是今天有沒有記錄，但這裡圖方便，改直接用程式注入一筆新的 pending）。
    forcePostFailureTimes = 1;
    await page.evaluate(() => {
      fv2ShelfExpiryConfirmPending_('P1', '測試產品A', '27/01', '', '模擬重試情境');
    });
    await page.waitForTimeout(80);
    await page.click('#shelf-expiry-submit-btn');
    await page.waitForTimeout(300);
    const afterFailedSubmit = await page.evaluate(() => {
      const btn = document.querySelector('[data-retry-pending="P1"]');
      return { failedBtnText: btn ? btn.textContent : null };
    });
    assertTrue('送出失敗後顯示「送出失敗：...（點擊重試）」紅色按鈕', !!afterFailedSubmit.failedBtnText && afterFailedSubmit.failedBtnText.includes('送出失敗') && afterFailedSubmit.failedBtnText.includes('點擊重試'));

    // forcePostFailureTimes 已經用掉（归零），這次重試應該會成功
    await page.click('[data-retry-pending="P1"]');
    await page.waitForTimeout(300);
    const afterRetrySuccess = await page.evaluate(() => !!document.querySelector('[data-retry-pending="P1"]'));
    assertTrue('點擊重試後失敗按鈕消失（重試成功，變成已送出）', afterRetrySuccess === false);

    // ---- 情境7：離線（模擬 fetch 直接失敗，不是後端回錯誤 JSON）----
    forcePostFailureTimes = 1;
    abortPostInstead = true;
    await page.evaluate(() => {
      fv2ShelfExpiryConfirmPending_('P1', '測試產品A', '27/02', '', '模擬離線情境');
    });
    await page.waitForTimeout(80);
    await page.click('#shelf-expiry-submit-btn');
    await page.waitForTimeout(300);
    const afterOffline = await page.evaluate(() => {
      const btn = document.querySelector('[data-retry-pending="P1"]');
      return { failedBtnText: btn ? btn.textContent : null };
    });
    assertTrue('離線（fetch 被中斷）時也走到失敗狀態，不是卡住或白畫面', !!afterOffline.failedBtnText && afterOffline.failedBtnText.includes('送出失敗'));
    abortPostInstead = false;
    await page.click('[data-retry-pending="P1"]'); // 收尾：恢復成功，避免殘留 failed 項目影響後面的 reload 測試
    await page.waitForTimeout(300);

    // ---- 情境8：重新整理還原——確認一筆新的 pending（不送出），重新整理頁面，應該還留著 ----
    await page.evaluate(() => {
      fv2ShelfExpiryConfirmPending_('P2', '測試產品B', '27/03', '', '測試重新整理還原');
    });
    await page.waitForTimeout(80);
    const beforeReload = await page.evaluate(() => !!document.querySelector('[data-cancel-pending="P2"]'));
    assertTrue('重新整理前，P2 顯示已確認未送出', beforeReload === true);

    await page.reload();
    await page.waitForTimeout(500);
    const laterBtn2 = page.locator('button[data-act="later"]');
    if (await laterBtn2.count()) await laterBtn2.click();
    await page.evaluate(() => {
      FV2.pharmacies = [{ id: 'S1', name: '甲藥局' }];
      fv2OpenShelfExpiry_('S1');
    });
    await page.waitForTimeout(500);
    const afterReload = await page.evaluate(() => !!document.querySelector('[data-cancel-pending="P2"]'));
    assertTrue('重新整理後，P2 的「已確認未送出」狀態從 localStorage 還原回來', afterReload === true);

    // ---- 情境9：離開提醒——還有未送出項目時按「← 返回」要跳 confirm；取消要留在畫面，
    // 接受才真的離開。----
    global.__nextDialogAction = 'cancel';
    await page.click('#shelf-expiry-back');
    await page.waitForTimeout(100);
    const stillOnShelfScreenAfterCancel = await page.evaluate(() => document.querySelector('.screen.active').dataset.screen === 'shelf-expiry');
    assertTrue('離開提醒：取消離開時，仍停留在店端效期畫面', stillOnShelfScreenAfterCancel === true);
    assertTrue('離開提醒文字有講清楚本機還留著、筆數正確（1項）', /還有 1 項已確認但尚未送出/.test(global.__lastDialogMessage || ''));

    global.__nextDialogAction = 'accept';
    await page.click('#shelf-expiry-back');
    await page.waitForTimeout(100);
    const leftShelfScreenAfterAccept = await page.evaluate(() => document.querySelector('.screen.active').dataset.screen !== 'shelf-expiry');
    assertTrue('離開提醒：接受離開時，畫面真的離開 shelf-expiry', leftShelfScreenAfterAccept === true);

  } finally {
    await browser.close();
    server.close();
  }

  console.log(`\n共 ${total} 筆斷言，通過 ${passed} 項`);
  console.log(passed === total ? '全部通過' : '有測試沒過！');
  process.exit(passed === total ? 0 : 1);
}

main();
