// 報價系統分批3·對話A 任務2／3：把 quote-system/data/products/*.json 打包成 Worker 可以
// 直接 import 的 JS 模組（Worker 執行環境沒有檔案系統，不能在 runtime 讀本機檔案），並產出
// AppSheet 產品ID ↔ 檔名 的對照表。用品名比對；對不上的列印出來、不寫進對照表，交給使用者確認
// （TASKS-batch3.md 對話A第2項要求）。
//
// 2026-12-12 使用者決定：同一個產品有多種包裝規格在賣時（例如富美樂B錠50粒/100粒），報價
// 選單要列出多個可分開點選的規格選項，各自帶自己的批發價——所以輸出單位是「(品名正規化::
// AppSheet規格)」一組，不是「檔名」一組；一個檔名可以對應到好幾組（多規格），也可以沒有檔名
// （NO_JSON_PRODUCT_NAMES_，還沒建檔但在賣的產品）。
//
// 用法：node build-quote-data.mjs（在 pharmacy-smart-board/ 底下執行）
// 產出：
//   pharmacy-smart-board/quote-products-data.js      — 完整產品 JSON，鍵＝檔名（不含 .json）
//   pharmacy-smart-board/quote-appsheet-map-data.js  — QUOTE_APPSHEET_GROUPS 陣列（給 worker.js 用）
//   quote-system/data/products/_appsheet_map.json    — 同上＋對不上的清單，存一份方便人看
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
  '新葉黃素第二代膠囊(易晶明)': '葉黃素-新葉黃素第二代膠囊(易晶明)', // JSON內字順顛倒：易晶明（新葉黃素第二代膠囊）
  '舒伯特葡萄糖': '葡萄糖-舒伯特葡萄糖',
  '諾力維他鈣': '葡萄糖胺-諾立維他鈣', // 使用者確認：AppSheet「力」是打錯字，應為「立」
  '寶貝虎葡萄糖': '葡萄糖-寶貝虎葡萄糖',
  '渼聖能B12': 'B12-渼維能B12膠囊食品', // 使用者確認：正確名稱是「渼維能」，AppSheet待改
};

// 2. 還在賣但 quote-system/data/products/ 還沒建檔的產品——報價清單照樣要顯示（品名/規格/
//    價格取 AppSheet），但沒有產品詳細頁可連（前端點了不跳頁，沒有成分/研究/競品資料）。
const NO_JSON_PRODUCT_NAMES_ = ['強力褐藻醣膠'];

// 3. 組內批發單價不一致，使用者說要用哪個值（不要用 mode 自動選的）：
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

// 合併「產品名稱＋規格」成一組，再用品名比對到 quote-system 的產品 JSON（「檔名」）。
// 一個 group＝報價選單裡一個可點選的項目，不是一個檔名一個——同檔名多規格會輸出多組。
function buildMap(appsheetProducts, jsonProducts) {
  const jsonByNormName = {};
  for (const [key, p] of Object.entries(jsonProducts)) {
    jsonByNormName[normalizeName(p['產品名稱'])] = key;
  }

  // 2026-12-12 實測發現：AppSheet 的品名常是縮寫（例如「維生素D3」），跟 JSON 裡完整品名
  // （「維頓維生素D3 800IU軟膠囊」）兜不起來，exact match 只對上17/36——改成「其中一邊的
  // 正規化字串包含另一邊」，對不上的才列出來給使用者確認。
  function findJsonKey(appsheetName) {
    if (MANUAL_NAME_OVERRIDES_[appsheetName]) return MANUAL_NAME_OVERRIDES_[appsheetName];
    const norm = normalizeName(appsheetName);
    if (jsonByNormName[norm]) return jsonByNormName[norm];
    for (const [jNorm, key] of Object.entries(jsonByNormName)) {
      if (jNorm.includes(norm) || norm.includes(jNorm)) return key;
    }
    return null;
  }

  // 2026-12-12 使用者要求的二次合併：先各自判斷每一列對到哪個檔名，再用「檔名＋規格」
  // （不是原始的「AppSheet產品名稱＋規格」）重新分組——這樣「諾力維他鈣」(1B-1F) 跟打字
  // 不同的「諾立維他鈣」(1A) 雖然 AppSheet 名稱不同，只要對到同一個檔名同一個規格，就會
  // 合併成一個報價選項，不會因為名稱打法不同而被拆成兩個看起來一樣的選項。
  // NO_AUTO_MERGE_NAMES_：使用者說「先不動，等我確認哪個價格是現行的」的例外——即使對到
  // 同一個檔名同規格，也保留原始AppSheet名稱當區分，不要自動合併掉。
  const NO_AUTO_MERGE_NAMES_ = new Set(['樂寶益干', '德寶益干']);

  const resolvedGroupsByKey = new Map(); // 最終合併key -> variants[]
  const unmatchedAppsheetNames = [];
  for (const row of appsheetProducts) {
    const isExtra = NO_JSON_PRODUCT_NAMES_.includes(row.產品名稱);
    const jsonKey = isExtra ? null : findJsonKey(row.產品名稱);
    if (!isExtra && !jsonKey) {
      unmatchedAppsheetNames.push(row);
      continue;
    }
    const mergeKey = isExtra
      ? ('EXTRA::' + normalizeName(row.產品名稱) + '::' + row.規格)
      : (jsonKey + '::' + row.規格 + (NO_AUTO_MERGE_NAMES_.has(row.產品名稱) ? '::' + row.產品名稱 : ''));
    if (!resolvedGroupsByKey.has(mergeKey)) resolvedGroupsByKey.set(mergeKey, { isExtra, jsonKey, variants: [] });
    resolvedGroupsByKey.get(mergeKey).variants.push(row);
  }

  const groups = [];
  for (const { isExtra, jsonKey, variants } of resolvedGroupsByKey.values()) {
    const sample = variants[0];

    // 人工鎖定批發單價：找這組裡任何一個變體自己的「正規化名稱::規格」是不是被鎖定過
    // （鎖定表還是用原始AppSheet名稱key，跟合併後用什麼key分組無關，分開判斷）。
    const priceOverride = variants.map(v => MANUAL_PRICE_OVERRIDES_[normalizeName(v.產品名稱) + '::' + v.規格]).find(Boolean);
    const price = priceOverride?.批發單價 !== undefined
      ? { value: priceOverride.批發單價, consistent: true }
      : mode(variants.map(v => v.批發單價));
    const sell = mode(variants.map(v => v.建議售價));
    const cost = mode(variants.map(v => v.成本));
    // 代表產品ID：批發單價最常見值（或人工鎖定值）所屬的第一個變體；人工鎖定時找不到剛好等於
    // 該值的變體也沒關係，退回 sample——代表產品ID只是「寫入報價表時用哪一筆的ID」，批發單價
    // 本身已經是鎖定值，不受代表ID選到誰影響。
    const representative = variants.find(v => v.批發單價 === price.value) || sample;

    groups.push({
      檔名: jsonKey, // null＝沒有JSON可連詳細頁（extra 產品）
      品名: isExtra ? sample.產品名稱 : null, // 一般有JSON的從JSON取品名；extra才用AppSheet的
      規格: sample.規格, // AppSheet原始規格字串，同檔名多組時用這個分辨規格選項
      代表產品ID: representative.產品ID,
      全部產品ID: variants.map(v => v.產品ID), // worker.js 建「產品ID -> 這組」反查表要用到，不只代表ID
      批發單價: price.value,
      批發單價不一致: !price.consistent,
      建議售價: sell.value,
      建議售價不一致: !sell.consistent,
      成本: cost.value,
      成本不一致: !cost.consistent,
      variants: variants.map(v => ({ 產品ID: v.產品ID, 規格: v.規格, 批發單價: v.批發單價, 建議售價: v.建議售價, 成本: v.成本 })),
    });
  }

  const matchedJsonKeys = new Set(groups.map(g => g.檔名).filter(Boolean));
  const unmatchedJsonFiles = Object.keys(jsonProducts).filter(k => !matchedJsonKeys.has(k));

  // 保險檢查：同一個檔名＋同一個規格字串出現兩組——不是正常的多包裝規格（那種規格字串本來
  // 就不同，不會撞在一起），是真的重複資料或打錯。2026-12-12 實測踩到一個：AppSheet
  // 「樂寶益干」(44A,批發2300) 跟「德寶益干」(24A,批發2100) 兩筆名稱不同但規格同樣是300/顆、
  // 建議售價同樣5000，疑似同一個產品被重複key成兩筆；使用者還沒確認要不要清掉其中一筆，
  // 這裡先各自列成一個報價選項，不自動合併/不自動刪，只印出來提醒。
  const dupCheck = {};
  groups.filter(g => g.檔名).forEach(g => {
    const k = g.檔名 + '::' + g.規格;
    (dupCheck[k] = dupCheck[k] || []).push(g);
  });
  const duplicateSameSpec = Object.entries(dupCheck).filter(([, gs]) => gs.length > 1);

  return { groups, unmatchedAppsheetNames, unmatchedJsonFiles, duplicateSameSpec };
}

async function main() {
  const jsonProducts = readProductJsonFiles();
  console.log(`讀到 ${Object.keys(jsonProducts).length} 個產品 JSON（已排除 _停售/）`);

  const appsheetProducts = await fetchAppsheetProducts();
  console.log(`AppSheet 產品清單共 ${appsheetProducts.length} 列`);

  const { groups, unmatchedAppsheetNames, unmatchedJsonFiles, duplicateSameSpec } = buildMap(appsheetProducts, jsonProducts);
  console.log(`合併出 ${groups.length} 組報價選項，AppSheet對不上JSON ${unmatchedAppsheetNames.length} 組，JSON對不上AppSheet ${unmatchedJsonFiles.length} 個`);

  if (duplicateSameSpec.length) {
    console.log('--- ⚠ 同檔名同規格出現兩組，疑似AppSheet重複資料，請確認要不要清掉其中一筆 ---');
    duplicateSameSpec.forEach(([key, gs]) => console.log(`  ${key}　共${gs.length}組：${JSON.stringify(gs.map(g => g.variants))}`));
  }

  const priceInconsistent = groups.filter(g => g.批發單價不一致 || g.建議售價不一致 || g.成本不一致);
  if (priceInconsistent.length) {
    console.log('--- 組內價格不一致，請確認（目前先用最常見值，不一致的沒有自動選）---');
    priceInconsistent.forEach(g => console.log(`  檔名=${g.檔名}　規格=${g.規格}　批發單價不一致=${g.批發單價不一致}　建議售價不一致=${g.建議售價不一致}　成本不一致=${g.成本不一致}　variants=${JSON.stringify(g.variants)}`));
  }
  if (unmatchedAppsheetNames.length) {
    console.log('--- AppSheet 有、JSON 沒有對應檔案（請確認是不是名稱打法不同）---');
    unmatchedAppsheetNames.forEach(r => console.log(`  產品名稱=「${r.產品名稱}」規格=「${r.規格}」產品ID=${r.產品ID}`));
  }
  if (unmatchedJsonFiles.length) {
    console.log('--- JSON 有、AppSheet 沒有對應產品（這些產品目前無法在報價工具顯示價格）---');
    unmatchedJsonFiles.forEach(k => console.log(`  檔名=${k}`));
  }

  fs.writeFileSync(
    path.join('.', 'quote-products-data.js'),
    `// 自動產生，勿手動編輯——改 quote-system/data/products/*.json 後重跑 build-quote-data.mjs\n` +
    `export const QUOTE_PRODUCTS = ${JSON.stringify(jsonProducts, null, 2)};\n`
  );
  fs.writeFileSync(
    path.join('.', 'quote-appsheet-map-data.js'),
    `// 自動產生，勿手動編輯——改 quote-system/data/products/*.json 或 AppSheet 產品清單後重跑 build-quote-data.mjs\n` +
    `// 一個元素＝報價選單一個可點選項目（同一個檔名可能出現多筆，各自代表一種包裝規格）：\n` +
    `// {檔名(null=沒有JSON詳細頁), 品名(只有檔名=null時才有值), 規格, 代表產品ID, 全部產品ID,\n` +
    `//  批發單價, 建議售價, 成本, ...不一致旗標}。worker.js 用 全部產品ID 建「產品ID -> 這組」\n` +
    `// 的反查表，不是只用代表產品ID。\n` +
    `export const QUOTE_APPSHEET_GROUPS = ${JSON.stringify(groups, null, 2)};\n`
  );
  fs.writeFileSync(
    path.join(PRODUCTS_DIR, '_appsheet_map.json'),
    JSON.stringify({ groups, unmatchedAppsheetNames, unmatchedJsonFiles, duplicateSameSpec }, null, 2)
  );
  console.log('已寫出 quote-products-data.js、quote-appsheet-map-data.js、_appsheet_map.json');
}

main().catch(e => { console.error(e); process.exit(1); });
