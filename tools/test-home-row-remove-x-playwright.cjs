// 2026-12-07：外勤首頁「每列 ✕」＋還原 toast 位置修正，瀏覽器實測（iPhone 尺寸 390×844）。
// 全程用 page.route 把 WORKER（still-meadow）host 擋下來自己回假資料，不打正式環境、不連
// wrangler dev，純粹驗證 field-v2.html 本身的渲染／點擊/還原邏輯。
// 用 .cjs（CommonJS require）是因為本機沒有本地安裝 playwright、只有 npx 快取裡那份，
// ESM import 不吃 NODE_PATH，CJS require 吃，所以用這個殼執行時要帶 NODE_PATH 指到那個快取目錄。
// 執行：NODE_PATH="<npx 快取的 node_modules>" node tools/test-home-row-remove-x-playwright.cjs
const { chromium } = require('playwright');
const http = require('node:http');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 3177;
const SCREENSHOT_DIR = process.env.SCREENSHOT_DIR || ROOT;

// 瀏覽器對 <link rel="stylesheet"> 的 MIME type 有嚴格檢查，content-type 不是 text/css 會直接
//整份樣式表不生效（design-tokens.css 的 --sr-ink 等變數全部讀不到，畫面看起來像「背景變透明」，
// 不是 CSS 本身有問題，是這支測試用的陽春靜態伺服器之前沒有依副檔名給對 MIME type）。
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

    // 擋下所有打到正式 Worker 的請求，自己回最小夠用的假資料——不碰正式環境，也不用跑 wrangler dev。
    await page.route(`${WORKER_HOST}/**`, async (route) => {
      const url = route.request().url();
      if (route.request().method() === 'POST') {
        // /api/today-plan/row 等寫入型 POST：一律回成功，不做任何事（這支測試不驗證真的打到後端）
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, row: {} }) });
      }
      if (url.includes('/api/today-plan')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, rows: [], savedDepartMin: null }) });
      }
      if (url.includes('/api/plan')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, todayPlanRows: [], todayPlanRemovedIds: [], recommended: [], anchors: [], savedDepartMin: null }) });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, pharmacies: [], ids: [], todos: [], followups: [] }) });
    });

    page.on('dialog', async (d) => { await d.dismiss(); }); // 不應該出現 confirm()，出現就直接關掉讓測試失敗現形

    await page.goto(`http://localhost:${PORT}/field-v2.html?test=1`);
    await page.waitForTimeout(400); // 等 fv2LoadAll() 的 catch 分支跑完

    // access-key-client.js 本機沒存金鑰時會彈出「請輸入存取金鑰」全螢幕浮層——跟這次測的功能
    // 無關，先按「稍後」關掉，不然會擋住後面所有點擊。
    const laterBtn = page.locator('button[data-act="later"]');
    if (await laterBtn.count()) await laterBtn.click();

    // 灌進一份跟任務單描述一致的假清單：待去 x3（含目前站）、已到 x1、完成 x1、跳過 x1
    const mockRows = [
      { storeId: 'S1', name: '甲藥局', address: '台北市中山區X路1號', seq: '1', arrival: '14:10', stayMin: '20', status: '待去', source: '錨點', purposes: ['送貨'], updatedAt: 'rev-0' },
      { storeId: 'S2', name: '乙藥局', address: '台北市大同區Y路2號', seq: '2', arrival: '14:50', stayMin: '20', status: '已到', source: '錨點', purposes: ['拜訪'], updatedAt: 'rev-0' },
      { storeId: 'S3', name: '丙藥局', address: '台北市中正區Z路3號', seq: '3', arrival: '15:20', stayMin: '20', status: '完成', source: '錨點', purposes: ['送貨'], updatedAt: 'rev-0' },
      { storeId: 'S4', name: '丁藥局', address: '台北市松山區W路4號', seq: '4', arrival: '15:50', stayMin: '20', status: '跳過', note: '店休', source: '錨點', purposes: ['拜訪'], updatedAt: 'rev-0' },
      { storeId: 'S5', name: '戊藥局', address: '台北市信義區V路5號', seq: '5', arrival: '16:20', stayMin: '20', status: '待去', source: '錨點', purposes: ['送貨'], updatedAt: 'rev-0' },
      { storeId: 'S6', name: '己藥局', address: '台北市內湖區U路6號', seq: '6', arrival: '16:50', stayMin: '20', status: '待去', source: '錨點', purposes: ['拜訪'], updatedAt: 'rev-0' },
    ];
    await page.evaluate((rows) => {
      FV2.todayRows = rows;
      FV2.removedToday = [];
      FV2.loaded = true;
      fv2RenderHome();
    }, mockRows);
    await page.waitForTimeout(100);

    // ---- 1. 待去的列有 ✕，已到／完成／跳過沒有 ----
    const xButtons = await page.evaluate(() => {
      const rows = document.querySelectorAll('#home-stoplist .stop-row');
      return Array.from(rows).map(r => !!r.querySelector('.stop-remove-x'));
    });
    assertTrue('清單順序對應 6 列的 ✕ 顯示情況是 [待去✕,已到無,完成無,跳過無,待去✕,待去✕]',
      JSON.stringify(xButtons) === JSON.stringify([true, false, false, false, true, true]));

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'home-row-x-before.png') });

    // ---- 2. 點 ✕ 不展開該列（detail 區保持 hidden）----
    const detailHiddenBefore = await page.evaluate(() => {
      const d = document.querySelector('[data-stop-detail="S1"]');
      return d ? d.hidden : null;
    });
    assertTrue('點 ✕ 之前，S1 的展開區是隱藏的', detailHiddenBefore === true);

    await page.click('[data-remove-quick-id="S1"]');
    await page.waitForTimeout(300); // fv2RemoveStopToday_ 是 async（假 fetch 立即 resolve，給一點緩衝）

    const rowsAfterRemoveS1 = await page.evaluate(() => FV2.todayRows.map(r => r.storeId));
    assertTrue('點 ✕（quick）不會跳 confirm，直接把 S1 從清單移除（還剩 S2~S6）',
      JSON.stringify(rowsAfterRemoveS1) === JSON.stringify(['S2', 'S3', 'S4', 'S5', 'S6']));

    const s2DetailStillHidden = await page.evaluate(() => {
      const d = document.querySelector('[data-stop-detail="S2"]'); // S1已被移除重畫，改查還留著的 S2
      return d ? d.hidden : null;
    });
    assertTrue('移除過程中沒有任何一列被意外展開（S2 的展開區仍是隱藏的）', s2DetailStillHidden === true);

    // ---- 3. 還原提示條不遮住清單內容：toast 的 bottom 應該貼在 .bottombar 正上方，不是浮在中間 ----
    const toastGeom = await page.evaluate(() => {
      const toast = document.getElementById('fv2-toast-undo');
      const bb = document.querySelector('.screen.active .bottombar');
      if (!toast || !bb) return null;
      const t = toast.getBoundingClientRect();
      const b = bb.getBoundingClientRect();
      return { toastBottomGapFromBottombarTop: Math.round(t.bottom) - Math.round(b.top), toastTop: t.top, bbTop: b.top };
    });
    console.log('toast/bottombar 幾何關係：', toastGeom);
    // fv2ToastUndoBottomPx_ 設計上就是 bottombar 高度 +12px 的留白，所以 toast 底邊會比
    // bottombar 頂邊高「恰好 12px」（gap 應該是 -12），不是貼齊 0——重點是這個 12px 是固定常數，
    // 不會像舊版 140px 那樣隨螢幕/畫面變成一段很大的空白，把 toast 推到清單中間去。
    assertTrue('toast 底邊比 .bottombar 頂邊高 12px（固定留白，不是浮在清單中間的一大段空白）',
      !!toastGeom && Math.abs(toastGeom.toastBottomGapFromBottombarTop + 12) <= 1);

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'home-row-x-toast-undo.png') });

    // ---- 4. 按「還原」：toast 立刻收起 ----
    await page.click('#fv2-toast-undo button');
    await page.waitForTimeout(300);
    const toastHiddenAfterUndo = await page.evaluate(() => {
      const el = document.getElementById('fv2-toast-undo');
      return el ? el.style.opacity === '0' : null;
    });
    assertTrue('按「還原」後 toast 立刻收起（opacity=0），不用等 5 秒', toastHiddenAfterUndo === true);

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'home-row-x-after-undo.png') });
  } finally {
    await browser.close();
    server.close();
  }

  console.log(`\n共 ${total} 筆斷言，通過 ${passed} 項`);
  console.log(passed === total ? '全部通過' : '有測試沒過！');
  process.exit(passed === total ? 0 : 1);
}

main();
