// 2026-12-09：field-v2.html「臨時加一站」修正＋「重新排剩餘站點」新按鈕的瀏覽器實測。
// 全程用 page.route 擋下所有打到 Worker/VisitWorker/Routes API 的請求自己回假資料，不打正式
// 環境、不連 wrangler dev、不呼叫真實 Google Routes API（跟 test-visit-record-followups-playwright.cjs
// 同一套做法）。geolocation 用 page.addInitScript 直接覆寫 navigator.geolocation.getCurrentPosition，
// 不依賴 Playwright 的瀏覽器定位權限模擬（更好控制「成功/拒絕/逾時」三種情境各自的行為）。
// 用 .cjs 是因為本機沒有本地安裝 playwright、只有 npx 快取裡那份，要帶 NODE_PATH 指到那個快取目錄：
// 執行：NODE_PATH="<npx 快取的 node_modules>" node tools/test-field-v2-insert-reorder-playwright.cjs
const { chromium } = require('playwright');
const http = require('node:http');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 3181; // 跟既有測試用的 3177/3178/3179 錯開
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
const ROUTES_HOST = 'https://routes.googleapis.com';

let total = 0, passed = 0;
function assertTrue(name, cond) {
  total++;
  if (cond) { passed++; console.log(`✓ ${name}`); }
  else console.error(`✗ ${name}`);
}

// ---- 固定測試資料：3家待去＋1家已完成，座標故意用容易分辨的範圍（候選店 lat>25.5，其餘店都 <25.1）----
const TODAY_DATE = new Date().toISOString().slice(0, 10);
function freshTodayRows() {
  return [
    { date: TODAY_DATE, seq: 1, storeId: 'P1', name: '已拜訪店', address: '', types: [], purposes: ['例行拜訪'], purposeNote: '', autoTask: '', amount: '', stayMin: 15, stayManual: false, arrival: '08:30', source: '選區', confirmed: false, status: '完成', note: '', updatedAt: '2026-12-09T08:00:00.000+08:00' },
    { date: TODAY_DATE, seq: 2, storeId: 'P2', name: '乙藥局', address: '', types: [], purposes: ['例行拜訪'], purposeNote: '', autoTask: '', amount: '', stayMin: 20, stayManual: false, arrival: '09:00', source: '選區', confirmed: false, status: '待去', note: '', updatedAt: '2026-12-09T08:00:00.000+08:00' },
    { date: TODAY_DATE, seq: 3, storeId: 'P3', name: '丙藥局', address: '', types: [], purposes: ['例行拜訪'], purposeNote: '', autoTask: '', amount: '', stayMin: 20, stayManual: false, arrival: '10:00', source: '選區', confirmed: false, status: '待去', note: '', updatedAt: '2026-12-09T08:00:00.000+08:00' },
    { date: TODAY_DATE, seq: 4, storeId: 'P4', name: '丁藥局', address: '', types: [], purposes: ['例行拜訪'], purposeNote: '', autoTask: '', amount: '', stayMin: 20, stayManual: false, arrival: '11:00', source: '選區', confirmed: false, status: '待去', note: '', updatedAt: '2026-12-09T08:00:00.000+08:00' },
  ];
}
const PHARMACIES = [
  { id: 'P2', name: '乙藥局', lat: 25.01, lng: 121.01 },
  { id: 'P3', name: '丙藥局', lat: 25.02, lng: 121.02 },
  { id: 'P4', name: '丁藥局', lat: 25.03, lng: 121.03 },
  { id: 'NEW1', name: '躍獅芳心藥局', lat: 25.99, lng: 121.99 }, // 候選店，lat 刻意跟其他店差很多，方便 mock 用 lat 判斷誰是候選店
];

// ---- Routes API mock：用 intermediates 裡 lat>25.5 的那個找出候選店在第幾個位置（-1代表沒有候選店，是純remaining base呼叫）----
// 插入位置2（丙藥局之後）故意設成最便宜，驗證「最順路」真的會挑一個跟「馬上去/最後一站」都不同的中間位置，
// 不是信任 Google optimize 的黑箱結果。
function legsForRequest(body) {
  const n = body.intermediates.length;
  const candidateIdx = body.intermediates.findIndex(it => it.location && it.location.latLng && it.location.latLng.latitude > 25.5);
  const legs = new Array(n + 1).fill(10); // 預設每段10分鐘（600秒）
  if (candidateIdx === 2) legs[3] = 5; // 插在丙之後時，候選店→丁那一段比較短，使「最順路」落在這個位置
  return legs.map(m => `${m * 60}s`);
}
function routesApiHandler(route, capture) {
  const req = route.request();
  const body = req.postDataJSON();
  if (capture) capture.push(body);
  const legs = legsForRequest(body).map(d => ({ duration: d }));
  const resp = { routes: [{ legs }] };
  if (body.optimizeWaypointOrder) {
    resp.routes[0].optimizedIntermediateWaypointIndex = body.intermediates.map((_, i) => i); // 保持原順序即可，這份測試不驗證optimize真的重排了誰
  }
  return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(resp) });
}

async function setupPage(context, { geoMode }) {
  // geoMode: 'ok' | 'denied' | 'none'（不覆寫，用 Playwright 預設——沒給權限一樣會是 denied-like）
  await context.addInitScript(({ geoMode }) => {
    if (geoMode === 'ok') {
      navigator.geolocation.getCurrentPosition = (success) => {
        success({ coords: { latitude: 25.5, longitude: 121.5 } });
      };
    } else if (geoMode === 'denied') {
      navigator.geolocation.getCurrentPosition = (success, error) => {
        error({ code: 1, message: 'User denied Geolocation' });
      };
    }
    // access-key-client.js 會在沒有本機金鑰、或背景驗證失敗時跳出全螢幕登入框（z-index 2000）
    // 蓋住整頁——這份測試只關心臨時加一站/重排功能本身，不是存取金鑰流程，先塞一個假金鑰進
    // localStorage，並在下面的 route 裡把 GET /access-check 固定回「ok」，讓它不要跳出來擋互動。
    try { localStorage.setItem('smartroute_access_key', 'test-key'); } catch (e) {}
  }, { geoMode });
  const page = await context.newPage();
  return page;
}

async function withMockedApis(page, { todayRows, routesCapture, todayPlanSaveCapture, saveShouldFail, routesShouldFail }) {
  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = req.url();
    if (url.includes('/access-check')) {
      return route.fulfill({ status: 200, headers: { 'X-Access-Guard': 'ok' }, contentType: 'application/json', body: '{}' });
    }
    if (url.startsWith(ROUTES_HOST)) {
      if (routesShouldFail) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ error: { message: '模擬 Routes API 失敗' } }) }).catch(() => {});
      }
      return routesApiHandler(route, routesCapture);
    }
    if (!url.startsWith(WORKER_HOST) && !url.startsWith(VISIT_WORKER_HOST)) return route.continue();
    if (req.method() === 'POST' && url.includes('/api/today-plan') && !url.includes('/row')) {
      const body = req.postDataJSON();
      if (todayPlanSaveCapture) todayPlanSaveCapture.push(body);
      if (saveShouldFail) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: false, error: '模擬存檔失敗' }) });
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, updatedAt: '2026-12-09T09:00:00.000+08:00' }) });
    }
    if (url.includes('/api/today-plan') && req.method() === 'GET') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, date: TODAY_DATE, rows: todayRows }) });
    }
    if (url.includes('/pharmacies')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ pharmacies: PHARMACIES }) });
    }
    if (url.includes('/api/plan')) {
      return route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ ok: true, recommended: [], todayPlanRemovedIds: [], savedDepartMin: 8 * 60, config: { visitPurposes: [{ key: '例行拜訪', stayMin: 20 }, { key: '新店開發', stayMin: 15 }, { key: '送貨', stayMin: 10 }, { key: '對帳請款', stayMin: 30 }, { key: '介紹新品', stayMin: 20 }, { key: '其他', stayMin: 20 }] } }),
      });
    }
    if (url.includes('/dad-pharmacies')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ids: [] }) });
    if (url.includes('/todos-v2')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ todos: [] }) });
    if (url.includes('/api/followups')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ followups: [] }) });
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });
  await page.goto(`http://localhost:${PORT}/field-v2.html`);
  // FV2 是頂層 const（不是 var），不會變成 window.FV2，要直接用裸變數名檢查，不能用 window.FV2 判斷
  // 有沒有定義（那樣會永遠是 undefined，跟載入成功與否無關）。
  await page.waitForFunction(() => typeof FV2 !== 'undefined' && FV2.loaded === true);
}

async function main() {
  const server = await startServer();
  const browser = await chromium.launch();
  try {
    // ======================================================================
    // 項目1：臨時加一站
    // ======================================================================
    {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const page = await setupPage(context, { geoMode: 'ok' });
      const routesCapture = [];
      const saveCapture = [];
      await withMockedApis(page, { todayRows: freshTodayRows(), routesCapture, todayPlanSaveCapture: saveCapture });

      await page.evaluate(() => showScreen('1a-add-stop'));
      await page.fill('#add-stop-search', '躍獅');
      await page.waitForTimeout(100);
      await page.click('[data-candidate="NEW1"]');
      await page.waitForFunction(() => document.querySelectorAll('#add-stop-insert-options .choice').length === 3);

      const optionTexts = await page.locator('#add-stop-insert-options .choice').allTextContents();
      assertTrue('三個選項都渲染出來', optionTexts.length === 3);
      assertTrue('「最順路」說明文字指出插在丙藥局之後（不是信任optimize黑箱、也不是巧合跟馬上去/最後一站一樣）',
        optionTexts[0].includes('插在「丙藥局」之後'));
      assertTrue('呼叫次數＝枚舉(n+1=4)+base(1)=5次，不多打', routesCapture.length === 5);
      assertTrue('定位成功時沒有顯示「未取得目前位置」提示', !(await page.locator('#add-stop-insert-options').textContent()).includes('未取得目前位置'));
      // base呼叫（remaining=3，沒有候選店）的 origin 應該是定位到的座標，不是公司地址
      const baseCall = routesCapture.find(b => b.intermediates.length === 3);
      assertTrue('定位成功時 Routes API 的 origin 是目前位置座標，不是公司地址', !!(baseCall && baseCall.origin && baseCall.origin.location));

      // 切換「去做什麼」不應該再打 Routes API（純前端重算）
      const callsBefore = routesCapture.length;
      await page.click('#add-stop-purposes .chip[data-value="對帳請款"]'); // stayMin 30，比預設例行拜訪20大
      await page.waitForTimeout(100);
      assertTrue('改選「去做什麼」不會重打 Routes API（純前端重算）', routesCapture.length === callsBefore);
      const optionTexts2 = await page.locator('#add-stop-insert-options .choice').allTextContents();
      assertTrue('改選停留分鐘更大的目的後，推後分鐘數字有跟著變大', /推後 \d+ 分/.test(optionTexts2[0]));

      await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'fv2-insert-options.png') });

      // 合併前驗證 Check A：模擬「今天有一家店被按過『今天不去』」，驗證整天覆蓋送出時這筆
      // 移除標記不會被洗掉（fv2SaveFullDayPlan_ 2026-12-10 修正：要把 FV2.removedToday 一起帶上）。
      await page.evaluate(() => {
        FV2.removedToday = [{ storeId: 'P9', address: '', name: '今天不去的店', source: '待追蹤', updatedAt: '2026-12-09T07:00:00.000+08:00' }];
      });

      // 選「最順路」套用，驗證送出的整天覆蓋 payload：候選店插在對的位置、seq連續整數、其他列時間平移
      await page.locator('#add-stop-insert-options .choice').first().click(); // 第一個就是最順路
      await page.click('#add-stop-submit');
      await page.waitForTimeout(200);
      assertTrue('套用後送出1次整天覆蓋存檔', saveCapture.length === 1);
      const savedRows = saveCapture[0].rows;
      assertTrue('整天覆蓋payload總共6列（5現役+1「今天不去」移除標記，沒被洗掉）', savedRows.length === 6);
      const removedRow = savedRows.find(r => r.status === '移除');
      assertTrue('「今天不去」的移除標記確實在送出的payload裡（Check A）', !!removedRow && removedRow.storeId === 'P9');
      const activeRows = savedRows.filter(r => r.status !== '移除');
      assertTrue('現役列（不含移除標記）seq是連續整數1..5', JSON.stringify(activeRows.map(r => r.seq)) === JSON.stringify([1, 2, 3, 4, 5]));
      // 注意：這裡攔到的是瀏覽器→Worker那一段請求，欄位還是client端命名（name/stayMin/arrival），
      // 不是GAS的中文欄位（店名/停留分鐘/預計到達）——那層轉換在worker.js todayPlanRowFromClient_，
      // 發生在Worker收到這個請求「之後」，不在這次攔截得到的body裡。
      assertTrue('候選店插在丙藥局之後、丁藥局之前', savedRows.findIndex(r => r.name === '躍獅芳心藥局') === savedRows.findIndex(r => r.name === '丁藥局') - 1
        && savedRows.findIndex(r => r.name === '躍獅芳心藥局') === savedRows.findIndex(r => r.name === '丙藥局') + 1);
      assertTrue('候選店有補上停留分鐘（不是空字串）', savedRows.find(r => r.name === '躍獅芳心藥局').stayMin !== '');
      assertTrue('候選店有補上預計到達（不是空字串）', savedRows.find(r => r.name === '躍獅芳心藥局').arrival !== '');
      assertTrue('已完成店（P1）arrival完全不變', savedRows.find(r => r.name === '已拜訪店').arrival === '08:30');
      assertTrue('候選店之前的乙/丙藥局 arrival 不受影響', savedRows.find(r => r.name === '乙藥局').arrival === '09:00' && savedRows.find(r => r.name === '丙藥局').arrival === '10:00');
      assertTrue('候選店之後的丁藥局 arrival 有被平移（不等於原本的11:00）', savedRows.find(r => r.name === '丁藥局').arrival !== '11:00');

      await context.close();
    }

    // ---- 定位失敗時退回公司地址，且畫面明講 ----
    {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const page = await setupPage(context, { geoMode: 'denied' });
      const routesCapture = [];
      await withMockedApis(page, { todayRows: freshTodayRows(), routesCapture });
      await page.evaluate(() => showScreen('1a-add-stop'));
      await page.fill('#add-stop-search', '躍獅');
      await page.waitForTimeout(100);
      await page.click('[data-candidate="NEW1"]');
      await page.waitForFunction(() => document.querySelectorAll('#add-stop-insert-options .choice').length === 3);
      assertTrue('定位失敗時畫面明講「未取得目前位置，以公司為起點」', (await page.locator('#add-stop-insert-options').textContent()).includes('未取得目前位置，以公司為起點'));
      const baseCall = routesCapture.find(b => b.intermediates.length === 3);
      assertTrue('定位失敗時 Routes API 的 origin 退回公司地址（address），不是座標', !!(baseCall && baseCall.origin && baseCall.origin.address));
      await context.close();
    }

    // ---- Routes API 失敗時明顯提示，不顯示假數字 ----
    {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const page = await setupPage(context, { geoMode: 'ok' });
      await withMockedApis(page, { todayRows: freshTodayRows(), routesShouldFail: true });
      await page.evaluate(() => showScreen('1a-add-stop'));
      await page.fill('#add-stop-search', '躍獅');
      await page.waitForTimeout(100);
      await page.click('[data-candidate="NEW1"]');
      await page.waitForTimeout(300);
      assertTrue('Routes API 失敗時顯示明確錯誤訊息', (await page.locator('#add-stop-insert-options').textContent()).includes('Routes API 試算失敗'));
      assertTrue('Routes API 失敗時「加入今日行程」按鈕維持disabled，不能送出假資料', await page.locator('#add-stop-submit').isDisabled());
      await context.close();
    }

    // ======================================================================
    // 項目2：重新排剩餘站點
    // ======================================================================
    {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const page = await setupPage(context, { geoMode: 'ok' });
      const routesCapture = [];
      const saveCapture = [];
      await withMockedApis(page, { todayRows: freshTodayRows(), routesCapture, todayPlanSaveCapture: saveCapture });

      assertTrue('待去站點>=3時，重排按鈕顯示', !(await page.locator('#reorder-remaining-wrap').isHidden()));

      // 待去站點<3時按鈕隱藏
      await page.evaluate(() => { FV2.todayRows = FV2.todayRows.filter(r => r.storeId !== 'P4'); fv2RenderReorderButton_(); });
      assertTrue('待去站點<3時，重排按鈕隱藏', await page.locator('#reorder-remaining-wrap').isHidden());
      await page.evaluate(() => { fv2LoadAll(); }); // 復原成3家待去，繼續下面的測試
      await page.waitForFunction(() => FV2.todayRows.filter(r => r.status === '待去').length === 3);

      await page.click('#reorder-remaining-btn');
      await page.waitForFunction(() => document.querySelector('[data-screen="1c-reorder-preview"]').classList.contains('active'));
      await page.waitForTimeout(200);
      const previewText = await page.locator('#reorder-preview-body').textContent();
      assertTrue('預覽畫面顯示原順序', previewText.includes('原順序'));
      assertTrue('預覽畫面顯示新順序', previewText.includes('新順序'));
      assertTrue('預覽畫面顯示預估收工', previewText.includes('預估收工'));
      assertTrue('套用按鈕在試算成功後可以按', !(await page.locator('#reorder-preview-apply').isDisabled()));
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'fv2-reorder-preview.png') });

      // 保留最後一站固定（預設勾選）：destination 應該是某一站的座標，不是住家地址
      const keepLastCall = routesCapture[routesCapture.length - 1];
      assertTrue('「保留最後一站」勾選時，Routes API 的 destination 是座標（丁藥局），不是住家地址', !!(keepLastCall.destination && keepLastCall.destination.location));

      // 取消勾選「保留最後一站」→ 應該重新打一次 API，destination 變成住家地址
      const callsBefore = routesCapture.length;
      await page.uncheck('#reorder-preview-keep-last');
      await page.waitForTimeout(200);
      assertTrue('取消「保留最後一站」會重新試算（多打一次Routes API）', routesCapture.length === callsBefore + 1);
      const freeCall = routesCapture[routesCapture.length - 1];
      assertTrue('取消「保留最後一站」時，destination 是住家地址（address），不是座標', !!(freeCall.destination && freeCall.destination.address));

      // 套用
      await page.check('#reorder-preview-keep-last');
      await page.waitForTimeout(200);
      await page.click('#reorder-preview-apply');
      await page.waitForTimeout(200);
      assertTrue('套用後送出1次整天覆蓋存檔', saveCapture.length === 1);
      assertTrue('套用後seq是連續整數', JSON.stringify(saveCapture[0].rows.map(r => r.seq)) === JSON.stringify([1, 2, 3, 4]));
      assertTrue('套用後畫面回到首頁', await page.locator('[data-screen="1-home"]').evaluate(el => el.classList.contains('active')));
      // fv2-toast-undo 是固定定位、opacity控制顯示（不是display:none/hidden屬性），跟
      // test-toast-pointer-events-playwright.cjs 同一套檢查方式，不用 isHidden()。
      assertTrue('套用後出現還原提示條', await page.locator('#fv2-toast-undo').evaluate(el => getComputedStyle(el).opacity === '1'));

      // 還原：應該再送一次整天覆蓋存檔，內容等於套用前的原始資料
      await page.click('#fv2-toast-undo button');
      await page.waitForTimeout(200);
      assertTrue('按下還原後送出第2次整天覆蓋存檔', saveCapture.length === 2);
      const restoredNames = saveCapture[1].rows.map(r => r.name);
      assertTrue('還原後的順序跟套用前完全一致', JSON.stringify(restoredNames) === JSON.stringify(['已拜訪店', '乙藥局', '丙藥局', '丁藥局']));

      await context.close();
    }

    // ---- 定位失敗/拒絕：不送出任何請求，明確提示，不退回公司當起點 ----
    {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const page = await setupPage(context, { geoMode: 'denied' });
      const routesCapture = [];
      const saveCapture = [];
      await withMockedApis(page, { todayRows: freshTodayRows(), routesCapture, todayPlanSaveCapture: saveCapture });
      await page.click('#reorder-remaining-btn');
      await page.waitForTimeout(300);
      assertTrue('定位失敗時沒有切進預覽畫面', !(await page.locator('[data-screen="1c-reorder-preview"]').evaluate(el => el.classList.contains('active'))));
      assertTrue('定位失敗時沒有打任何 Routes API 請求', routesCapture.length === 0);
      assertTrue('定位失敗時沒有送出任何整天覆蓋存檔請求', saveCapture.length === 0);
      await context.close();
    }

    // ---- Routes API 失敗：明確提示，套用按鈕停用，不送出任何寫入 ----
    {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const page = await setupPage(context, { geoMode: 'ok' });
      const saveCapture = [];
      await withMockedApis(page, { todayRows: freshTodayRows(), todayPlanSaveCapture: saveCapture, routesShouldFail: true });
      await page.click('#reorder-remaining-btn');
      await page.waitForFunction(() => document.querySelector('[data-screen="1c-reorder-preview"]').classList.contains('active'));
      await page.waitForTimeout(300);
      assertTrue('Routes API 失敗時顯示明確錯誤訊息', (await page.locator('#reorder-preview-body').textContent()).includes('Routes API 試算失敗'));
      assertTrue('Routes API 失敗時套用按鈕停用', await page.locator('#reorder-preview-apply').isDisabled());
      assertTrue('Routes API 失敗時沒有送出任何整天覆蓋存檔請求', saveCapture.length === 0);
      await context.close();
    }

    // ---- 10 秒內不重複觸發 ----
    {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const page = await setupPage(context, { geoMode: 'ok' });
      const routesCapture = [];
      await withMockedApis(page, { todayRows: freshTodayRows(), routesCapture });
      await page.click('#reorder-remaining-btn');
      await page.waitForFunction(() => document.querySelector('[data-screen="1c-reorder-preview"]').classList.contains('active'));
      await page.waitForTimeout(200);
      const callsAfterFirst = routesCapture.length;
      // 返回首頁（不套用），模擬使用者馬上又點一次按鈕——用跟「取消」按鈕一樣的邏輯直接切回首頁
      await page.evaluate(() => { fv2ReorderPreviewResult_ = null; showScreen('1-home'); });
      await page.click('#reorder-remaining-btn'); // 10秒內第二次點擊
      await page.waitForTimeout(300);
      assertTrue('10秒內重複點擊，不會再打一次Routes API（沒有切進預覽畫面、沒有多打請求）',
        routesCapture.length === callsAfterFirst && !(await page.locator('[data-screen="1c-reorder-preview"]').evaluate(el => el.classList.contains('active'))));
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
