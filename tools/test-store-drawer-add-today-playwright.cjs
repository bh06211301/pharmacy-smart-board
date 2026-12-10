// 2026-12-10：store-drawer.js 共用「加入今天」寫入實作（分支 feature/store-drawer-add-today）。
// 背景：customers.html／funnel.html／monthly.html／followups.html／records.html 等沒有
// window.addAnchor／window.toggleCol2 的頁面，按「加入今天：一定要去／順路」現在會真的走
// POST /api/today-plan（整天覆蓋，跟 planner.html saveTodayPlanNow_／field-v2.html
// fv2SaveFullDayPlan_ 同一支端點），不開新端點、不加欄位。寫入前用 GET /api/plan 的
// todayPlanRows／todayPlanRemovedIds 取得現役列與「今天不去」標記，確認過 GET /api/today-plan
// 會把移除列篩掉（worker.js handleGetTodayPlan），不夠用，所以改打 /api/plan。
//
// 所有請求都用 page.route 攔截，不連任何真實 Worker，不寫任何正式/測試資料。
//
// 用 .cjs 是因為本機沒有本地安裝 playwright，只有 npx 快取裡那份，要帶 NODE_PATH 指到那個
// 快取目錄（或這個 repo 自己 `npm install --no-save playwright` 之後的 node_modules）：
// NODE_PATH="<node_modules 路徑>" node tools/test-store-drawer-add-today-playwright.cjs
const { chromium } = require('playwright');
const http = require('node:http');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 3185; // 跟既有測試用的 port 錯開（3177~3184 已被用掉）

const MIME_ = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
function fixtureHtml(bodyScript) {
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"></head><body>
<button id="open-btn" onclick="window.StoreDrawer.open('C999')">open</button>
<script>window.SR_WORKER_URL = 'https://fake-worker.test';</script>
${bodyScript}
<script src="/store-drawer.js"></script>
</body></html>`;
}
const FIXTURES = {
  '/__fixture_shared.html': fixtureHtml(''), // 不定義 addAnchor/toggleCol2，走共用寫入路徑
  '/__fixture_planner.html': fixtureHtml(`<script>
    window.__addAnchorCalled = null;
    window.addAnchor = async (a) => { window.__addAnchorCalled = a; };
    window.planData = { recommended: [] };
  </script>`),
};
function startServer() {
  const server = http.createServer((req, res) => {
    const urlPath = req.url.split('?')[0];
    if (FIXTURES[urlPath]) {
      res.writeHead(200, { 'Content-Type': MIME_['.html'] });
      res.end(FIXTURES[urlPath]);
      return;
    }
    const file = path.join(ROOT, decodeURIComponent(urlPath));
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

let total = 0, passed = 0;
function assertTrue(name, cond) {
  total++;
  if (cond) { passed++; console.log(`✓ ${name}`); }
  else console.error(`✗ ${name}`);
}

function freshState() {
  return {
    storeData: {
      id: 'C999', name: '測試藥局', address: '測試地址123號', type: 'customer',
      tiering: null, followups: [], rules: [], isDadStore: false, monthlyOrders: [],
    },
    planTodayRows: [],
    removedIds: [],
    savedPostBodies: [],
    forceConflict: false,
    forceSaveFail: false,
  };
}

async function mockApis(page, state) {
  await page.route('**/fake-worker.test/**', async (route) => {
    const req = route.request();
    const url = req.url();
    if (url.includes('/api/store?')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(state.storeData) });
    }
    if (url.includes('/api/plan?date=')) {
      return route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ ok: true, todayPlanRows: state.planTodayRows, todayPlanRemovedIds: state.removedIds, recommended: [] }),
      });
    }
    if (url.includes('/api/today-plan') && req.method() === 'POST') {
      const body = JSON.parse(req.postData());
      state.savedPostBodies.push(body);
      if (state.forceConflict) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ conflict: true, rows: [] }) });
      }
      if (state.forceSaveFail) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: false, error: '模擬失敗' }) });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, updatedAt: 'U2' }) });
    }
    // 其他次要端點（AI 月摘要/時間軸/進貨）：store-drawer.js 本身有 try/catch 容錯，回空物件即可。
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
}

async function openDrawer(page) {
  await page.click('#open-btn');
  await page.waitForSelector('[data-action="add-today"][data-kind="anchor"]');
}
// 非阻塞提示（toast）文字——取代 alert()，2026-12-10 審查改。沒有 dialog 事件可等，改等
// .sr-toast 元素出現並讀內容。
async function waitToastText(page) {
  await page.waitForSelector('.sr-toast');
  return page.$eval('.sr-toast', el => el.textContent);
}

async function main() {
  const server = await startServer();
  const browser = await chromium.launch();
  let noUnexpectedDialog = true;
  try {
    const context0 = await browser.newContext();
    context0.on('page', p => p.on('dialog', d => { noUnexpectedDialog = false; console.error('未預期的 alert：', d.message()); d.accept(); }));
    await context0.close();

    async function withPage(state, run) {
      const context = await browser.newContext();
      context.on('page', p => p.on('dialog', d => { noUnexpectedDialog = false; console.error('未預期的 alert（這次改動後不該再用 alert）：', d.message()); d.accept(); }));
      const page = await context.newPage();
      page.on('dialog', d => { noUnexpectedDialog = false; console.error('未預期的 alert（這次改動後不該再用 alert）：', d.message()); d.accept(); });
      await mockApis(page, state);
      await page.goto(`http://localhost:${PORT}/__fixture_shared.html`);
      await run(page);
      await context.close();
    }

    // (a) 一定要去：新列欄位正確、seq 整數、帶 clientUpdatedAt、既有列/removed 列完整保留
    {
      const state = freshState();
      state.planTodayRows = [{ storeId: 'C001', name: '既有店A', seq: 1, updatedAt: 'U1', types: [], purposes: ['例行拜訪'], purposeNote: '', autoTask: '', amount: '', stayMin: 20, stayManual: false, arrival: '', source: '手動', confirmed: false, status: '待去', note: '' }];
      state.removedIds = [{ storeId: 'C050', name: '今天不去店', source: '手動', updatedAt: 'U1' }];
      await withPage(state, async (page) => {
        await openDrawer(page);
        await page.click('[data-action="add-today"][data-kind="anchor"]');
        await page.waitForFunction(() => {
          const b = document.querySelector('[data-action="add-today"][data-kind="anchor"]');
          return b && b.textContent === '已在今天';
        }, { timeout: 5000 });
      });
      const body = state.savedPostBodies.at(-1);
      assertTrue('(a) 有送出 POST /api/today-plan', !!body);
      assertTrue('(a) clientUpdatedAt 正確帶出既有最新值', body.clientUpdatedAt === 'U1');
      const newRow = body.rows.find(r => r.storeId === 'C999');
      assertTrue('(a) rows 裡有新列（店999）', !!newRow);
      assertTrue('(a) 新列 seq 為整數且接在既有列之後：' + JSON.stringify(newRow && newRow.seq), Number.isInteger(newRow.seq) && newRow.seq === 2);
      assertTrue('(a)「一定要去」source=手動：' + newRow.source, newRow.source === '手動');
      assertTrue('(a) 新列 purposes 預設為例行拜訪', JSON.stringify(newRow.purposes) === JSON.stringify(['例行拜訪']));
      const oldRow = body.rows.find(r => r.storeId === 'C001');
      assertTrue('(a) 既有列 C001 完整保留', !!oldRow);
      const removedRow = body.rows.find(r => r.storeId === 'C050');
      assertTrue('(a) removed 列（C050）完整保留且狀態=移除', !!removedRow && removedRow.status === '移除');
    }

    // (b) 同一家再開抽屜 → 顯示「已在今天」且不會重複寫入
    {
      const state = freshState();
      state.planTodayRows = [{ storeId: 'C999', name: '測試藥局', seq: 1, updatedAt: 'U1', types: [], purposes: ['例行拜訪'], purposeNote: '', autoTask: '', amount: '', stayMin: 20, stayManual: false, arrival: '', source: '手動', confirmed: false, status: '待去', note: '' }];
      await withPage(state, async (page) => {
        await page.click('#open-btn');
        await page.waitForFunction(() => {
          const b = document.querySelector('[data-action="add-today"][data-kind="anchor"]');
          return b && b.textContent === '已在今天' && b.disabled;
        }, { timeout: 5000 });
      });
      assertTrue('(b) 開抽屜時的預檢查就顯示「已在今天」且沒有觸發任何寫入', state.savedPostBodies.length === 0);
    }

    // (c) 模擬衝突 → 不覆蓋、非阻塞提示（toast）、按鈕可再按
    {
      const state = freshState();
      state.forceConflict = true;
      let toastText = null;
      await withPage(state, async (page) => {
        await openDrawer(page);
        await page.click('[data-action="add-today"][data-kind="maybe"]');
        toastText = await waitToastText(page);
        await page.waitForFunction(() => {
          const b = document.querySelector('[data-action="add-today"][data-kind="maybe"]');
          return b && !b.disabled && b.textContent === '加入今天：順路';
        }, { timeout: 5000 });
      });
      assertTrue('(c) 衝突時用 toast 顯示明確提示：' + toastText, !!toastText && toastText.includes('剛被更新'));
    }

    // (d) 模擬寫入失敗 → 非阻塞提示、按鈕可再按、沒有假成功
    {
      const state = freshState();
      state.forceSaveFail = true;
      let toastText = null;
      await withPage(state, async (page) => {
        await openDrawer(page);
        await page.click('[data-action="add-today"][data-kind="anchor"]');
        toastText = await waitToastText(page);
        await page.waitForFunction(() => {
          const b = document.querySelector('[data-action="add-today"][data-kind="anchor"]');
          return b && !b.disabled && b.textContent === '加入今天：一定要去';
        }, { timeout: 5000 });
      });
      assertTrue('(d) 失敗時用 toast 顯示錯誤訊息：' + toastText, !!toastText && toastText.includes('模擬失敗'));
    }

    // (e) planner.html 風格頁面（有 addAnchor/toggleCol2）→ 行為不變，仍呼叫 addAnchor
    {
      const state = freshState();
      const context = await browser.newContext();
      context.on('page', p => p.on('dialog', d => { noUnexpectedDialog = false; console.error('未預期的 alert：', d.message()); d.accept(); }));
      const page = await context.newPage();
      page.on('dialog', d => { noUnexpectedDialog = false; console.error('未預期的 alert：', d.message()); d.accept(); });
      await mockApis(page, state);
      await page.goto(`http://localhost:${PORT}/__fixture_planner.html`);
      await openDrawer(page);
      await page.click('[data-action="add-today"][data-kind="anchor"]');
      await page.waitForFunction(() => window.__addAnchorCalled, { timeout: 5000 });
      const called = await page.evaluate(() => window.__addAnchorCalled);
      assertTrue('(e) planner 風格頁面仍呼叫 window.addAnchor，不走共用寫入：' + JSON.stringify(called), called && called.id === 'C999' && called.source === '手動');
      assertTrue('(e) 有 addAnchor 時完全不打 /api/today-plan（共用路徑沒有被誤觸發）', state.savedPostBodies.length === 0);
      await context.close();
    }

    // (f)「順路」在沒有 addAnchor 的頁面：寫入一列，source 標「順路（分級頁加入）」
    {
      const state = freshState();
      await withPage(state, async (page) => {
        await openDrawer(page);
        await page.click('[data-action="add-today"][data-kind="maybe"]');
        await page.waitForFunction(() => {
          const b = document.querySelector('[data-action="add-today"][data-kind="maybe"]');
          return b && b.textContent === '已在今天';
        }, { timeout: 5000 });
      });
      const body = state.savedPostBodies.at(-1);
      const newRow = body && body.rows.find(r => r.storeId === 'C999');
      assertTrue('(f)「順路」寫入 source 標記正確：' + (newRow && newRow.source), !!newRow && newRow.source === '順路（分級頁加入）');
    }

    // 規則衝突檢查：被「擋住」規則擋住時不寫入，非阻塞提示顯示原因
    {
      const state = freshState();
      state.storeData.rules = [{ ruleType: '不拜訪日', action: '擋住', note: '週一公休', weekdays: '', monthDays: '' }];
      let toastText = null;
      await withPage(state, async (page) => {
        await openDrawer(page);
        await page.click('[data-action="add-today"][data-kind="anchor"]');
        toastText = await waitToastText(page);
        await page.waitForFunction(() => {
          const b = document.querySelector('[data-action="add-today"][data-kind="anchor"]');
          return b && !b.disabled;
        }, { timeout: 5000 });
      });
      assertTrue('規則「擋住」時用 toast 顯示原因：' + toastText, !!toastText && toastText.includes('擋住') && toastText.includes('週一公休'));
      assertTrue('規則擋住時完全沒有送出 POST', state.savedPostBodies.length === 0);
    }

    // 測試模式（?test=1）→ POST 帶 sheetName=今日行程_TEST
    {
      const state = freshState();
      const context = await browser.newContext();
      context.on('page', p => p.on('dialog', d => { noUnexpectedDialog = false; d.accept(); }));
      const page = await context.newPage();
      page.on('dialog', d => { noUnexpectedDialog = false; d.accept(); });
      await mockApis(page, state);
      await page.goto(`http://localhost:${PORT}/__fixture_shared.html?test=1`);
      await openDrawer(page);
      await page.click('[data-action="add-today"][data-kind="anchor"]');
      await page.waitForFunction(() => {
        const b = document.querySelector('[data-action="add-today"][data-kind="anchor"]');
        return b && b.textContent === '已在今天';
      }, { timeout: 5000 });
      await context.close();
      const body = state.savedPostBodies.at(-1);
      assertTrue('?test=1 時 POST 帶 sheetName=今日行程_TEST：' + (body && body.sheetName), body && body.sheetName === '今日行程_TEST');
    }

    // 第3項審查：整天覆蓋時既有列不掉欄位——一筆「完成」列、一筆帶 autoTask/amount/stayManual
    // 的列，加入新店後，這兩列送出的每個欄位都跟原值逐欄相同（不是只檢查 storeId 還在）。
    {
      const state = freshState();
      const doneRow = {
        storeId: 'C010', name: '已完成店', seq: 1, updatedAt: 'U1',
        types: ['送貨'], purposes: ['送貨', '對帳請款'], purposeNote: '帶新品試用包',
        autoTask: '對帳 2 張 $3,000', amount: 3000, stayMin: 15, stayManual: true,
        arrival: '09:30', source: '手動', confirmed: true, status: '完成', note: '藥師不在，留了樣品',
      };
      const autoTaskRow = {
        storeId: 'C020', name: '帶自動事項的店', seq: 2, updatedAt: 'U1',
        types: [], purposes: ['例行拜訪'], purposeNote: '', autoTask: '帳單還老爸、收款交老爸',
        amount: '', stayMin: 20, stayManual: false, arrival: '10:15', source: '第②欄',
        confirmed: false, status: '已到', note: '',
      };
      state.planTodayRows = [doneRow, autoTaskRow];
      await withPage(state, async (page) => {
        await openDrawer(page);
        await page.click('[data-action="add-today"][data-kind="anchor"]');
        await page.waitForFunction(() => {
          const b = document.querySelector('[data-action="add-today"][data-kind="anchor"]');
          return b && b.textContent === '已在今天';
        }, { timeout: 5000 });
      });
      const body = state.savedPostBodies.at(-1);
      const FIELDS = ['storeId', 'name', 'types', 'purposes', 'purposeNote', 'autoTask', 'amount', 'stayMin', 'stayManual', 'arrival', 'source', 'confirmed', 'status', 'note'];
      function fieldsEqual(sent, original, label) {
        const diffs = FIELDS.filter(k => JSON.stringify(sent[k]) !== JSON.stringify(original[k]));
        assertTrue(`${label}：送出的欄位跟原值逐欄相同（seq 允許變動）` + (diffs.length ? '，差異：' + diffs.join('、') : ''), diffs.length === 0);
      }
      const sentDone = body.rows.find(r => r.storeId === 'C010');
      const sentAuto = body.rows.find(r => r.storeId === 'C020');
      assertTrue('「完成」列仍在送出的 rows 裡', !!sentDone);
      assertTrue('帶 autoTask 的列仍在送出的 rows 裡', !!sentAuto);
      if (sentDone) fieldsEqual(sentDone, doneRow, '「完成」列');
      if (sentAuto) fieldsEqual(sentAuto, autoTaskRow, '帶 autoTask 的列');
    }

    assertTrue('整個測試過程中沒有任何 alert() 彈出（已改成非阻塞 toast）', noUnexpectedDialog);

    console.log(`\n${passed}/${total} passed`);
    if (passed !== total) process.exitCode = 1;
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch(e => { console.error(e); process.exit(1); });
