// 報價系統分批3·對話A 任務2／3：把 quote-system/data/products/*.json 打包成 Worker 可以
// 直接 import 的 JS 模組（Worker 執行環境沒有檔案系統，不能在 runtime 讀本機檔案），並產出
// AppSheet 產品ID ↔ 檔名 的對照表。用品名比對；對不上的列印出來、不寫進對照表，交給使用者確認
// （TASKS-batch3.md 對話A第2項要求）。
//
// 用法：node build-quote-data.mjs（在 pharmacy-smart-board/ 底下執行）
// 產出：
//   pharmacy-smart-board/quote-products-data.js      — 完整產品 JSON，鍵＝檔名（不含 .json）
//   pharmacy-smart-board/quote-appsheet-map-data.js  — { 產品ID: 檔名 } 對照表（給 worker.js 用）
//   quote-system/data/products/_appsheet_map.json    — 同上對照表，存一份在 quote-system 方便人看
// 不會動到任何 Google 試算表、不會部署，純產檔案。

import fs from 'node:fs';
import path from 'node:path';

const PRODUCTS_DIR = path.join('..', 'quote-system', 'data', 'products');
const SHEET_PRODUCT_ID = '1tyJYRWVPl7F5kprBylR_WbbIVayIWQEUxdQ-2sCL-cM';

function readProductJsonFiles() {
  const entries = fs.readdirSync(PRODUCTS_DIR, { withFileTypes: true });
  const products = {};
  for (const e of entries) {
    // 只讀頂層 .json 檔，排除 _index.json 跟 _停售\ 子目錄（停售品不進報價工具）
    if (!e.isFile() || !e.name.endsWith('.json') || e.name === '_index.json' || e.name.startsWith('_')) continue;
    const key = e.name.slice(0, -5); // 去掉 .json，當作「檔名」
    const raw = fs.readFileSync(path.join(PRODUCTS_DIR, e.name), 'utf8');
    try {
      products[key] = { ...JSON.parse(raw), 檔名: key };
    } catch (err) {
      console.error(`跳過 ${e.name}：JSON 解析失敗 — ${err.message}`);
    }
  }
  return products;
}

// 2026-12-12 使用者確認：AppSheet 的「產品清單」其實就在 SHEET_PRODUCT（1tyJYRWVPl...）這份
// 試算表裡，分頁名稱「產品清單」（不是預設的「工作表1」型錄分頁），已經有 產品ID／產品名稱／
// 種類／備註／規格／產品條碼／建議售價／批發單價／產品圖片／成本 等欄位，不用新增。
// 同一個產品會有好幾個 產品ID（不同包裝款式各一筆，例如富美樂B錠有 6A/6AS/6B/6BS/...），
// 報價時以「產品名稱＋規格」合併成一個選項，批發單價取該組最常見的值，組內不一致的列出來
// 給使用者確認（不自動選、不猜）。
const STOPPED_SALE_NAMES_ = ['高單位綜合維他命B群', '通便樂腸溶錠', '新泰康退熱貼', '健兒脹氣膏'];

async function fetchAppsheetProducts() {
  const sheetParam = encodeURIComponent('產品清單');
  const url = `https://docs.google.com/spreadsheets/d/${SHEET_PRODUCT_ID}/gviz/tq?tqx=out:json&sheet=${sheetParam}`;
  const res = await fetch(url);
  const text = await res.text();
  const jsonStr = text.replace(/^.*?({.*}).*$/s, '$1');
  const data = JSON.parse(jsonStr);
  const cols = data?.table?.cols || [];
  const rows = data?.table?.rows || [];
  const colMap = {};
  cols.forEach((c, i) => { colMap[c.label] = i; });
  const get = (row, label) => { const i = colMap[label]; return i === undefined || !row.c[i] ? '' : (row.c[i].v ?? ''); };
  return rows.map(row => ({
    產品ID: String(get(row, '產品ID') || '').trim(),
    產品名稱: String(get(row, '產品名稱') || '').trim(),
    規格: String(get(row, '規格') || '').trim(),
    建議售價: Number(get(row, '建議售價')) || null,
    批發單價: Number(get(row, '批發單價')) || null,
    成本: Number(get(row, '成本')) || null,
    產品圖片: String(get(row, '產品圖片') || '').trim(),
  })).filter(r => r.產品ID && r.產品名稱 && !STOPPED_SALE_NAMES_.includes(r.產品名稱));
}

function normalizeName(s) {
  return String(s || '').replace(/[\s()（）／/]/g, '').toLowerCase();
}

// 2026-12-12 使用者確認的人工修正——程式自動比對（品名包含關係、mode多數值）在這幾組上
// 容易出錯或還沒驗證過，先手動鎖住，之後 AppSheet 資料改好了要記得回來拿掉。
//
// 1. 名稱打法不同、品名比對對不上，使用者確認同一個產品：
const MANUAL_NAME_OVERRIDES_ = {
  '樂寶益干': '朝鮮薊-德寶益干', // 使用者確認：AppSheet「樂寶益干」300顆5000元＝這份JSON
};
// 2. 組內批發單價不一致，使用者說要用哪個值（不要用 mode 自動選的）：
//    key＝正規化產品名稱::規格，跟 buildMap() 的 groupsByKey 用同一個 key 格式。
const MANUAL_PRICE_OVERRIDES_ = {
  // 富美樂B錠(富維康B-50) 100/粒：AppSheet 6A/6C 目前寫 450 是舊值（使用者會自己改成400），
  // 6B 寫 400；mode 會選到450（2票）但使用者說400才對，直接鎖定，不要再列出來給他確認。
  [normalizeName('富美樂B錠(富維康B-50)') + '::100/粒']: { 批發單價: 400 },
};

// 最常見值（mode）；都不一樣就回傳 null 並讓呼叫端記錄「不一致」
function mode(nums) {
  const valid = nums.filter(n => typeof n === 'number' && !isNaN(n));
  if (!valid.length) return { value: null, consistent: true };
  const counts = new Map();
  valid.forEach(n => counts.set(n, (counts.get(n) || 0) + 1));
  let best = valid[0], bestCount = 0;
  for (const [v, c] of counts.entries()) { if (c > bestCount) { best = v; bestCount = c; } }
  return { value: best, consistent: counts.size === 1 };
}

// 合併「產品名稱＋規格」成一組，再用品名比對到 quote-system 的產品 JSON（「檔名」）
function buildMap(appsheetProducts, jsonProducts) {
  const jsonByNormName = {};
  for (const [key, p] of Object.entries(jsonProducts)) {
    jsonByNormName[normalizeName(p['產品名稱'])] = key;
  }

  const groupsByKey = new Map(); // "正規化產品名稱::規格" -> variants[]
  for (const row of appsheetProducts) {
    const gKey = normalizeName(row.產品名稱) + '::' + row.規格;
    if (!groupsByKey.has(gKey)) groupsByKey.set(gKey, []);
    groupsByKey.get(gKey).push(row);
  }

  // 2026-12-12 實測發現：AppSheet 的品名常是縮寫（例如「維生素D3」「渼聖能B12」），跟 JSON
  // 裡完整品名（「維頓維生素D3 800IU軟膠囊」「渼維能B12膠囊食品」）兜不起來，exact match
  // 只對上17/36——改成「其中一邊的正規化字串包含另一邊」，對不上的才列出來給使用者確認。
  function findJsonKey(appsheetName) {
    if (MANUAL_NAME_OVERRIDES_[appsheetName]) return MANUAL_NAME_OVERRIDES_[appsheetName];
    const norm = normalizeName(appsheetName);
    if (jsonByNormName[norm]) return jsonByNormName[norm];
    for (const [jNorm, key] of Object.entries(jsonByNormName)) {
      if (jNorm.includes(norm) || norm.includes(jNorm)) return key;
    }
    return null;
  }

  const groups = [];
  const unmatchedAppsheetNames = [];
  for (const [gKey, variants] of groupsByKey.entries()) {
    const sample = variants[0];
    const jsonKey = findJsonKey(sample.產品名稱);
    if (!jsonKey) {
      unmatchedAppsheetNames.push({ 產品名稱: sample.產品名稱, 規格: sample.規格, 建議售價: sample.建議售價, 產品ID列表: variants.map(v => v.產品ID) });
      continue;
    }
    const priceOverride = MANUAL_PRICE_OVERRIDES_[gKey];
    const price = priceOverride?.批發單價 !== undefined
      ? { value: priceOverride.批發單價, consistent: true }
      : mode(variants.map(v => v.批發單價));
    const sell = mode(variants.map(v => v.建議售價));
    const cost = mode(variants.map(v => v.成本));
    const photo = variants.map(v => v.產品圖片).find(Boolean) || '';
    // 代表產品ID：批發單價最常見值（或人工鎖定值）所屬的第一個變體；人工鎖定時找不到剛好等於
    // 該值的變體也沒關係，退回 sample——代表產品ID只是「寫入報價表時用哪一筆的ID」，批發單價
    // 本身已經是鎖定值，不受代表ID選到誰影響。
    const representative = variants.find(v => v.批發單價 === price.value) || sample;
    groups.push({
      檔名: jsonKey,
      代表產品ID: representative.產品ID,
      批發單價: price.value,
      批發單價不一致: !price.consistent,
      建議售價: sell.value,
      建議售價不一致: !sell.consistent,
      成本: cost.value,
      成本不一致: !cost.consistent,
      產品圖片: photo,
      variants: variants.map(v => ({ 產品ID: v.產品ID, 規格: v.規格, 批發單價: v.批發單價, 建議售價: v.建議售價, 成本: v.成本 })),
    });
  }

  const matchedJsonKeys = new Set(groups.map(g => g.檔名));
  const unmatchedJsonFiles = Object.keys(jsonProducts).filter(k => !matchedJsonKeys.has(k));

  return { groups, unmatchedAppsheetNames, unmatchedJsonFiles };
}

async function main() {
  const jsonProducts = readProductJsonFiles();
  console.log(`讀到 ${Object.keys(jsonProducts).length} 個產品 JSON（已排除 _停售/）`);

  const appsheetProducts = await fetchAppsheetProducts();
  console.log(`AppSheet 產品清單共 ${appsheetProducts.length} 列`);

  const { groups, unmatchedAppsheetNames, unmatchedJsonFiles } = buildMap(appsheetProducts, jsonProducts);
  console.log(`合併出 ${groups.length} 組（名稱＋規格），AppSheet對不上JSON ${unmatchedAppsheetNames.length} 組，JSON對不上AppSheet ${unmatchedJsonFiles.length} 個`);

  const priceInconsistent = groups.filter(g => g.批發單價不一致 || g.建議售價不一致 || g.成本不一致);
  if (priceInconsistent.length) {
    console.log('--- 組內價格不一致，請確認（目前先用最常見值，不一致的沒有自動選）---');
    priceInconsistent.forEach(g => console.log(`  檔名=${g.檔名}　批發單價不一致=${g.批發單價不一致}　建議售價不一致=${g.建議售價不一致}　成本不一致=${g.成本不一致}　variants=${JSON.stringify(g.variants)}`));
  }
  if (unmatchedAppsheetNames.length) {
    console.log('--- AppSheet 有、JSON 沒有對應檔案（請確認是不是名稱打法不同）---');
    unmatchedAppsheetNames.forEach(r => console.log(`  產品名稱=「${r.產品名稱}」規格=「${r.規格}」產品ID=${r.產品ID列表.join(',')}`));
  }
  if (unmatchedJsonFiles.length) {
    console.log('--- JSON 有、AppSheet 沒有對應產品（這些產品目前無法在報價工具顯示價格）---');
    unmatchedJsonFiles.forEach(k => console.log(`  檔名=${k}`));
  }

  // Worker 用的對照表：檔名 -> {代表產品ID, 批發單價, 建議售價, 成本, 產品圖片}
  const quoteAppsheetMap = {};
  groups.forEach(g => {
    quoteAppsheetMap[g.檔名] = {
      產品ID: g.代表產品ID, 批發單價: g.批發單價, 建議售價: g.建議售價, 成本: g.成本, 產品圖片: g.產品圖片,
    };
  });

  fs.writeFileSync(
    path.join('.', 'quote-products-data.js'),
    `// 自動產生，勿手動編輯——改 quote-system/data/products/*.json 後重跑 build-quote-data.mjs\n` +
    `export const QUOTE_PRODUCTS = ${JSON.stringify(jsonProducts, null, 2)};\n`
  );
  fs.writeFileSync(
    path.join('.', 'quote-appsheet-map-data.js'),
    `// 自動產生，勿手動編輯——改 quote-system/data/products/*.json 或 AppSheet 產品清單後重跑 build-quote-data.mjs\n` +
    `// 檔名 -> {產品ID(代表變體), 批發單價, 建議售價, 成本, 產品圖片}（同名同規格的多個包裝款式已合併，見\n` +
    `// build-quote-data.mjs 執行時印出的「組內價格不一致」清單）\n` +
    `export const QUOTE_APPSHEET_MAP = ${JSON.stringify(quoteAppsheetMap, null, 2)};\n`
  );
  fs.writeFileSync(
    path.join(PRODUCTS_DIR, '_appsheet_map.json'),
    JSON.stringify({ groups, unmatchedAppsheetNames, unmatchedJsonFiles }, null, 2)
  );
  console.log('已寫出 quote-products-data.js、quote-appsheet-map-data.js、_appsheet_map.json');
}

main().catch(e => { console.error(e); process.exit(1); });
