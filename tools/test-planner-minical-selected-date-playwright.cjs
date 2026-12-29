// 2026-12-29：回歸測試——planner.html 小日曆：粗框要框「現在選的那天」（例如明天），今天只留小圓點；
// ③欄標題選今天叫「今日清單」，選別天叫「N號清單」；①欄同理；不是今天時相關位置套細紅框。Worker API 全部 mock，不連正式資料。
// 執行：NODE_PATH="<npx 快取的 node_modules>" node tools/test-planner-minical-selected-date-playwright.cjs
const { chromium } = require('playwright');
const http = require('node:http');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 3192;
const WORKER = 'http://127.0.0.1:8787';
const MIME_ = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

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

async function open(browser, query) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { try { localStorage.setItem('smartroute_access_key', 'test-key'); } catch (e) {} });
  const page = await ctx.newPage();
  await page.route(`${WORKER}/**`, (route) => {
    const url = route.request().url();
    const body = url.includes('/pharmacies') ? { pharmacies: [] }
      : url.includes('/api/plan') ? { ok: true, anchors: [], recommended: [], todayPlanRows: [], todayPlanRemovedIds: [], config: {}, cachedAt: Date.now() }
      : {};
    return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(body) });
  });
  await page.goto(`http://localhost:${PORT}/planner.html${query}`);
  await page.waitForSelector('.mini-cal-cell');
  await page.waitForTimeout(500);
  return { ctx, page };
}

const cellInfo = (page, ds) => page.evaluate((ds) => {
  const el = document.querySelector(`.mini-cal-cell[data-date="${ds}"]`);
  if (!el) return null;
  const cs = getComputedStyle(el);
  const after = getComputedStyle(el, '::after');
  return { cls: el.className, border: cs.borderTopWidth, hasDot: after.content !== 'none' && after.display !== 'none' };
}, ds);

(async () => {
  const server = await startServer();
  const browser = await chromium.launch();

  // 選明天
  {
    const { ctx, page } = await open(browser, '');
    const ds = await page.evaluate(() => { const t = new Date(); t.setDate(t.getDate() + 1); return { today: fmtDs(new Date()), tomorrow: fmtDs(t), day: t.getDate() }; });
    await ctx.close();
    const r = await open(browser, `?date=${ds.tomorrow}`);
    const sel = await cellInfo(r.page, ds.tomorrow);
    const today = await cellInfo(r.page, ds.today);
    assertTrue('選明天：明天那格有 selected', sel && sel.cls.includes('selected'));
    assertTrue('選明天：明天那格有粗框（2px）', sel && sel.border === '2px');
    assertTrue('選明天：今天那格不再有粗框', today && today.border !== '2px');
    assertTrue('選明天：今天那格仍標示 today 並有小圓點', today && today.cls.includes('today') && today.hasDot);
    assertTrue('選明天：明天那格沒有小圓點', sel && !sel.hasDot);
    const label = await r.page.$eval('#step3-label', el => el.textContent);
    assertTrue(`選明天：③標題是「${ds.day}號清單」`, label === `${ds.day}號清單`);
    const step1 = await r.page.$eval('#step1-label', el => el.textContent);
    assertTrue(`選明天：①標題是「${ds.day}號一定要去」`, step1 === `${ds.day}號一定要去`);
    const flagged = await r.page.evaluate(() => ['page-header-date', 'plan-date-input', 'step1-label', 'step3-label'].map(id => {
      const el = document.getElementById(id); const cs = getComputedStyle(el);
      return { id, cls: el.classList.contains('not-today-flag'), outline: cs.outlineStyle, w: cs.outlineWidth, color: cs.outlineColor };
    }));
    assertTrue('選明天：頁首日期、日期選擇框、①③標題都有紅框', flagged.every(f => f.cls && f.outline === 'solid' && f.w === '2px'));
    assertTrue('選明天：紅框是紅色系（R 分量大於 G、B）', flagged.every(f => { const m = f.color.match(/\d+/g).map(Number); return m[0] > m[1] && m[0] > m[2]; }));
    const words = await r.page.evaluate(() => ({
      region: document.getElementById('region-title-label').textContent,
      confirm: document.getElementById('btn-confirm-route').textContent,
      mapTitle: document.getElementById('map-route-title-label').textContent,
      legend: document.getElementById('map-legend-planned-label').textContent,
      placeholder: document.getElementById('manual-add-input').placeholder,
      emptyHint: document.getElementById('anchors-root').textContent,
    }));
    assertTrue(`選明天：「可以跑的區」「確定行程」「路線」「圖例」都改成${ds.day}號`,
      words.region === `${ds.day}號可以跑的區` && words.confirm === `確定${ds.day}號的行程`
      && words.mapTitle === `${ds.day}號路線` && words.legend.startsWith(`已排進${ds.day}號`));
    assertTrue('選明天：搜尋框提示與①欄空白提示也改成N號', words.placeholder.includes(`加入${ds.day}號`) && words.emptyHint.includes(`先輸入${ds.day}號一定要去的店`));
    assertTrue('選明天：dayWord_／listWord_ 回傳N號', await r.page.evaluate(() => dayWord_() + '|' + listWord_()) === `${ds.day}號|${ds.day}號清單`);
    const selRed = await r.page.$eval('.mini-cal-cell.selected', el => ({ flag: el.classList.contains('not-today-flag'), c: getComputedStyle(el).borderTopColor }));
    const rgb = selRed.c.match(/\d+/g).map(Number);
    assertTrue('選明天：小日曆選中格的框是紅色', selRed.flag && rgb[0] > rgb[1] && rgb[0] > rgb[2]);
    await r.ctx.close();
  }

  // 選今天
  {
    const { ctx, page } = await open(browser, '');
    const today = await page.evaluate(() => fmtDs(new Date()));
    const sel = await cellInfo(page, today);
    assertTrue('選今天：今天那格有粗框與 selected', sel && sel.cls.includes('selected') && sel.border === '2px');
    assertTrue('選今天：今天那格不重複畫小圓點', sel && !sel.hasDot);
    const label = await page.$eval('#step3-label', el => el.textContent);
    assertTrue('選今天：③標題是「今日清單」', label === '今日清單');
    const step1t = await page.$eval('#step1-label', el => el.textContent);
    assertTrue('選今天：①標題是「今天一定要去」', step1t === '今天一定要去');
    const todayWords = await page.evaluate(() => ({ region: document.getElementById('region-title-label').textContent, confirm: document.getElementById('btn-confirm-route').textContent, w: dayWord_() + '|' + listWord_() }));
    assertTrue('選今天：這些文字維持「今天」', todayWords.region === '今天可以跑的區' && todayWords.confirm === '確定今天的行程' && todayWords.w === '今天|今日清單');
    const anyFlag = await page.evaluate(() => document.querySelectorAll('.not-today-flag').length);
    assertTrue('選今天：畫面上沒有任何紅框', anyFlag === 0);
    await ctx.close();
  }

  // 選過去的日期（昨天）
  {
    const { ctx, page } = await open(browser, '');
    const y = await page.evaluate(() => { const t = new Date(); t.setDate(t.getDate() - 1); return { ds: fmtDs(t), day: t.getDate() }; });
    await ctx.close();
    const r = await open(browser, `?date=${y.ds}`);
    const label = await r.page.$eval('#step3-label', el => el.textContent);
    assertTrue(`選昨天：③標題是「${y.day}號清單」`, label === `${y.day}號清單`);
    await r.ctx.close();
  }

  await browser.close();
  server.close();
  console.log(`\n${passed}/${total} 通過`);
  process.exit(passed === total ? 0 : 1);
})().catch(e => { console.error(e); process.exit(1); });
