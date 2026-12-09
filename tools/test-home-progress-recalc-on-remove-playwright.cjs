// 2026-12-09（P3 查證）：驗證「今天不去」（含首頁每列 ✕）跟「還原」本來就會觸發進度條
// （fv2RenderProgress_）跟錨點提示（fv2RenderAnchorHint_）重算——這兩個函式都是 fv2RenderHome()
// 內部呼叫的一部分，而 fv2RemoveStopToday_ 成功後呼叫 fv2RenderHome()（field-v2.html 約第3806行），
// fv2RestoreStopToday_ 成功後呼叫 fv2LoadAll()（約第3851行，內部一樣會呼叫 fv2RenderHome()）。
// 這支測試不是在修 bug，是用真的瀏覽器實測把「本來就有」這件事釘死，之後有人不小心改掉
// 這條呼叫鏈會被這支測試抓到。
//
// 用固定時鐘（覆寫 window.Date）讓 fv2WalkRemaining_ 的「現在時間」在每次執行都一樣，
// 不受實際跑測試當下的時間影響，結果才可重現。
// 執行：NODE_PATH="<本機 playwright 安裝>" node tools/test-home-progress-recalc-on-remove-playwright.cjs
const { chromium } = require('playwright');
const http = require('node:http');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 3181;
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

// 固定「現在」在今天 15:20，跟查證報告重現 P1/P3 用的時間點一致。
const FIXED_NOW_ISO = `${new Date().toISOString().slice(0, 10)}T15:20:00+08:00`;

// 原始 5 站（s1 已完成，其餘待去）；s1 的 arrival/stayMin 給真實值，讓 firstPendingIdx>0 時
// baselineMin 反推得到（不是 dataIncomplete）。workEndMin 固定用 20:00（見下方 work-end-input）。
const FULL_ROWS = [
  { storeId: 's1', name: '店1', status: '完成', seq: 1, purposes: ['送貨'], arrival: '13:00', stayMin: 15 },
  { storeId: 's2', name: '店2', status: '待去', seq: 2, purposes: ['拜訪'], arrival: '14:00', stayMin: 15 },
  { storeId: 's3', name: '店3', status: '待去', seq: 3, purposes: ['拜訪'], arrival: '14:30', stayMin: 15 },
  { storeId: 's4', name: '店4', status: '待去', seq: 4, purposes: ['拜訪'], arrival: '16:00', stayMin: 90 },
  { storeId: 's5', name: '店5', status: '待去', seq: 5, purposes: ['拜訪'], arrival: '18:00', stayMin: 30 },
];

async function main() {
  const server = await startServer();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });

    await page.addInitScript((fixedIso) => {
      const FIXED = new Date(fixedIso).getTime();
      const RealDate = Date;
      class FakeDate extends RealDate {
        constructor(...args) { if (args.length === 0) { super(FIXED); } else { super(...args); } }
        static now() { return FIXED; }
      }
      window.Date = FakeDate;
    }, FIXED_NOW_ISO);

    await page.route(`${WORKER_HOST}/**`, async (route) => {
      const url = route.request().url();
      if (route.request().method() === 'POST') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, row: {} }) });
      // 還原（fv2RestoreStopToday_ 成功後呼叫 fv2LoadAll()）：固定回原始 5 站，模擬「這站已經
      // 放回正式試算表」，不用做真的有狀態的假伺服器。
      if (url.includes('/api/today-plan')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, rows: FULL_ROWS, savedDepartMin: 8 * 60 }) });
      if (url.includes('/pharmacies')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ pharmacies: [] }) });
      if (url.includes('/api/plan')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, recommended: [], todayPlanRemovedIds: [], savedDepartMin: 8 * 60 }) });
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, ids: [], todos: [], followups: [] }) });
    });
    page.on('dialog', async (d) => { await d.dismiss(); });

    await page.goto(`http://localhost:${PORT}/field-v2.html?test=1`);
    await page.waitForTimeout(500);
    const laterBtn = page.locator('button[data-act="later"]');
    if (await laterBtn.count()) await laterBtn.click();

    // 工作結束時間固定 20:00，搭配固定時鐘讓 slackMin 可預期（見檔頭算式）。
    await page.evaluate(() => {
      const el = document.getElementById('work-end-input');
      el.value = '20:00';
      el.dispatchEvent(new Event('change', { bubbles: true }));
    });
    // 繞過網路：直接灌入假資料並呼叫 fv2RenderHome()（跟 test-home-row-remove-x-playwright.cjs
    // 同一套慣例），避免等真的 fetch 又跟 work-end-input 的重算時序競爭。
    await page.evaluate((rows) => {
      FV2.todayRows = rows.map(r => ({ ...r }));
      FV2.savedDepartMin = 8 * 60;
      FV2.removedToday = [];
      FV2.loaded = true;
      fv2RenderHome();
    }, FULL_ROWS);
    await page.waitForTimeout(100);

    // ---- 1. 移除前：5 站、1 站已處理、finishMin 推算應該是 20:35（見檔頭算式），超時→紅燈 atrisk ----
    const before = await page.evaluate(() => ({
      text: document.getElementById('home-progress-text').textContent,
      estText: document.getElementById('home-finish-estimate').textContent,
      fillClasses: document.getElementById('home-progress-fill').className,
      estClasses: document.getElementById('home-finish-estimate').className,
    }));
    console.log('移除前：', JSON.stringify(before));
    assertTrue('移除前文字是「1 / 5 站已處理」', before.text.includes('1 / 5'));
    assertTrue('移除前預估收工文字含 20:35（4 站待辦的計畫時間推算，見檔頭算式）', before.estText.includes('20:35'));
    assertTrue('移除前進度條是紅燈 atrisk（超時）', before.fillClasses.includes('atrisk'));
    assertTrue('移除前預估收工提示也是紅燈 atrisk', before.estClasses.includes('atrisk'));

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'progress-recalc-1-before-remove.png') });

    // ---- 2. 用首頁每列 ✕ 移除最後一站 s5：total 變 4，finishMin 應該提前到 19:35，紅燈應該消失 ----
    await page.click('[data-remove-quick-id="s5"]');
    await page.waitForTimeout(300); // fv2RemoveStopToday_ 是 async

    const afterRemove = await page.evaluate(() => ({
      storeIds: FV2.todayRows.map(r => r.storeId),
      text: document.getElementById('home-progress-text').textContent,
      estText: document.getElementById('home-finish-estimate').textContent,
      fillClasses: document.getElementById('home-progress-fill').className,
      estClasses: document.getElementById('home-finish-estimate').className,
      removedCount: (FV2.removedToday || []).length,
    }));
    console.log('移除 s5 後：', JSON.stringify(afterRemove));
    assertTrue('點 ✕ 後 s5 從 FV2.todayRows 移除（還剩 s1~s4）', JSON.stringify(afterRemove.storeIds) === JSON.stringify(['s1', 's2', 's3', 's4']));
    assertTrue('移除後文字變成「1 / 4 站已處理」（不用手動重整，fv2RemoveStopToday_ 本身就會呼叫 fv2RenderHome）', afterRemove.text.includes('1 / 4'));
    assertTrue('移除後預估收工文字更新為 19:35（少了 s5 這一站的車程+停留）', afterRemove.estText.includes('19:35'));
    assertTrue('移除後紅燈消失（slack 由 -35 變 +25，不再超時）', !afterRemove.fillClasses.includes('atrisk') && !afterRemove.fillClasses.includes('tight'));
    assertTrue('移除後「今天不去的站」折疊區多了 1 筆（s5）', afterRemove.removedCount === 1);

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'progress-recalc-2-after-remove.png') });

    // ---- 3. 按「放回行程」還原 s5：fv2RestoreStopToday_ 成功後呼叫 fv2LoadAll()，
    // mock 固定回原始 5 站，驗證畫面確實重新變回移除前的狀態（紅燈重新出現）----
    await page.click('#home-removed-wrap summary'); // 展開折疊區
    await page.waitForTimeout(100);
    await page.click('[data-restore-id="s5"]');
    await page.waitForTimeout(400); // fv2RestoreStopToday_ 的 fv2LoadAll() 是 async

    const afterRestore = await page.evaluate(() => ({
      storeIds: FV2.todayRows.map(r => r.storeId),
      text: document.getElementById('home-progress-text').textContent,
      estText: document.getElementById('home-finish-estimate').textContent,
      fillClasses: document.getElementById('home-progress-fill').className,
    }));
    console.log('還原 s5 後：', JSON.stringify(afterRestore));
    assertTrue('還原後 s5 回到 FV2.todayRows（5 站）', JSON.stringify(afterRestore.storeIds) === JSON.stringify(['s1', 's2', 's3', 's4', 's5']));
    assertTrue('還原後文字變回「1 / 5 站已處理」（還原呼叫 fv2LoadAll()，內部會重新呼叫 fv2RenderHome）', afterRestore.text.includes('1 / 5'));
    assertTrue('還原後預估收工文字變回 20:35', afterRestore.estText.includes('20:35'));
    assertTrue('還原後紅燈重新出現', afterRestore.fillClasses.includes('atrisk'));

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'progress-recalc-3-after-restore.png') });
  } finally {
    await browser.close();
    server.close();
  }

  console.log(`\n共 ${total} 筆斷言，通過 ${passed} 項`);
  console.log(passed === total ? '全部通過' : '有測試沒過！');
  process.exit(passed === total ? 0 : 1);
}

main();
