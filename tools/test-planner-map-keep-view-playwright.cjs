// 2026-12-29：回歸測試——planner.html 地圖在「加入／移除行程」造成重畫時，不得重新 fitBounds
// （會把使用者目前的中心與縮放縮小回全部標記）。只有第一次畫、切到地圖檢視、換篩選、算完路線
// 才重新框住。Google Maps 用假物件（計次 fitBounds／setCenter／setZoom），Worker API 全部 mock，
// 不連正式 Worker、不寫正式資料。
// 執行：NODE_PATH="<npx 快取的 node_modules>" node tools/test-planner-map-keep-view-playwright.cjs
const { chromium } = require('playwright');
const http = require('node:http');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 3190;
const WORKER = 'http://127.0.0.1:8787'; // worker-url.js 在 localhost 時指向這裡，全部攔截成 mock
const MIME_ = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8' };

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

// 假的 google.maps：只實作 planner.html 用到的那些，並把呼叫次數記在 window.__gm。
const FAKE_GMAPS = `
(() => {
  const gm = window.__gm = { fit: 0, setCenter: 0, setZoom: 0, panTo: 0, maps: [], markers: 0 };
  class Map { constructor(el, o) { this.el = el; this.center = o.center; this.zoom = o.zoom; gm.maps.push(this); }
    fitBounds() { gm.fit++; this.zoom = 11; this.center = { lat: 0, lng: 0 }; }
    setCenter(c) { gm.setCenter++; this.center = c; } setZoom(z) { gm.setZoom++; this.zoom = z; }
    panTo() { gm.panTo++; } getCenter() { return this.center; } getZoom() { return this.zoom; } }
  class Marker { constructor() { gm.markers++; } setMap() {} addListener() {} setIcon() {} setPosition() {} }
  class Circle { constructor() {} setMap() {} }
  class Polyline { constructor() {} setMap() {} }
  class InfoWindow { open() {} close() {} setContent() {} addListener() {} }
  class LatLngBounds { extend() {} }
  class Size { constructor(w, h) { this.width = w; this.height = h; } }
  class Point { constructor(x, y) { this.x = x; this.y = y; } }
  window.google = { maps: { Map, Marker, Circle, Polyline, InfoWindow, LatLngBounds, Size, Point, SymbolPath: { CIRCLE: 0 } } };
})();
`;

const PHARMACIES = [
  { id: 'C1', name: '測試一號藥局', lat: 25.07, lng: 121.60, status: '', owner: '' },
  { id: 'C2', name: '測試二號藥局', lat: 25.08, lng: 121.66, status: '', owner: '' },
  { id: 'C3', name: '測試三號藥局', lat: 25.05, lng: 121.70, status: '', owner: '' },
];

async function mockApis(page) {
  await page.route(`${WORKER}/**`, async (route) => {
    const url = route.request().url();
    const json = (obj) => route.fulfill({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(obj) });
    if (url.includes('/pharmacies')) return json({ pharmacies: PHARMACIES });
    if (url.includes('/api/plan')) return json({ ok: true, anchors: [], recommended: [], todayPlanRows: [], todayPlanRemovedIds: [], config: {}, cachedAt: Date.now() });
    if (url.includes('/api/today-plan')) return json({ success: true, updatedAt: 'U1' });
    if (url.includes('/access-check')) return json({ ok: true });
    return json({});
  });
}

(async () => {
  const server = await startServer();
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  await ctx.addInitScript(() => { try { localStorage.setItem('smartroute_access_key', 'test-key'); } catch (e) {} });
  await page.addInitScript(FAKE_GMAPS);
  await mockApis(page);
  const errors = []; page.on("console", m => { if (m.type()==="error") console.log("CONSOLE", m.text().slice(0,160)); });
  page.on('pageerror', e => errors.push(String(e)));

  await page.goto(`http://localhost:${PORT}/planner.html?test=1`);
  await page.waitForFunction(() => typeof setViewMode === 'function' && typeof addAnchor === 'function' && allPharmaciesCache !== undefined);
  await page.waitForTimeout(500);

  // 1. 切到地圖檢視但還沒有任何標記：沒東西可框，不 fit；旗標要留著（資料晚到時第一次有標記要 fit）
  await page.evaluate(() => setViewMode('map'));
  await page.waitForTimeout(500);
  assertTrue('地圖還沒有標記時不會 fit', (await page.evaluate(() => window.__gm.fit)) === 0);
  await page.evaluate(async () => { await addAnchor({ id: 'C3', name: '測試三號藥局', source: '手動' }); });
  await page.waitForFunction(() => window.__gm.fit >= 1);
  const fitAfterOpen = await page.evaluate(() => window.__gm.fit);
  assertTrue('第一次有標記的重畫會框住標記（fit = 1）', fitAfterOpen === 1);

  // 2. 使用者自己縮放、移動到別處（模擬）
  await page.evaluate(() => { const m = window.__gm.maps[0]; m.zoom = 16; m.center = { lat: 25.0701, lng: 121.6001 }; });

  // 3. 加入今天行程（會觸發 renderMap 重畫）：不可以再 fit，中心與縮放維持
  await page.evaluate(async () => { await addAnchor({ id: 'C1', name: '測試一號藥局', source: '手動' }); });
  await page.waitForTimeout(400);
  let st = await page.evaluate(() => ({ fit: window.__gm.fit, zoom: window.__gm.maps[0].zoom, lat: window.__gm.maps[0].center.lat, setCenter: window.__gm.setCenter, setZoom: window.__gm.setZoom }));
  assertTrue('加入行程後沒有重新 fitBounds', st.fit === fitAfterOpen);
  assertTrue('加入行程後縮放維持 16', st.zoom === 16);
  assertTrue('加入行程後中心維持原位', Math.abs(st.lat - 25.0701) < 1e-9);
  assertTrue('加入行程沒有呼叫 setCenter／setZoom', st.setCenter === 0 && st.setZoom === 0);

  // 4. 再加一家、再移除一家：同樣維持
  await page.evaluate(async () => { await addAnchor({ id: 'C2', name: '測試二號藥局', source: '手動' }); });
  await page.waitForTimeout(300);
  await page.evaluate(async () => { await removeAnchor('C2'); });
  await page.waitForTimeout(300);
  st = await page.evaluate(() => ({ fit: window.__gm.fit, zoom: window.__gm.maps[0].zoom }));
  assertTrue('再加入、移除行程後仍沒有 fitBounds', st.fit === fitAfterOpen);
  assertTrue('再加入、移除行程後縮放仍是 16', st.zoom === 16);

  // 5. 重畫確實有發生（不是因為根本沒畫才維持）：marker 計數有增加
  const markers = await page.evaluate(() => window.__gm.markers);
  assertTrue('加入行程後地圖有重畫標記（marker 計數 > 0）', markers > 0);

  // 6. 換篩選（setFilterMode）是明確的視角改變，要重新 fit
  await page.evaluate(() => setFilterMode('radius'));
  await page.waitForTimeout(400);
  st = await page.evaluate(() => ({ fit: window.__gm.fit }));
  assertTrue('換篩選後會重新 fit', st.fit === fitAfterOpen + 1);

  // 7. 切到清單再切回地圖：重新 fit
  await page.evaluate(() => setViewMode('list'));
  await page.evaluate(() => setViewMode('map'));
  await page.waitForTimeout(400);
  st = await page.evaluate(() => ({ fit: window.__gm.fit }));
  assertTrue('清單切回地圖後會重新 fit', st.fit === fitAfterOpen + 2);

  assertTrue('過程中沒有未捕捉的頁面錯誤', errors.length === 0);
  if (errors.length) console.error(errors.join('\n'));

  await browser.close();
  server.close();
  console.log(`\n${passed}/${total} 通過`);
  process.exit(passed === total ? 0 : 1);
})().catch(e => { console.error(e); process.exit(1); });
