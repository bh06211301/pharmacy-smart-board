// 2026-12-31：回歸測試——planner.html 地圖標記要跟底圖分得開（使用者回報顏色跟地圖太相近要一直找）：
// ① 底圖壓成低飽和 ② 候選店標記夠大（scale ≥ 9）且有深色描邊 ③ 四階倍數顏色彼此差距夠大、
// 都不是原本的米色／琥珀 ④ 圖例點也有深色描邊。Google Maps 用假物件記錄參數，Worker API 全部 mock。
// 執行：NODE_PATH="<npx 快取的 node_modules>" node tools/test-planner-map-marker-contrast-playwright.cjs
const { chromium } = require('playwright');
const http = require('node:http');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 3193;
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

const FAKE_GMAPS = `
(() => {
  const gm = window.__gm = { mapOpts: null, markers: [] };
  class Map { constructor(el, o) { gm.mapOpts = o; } fitBounds() {} setCenter() {} setZoom() {} panTo() {} getCenter() { return {}; } getZoom() { return 11; } }
  class Marker { constructor(o) { gm.markers.push(o); } setMap() {} addListener() {} setIcon() {} setPosition() {} }
  class Circle { setMap() {} } class Polyline { setMap() {} } class InfoWindow { open() {} close() {} setContent() {} addListener() {} }
  class LatLngBounds { extend() {} } class Size { constructor(w, h) { this.width = w; this.height = h; } } class Point { constructor(x, y) { this.x = x; this.y = y; } }
  window.google = { maps: { Map, Marker, Circle, Polyline, InfoWindow, LatLngBounds, Size, Point, SymbolPath: { CIRCLE: 0 } } };
})();
`;

const PHARMACIES = [1, 2, 3, 4, 5].map(n => ({ id: 'C' + n, name: '測試' + n + '號藥局', lat: 25.05 + n * 0.005, lng: 121.6 + n * 0.005, status: '', owner: '' }));
const RECOMMENDED = [
  { id: 'C1', name: '測試1號藥局', ratio: 0.2, type: 'customer' },
  { id: 'C2', name: '測試2號藥局', ratio: 0.7, type: 'customer' },
  { id: 'C3', name: '測試3號藥局', ratio: 1.2, type: 'customer' },
  { id: 'C4', name: '測試4號藥局', ratio: 2.0, type: 'customer' },
  { id: 'C5', name: '測試5號藥局', ratio: 0, type: 'new-store' },
];

const hex = (c) => { const m = c.trim().match(/^#([0-9a-f]{6})$/i); return m ? [0, 2, 4].map(i => parseInt(m[1].slice(i, i + 2), 16)) : null; };
const dist = (a, b) => Math.sqrt(a.reduce((s, v, i) => s + (v - b[i]) ** 2, 0));

(async () => {
  const server = await startServer();
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { try { localStorage.setItem('smartroute_access_key', 'test-key'); } catch (e) {} });
  const page = await ctx.newPage();
  await page.addInitScript(FAKE_GMAPS);
  await page.route(`${WORKER}/**`, (route) => {
    const url = route.request().url();
    const body = url.includes('/pharmacies') ? { pharmacies: PHARMACIES }
      : url.includes('/api/plan') ? { ok: true, anchors: [], recommended: RECOMMENDED, todayPlanRows: [], todayPlanRemovedIds: [], config: {}, cachedAt: Date.now() }
      : {};
    return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(body) });
  });
  await page.goto(`http://localhost:${PORT}/planner.html?test=1`);
  await page.waitForFunction(() => typeof setViewMode === 'function' && planData && planData.recommended);
  await page.evaluate(() => setViewMode('map'));
  await page.waitForFunction(() => window.__gm.markers.length >= 5);

  const info = await page.evaluate(() => {
    const css = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
    return {
      styles: window.__gm.mapOpts.styles,
      markers: window.__gm.markers.map(m => ({ title: m.title, scale: m.icon && m.icon.scale, stroke: m.icon && m.icon.strokeColor, sw: m.icon && m.icon.strokeWeight, fill: m.icon && m.icon.fillColor })),
      ratio: [1, 2, 3, 4].map(n => css('--sr-map-ratio-' + n)), ink: css('--sr-ink'),
      legendBorder: getComputedStyle(document.querySelector('.map-legend-dot')).borderTopWidth,
    };
  });

  const sat = info.styles.find(s => !s.featureType && s.stylers.some(x => 'saturation' in x));
  assertTrue('底圖有套低飽和樣式（saturation ≤ -50）', sat && sat.stylers.find(x => 'saturation' in x).saturation <= -50);
  assertTrue('原本隱藏商家名稱標籤的設定還在', info.styles.some(s => s.featureType === 'poi' && s.elementType === 'labels'));

  const cands = info.markers.filter(m => /^測試[1-5]號藥局$/.test(m.title || ''));
  assertTrue('五家候選店都有畫出標記', cands.length === 5);
  assertTrue('候選店標記夠大（scale ≥ 9）', cands.every(m => m.scale >= 9));
  assertTrue('候選店標記有深色描邊（跟 --sr-ink 同色）', cands.every(m => m.stroke === info.ink && m.sw >= 1.5));

  const rgb = info.ratio.map(hex);
  assertTrue('四階倍數顏色都是有效色碼', rgb.every(Boolean));
  let minD = 999; for (let i = 0; i < 4; i++) for (let j = i + 1; j < 4; j++) minD = Math.min(minD, dist(rgb[i], rgb[j]));
  assertTrue(`四階顏色彼此差距夠大（最小 RGB 距離 ${Math.round(minD)} ≥ 85）`, minD >= 85);
  const oldColors = ['#C2B280', '#D9A756', '#D97757'].map(hex);
  assertTrue('不再使用原本跟底圖相近的米色／琥珀／橘（RGB 距離 ≥ 40）', rgb.slice(0, 3).every(c => oldColors.every(o => dist(c, o) >= 40)));
  assertTrue('標記填色確實取自四階顏色', ['C1', 'C2', 'C3', 'C4'].every((id, i) => cands.find(m => m.title === `測試${i + 1}號藥局`).fill === info.ratio[i]));
  assertTrue('圖例的點也有深色描邊', info.legendBorder === '2px');

  await browser.close();
  server.close();
  console.log(`\n${passed}/${total} 通過`);
  process.exit(passed === total ? 0 : 1);
})().catch(e => { console.error(e); process.exit(1); });
