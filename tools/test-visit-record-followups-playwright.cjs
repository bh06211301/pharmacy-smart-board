// 2026-12-08：field-v2.html「記錄拜訪」畫面顯示該店待追蹤＋勾選結案的瀏覽器實測。
// 全程用 page.route 擋下所有打到 Worker 的請求自己回假資料，不打正式環境、不連 wrangler dev，
// 純粹驗證 field-v2.html 本身的渲染/點擊/confirm 視窗邏輯（跟 test-shelf-expiry-confirm-ui-playwright.cjs
// 同一套做法）。
// 用 .cjs 是因為本機沒有本地安裝 playwright、只有 npx 快取裡那份，要帶 NODE_PATH 指到那個快取目錄：
// 執行：NODE_PATH="<npx 快取的 node_modules>" node tools/test-visit-record-followups-playwright.cjs
const { chromium } = require('playwright');
const http = require('node:http');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 3179; // 跟 3177/3178 錯開，避免同時跑互相搶 port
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
const VISIT_WORKER_HOST = 'https://weathered-hall-88a0.bh06211301.workers.dev';

let total = 0, passed = 0;
function assertTrue(name, cond) {
  total++;
  if (cond) { passed++; console.log(`✓ ${name}`); }
  else console.error(`✗ ${name}`);
}

const FOLLOWUPS_3 = [
  { followupId: 'F1', item: '帶新品試用包', storeId: 'S1' },
  { followupId: 'F2', item: '客人反映缺貨', storeId: 'S1' },
  { followupId: 'F3', item: '問問看要不要續約', storeId: 'S1' },
];

async function main() {
  const server = await startServer();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });

    // 控制 /api/followups POST 的成功/失敗，用全域狀態讓測試情境可以切換。
    let followupPostShouldFail = false; // true 時下一次（含）起的 /api/followups POST 都回失敗
    let followupPostCalls = [];
    let addVisitShouldFail = false;
    let currentFollowups = FOLLOWUPS_3;

    await page.route('**/*', async (route) => {
      const req = route.request();
      const url = req.url();
      if (!url.startsWith(WORKER_HOST) && !url.startsWith(VISIT_WORKER_HOST)) return route.continue();

      if (req.method() === 'POST' && url.includes('/api/followups')) {
        const body = JSON.parse(req.postData() || '{}');
        followupPostCalls.push(body);
        if (followupPostShouldFail) {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, error: '模擬網路失敗' }) });
        }
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, success: true }) });
      }
      if (req.method() === 'POST' && url.includes('/add-visit')) {
        if (addVisitShouldFail) {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: false, error: '模擬存檔失敗' }) });
        }
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, visitId: 'V-TEST' }) });
      }
      if (req.method() === 'POST' && url.includes('/api/today-plan/row')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, row: { 狀態: '完成' } }) });
      }
      if (req.method() === 'POST') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, success: true }) });
      }
      if (url.includes('/api/store')) {
        return route.fulfill({
          status: 200, contentType: 'application/json',
          body: JSON.stringify({ ok: true, followups: currentFollowups, tiering: {}, rules: [] }),
        });
      }
      if (url.includes('/visits/')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ visits: [] }) });
      }
      if (url.includes('/api/today-plan')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, rows: [], savedDepartMin: null }) });
      }
      if (url.includes('/api/plan')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, todayPlanRows: [], todayPlanRemovedIds: [], recommended: [], anchors: [], savedDepartMin: null }) });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, pharmacies: [], ids: [], todos: [], followups: [] }) });
    });

    const dialogMessages = [];
    let nextDialogAction = 'accept';
    page.on('dialog', async (d) => {
      dialogMessages.push(d.message());
      if (nextDialogAction === 'accept') await d.accept();
      else await d.dismiss();
    });

    // 不帶 ?test=1：這支測試用 page.route 把所有打到 WORKER_HOST/VISIT_WORKER_HOST 的請求全部
    // 攔截自己回假資料（見上面的 route handler），本來就不會有任何請求真的離開這台機器，已經
    // 滿足「唯讀/mock」的安全要求；IS_TEST_MODE=true 反而會讓 fv2SubmitFollowupActions_ 直接
    // 跳過送出（見 field-v2.html 的 IS_TEST_MODE 分支），測不到真正的送出/失敗/重試邏輯。
    await page.goto(`http://localhost:${PORT}/field-v2.html`);
    await page.waitForTimeout(400);
    const laterBtn = page.locator('button[data-act="later"]');
    if (await laterBtn.count()) await laterBtn.click();

    // 灌一家店＋一筆今日行程，直接呼叫 fv2DoRecord_ 進記錄拜訪畫面（跳過到店流程，這支測試
    // 只關心記錄拜訪畫面本身的待追蹤區塊）。
    async function openRecordScreen(storeId, followups) {
      currentFollowups = followups;
      await page.evaluate(({ storeId, followups }) => {
        FV2.pharmacies = [{ id: storeId, name: '甲藥局', owner: '我' }];
        FV2.todayRows = [{ storeId, name: '甲藥局', status: '已到', purposes: ['例行拜訪'], types: [] }];
        FV2.currentFollowups = followups;
        FV2.currentDetail = { id: storeId, followups };
        fv2DoRecord_(storeId);
      }, { storeId, followups });
      await page.waitForTimeout(150);
    }

    // fv2Toast_ 的 #fv2-toast 是 position:fixed、opacity 淡出後仍留在 DOM（既有行為，跟這次
    // 待追蹤功能無關），固定座標跟 record-customer-save 按鈕重疊時會一直擋住點擊。這支測試在
    // 同一個畫面連續存檔多次，先清掉上一次的 toast 再點，不是在驗證 toast 本身的行為。
    async function clickSave(p) {
      await p.evaluate(() => { const t = document.getElementById('fv2-toast'); if (t) t.remove(); });
      await p.click('#record-customer-save');
    }

    // ---- 情境：0 項待追蹤 ----
    await openRecordScreen('S1', []);
    assertTrue('0 項待追蹤時，整個待追蹤區塊是隱藏的', await page.locator('#record-customer-followups-wrap').isHidden());

    // ---- 情境：1 項待追蹤 ----
    await openRecordScreen('S1', [FOLLOWUPS_3[0]]);
    assertTrue('1 項待追蹤時，區塊顯示', await page.locator('#record-customer-followups-wrap').isHidden().then(h => !h));
    const cardCount1 = await page.locator('#record-customer-followups [data-followup-card]').count();
    assertTrue('渲染出 1 張待追蹤卡', cardCount1 === 1);
    assertTrue('卡片上有兩個獨立勾選：已處理／不做了', await page.locator('[data-followup-card] .followup-done-checkbox').count() === 1
      && await page.locator('[data-followup-card] .followup-cancel-checkbox').count() === 1);

    // ---- 情境：多項待追蹤 ----
    await openRecordScreen('S1', FOLLOWUPS_3);
    const cardCount3 = await page.locator('#record-customer-followups [data-followup-card]').count();
    assertTrue('渲染出 3 張待追蹤卡', cardCount3 === 3);

    // ---- 情境：互斥——勾「已處理」會自動取消「不做了」，反之亦然 ----
    const firstCard = page.locator('[data-followup-card]').first();
    await firstCard.locator('.followup-done-checkbox').check();
    await firstCard.locator('.followup-cancel-checkbox').check();
    const mutexState = await firstCard.evaluate(card => ({
      done: card.querySelector('.followup-done-checkbox').checked,
      cancel: card.querySelector('.followup-cancel-checkbox').checked,
    }));
    assertTrue('勾了不做了之後，已處理自動取消勾選（互斥）', mutexState.done === false && mutexState.cancel === true);
    assertTrue('勾了任一個之後，次要選項（部分完成/改期）區塊被隱藏', await firstCard.locator('.followup-secondary').isHidden());
    await firstCard.locator('.followup-cancel-checkbox').uncheck();
    assertTrue('取消勾選後，次要選項區塊重新顯示', await firstCard.locator('.followup-secondary').isHidden().then(h => !h));

    // ---- 情境：全不勾送出 → 不出現確認視窗，/api/followups 不會被打（三筆都沒變化）----
    followupPostCalls = [];
    dialogMessages.length = 0;
    await page.fill('#record-customer-content', '今天正常巡視');
    await clickSave(page);
    await page.waitForTimeout(300);
    assertTrue('全不勾送出：沒有跳出確認視窗', dialogMessages.length === 0);
    assertTrue('全不勾送出：沒有任何 /api/followups 的異動請求被送出', followupPostCalls.length === 0);
    assertTrue('全不勾送出：拜訪紀錄照常存成功（回首頁）', await page.locator('[data-screen="1-home"]').evaluate(el => el.classList.contains('active')));

    // ---- 情境：部分勾選送出（1 項已處理、1 項不做了、1 項改期）並確認結案 ----
    await openRecordScreen('S1', FOLLOWUPS_3);
    const cards = page.locator('[data-followup-card]');
    await cards.nth(0).locator('.followup-done-checkbox').check(); // F1 完成
    await cards.nth(1).locator('.followup-cancel-checkbox').check(); // F2 取消
    await cards.nth(2).locator('[data-followup-secondary] .chip[data-value="reschedule"]').click(); // F3 改期（下次經過，預設）
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'visit-record-followups-checked.png') });
    followupPostCalls = [];
    dialogMessages.length = 0;
    nextDialogAction = 'accept';
    await clickSave(page);
    await page.waitForTimeout(300);
    assertTrue('有勾選時，送出前跳出確認視窗', dialogMessages.length === 1);
    assertTrue('確認視窗文字分開列出完成/取消', /完成：帶新品試用包/.test(dialogMessages[0]) && /取消：客人反映缺貨/.test(dialogMessages[0]));
    assertTrue('確認視窗文字也列出會改期的項目（不計入結案項數）', /另外 1 項會改期／改內容：問問看要不要續約/.test(dialogMessages[0]));
    assertTrue('確認後，三筆待追蹤異動（完成/取消/改期）都送出了', followupPostCalls.length === 3);
    const resolveCalls = followupPostCalls.filter(b => b.resolve);
    assertTrue('其中 1 筆是完成（resolvedFrom 不是「取消」）', resolveCalls.filter(b => b.resolvedFrom !== '取消').length === 1);
    assertTrue('其中 1 筆是取消（resolvedFrom 是「取消」）', resolveCalls.filter(b => b.resolvedFrom === '取消').length === 1);
    assertTrue('其中 1 筆是改期（action:update）', followupPostCalls.filter(b => b.action === 'update').length === 1);

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'visit-record-followups-confirm.png') });

    // ---- 情境：按確認視窗的「取消」→ 結案項目被跳過，但改期項目照常送出 ----
    await openRecordScreen('S1', FOLLOWUPS_3);
    await cards.nth(0).locator('.followup-done-checkbox').check();
    await cards.nth(2).locator('[data-followup-secondary] .chip[data-value="reschedule"]').click();
    followupPostCalls = [];
    dialogMessages.length = 0;
    nextDialogAction = 'dismiss';
    await clickSave(page);
    await page.waitForTimeout(300);
    assertTrue('按取消確認視窗後，結案（完成）請求沒有送出', followupPostCalls.filter(b => b.resolve).length === 0);
    assertTrue('按取消確認視窗後，改期請求仍照常送出（互不影響）', followupPostCalls.filter(b => b.action === 'update').length === 1);

    // ---- 情境：結案失敗 → 獨立重試鈕可見，紀錄本身仍視為存成功 ----
    await openRecordScreen('S1', FOLLOWUPS_3);
    await cards.nth(0).locator('.followup-done-checkbox').check();
    followupPostShouldFail = true;
    followupPostCalls = [];
    nextDialogAction = 'accept';
    await clickSave(page);
    await page.waitForTimeout(300);
    assertTrue('結案失敗時，留在記錄拜訪畫面（不會自動跳回首頁）', await page.locator('[data-screen="3-record-customer"]').evaluate(el => el.classList.contains('active')));
    assertTrue('結案失敗時，失敗面板顯示，且有獨立重試鈕', await page.locator('#record-customer-followup-failed-wrap').isHidden().then(h => !h));
    const failedText = await page.locator('#record-customer-followup-failed-text').textContent();
    assertTrue('失敗面板文字含項目內容與失敗原因', failedText.includes('帶新品試用包') && failedText.includes('結案失敗'));

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'visit-record-followups-failed.png') });

    // 重試：這次讓 /api/followups 成功
    followupPostShouldFail = false;
    await page.click('#record-customer-followup-failed-retry');
    await page.waitForTimeout(300);
    assertTrue('重試成功後，失敗面板收起', await page.locator('#record-customer-followup-failed-wrap').isHidden());

    // ---- 情境：紀錄存檔成功，但待追蹤結案失敗（兩者互不影響，畫面上都看得出來）----
    await openRecordScreen('S1', FOLLOWUPS_3);
    await cards.nth(0).locator('.followup-done-checkbox').check();
    followupPostShouldFail = true;
    addVisitShouldFail = false;
    await clickSave(page);
    await page.waitForTimeout(300);
    const toastAfterPartialFail = await page.locator('#fv2-toast').textContent().catch(() => '');
    assertTrue('紀錄存成功但結案失敗：toast 有提到已儲存', toastAfterPartialFail.includes('已儲存'));
    assertTrue('紀錄存成功但結案失敗：仍停在這頁，失敗面板可見（紀錄本身已經存了，不會因為結案失敗而重問一次要不要存）',
      await page.locator('#record-customer-followup-failed-wrap').isHidden().then(h => !h));
    followupPostShouldFail = false;

    // ---- 情境：離線（/add-visit 本身失敗）----
    await openRecordScreen('S1', []);
    addVisitShouldFail = true;
    await page.fill('#record-customer-content', '離線情境測試');
    await clickSave(page);
    await page.waitForTimeout(300);
    assertTrue('拜訪紀錄存檔失敗（離線/模擬失敗）：留在畫面上，提示重試，不清空已填內容', await page.locator('#record-customer-content').inputValue() === '離線情境測試');
    addVisitShouldFail = false;

    console.log(`\n${passed}/${total} passed`);
    if (passed !== total) process.exitCode = 1;
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch(e => { console.error(e); process.exit(1); });
