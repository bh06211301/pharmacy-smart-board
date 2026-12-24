// ============================================================
// 藥局業務智能 Worker v3
// 新增：POST/GET /customer-status — 客戶狀態管理（死客戶標記）
// 2026-10-24：死客戶／負責人(我/老爸) 改讀寫 新客戶資料表_AppSheet 的 停用(Z)/負責人(AA) 欄，
//            取代原本的「客戶狀態」分頁代理與 dad:pharmacies KV（見下方【/customer-status】【/dad-pharmacies】）
// ============================================================
// 環境變數：
//   GEMINI_API_KEY
//   SHEET_PHARMACY  = 1qJ62K5Hd2bKP9DdQTjwJOOy0njNICMSPiayW7YJZdNM
//   SHEET_VISIT     = 10rofUuKtji4tKGyUv6cvbsiTEq1ynRP0zJxohc3l68U
//   SHEET_PRODUCT   = 1tyJYRWVPl7F5kprBylR_WbbIVayIWQEUxdQ-2sCL-cM
//   SHEET_ORDER     = 13HB7e9mzL0H6Nhfyl-AKhjO8M_GElnqPldTk-u-0ni8
// ============================================================

import { PLANNER_CONFIG } from './planner-config.js';
import { parseIcsEvents_ } from './ics-utils.js';
import { parseOrderNoDate } from './shelf-expiry-logic.js';
import {
  ORDER_SHEET_COLUMN_TYPES_,
  ORDER_MASTER_SHEET_COLUMN_TYPES_,
  parseExportCsv_,
  exportRowsToGvizShape_,
  validateCsvHeader_,
  groupOrdersForTimeline_,
} from './order-csv-reader.js';
import {
  ACCESS_KEY_HEADER_,
  ACCESS_GUARD_RESPONSE_HEADER_,
  DEFAULT_ALLOWED_ORIGIN_,
  evaluateAccessGuard_,
  buildAllowedOriginList_,
  buildCorsHeaders_,
  normalizeCorsRestrict_,
  applyGuardResponseHeaders_,
} from './worker-access-guard.js';
import {
  findLatestStageHistoryEventForStore_,
  buildUndoneSummary_,
  runFunnelUndo_,
} from './funnel-undo-logic.js';
import { runFunnelCreateCustomer_ } from './funnel-create-customer-logic.js';
import { runFieldCreateCustomer_ } from './field-create-customer-logic.js';
import { buildDepartureBrief_, buildArrivalBrief_, parsePosition_, parseMaxKm_, DEMO_BRIEF_INPUT_, extractNextReminder_ } from './departure-brief-logic.js';
// 報價系統分批3（2026-12-12，見 ../quote-system/CLAUDE.md、SPEC.md、TASKS-batch3.md 對話A）：
// 產品資料跟 AppSheet 產品ID 對照表都是建置腳本（build-quote-data.mjs）產出的靜態 JS，不是
// runtime 讀檔——Worker 執行環境沒有檔案系統。改了 quote-system/data/products/*.json 或
// AppSheet 產品清單之後，要重跑 `node build-quote-data.mjs` 再部署，這兩個檔案才會更新。
import { QUOTE_PRODUCTS } from './quote-products-data.js';
import { QUOTE_APPSHEET_GROUPS } from './quote-appsheet-map-data.js';

const GEMINI_MODEL = 'gemini-3.5-flash-lite';
const GEMINI_MODEL_PRO = 'gemini-3.5-flash-lite';
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
const GEMINI_URL_PRO = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL_PRO}:generateContent`;

// 2026-11-09 外勤模式規格安全整頓：這三支 GAS exec 網址原本直接寫死在這個檔案裡，而這個 repo
// 是 public——等於任何人都看得到。改成 wrangler secret（env.GAS_URL／env.GAS_VISIT_URL／
// env.SCREENING_API_URL），呼叫處對應改讀 env，不再用這三個模組常數。
// 新開藥局篩選（new-pharmacy-screening）的 Web App，讀「藥局每日異動追蹤」篩選分頁。
// 這份試算表沒有開「知道連結的人可檢視」（跟其他 SHEET_* 不同），gviz 直接讀會是登入頁，
// 改用它自己的 doGet API（已經是 FIELD 對應好的 JSON，含 stage/stageDate），密碼走 wrangler secret：SCREENING_API_TOKEN

// 2026-11-30（feature/worker-access-guard）：這裡的 Access-Control-Allow-Origin 不再是真正生效的
// 值——json()／各處直接用 CORS_HEADERS 組 Response 的地方，最後都會在 fetch() 的單一出口被
// withGuardHeaders_() 蓋掉 Access-Control-Allow-* 跟 Content-Type（蓋成依請求 Origin 算出來的
// 限制值，見 worker-access-guard.js 的 buildCorsHeaders_）。這個常數留著只是給 Content-Type
// 之類沒被蓋掉前的預設值用，Allow-Origin 的 '*' 不會真的被送出去。
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
};

// ============================================================
// ★ 資料合約（前後端共同依賴，修改前必讀）
// ============================================================
//
// 【待辦事項欄位 — todos-v2 KV 儲存格式】
//   id, task, quadrant, pharmacyId, pharmacyName,
//   scheduledDate, done, doneAt,
//   resolution,          ← 解決方案（前端 saveResolution 寫入此欄位）
//   aiSuggestions,       ← AI 建議準備事項陣列
//   relatedTodoIds,      ← 關聯待辦 id 陣列
//   sourceVisitId, sourceVisitDate,
//   type,                ← return_receipt | get_receipt | revisit | prepare | follow_up | other
//   source,
//   createdAt
//
// 【有效象限值】前端 QMETA 與此處 AI prompt 必須一致
//   ui | ii | iii | iv | pool | dad | invoice
//   AI 只建議前五種（dad / invoice 由系統自動設定）
//   2026-10-23 拿掉 pending_newph／newph：從沒接過真的資料來源的空殼篩選機制，
//   新開藥局篩選改用 new-pharmacy-screening（screening.html）那一套
//
// 【/today-orders — 今日出貨清單（訂單主檔）】
//   GET  → { ok, date, orders: [{orderNo,storeCode,storeName,totalAmount,status}] }
//   SHEET_ORDER_MASTER = 1qa5aqeAPZlo8hyNMA6xD4VCk334B3pnhKyLSkBbhcmo
//
// 【/invoice-tasks — 帳務清單（寄單/請款）】
//   GET  → { ok, invoicing:[...], collection:[...] }
//   invoicing : 紅單實體狀態=寄賣中(資料夾) AND 今月 >= 訂單月+7
//   collection: 紅單實體狀態=待請款(已寄單)
//
// 【POST /add-visit 期望欄位】
//   action, visitId, pharmacyName, date, purpose, content
//   ↑ index.html 的 submitNewVisit 與 field.html 的打卡送出都必須傳這些欄位
//   注意：pharmacyId 前端有傳但 handleAddVisit 不轉送（GAS 拜訪紀錄表無此欄）
//
// 【/calendar-plan — 月曆計畫 KV 持久化】
//   GET  → { ok, plan: { "2026-07-07": { pharmacies:[{id,name,address}], route:{...} } } }
//   PUT  → body: { plan: {...} }，回傳 { ok }
//   KV key: calendar:plan
//
// 【/customer-status — 死客戶標記，2026-10-24 改為讀寫主表「停用」欄】
//   GET  → { ok, statuses: { [Customer_ID]: {status:'dead', note} } }（讀 /pharmacies 的 deadReason，非空才列入）
//   POST → body: { id, status:'dead'|'active', note }，寫入 env.GAS_VISIT_URL action:'updatePharmacyFlag' field:'dead'
//          status='dead' 且 note 空白時預設寫入「死客戶」（欄位只要非空值就算死客戶，不能寫空字串）
//
// 【/dad-pharmacies — 爸爸客戶清單，2026-10-24 改為讀寫主表「負責人」欄】
//   GET  → { ok, ids: ['C116',...] }（讀 /pharmacies 裡 owner === '老爸' 的 id）
//   POST → body: { id, action: 'add'|'remove' }，回傳 { ok, ids }
//          寫入 env.GAS_VISIT_URL action:'updatePharmacyFlag' field:'dad'，value 為 '老爸'（add）或 ''（remove，預設即我）
//
// ============================================================

// ============================================================
// 路由
// ============================================================
//
// 【存取保護（feature/worker-access-guard，2026-11-30）】
// 每台裝置存取金鑰 + CORS 限制，先觀察後強制。判斷邏輯都在 worker-access-guard.js（純函式，
// 已有獨立單元測試），這裡只負責：算出這次請求的 CORS 標頭、跑一次 evaluateAccessGuard_()、
// 依結果決定要不要擋，最後把 CORS 標頭跟 X-Access-Guard 標頭蓋到實際回應上——不管回應是正常
// 路由結果、401、還是 500 錯誤，都走 withGuardHeaders_() 這一個出口蓋標頭，不用去改散落在
// routeRequest_() 裡每一個 handler／json() 呼叫。
//   env.ACCESS_GUARD_MODE：off／observe（預設）／enforce，見 worker-access-guard.js 檔頭註解
//   env.ACCESS_KEY：wrangler secret，比對用，不出現在程式/commit/日誌
//   env.CORS_RESTRICT：off（預設，Allow-Origin 固定 '*'，跟這個功能上線前行為相同）／on（只允許
//                      env.ALLOWED_ORIGIN 清單內的來源）。跟 ACCESS_GUARD_MODE 是兩個獨立開關，
//                      理由見 worker-access-guard.js「CORS」區塊註解。
//   env.ALLOWED_ORIGIN：CORS 允許來源，逗號分隔可填多個，預設 DEFAULT_ALLOWED_ORIGIN_（GitHub
//                      Pages 正式網域）；只有 CORS_RESTRICT=on 時才會真的拿來限制。
//   env.DEV_ALLOWED_ORIGIN：另外允許一個本機開發來源（例如 http://localhost:3000），不設就不開放
//
// 2026-11-30 修正輪：console.log 除了記錄 missing/wrong，也記錄 ok，方便用 wrangler tail 觀察
// 「outcome=ok 佔比有沒有隨裝置陸續設定金鑰而上升」，判斷是否已經可以安全切到 enforce（見
// 上線步驟草案）。這段只在 wrangler tail 這種主動監看時才會被看到，不是持久寫入的日誌。
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const requestOrigin = request.headers.get('Origin');
    const allowedOrigins = buildAllowedOriginList_(env.ALLOWED_ORIGIN || DEFAULT_ALLOWED_ORIGIN_, env.DEV_ALLOWED_ORIGIN);
    const corsHeaders = buildCorsHeaders_(requestOrigin, allowedOrigins, {
      corsRestrict: normalizeCorsRestrict_(env.CORS_RESTRICT),
    });

    function withGuardHeaders_(resp, guardOutcome) {
      const headers = applyGuardResponseHeaders_(new Headers(resp.headers), corsHeaders, guardOutcome);
      return new Response(resp.body, { status: resp.status, headers });
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    const guard = evaluateAccessGuard_({
      mode: env.ACCESS_GUARD_MODE,
      method: request.method,
      path,
      providedKey: request.headers.get(ACCESS_KEY_HEADER_),
      expectedKey: env.ACCESS_KEY,
    });

    // 只記錄結果跟路徑/模式，絕不印金鑰內容（含 providedKey／expectedKey）。
    console.log(`[access-guard] outcome=${guard.outcome} mode=${guard.mode} path=${path} method=${request.method}`);

    if (guard.shouldBlock) {
      return withGuardHeaders_(json({ error: '缺少或錯誤的存取金鑰（X-Access-Key）' }, 401), guard.outcome);
    }

    try {
      const response = await routeRequest_(request, env, ctx, path);
      return withGuardHeaders_(response, guard.outcome);
    } catch (err) {
      console.error('Worker error:', err);
      return withGuardHeaders_(json({ error: err.message }, 500), guard.outcome);
    }
  },

  // Plan C 預熱：wrangler.toml 的 cron trigger 排程呼叫這支（平日台灣時間 07:00）。直接呼叫內部
  // 函式，不經過 fetch()，不受上面的存取保護影響。
  async scheduled(event, env, ctx) {
    ctx.waitUntil(warmPlannerCaches_(env, ctx));
  },
};

// fetch() 的實際路由分派——跟改動前的內容一模一樣，只是從 fetch() 內的大 try 區塊搬出來變成
// 獨立函式，讓 fetch() 本身可以在呼叫前後做存取保護/CORS 的共同處理（見上方註解）。
async function routeRequest_(request, env, ctx, path) {
      if (path === '/health') {
        return json({ ok: true, model: GEMINI_MODEL, time: new Date().toISOString() });
      }

      // ★ 2026-11-30（存取保護修正輪）：前端「輸入金鑰後驗證」用的輕量路由。跟 /health 不同，
      // 這支路由不在白名單（不受 isAccessGuardPublicPath_ 放行），會走正常的 evaluateAccessGuard_
      // 判斷，所以回應的 X-Access-Guard 標頭（ok/missing/wrong）才能真的反映剛輸入的金鑰對不對。
      // 不讀任何試算表/KV，回應內容固定不含任何資料。
      if (path === '/access-check' && request.method === 'GET') {
        return json({ ok: true });
      }

      if (path === '/generate-script' && request.method === 'POST') {
        return await handleGenerateScript(request, env);
      }

      if (path === '/optimize-route' && request.method === 'POST') {
        return await handleOptimizeRoute(request, env);
      }

      if (path === '/pharmacies' && request.method === 'GET') {
        return await handleGetPharmacies(request, env);
      }

      if (path.startsWith('/visits/') && request.method === 'GET') {
        const pharmacyId = decodeURIComponent(path.replace('/visits/', ''));
        return await handleGetVisits(pharmacyId, env);
      }

      if (path === '/visits-summary' && request.method === 'GET') {
        return await handleVisitsSummary(env, ctx);
      }

      if (path === '/orders-summary' && request.method === 'GET') {
        return await handleOrdersSummary(env);
      }

      if (path === '/recommend-today' && request.method === 'GET') {
        return await handleRecommendToday(env);
      }

      // ★ 新增：客戶狀態管理
      if (path === '/customer-status') {
        return await handleCustomerStatus(request, env);
      }

      // ★ 新版待辦清單（KV 持久化）
      if (path === '/todos-v2') {
        return await handleTodosV2(request, env, ctx);
      }

      // ★ AI 待辦建議
      if (path === '/ai-todo-suggest' && request.method === 'POST') {
        return await handleAiTodoSuggest(request, env);
      }

      // ★ 藥局名稱偵測（字串比對）
      if (path === '/ai-pharmacy-detect' && request.method === 'POST') {
        return await handlePharmacyDetect(request);
      }

      // ★ 產品清單
      if (path === '/products' && request.method === 'GET') {
        return await handleGetProducts(env);
      }

      // ★ 依產品查詢進貨藥局
      if (path === '/product-orders' && request.method === 'GET') {
        return await handleProductOrders(request, env);
      }


      if (path === '/all-visits' && request.method === 'GET') {
        return await handleAllVisits(env);
      }

      if (path === '/analyze-tasks' && request.method === 'POST') {
        return await handleAnalyzeTasks(request, env);
      }

      if (path === '/add-visit' && request.method === 'POST') {
        return await handleAddVisit(request, env);
      }

      // ★ 月曆計畫（KV 持久化）
      if (path === '/calendar-plan') {
        return await handleCalendarPlan(request, env);
      }

      // ★ 爸爸客戶清單（KV 持久化）
      if (path === '/dad-pharmacies') {
        return await handleDadPharmacies(request, env);
      }

      // ★ 今日出貨清單（訂單主檔）
      if (path === '/today-orders' && request.method === 'GET') {
        return await handleTodayOrders(env);
      }

      // ★ 帳務清單（寄單 + 請款）
      if (path === '/invoice-tasks' && request.method === 'GET') {
        return await handleInvoiceTasks(env);
      }

      // ★ 盤點候選產品清單
      if (path === '/inventory-candidates' && request.method === 'GET') {
        return await handleInventoryCandidates(request, env);
      }

      // ★ 盤點批次寫入
      if (path === '/inventory-submit' && request.method === 'POST') {
        return await handleInventorySubmit(request, env);
      }

      // ★ LINE 速記解析 → 結構化訂單草稿（只回傳，不寫入任何資料表）
      if (path === '/parse-line-notes' && request.method === 'POST') {
        return await handleParseLineNotes(request, env);
      }

      // ★ 產品照片（R2）
      if (path.startsWith('/product-photo/') && request.method === 'GET') {
        const key = decodeURIComponent(path.replace('/product-photo/', ''));
        return await handleProductPhoto(key, env);
      }

      // ★ 藥局資訊總覽（出貨明細 + 退貨紀錄 + 盤點歷史）
      if (path === '/pharmacy-profile' && request.method === 'GET') {
        return await handlePharmacyProfile(request, env, ctx);
      }

      // ★ SmartRoute 規劃流程 v2 第 1 階段：推薦清單（倍數＋待追蹤分）
      if (path === '/api/plan' && request.method === 'GET') {
        return await handlePlannerPlan(request, env, ctx);
      }

      // ★ Phase 2：儲存當天的錨點清單＋確定路線（A1 第①③欄用，KV 持久化）
      if (path === '/api/plan' && request.method === 'POST') {
        return await handleSavePlan(request, env);
      }

      // ★ 今日清單階段二：今日行程（唯一正本，anchors/route 不再存 KV）
      if (path === '/api/today-plan' && request.method === 'GET') {
        return await handleGetTodayPlan(request, env, ctx);
      }
      if (path === '/api/today-plan' && request.method === 'POST') {
        return await handleSaveTodayPlan(request, env);
      }

      // ★ CarPlay 出發清單（2026-12-07）：iPhone 捷徑連上 CarPlay 時呼叫，純讀取。
      // ?date=YYYY-MM-DD 可省略（預設台北今天）；?format=text 直接回純文字給捷徑顯示通知／Siri 唸。
      // ?mode=next 只講下一站（CarPlay 每次上車）；?mode=bring 只講要帶的東西（離開公司）；不帶＝全部。
      // 受保護路由（X-Access-Key），不在白名單，捷徑的「取得 URL 內容」要加這個標頭。
      if (path === '/api/departure-brief' && request.method === 'GET') {
        return await handleDepartureBrief(request, env, ctx);
      }

      // ★ 到站播報（2026-12-24）：iPhone 捷徑在 CarPlay 斷開時呼叫，純讀取、不寫 KV。
      // ?lat=&lng= 挑最近的待去站；沒帶就退回行程順序的下一站。沒行程／都跑完／最近的站超過
      // ?maxKm=（預設 1 公里）都回空內容（捷徑靜默結束）。
      // 跟出發清單一樣是受保護路由（X-Access-Key），不在白名單。
      if (path === '/api/arrival-brief' && request.method === 'GET') {
        return await handleArrivalBrief(request, env, ctx);
      }

      // ★ field-v2 階段1：外勤模式單站狀態更新（只改一列，不是整天覆蓋）
      if (path === '/api/today-plan/row' && request.method === 'POST') {
        return await handleUpdateTodayPlanRow(request, env);
      }

      // ★ 外勤定位校正（2026-11-19）：站在店門口記一次實際座標，取代地址文字導航
      if (path === '/api/store-location' && request.method === 'POST') {
        return await handleUpdateStoreLocation(request, env);
      }

      // ★ 2026-10-27 新增：客戶叫貨健康度分級（只讀分析，跟 /api/plan 完全獨立、不影響 SmartRoute 評分）
      // 只在 wrangler dev 本機測，還沒決定要不要留、要不要 commit
      if (path === '/api/customer-tiers' && request.method === 'GET') {
        return await handleCustomerTiers(env);
      }

      // ★ A2 店家規則管理頁：全部店家＋全部規則（含店名）
      if (path === '/api/rules' && request.method === 'GET') {
        return await handleListPlannerRules(env, ctx);
      }

      // ★ 店家規則（代理到 GAS 的 addRule/updateRule）
      if (path === '/api/rules' && request.method === 'POST') {
        return await handlePlannerRules(request, env);
      }

      // ★ A3 待追蹤管理頁：全部待追蹤（含店名、距上次接觸、對排程的影響）
      if (path === '/api/followups' && request.method === 'GET') {
        return await handleListPlannerFollowups(env, ctx);
      }

      // ★ 待追蹤（代理到 GAS 的 addFollowup/resolveFollowup/updateFollowup）
      if (path === '/api/followups' && request.method === 'POST') {
        return await handlePlannerFollowups(request, env, ctx);
      }

      // ★ Phase 2：A8 藥局檔案抽屜要的單店全部資料（分級、規則、待追蹤）
      if (path === '/api/store' && request.method === 'GET') {
        return await handleStoreDetail(request, env, ctx);
      }

      // ★ 階段2 項目8：A8 抽屜時間軸（拜訪/叫貨/退貨/待追蹤建立結案/新店階段變化合併排序）
      if (path === '/api/store-timeline' && request.method === 'GET') {
        return await handleStoreTimeline(request, env, ctx);
      }

      // ★ 階段2 項目8：A8 抽屜 AI 月摘要（GET 讀快取，POST 產生/重新產生）
      if (path === '/api/store-summary' && request.method === 'GET') {
        return await handleGetStoreSummary(request, env);
      }
      if (path === '/api/store-summary' && request.method === 'POST') {
        return await handlePostStoreSummary(request, env);
      }

      // ★ A10 新店開發：頂部數字＋每欄卡片＋轉換率
      if (path === '/api/funnel/overview' && request.method === 'GET') {
        return await handleFunnelOverview(request, env, ctx);
      }

      // ★ A10「記結果」：advance/drop/keep/confirmed
      if (path === '/api/funnel/result' && request.method === 'POST') {
        return await handleFunnelResult(request, env, ctx);
      }

      // ★ A10「撤銷上一筆記結果」（分支 feature/funnel-undo，2026-12-01）：見 handleFunnelUndo 註解
      if (path === '/api/funnel/undo' && request.method === 'POST') {
        return await handleFunnelUndo(request, env, ctx);
      }

      // ★ A10「建立正式客戶並轉正式」（分支 feature/funnel-create-customer，2026-12-02）：見
      // handleFunnelCreateCustomer 註解。受保護路由（X-Access-Key），不在白名單。
      if (path === '/api/funnel/create-customer' && request.method === 'POST') {
        return await handleFunnelCreateCustomer(request, env, ctx);
      }

      // ★ 外勤模式「新增正式客戶」（分支 feature/field-create-customer，2026-12-03）：見
      // handleCreateFieldCustomer 註解。受保護路由（X-Access-Key），不在白名單。
      if (path === '/api/customers/create' && request.method === 'POST') {
        return await handleCreateFieldCustomer(request, env, ctx);
      }

      // ★ A5 本週：7 天概況（跑哪區/已確定路線/日曆事件）＋這週要做的（逾期客戶/待追蹤/請款待收）
      if (path === '/api/week' && request.method === 'GET') {
        return await handleWeekOverview(request, env, ctx);
      }

      // ★ A5 本週：存某一天選定的區（讀取→合併→寫回 plan:{date}，不會洗掉已存的 anchors/route）
      if (path === '/api/week/day' && request.method === 'POST') {
        return await handleSaveWeekDay(request, env);
      }

      // ★ A7 客戶總覽：頂部分級統計＋依區域分組的格子資料（正式客戶＋開發中店），純讀取
      if (path === '/api/overview' && request.method === 'GET') {
        return await handleOverview(env, ctx);
      }

      // ★ A6 本月：月曆格資料（拜訪量/預計區域/週期色帶）＋本月累計統計，純讀取，只能查上個月/本月/下個月
      if (path === '/api/month' && request.method === 'GET') {
        return await handleMonthOverview(request, env, ctx);
      }

      // ★ 階段3：單日詳情（本月頁點某天、昨日頁都共用），純讀取
      if (path === '/api/day-detail' && request.method === 'GET') {
        return await handleDayDetail(request, env, ctx);
      }

      // ★ 階段3：成果分頁（覆蓋率/拜訪次數分類/新店推進數/本月還沒碰到依分級），純讀取
      if (path === '/api/recap' && request.method === 'GET') {
        return await handleRecap(request, env, ctx);
      }

      // ★ 階段3 昨日頁 B：紅單放進抽屜候選清單，純讀取
      if (path === '/api/red-slips' && request.method === 'GET') {
        return await handleRedSlips(request, env, ctx);
      }
      // ★ 階段3 昨日頁 B：標記某張紅單已歸位（寫訂單主檔歸還日期，token保護，只允許 _TEST 分頁覆寫）
      if (path === '/api/red-slips/mark-returned' && request.method === 'POST') {
        return await handleMarkOrderReturned(request, env, ctx);
      }
      // ★ 2026-11-19 紅單流程重整：「待放抽屜」／「已郵寄」兩個專用動作，token保護，只允許 _TEST 分頁覆寫
      if (path === '/api/red-slip-action' && request.method === 'POST') {
        return await handleRedSlipAction(request, env, ctx);
      }

      // ★ 階段3 昨日頁 A(a)：收款單「待繳回」清單（收款單試算表ID還沒設定前回 501）
      if (path === '/api/collections/pending' && request.method === 'GET') {
        return await handleCollectionPending(request, env, ctx);
      }
      // ★ 階段3 昨日頁 A(a)：標記某筆收款單已交給爸爸（同上，ID還沒設定前回 501）
      if (path === '/api/collections/mark-handed-to-dad' && request.method === 'POST') {
        return await handleMarkCollectionHandedToDad(request, env, ctx);
      }

      // ★ Google Tasks 雙向同步（smartroute-tasks-sync GAS）：昨日頁「小工具上次同步」用。
      // 純讀取、不碰 KV：現場問 GAS 的 status action（3 秒逾時），Cache API 快取 60 秒。
      if (path === '/api/tasks-sync/status' && request.method === 'GET') {
        return await handleTasksSyncStatus(request, env, ctx);
      }

      // ★ 2026-11-04：新店定位永久快取（地圖模式用，避免每次重新整理都重打 Places API）
      if (path === '/api/geo' && request.method === 'POST') {
        return await handleSaveGeo(request, env);
      }

      // ★ 店端效期（店端效期_分支2 寫入路徑，2026-11-27）：純讀取，不需使用者核准就能用
      if (path === '/shelf-expiry' && request.method === 'GET') {
        return await handleGetShelfExpiry(request, env, ctx);
      }
      // ⚠️ 會轉送 GAS 的 addShelfExpiry action，寫入新分頁「店端效期」——部署前需使用者核准
      // （新分頁＋新action＋新白名單，依 CLAUDE.md「新增寫入目標」規則）
      if (path === '/shelf-expiry' && request.method === 'POST') {
        return await handleAddShelfExpiry(request, env);
      }

      // ★ 店端效期輸入介面（分支3）：產品選單用全部產品清單，純讀取，不需使用者核准
      if (path === '/product-catalog' && request.method === 'GET') {
        return await handleProductCatalog(env, ctx);
      }

      // ★ 店端效期（分支4）：產品效期庫批次清單，純讀取，不需使用者核准
      if (path === '/expiry-bank' && request.method === 'GET') {
        return await handleExpiryBank(env, ctx);
      }

      // ★ 店端效期（分支5）：掃條碼用的條碼→產品編號對照，純讀取，不需使用者核准
      if (path === '/return-barcodes' && request.method === 'GET') {
        return await handleReturnBarcodes(env, ctx);
      }

      // ★ 2026-11-20：field-v2「標籤（可複選）」AI 建議（只讀，不寫任何正式資料，見 handleTagSuggest）
      if (path === '/api/tag-suggest') {
        return await handleTagSuggest(request, env, ctx);
      }

      // ============================================================
      // 報價系統分批3（對話A）：quote-system/TASKS-batch3.md「介面約定」表，8 條端點。
      // /api/quote/* 是工具類端點，沿用既有 access key 驗證；/api/q/* 是公開端點，只靠
      // token（已加進 worker-access-guard.js 的 ACCESS_GUARD_PUBLIC_PREFIXES_，見該檔案）。
      // ============================================================
      if (path === '/api/quote/products' && request.method === 'GET') {
        return await handleQuoteProducts(env, ctx);
      }
      if (path === '/api/quote/stores' && request.method === 'GET') {
        return await handleQuoteStores(request, env, ctx);
      }
      if (path === '/api/quote/last' && request.method === 'GET') {
        return await handleQuoteLast(request, env, ctx);
      }
      if (path === '/api/quote' && request.method === 'POST') {
        return await handleQuoteCreate(request, env, ctx);
      }
      if (path === '/api/quote/revoke' && request.method === 'POST') {
        return await handleQuoteRevoke(request, env, ctx);
      }
      if (path === '/api/quote/by-store' && request.method === 'GET') {
        return await handleQuoteByStore(request, env, ctx);
      }
      if (path === '/api/quote/recent' && request.method === 'GET') {
        return await handleQuoteRecent(request, env, ctx);
      }
      if (path.startsWith('/api/q/') && request.method === 'GET') {
        return await handleQuotePublic(request, env, ctx, path);
      }

      return json({ error: '找不到這個 endpoint' }, 404);
}

// ============================================================
// Plan C 預熱（2026-11-04）：排程觸發時把 /api/plan、/api/week、/api/followups 會用到的全部
// 資料源都強制重新抓一次寫進 KV（不管目前快取新不新鮮，一律覆蓋——跟平常讀取走的 swrFetch_
// 「只在超過4分鐘才背景重讀」邏輯不一樣，預熱本來就是要強制換新）。直接呼叫各支 ...Raw_()
// 函式（跟平常讀取共用同一份 fetch/parse 邏輯，不是另外複製一份），寫入的 KV key 格式要跟
// swrFetch_() 用的完全一致，才能真的讓之後的讀取吃到剛預熱好的資料。
// 每個來源各自 try/catch，一個來源失敗（例如 GAS 剛好在重啟）不影響其他來源照常預熱完成。
// ============================================================
async function warmCacheKey_(env, cacheKey, fetchFn) {
  try {
    const data = await fetchFn();
    if (env.TODOS_KV) await env.TODOS_KV.put(cacheKey, JSON.stringify({ data, cachedAt: Date.now() }));
    return { cacheKey, ok: true };
  } catch (e) {
    console.warn('預熱失敗（不影響其他來源，排程本身沒有人在等回應）', cacheKey, e && e.message || e);
    return { cacheKey, ok: false, error: String(e && e.message || e) };
  }
}

async function warmPlannerCaches_(env, ctx) {
  const tasks = [
    warmCacheKey_(env, 'visits:summary', () => fetchVisitsSummaryRaw_(env, ctx)),
    warmCacheKey_(env, `gviz:${env.SHEET_PHARMACY}:新客戶資料表_AppSheet`, () => fetchGvizSheetRaw_(env.SHEET_PHARMACY, '新客戶資料表_AppSheet')),
  ];
  if (env.SCREENING_API_TOKEN) {
    tasks.push(warmCacheKey_(env, 'screening:rows', () => fetchScreeningRowsRaw_(env)));
  }
  if (env.SHEET_PLANNER) {
    tasks.push(warmCacheKey_(env, `gviz:${env.SHEET_PLANNER}:待追蹤`, () => fetchGvizSheetRaw_(env.SHEET_PLANNER, '待追蹤')));
    tasks.push(warmCacheKey_(env, `gviz:${env.SHEET_PLANNER}:店家規則`, () => fetchGvizSheetRaw_(env.SHEET_PLANNER, '店家規則')));
    tasks.push(warmCacheKey_(env, `gviz:${env.SHEET_PLANNER}:階段歷程`, () => fetchGvizSheetRaw_(env.SHEET_PLANNER, '階段歷程')));
  }
  if (env.SHEET_ORDER_MASTER) {
    // 2026-11-28：改走 fetchOrderMasterSheetRaw_()（export CSV），不能繼續用 fetchGvizSheetRaw_
    // 直接寫回同一個快取key——否則預熱寫進去的還是漏讀版本，SWR會直接信任這份「新鮮」的舊資料，
    // 完全繞過這次的修正。
    tasks.push(warmCacheKey_(env, `gviz:${env.SHEET_ORDER_MASTER}:`, () => fetchOrderMasterSheetRaw_(env, null)));
  }
  tasks.push(warmCacheKey_(env, `gviz:${env.SHEET_RETURN_ORDER}:`, () => fetchGvizSheetRaw_(env.SHEET_RETURN_ORDER, null)));
  if (env.SHEET_CONTRACT) {
    tasks.push(warmCacheKey_(env, `gviz:${env.SHEET_CONTRACT}:客戶合約`, () => fetchGvizSheetRaw_(env.SHEET_CONTRACT, '客戶合約')));
  }
  // 日曆／天氣不走 swrFetch_（它們自己的 1小時/3小時快取機制，key 格式不一樣），直接呼叫
  // 既有函式讓它們照自己的邏輯判斷要不要重新抓，預熱不用特別處理。
  tasks.push(fetchGoogleCalendarEvents_(env).then(() => ({ cacheKey: 'gcal:events', ok: true })).catch(e => ({ cacheKey: 'gcal:events', ok: false, error: String(e && e.message || e) })));
  tasks.push(fetchWeatherForecast_(env).then(() => ({ cacheKey: 'weather:forecast', ok: true })).catch(e => ({ cacheKey: 'weather:forecast', ok: false, error: String(e && e.message || e) })));

  const results = await Promise.all(tasks);
  const failed = results.filter(r => !r.ok);
  console.log(`Plan C 預熱完成：${results.length - failed.length}/${results.length} 成功` + (failed.length ? `，失敗：${failed.map(f => f.cacheKey).join('、')}` : ''));
  return results;
}

// ============================================================
// 1. AI 話術生成
// ============================================================
async function handleGenerateScript(request, env) {
  const body = await request.json();
  const {
    pharmacyId, pharmacyName, pharmacist,
    lastVisitDays, lastVisitNote, recentOrders, visitPurpose,
    recentVisits, chatTopics, background, profileNote
  } = body;

  if (!pharmacyName) return json({ error: '缺少 pharmacyName' }, 400);

  const dayText = lastVisitDays ? `距上次拜訪 ${lastVisitDays} 天` : '首次拜訪';
  const urgency = lastVisitDays > 21
    ? '⚠️ 逾期未訪，需特別用心'
    : lastVisitDays > 14 ? '稍久未訪' : '近期有拜訪';

  const orderText = recentOrders && recentOrders.length > 0
    ? recentOrders.map(o => `${o.name}（${o.qty}件，$${o.price}）`).join('、')
    : '尚無出貨紀錄';

  const visitsHistory = recentVisits && recentVisits.length > 0
    ? recentVisits.slice(0, 5).map(v =>
        `• ${v.date}【${v.purpose || '拜訪'}】${v.summary || v.content || ''}${v.actionItems ? '　待辦：' + v.actionItems : ''}`
      ).join('\n')
    : lastVisitNote ? `• 最近紀錄：${lastVisitNote}` : '（無紀錄）';

  const profileSection = (chatTopics || background || profileNote)
    ? `\n【藥師個人資料】\n${chatTopics ? `聊天話題：${chatTopics}\n` : ''}${background ? `家庭背景：${background}\n` : ''}${profileNote ? `備註：${profileNote}\n` : ''}`
    : '';

  const prompt = `你是資深藥局業務顧問，根據過去的拜訪紀錄，幫業務員規劃這次拜訪的「聊天方向」。請直接輸出以下三段內容，不要任何前言或開場白。

【藥局資訊】
藥局：${pharmacyName}　藥師：${pharmacist || '不詳'}
距上次拜訪：${dayText}（${urgency}）
近期進貨：${orderText}
本次目的：${visitPurpose || '例行拜訪'}${profileSection}
【最近拜訪紀錄（從新到舊）】
${visitsHistory}

【請輸出以下三段，繁體中文，每段簡短有重點】

**本次建議聊的方向**
根據以上紀錄，列 2-3 個這次去值得聊的具體話題，每項一行加 emoji，說明為什麼要聊、預期效果

**開場切入點**
一句自然的開場白，帶入上次具體發生的事（例：上次承諾的事、上次留下的問題），像真人說話，不要模板化

**這次要注意**
1-2 件特別要追蹤或注意的事，尤其是上次的待辦有沒有落實`;

  const payload = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: { maxOutputTokens: 1200, temperature: 0.75 }
  };

  let geminiRes = await fetch(`${GEMINI_URL}?key=${env.GEMINI_API_KEY}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  let geminiData = await geminiRes.json();

  if (!geminiRes.ok && geminiData?.error?.message?.includes('quota')) {
    geminiRes = await fetch(`${GEMINI_URL_PRO}?key=${env.GEMINI_API_KEY}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    geminiData = await geminiRes.json();
  }

  if (!geminiRes.ok) {
    return json({ error: `Gemini 錯誤：${geminiData?.error?.message}` }, 500);
  }

  const script = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text || '';

  return json({
    ok: true, pharmacyId, pharmacyName,
    script: script.trim(), model: GEMINI_MODEL,
    context: { dayText, urgency, orderText }
  });
}

// ============================================================
// 2. 路線排序
// ============================================================
async function handleOptimizeRoute(request, env) {
  const body = await request.json();
  const { pharmacies, origin } = body;

  if (!pharmacies || pharmacies.length === 0) {
    return json({ error: '缺少藥局清單' }, 400);
  }

  const scored = pharmacies.map(p => {
    let score = 0;
    if (p.lastVisitDays > 21) score += 50;
    else if (p.lastVisitDays > 14) score += 30;
    else if (p.lastVisitDays > 7)  score += 10;
    if (p.isNew)       score += 40;
    if (p.isDad)       score += 35;
    if (p.hasDelivery) score += 25;
    if (p.pendingOrder) score += 20;
    return { ...p, priorityScore: score };
  });

  scored.sort((a, b) => b.priorityScore - a.priorityScore);

  const topList = scored.slice(0, 6).map((p, i) =>
    `${i+1}. ${p.name}（優先分${p.priorityScore}，距上次拜訪${p.lastVisitDays || '?'}天${p.isNew?' [新藥局]':''}${p.isDad?' [爸爸老客戶]':''}${p.hasDelivery?' [需自送]':''}）`
  ).join('\n');

  const prompt = `以下是今日建議拜訪的藥局排序（已依優先級排好），請用一句話說明每家的拜訪重點，繁體中文，簡短：\n${topList}`;

  const geminiRes = await fetch(`${GEMINI_URL}?key=${env.GEMINI_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { maxOutputTokens: 300 }
    })
  });

  const geminiData = await geminiRes.json();
  const summary = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text || '';

  return json({ ok: true, route: scored, summary: summary.trim(), totalStops: scored.length });
}

// ============================================================
// 3. 藥局清單
// ============================================================
// 改走 fetchGvizSheet() 的 SWR 快取。這支幾乎每個 SmartRoute 端點（/api/plan、/api/store、
// /api/rules、/api/followups）都會呼叫，客戶資料變動頻率很低，快取值得做。ctx/cacheMeta 可選：
// 直接走 /pharmacies 路由時不用傳（沒有 waitUntil 背景重讀能力也不影響正確性，只是那次請求
// 自己不會觸發背景更新），handlePlannerPlan 等 3 個目標端點會傳兩者進來。
async function handleGetPharmacies(request, env, ctx, cacheMeta) {
  const sheetName = '新客戶資料表_AppSheet';
  // 2026-11-11：field-v2/funnel 的正式代號候選比對需要抓到剛在 AppSheet 建好、還落在 SWR
  // 4分鐘快取窗口內的新客戶——帶 ?fresh=1 跳過 fetchGvizSheet() 的快取，直接即時抓一次，
  // 順便把 KV 快取也更新成這份新資料（cache key 跟 fetchGvizSheet() 用同一套格式，接下來
  // 的一般請求不用等 4 分鐘窗口過期就能吃到新資料）。不帶這個參數時完全照舊。
  const fresh = request && new URL(request.url).searchParams.get('fresh') === '1';
  let rows, colMap;
  if (fresh) {
    const raw = await fetchGvizSheetRaw_(env.SHEET_PHARMACY, sheetName);
    rows = raw.rows; colMap = raw.colMap;
    if (env.TODOS_KV) {
      const cacheKey = `gviz:${env.SHEET_PHARMACY}:${sheetName}`;
      try {
        await env.TODOS_KV.put(cacheKey, JSON.stringify({ data: { rows, colMap }, cachedAt: Date.now() }));
      } catch (e) {
        console.warn('fresh=1 更新快取失敗（不影響這次回應，已經拿到新資料了）', e && e.message || e);
      }
    }
  } else {
    const entry = await fetchGvizSheet(env.SHEET_PHARMACY, sheetName, env, ctx, cacheMeta);
    rows = entry.rows; colMap = entry.colMap;
  }

  const pharmacies = rows.map(row => {
    const get = (label) => row.c[colMap[label]]?.v ?? '';
    const p = {
      id:          get('Customer_ID'),
      name:        get('店名'),
      address:     get('地址'),
      lat:         parseFloat(get('緯度'))  || null,
      lng:         parseFloat(get('經度'))  || null,
      pharmacist:  get('Key Man'),
      greeting:    get('稱呼'), // L欄「稱呼」才是真人姓名；K欄「Key Man」實際存的是職稱(例如「藥師」)，兩者意思相反，CLAUDE.md已記錄過這個坑
      phone:       get('電話'),
      area:        get('實體資料夾'),
      city:        get('縣市'),
      district:    get('行政區'),
      chatTopics:  get('聊天話題'),
      background:  get('家庭背景'),
      profileNote: get('藥師備註'),
      deadReason:  get('停用') || '',   // 非空字串＝死客戶，空字串＝正常客戶
      owner:       get('負責人') || '', // '老爸' 或 '我'（含空白，視為我）
      status:      get('狀態') || '',   // C 欄，2026-10-27 補：'其他通路' 用來排除叫貨統計抓不到的客戶（見 SPEC 4.5）
    };
    // 2026-11-19 外勤定位校正：跟原始「緯度/經度」(建檔時填的概算值)分開，field-v2 導航優先用這兩個，
    // 沒有才退回地址文字。欄位可能還不存在（GAS 端沒人填過這家店），只有真的校正過才帶這兩個 key，
    // 前端用 `in`/truthy 判斷就知道有沒有校正過，不用額外判斷空字串或 0。
    const confirmedLat = parseFloat(get('確認緯度'));
    const confirmedLng = parseFloat(get('確認經度'));
    if (!isNaN(confirmedLat)) p.confirmedLat = confirmedLat;
    if (!isNaN(confirmedLng)) p.confirmedLng = confirmedLng;
    return p;
  }).filter(p => p.id && p.name);

  return json({ ok: true, count: pharmacies.length, pharmacies });
}

// ============================================================
// 4. 單一藥局拜訪紀錄
// ============================================================
async function handleGetVisits(pharmacyId, env) {
  const sheetId = env.SHEET_VISIT;
  const sheetName = '拜訪紀錄表';
  const url = `https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?tqx=out:json&sheet=${encodeURIComponent(sheetName)}`;

  const res = await fetch(url);
  const text = await res.text();
  const jsonStr = text.replace(/^.*?({.*}).*$/s, '$1');
  const data = JSON.parse(jsonStr);

  const rows = data?.table?.rows || [];
  const cols = data?.table?.cols || [];
  const colMap = {};
  cols.forEach((c, i) => { colMap[c.label] = i; });

  function parseGvizDate(val) {
    if (!val) return '';
    const m = String(val).match(/Date\((\d+),(\d+),(\d+)\)/);
    if (m) return `${m[1]}/${parseInt(m[2])+1}/${m[3]}`;
    return String(val);
  }

  function cleanField(val) {
    const s = String(val || '');
    if (s.match(/^\[L.*@[0-9a-f]+$/)) return '';
    return s;
  }

  const visits = rows
    .filter(row => (row.c[colMap['店名']]?.v || '') === pharmacyId)
    .map(row => {
      const get = (label) => row.c[colMap[label]]?.v ?? '';
      return {
        visitId:     cleanField(get('Visit ID')),
        date:        parseGvizDate(row.c[colMap['拜訪日期']]?.v || ''),
        purpose:     cleanField(get('拜訪目的')),
        content:     cleanField(get('拜訪內容')),
        summary:     cleanField(get('Summary')),
        painPoints:  cleanField(get('Pain Points')),
        actionItems: cleanField(get('Action Items')),
        tags:        cleanField(get('Tags')),
        nextFollow:  parseGvizDate(get('下次追蹤日')),
        rawTranscript: cleanField(get('原始逐字稿')),
      };
    })
    .filter(v => v.visitId)
    .sort((a, b) => new Date(b.date.replace(/\//g,'-')) - new Date(a.date.replace(/\//g,'-')));

  let lastVisitDays = null;
  if (visits.length > 0 && visits[0].date) {
    const last = new Date(visits[0].date.replace(/\//g, '-'));
    if (!isNaN(last)) {
      lastVisitDays = Math.floor((new Date() - last) / 86400000);
    }
  }

  return json({ ok: true, pharmacyId, visitCount: visits.length, lastVisitDays, visits: visits.slice(0, 10) });
}

// ============================================================
// 4b. 所有拜訪紀錄（依日期排序）
// ============================================================
// 2026-11-19「昨日頁補記不消失」追查：「店名」欄的歷史慣例是存店代號（Customer_ID，老app
// selectPharmacy().id 就是這麼寫的），但 field-v2.html／yesterday.html 補記都改寫真正的店名
// 文字（例如「良方藥局」而不是「C041」）。下面 pharmacyId 只是把這欄原文字直接當代號用，
// 存的其實是店名文字時，跟今日行程/階段3比對用的真代號（r.storeId，例如「C041」）永遠對不起來
// ——這是「補記不消失」的根因：補記成功把紀錄寫進表裡了，但 handleDayDetail 用 storeId 去比對
// visitsByStoreId 時怎麼找都找不到剛補的那筆，missing 狀態永遠解不掉。
// 修法：這欄不管存的是代號還是店名文字，都在這裡統一解析回真正的 Customer_ID——先查是不是已經
// 是一個真代號，不是的話反查店名對應的代號，兩邊都查不到才維持原文字（暫存代號／手動輸入的店，
// 本來就沒有真代號可以比對，呼叫端比對不到就是「沒有storeId」，跟現在的行為一致，不會更糟）。
// 2026-11-20 方向①：「原始店名欄位值 → Customer_ID」反查邏輯統一抽出來，handleAllVisits／
// fetchRedSlipDeliveryVisitsByStore_／fetchVisitsSummaryRaw_ 三處共用，不要各自重寫一份（原本
// 前兩處幾乎一模一樣地各寫了一次，這次修 fetchVisitsSummaryRaw_ 的「幾倍不會因拜訪而下降」問題時
// 一併收斂）。查詢前一律 trim，避免店名欄位頭尾空白造成查無資料（例如 Google Sheets 複製貼上
// 常見的尾端空白）。只負責「代號集合＋店名→代號」兩層；「暫存代號→正式ID」是另一張表
// （未建檔店家），呼叫端自己疊加在外層，順序是先轉換暫存代號、再丟進這支做代號/店名判斷。
function buildPharmacyNameResolver_(pharmacies) {
  const idSet = new Set(pharmacies.map(p => p.id));
  const idByName = {};
  pharmacies.forEach(p => { if (p.name && !(p.name in idByName)) idByName[p.name] = p.id; });
  return function resolvePharmacyId_(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return trimmed;
    if (idSet.has(trimmed)) return trimmed; // 已經是真代號
    if (idByName[trimmed]) return idByName[trimmed]; // 存的是店名文字，反查回代號
    return trimmed; // 暫存代號／手動輸入的店名，兩邊都查不到，原樣保留（trim後）
  };
}

async function handleAllVisits(env) {
  const sheetId = env.SHEET_VISIT;
  const sheetName = '拜訪紀錄表';
  const url = `https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?tqx=out:json&sheet=${encodeURIComponent(sheetName)}`;

  const [res, pharmaciesRes] = await Promise.all([
    fetch(url),
    handleGetPharmacies(null, env).then(r => r.json()).catch(() => ({ pharmacies: [] })),
  ]);
  const text = await res.text();
  const jsonStr = text.replace(/^.*?({.*}).*$/s, '$1');
  const data = JSON.parse(jsonStr);

  const rows = data?.table?.rows || [];
  const cols = data?.table?.cols || [];
  const colMap = {};
  cols.forEach((c, i) => { colMap[c.label] = i; });

  const pharmacies = pharmaciesRes.pharmacies || [];
  const resolvePharmacyId_ = buildPharmacyNameResolver_(pharmacies);

  function parseGvizDate(val) {
    if (!val) return '';
    const m = String(val).match(/Date\((\d+),(\d+),(\d+)\)/);
    if (m) return `${m[1]}/${parseInt(m[2])+1}/${m[3]}`;
    return String(val);
  }

  function cleanField(val) {
    const s = String(val || '');
    if (s.match(/^\[L.*@[0-9a-f]+$/)) return '';
    return s;
  }

  const visits = rows
    .map(row => {
      const get = (label) => row.c[colMap[label]]?.v ?? '';
      const visitId = cleanField(get('Visit ID'));
      if (!visitId) return null;
      const rawStore = cleanField(get('店名'));
      return {
        visitId,
        pharmacyId:  resolvePharmacyId_(rawStore),
        pharmacyName: rawStore, // 原文字保留一份，呼叫端要顯示文字或resolve不到時退回用
        date:        parseGvizDate(row.c[colMap['拜訪日期']]?.v || ''),
        purpose:     cleanField(get('拜訪目的')),
        summary:     cleanField(get('Summary')),
        content:     cleanField(get('拜訪內容')),
        actionItems: cleanField(get('Action Items')),
        painPoints:  cleanField(get('Pain Points')),
        tags:        cleanField(get('Tags')),
        nextFollow:  parseGvizDate(get('下次追蹤日')),
        rawTranscript: cleanField(get('原始逐字稿')),
      };
    })
    .filter(v => v && v.visitId && v.date)
    .sort((a, b) => new Date(b.date.replace(/\//g,'-')) - new Date(a.date.replace(/\//g,'-')))
    .slice(0, 500);

  return json({ ok: true, count: visits.length, visits });
}

// ============================================================
// 4c. AI 分析拜訪紀錄待辦事項
// ============================================================
async function handleAnalyzeTasks(request, env) {
  const body = await request.json();
  const { visits } = body;

  if (!visits || !visits.length) return json({ error: '缺少拜訪紀錄' }, 400);

  // 建立 visitId → 拜訪日期/藥局名 對照表，供後續連結用
  const visitMeta = {};
  visits.forEach(v => {
    if (v.visitId) visitMeta[v.visitId] = { date: v.date, pharmacyId: v.pharmacyId, pharmacyName: v.pharmacyName };
  });

  const notesText = visits.slice(0, 30).map(v =>
    `[visitId:${v.visitId}]【${v.date}】${v.pharmacyId ? v.pharmacyId + '（' + (v.pharmacyName||'') + '）' : ''}${v.purpose ? '目的：' + v.purpose + '。' : ''}${v.summary || v.content || ''}${v.actionItems ? '（待辦：' + v.actionItems + '）' : ''}`
  ).join('\n');

  const prompt = `你是業務助理AI，分析以下拜訪紀錄，提取具體的待辦事項。

情境對照規則：
- 「代班送貨」「幫爸爸送」「代送」→ 任務：歸還紅單給爸爸（藥局名）
- 「自己送貨」「自送」「親自出貨」→ 任務：拿回出貨紅單（藥局名）
- 「下週拜訪」「下次再來」「改天再談」→ 任務：安排下次拜訪 藥局名
- 「記得帶樣品」「帶資料」「帶XX」→ 任務：準備[物品]帶去 藥局名
- Action Items 欄位有內容 → 直接轉換為待辦任務
- 待追蹤、待確認的事項 → 轉換為任務

拜訪紀錄（每行開頭的 [visitId:xxx] 是該筆紀錄的 ID，請原樣放入輸出）：
${notesText}

請輸出 JSON 陣列（最多10項最重要的），無待辦則回傳 []：
[{"task":"完整任務描述（含藥局名）","type":"return_receipt|get_receipt|revisit|prepare|follow_up|other","priority":"high|medium|low","pharmacyId":"藥局ID","pharmacyName":"藥局名稱","sourceVisitId":"對應的visitId"}]

只輸出純 JSON，不要 markdown 或說明文字。`;

  const geminiRes = await fetch(`${GEMINI_URL}?key=${env.GEMINI_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { maxOutputTokens: 800, temperature: 0.2 }
    })
  });

  const geminiData = await geminiRes.json();
  if (!geminiRes.ok) return json({ error: `Gemini 錯誤：${geminiData?.error?.message}` }, 500);

  const rawText = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text || '[]';
  let tasks = [];
  try {
    const cleaned = rawText.replace(/```json\n?/g,'').replace(/```\n?/g,'').trim();
    tasks = JSON.parse(cleaned);
    if (!Array.isArray(tasks)) tasks = [];
    // 補充 sourceVisitDate
    tasks = tasks.map(t => {
      const meta = t.sourceVisitId ? visitMeta[t.sourceVisitId] : null;
      return { ...t, sourceVisitDate: meta?.date || null };
    });
  } catch { tasks = []; }

  return json({ ok: true, tasks });
}

// ============================================================
// 5. 所有藥局拜訪摘要
// ============================================================
// 「未建檔店家」暫存代號 → 正式 Customer_ID 對照表（已轉正欄非空才列入）。
// 2026-10-27：木木好藥局（暫存代號 f3e4049d69）轉正成 C137 之後，不改拜訪紀錄表本身的歷史列
// （避免動到原始資料），改成讀取時合併——之後任何暫存店家轉正都走同一套機制，不用再寫一次性腳本改歷史列。
async function fetchTempPharmacyConversionMap_(env) {
  const sheetId = env.SHEET_PHARMACY;
  const sheetName = '未建檔店家';
  const url = `https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?tqx=out:json&sheet=${encodeURIComponent(sheetName)}`;

  const res = await fetch(url);
  const text = await res.text();
  const jsonStr = text.replace(/^.*?({.*}).*$/s, '$1');
  const data = JSON.parse(jsonStr);

  const rows = data?.table?.rows || [];
  const cols = data?.table?.cols || [];
  const colMap = {};
  cols.forEach((c, i) => { colMap[c.label] = i; });

  const map = {};
  rows.forEach(row => {
    const tempId = row.c[colMap['id']]?.v || '';
    const convertedId = row.c[colMap['已轉正']]?.v || '';
    if (tempId && convertedId) map[tempId] = convertedId;
  });
  return map;
}

// 拜訪紀錄表是全系統唯一一份從上線累積到現在、每筆拜訪都要寫一行、含「原始逐字稿」長文字
// 欄位的大表，被 /api/plan、/api/week、/api/followups、/api/overview、/api/store 各自讀一次。
// 改用 swrFetch_()。這張表是由另一套系統（pharmacy-visit-app 的 GAS webhook）寫入，這支 worker
// 自己沒有對應的寫入端點可以主動清快取，純靠 SWR 的 4 分鐘門檻＋排程預熱控制新鮮度。
// 2026-11-20 方向①：「店名」欄混用代號（舊流程）跟店名文字（外勤模式 field-v2.html 2026-11-10
// 起故意改寫文字，見 handleAddVisit 上方註解），這支原本只做「暫存代號→正式ID」一層轉換，店名
// 文字那些列永遠併不進對應店的 summary，導致「幾倍」只會往上爬、不會因為最近的外勤拜訪下降
// （完整排查過程見這次對話的背景調查）。改成跟 handleAllVisits／fetchRedSlipDeliveryVisitsByStore_
// 共用 buildPharmacyNameResolver_，額外用 Promise.all 把 pharmacies 一起撈（不新開一支
// SHEET_PHARMACY fetch——handleGetPharmacies 本身就是走 swrFetch_ 快取，跟既有呼叫端共用快取，
// 不會多打 Google）。轉換順序：先看是不是現有代號 → 再看暫存代號轉換 → 再看店名文字轉代號
// （conversionMap 的 key 是雜湊暫存代號、resolvePharmacyId_ 的 idSet 是正式 C 開頭代號，兩者網域
// 不重疊，所以「先轉暫存代號、再丟進 resolvePharmacyId_」自然就等於這個順序，不會互相搶）。
async function fetchVisitsSummaryRaw_(env, ctx) {
  const sheetId = env.SHEET_VISIT;
  const sheetName = '拜訪紀錄表';
  const url = `https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?tqx=out:json&sheet=${encodeURIComponent(sheetName)}`;

  const [res, conversionMap, pharmaciesRes] = await Promise.all([
    fetch(url),
    fetchTempPharmacyConversionMap_(env),
    handleGetPharmacies(null, env, ctx).then(r => r.json()).catch(() => ({ pharmacies: [] })),
  ]);
  const text = await res.text();
  const jsonStr = text.replace(/^.*?({.*}).*$/s, '$1');
  const data = JSON.parse(jsonStr);

  const rows = data?.table?.rows || [];
  const cols = data?.table?.cols || [];
  const colMap = {};
  cols.forEach((c, i) => { colMap[c.label] = i; });

  const resolvePharmacyId_ = buildPharmacyNameResolver_(pharmaciesRes.pharmacies || []);

  function parseGvizDate(val) {
    if (!val) return '';
    const m = String(val).match(/Date\((\d+),(\d+),(\d+)\)/);
    if (m) return `${m[1]}/${parseInt(m[2])+1}/${m[3]}`;
    return String(val);
  }

  const summary = {};
  rows.forEach(row => {
    let id = String(row.c[colMap['店名']]?.v || '').trim();
    const date = parseGvizDate(row.c[colMap['拜訪日期']]?.v || '');
    const tags = row.c[colMap['Tags']]?.v || '';
    const actionItems = row.c[colMap['Action Items']]?.v || '';
    if (!id) return;
    if (conversionMap[id]) id = conversionMap[id]; // 暫存代號已轉正：合併進正式 Customer_ID
    id = resolvePharmacyId_(id); // 現有代號維持原樣；查無則嘗試店名文字→代號；都查不到就保留原值

    if (!summary[id]) {
      summary[id] = { lastDate: '', lastDateMs: -Infinity, visitCount: 0, hasPending: false };
    }
    summary[id].visitCount++;
    // bug（2026-11-12 修正）：date 是 parseGvizDate() 吐出的未補零字串（如 "2026/9/18"），
    // 直接用字串比大小會把 "9/18" 誤判成比 "11/11" 新（'9' > '1'）。改成轉成真正的時間戳比較。
    if (date) {
      const ms = new Date(date.replace(/\//g, '-')).getTime();
      if (!isNaN(ms) && ms > summary[id].lastDateMs) {
        summary[id].lastDateMs = ms;
        summary[id].lastDate = date;
      }
    }
    if (tags.includes('#待') || tags.includes('#追蹤') || actionItems) {
      summary[id].hasPending = true;
    }
  });

  const today = new Date();
  const result = {};
  Object.entries(summary).forEach(([id, v]) => {
    const last = new Date(v.lastDate.replace(/\//g, '-'));
    const daysSince = isNaN(last) ? null : Math.floor((today - last) / 86400000);
    result[id] = {
      lastDate:   v.lastDate,
      daysSince,
      visitCount: v.visitCount,
      hasPending: v.hasPending,
      overdue:    daysSince !== null && daysSince > 7,
    };
  });
  return { ok: true, count: Object.keys(result).length, summary: result };
}

async function handleVisitsSummary(env, ctx, cacheMeta) {
  const entry = await swrFetch_(env, ctx, 'visits:summary', () => fetchVisitsSummaryRaw_(env, ctx));
  noteCacheTime_(cacheMeta, entry.cachedAt);
  return json(entry.data);
}

// ============================================================
// 6. 所有藥局叫貨金額統計
// ============================================================
async function handleOrdersSummary(env) {
  // 2026-11-28：原本自己 inline fetch gviz（沒有走任何快取），改走 fetchOrderSheet_()
  // ——同時解決「小計」欄 gviz 漏讀62列造成金額低估的問題，並順便吃到 SWR 快取。
  const { rows, colMap } = await fetchOrderSheet_(env);

  const summary = {};
  rows.forEach(row => {
    const id     = row.c[colMap['店名_備份']]?.v || '';
    const amount = parseFloat(row.c[colMap['小計']]?.v || 0);
    if (!id) return;
    if (!summary[id]) summary[id] = { totalAmount: 0, orderCount: 0, lastOrder: '' };
    summary[id].totalAmount += amount;
    summary[id].orderCount++;
  });

  return json({ ok: true, count: Object.keys(summary).length, summary });
}

// ============================================================
// 7. AI 推薦今日行程
// ============================================================
async function handleRecommendToday(env) {
  const [pharmaciesRes, visitsRes, ordersRes] = await Promise.all([
    handleGetPharmacies(null, env).then(r => r.json()),
    handleVisitsSummary(env).then(r => r.json()),
    handleOrdersSummary(env).then(r => r.json()),
  ]);

  const pharmacies  = pharmaciesRes.pharmacies || [];
  const visitMap    = visitsRes.summary || {};
  const orderMap    = ordersRes.summary || {};

  const scored = pharmacies.map(p => {
    const v = visitMap[p.id] || {};
    const o = orderMap[p.id] || {};

    const daysSince   = v.daysSince ?? 999;
    const totalAmount = o.totalAmount || 0;
    const hasPending  = v.hasPending || false;
    const neverOrdered = !o.orderCount;
    const neverVisited = !v.visitCount;

    // 死客戶直接讀主表「停用」欄（p.deadReason），不再用天數/金額猜測——
    // 舊的猜測規則對「老爸」的客戶不準（這套系統沒追蹤到老爸的拜訪/叫貨資料），
    // 現在欄位是真實標記，不需要再排除老爸的客戶
    if (p.deadReason) return null;

    let score = 0;

    if (daysSince > 60)      score += 80;
    else if (daysSince > 30) score += 60;
    else if (daysSince > 14) score += 40;
    else if (daysSince > 7)  score += 20;

    if (totalAmount > 20000)      score += 30;
    else if (totalAmount > 10000) score += 20;
    else if (totalAmount > 5000)  score += 10;

    if (hasPending)  score += 25;
    if (neverVisited) score += 15;
    if (neverOrdered) score += 10;

    return {
      id:          p.id,
      name:        p.name,
      address:     p.address,
      lat:         p.lat,
      lng:         p.lng,
      pharmacist:  p.pharmacist,
      district:    p.district,
      score,
      daysSince:   daysSince === 999 ? null : daysSince,
      lastDate:    v.lastDate || null,
      totalAmount,
      hasPending,
      neverVisited,
      reason:      buildReason(daysSince, totalAmount, hasPending, neverVisited),
    };
  })
  .filter(p => p !== null)
  .sort((a, b) => b.score - a.score);

  const top10 = scored.slice(0, 10);

  return json({
    ok: true,
    total: pharmacies.length,
    recommended: top10,
    all: scored,          // 全部藥局（含計畫內不在前10的）
    generatedAt: new Date().toISOString(),
  });
}

function buildReason(daysSince, totalAmount, hasPending, neverVisited) {
  const reasons = [];
  if (daysSince > 60)      reasons.push(`⚠️ ${daysSince} 天未訪`);
  else if (daysSince > 14) reasons.push(`📅 ${daysSince} 天未訪`);
  if (hasPending)          reasons.push('📌 有待追蹤事項');
  if (totalAmount > 10000) reasons.push(`💰 高價值客戶（$${totalAmount.toLocaleString()}）`);
  if (neverVisited)        reasons.push('🆕 從未拜訪');
  return reasons.join('、') || '例行拜訪';
}

// ============================================================
// 8. 客戶狀態管理（死客戶，2026-10-24 改讀寫主表「停用」欄，見檔頭【/customer-status】）
// ============================================================
async function handleCustomerStatus(request, env) {
  if (request.method === 'GET') {
    const res = await handleGetPharmacies(null, env);
    const data = await res.json();
    const statuses = {};
    (data.pharmacies || []).forEach(p => {
      if (p.deadReason) statuses[p.id] = { status: 'dead', note: p.deadReason };
    });
    return json({ ok: true, statuses });
  }

  if (request.method === 'POST') {
    const body = await request.json();
    const { id, status, note } = body;
    if (!id) return json({ error: '缺少 id' }, 400);
    const value = status === 'dead' ? (note || '死客戶') : '';
    const res = await fetch(env.GAS_VISIT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'updatePharmacyFlag', id, field: 'dead', value }),
      redirect: 'follow',
    });
    const data = await res.json();
    return json({ ok: !!data.success, ...data });
  }

  return json({ error: '不支援此 method' }, 405);
}

// 2026-11-10 field-v2 階段1：移除「9. 業務待辦清單」整組（/todos 路由、handleTodos、
// env.GAS_URL）——全專案找不到任何前端呼叫，轉送到的 GAS（customer-status-gas）doGet
// 本來就沒實作 getTodos，一直回「未知 action」，見 docs/SPEC.md 第11節。部署時記得連
// GAS_URL 的 wrangler secret 一併刪除（見部署步驟）。

// ============================================================
// 10. 新版待辦清單（Cloudflare KV 持久化）
// ============================================================
const TODOS_KV_KEY = 'todos:all';

async function handleTodosV2(request, env, ctx) {
  const kv = env.TODOS_KV;
  if (!kv) return json({ error: 'KV binding 未設定' }, 500);

  // GET — 讀取全部；2026-11-15 Tasks 同步補：可帶 ?quadrant=dad&done=false 讓 Worker 端篩選，
  // 同步 GAS 不自己重寫「老爸提醒」的篩選條件（跟 yesterday.html 的 dad 區塊同一組條件）。
  // 不帶參數時行為完全照舊（回全部）。
  if (request.method === 'GET') {
    const raw = await kv.get(TODOS_KV_KEY);
    let todos = raw ? JSON.parse(raw) : [];
    const qs = new URL(request.url).searchParams;
    const quadrant = qs.get('quadrant');
    const doneParam = qs.get('done');
    if (quadrant) todos = todos.filter(t => t.quadrant === quadrant);
    if (doneParam === 'false' || doneParam === '0') todos = todos.filter(t => !t.done);
    if (doneParam === 'true' || doneParam === '1') todos = todos.filter(t => !!t.done);
    return json({ todos });
  }

  // POST — 新增一筆
  if (request.method === 'POST') {
    const body = await request.json();
    const raw = await kv.get(TODOS_KV_KEY);
    const todos = raw ? JSON.parse(raw) : [];
    const newTodo = {
      id: `todo_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      task: body.task || '',
      quadrant: body.quadrant || 'pool',
      pharmacyId: body.pharmacyId || '',
      pharmacyName: body.pharmacyName || '',
      scheduledDate: body.scheduledDate || null,
      done: false,
      doneAt: null,
      aiSuggestions: body.aiSuggestions || [],
      resolution: '',
      relatedTodoIds: [],
      sourceVisitId: body.sourceVisitId || null,
      sourceVisitDate: body.sourceVisitDate || null,
      type: body.type || 'other',
      newPhAddress: body.newPhAddress || '',
      newPhCity: body.newPhCity || '',
      healthInsurance: body.healthInsurance || '',
      source: body.source || '',
      createdAt: new Date().toISOString(),
    };
    todos.push(newTodo);
    await kv.put(TODOS_KV_KEY, JSON.stringify(todos));
    return json({ ok: true, todo: newTodo });
  }

  // PUT — 更新一筆（部分更新）
  if (request.method === 'PUT') {
    const body = await request.json();
    if (!body.id) return json({ error: '缺少 id' }, 400);
    const raw = await kv.get(TODOS_KV_KEY);
    const todos = raw ? JSON.parse(raw) : [];
    const idx = todos.findIndex(t => t.id === body.id);
    if (idx === -1) return json({ error: '找不到此待辦' }, 404);

    const updated = { ...todos[idx] };
    const allowedFields = ['task','quadrant','pharmacyId','pharmacyName','scheduledDate','done','doneAt','aiSuggestions','resolution','relatedTodoIds','sourceVisitId','sourceVisitDate','type','source'];
    for (const f of allowedFields) {
      if (body[f] !== undefined) updated[f] = body[f];
    }
    if (body.done === true && !updated.doneAt) updated.doneAt = new Date().toISOString();
    if (body.done === false) updated.doneAt = null;
    todos[idx] = updated;
    await kv.put(TODOS_KV_KEY, JSON.stringify(todos));
    // Tasks 同步：勾完成就背景通知 GAS 把對應 Task 標完成（失敗不影響這次寫入，定時比對會補）
    if (body.done === true) notifyTasksSync_(env, ctx, `SR:todo:${updated.id}`);
    return json({ ok: true, todo: updated });
  }

  // DELETE — 刪除一筆
  if (request.method === 'DELETE') {
    const url = new URL(request.url);
    const id = url.searchParams.get('id');
    if (!id) return json({ error: '缺少 id' }, 400);
    const raw = await kv.get(TODOS_KV_KEY);
    let todos = raw ? JSON.parse(raw) : [];
    todos = todos.filter(t => t.id !== id);
    await kv.put(TODOS_KV_KEY, JSON.stringify(todos));
    return json({ ok: true });
  }

  return json({ error: '不支援此 method' }, 405);
}

// ============================================================
// 11. AI 待辦建議（Gemini）
// ============================================================
async function handleAiTodoSuggest(request, env) {
  const { pharmacyName, task } = await request.json();
  if (!task) return json({ error: '缺少 task' }, 400);

  const prompt = `你是藥局業務助理。請根據以下待辦事項，輸出 JSON（不要 markdown）：

藥局：${pharmacyName || '（未指定）'}
待辦事項：${task}

艾森豪矩陣判斷規則：
- ui（緊急重要）：今天就要做、客戶在等、影響業績的事，如當日調貨、緊急客訴、今日送藥
- ii（重要不緊急）：影響業績但有時間規劃，如定期拜訪、提案準備、關係維護
- iii（緊急不重要）：有時效但不影響業績，如交辦文件、例行回報、轉達訊息
- iv（不緊急不重要）：可延後或刪除，如資料整理、非必要瑣事
- pool（待辦池）：優先級不明確、需要再評估，或目前無法判斷的事項

輸出 JSON：
{"suggestedQuadrant":"ui|ii|iii|iv|pool","suggestions":["準備事項1","準備事項2","準備事項3"]}

suggestions 列 2~4 條具體要準備的事，不要編號。只輸出純 JSON。`;

  const geminiRes = await fetch(`${GEMINI_URL}?key=${env.GEMINI_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { maxOutputTokens: 400, temperature: 0.3 }
    })
  });
  const geminiData = await geminiRes.json();
  if (!geminiRes.ok) return json({ error: `Gemini 錯誤：${geminiData?.error?.message}` }, 500);

  const raw = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  let suggestedQuadrant = 'pool';
  let suggestions = [];
  try {
    const cleaned = raw.replace(/```json\n?/g,'').replace(/```\n?/g,'').trim();
    const parsed = JSON.parse(cleaned);
    suggestedQuadrant = parsed.suggestedQuadrant || 'pool';
    suggestions = Array.isArray(parsed.suggestions) ? parsed.suggestions : [];
  } catch {
    // fallback: 純文字處理
    suggestions = raw.split('\n').map(s => s.trim()).filter(s => s.length > 0);
  }
  return json({ ok: true, suggestedQuadrant, suggestions });
}

// ============================================================
// 12. 藥局名稱偵測（字串比對，不耗 Gemini quota）
// ============================================================
async function handlePharmacyDetect(request) {
  const { text, pharmacyList } = await request.json();
  if (!text || !Array.isArray(pharmacyList)) return json({ found: [] });
  const found = pharmacyList.filter(name => name && text.includes(name));
  return json({ found: [...new Set(found)] });
}

// ============================================================
// 13. 新增拜訪紀錄（代理到 GAS）
// ============================================================
// 外勤模式規格階段1前置：field-v2 驗收要能指定寫 _TEST 分頁，這裡跟 GAS 端用同一組白名單
// （VisitAppWebhook.js 的 VISIT_SHEET_WHITELIST）。不帶 sheetName 時完全不轉送這個欄位，
// 等同現行行為（GAS 端收不到就預設寫「拜訪紀錄表」），不影響既有呼叫端。
const ADD_VISIT_SHEET_WHITELIST = ['拜訪紀錄表', '拜訪紀錄_TEST'];

async function handleAddVisit(request, env) {
  const body = await request.json();
  if (body.sheetName && ADD_VISIT_SHEET_WHITELIST.indexOf(body.sheetName) < 0) {
    return json({ success: false, error: '不允許的分頁名稱：' + body.sheetName }, 400);
  }
  // 轉換欄位名稱以符合 VisitAppWebhook.js 格式
  const gasPayload = {
    action:      'addVisit',
    visitId:     body.visitId,
    pharmacy:    body.pharmacyName || body.pharmacy || '',
    date:        body.date,
    visitType:   body.purpose || body.visitType || '',
    note:        body.content  || body.note || '',
    // 2026-11-16 field-v2補齊包：標籤／緊急問題，單純透傳給GAS（K欄Pain Points／M欄Tags
    // 本來就在等這兩個欄位，見 VisitAppWebhook.js appendRow，不用動GAS那邊）
    tags:        body.tags || '',
    painPoints:  body.painPoints || '',
  };
  if (body.sheetName) gasPayload.sheetName = body.sheetName;
  const res = await fetch(env.GAS_VISIT_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(gasPayload),
    redirect: 'follow',
  });
  const data = await res.json();
  // 2026-11-20 使用者要求：寫入成功後清掉拜訪紀錄 gviz 快取，否則 SWR 在 4 分鐘門檻內會
  // 繼續回舊資料給 handleRedSlips／handleRedSlipAction，即使它們的呼叫端傳了 fresh=true
  // 也沒用（那只決定要不要繞過快取讀，不會讓「已經寫入快取裡的舊資料」消失）。
  // body.sheetName 沒給時，fetchRedSlipDeliveryVisitsByStore_ 實際用的預設分頁名是
  // '拜訪紀錄表'（不是空字串），這裡要跟它一致，否則清的 key 跟讀的 key 對不上。
  if (data.success) {
    const writtenSheetName = body.sheetName || '拜訪紀錄表';
    await invalidateGvizCache_(env, env.SHEET_VISIT, writtenSheetName);
    // 2026-11-20 方向①：/api/plan、/api/week、/api/followups、/api/overview、/api/store
    // 全部共用同一把 'visits:summary' KV 快取 key（見 fetchVisitsSummaryRaw_／handleVisitsSummary），
    // 而且這把快取固定只讀正式「拜訪紀錄表」，寫進 _TEST 分頁不影響它，所以只在寫入目標是正式
    // 分頁時才清，不是每次寫入都清。這是跟上面 invalidateGvizCache_ 同一次事件觸發、同樣只在
    // GAS 回 success 時才清的寫法，只是 key 格式不同（這把不是 gviz:，是獨立的 plain KV key）。
    if (writtenSheetName === '拜訪紀錄表' && env.TODOS_KV) {
      await env.TODOS_KV.delete('visits:summary').catch(() => {});
    }
  }
  return json(data);
}

// ============================================================
// 14. 產品清單
// ============================================================
async function handleGetProducts(env) {
  const sheetId = env.SHEET_PRODUCT;
  const url = `https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?tqx=out:json`;
  const res = await fetch(url);
  const text = await res.text();
  const jsonStr = text.replace(/^.*?({.*}).*$/s, '$1');
  const data = JSON.parse(jsonStr);

  const rows = data?.table?.rows || [];
  const cols = data?.table?.cols || [];
  const colNames = cols.map(c => c.label);

  const candidates = ['品名', '產品名稱', '商品名稱', '藥品名稱', '產品', '藥品', '品項'];
  const productColIdx = cols.findIndex(c => candidates.includes(c.label));

  if (productColIdx === -1) {
    return json({ ok: false, columns: colNames, products: [], error: '找不到品名欄位，請確認欄位名稱' });
  }

  const products = [...new Set(
    rows.map(r => String(r.c[productColIdx]?.v || '')).filter(Boolean)
  )].sort();

  return json({ ok: true, products, productCol: cols[productColIdx].label, columns: colNames });
}

// ============================================================
// 15. 依產品查詢進貨藥局（精準比對 產品編號2，支援時間篩選）
// ============================================================
async function handleProductOrders(request, env) {
  const reqUrl = new URL(request.url);
  const product = reqUrl.searchParams.get('product') || '';
  // months=0 代表不限時間，預設 12 個月
  const months  = parseInt(reqUrl.searchParams.get('months') || '12', 10);
  if (!product) return json({ error: '缺少 product 參數' }, 400);

  // 2026-11-28：SHEET_PRODUCT 沒有gviz漏讀問題（稽核確認過），維持原樣inline fetch；
  // SHEET_ORDER 改走 fetchOrderSheet_()（解決訂單編號/產品ID/數量/小計漏讀），順便吃SWR快取。
  const [prodRes, orderData] = await Promise.all([
    fetch(`https://docs.google.com/spreadsheets/d/${env.SHEET_PRODUCT}/gviz/tq?tqx=out:json`),
    fetchOrderSheet_(env),
  ]);

  function parseGviz(text) {
    const jsonStr = text.replace(/^.*?({.*}).*$/s, '$1');
    const data = JSON.parse(jsonStr);
    const cols = data?.table?.cols || [];
    const rows = data?.table?.rows || [];
    const colMap = {};
    cols.forEach((c, i) => { colMap[c.label] = i; });
    return { rows, cols, colMap };
  }

  const prodData = parseGviz(await prodRes.text());

  const nameCol  = ['產品名稱','品名','商品名稱','藥品名稱'].find(n => prodData.colMap[n] !== undefined);
  const idCol2   = prodData.colMap['產品編號2'] !== undefined ? '產品編號2' : null; // 精準 ID，如 "8A"

  if (!nameCol) return json({ ok: false, result: [], error: '產品清單找不到名稱欄位' });
  if (!idCol2)  return json({ ok: false, result: [], error: '產品清單找不到產品編號2欄位' });

  // 收集符合名稱的所有 產品編號2（精準 set，如 {"8A","8B","8C"}）
  const matchedIds = new Set();  // 精準 ID
  const idToName   = {};         // "8A" → "優樂寧"
  prodData.rows.forEach(row => {
    const name = String(row.c[prodData.colMap[nameCol]]?.v || '');
    if (!name.includes(product)) return;
    const pid2 = String(row.c[prodData.colMap[idCol2]]?.v || '').trim();
    if (pid2) { matchedIds.add(pid2); idToName[pid2] = name; }
  });

  if (!matchedIds.size) {
    return json({ ok: true, product, result: [], hasDate: false, note: '產品清單中找不到符合的品名' });
  }

  // 時間截止點
  const cutoff = months > 0
    ? new Date(Date.now() - months * 30 * 86400000).toISOString().slice(0, 10)
    : '';

  // 訂單編號格式：YYMMDDNN/YYYYMMDDNNN → 2026-01-12（2026-11-28 統一改用
  // shelf-expiry-logic.js 的 parseOrderNoDate，順便補上 11碼格式支援；它回 null 代表失敗，
  // 這裡轉成空字串維持原本 extractDate() 的既有回傳慣例，呼叫端用 if(date) 判斷不受影響）。
  function extractDate(orderNo) {
    return parseOrderNoDate(orderNo) || '';
  }

  const oMap = orderData.colMap;
  const pharmacyMap = {};

  orderData.rows.forEach(row => {
    const prodId = String(row.c[oMap['產品ID']]?.v || '').trim();
    if (!matchedIds.has(prodId)) return;   // ← 精準比對，不再只看前綴

    const pharmacy = row.c[oMap['店名_備份']]?.v || '';
    if (!pharmacy) return;

    const date = extractDate(row.c[oMap['訂單編號']]?.v || '');
    if (cutoff && date && date < cutoff) return;  // 時間篩選

    const qty    = parseFloat(row.c[oMap['數量']]?.v || 0);
    const amount = parseFloat(row.c[oMap['小計']]?.v || 0);

    if (!pharmacyMap[pharmacy]) pharmacyMap[pharmacy] = { pharmacyId: pharmacy, totalQty: 0, totalAmount: 0, orderNos: new Set(), dates: new Set(), prodName: '' };
    pharmacyMap[pharmacy].totalQty    += qty;
    pharmacyMap[pharmacy].totalAmount += amount;
    pharmacyMap[pharmacy].prodName     = idToName[prodId] || product;
    const orderNo = row.c[oMap['訂單編號']]?.v;
    if (orderNo) pharmacyMap[pharmacy].orderNos.add(String(orderNo));
    if (date) pharmacyMap[pharmacy].dates.add(date);
  });

  const result = Object.values(pharmacyMap)
    .map(p => ({
      pharmacyId:  p.pharmacyId,
      prodName:    p.prodName,
      orderCount:  p.orderNos.size,
      totalQty:    p.totalQty,
      totalAmount: p.totalAmount,
      lastDate:    [...p.dates].sort().reverse()[0] || '',
    }))
    .sort((a, b) => (b.lastDate > a.lastDate ? 1 : -1));

  const hasDate = result.some(r => r.lastDate);
  return json({ ok: true, product, result, hasDate, months, matchedIds: [...matchedIds] });
}

// ============================================================
// 16. 月曆計畫（KV 持久化）
// ============================================================
async function handleCalendarPlan(request, env) {
  if (request.method === 'GET') {
    const raw = await env.TODOS_KV.get('calendar:plan');
    return json({ ok: true, plan: raw ? JSON.parse(raw) : {} });
  }
  if (request.method === 'PUT') {
    const body = await request.json();
    await env.TODOS_KV.put('calendar:plan', JSON.stringify(body.plan || {}));
    return json({ ok: true });
  }
  return json({ error: '不支援此 method' }, 405);
}

// ============================================================
// 17. 爸爸客戶清單（2026-10-24 改讀寫主表「負責人」欄，見檔頭【/dad-pharmacies】）
// ============================================================
async function handleDadPharmacies(request, env) {
  if (request.method === 'GET') {
    const res = await handleGetPharmacies(null, env);
    const data = await res.json();
    const ids = (data.pharmacies || []).filter(p => p.owner === '老爸').map(p => p.id);
    return json({ ok: true, ids });
  }
  if (request.method === 'POST') {
    const body = await request.json();
    const { id, action } = body;
    if (!id || !action) return json({ error: '缺少 id 或 action' }, 400);
    if (action !== 'add' && action !== 'remove') return json({ error: 'action 必須是 add 或 remove' }, 400);
    const value = action === 'add' ? '老爸' : '';
    const writeRes = await fetch(env.GAS_VISIT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'updatePharmacyFlag', id, field: 'dad', value }),
      redirect: 'follow',
    });
    const writeData = await writeRes.json();
    if (!writeData.success) return json({ ok: false, error: writeData.error || '寫入失敗' }, 500);

    const res = await handleGetPharmacies(null, env);
    const data = await res.json();
    const ids = (data.pharmacies || []).filter(p => p.owner === '老爸').map(p => p.id);
    return json({ ok: true, ids });
  }
  return json({ error: '不支援此 method' }, 405);
}

// ============================================================
// 工具：解析 gviz 日期格式（"Date(2026,6,11)" 或 "2026/7/9"）
// ============================================================
function parseGvizDate(v) {
  if (!v) return '';
  const s = String(v);
  if (s.startsWith('Date(')) {
    const parts = s.slice(5, -1).split(',');
    const y = parseInt(parts[0]);
    const m = parseInt(parts[1]) + 1;
    const d = parseInt(parts[2]);
    return `${y}/${m}/${d}`;
  }
  return s;
}

// parseGvizDate() 吐出的「Y/M/D」是未補零字串，不能直接字串比大小排序（"9/18" 會被誤判
// 比 "11/11" 新）。排序要用這個轉成時間戳再比；空字串/解析失敗回 0（排到最舊，不影響其他
// 有效日期的相對順序）。
function dateSortKey_(dateStr) {
  if (!dateStr) return 0;
  const ms = new Date(String(dateStr).replace(/\//g, '-')).getTime();
  return isNaN(ms) ? 0 : ms;
}

// 判斷是否已到寄單時機：今月 >= 訂單月+7
function needsInvoicing(orderDateStr, now) {
  const parts = orderDateStr.split('/');
  if (parts.length < 2) return false;
  const orderYear = parseInt(parts[0]);
  const orderMonth = parseInt(parts[1]) - 1; // 0-indexed
  const threshold = new Date(orderYear, orderMonth + 7, 1);
  return now >= threshold;
}

// 共用：讀取訂單主檔所有列。改走 fetchGvizSheet() 的 SWR 快取——這是算分數用的大表，
// /api/plan、/api/store、/api/followups、/api/week 都會整批讀一次。
async function fetchOrderMasterRows(env, ctx, cacheMeta) {
  if (!env.SHEET_ORDER_MASTER) throw new Error('未設定 SHEET_ORDER_MASTER');
  // 2026-11-28：改走 export CSV 讀取（見下方 fetchOrderMasterSheetRaw_ 定義處的說明），沿用
  // 跟 fetchGvizSheet() 完全相同的 SWR 快取 key 格式，invalidateGvizCache_() 不用改。
  const cacheKey = `gviz:${env.SHEET_ORDER_MASTER}:`;
  const entry = await swrFetch_(env, ctx, cacheKey, () => fetchOrderMasterSheetRaw_(env, null));
  noteCacheTime_(cacheMeta, entry.cachedAt);
  return entry.data;
}

// 取代原本 fetchGvizSheet(env.SHEET_ORDER, null, env, ctx, cacheMeta) 的所有既有呼叫點
// （handleProductOrders、fetchStoreOrdersAndReturns_ 等），同樣沿用相同快取key格式，
// 見上方 fetchOrderSheetRaw_ 定義處的說明。
async function fetchOrderSheet_(env, ctx, cacheMeta) {
  const cacheKey = `gviz:${env.SHEET_ORDER}:`;
  const entry = await swrFetch_(env, ctx, cacheKey, () => fetchOrderSheetRaw_(env));
  noteCacheTime_(cacheMeta, entry.cachedAt);
  return entry.data;
}

// 取代原本 fetchGvizSheet(env.SHEET_ORDER_MASTER, sheetNameParam || null, env, ctx) 的呼叫點
// （handleRedSlips 非fresh分支）。sheetNameParam 有值時沿用原本快取key格式（含分頁名稱），
// fetchOrderMasterSheetRaw_ 內部會判斷是不是正式分頁名稱，決定走 CSV 還是退回 gviz。
async function fetchOrderMasterSheet_(env, ctx, sheetNameParam, cacheMeta) {
  const cacheKey = `gviz:${env.SHEET_ORDER_MASTER}:${sheetNameParam || ''}`;
  const entry = await swrFetch_(env, ctx, cacheKey, () => fetchOrderMasterSheetRaw_(env, sheetNameParam || null));
  noteCacheTime_(cacheMeta, entry.cachedAt);
  return entry.data;
}

// ============================================================
// 今日出貨清單
// ============================================================
async function handleTodayOrders(env) {
  const { rows, colMap } = await fetchOrderMasterRows(env);
  const today = new Date();
  const todayStr = `${today.getFullYear()}/${today.getMonth()+1}/${today.getDate()}`;
  const orders = [];
  rows.forEach(row => {
    const orderDate = parseGvizDate(row.c[colMap['訂單日期']]?.v || '');
    if (orderDate !== todayStr) return;
    const storeCode   = String(row.c[colMap['店名']]?.v || '').trim();
    const storeName   = String(row.c[colMap['店名_中文']]?.v || storeCode).trim();
    const totalAmount = parseFloat(row.c[colMap['總金額']]?.v || 0);
    const status      = String(row.c[colMap['紅單實體狀態']]?.v || '').trim();
    const orderNo     = String(row.c[colMap['訂單編號']]?.v || '').trim();
    if (!storeCode) return;
    orders.push({ orderNo, storeCode, storeName, totalAmount, status });
  });
  return json({ ok: true, date: todayStr, orders });
}

// ============================================================
// 帳務清單（寄單 + 請款）
// ============================================================
async function handleInvoiceTasks(env) {
  const { rows, colMap } = await fetchOrderMasterRows(env);
  const now = new Date();
  const invoicing  = [];
  const collection = [];
  rows.forEach(row => {
    const status      = String(row.c[colMap['紅單實體狀態']]?.v || '').trim();
    const storeCode   = String(row.c[colMap['店名']]?.v || '').trim();
    const storeName   = String(row.c[colMap['店名_中文']]?.v || storeCode).trim();
    const totalAmount = parseFloat(row.c[colMap['總金額']]?.v || 0);
    const orderNo     = String(row.c[colMap['訂單編號']]?.v || '').trim();
    const orderDate   = parseGvizDate(row.c[colMap['訂單日期']]?.v || '');
    if (!storeCode) return;
    if (status === '寄賣中(資料夾)') {
      if (orderDate && needsInvoicing(orderDate, now)) {
        invoicing.push({ orderNo, storeCode, storeName, totalAmount, orderDate });
      }
    } else if (status === '待請款(已寄單)') {
      collection.push({ orderNo, storeCode, storeName, totalAmount, orderDate });
    }
  });
  return json({ ok: true, invoicing, collection });
}

// ============================================================
// 18. 盤點候選產品清單
// ============================================================
// ============================================================
// 2026-11-04 Plan C：讀取類 API 的 KV 快取改成「先給舊資料，背景更新」（stale-while-revalidate）。
// 量過（見 2026-11-03 那批 commit）：60～240秒的固定 TTL，只要兩次操作間隔超過 TTL，使用者就會
// 撞到一次 20~40 秒的冷啟動（Google Sheets gviz + GAS screening 本身就慢，不是我們程式碼的問題）。
// 改成 KV 不設硬性過期，存 {data, cachedAt}；讀的時候：
//   - 沒有快取 → 只能同步等這次抓完（第一次使用、或 KV 被清過）。
//   - 有快取且在 SWR_STALE_MS（4分鐘，使用者定的門檻）內 → 直接回，不额外動作。
//   - 有快取但超過 4 分鐘 → 立刻回這份舊資料給這次請求（使用者不用等），同時用 ctx.waitUntil()
//     在背景重新抓一次寫回 KV，下一個人來讀就是新的了。背景重讀失敗只記 log，不影響這次回應。
// 搭配 wrangler.toml 的 cron 預熱（平日 07:00 讀一輪全部資料源寫進 KV）跟/api/plan、/api/week、
// /api/followups 一定會傳 cacheMeta 收集每個子來源的 cachedAt，相輔相成：預熱後资料通常都在
// 4分鐘門檻內，一整天大部分時間讀到的都是「新鮮」的，只有真的冷啟動或背景重讀失敗時才會看到
// 比較舊的 cachedAt。
// ============================================================
const SWR_STALE_MS = 4 * 60 * 1000;

async function swrFetch_(env, ctx, cacheKey, fetchFn) {
  const now = Date.now();
  let cached = (env && env.TODOS_KV) ? await env.TODOS_KV.get(cacheKey, 'json') : null;
  // 防呆：這次改版前，同一批 key 存的是舊格式（直接存 {rows,colMap} 之類，沒有 cachedAt），
  // 雖然舊格式的 TTL 最長 240 秒、照時間算早就過期，但保險起見還是判一下形狀，
  // 不符合就當沒快取，走下面同步抓一次的路徑，不要把舊格式當新格式用（cachedAt 會是
  // undefined，NaN 比較一律是 false，會被誤判成「很新鮮」又回傳一個少了 .data 的物件）。
  if (cached && typeof cached.cachedAt !== 'number') cached = null;
  if (cached) {
    if (now - cached.cachedAt >= SWR_STALE_MS && ctx && ctx.waitUntil && env && env.TODOS_KV) {
      ctx.waitUntil(
        fetchFn()
          .then(data => env.TODOS_KV.put(cacheKey, JSON.stringify({ data, cachedAt: Date.now() })))
          .catch(e => console.warn('SWR背景重讀/寫入失敗（不影響這次回應，已經回舊資料了）', cacheKey, e && e.message || e))
      );
    }
    return cached; // 不管新舊，這次請求都先用它，不等背景重讀
  }
  const data = await fetchFn();
  const entry = { data, cachedAt: now };
  // 2026-11-04 使用者要求：KV put 失敗（例如超過每日額度）不能讓這次 API 失敗——資料已經
  // 抓到手上了（data 是好的），只是這次沒辦法寫進快取，下次請求會再抓一次，頂多多打幾次
  // Google，不影響正確性，照樣把 entry 回給呼叫端。
  if (env && env.TODOS_KV) {
    try {
      await env.TODOS_KV.put(cacheKey, JSON.stringify(entry));
    } catch (e) {
      console.warn('KV put 失敗（不影響這次回應，已經拿到新資料了）', cacheKey, e && e.message || e);
    }
  }
  return entry;
}

// cacheMeta：呼叫端（handlePlannerPlan/handleWeekOverview/handleListPlannerFollowups）傳一個
// { oldest: Infinity } 物件進來，每支 SWR 快取函式讀完都呼叫 noteCacheTime_() 回報自己這份資料
// 的 cachedAt，最後呼叫端取 cacheMeta.oldest 當這次組合回應裡「最舊的一份資料」的時間，顯示給
// 使用者看「資料時間」。不需要回報的呼叫端（直接走 /visits-summary 這類單一端點）可以不傳。
function noteCacheTime_(cacheMeta, cachedAt) {
  if (cacheMeta && typeof cachedAt === 'number' && cachedAt < cacheMeta.oldest) cacheMeta.oldest = cachedAt;
}
function cacheMetaCachedAt_(cacheMeta) {
  return (cacheMeta && cacheMeta.oldest !== Infinity) ? cacheMeta.oldest : Date.now();
}

// 不經任何快取，直接即時抓一次——fetchGvizSheet() 的 SWR 包裝、跟 warmPlannerCaches_()
// 的排程預熱共用這支，不要各寫一份一樣的 fetch+parse 邏輯。
async function fetchGvizSheetRaw_(sheetId, sheetName) {
  const base = `https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?tqx=out:json`;
  const url = sheetName ? `${base}&sheet=${encodeURIComponent(sheetName)}` : base;
  const res = await fetch(url);
  const text = await res.text();
  const jsonStr = text.replace(/^.*?({.*}).*$/s, '$1');
  const data = JSON.parse(jsonStr);
  const cols = data?.table?.cols || [];
  const rows = data?.table?.rows || [];
  const colMap = {};
  cols.forEach((c, i) => { colMap[c.label] = i; });
  return { rows, colMap };
}

async function fetchGvizSheet(sheetId, sheetName, env, ctx, cacheMeta) {
  const cacheKey = `gviz:${sheetId}:${sheetName || ''}`;
  const entry = await swrFetch_(env, ctx, cacheKey, () => fetchGvizSheetRaw_(sheetId, sheetName));
  noteCacheTime_(cacheMeta, entry.cachedAt);
  return entry.data;
}

// ============================================================
// 2026-11-28：SHEET_ORDER（訂單明細）／SHEET_ORDER_MASTER（訂單主檔）改用
// export?format=csv 讀取，不再用 gviz（tqx=out:json）——稽核發現 gviz 對這兩張表部分欄位
// （訂單編號、明細ID、借出/歸還日期）因為格式不一致，會整欄把跟多數樣本不符的儲存格清成
// null（訂單明細566列、訂單主檔255列，見 docs/ 或對應commit訊息）。export CSV 讀到的是
// 原始顯示字串，不會有這個問題，但要自己把字串轉回跟 gviz 相同的 {rows, colMap} 形狀
// （見 order-csv-reader.js），讓既有 handler 不需要改。
//
// gid 不是從0開始連續編號，兩張表目前各自的「第一個分頁」gid 都剛好是 0（2026-11-27用
// /htmlview 確認過：SHEET_ORDER 唯一分頁「訂單明細」gid=0；SHEET_ORDER_MASTER「訂單主檔」
// gid=0，跟 ORDER_MASTER_FORMAL_SHEET_NAME_ 常數指的是同一個分頁）。只在 sheetName 為 null
// （沒有指定分頁，等同讀「第一個分頁」）時套用這個讀法；呼叫端如果明確指定其他分頁名稱
// （例如 _TEST 測試分頁），一律維持原本的 gviz 讀法，不套用這裡的 CSV/gid 對照，因為測試
// 分頁的 gid 未知，猜錯 gid 會讀到完全不相關的分頁內容。
const ORDER_SHEET_GID_ = 0;
const ORDER_MASTER_SHEET_GID_ = 0;

// CSV 讀取失敗（HTTP錯誤、格式不符、需要登入）就退回原本的 gviz 讀取，不讓整個功能壞掉；
// 退回時在 log 留下警示，方便之後排查是不是 CSV 讀取又開始不穩定。
async function fetchOrderSheetViaCsvOrGviz_(sheetId, gid, columnTypes, gvizSheetName) {
  try {
    const url = `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv&gid=${gid}`;
    const res = await fetch(url);
    const text = await res.text();
    if (!res.ok) throw new Error(`export CSV HTTP ${res.status}`);
    if (/accounts\.google\.com|ServiceLogin/.test(text) || /^<!DOCTYPE html|^<html/i.test(text.trim())) {
      throw new Error('export CSV 回應是登入頁（分頁未開放「知道連結的人可檢視」或gid不對）');
    }
    const table = parseExportCsv_(text);
    const header = table[0] || [];
    if (!header.length) throw new Error('export CSV 沒有標題列');
    const headerCheck = validateCsvHeader_(header, columnTypes);
    if (!headerCheck.ok) throw new Error(`CSV標題列跟schema不符，不信任這份資料：${headerCheck.reason}`);
    const dataRows = table.slice(1).filter(r => !(r.length === 1 && r[0] === ''));
    return exportRowsToGvizShape_(header, dataRows, columnTypes);
  } catch (e) {
    console.error(`[order-csv] export CSV 讀取失敗，退回 gviz（sheetId末4碼:${String(sheetId).slice(-4)}）：${e.message}`);
    return fetchGvizSheetRaw_(sheetId, gvizSheetName);
  }
}

// 取代原本直接呼叫 fetchGvizSheetRaw_(env.SHEET_ORDER, null) 的所有既有呼叫點。
async function fetchOrderSheetRaw_(env) {
  return fetchOrderSheetViaCsvOrGviz_(env.SHEET_ORDER, ORDER_SHEET_GID_, ORDER_SHEET_COLUMN_TYPES_, null);
}

// 取代原本直接讀 SHEET_ORDER_MASTER「第一個分頁」（sheetName=null 或明確傳正式分頁名稱）的
// 既有呼叫點。sheetNameParam 有值且不是正式分頁名稱時（例如 _TEST 測試分頁），直接退回原本
// 的 gviz 讀法，不套用 CSV（原因見上方註解）。
async function fetchOrderMasterSheetRaw_(env, sheetNameParam) {
  if (sheetNameParam && sheetNameParam !== ORDER_MASTER_FORMAL_SHEET_NAME_) {
    return fetchGvizSheetRaw_(env.SHEET_ORDER_MASTER, sheetNameParam);
  }
  return fetchOrderSheetViaCsvOrGviz_(env.SHEET_ORDER_MASTER, ORDER_MASTER_SHEET_GID_, ORDER_MASTER_SHEET_COLUMN_TYPES_, sheetNameParam || null);
}

function gvizGet(row, colMap, label) {
  const i = colMap[label];
  if (i === undefined || !row.c[i]) return '';
  return row.c[i].v ?? '';
}

async function handleInventoryCandidates(request, env) {
  const reqUrl = new URL(request.url);
  const pharmacy = reqUrl.searchParams.get('pharmacy') || '';
  const session  = reqUrl.searchParams.get('session') || '';
  if (!pharmacy) return json({ error: '缺少 pharmacy 參數' }, 400);

  const [orderData, returnData, returnOrderData, productData] = await Promise.all([
    fetchOrderSheet_(env),
    fetchGvizSheet(env.SHEET_RETURN, null, env),
    fetchGvizSheet(env.SHEET_RETURN_ORDER, null, env),
    fetchGvizSheet(env.SHEET_PRODUCT, null, env),
  ]);

  // 產品主檔：產品編號2 → 名稱/分類/包裝
  const productMap = {};
  productData.rows.forEach(row => {
    const pid2 = String(gvizGet(row, productData.colMap, '產品編號2') || '').trim();
    if (!pid2) return;
    productMap[pid2] = {
      name:     String(gvizGet(row, productData.colMap, '產品名稱') || ''),
      category: String(gvizGet(row, productData.colMap, '小分類名稱') || ''),
      pack:     String(gvizGet(row, productData.colMap, '包裝') || ''),
    };
  });

  // 退貨單號 → 店名（Customer_ID），用來把退貨明細對應到特定藥局
  const returnOrderStoreMap = {};
  returnOrderData.rows.forEach(row => {
    const no    = String(gvizGet(row, returnOrderData.colMap, '退貨單號') || '').trim();
    const store = String(gvizGet(row, returnOrderData.colMap, '店名') || '').trim();
    if (no && store) returnOrderStoreMap[no] = store;
  });

  // 停售產品（單店排除：退貨原因=停售，且該筆退貨單對應到目前這家藥局）
  const discontinued = new Set();
  returnData.rows.forEach(row => {
    const reason = gvizGet(row, returnData.colMap, '退貨原因');
    if (reason !== '停售') return;
    const returnNo = String(gvizGet(row, returnData.colMap, '退貨單號') || '').trim();
    if (returnOrderStoreMap[returnNo] !== pharmacy) return;
    const pid = String(gvizGet(row, returnData.colMap, '產品ID') || '').trim();
    if (pid) discontinued.add(pid);
  });

  // 這家藥局買過的產品
  const bought = {}; // pid -> { totalQty }
  orderData.rows.forEach(row => {
    const store = String(gvizGet(row, orderData.colMap, '店名_備份') || '').trim();
    if (store !== pharmacy) return;
    const pid = String(gvizGet(row, orderData.colMap, '產品ID') || '').trim();
    if (!pid) return;
    const qty = parseFloat(gvizGet(row, orderData.colMap, '數量')) || 0;
    if (!bought[pid]) bought[pid] = { totalQty: 0 };
    bought[pid].totalQty += qty;
  });

  // 排除這個場次已經記錄的（帶 session 時才查，查不到就略過不影響主邏輯）
  const alreadyRecorded = new Set();
  if (session && env.SHEET_INVENTORY) {
    try {
      const detailData = await fetchGvizSheet(env.SHEET_INVENTORY, '盤點明細');
      detailData.rows.forEach(row => {
        const rowSession = String(gvizGet(row, detailData.colMap, '盤點編號') || '').trim();
        if (rowSession !== session) return;
        const pid = String(gvizGet(row, detailData.colMap, '產品ID') || '').trim();
        if (pid) alreadyRecorded.add(pid);
      });
    } catch (e) {
      console.error('讀取盤點明細失敗（不影響候選清單主邏輯）:', e);
    }
  }

  const candidates = Object.keys(bought)
    .filter(pid => !discontinued.has(pid) && !alreadyRecorded.has(pid))
    .map(pid => {
      const p = productMap[pid] || {};
      return {
        productId:       pid,
        productName:     p.name || pid,
        category:        p.category || '',
        pack:            p.pack || '',
        totalQtyOrdered: bought[pid].totalQty,
        photoUrl:        `/product-photo/${encodeURIComponent(pid)}.jpg`,
      };
    })
    .sort((a, b) => (a.category + a.productName).localeCompare(b.category + b.productName, 'zh-Hant'));

  return json({ ok: true, pharmacy, count: candidates.length, candidates });
}

// ============================================================
// 19. 盤點批次寫入（代理到 GAS，寫入盤點主檔 + 盤點明細）
// ============================================================
async function handleInventorySubmit(request, env) {
  const body = await request.json();
  const { pharmacyId, items, visitDate, visitId } = body;
  if (!pharmacyId || !Array.isArray(items) || !items.length) {
    return json({ error: '缺少 pharmacyId 或 items' }, 400);
  }

  const now = new Date();
  const dateStr = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
  const sessionId = `INV-${dateStr}-${Math.random().toString(16).slice(2, 10)}`;

  const gasPayload = {
    action:         'inventorySubmit',
    sessionId,
    visitId:        visitId || '',
    customerId:     pharmacyId,
    inventoryDate:  visitDate || `${now.getFullYear()}/${now.getMonth() + 1}/${now.getDate()}`,
    items: items.map(it => ({
      productId:   it.productId || '',
      productName: it.productName || '',
      qty:         it.qty,
      note:        it.note || '',
      expiry:      it.expiry || '',
    })),
  };

  const res = await fetch(env.GAS_VISIT_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(gasPayload),
    redirect: 'follow',
  });
  const data = await res.json();
  if (!data.success) return json({ error: data.error || 'GAS 寫入失敗' }, 500);
  return json({ ok: true, sessionId, itemCount: data.itemCount });
}

// ============================================================
// 20. 產品照片（從 Cloudflare R2 讀取）
// ============================================================
async function handleProductPhoto(key, env) {
  if (!env.PRODUCT_PHOTOS) return json({ error: 'R2 binding 未設定' }, 500);
  const obj = await env.PRODUCT_PHOTOS.get(key);
  if (!obj) return new Response('Not Found', { status: 404, headers: { ...CORS_HEADERS, 'Content-Type': 'text/plain' } });
  const headers = new Headers(CORS_HEADERS);
  headers.set('Content-Type', obj.httpMetadata?.contentType || 'image/jpeg');
  headers.set('Cache-Control', 'public, max-age=2592000');
  return new Response(obj.body, { headers });
}

// ============================================================
// 21. 藥局資訊總覽（出貨明細 + 退貨紀錄 + 盤點歷史，依 pharmacy 彙整）
// ============================================================
// 2026-11-28：統一改用 shelf-expiry-logic.js 的 parseOrderNoDate（補上11碼YYYYMMDDNNN
// 格式支援），保留這個函式名稱跟空字串回傳慣例，兩個既有呼叫點都不用改。
function extractOrderDateFromNo(orderNo) {
  return parseOrderNoDate(orderNo) || '';
}

// 共用：某店的叫貨明細（orders，一列=一個品項）＋退貨紀錄（returns，一列=一張退貨單含明細）。
// handlePharmacyProfile（藥局資訊總覽）跟 handleStoreTimeline（A8 抽屜時間軸，2026-11-13 新增）
// 都要用同一份資料，2026-11-13 從 handlePharmacyProfile 抽出來，避免兩處各自重新讀取/解析一次
// SHEET_ORDER／SHEET_RETURN／SHEET_RETURN_ORDER（跟這份專案其他 helper 的「複製不共用」慣例
//不同——這幾張表資料量大、join 邏輯有十幾行，值得抽成函式，不是幾行就能複製的小工具）。
async function fetchStoreOrdersAndReturns_(pharmacy, env, ctx) {
  const [orderData, productData, returnDetailData, returnOrderData] = await Promise.all([
    fetchOrderSheet_(env, ctx),
    fetchGvizSheet(env.SHEET_PRODUCT, null, env, ctx),
    fetchGvizSheet(env.SHEET_RETURN, null, env, ctx),
    fetchGvizSheet(env.SHEET_RETURN_ORDER, null, env, ctx),
  ]);

  const productNameMap = {};
  productData.rows.forEach(row => {
    const pid = String(gvizGet(row, productData.colMap, '產品編號2') || '').trim();
    if (pid) productNameMap[pid] = String(gvizGet(row, productData.colMap, '產品名稱') || '');
  });

  // ── 出貨/訂單明細 ──
  const orders = [];
  orderData.rows.forEach(row => {
    const store = String(gvizGet(row, orderData.colMap, '店名_備份') || '').trim();
    if (store !== pharmacy) return;
    const orderNo = gvizGet(row, orderData.colMap, '訂單編號');
    const pid = String(gvizGet(row, orderData.colMap, '產品ID') || '').trim();
    orders.push({
      orderNo:     String(orderNo || ''),
      date:        extractOrderDateFromNo(orderNo),
      productId:   pid,
      productName: productNameMap[pid] || pid,
      qty:         parseFloat(gvizGet(row, orderData.colMap, '數量')) || 0,
      unitPrice:   parseFloat(gvizGet(row, orderData.colMap, '單價')) || 0,
      subtotal:    parseFloat(gvizGet(row, orderData.colMap, '小計')) || 0,
    });
  });
  orders.sort((a, b) => (b.date > a.date ? 1 : (b.date < a.date ? -1 : 0)));

  // ── 退貨紀錄（退貨單=主檔，退貨明細=明細，透過退貨單號 join，只取這家店的） ──
  const myReturnOrders = {};
  returnOrderData.rows.forEach(row => {
    const store = String(gvizGet(row, returnOrderData.colMap, '店名') || '').trim();
    if (store !== pharmacy) return;
    const no = String(gvizGet(row, returnOrderData.colMap, '退貨單號') || '').trim();
    if (!no) return;
    myReturnOrders[no] = {
      returnNo: no,
      date:     parseGvizDate(gvizGet(row, returnOrderData.colMap, '退貨日期')),
      amount:   parseFloat(gvizGet(row, returnOrderData.colMap, '退貨金額')) || 0,
      status:   String(gvizGet(row, returnOrderData.colMap, '退貨單實體狀態') || ''),
      items:    [],
    };
  });
  returnDetailData.rows.forEach(row => {
    const no = String(gvizGet(row, returnDetailData.colMap, '退貨單號') || '').trim();
    const master = myReturnOrders[no];
    if (!master) return;
    const pid = String(gvizGet(row, returnDetailData.colMap, '產品ID') || '').trim();
    master.items.push({
      productId:   pid,
      productName: productNameMap[pid] || pid,
      qty:         parseFloat(gvizGet(row, returnDetailData.colMap, '數量')) || 0,
      unitPrice:   parseFloat(gvizGet(row, returnDetailData.colMap, '退貨單價')) || 0,
      subtotal:    parseFloat(gvizGet(row, returnDetailData.colMap, '小計')) || 0,
      reason:      String(gvizGet(row, returnDetailData.colMap, '退貨原因') || ''),
      note:        String(gvizGet(row, returnDetailData.colMap, '退貨備註') || ''),
    });
  });
  const returns = Object.values(myReturnOrders).sort((a, b) => dateSortKey_(b.date) - dateSortKey_(a.date));
  return { orders, returns };
}

async function handlePharmacyProfile(request, env, ctx) {
  const reqUrl = new URL(request.url);
  const pharmacy = reqUrl.searchParams.get('pharmacy') || '';
  if (!pharmacy) return json({ error: '缺少 pharmacy 參數' }, 400);

  const [{ orders, returns }, invMasterData, invDetailData] = await Promise.all([
    fetchStoreOrdersAndReturns_(pharmacy, env, ctx),
    fetchGvizSheet(env.SHEET_INVENTORY, '盤點主檔'),
    fetchGvizSheet(env.SHEET_INVENTORY, '盤點明細'),
  ]);

  // ── 盤點歷史（盤點主檔=場次，盤點明細=品項，透過盤點編號 join，只取這家店的） ──
  const mySessions = {};
  invMasterData.rows.forEach(row => {
    const cust = String(gvizGet(row, invMasterData.colMap, 'Customer_ID') || '').trim();
    if (cust !== pharmacy) return;
    const sid = String(gvizGet(row, invMasterData.colMap, '盤點編號') || '').trim();
    if (!sid) return;
    mySessions[sid] = {
      sessionId: sid,
      date:      parseGvizDate(gvizGet(row, invMasterData.colMap, '盤點日期')),
      items:     [],
    };
  });
  invDetailData.rows.forEach(row => {
    const sid = String(gvizGet(row, invDetailData.colMap, '盤點編號') || '').trim();
    const master = mySessions[sid];
    if (!master) return;
    master.items.push({
      productId:   String(gvizGet(row, invDetailData.colMap, '產品ID') || ''),
      productName: String(gvizGet(row, invDetailData.colMap, '產品名稱') || ''),
      qty:         gvizGet(row, invDetailData.colMap, '產品數量'),
      note:        String(gvizGet(row, invDetailData.colMap, '盤點備註') || ''),
      expiry:      String(gvizGet(row, invDetailData.colMap, '產品效期') || ''),
    });
  });
  const inventory = Object.values(mySessions).sort((a, b) => dateSortKey_(b.date) - dateSortKey_(a.date));

  return json({ ok: true, pharmacy, orders, returns, inventory });
}

// 把各種來源的原始日期統一轉成 YYYY-MM-DD，給時間軸依日期分組/排序用（排序一律另外用
// dateSortKey_()，這裡只是給前端顯示跟分組 key 用的正規化格式）。來源包含：gviz 未補零
// 「Y/M/D」字串、GAS 寫入的「yyyy-MM-dd」文字、以及 Google Sheets 把文字日期自動轉型後
// gviz 讀回來的「Date(y,m,d)」字面值（待追蹤表的建立日期/完成日期、階段歷程的日期都踩過
// 這個坑，跟 gvizDateToIso() 是同一種問題）——先用既有 parseGvizDate() 處理字面值，一般
// 字串原樣通過，再轉 Date 物件。
function rawDateToIso_(raw) {
  if (!raw) return null;
  const normalized = parseGvizDate(raw);
  const d = new Date(String(normalized).replace(/\//g, '-'));
  return isNaN(d) ? null : formatDateIso_(d);
}

// ============================================================
// 階段2 項目8：A8 藥局檔案抽屜的時間軸（拜訪／叫貨／退貨／待追蹤建立/結案／新店階段變化
// 合併依日期排序）。拜訪紀錄只有日期沒有時間，同一天多筆只能依資料表原始順序，不裝有精確時間。
// ============================================================
async function handleStoreTimeline(request, env, ctx) {
  const url = new URL(request.url);
  const id = url.searchParams.get('id');
  if (!id) return json({ error: '缺少 id' }, 400);

  const [allVisitsRes, { orders, returns }, followupRows, stageHistoryRows] = await Promise.all([
    handleAllVisits(env).then(r => r.json()),
    fetchStoreOrdersAndReturns_(id, env, ctx),
    env.SHEET_PLANNER ? fetchGvizRows(env.SHEET_PLANNER, '待追蹤', env, ctx) : Promise.resolve([]),
    env.SHEET_PLANNER ? fetchGvizRows(env.SHEET_PLANNER, '階段歷程', env, ctx) : Promise.resolve([]),
  ]);

  const events = [];

  // 拜訪：handleAllVisits() 只回最近500筆全公司（跟 monthly.html 等既有端點同一個已知限制），
  // 對單店歷史通常夠用；Summary/Pain Points/Action Items 都已經在 handleAllVisits 裡
  // cleanField() 過，不會把 [Ljava.lang.Object... 這種壞資料帶出來。
  (allVisitsRes.visits || []).filter(v => v.pharmacyId === id).forEach(v => {
    events.push({
      type: 'visit', date: rawDateToIso_(v.date), visitId: v.visitId,
      purpose: v.purpose, tags: v.tags, summary: v.summary, content: v.content,
      painPoints: v.painPoints, actionItems: v.actionItems, rawTranscript: v.rawTranscript,
    });
  });

  // 叫貨：orders 是一列一個品項（fetchStoreOrdersAndReturns_），依訂單編號分組成一筆事件。
  // 2026-11-28 改用 groupOrdersForTimeline_()：訂單編號／日期都沒有的列不會再被疊成同一筆
  // （見 order-csv-reader.js 的說明）。
  groupOrdersForTimeline_(orders).forEach(g => {
    events.push({ type: 'order', date: rawDateToIso_(g.date), orderNo: g.orderNo, amount: g.total, itemsText: g.items.join('、') });
  });

  // 退貨
  returns.forEach(r => {
    events.push({
      type: 'return', date: rawDateToIso_(r.date), returnNo: r.returnNo, amount: r.amount,
      itemsText: r.items.map(i => `${i.productName}×${i.qty}`).join('、'),
      reasons: [...new Set(r.items.map(i => i.reason).filter(Boolean))].join('、'),
    });
  });

  // 待追蹤建立/結案：同一筆待追蹤可能貢獻兩個事件（建立時一個、結案時再一個）
  followupRows.forEach(f => {
    if (f.get('店家代號') !== id) return;
    const item = f.get('事項') || '';
    const created = f.get('建立日期');
    if (created) events.push({ type: 'followup_created', date: rawDateToIso_(created), item });
    if (f.get('狀態') === '已完成') {
      const resolved = f.get('完成日期');
      if (resolved) events.push({ type: 'followup_resolved', date: rawDateToIso_(resolved), item, resolvedFrom: f.get('完成來源') || '' });
    }
  });

  // 新店階段變化（正式客戶不會有列，篩不到東西，不特別排除）
  stageHistoryRows.forEach(h => {
    if (h.get('店代號') !== id) return;
    events.push({ type: 'stage_change', date: rawDateToIso_(h.get('日期')), from: h.get('從階段'), to: h.get('到階段'), source: h.get('來源') || '' });
  });

  events.sort((a, b) => dateSortKey_(b.date) - dateSortKey_(a.date));

  return json({ ok: true, id, events: events.slice(0, 80) });
}

// ============================================================
// 階段2 項目8：AI 月摘要（預設不產生，按「產生本月摘要」才呼叫；結果存 KV，
// key＝store-summary:{storeId}:{yyyy-MM}，同月再開直接回快取，「重新產生」才覆蓋）。
// 用該月拜訪的 Summary／Pain Points／Action Items／拜訪內容整理成「談了什麼／藥師反應／要跟進」。
// ============================================================
function storeSummaryKvKey_(id, month) { return `store-summary:${id}:${month}`; }

async function handleGetStoreSummary(request, env) {
  const url = new URL(request.url);
  const id = url.searchParams.get('id');
  const month = url.searchParams.get('month');
  if (!id || !month) return json({ error: '缺少 id 或 month' }, 400);
  if (!env.TODOS_KV) return json({ error: 'KV binding 未設定' }, 500);
  const raw = await env.TODOS_KV.get(storeSummaryKvKey_(id, month));
  return json({ ok: true, id, month, summary: raw ? JSON.parse(raw) : null });
}

async function handlePostStoreSummary(request, env) {
  const body = await request.json();
  const { id, month } = body;
  if (!id || !month || !/^\d{4}-\d{2}$/.test(month)) return json({ error: '缺少 id 或 month 格式不對（要 YYYY-MM）' }, 400);

  const allVisitsRes = await handleAllVisits(env).then(r => r.json());
  const monthVisits = (allVisitsRes.visits || []).filter(v => v.pharmacyId === id && rawDateToIso_(v.date)?.slice(0, 7) === month);
  if (!monthVisits.length) {
    return json({ ok: true, id, month, summary: null, note: '這個月沒有拜訪紀錄可以整理' });
  }

  // 拜訪紀錄只有日期沒有時間，依原始列順序當次序；外勤文字紀錄沒有 Summary/Pain Points/
  // Action Items（只有錄音被 AppSheet 的 AI 機器人處理過才會有），缺的欄位就不塞進 prompt，
  // 不要假裝每筆都有結構化欄位。
  const linesForPrompt = monthVisits.map(v => {
    const parts = [`[${v.date}] 拜訪內容：${v.content || '（無內容）'}`];
    if (v.summary) parts.push(`Summary：${v.summary}`);
    if (v.painPoints) parts.push(`Pain Points：${v.painPoints}`);
    if (v.actionItems) parts.push(`Action Items：${v.actionItems}`);
    return parts.join('；');
  }).join('\n');

  const prompt = `以下是同一家藥局在同一個月份的所有拜訪紀錄（可能有的只有拜訪內容、沒有 Summary/Pain Points/Action Items，因為那些欄位只有錄音被 AI 分析過才會有）：

${linesForPrompt}

請整理成三段話，分別是「這個月談了什麼」「藥師反應」「要跟進的事」，只根據上面實際出現的內容整理，不要自己掰內容，缺的部分可以寫「沒有特別記錄」。
只輸出 JSON，不要 markdown 包裹、不要任何說明文字。
輸出格式（嚴格遵守，不要多加欄位）：
{"talked":"...","reaction":"...","followUp":"..."}`;

  // 照抄 handleParseLineNotes 已驗證過的可靠模式：多模型備援＋雙重逾時＋JSON驗證重試，
  // 不是只要「有回應」就算數（跟話術生成 handleGenerateScript 那套直打 Gemini、無備援不一樣）。
  const models = [
    'nvidia/nemotron-3.5-super-vl:free',
    'nvidia/nemotron-3.5-lightning:free',
    'nvidia/nemotron-3-ultra-550b-a55b:free',
    'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
    'xingchen-agi/xing4.0-29b-a4b:free',
    'google/gemma-4-31b-it:free',
    'google/gemma-4-26b-a4b-it:free',
    'cohere/north-mini-code:free',
  ];
  function extractJson(content) {
    const match = content.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try { JSON.parse(match[0]); return match[0]; } catch (e) { return null; }
  }
  let parsed = null, lastError = '';
  const tStart = Date.now();
  const OVERALL_DEADLINE_MS = 25000;
  for (const model of models) {
    if (Date.now() - tStart > OVERALL_DEADLINE_MS) { lastError = lastError || '整體逾時'; break; }
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);
    const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('逾時（超過10秒未回應）')), 10000));
    try {
      const res = await Promise.race([
        fetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${env.OPENROUTER_KEY}`,
            'HTTP-Referer': 'https://bh06211301.github.io',
            'X-Title': 'Pharmacy Smart Board',
          },
          body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], max_tokens: 2000, temperature: 0.3 }),
          signal: controller.signal,
        }),
        timeoutPromise,
      ]);
      clearTimeout(timeoutId);
      const data = await res.json();
      const content = data.choices?.[0]?.message?.content;
      if (!content || !content.trim()) { lastError = data.error?.message || 'empty content'; continue; }
      const jsonStr = extractJson(content);
      if (!jsonStr) { lastError = '回應不是有效 JSON'; continue; }
      parsed = JSON.parse(jsonStr);
      if (!parsed.talked && !parsed.reaction && !parsed.followUp) { parsed = null; lastError = 'JSON缺必要欄位'; continue; }
      break;
    } catch (e) {
      clearTimeout(timeoutId);
      lastError = e.message;
    }
  }
  if (!parsed) return json({ error: 'AI 摘要產生失敗（已試完備援模型清單）：' + lastError }, 502);

  const summary = {
    talked: parsed.talked || '', reaction: parsed.reaction || '', followUp: parsed.followUp || '',
    visitCount: monthVisits.length, generatedAt: new Date().toISOString(),
  };
  if (env.TODOS_KV) await env.TODOS_KV.put(storeSummaryKvKey_(id, month), JSON.stringify(summary));
  return json({ ok: true, id, month, summary });
}

// ============================================================
// 22. LINE 速記解析（業務員在 LINE 上用極簡速記打的拜訪/訂單筆記，
//     比對真實產品/藥局清單解析成結構化草稿；純回傳顯示，不寫入任何資料表）
// ============================================================
async function handleParseLineNotes(request, env) {
  const tStart = Date.now();
  const { text } = await request.json();
  if (!text || !text.trim()) return json({ error: '缺少文字內容' }, 400);

  const [productData, pharmacyData] = await Promise.all([
    fetchGvizSheet(env.SHEET_PRODUCT, null, env),
    fetchGvizSheet(env.SHEET_PHARMACY, '新客戶資料表_AppSheet', env),
  ]);
  console.log(`[parse-line-notes] sheets fetched, elapsed=${Date.now() - tStart}ms`);

  const products = productData.rows
    .map(row => ({
      id:       String(gvizGet(row, productData.colMap, '產品編號2') || '').trim(),
      name:     String(gvizGet(row, productData.colMap, '產品名稱') || '').trim(),
      category: String(gvizGet(row, productData.colMap, '小分類名稱') || '').trim(),
    }))
    .filter(p => p.id && p.name);

  const pharmacies = pharmacyData.rows
    .map(row => ({
      id:   String(gvizGet(row, pharmacyData.colMap, 'Customer_ID') || '').trim(),
      name: String(gvizGet(row, pharmacyData.colMap, '店名') || '').trim(),
    }))
    .filter(p => p.id && p.name);

  const now = new Date();
  const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

  const prompt = `你是藥局業務助理，幫忙把業務員在 LINE 上用極簡速記打的拜訪/訂單筆記，解析成結構化資料。

【真實產品清單】（id|名稱|分類，只能比對到這個清單裡的產品，比對不到就老實標記找不到，不要亂猜一個相近的名字）：
${products.map(p => `${p.id}|${p.name}|${p.category}`).join('\n')}

【真實藥局清單】（id|店名，只能比對到這個清單裡的店，比對不到就老實標記找不到）：
${pharmacies.map(p => `${p.id}|${p.name}`).join('\n')}

【已知的錯字/暱稱對照】（業務員常用語音輸入打字，同一個產品每次打錯的方式都不一樣，以下是過去驗證過的對應，供參考不是全部，共用同一個字不代表是同一個產品，例如「肝尖」是甘堅胃腸藥、「肝藥」卻是朝鮮薊，不要只看字面相似度）：
舒伯特→葡萄糖-舒伯特葡萄糖；隻麻酥/芝麻素→芝麻素-新樂康芝麻素；愛寧書/愛寧叔→新愛寧舒錠；補精→美佳養生濃縮補精；鈣/蓋→新勇力優鈣；退熱貼→新泰康退熱貼；血紅素→金速美血紅素；諾力鈣/葡萄糖安/葡萄糖胺→諾立維他鈣；多多b→多多維力錠；B50/b50→富美樂B錠；膠原蛋白粉→泰康膠原蛋白胜肽粉；義課粽/異客總→益克綜膠囊食品；草先機/樂保養/肝藥→朝鮮薊-樂寶益；見了清→健樂清；肝尖/肝尖中→新甘樫胃腸藥

【原始文字】（格式通常是「日期標題」+「HH:MM 姓名 內容」逐行，今天是 ${todayStr}）：
${text}

請依照以下規則解析：
1. 同一天內、時間間隔在15分鐘以內的連續訊息，判斷為同一次拜訪（同一家店），除非中間出現新的明確店名。時間間隔超過1小時，視為換了一家店（即使沒有重新打店名）。
2. 每次拜訪要盡量判斷是哪家店（用藥局清單比對），比對不到就 store 填 null、storeConfidence 填 "none"，不要亂猜一個相近的店名。
3. 每一行裡「產品+數字黏在一起」代表品項+數量（例如「葉黃素3」= 葉黃素 數量3），沒有數字就預設數量1，「各二」「兩盒」這類中文數量詞也要換成數字。
4. 排班提醒（日期、時段文字）、人名+評語、純店名列表、「圖片」這類不是訂單內容的行，整行原文放進 skippedLines，不要當作品項硬塞進某次拜訪。
5. 查不到對應產品的詞，仍要放進該次拜訪的 items 裡（保留原始文字），但 matchedProductId/matchedProductName 填 null、confidence 填 "none"，不要自己掰一個相近產品名稱。
6. 只輸出 JSON，不要 markdown 包裹、不要任何說明文字。

輸出格式（嚴格遵守，不要多加欄位）：
{"visits":[{"date":"YYYY-MM-DD","timeRange":"16:10-16:10","store":{"id":"C071","name":"康喜藥局"},"storeConfidence":"high|medium|low|none","items":[{"raw":"原始文字","matchedProductId":"1A","matchedProductName":"正式名稱","qty":3,"confidence":"high|medium|low|none"}],"note":""}],"skippedLines":["原始文字"]}
（store 查無對應時填 null；matchedProductId/matchedProductName 查無對應時都填 null）`;

  // 改走 OpenRouter（2026-10-24）：直接打 Gemini API 在 Cloudflare Workers 上會遇到
  // 「User location is not supported」地區限制（Cloudflare 出口IP不固定，剛好分配到
  // Google 不支援的地區就會被拒絕，跟帳號/金鑰/模型都無關），照抄 visit-worker 已經驗證
  // 穩定的備援模型清單 + JSON 驗證重試邏輯，不是只要「有回應」就算數
  // 2026-10-24 用 OpenRouter 的 /api/v1/models 即時查過，這批是當下真的還在架上的免費模型
  // （visit-worker 2026-10-07 那份清單短短不到一個月又有一半掛掉/被限流，免費模型汰換很快，
  //   之後若又大量失敗，用同樣方式重新查 https://openrouter.ai/api/v1/models 重排清單即可）
  const models = [
    'nvidia/nemotron-3.5-super-vl:free',
    'nvidia/nemotron-3.5-lightning:free',
    'nvidia/nemotron-3-ultra-550b-a55b:free',
    'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
    'xingchen-agi/xing4.0-29b-a4b:free',
    'google/gemma-4-31b-it:free',
    'google/gemma-4-26b-a4b-it:free',
    'cohere/north-mini-code:free',
  ];

  function extractJson(content) {
    const match = content.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      JSON.parse(match[0]);
      return match[0];
    } catch (e) {
      return null;
    }
  }

  let parsed = null;
  let lastError = '';

  console.log(`[parse-line-notes] promptLen=${prompt.length} elapsedSoFar=${Date.now() - tStart}ms`);
  const OVERALL_DEADLINE_MS = 25000;
  for (const model of models) {
    // 整條備援清單合計最多 25 秒，不管試到第幾個模型，時間到就直接放棄，不要讓單一個卡住的模型
    // 拖垮整個請求（曾經實測過：單一模型就算設了 10 秒逾時，在某些情況下還是可能不觸發）
    if (Date.now() - tStart > OVERALL_DEADLINE_MS) {
      console.log(`[parse-line-notes] overall deadline (${OVERALL_DEADLINE_MS}ms) reached, stop trying more models`);
      lastError = lastError || '整體逾時';
      break;
    }
    const t0 = Date.now();
    // 單一模型最多等 10 秒，卡住/掛著不回應就直接換下一個，不要讓整條備援清單被一個模型拖垮
    // 雙重保險：AbortController 中斷連線 + Promise.race 強制逾時，避免只靠 AbortSignal 在某些情況下沒確實生效
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);
    const timeoutPromise = new Promise((_, reject) => {
      setTimeout(() => reject(new Error('逾時（超過10秒未回應）')), 10000);
    });
    try {
      const res = await Promise.race([
        fetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${env.OPENROUTER_KEY}`,
            'HTTP-Referer': 'https://bh06211301.github.io',
            'X-Title': 'Pharmacy Smart Board',
          },
          body: JSON.stringify({
            model,
            messages: [{ role: 'user', content: prompt }],
            max_tokens: 8000,
            temperature: 0.2,
          }),
          signal: controller.signal,
        }),
        timeoutPromise,
      ]);
      clearTimeout(timeoutId);
      const elapsed = Date.now() - t0;
      const data = await res.json();
      const content = data.choices?.[0]?.message?.content;
      console.log(`[parse-line-notes] model=${model} status=${res.status} elapsed=${elapsed}ms contentLen=${content?.length || 0} errMsg=${data.error?.message || ''}`);
      if (!content || !content.trim()) {
        lastError = data.error?.message || 'empty content';
        continue;
      }
      const jsonStr = extractJson(content);
      if (!jsonStr) {
        lastError = '回應不是有效 JSON';
        console.log(`[parse-line-notes] contentPreview=${content.slice(0, 200)}`);
        continue;
      }
      parsed = JSON.parse(jsonStr);
      break;
    } catch (e) {
      clearTimeout(timeoutId);
      const elapsed = Date.now() - t0;
      const msg = e.name === 'AbortError' ? '逾時（超過10秒未回應）' : e.message;
      console.log(`[parse-line-notes] model=${model} EXCEPTION elapsed=${elapsed}ms msg=${msg}`);
      lastError = msg;
      continue;
    }
  }

  if (!parsed) return json({ error: `AI 解析失敗（已試過全部備援模型）：${lastError}` }, 500);

  return json({ ok: true, visits: parsed.visits || [], skippedLines: parsed.skippedLines || [] });
}

// ============================================================
// SmartRoute 規劃流程 v2 第 1 階段：/api/plan、/api/rules、/api/followups
// docs/SPEC.md 第 4 節。參數都在 planner-config.js，這裡只有計算邏輯。
// 環境變數新增：SHEET_SCREENING（藥局每日異動追蹤）、SHEET_PLANNER（藥局規劃資料）
// ============================================================

// 改呼叫 fetchGvizSheet()，吃它的 SWR 快取——SHEET_PLANNER 的「待追蹤」／「店家規則」／
// 「階段歷程」三個分頁分別被 5/4/4 處各自獨立讀取，同一次頁面載入裡同一張表常常被重新讀好幾次。
// 對應的寫入端點（handlePlannerFollowups／handlePlannerRules／handleFunnelResult）已經補上
// invalidateGvizCache_() 清快取，避免使用者剛改完資料卻看到舊的（SWR 不設 TTL，被清掉的 key
// 下一次讀取會同步重新抓一次，不是回舊資料）。
async function fetchGvizRows(sheetId, sheetName, env, ctx, cacheMeta) {
  const { rows, colMap } = await fetchGvizSheet(sheetId, sheetName, env, ctx, cacheMeta);
  return rows.map(row => {
    const get = (label) => row.c[colMap[label]]?.v ?? '';
    return { get };
  });
}

async function invalidateGvizCache_(env, sheetId, sheetName) {
  if (!env || !env.TODOS_KV || !sheetId) return;
  await env.TODOS_KV.delete(`gviz:${sheetId}:${sheetName || ''}`).catch(() => {});
}

// 2026-10-31 修正：呼叫端常常直接傳 fetchGvizRows() 的 f.get('期限') 這種原始 gviz 格式
// （例如 "Date(2026,10,2)"），new Date(...) 對這種字串會解析失敗變成 Invalid Date，
// 回傳 null。但呼叫端幾乎都寫成 `-daysBetween(...)`，JS 對 null 取負號會轉型成 -0（也就是 0），
// 不會維持 null，造成「只要有填期限，天數差一律被當成 0」——新店待追蹤分數因此永遠落在
// 「剩3天內」這個最高分級、正式客戶的到期判斷永遠觸發、主選單待追蹤徽章永遠多算。
// 這裡先用既有的 parseGvizDate() 正規化（它對已經是一般日期字串的輸入是no-op，不影響其他呼叫端）。
function daysBetween(fromDateStr, toDate) {
  if (!fromDateStr) return null;
  const from = new Date(String(parseGvizDate(fromDateStr)).replace(/\//g, '-'));
  if (isNaN(from)) return null;
  return Math.floor((toDate - from) / 86400000);
}

function ratioTierOf(ratio) {
  if (ratio >= PLANNER_CONFIG.ratioColorThresholds.veryLate) return 'very-late';
  if (ratio >= PLANNER_CONFIG.ratioColorThresholds.late) return 'late';
  if (ratio >= PLANNER_CONFIG.ratioColorThresholds.soon) return 'soon';
  return 'early';
}

// ============================================================
// 客戶叫貨健康度分級（2026-10-27 改版）
// /api/plan（正式客戶排序）跟 /api/customer-tiers（客戶總覽頁分級）共用這一組函數，
// 確保兩邊看到的「這家是大咖/潛力新店/冷淡/一般」永遠一致。
// ============================================================
// 排除規則（2026-10-27 第二版，統一叫「不拜訪」）。符合任一條都不進任何統計分母，但要能在 A1 手動加成
// 「送貨」錨點（錨點 UI 還沒做，這裡只管排除分級/排序）：
//   - Z 欄「停用」有值：死客戶，無條件排除，不算進「不拜訪」這組。
//   - AA 欄「負責人」＝老爸：系統對老爸那邊的叫貨大多沒有紀錄（詳見 CLAUDE.md「死客戶／爸爸客戶 改欄位化」）。
//   - F 欄「縣市」在 PLANNER_CONFIG.excludedCities（新竹縣/新竹市）：C130 艾美藥局縣市欄本來就是新竹縣，
//     這條規則已經會抓到它，不用另開例外清單。
//   - C 欄「狀態」＝不拜訪：手動標記（目前 C135、C047 已填），取代原本叫「其他通路」的名字。
// 2026-11-01：「不拜訪」特別通路排除（例：C135政治大學選舉研究中心、C047——SPEC.md 4.5 記過的
// 手動標記），A1 評分跟 A2 店家規則清單都要排除，且這條判斷優先於「負責人=老爸保留」：不拜訪的店
// 即使負責人不是老爸也要排除，老爸的店只有在「不是不拜訪」時才保留在 A2。兩邊共用這支，不要各寫一次。
function isMarkedDoNotVisit_(p) {
  return p.status === '不拜訪';
}

function isEligibleForTiering_(p) {
  if (p.deadReason) return false;
  if (isMarkedDoNotVisit_(p)) return false;
  if (p.owner === '老爸') return false;
  if (PLANNER_CONFIG.excludedCities.indexOf(p.city) >= 0) return false;
  return true;
}

function monthsSinceJs(d1, d2) {
  let months = (d2.getFullYear() - d1.getFullYear()) * 12 + (d2.getMonth() - d1.getMonth());
  if (d2.getDate() < d1.getDate()) months -= 1;
  return Math.max(months, 0);
}

function percentile_(sorted, p) {
  if (!sorted.length) return null;
  const k = (sorted.length - 1) * p, f = Math.floor(k), c = Math.min(f + 1, sorted.length - 1);
  return f === c ? sorted[f] : sorted[f] + (sorted[c] - sorted[f]) * (k - f);
}

function quartiles_(sorted) {
  if (!sorted.length) return { min: null, q1: null, median: null, q3: null, max: null };
  return { min: sorted[0], q1: percentile_(sorted, 0.25), median: percentile_(sorted, 0.5), q3: percentile_(sorted, 0.75), max: sorted[sorted.length - 1] };
}

// 依客戶代號分組的叫貨統計。eligiblePharmacies 必須是已經過 isEligibleForTiering_ 篩過的名單，
// 訂單主檔裡不在名單上的 id（死客戶/老爸/新竹/不拜訪）直接跳過，不會污染任何分母。
// 2026-10-27 補：月均跟近3個月都改用「叫貨－退貨」淨額，不再只看叫貨——寄賣店 7 個月整理退貨時，
// 賣不掉的會退回、賣掉的會轉進貨再下一張單，兩筆都算叫貨會把同一批貨算兩次（自強藥局 C113 實測驗證過，
// 詳見 SPEC 4.5）。退貨單（returnOrderRows）的「店名」欄位直接存 Customer_ID，不用再 join 到明細。
function buildOrderStatsById_(orderRows, orderColMap, returnOrderRows, returnOrderColMap, eligiblePharmacies, today) {
  const nameById = {};
  eligiblePharmacies.forEach(p => { nameById[p.id] = p.name; });

  const ordersById = {};
  orderRows.forEach(row => {
    const id = String(row.c[orderColMap['店名']]?.v || '').trim();
    if (!id || !nameById[id]) return;
    const d = parseGvizDate(row.c[orderColMap['訂單日期']]?.v || '');
    if (!d) return;
    const date = new Date(String(d).replace(/\//g, '-'));
    if (isNaN(date)) return;
    const amount = parseFloat(row.c[orderColMap['總金額']]?.v || 0) || 0;
    (ordersById[id] = ordersById[id] || []).push({ date, amount });
  });

  const returnsById = {};
  returnOrderRows.forEach(row => {
    const id = String(row.c[returnOrderColMap['店名']]?.v || '').trim();
    if (!id || !nameById[id]) return;
    const d = parseGvizDate(row.c[returnOrderColMap['退貨日期']]?.v || '');
    if (!d) return;
    const date = new Date(String(d).replace(/\//g, '-'));
    if (isNaN(date)) return;
    const amount = parseFloat(row.c[returnOrderColMap['退貨金額']]?.v || 0) || 0;
    (returnsById[id] = returnsById[id] || []).push({ date, amount });
  });

  const yearAgo = new Date(today); yearAgo.setFullYear(yearAgo.getFullYear() - 1);
  const threeMoAgo = new Date(today); threeMoAgo.setMonth(threeMoAgo.getMonth() - 3);

  const statsById = {};
  eligiblePharmacies.forEach(p => {
    const orders = ordersById[p.id] || [];
    if (!orders.length) {
      statsById[p.id] = { id: p.id, name: p.name, hasOrders: false };
      return;
    }
    const returns = returnsById[p.id] || [];

    const dates = orders.map(o => o.date);
    const firstDate = new Date(Math.min(...dates));
    const lastDate = new Date(Math.max(...dates));

    const monthSet12mo = new Set();
    orders.forEach(o => { if (o.date >= yearAgo && o.date <= today) monthSet12mo.add(o.date.getFullYear() + '-' + o.date.getMonth()); });

    // 叫貨次數＝不同叫貨日期的數量（不是月份數，用來判斷「有沒有回購」）——只看叫貨，退貨不影響這個次數
    const orderCount = new Set(orders.map(o => o.date.toISOString().slice(0, 10))).size;

    const coopMonths = Math.max(monthsSinceJs(firstDate, today), 1);
    const totalOrderAmount = orders.reduce((s, o) => s + o.amount, 0);
    const totalReturnAmount = returns.reduce((s, o) => s + o.amount, 0);
    const netAmount = totalOrderAmount - totalReturnAmount;
    const avgMonthly = netAmount / coopMonths;

    const amount3moOrders = orders.filter(o => o.date >= threeMoAgo && o.date <= today).reduce((s, o) => s + o.amount, 0);
    const amount3moReturns = returns.filter(o => o.date >= threeMoAgo && o.date <= today).reduce((s, o) => s + o.amount, 0);
    const amount3mo = amount3moOrders - amount3moReturns; // 淨額，退貨比新單多時可以是負數
    const recent3MonthlyRate = amount3mo / 3;
    const momentumRatio = avgMonthly > 0 ? recent3MonthlyRate / avgMonthly : 0;

    statsById[p.id] = {
      id: p.id, name: p.name, hasOrders: true,
      firstDate: firstDate.toISOString().slice(0, 10), coopMonths,
      lastOrderDate: lastDate.toISOString().slice(0, 10),
      orderMonths12mo: monthSet12mo.size, orderCount,
      totalOrderAmount, totalReturnAmount, netAmount, avgMonthly, amount3mo, recent3MonthlyRate, momentumRatio,
      daysSinceLastOrder: Math.floor((today - lastDate) / 86400000),
      monthsSinceLastOrder: monthsSinceJs(lastDate, today),
    };
  });
  return statsById;
}

function avgMonthlyPercentile_(statsById, p) {
  const list = Object.values(statsById).filter(s => s.hasOrders).map(s => s.avgMonthly).sort((a, b) => a - b);
  return percentile_(list, p);
}

// 動量提醒（叫貨下滑／叫貨回溫），跟分級正交——大咖/潛力新店/一般都可能觸發，冷淡不標下滑
// （冷淡本身已經代表近3個月必定是0，標下滑沒有新資訊；回溫門檻>200%在冷淡狀態下數學上也不可能達成）。
function detectMomentumAlert_(stat, tier, medianAvgMonthly) {
  const A = PLANNER_CONFIG.alertThresholds;
  if (tier !== '冷淡' && stat.avgMonthly >= medianAvgMonthly && stat.momentumRatio < A.decliningMomentumBelow) {
    return '叫貨下滑';
  }
  if (stat.momentumRatio > A.reboundMomentumAbove) {
    return '叫貨回溫';
  }
  return null;
}

// 分級＋提醒合一（2026-10-27 第二版）：大咖 ▸ 首批後沒回購 ▸ 潛力新店 ▸ 冷淡 ▸ 一般，依序檢查，符合就停。
// 「首批後沒回購」判斷是分級序列的一部分（命中就強制歸一般，不會被判成潛力新店），
// 跟「叫貨下滑／叫貨回溫」這組動量提醒是分開邏輯，兩者不會同時出現在同一家店上。
// 門檻與間隔集中在 PLANNER_CONFIG.tierThresholds / tierIntervalDays / alertThresholds。
function classifyTierAndAlert_(stat, p70AvgMonthly, medianAvgMonthly) {
  const T = PLANNER_CONFIG.tierThresholds;
  const A = PLANNER_CONFIG.alertThresholds;
  if (!stat.hasOrders) return { tier: '一般', intervalDays: PLANNER_CONFIG.tierIntervalDays.一般, alert: null };

  if (stat.orderMonths12mo >= T.bigAccountMinMonths) {
    const tier = '大咖';
    return { tier, intervalDays: PLANNER_CONFIG.tierIntervalDays[tier], alert: detectMomentumAlert_(stat, tier, medianAvgMonthly) };
  }
  if (stat.coopMonths <= T.potentialMaxCoopMonths && stat.orderCount === 1 && stat.daysSinceLastOrder > A.noRepeatMinDaysSince) {
    return { tier: '一般', intervalDays: PLANNER_CONFIG.tierIntervalDays.一般, alert: '首批後沒回購' };
  }
  if (stat.coopMonths <= T.potentialMaxCoopMonths && stat.avgMonthly >= p70AvgMonthly) {
    const tier = '潛力新店';
    return { tier, intervalDays: PLANNER_CONFIG.tierIntervalDays[tier], alert: detectMomentumAlert_(stat, tier, medianAvgMonthly) };
  }
  if (stat.monthsSinceLastOrder > T.coldMinMonthsSinceOrder) {
    return { tier: '冷淡', intervalDays: PLANNER_CONFIG.tierIntervalDays.冷淡, alert: null };
  }
  const tier = '一般';
  return { tier, intervalDays: PLANNER_CONFIG.tierIntervalDays[tier], alert: detectMomentumAlert_(stat, tier, medianAvgMonthly) };
}

// 兩個日期字串取比較晚的那個（其中一個缺就回另一個；都缺回 null）——用來算「最後接觸日」＝拜訪或叫貨取比較近的
function laterDateOrNull_(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return (new Date(String(a).replace(/\//g, '-')) >= new Date(String(b).replace(/\//g, '-'))) ? a : b;
}

async function handleCustomerTiers(env) {
  const today = new Date();
  const [pharmaciesRes, orderData, returnOrderData] = await Promise.all([
    handleGetPharmacies(null, env).then(r => r.json()),
    fetchOrderMasterRows(env),
    fetchGvizSheet(env.SHEET_RETURN_ORDER, null, env),
  ]);

  const allPharmacies = pharmaciesRes.pharmacies || [];
  const eligible = allPharmacies.filter(isEligibleForTiering_);
  const statsById = buildOrderStatsById_(orderData.rows, orderData.colMap, returnOrderData.rows, returnOrderData.colMap, eligible, today);

  const p70AvgMonthly = avgMonthlyPercentile_(statsById, 0.70);
  const medianAvgMonthly = avgMonthlyPercentile_(statsById, 0.50);

  const tiers = { 潛力新店: [], 大咖: [], 冷淡: [], 一般: [] };
  const neverOrdered = [];
  const noRepeatOrder = [];
  const declining = [];
  const rebounding = [];

  eligible.forEach(p => {
    const stat = statsById[p.id];
    if (!stat.hasOrders) { neverOrdered.push({ id: p.id, name: p.name }); return; }
    const { tier, alert } = classifyTierAndAlert_(stat, p70AvgMonthly, medianAvgMonthly);
    stat.tier = tier;
    stat.rankScore = stat.momentumRatio * stat.avgMonthly;
    tiers[tier].push(stat);

    if (alert === '首批後沒回購') noRepeatOrder.push(stat);
    else if (alert === '叫貨下滑') declining.push(stat);
    else if (alert === '叫貨回溫') rebounding.push(stat);
  });

  const allStatsWithOrders = Object.values(statsById).filter(s => s.hasOrders);
  const top15 = allStatsWithOrders.slice().sort((a, b) => b.rankScore - a.rankScore).slice(0, 15);

  return json({
    ok: true,
    note: '只讀分析；跟 /api/plan 共用 classifyTierAndAlert_，分級定義保證兩邊一致',
    excludedCount: {
      total: allPharmacies.length, afterExclude: eligible.length,
      dead: allPharmacies.filter(p => p.deadReason).length,
      dad: allPharmacies.filter(p => p.owner === '老爸').length,
      hsinchu: allPharmacies.filter(p => PLANNER_CONFIG.excludedCities.indexOf(p.city) >= 0).length,
      noVisit: allPharmacies.filter(p => p.status === '不拜訪').length,
    },
    neverOrderedCount: neverOrdered.length,
    neverOrdered,
    tierCounts: Object.fromEntries(Object.entries(tiers).map(([k, v]) => [k, v.length])),
    tiers,
    avgMonthlyQuartiles: quartiles_(allStatsWithOrders.map(s => s.avgMonthly).sort((a, b) => a - b)),
    p70AvgMonthly, medianAvgMonthly,
    orderMonthsQuartiles: quartiles_(allStatsWithOrders.map(s => s.orderMonths12mo).sort((a, b) => a - b)),
    top15,
    noRepeatOrder, declining, rebounding,
  });
}

// 星期：同時接受「、」和「,」分隔（Sheets 多選存成逗號格式，手動輸入常用頓號）
const WEEKDAY_NAMES = ['日', '一', '二', '三', '四', '五', '六']; // 對應 JS Date.getDay() 0~6
function matchesWeekday(weekdaysStr, planDate) {
  if (!weekdaysStr) return false;
  const todayName = WEEKDAY_NAMES[planDate.getDay()];
  return weekdaysStr.split(/[、,]/).map(s => s.trim()).includes(todayName);
}

// 每月日期：格式「起-迄」（含「5-5」這種單日），檢查規劃日的「日」是否落在範圍內
function matchesMonthDay(monthDaysStr, planDate) {
  if (!monthDaysStr) return false;
  const m = String(monthDaysStr).match(/^(\d+)\s*-\s*(\d+)$/);
  if (!m) return false;
  const day = planDate.getDate();
  return day >= parseInt(m[1], 10) && day <= parseInt(m[2], 10);
}

// 2026-10-25 補：/api/plan 每家店附上 ruleStatus（可以去／擋住／提醒＋規則說明），A1/A8 第 2 階段要用。
// 日期無關的規則（星期、每月日期都空白，例如「拜訪前先做」「其他提醒」類）一律視為永遠適用。
// 衝突對話框（A4）、自動調整時段仍排在第 3 階段，這裡只做標示，不會真的改排序。
function evalRuleStatus(ruleRows, storeId, planDate) {
  const matched = ruleRows.filter(r => {
    if (r.get('店家代號') !== storeId) return false;
    if ((r.get('狀態') || '有效') !== '有效') return false;
    const weekdays = r.get('星期');
    const monthDays = r.get('每月日期');
    if (!weekdays && !monthDays) return true; // 沒有日期限制的規則，永遠適用
    return matchesWeekday(weekdays, planDate) || matchesMonthDay(monthDays, planDate);
  });
  if (!matched.length) return { status: '可以去', rules: [] };

  const block = matched.find(r => r.get('排程處理') === '擋住');
  if (block) return { status: '擋住', rules: matched.map(r => r.get('說明')).filter(Boolean) };

  const adjust = matched.find(r => r.get('排程處理') === '自動調整');
  if (adjust) return { status: '自動調整', rules: matched.map(r => r.get('說明')).filter(Boolean) };

  return { status: '提醒', rules: matched.map(r => r.get('說明')).filter(Boolean) };
}

// 待追蹤分：該店全部未完成待追蹤加總，上限 followupScoreCap；同時回傳給 reason 用的摘要文字
function scoreFollowups(followupRows, storeId, planDate) {
  let score = 0;
  const items = [];
  followupRows.forEach(f => {
    if (f.get('店家代號') !== storeId) return;
    if ((f.get('狀態') || '未完成') !== '未完成') return;
    const deadlineType = f.get('期限類型') || '下次經過';
    const item = f.get('事項') || '';
    let points = 0;
    if (deadlineType === '下次經過') {
      points = PLANNER_CONFIG.followupScore.nextVisit;
    } else {
      // daysBetween(a,b) 算的是 b-a（天數），這裡要「期限 - 規劃日」還剩幾天
      const deadline = f.get('期限');
      const daysUntil = deadline ? -daysBetween(deadline, planDate) : null;
      if (daysUntil === null) points = PLANNER_CONFIG.followupScore.dueLater;
      else if (daysUntil <= 3) points = PLANNER_CONFIG.followupScore.dueWithin3Days;
      else if (daysUntil <= 7) points = PLANNER_CONFIG.followupScore.dueWithin7Days;
      else points = PLANNER_CONFIG.followupScore.dueLater;
    }
    score += points;
    if (item) items.push(item);
  });
  return { score: Math.min(score, PLANNER_CONFIG.followupScoreCap), items };
}

// 主選單「待追蹤」紅色數字徽章＝3天內到期（含逾期）的未完成待追蹤件數，不含「下次經過」這種沒有
// 具體日期的（算不出「幾天內」）。handlePlannerPlan（A1）跟 handleListPlannerFollowups（A3）都要用
// 同一個數字，2026-10-31 抽成共用函式，不要兩邊各寫一次同樣的算法。
function computeFollowupsDueSoonBadge_(followupRows) {
  const now = new Date();
  return followupRows.filter(f => {
    if ((f.get('狀態') || '未完成') !== '未完成') return false;
    if ((f.get('期限類型') || '下次經過') !== '指定日期前') return false;
    const deadline = f.get('期限');
    if (!deadline) return false;
    const daysUntil = -daysBetween(deadline, now);
    return daysUntil <= 3;
  }).length;
}

// 待追蹤拆成「已到期」跟「還沒到期」兩組：已到期的整筆變成 anchors（來源標「待追蹤」），不參加排名；
// 還沒到期的（含「下次經過」這種沒有具體日期的）留在原地，乘上 followupMultiplier 影響排序分。
// 期限類型＝下次經過：沒有具體日期可比，一律視為「還沒到期」。
// 2026-11-02：從 handlePlannerPlan 內部抽成獨立函式，/api/week（buildCustomerOverview_）也要用，
// 不要兩邊各寫一次同樣的拆分邏輯。
function splitFollowups_(followupRows, storeId, planDate) {
  const due = [], notDue = [];
  followupRows.forEach(f => {
    if (f.get('店家代號') !== storeId) return;
    if ((f.get('狀態') || '未完成') !== '未完成') return;
    const deadlineType = f.get('期限類型') || '下次經過';
    const item = f.get('事項') || '';
    if (deadlineType === '指定日期前') {
      const deadline = f.get('期限');
      const daysUntil = deadline ? -daysBetween(deadline, planDate) : null;
      if (daysUntil !== null && daysUntil <= 0) { due.push({ item, deadline }); return; }
    }
    notDue.push({ item });
  });
  return { due, notDue };
}

// 「這週要做的」拖放/按鈕指派到某天時，判斷某店是否已經有一筆未完成、事項開頭是 prefix 的待追蹤
// （目前只有「拜訪：」在用這支嚴格版——判斷「逾期沒去的店」已經排過，見 handleWeekOverview），
// 避免同一件事在「這週要做的」清單跟日曆上重複出現。「請款」改用下面放寬版的
// findActiveBillingFollowup_（2026-11-02 松江健保案例，手動建立的舊待追蹤文字不是標準格式，
// 嚴格比對抓不到）。回傳該筆的期限（可能是 null，表示期限類型是「下次經過」），沒有找到回 null。
function findActiveFollowupByPrefix_(followupRows, storeId, prefix) {
  const hit = followupRows.find(f =>
    f.get('店家代號') === storeId &&
    (f.get('狀態') || '未完成') === '未完成' &&
    String(f.get('事項') || '').startsWith(prefix)
  );
  return hit ? { followupId: hit.get('待追蹤ID') || null, deadline: hit.get('期限') || null } : null;
}

// 請款的比對刻意放寬成「事項文字包含『請款』」而不是嚴格比對「請款：」開頭——2026-11-02 實測踩到：
// 松江健保(C034)已經有一筆手動建立、文字是「請款一半 跨年後一半」（不是本功能產生的標準格式）的
// 未完成待追蹤，嚴格比對抓不到，導致同一家店同時出現在「有期限的待追蹤」跟「還沒指定日期的請款」
// 兩份清單。「拜訪」判斷（上面 findActiveFollowupByPrefix_ 的用法）維持嚴格比對「拜訪：」開頭不能
// 一起放寬——店家規則/待追蹤常見「拜訪前先打電話」這類跟「逾期沒去」完全無關的文字，放寬會誤把
// 真正逾期的店藏起來，比重複顯示還危險；請款這邊兩個方向都比較安全（頂多少顯示一個本來就該顯示的
// 提醒，不會讓真正該收的錢憑空消失，金額仍然算在頂部 banner 裡）。
function findActiveBillingFollowup_(followupRows, storeId) {
  const hit = followupRows.find(f =>
    f.get('店家代號') === storeId &&
    (f.get('狀態') || '未完成') === '未完成' &&
    String(f.get('事項') || '').includes('請款')
  );
  return hit ? { followupId: hit.get('待追蹤ID') || null, deadline: hit.get('期限') || null } : null;
}

// 店家是否有自己的「請款規則」（店家規則分頁，規則類型＝請款規則，狀態＝有效）——有的話代表這家店
// 不走通用的 7 個月寄賣整理規則，例如 C014 來福藥局「隔月5號請款（不走寄賣7個月）」（docs/SPEC.md
// 3.2 記過的決定）。2026-11-02 發現這個決定只記在文件裡，從沒真的寫進計算邏輯，C014 的寄賣訂單
// 照樣被通用7個月規則判定成「待整理」，出現在 A5「還沒指定日期的請款」清單——跟文件決定矛盾，修正。
function hasActiveBillingRule_(ruleRows, storeId) {
  return ruleRows.some(r =>
    r.get('店家代號') === storeId &&
    r.get('規則類型') === '請款規則' &&
    (r.get('狀態') || '有效') === '有效'
  );
}

// 寄賣整理彙整：掃排除規則篩過的名單裡「寄賣中(資料夾)」的訂單，算每家店的 allTotal（不管多久）/
// staleCount/staleMaxMonths/staleTotal（只算 >= consignmentCleanupMonths 個月、且這家店沒有自己
// 請款規則的）。/api/plan（handlePlannerPlan）跟 /api/week（handleWeekOverview）共用，確保兩邊
// 「寄賣待整理」判定一致——此前兩邊各自複製一份同樣的迴圈，這次順便併成一份，不然這個 bug 修了
// 一邊、另一邊會繼續錯。
function buildConsignmentByStore_(orderRows, orderColMap, eligibleIds, ruleRows, referenceDate) {
  const byStore = {};
  orderRows.forEach(row => {
    const status = String(row.c[orderColMap['紅單實體狀態']]?.v || '').trim();
    if (status !== '寄賣中(資料夾)') return;
    const id = String(row.c[orderColMap['店名']]?.v || '').trim();
    if (!id || !eligibleIds.has(id)) return;
    const d = parseGvizDate(row.c[orderColMap['訂單日期']]?.v || '');
    if (!d) return;
    const orderDate = new Date(String(d).replace(/\//g, '-'));
    if (isNaN(orderDate)) return;
    const amount = parseFloat(row.c[orderColMap['總金額']]?.v || 0) || 0;
    const monthsSince = monthsSinceJs(orderDate, referenceDate);
    const entry = (byStore[id] = byStore[id] || { allTotal: 0, staleCount: 0, staleMaxMonths: 0, staleTotal: 0 });
    entry.allTotal += amount;
    if (monthsSince >= PLANNER_CONFIG.consignmentCleanupMonths && !hasActiveBillingRule_(ruleRows, id)) {
      entry.staleCount += 1;
      entry.staleTotal += amount;
      entry.staleMaxMonths = Math.max(entry.staleMaxMonths, monthsSince);
    }
  });
  return byStore;
}

// 正式客戶總覽（tier/倍數/合約寄賣狀態），/api/plan（handlePlannerPlan）跟 /api/week
// （handleWeekOverview）共用，避免兩邊各自算一套倍數/寄賣門檻、長期兜不起來。
// 回傳陣列不含「到期待追蹤變成錨點」的副作用——那是 handlePlannerPlan 自己按當天規劃日才要做的事，
// 每筆項目上掛一個 _dueFollowups（到期的待追蹤清單），由呼叫端決定要不要用、用完記得清掉這個內部欄位。
function buildCustomerOverview_(eligible, statsById, p70AvgMonthly, medianAvgMonthly, ruleRows, visitMap, followupRows, contractByStore, consignmentByStore, planDate) {
  return eligible.map(p => {
    const stat = statsById[p.id];
    const { tier, intervalDays, alert } = classifyTierAndAlert_(stat, p70AvgMonthly, medianAvgMonthly);
    const avgMonthly = stat.hasOrders ? stat.avgMonthly : 0;
    const ruleStatus = evalRuleStatus(ruleRows, p.id, planDate);
    const visitDate = (visitMap[p.id] || {}).lastDate || '';
    const orderDate = stat.hasOrders ? stat.lastOrderDate : '';
    const lastContactDate = laterDateOrNull_(visitDate, orderDate);

    const { due, notDue } = splitFollowups_(followupRows, p.id, planDate);
    const followupMultiplier = notDue.length ? PLANNER_CONFIG.followupMultiplier : 1;
    const notDueItems = notDue.map(f => f.item).filter(Boolean);

    let daysSince, rawRatio;
    if (!lastContactDate) {
      daysSince = null;
      rawRatio = 1.0; // 從未拜訪也從未叫貨：倍數固定 1.0
    } else {
      daysSince = daysBetween(lastContactDate, planDate);
      rawRatio = daysSince / intervalDays;
    }
    const ratioCapForTier = PLANNER_CONFIG.tierRatioCap[tier];
    const ratio = ratioCapForTier ? Math.min(rawRatio, ratioCapForTier) : rawRatio;
    const ratioCapped = ratio !== rawRatio;

    const contractAmount = contractByStore[p.id];
    const isContracted = contractAmount !== undefined;
    const consignment = consignmentByStore[p.id] || null;
    let consignmentMultiplier = 1;
    if (!isContracted && consignment && consignment.staleCount > 0) {
      consignmentMultiplier = PLANNER_CONFIG.consignmentMultiplier;
    }

    const rankScoreBase = ratio * avgMonthly;
    const rankScore = rankScoreBase * followupMultiplier * consignmentMultiplier;
    const score = Math.round(rankScore);

    return {
      id: p.id, name: p.name, type: 'customer', stage: '正式客戶', tier, intervalDays,
      city: p.city, district: p.district,
      daysSince, ratio: Math.round(ratio * 100) / 100, rawRatio: Math.round(rawRatio * 100) / 100, ratioCapped, avgMonthly,
      score, rankScore: Math.round(rankScore), followupMultiplier, followupItems: notDueItems, ruleStatus, alert,
      isContracted, contractAmount: isContracted ? contractAmount : null,
      consignmentAllTotal: consignment ? Math.round(consignment.allTotal) : 0,
      consignmentStaleCount: consignment ? consignment.staleCount : 0,
      consignmentStaleMaxMonths: consignment ? consignment.staleMaxMonths : 0,
      consignmentStaleTotal: consignment ? Math.round(consignment.staleTotal) : 0,
      consignmentMultiplier,
      reason: (daysSince === null
          ? `從未拜訪也從未叫貨，倍數固定 1.0`
          : `${daysSince} / ${intervalDays} 天 = ${(Math.round(rawRatio * 100) / 100)} 倍` +
            (ratioCapped ? `（封頂算 ${ratio}）` : '')) +
        `・月均 $${Math.round(avgMonthly).toLocaleString()}` +
        (followupMultiplier !== 1 ? `・待追蹤×${followupMultiplier}` : '') +
        (consignmentMultiplier !== 1 ? `・寄賣×${consignmentMultiplier}` : '') +
        (notDueItems.length ? `・${notDueItems.join('、')}` : ''),
      _dueFollowups: due,
    };
  });
}

// A1「今天可以跑的區」（2026-11-02）。分區表／座標都在 planner-config.js，這裡只有計算邏輯。
function haversineKm_(a, b) {
  const toRad = x => x * Math.PI / 180;
  const R = 6371;
  const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}
// 直線距離換算大概車程分鐘數：近距離市區車速慢、遠距離有國道可以快，分兩段估，乘 1.3 修正直線
// 距離跟實際路網的落差——這是粗估，不是真實路網距離，前端要清楚標示「約」，不能當精確預估。
function estimateDriveMinutes_(km) {
  const roadKm = km * 1.3;
  const speedKmh = km <= 20 ? 28 : 50;
  return Math.round(roadKm / speedKmh * 60);
}
// 哪個區屬於哪一類分區：基隆/新竹用縣市比對（原公式就是這樣，因為有些區名跟台北的區同名），
// 其餘用行政區名稱比對，都比對不到就是 regionFallbackLabel。
function regionGroupOf_(city, district) {
  for (const g of PLANNER_CONFIG.regionGroups) {
    if (g.cities && g.cities.indexOf(city) >= 0) return g;
    if (g.districts && g.districts.indexOf(district) >= 0) return g;
  }
  return null;
}
// 每類分區的代表車程：區內各行政區車程分鐘數的平均（區跨好幾個行政區，車程本來就是模糊的大概值，
// 不是精確到單一店家的距離）。基隆/新竹用縣市層級代表座標（districtCoords 裡那個城市名當 key）。
function regionMinutesOf_(group) {
  const keys = [...(group.cities || []), ...(group.districts || [])];
  const mins = keys
    .map(k => PLANNER_CONFIG.districtCoords[k])
    .filter(Boolean)
    .map(coord => estimateDriveMinutes_(haversineKm_(PLANNER_CONFIG.regionHomeBase, coord)));
  if (!mins.length) return null;
  return Math.round(mins.reduce((a, b) => a + b, 0) / mins.length);
}
// 彙整每類分區的今天可以跑的區概況：新店家數/最高倍數、客戶該去家數（倍數≥1）、送貨家數
// （anchors 裡 source==='送貨' 的，已經是當天的，不用再篩日期）、大概車程。
// allPharmacies 用全部正式客戶（不是排除規則篩過的 list）查送貨錨點的區域——送貨錨點本來就
//「不管店家是不是排除規則篩過的名單內（老爸/新竹的送貨單也要列出來）」，查區域也要用同一份全量名單，
// 不然老爸的店的送貨會因為不在 list 裡被誤判成「其他」。
function buildTodayRegions_(list, anchors, allPharmacies) {
  const byGroupKey = {};
  PLANNER_CONFIG.regionGroups.forEach(g => { byGroupKey[g.key] = { key: g.key, label: g.label, newStoreCount: 0, maxRatio: 0, customerDueCount: 0, deliveryCount: 0 }; });
  const fallback = { key: 'other', label: PLANNER_CONFIG.regionFallbackLabel, newStoreCount: 0, maxRatio: 0, customerDueCount: 0, deliveryCount: 0 };
  function bucketOf(city, district) {
    const g = regionGroupOf_(city, district);
    return g ? byGroupKey[g.key] : fallback;
  }
  // 2026-11-24：每區「有未完成待追蹤的店與事項」——來源(a) list 裡 type==='customer' 且
  // followupItems（未到期）非空的店；(b) anchors 裡 source==='待追蹤'（已到期，被挪出 list
  // 變成錨點）的項目。同一家店兩個來源要合併成一筆、事項去重，用 Map<bucket物件, Map<storeId,…>>
  // 讓同一個分區物件（byGroupKey[key] 或 fallback）能一直累加到同一份店家清單。
  const followupMaps = new Map();
  function followupMapOf(bucket) {
    if (!followupMaps.has(bucket)) followupMaps.set(bucket, new Map());
    return followupMaps.get(bucket);
  }
  function addFollowup(bucket, id, name, items) {
    if (!items || !items.length) return;
    const map = followupMapOf(bucket);
    const entry = map.get(id) || { id, name, items: new Set() };
    if (!entry.name) entry.name = name;
    items.forEach(it => { if (it) entry.items.add(it); });
    map.set(id, entry);
  }
  list.forEach(item => {
    const b = bucketOf(item.city, item.district);
    if (item.type === 'new-store') {
      b.newStoreCount += 1;
      if (item.ratio !== null && item.ratio > b.maxRatio) b.maxRatio = item.ratio;
    } else if (item.type === 'customer' && item.ratio >= 1) {
      b.customerDueCount += 1;
    }
    if (item.type === 'customer' && item.followupItems && item.followupItems.length) {
      addFollowup(b, item.id, item.name, item.followupItems);
    }
  });
  const pharmacyById = {};
  allPharmacies.forEach(p => { pharmacyById[p.id] = p; });
  const screeningById = {};
  list.filter(item => item.type === 'new-store').forEach(item => { screeningById[item.id] = item; });
  anchors.forEach(a => {
    const p = pharmacyById[a.id] || screeningById[a.id];
    const b = p ? bucketOf(p.city, p.district) : fallback;
    if (a.source === '送貨') {
      b.deliveryCount += 1;
    } else if (a.source === '待追蹤') {
      addFollowup(b, a.id, a.name, a.item ? [a.item] : []);
    }
  });
  function withFollowup(base, bucket, estimateMinutes) {
    const followupStores = Array.from(followupMapOf(bucket).values())
      .map(s => ({ id: s.id, name: s.name, items: Array.from(s.items) }));
    return { ...base, estimateMinutes, followupStores, followupStoreCount: followupStores.length };
  }
  const groups = PLANNER_CONFIG.regionGroups.map(g => withFollowup(byGroupKey[g.key], byGroupKey[g.key], regionMinutesOf_(g)));
  if (fallback.newStoreCount || fallback.customerDueCount || fallback.deliveryCount || followupMapOf(fallback).size) {
    groups.push(withFollowup(fallback, fallback, null));
  }
  // 2026-11-02：依急迫程度排序——有新店的區在前（高倍數優先，同倍數看新店家數多的），沒有新店的區排最後
  groups.sort((a, b) => {
    const aHas = a.newStoreCount > 0;
    const bHas = b.newStoreCount > 0;
    if (aHas !== bHas) return aHas ? -1 : 1;
    if (b.maxRatio !== a.maxRatio) return b.maxRatio - a.maxRatio;
    return b.newStoreCount - a.newStoreCount;
  });
  return groups;
}

// ============================================================
// 今日清單階段二（2026-11-06）：「今日行程」表讀寫共用設定與輔助函式
// ============================================================
// 2026-11-08：B2/B3 驗收通過＋使用者實測正式網站2026-11-27確認正常，正式切到「今日行程」。
const TODAY_PLAN_SHEET_NAME = '今日行程';
const TODAY_PLAN_COLS_ = [
  '日期', '順序', '店家代號', '店名', '地址', '類型', '拜訪目的', '目的備註', '要做的事', '金額',
  '停留分鐘', '停留手動', '預計到達', '來源', '已確定', '狀態', '備註', '更新時間',
];
// 「來源」是「這筆資料當初怎麼進今日清單」的單一值，跟 gas-backend/PlannerSetup.js 的
// PLANNER_TODAY_PLAN_SOURCES 同一組值——錨點類（會還原進 anchors）：錨點/送貨/待追蹤/本週排/
// 寄賣對帳；第②欄類（還原進 selectedCol2Ids，不進 anchors）：第②欄/選區。
const TODAY_PLAN_ANCHOR_SOURCES_ = ['錨點', '送貨', '待追蹤', '本週排', '寄賣對帳'];

async function fetchTodayPlanRows_(env, ctx, cacheMeta) {
  if (!env.SHEET_PLANNER) return [];
  return await fetchGvizRows(env.SHEET_PLANNER, TODAY_PLAN_SHEET_NAME, env, ctx, cacheMeta);
}
function todayPlanRowToObj_(r) {
  return {
    date: r.get('日期'), seq: r.get('順序'), storeId: r.get('店家代號'),
    name: String(r.get('店名') || '').trim(), // trim 避免「今日行程」店名欄尾端換行造成比對失敗與顯示怪異
    address: r.get('地址'),
    types: String(r.get('類型') || '').split('、').filter(Boolean),
    purposes: String(r.get('拜訪目的') || '').split('、').filter(Boolean),
    purposeNote: r.get('目的備註') || '', autoTask: r.get('要做的事') || '',
    amount: r.get('金額') || '', stayMin: r.get('停留分鐘') || '',
    stayManual: r.get('停留手動') === 'TRUE', arrival: r.get('預計到達') || '',
    source: r.get('來源') || '', confirmed: r.get('已確定') === 'TRUE',
    status: r.get('狀態') || '待去', note: r.get('備註') || '',
    updatedAt: r.get('更新時間') || '',
  };
}
// 把今日清單一列的畫面狀態（planner.html 的 todayList row）轉成要存進「今日行程」的欄位物件
// （給 POST /api/today-plan 轉送 GAS 用，欄位名稱對齊 TODAY_PLAN_COLS_，日期/更新時間由 GAS 補）。
function todayPlanRowFromClient_(r) {
  return {
    順序: r.seq ?? '', 店家代號: r.storeId || '', 店名: r.name || '', 地址: r.address || '',
    類型: Array.isArray(r.types) ? r.types.join('、') : (r.types || ''),
    拜訪目的: Array.isArray(r.purposes) ? r.purposes.join('、') : (r.purposes || ''),
    目的備註: r.purposeNote || '', 要做的事: r.autoTask || '', 金額: r.amount ?? '',
    停留分鐘: r.stayMin ?? '', 停留手動: r.stayManual ? 'TRUE' : 'FALSE',
    預計到達: r.arrival || '', 來源: r.source || '',
    已確定: r.confirmed ? 'TRUE' : 'FALSE', 狀態: r.status || '待去', 備註: r.note || '',
  };
}
// 當天最後一站「離開時間」當作「收工」的近似值（最後一站預計到達 + 它的停留分鐘）——不是真正
// 到家的時間，因為「今日行程」表沒有存最後一段回程的車程分鐘數（規格 B0 沒有這個欄位，純前端
// 算路線時的車程資料也不會持久化）。weekly.html／monthly.html 顯示時都用這個近似值。
function approxFinishTimeFromRows_(rows) {
  if (!rows.length) return null;
  const last = rows[rows.length - 1];
  const m = String(last.arrival || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const stay = parseInt(last.stayMin, 10) || 0;
  const totalMin = parseInt(m[1], 10) * 60 + parseInt(m[2], 10) + stay;
  const h = Math.floor(totalMin / 60) % 24, mm = totalMin % 60;
  return `${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

async function handlePlannerPlan(request, env, ctx) {
  const url = new URL(request.url);
  const dateParam = url.searchParams.get('date');
  const planDate = dateParam ? new Date(dateParam) : new Date();
  if (isNaN(planDate)) return json({ error: 'date 格式不對，要 YYYY-MM-DD' }, 400);

  // Plan C：收集這次回應組合用到的每份資料的 cachedAt，取最舊的一份當「資料時間」回給前端
  // （weekly.html/planner.html 右上角顯示用，見 cacheMetaCachedAt_ 註解）。
  const cacheMeta = { oldest: Infinity };
  const [pharmaciesRes, visitsRes, screeningRows, followupRows, ruleRows, orderData, returnOrderData, contractData, stageHistoryRows] = await Promise.all([
    handleGetPharmacies(null, env, ctx, cacheMeta).then(r => r.json()),
    handleVisitsSummary(env, ctx, cacheMeta).then(r => r.json()),
    env.SCREENING_API_TOKEN
      ? fetchScreeningRows_(env, ctx, cacheMeta)
      : Promise.resolve([]),
    env.SHEET_PLANNER ? fetchGvizRows(env.SHEET_PLANNER, '待追蹤', env, ctx, cacheMeta) : Promise.resolve([]),
    env.SHEET_PLANNER ? fetchGvizRows(env.SHEET_PLANNER, '店家規則', env, ctx, cacheMeta) : Promise.resolve([]),
    env.SHEET_ORDER_MASTER ? fetchOrderMasterRows(env, ctx, cacheMeta) : Promise.resolve({ rows: [], colMap: {} }),
    fetchGvizSheet(env.SHEET_RETURN_ORDER, null, env, ctx, cacheMeta),
    // 「客戶合約」目前沒開「知道連結的人可檢視」，gviz 會拿到 Google 登入頁而不是 JSON，
    // 用 try/catch 吞掉，當作沒有合約資料（全部店都走沒合約的 7 個月規則），不要讓整個 /api/plan 掛掉
    env.SHEET_CONTRACT
      ? fetchGvizSheet(env.SHEET_CONTRACT, '客戶合約', env, ctx, cacheMeta).catch(() => ({ rows: [], colMap: {}, fetchError: true }))
      : Promise.resolve({ rows: [], colMap: {} }),
    // 2026-11-02：A10「階段歷程」——新店倍數的起算日改用「最近一筆階段歷程日期」，沒有歷程時才 fallback
    // 用篩選分頁的「進入階段日期」（見下面 screeningRows.forEach）。分頁可能還不存在（會回空陣列，不報錯）。
    env.SHEET_PLANNER ? fetchGvizRows(env.SHEET_PLANNER, '階段歷程', env, ctx, cacheMeta) : Promise.resolve([]),
  ]);

  const allPharmacies = pharmaciesRes.pharmacies || [];
  const visitMap = visitsRes.summary || {};
  const latestStageHistoryDate = latestStageHistoryDateByStore_(stageHistoryRows);

  // 2026-10-27 改版：排除死客戶／老爸／新竹縣市／狀態=不拜訪（isEligibleForTiering_，跟 /api/customer-tiers 共用），
  // 只對剩下的「我」負責正式客戶做分級與倍數排序。分級邏輯跟 /api/customer-tiers 共用 classifyTierAndAlert_。
  const eligible = allPharmacies.filter(isEligibleForTiering_);
  const statsById = buildOrderStatsById_(orderData.rows, orderData.colMap, returnOrderData.rows, returnOrderData.colMap, eligible, planDate);
  const p70AvgMonthly = avgMonthlyPercentile_(statsById, 0.70);
  const medianAvgMonthly = avgMonthlyPercentile_(statsById, 0.50);

  const list = [];
  const anchors = [];
  const eligibleIds = new Set(eligible.map(p => p.id));

  // 第四種提醒「寄賣整理」：只掃排除規則篩過的名單（死客戶/老爸/新竹/不拜訪不檢查，2026-10-27 修正，
  // 之前版本掃全部客戶，誤把死客戶 C015/C038 列進來）。彙整每家店目前「寄賣中(資料夾)」的全部訂單
  // （allTotal 不管多久，staleXxx 只算 >= consignmentCleanupMonths 個月、且這家店沒有自己請款規則
  // 的，見 buildConsignmentByStore_），下面依有沒有合約分兩種處理。
  const consignmentByStore = buildConsignmentByStore_(orderData.rows, orderData.colMap, eligibleIds, ruleRows, planDate);

  // Phase 2：業務親送的錨點（SPEC 5.2）——訂單主檔「貨運公司」＝業務親送、且「訂單日期」＝規劃日的單，
  // 自動變成 A1 第①欄的錨點（來源「送貨」），不管店家是不是排除規則篩過的名單內（老爸/新竹的送貨單也要列出來）。
  const planDateStr = `${planDate.getFullYear()}/${planDate.getMonth() + 1}/${planDate.getDate()}`;
  const pharmacyNameById_ = {};
  allPharmacies.forEach(p => { pharmacyNameById_[p.id] = p.name; });
  orderData.rows.forEach(row => {
    const carrier = String(row.c[orderData.colMap['貨運公司']]?.v || '').trim();
    if (carrier !== '業務親送') return;
    const orderDateStr = parseGvizDate(row.c[orderData.colMap['訂單日期']]?.v || '');
    if (orderDateStr !== planDateStr) return;
    const id = String(row.c[orderData.colMap['店名']]?.v || '').trim();
    if (!id) return;
    anchors.push({ id, name: pharmacyNameById_[id] || id, source: '送貨', item: '業務親送訂單', deadline: null });
  });

  // 「客戶合約」：合約狀態＝終止 不算簽約店，空白視為有效。讀不到（分享權限/試算表問題）就當作沒有合約資料。
  const contractByStore = {};
  contractData.rows.forEach(row => {
    const id = String(row.c[contractData.colMap['Customer_ID']]?.v || '').trim();
    if (!id) return;
    const status = String(row.c[contractData.colMap['合約狀態']]?.v || '').trim();
    if (status === '終止') return;
    const amount = parseFloat(row.c[contractData.colMap['切口金額']]?.v || 0) || 0;
    contractByStore[id] = amount;
  });

  // 正式客戶：倍數改用「最後接觸日」＝拜訪日跟叫貨日取比較近的那個（2026-10-27 第二版，拿掉上一版
  // 「只看拜訪日、從未拜訪排最前」的做法）。兩者都沒有時倍數固定 1.0（不特別拉最前也不墊底）。
  // 間隔依分級（大咖/潛力新店/冷淡/一般）決定，見 PLANNER_CONFIG.tierIntervalDays。
  // 2026-11-02：計算本體抽到 buildCustomerOverview_()，/api/week 也會呼叫同一份，這裡只處理
  // 「到期待追蹤變成錨點」這個 handlePlannerPlan 專屬的副作用，然後把 _dueFollowups 清掉再塞進 list。
  const customerOverview = buildCustomerOverview_(eligible, statsById, p70AvgMonthly, medianAvgMonthly, ruleRows, visitMap, followupRows, contractByStore, consignmentByStore, planDate);
  customerOverview.forEach(item => {
    item._dueFollowups.forEach(f => anchors.push({ id: item.id, name: item.name, source: '待追蹤', item: f.item, deadline: f.deadline || null }));
    delete item._dueFollowups;
    list.push(item);
  });

  // 新店開發（篩選分頁，決定＝要去，階段不是轉正式／放棄）：間隔依階段，倍數公式仍是舊版
  // min(倍數,ratioCap)*weight，但起算日 2026-11-02 改成「該店最近一筆階段歷程日期」（沒有歷程時
  // fallback 用篩選分頁的進入階段日期，向下相容還沒用過 A10「記結果」的店）——每次記結果（含維持）
  // 都會讓倍數重新起算，不會因為卡在同一階段很久、但其實業務一直在拜訪，就被誤判成「卡住」。
  // 2026-10-28 補：篩選分頁的「階段」欄位沒有自動連動──它追蹤的是「藥局每日異動追蹤」稅籍比對出來的
  // 開發線索（木木好用這條路徑的 id 是 ce73d892dd），跟 pharmacy-visit-app「新案開發」當場建檔走的是
  // 另一套暫存代號機制（木木好那次用的是 f3e4049d69→C137），兩套系統從來沒互相通知過彼此，所以同一家店
  // 有可能先被稅籍比對列成開發線索，後來又從另一條路徑直接建檔成正式客戶，篩選分頁那一列卻永遠停在
  // 建檔前的階段文字（不會變成「轉正式」）。這裡沒有欄位可以直接查「已轉正」，只能用店名比對（見
  // possiblyConvertedScreeningIds_）：篩選分頁這一列的店名如果跟某個正式客戶完全相同，視為已經轉正，
  // 不再列進新店開發清單——A10 用同一份比對結果改標「可能已轉正，請確認」而不是直接濾掉。
  const possiblyConvertedIds_ = possiblyConvertedScreeningIds_(screeningRows, allPharmacies);
  screeningRows.forEach(r => {
    const { decision, stage, id } = r;
    if (decision !== '要去') return;
    if (!stage || stage === '轉正式' || stage === '放棄') return;
    if (possiblyConvertedIds_.has(id)) return;
    const interval = PLANNER_CONFIG.stageIntervalDays[stage];
    if (!interval) return; // 不認得的階段文字，跳過不猜
    const effectiveDate = latestStageHistoryDate[id] || r.stageDate;
    const daysSince = daysBetween(effectiveDate, planDate);
    if (daysSince === null) return;
    const ratio = daysSince / interval;
    const intervalScore = Math.min(ratio, PLANNER_CONFIG.ratioCap) * PLANNER_CONFIG.intervalScoreWeight;
    const followup = scoreFollowups(followupRows, id, planDate);
    const score = Math.round(intervalScore + followup.score);
    const ruleStatus = evalRuleStatus(ruleRows, id, planDate);
    list.push({
      id, name: r.name, type: 'new-store', stage,
      city: r.city, district: r.district, address: r.address,
      daysSince, interval, ratio: Math.round(ratio * 100) / 100, ratioTier: ratioTierOf(ratio),
      score, followupItems: followup.items, ruleStatus,
      reason: `${daysSince} / ${interval} 天 = ${(Math.round(ratio * 100) / 100)} 倍` +
        (followup.items.length ? `・${followup.items.join('、')}` : ''),
    });
  });

  // 新店定位永久快取（見 handleSaveGeo 註解）：查 geo:<id>，地址跟目前這筆資料的地址一樣才附上
  // lat/lng——地址不一樣（例如業務把地址改對了）就當作沒有記錄，讓前端 resolveStoreLocation_()
  // 重新查一次。地址比對前先把「臺」正規化成「台」，不然同義異體字會被誤判成「地址改過」。
  if (env.TODOS_KV) {
    const newStoreItems = list.filter(item => item.type === 'new-store');
    const geoEntries = await Promise.all(
      newStoreItems.map(item => env.TODOS_KV.get(`geo:${item.id}`, 'json').catch(() => null))
    );
    newStoreItems.forEach((item, i) => {
      const geo = geoEntries[i];
      if (!geo) return;
      if (normalizeCityChar_(geo.address || '') !== normalizeCityChar_(item.address || '')) return;
      item.lat = geo.lat;
      item.lng = geo.lng;
    });
  }

  // 每個項目標上屬於哪一類分區（A1「今天可以跑的區」用，2026-11-02）：前端「選這區」要知道
  // 這個區的新店有哪幾家，直接讀這個欄位去篩，不用在前端另外複製一份分區比對邏輯。
  list.forEach(item => {
    const g = regionGroupOf_(item.city, item.district);
    item.region = g ? g.key : 'other';
  });

  // 排序：倍數≥1（該去了）＞ 倍數<1（還沒到）；組內用 score（＝倍數×月均叫貨×待追蹤倍率）遞減排序，
  // 不設上限；同分再用月均決勝。
  function bucketOf(item) { return item.ratio >= 1 ? 1 : 0; }
  list.sort((a, b) => {
    const diff = bucketOf(b) - bucketOf(a);
    if (diff !== 0) return diff;
    return (b.score - a.score) || ((b.avgMonthly || 0) - (a.avgMonthly || 0));
  });

  // 今日清單階段二（2026-11-06）：anchors/route 不再存 KV，改用「今日行程」表當正本。
  //   1. 任何 id 只要今日行程已經有一列（不管狀態，含「移除」），就不要再用現場算出來的送貨/
  //      待追蹤到期/本週排預設值蓋過去——使用者已經對這家店做過決定了（見規格 B 補充第2點）。
  //   2. 今日行程裡「來源」是錨點類、狀態不是「移除」的列，還原回 anchors。
  // 第②欄勾選（來源=第②欄/選區）跟每列的拜訪目的/備註/停留分鐘/順序，純前端狀態，整份
  // todayPlanRows 原始資料回給前端自己還原（見 planner.html loadPlan()），不在這裡處理。
  const dateKey = planDate.toISOString().slice(0, 10);
  const todayPlanAllRows = (await fetchTodayPlanRows_(env, ctx, cacheMeta))
    .map(todayPlanRowToObj_)
    .filter(r => r.date === dateKey);
  const todayPlanIds = new Set(todayPlanAllRows.map(r => r.storeId).filter(Boolean));

  const keptAnchors = anchors.filter(a => !todayPlanIds.has(a.id));
  anchors.length = 0;
  anchors.push(...keptAnchors);
  todayPlanAllRows.forEach(r => {
    if (!TODAY_PLAN_ANCHOR_SOURCES_.includes(r.source) || r.status === '移除') return;
    // types：原樣帶回「今日行程」表存過的「類型」欄（r.types，todayPlanRowToObj_ 已經 split('、')
    // 過），讓 planner.html 的送貨/請款切換能在重新整理後還原使用者上次的選擇（見 planner.html
    // anchorVisitTypes_）。純附加欄位，GET 回應多一個欄位，不影響既有讀者。
    const existing = anchors.find(a => a.id === r.storeId);
    if (existing) {
      // 2026-11-24 修正：「業務親送訂單」自動產生的送貨錨點（上面訂單主檔那段）比這個還原迴圈
      // 先進 anchors，本來沒有 types——遇到已存在就整筆略過的話，使用者存過的「類型」（例如切成
      // 「請款」）永遠接不回這個錨點，畫面上會一直顯示回預設的「送貨」。只在「既有錨點來源是
      // 送貨、還沒有 types」時才補上，其餘情況（已經有 types，或來源不是送貨）維持原本「不新增
      // 重複錨點」的行為不變。
      if (existing.source === '送貨' && !existing.types) existing.types = r.types;
      return;
    }
    anchors.push({ id: r.storeId, name: r.name, source: r.source, item: r.autoTask || r.purposeNote || '', deadline: null, types: r.types });
  });
  const todayPlanRows = todayPlanAllRows.filter(r => r.status !== '移除').sort((a, b) => (parseInt(a.seq) || 0) - (parseInt(b.seq) || 0));
  // 狀態＝「移除」的列本身不顯示在畫面上，但前端存檔（整天覆蓋）時要知道它們存在，不然下次
  // 存檔送出的 rows 沒帶這幾筆，GAS 整天覆蓋會把它們一起刪掉，等於使用者按過的✕又復活了。
  // 2026-12-02「今天不去」補 address/updatedAt：field-v2 的「今天不去的站」折疊區要能在重新整理/
  // 換裝置後還原這幾筆（沒有 storeId 的新店候選只能靠 address 定位），updatedAt 讓還原時能帶
  // expectedUpdatedAt 做衝突檢查，不是新增寫入欄位，單純多回傳兩個既有欄位。
  const todayPlanRemovedIds = todayPlanAllRows.filter(r => r.status === '移除').map(r => ({ storeId: r.storeId, address: r.address, name: r.name, source: r.source, updatedAt: r.updatedAt }));

  // route（確定路線的站序陣列）這個舊概念被「今日行程」表的『順序』欄＋每列『預計到達』取代，
  // 固定回 null；實際順序/時間請讀 todayPlanRows。
  const route = null;
  let savedRegion = null, savedDepartMin = null, savedOrderMode = null;
  if (env.TODOS_KV) {
    const saved = await env.TODOS_KV.get(`plan:${dateKey}`, 'json');
    // 防呆（規格 B 補充第4點）：plan:{date} 如果還留著改版前的 anchors/route 欄位，只記警告、
    // 不使用——這個 key 現在只存這天的畫面設定（region/出發時間/順序模式）。
    if (saved && (saved.anchors || saved.route)) {
      console.warn(`plan:${dateKey} KV 裡還有舊的 anchors/route 欄位，已忽略不使用（今日清單階段二之後這兩個欄位只存在「${TODAY_PLAN_SHEET_NAME}」表）`);
    }
    if (saved) {
      savedRegion = saved.region || null;
      savedDepartMin = typeof saved.departMin === 'number' ? saved.departMin : null;
      savedOrderMode = saved.orderMode || null;
    }
  }

  // Phase 2：主選單紅色數字徽章用的全站統計（跟目前看的規劃日無關，一律以「現在」為準）——
  // 客戶＝倍數≥1.0的家數（DESIGN.md 2.1），待追蹤＝3天內到期件數（含逾期，不含「下次經過」這種沒有
  // 具體日期的，因為算不出「幾天內」）。徽章數字為0時前端不顯示。
  // 2026-11-01：新加「新店開發」徽章（SPEC 6.1「卡住家數」，原本這份規格從沒定義過公式，程式碼裡
  // 也沒有「卡住」的既有實作）——使用者確認比照「客戶」徽章同一套標準：新店（type==='new-store'）
  // 倍數≥1.0（代表已經超過該階段的建議間隔天數，進度卡住了），不是另外發明一套門檻。
  const badgeCustomers = list.filter(item => item.type === 'customer' && item.ratio >= 1).length;
  const badgeNewStoreStuck = list.filter(item => item.type === 'new-store' && item.ratio >= 1).length;
  const badgeFollowupsDueSoon = computeFollowupsDueSoonBadge_(followupRows);
  const todayRegions = buildTodayRegions_(list, anchors, allPharmacies);

  return json({
    ok: true,
    date: dateKey,
    recommended: list,
    anchors, route, savedRegion,
    savedDepartMin, savedOrderMode, todayPlanRows, todayPlanRemovedIds,
    todayRegions,
    badges: { customers: badgeCustomers, newStoreStuck: badgeNewStoreStuck, followupsDueSoon: badgeFollowupsDueSoon },
    p70AvgMonthly, medianAvgMonthly,
    // 2026-11-04：拜訪目的設定只維護一份（PLANNER_CONFIG.visitPurposes，planner-config.js），
    // 前端 planner.html 優先用這裡回傳的，本地那份只在讀不到 API 時當備用。
    config: { visitPurposes: PLANNER_CONFIG.visitPurposes },
    cachedAt: cacheMetaCachedAt_(cacheMeta), // Plan C：這次用到的資料裡最舊的一份是什麼時候抓的
    note: '2026-10-27 第二版：倍數改用「最後接觸日」(拜訪或叫貨取較近)，兩者都沒有固定倍數1.0；分級決定間隔；倍數≥1用倍數×月均排序不設上限；到期待追蹤移入 anchors 不參加排名，未到期的乘上 followupMultiplier；還沒套用 2 公里錨點半徑篩選；老爸/新竹縣市/狀態=不拜訪 已排除在推薦外，要在 A1 手動加成送貨錨點（等 A1 錨點 UI 做出來再接）。Phase 2：anchors/route 若當天已存檔會蓋掉系統預設值，見 /api/plan POST',
  });
}

// 2026-11-06 今日清單階段二：anchors/route 不再存這裡（改存「今日行程」表，見 /api/today-plan），
// 這支改成只存這天的畫面設定——出發時間（departMin，分鐘數）／順序模式（orderMode）。跟
// handleSaveWeekDay 一樣是讀取→合併→寫回，不會洗掉另一邊已經存的 region 欄位（這個 key 現在
// 三個欄位 region/departMin/orderMode 各自獨立讀寫，不是整包覆蓋）。
async function handleSavePlan(request, env) {
  const body = await request.json();
  const { date, departMin, orderMode, region } = body;
  if (!date) return json({ error: '缺少 date' }, 400);
  if (!env.TODOS_KV) return json({ error: '未設定 TODOS_KV' }, 500);
  const existing = (await env.TODOS_KV.get(`plan:${date}`, 'json')) || {};
  if (typeof departMin === 'number') existing.departMin = departMin;
  if (orderMode) existing.orderMode = orderMode;
  // 2026-11-19 修正：原本 if (region) 在前端取消選區送 region:null 時會被當成「沒帶這個欄位」
  // 整段跳過，已存的選區永遠清不掉。改成只要 body 有帶 region 這個 key（undefined 以外）就處理：
  // null 或空字串代表使用者主動清空，刪掉 existing.region；其他值才寫入。
  if (region !== undefined) {
    if (region === null || region === '') delete existing.region;
    else existing.region = region;
  }
  delete existing.anchors; delete existing.route; // 清掉舊版殘留欄位，不要讓防呆 log 一直噴警告
  existing.savedAt = new Date().toISOString();
  await env.TODOS_KV.put(`plan:${date}`, JSON.stringify(existing));
  return json({ ok: true });
}

// 今日清單階段二：GET 讀當天的今日行程（純讀取，走 fetchGvizRows 的 SWR 快取，跟待追蹤/
// 店家規則同一套，GAS 的 doGet 完全不用動）。排除狀態=「移除」的列，畫面本來就不該顯示它們；
// 這支是給 planner.html 重新整理/切日期時單獨還原用，/api/plan 本身也會回同一份 todayPlanRows
// （拿去還原 anchors），兩邊共用 todayPlanRowToObj_ 同一套轉換，不會兜不起來。
async function handleGetTodayPlan(request, env, ctx) {
  const url = new URL(request.url);
  const date = url.searchParams.get('date');
  if (!date) return json({ error: '缺少 date' }, 400);
  const cacheMeta = { oldest: Infinity };
  const rows = (await fetchTodayPlanRows_(env, ctx, cacheMeta))
    .map(todayPlanRowToObj_)
    .filter(r => r.date === date && r.status !== '移除')
    .sort((a, b) => (parseInt(a.seq) || 0) - (parseInt(b.seq) || 0));
  return json({ ok: true, date, rows, cachedAt: cacheMetaCachedAt_(cacheMeta) });
}

// CarPlay 出發清單（2026-12-07）：今日行程＋待追蹤＋店家規則 → 一段給通知/Siri 的短文字。
// 純讀取，三張表都走既有 fetchGvizRows 的 SWR 快取，不寫 KV、不碰 GAS。邏輯在
// departure-brief-logic.js（純函式，有 tools/test-departure-brief.mjs）。
function regionKeyOfAddress_(address) {
  const addr = String(address || '').replace(/臺/g, '台').replace(/^\d{3,6}/, '').trim();
  const m = addr.match(/^(.{2}[市縣])(.{1,3}?[區鎮鄉市])/);
  if (!m) return '';
  const g = regionGroupOf_(m[1], m[2]);
  return g ? g.key : 'other'; // 不在 No1~No7 → 「其他」資料夾
}
function normalizeStoreNameForBrief_(s) {
  return String(s || '').replace(/[\r\n　\s]+/g, '').trim();
}

function briefResponse_(url, brief, extra) {
  if (url.searchParams.get('format') === 'text') {
    return new Response(brief.text, { headers: { ...CORS_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  return json({ ok: true, ...brief, ...extra });
}

async function handleDepartureBrief(request, env, ctx) {
  const url = new URL(request.url);
  const date = url.searchParams.get('date') || todayIsoTaipei_();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: 'date 格式要 YYYY-MM-DD' }, 400);
  const mode = url.searchParams.get('mode') || 'all';

  // demo=1：不碰試算表，直接用 departure-brief-logic.js 的 DEMO_BRIEF_INPUT_ 寫死假資料——
  // 捷徑在正式環境測試文字/語音稿時用，不會也不可能命中真的今日行程。
  if (url.searchParams.get('demo') === '1') {
    const brief = buildDepartureBrief_({ date, ...DEMO_BRIEF_INPUT_, mode, demo: true, folderColors: PLANNER_CONFIG.folderColors });
    return briefResponse_(url, brief);
  }

  const cacheMeta = { oldest: Infinity };
  const input = await loadBriefInput_(date, env, ctx, cacheMeta);
  const brief = buildDepartureBrief_({ date, ...input, mode, folderColors: PLANNER_CONFIG.folderColors });
  return briefResponse_(url, brief, { cachedAt: cacheMetaCachedAt_(cacheMeta) });
}

// 到站播報（2026-12-24）。邏輯在 departure-brief-logic.js 的 buildArrivalBrief_，這裡只讀資料。
async function handleArrivalBrief(request, env, ctx) {
  const url = new URL(request.url);
  const date = url.searchParams.get('date') || todayIsoTaipei_();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: 'date 格式要 YYYY-MM-DD' }, 400);
  const position = parsePosition_(url.searchParams.get('lat'), url.searchParams.get('lng'));
  if (url.searchParams.get('demo') === '1') {
    return briefResponse_(url, buildArrivalBrief_({ date, ...DEMO_BRIEF_INPUT_, demo: true, position, stores: {}, distanceKm: haversineKm_ }));
  }

  const roEnv = readOnlyCacheEnv_(env);
  const cacheMeta = { oldest: Infinity };
  const [input, customers] = await Promise.all([
    loadBriefInput_(date, roEnv, ctx, cacheMeta),
    // 客戶表讀不到不該整段不念：當作沒有座標與稱呼，退回行程順序
    handleGetPharmacies(null, roEnv, ctx, cacheMeta).then(r => r.json()).catch(() => ({ pharmacies: [] })),
  ]);
  const stores = {};
  (customers.pharmacies || []).forEach(p => { stores[p.id] = p; });
  const maxKm = parseMaxKm_(url.searchParams.get('maxKm'));
  const brief = buildArrivalBrief_({ date, ...input, position, stores, distanceKm: haversineKm_, maxKm });
  return briefResponse_(url, brief, { cachedAt: cacheMetaCachedAt_(cacheMeta) });
}

// 完全不寫 KV 的 env：SWR 快取新鮮（4 分鐘內）就用，過期當作沒有、直接即時抓一次。
// 不能只把 put 拿掉——那樣過期的快取會一直回舊資料，沒有人更新它。
function readOnlyCacheEnv_(env) {
  if (!env.TODOS_KV) return env;
  return {
    ...env,
    TODOS_KV: {
      get: async (key, type) => {
        const cached = await env.TODOS_KV.get(key, type);
        return cached && Date.now() - cached.cachedAt < SWR_STALE_MS ? cached : null;
      },
      put: async () => {},
    },
  };
}

// 出發清單／到站播報共用：讀今日行程、待追蹤、店家規則、訂單主檔、拜訪紀錄，整理成純函式要的輸入。
async function loadBriefInput_(date, env, ctx, cacheMeta) {
  const [planRows, followupRows, ruleRows, orderData, visitSheet] = await Promise.all([
    fetchTodayPlanRows_(env, ctx, cacheMeta),
    env.SHEET_PLANNER ? fetchGvizRows(env.SHEET_PLANNER, '待追蹤', env, ctx, cacheMeta) : Promise.resolve([]),
    env.SHEET_PLANNER ? fetchGvizRows(env.SHEET_PLANNER, '店家規則', env, ctx, cacheMeta) : Promise.resolve([]),
    env.SHEET_ORDER_MASTER ? fetchOrderMasterRows(env, ctx, cacheMeta) : Promise.resolve({ rows: [], colMap: {} }),
    env.SHEET_VISIT ? fetchGvizSheet(env.SHEET_VISIT, '拜訪紀錄表', env, ctx, cacheMeta).catch(() => ({ rows: [], colMap: {} })) : Promise.resolve({ rows: [], colMap: {} }),
  ]);
  // 2026-12-08：送貨講「幾筆貨」不講金額——跟 handlePlannerPlan 送貨錨點同一套判斷（訂單主檔
  // 貨運公司＝業務親送、訂單日期＝當天），依店家代號計數。
  const [dy, dm, dd] = date.split('-').map(n => parseInt(n, 10));
  const orderDateKey = `${dy}/${dm}/${dd}`;
  const deliveryCounts = {};
  (orderData.rows || []).forEach(row => {
    if (String(row.c[orderData.colMap['貨運公司']]?.v || '').trim() !== '業務親送') return;
    if (parseGvizDate(row.c[orderData.colMap['訂單日期']]?.v || '') !== orderDateKey) return;
    const id = String(row.c[orderData.colMap['店名']]?.v || '').trim();
    if (id) deliveryCounts[id] = (deliveryCounts[id] || 0) + 1;
  });
  const rows = planRows.map(todayPlanRowToObj_)
    .filter(r => r.date === date && r.status !== '移除')
    .sort((a, b) => (parseInt(a.seq) || 0) - (parseInt(b.seq) || 0));
  const storeIds = new Set(rows.map(r => r.storeId).filter(Boolean));
  const planDate = new Date(date);
  const followups = followupRows
    .filter(f => storeIds.has(f.get('店家代號')) && (f.get('狀態') || '未完成') === '未完成')
    .map(f => ({ storeId: f.get('店家代號'), item: f.get('事項') || '', deadlineType: f.get('期限類型') || '', deadline: f.get('期限') || '',
      score: scoreFollowups([f], f.get('店家代號'), planDate).score })); // 單筆急迫度，到站播報挑前 1～2 項用
  const rules = {};
  storeIds.forEach(id => {
    const r = evalRuleStatus(ruleRows, id, planDate);
    if (r.status !== '可以去' && r.rules.length) rules[id] = r;
  });
  // 2026-12-08：「要記得」＝每家店「最近一筆」拜訪紀錄裡的「下次要記得：」（field-v2 存在拜訪內容
  // 最後一行）。最近一筆沒寫就不講（表示上次沒留事項，不往更舊的翻）。店名欄可能存代號也可能存
  // 店名文字，兩種都比對。
  const nameToId = {};
  rows.forEach(r => { if (r.storeId && r.name) nameToId[normalizeStoreNameForBrief_(r.name)] = r.storeId; });
  const latestVisit = {};
  const visitedToday = new Set();
  const todayKey = dy * 10000 + dm * 100 + dd;
  const vc = visitSheet.colMap || {};
  (visitSheet.rows || []).forEach(row => {
    const raw = String(row.c[vc['店名']]?.v ?? '').trim();
    const id = storeIds.has(raw) ? raw : nameToId[normalizeStoreNameForBrief_(raw)];
    if (!id) return;
    const d = parseGvizDate(row.c[vc['拜訪日期']]?.v || '');
    const [vy, vm, vd] = d.split('/').map(n => parseInt(n, 10));
    if (!vy) return;
    const key = vy * 10000 + vm * 100 + vd;
    if (key === todayKey) { visitedToday.add(id); return; }
    if (key > todayKey) return; // 今天（含）以後的不算「上次」
    if (!latestVisit[id] || key >= latestVisit[id].key) latestVisit[id] = { key, content: String(row.c[vc['拜訪內容']]?.v ?? '') };
  });
  const nextReminders = {};
  Object.keys(latestVisit).forEach(id => {
    const t = extractNextReminder_(latestVisit[id].content);
    if (t) nextReminders[id] = t;
  });
  // 2026-12-08：帳單資料夾＝分區（No1~No7，跟 planner「今天可以跑的區」同一套 regionGroupOf_），
  // 從今日行程的地址拆出縣市＋行政區判斷，不另外讀客戶表。
  rows.forEach(r => { r.regionKey = regionKeyOfAddress_(r.address); });
  // 2026-12-09：今天已經有拜訪紀錄、但今日行程狀態還是「待去」的店（例如用舊 app 記錄、或沒按完成），
  // 出發清單一律當作已完成，避免一直被當成「還沒出發」重唸全天。只影響這支唸稿，不回寫今日行程。
  rows.forEach(r => { if ((r.status || '待去') === '待去' && r.storeId && visitedToday.has(r.storeId)) r.status = '完成'; });
  return { rows, followups, rules, deliveryCounts, nextReminders };
}

// POST 轉送 GAS 的 saveTodayPlan action（token 由 Worker 代填，前端永遠不會看到密鑰）。
// body: { date, rows, clientUpdatedAt }——rows 是前端 todayList 的畫面狀態，這裡轉成欄位名稱
// 對齊「今日行程」表的物件再送出（todayPlanRowFromClient_）。conflict 原樣轉給前端，由前端
// 決定要不要用試算表目前的資料覆蓋畫面；寫入成功（非 conflict）才清快取，避免使用者剛存檔
// 卻在幾分鐘內的 SWR 視窗看到舊資料。
// sheetName 可選帶「今日行程_TEST」（2026-11-24 補）：GAS 的 saveTodayPlan 本來就是「Worker
// 決定讀寫哪個分頁，GAS 不自己判斷測試/正式」（見 gas-backend/PlannerActions.js 註解），這裡
// 原本沒把 body.sheetName 接進來、一直寫死正式表。沿用 handleUpdateTodayPlanRow 已經在用的
// TODAY_PLAN_SHEET_WHITELIST（本來就包含「今日行程_TEST」），不是新增白名單項目，只是把既有
// 機制接通到這支整天覆蓋端點，讓 planner.html 的 ?test=1 也能安全測試（見該檔 TEST_MODE）。
async function handleSaveTodayPlan(request, env) {
  const body = await request.json();
  const { date, rows, clientUpdatedAt } = body;
  if (!date) return json({ error: '缺少 date' }, 400);
  if (!Array.isArray(rows)) return json({ error: 'rows 必須是陣列' }, 400);
  const sheetName = body.sheetName || TODAY_PLAN_SHEET_NAME;
  if (TODAY_PLAN_SHEET_WHITELIST.indexOf(sheetName) < 0) {
    return json({ error: '不允許的分頁名稱：' + sheetName }, 400);
  }
  const res = await fetch(env.GAS_VISIT_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'saveTodayPlan', sheetName, date,
      rows: rows.map(todayPlanRowFromClient_), clientUpdatedAt,
      token: env.PLANNER_API_TOKEN,
    }),
    redirect: 'follow',
  });
  const data = await res.json();
  // conflict 回傳的 rows 是 GAS 那邊用中文欄名組的物件（todayPlanRowToObject_），跟這支 Worker
  // 自己 GET /api/today-plan、/api/plan 用的 todayPlanRowToObj_ 欄名不一樣——轉成同一套形狀，
  // 前端不用自己判斷「這份資料是從哪條路徑來的，欄名長怎樣」。
  if (data.conflict && Array.isArray(data.rows)) data.rows = data.rows.map(todayPlanObjFromGasRow_);
  if (data.success && !data.conflict) await invalidateGvizCache_(env, env.SHEET_PLANNER, sheetName);
  return json(data);
}
function todayPlanObjFromGasRow_(o) {
  return {
    date: o['日期'], seq: o['順序'], storeId: o['店家代號'], name: o['店名'], address: o['地址'],
    types: String(o['類型'] || '').split('、').filter(Boolean),
    purposes: String(o['拜訪目的'] || '').split('、').filter(Boolean),
    purposeNote: o['目的備註'] || '', autoTask: o['要做的事'] || '',
    amount: o['金額'] || '', stayMin: o['停留分鐘'] || '',
    stayManual: o['停留手動'] === 'TRUE', arrival: o['預計到達'] || '',
    source: o['來源'] || '', confirmed: o['已確定'] === 'TRUE',
    status: o['狀態'] || '待去', note: o['備註'] || '', updatedAt: o['更新時間'] || '',
  };
}

// field-v2 階段1：外勤模式單站狀態更新（已到／完成／跳過＋備註），只改一列，不是整天覆蓋
// ——外勤手機跟電腦 planner.html 可能同時在動同一天的今日行程，用 saveTodayPlan 整天覆蓋
// 會有互相蓋掉對方改動的風險。body: { date, storeId?, address?, patch:{狀態?,備註?,預計到達?},
// requestId? }，storeId 跟 address 至少要帶一個（店家代號優先，没代號的新店退回用地址定位，
// 跟 todayPlanRowFromClient_／docs/今日清單_規格.md「同一家店不得重複」判斷同一套慣例）。
// patch 白名單跟 GAS 端 handleUpdateTodayPlanRow_ 的 TODAY_PLAN_ROW_PATCHABLE_FIELDS_ 同步，
// Worker 跟 GAS 兩邊都各自擋一次（defense-in-depth，跟 ADD_VISIT_SHEET_WHITELIST 同一個慣例）。
// sheetName 可選帶「今日行程_TEST」，驗收時不用碰正式「今日行程」（跟 addVisit 的 sheetName
// 白名單同一套做法）；不帶就預設正式分頁，等同現行行為，不影響既有呼叫端。
// 2026-11-10 補 insertRow：找不到列時可以帶 insertRow 直接新增一列，給「臨時加一站／順路
// 補一家」的「加入今日行程」按鈕用（同一支端點，不另開新端點，使用者明確指示）。insertRow
// 沿用 todayPlanRowFromClient_ 同一套畫面狀態→欄位轉換，跟既有 saveTodayPlan 新增列時
// 信任層級一致，不像 patch 那樣限制白名單（這是「新增一整列」，本來就要給齊欄位）。
const TODAY_PLAN_ROW_PATCHABLE_FIELDS = ['狀態', '備註', '預計到達'];
const TODAY_PLAN_SHEET_WHITELIST = ['今日行程', '今日行程_TEST'];
async function handleUpdateTodayPlanRow(request, env) {
  const body = await request.json();
  const { date, storeId, address, patch, insertRow, requestId, expectedUpdatedAt } = body;
  const sheetName = body.sheetName || TODAY_PLAN_SHEET_NAME;
  if (TODAY_PLAN_SHEET_WHITELIST.indexOf(sheetName) < 0) {
    return json({ error: '不允許的分頁名稱：' + sheetName }, 400);
  }
  if (!date) return json({ error: '缺少 date' }, 400);
  if (!storeId && !address) return json({ error: '缺少 storeId 或 address，無法定位這一列' }, 400);
  const hasPatch = patch && typeof patch === 'object' && Object.keys(patch).length > 0;
  const hasInsert = insertRow && typeof insertRow === 'object';
  if (!hasPatch && !hasInsert) return json({ error: '缺少 patch 或 insertRow' }, 400);
  if (hasPatch) {
    const badKeys = Object.keys(patch).filter(k => TODAY_PLAN_ROW_PATCHABLE_FIELDS.indexOf(k) < 0);
    if (badKeys.length) {
      return json({ error: 'patch 只能改 ' + TODAY_PLAN_ROW_PATCHABLE_FIELDS.join('/') + '，不認得：' + badKeys.join('、') }, 400);
    }
  }

  const res = await fetch(env.GAS_VISIT_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'updateTodayPlanRow', sheetName,
      date, storeId, address, patch, insertRow: hasInsert ? todayPlanRowFromClient_(insertRow) : undefined,
      requestId, expectedUpdatedAt, token: env.PLANNER_API_TOKEN,
    }),
    redirect: 'follow',
  });
  const data = await res.json();
  if (data.success && data.row) data.row = todayPlanObjFromGasRow_(data.row);
  // conflict 時沒有真的寫入，不用清快取（也避免跟成功寫入的情況混在一起判斷）
  if (data.success && !data.conflict) await invalidateGvizCache_(env, env.SHEET_PLANNER, TODAY_PLAN_SHEET_NAME);
  return json(data);
}

// 外勤定位校正（2026-11-19，field-v2）：導航目前用地址文字，沒有 Google 商家資料的店（例：熊羽
// C127，地址「中央路１段１３６號」）常被導到同路上別家公司。讓外勤站在店門口按一次「記錄這家
// 位置」，之後導航優先用這個座標。body: {storeId, lat, lng, accuracy, requestId}——只接受客戶表
// 裡有的 storeId（跟 /pharmacies 同一份資料，新店候選暫存代號不在這裡），lat/lng 限制在台灣服務
// 範圍內（跟 handleSaveGeo 的 GEO_CACHE_BOUNDS_ 同精神，但這裡故意用更寬的全台範圍，不是服務區
// 範圍——使用者可能在外縣市先記一筆，範圍檢查只是防呆手機定位抓到離岸國外座標那種離譜錯誤）。
// 寫入目標、token、轉發方式沿用 handleUpdateTodayPlanRow 同一套（action 字串帶 token，GAS 端
// checkPlannerToken_ 驗證），不另開一套密鑰機制。
const STORE_LOCATION_TAIWAN_BOUNDS_ = { minLat: 21, maxLat: 26, minLng: 119, maxLng: 123 };
async function handleUpdateStoreLocation(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: '請求格式錯誤' }, 400);
  }
  const { storeId, lat, lng, accuracy, requestId } = body;
  if (!storeId) return json({ error: '缺少 storeId' }, 400);
  if (typeof lat !== 'number' || typeof lng !== 'number' || isNaN(lat) || isNaN(lng)) {
    return json({ error: 'lat/lng 必須是數字' }, 400);
  }
  const b = STORE_LOCATION_TAIWAN_BOUNDS_;
  if (lat < b.minLat || lat > b.maxLat || lng < b.minLng || lng > b.maxLng) {
    return json({ error: '座標超出台灣範圍，拒絕寫入（可能是定位錯誤）' }, 400);
  }
  if (accuracy != null && (typeof accuracy !== 'number' || isNaN(accuracy))) {
    return json({ error: 'accuracy 必須是數字' }, 400);
  }

  // storeId 必須是客戶表裡確實存在的 Customer_ID，不接受新店候選暫存代號——跟「全部站點」展開區
  // 「只有客戶表裡有的店顯示這顆按鈕」的前端限制對應，Worker 端再擋一次（defense-in-depth）。
  const pharmaciesRes = await handleGetPharmacies(null, env);
  const pharmaciesData = await pharmaciesRes.json();
  const exists = (pharmaciesData.pharmacies || []).some(p => p.id === storeId);
  if (!exists) return json({ error: '找不到這家店的 Customer_ID：' + storeId }, 400);

  const res = await fetch(env.GAS_VISIT_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'updateStoreLocation', storeId, lat, lng, accuracy: accuracy ?? null,
      requestId, token: env.PLANNER_API_TOKEN,
    }),
    redirect: 'follow',
  });
  const data = await res.json();
  if (data.success) await invalidateGvizCache_(env, env.SHEET_PHARMACY, '新客戶資料表_AppSheet');
  return json(data);
}

// ============================================================
// 店端效期（店端效期_分支2 寫入路徑，2026-11-27，docs/店端效期_設計方案.md）
// 讀寫目標：SHEET_PLANNER（「藥局規劃資料」試算表）新分頁「店端效期」，寫入轉送 GAS 的
// addShelfExpiry action，token 代填方式沿用 handlePlannerRules／handlePlannerFollowups。
// ⚠️ 這個分頁、這個 GAS action、這個白名單項目都還沒取得使用者核准，不能部署／不能建分頁。
// ============================================================
const SHELF_EXPIRY_SHEET_NAME = '店端效期';
const SHELF_EXPIRY_TEST_SHEET_NAME = '店端效期_TEST';
const SHELF_EXPIRY_SHEET_WHITELIST = [SHELF_EXPIRY_SHEET_NAME, SHELF_EXPIRY_TEST_SHEET_NAME];

// GET ?pharmacy=&sheetName?——純讀取，走 fetchGvizRows 的 SWR 快取（跟待追蹤/店家規則同模式）。
// 回傳原始列，不在這裡做「取目前這批」的推估判斷（pickCurrentRecord 邏輯留給之後接輸入介面/
// 提醒功能的分支處理，見設計方案文件第5節）。
// sheetName 可選帶「店端效期_TEST」，跟 saveTodayPlan 同一套：Worker 決定讀寫哪個分頁，GAS
// 不自己判斷測試/正式；不帶就讀正式分頁——跟 handleGetTodayPlan 一樣，field-v2 的 ?test=1
// 只影響「寫入」決定送哪個分頁，不會讓「讀取」自動跟著切（見 CLAUDE.md「測試模式的已知限制」），
// 之後接輸入介面的分支要自己決定要不要在讀取也補這個查詢參數。
// 2026-11-27 審查補：庫外旗標寫入時是字串 "TRUE"/"FALSE"，但 Google Sheets 即使設了
// setNumberFormat('@') 也可能把它自動偵測成真正的布林值（同一個根因見 PLANNER_TODAY_PLAN_COLS
// 「停留手動」「已確定」那段踩坑記錄），gviz 讀回來時有時是字串 "TRUE"、有時是布林 true，單純
// `=== 'TRUE'` 字串比較在後者會永遠判成 false（庫外的記錄被誤判成非庫外）。這裡對布林與字串
// 兩種型態都相容，判斷邏輯跟 tools/test-shelf-expiry-write.mjs 共用同一份寫法。
function gvizCellIsTrue_(v) {
  if (v === true) return true;
  if (v === false || v == null) return false;
  return String(v).trim().toUpperCase() === 'TRUE';
}

// 2026-11-27 審查補（方案A）：記錄日期寫入時是 'YYYY-MM-DD' 文字，但實測發現即使欄位設了
// setNumberFormat('@')，Sheets 仍把它自動偵測成真正的日期，gviz 讀回來是 'Date(2026,10,27)'
// （月份 0 起算）——使用者決定保留這個真日期（方案A：之後排序/篩選用得到），由這裡轉回
// 'YYYY-MM-DD' 字串給呼叫端用。故意不走既有 parseGvizDate()+formatDateIso_()（rawDateToIso_()
// 那條路）：那條路要把中間結果餵進 new Date(...) 再用本地時區的 getDate() 讀回來，UTC負時區下
// 可能倒退一天；這裡直接用正規表達式從 'Date(y,m,d)' 手動取數字補零，不經過 Date 物件，沒有
// 時區風險。格式不明的字串原樣傳回，不拋錯、不猜；空值/undefined 回傳空字串。跟
// tools/test-shelf-expiry-write.mjs 共用同一份寫法。
function gvizCellToIsoDate_(v) {
  if (v === undefined || v === null || v === '') return '';
  const s = String(v);
  const m = s.match(/^Date\((\d+),(\d+),(\d+)\)$/);
  if (!m) return s;
  const mm = String(parseInt(m[2], 10) + 1).padStart(2, '0');
  const dd = String(parseInt(m[3], 10)).padStart(2, '0');
  return `${m[1]}-${mm}-${dd}`;
}

async function handleGetShelfExpiry(request, env, ctx) {
  const url = new URL(request.url);
  const pharmacy = url.searchParams.get('pharmacy');
  if (!pharmacy) return json({ error: '缺少 pharmacy' }, 400);
  const sheetName = url.searchParams.get('sheetName') || SHELF_EXPIRY_SHEET_NAME;
  if (SHELF_EXPIRY_SHEET_WHITELIST.indexOf(sheetName) < 0) {
    return json({ error: '不允許的分頁名稱：' + sheetName }, 400);
  }
  if (!env.SHEET_PLANNER) return json({ ok: true, pharmacy, records: [] });
  const rows = await fetchGvizRows(env.SHEET_PLANNER, sheetName, env, ctx);
  const records = rows
    .filter(r => r.get('店家代號') === pharmacy)
    .map(r => ({
      recordId: r.get('記錄ID'), storeId: r.get('店家代號'), productId: r.get('產品編號'),
      expiryYearMonth: r.get('效期年月'), source: r.get('來源'), recordDate: gvizCellToIsoDate_(r.get('記錄日期')),
      note: r.get('備註') || '', outOfStock: gvizCellIsTrue_(r.get('庫外旗標')),
      expiryKey: r.get('效期庫Key') || '',
    }));
  return json({ ok: true, pharmacy, records });
}

// POST 轉送 GAS 的 addShelfExpiry action（token 由 Worker 代填，前端永遠不會看到密鑰，沿用
// handlePlannerRules／handlePlannerFollowups 同一套代填模式）。
// 這裡只檢查 sheetName 白名單（跟 TODAY_PLAN_SHEET_WHITELIST 同一個理由：由 Worker 決定寫哪個
// 分頁，不讓呼叫端指定任意分頁名稱）；欄位值驗證（必填/來源enum/效期年月格式/記錄ID重複）只放在
// GAS 那一份（ShelfExpiryActions.js），這裡不重複一份——跟 handlePlannerRules／
// handlePlannerFollowups 轉送 addRule/addFollowup 時的既有分工一樣，規則類型/排程處理/誰交代這些
// enum 驗證也只存在 GAS 端，不是本次新發明的做法。
// 沒有 expectedUpdatedAt 類的衝突機制：這支是「新增一筆」，不是像 updateTodayPlanRow 那樣
// 「改既有一列」會跟別人同時改動衝突——GAS 端的記錄ID重複檢查已經是足夠的防呆，不需要樂觀鎖版本號。
async function handleAddShelfExpiry(request, env) {
  const body = await request.json();
  const sheetName = body.sheetName || SHELF_EXPIRY_SHEET_NAME;
  if (SHELF_EXPIRY_SHEET_WHITELIST.indexOf(sheetName) < 0) {
    return json({ error: '不允許的分頁名稱：' + sheetName }, 400);
  }
  const res = await fetch(env.GAS_VISIT_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, action: 'addShelfExpiry', sheetName, token: env.PLANNER_API_TOKEN }),
    redirect: 'follow',
  });
  const data = await res.json();
  if (data.success) await invalidateGvizCache_(env, env.SHEET_PLANNER, sheetName);
  return json({ ok: !!data.success, ...data });
}

// 店端效期輸入介面（分支3，field-v2）：產品選單用的「全部產品」唯讀清單。跟 /inventory-candidates
// 的「這家店買過的產品」互補——那支只回這家店買過的（且排除停售/已盤點過的），這支回全部產品
// （含這家店還沒買過的，給「庫外新品」場景挑選用，field-v2 的「這是庫外存貨」勾選框就是對應這種
// 情境）。純讀取 SHEET_PRODUCT，走 fetchGvizSheet 既有 SWR 快取，不碰任何寫入路徑，不需要核准。
// 2026-11-29 審查補（分支4）：加 feature（讀「包裝」欄）——69個SKU裡有15組品名重複
// （例如「諾力維他鈣」5個不同包裝的SKU），「包裝」欄實際上就是用來區分同名產品的描述文字
// （調查確認過，不是獨立的「特徵」欄），field-v2 的產品選單/效期記錄清單都要顯示「品名＋包裝」
// 才分得出是哪一罐，不能只看品名。
async function handleProductCatalog(env, ctx) {
  if (!env.SHEET_PRODUCT) return json({ ok: true, products: [] });
  const { rows, colMap } = await fetchGvizSheet(env.SHEET_PRODUCT, null, env, ctx);
  const products = rows
    .map(row => ({
      productId: String(gvizGet(row, colMap, '產品編號2') || '').trim(),
      productName: String(gvizGet(row, colMap, '產品名稱') || ''),
      feature: String(gvizGet(row, colMap, '包裝') || ''),
    }))
    .filter(p => p.productId);
  return json({ ok: true, products });
}

// ============================================================
// 產品效期庫批次清單（分支4，field-v2 獨立的「店端效期」畫面用）。
// 2026-11-29：這張表第一次被 pharmacy-smart-board 讀取（之前從未接過，使用者剛把分享權限
// 改成「知道連結的人可檢視」）。跟 SHEET_ORDER／SHEET_ORDER_MASTER 同一個理由改用
// export?format=csv 讀取，不用 gviz：這張表跟那兩張一樣是 AppSheet 直接管理的試算表，
// 欄位型態混雜（效期日期是日期、其他是文字），gviz 用少量樣本推斷型態容易把格式不一致的
// 儲存格整欄清成 null，跟 order-csv-reader.js 開頭註解描述的風險完全一樣，直接沿用同一套
// parseExportCsv_／validateCsvHeader_／exportRowsToGvizShape_（已經在 worker.js 頂部 import
// 過，這裡不用再 import 一次），只是另外定義這張表自己的欄位 schema。
// gid 假設是 0（這張試算表目前只有「產品效期庫」這一個分頁，跟 ORDER_SHEET_GID_ 同一個
// 「唯一分頁→gid一定是0」假設，見該常數旁註解）。
// ============================================================
const EXPIRY_BANK_SHEET_GID_ = 0;
const EXPIRY_BANK_COLUMN_TYPES_ = {
  '效期ID': 'string',
  '產品編號': 'string',
  '效期日期': 'date',
  '批號': 'string',
  '備註': 'string',
  '效期照片': 'string',
  '掃描輸入器': 'string',
};

// 把「export CSV 原始文字」轉成 {rows, colMap}（跟 fetchGvizSheetRaw_ 同形狀），欄位型態用
// EXPIRY_BANK_COLUMN_TYPES_ 這份寫死的 schema，不重新推斷。標題列跟 schema 對不上（表結構
// 變了但這裡沒同步更新）一律視為不可信，整份退回空清單，不挑著信一部分——跟
// fetchOrderSheetViaCsvOrGviz_ 的保護邏輯同一個理由，差別是這張表沒有 gviz 版本可以退回
// （從未接過 gviz），讀取失敗就是空清單，前端本來就設計成「讀不到效期庫一樣能手動輸入年月」。
// 短列（trailing欄位被省略）不需要特別處理：exportRowsToGvizShape_ 內部用 rowArr[i] 存取，
// 超出陣列長度時 JS 回傳 undefined，exportCellToGvizValue_ 的 `raw ?? ''` 自然把它當空字串，
// 不會拋錯——跟 order-csv-reader.js 既有邏輯共用、不需要額外補程式碼，見
// tools/test-shelf-expiry-ui.mjs 的對應測試直接驗證這個既有行為。
function parseExpiryBankCsv_(text) {
  if (/accounts\.google\.com|ServiceLogin/.test(text) || /^<!DOCTYPE html|^<html/i.test(text.trim())) {
    return { ok: false, reason: 'export CSV 回應是登入頁（分頁未開放「知道連結的人可檢視」或gid不對）' };
  }
  const table = parseExportCsv_(text);
  const header = table[0] || [];
  if (!header.length) return { ok: false, reason: 'export CSV 沒有標題列' };
  const headerCheck = validateCsvHeader_(header, EXPIRY_BANK_COLUMN_TYPES_);
  if (!headerCheck.ok) return { ok: false, reason: `CSV標題列跟schema不符，不信任這份資料：${headerCheck.reason}` };
  const dataRows = table.slice(1).filter(r => !(r.length === 1 && r[0] === ''));
  const shape = exportRowsToGvizShape_(header, dataRows, EXPIRY_BANK_COLUMN_TYPES_);
  return { ok: true, rows: shape.rows, colMap: shape.colMap };
}

async function fetchExpiryBankRaw_(env) {
  if (!env.SHEET_EXPIRY_BANK) return { rows: [], colMap: {} };
  try {
    const url = `https://docs.google.com/spreadsheets/d/${env.SHEET_EXPIRY_BANK}/export?format=csv&gid=${EXPIRY_BANK_SHEET_GID_}`;
    const res = await fetch(url);
    const text = await res.text();
    if (!res.ok) throw new Error(`export CSV HTTP ${res.status}`);
    const parsed = parseExpiryBankCsv_(text);
    if (!parsed.ok) throw new Error(parsed.reason);
    return { rows: parsed.rows, colMap: parsed.colMap };
  } catch (e) {
    // 降級行為：讀取失敗（分享權限問題、表結構變動等）回空清單，不拋錯、不中斷畫面——
    // field-v2 的「從效期庫挑批次」本來就只是手動輸入年月之外的「加速選項」，讀不到時
    // 使用者仍能正常手動輸入，只是少了挑選功能，不應該讓整個店端效期畫面打不開。
    console.error(`[expiry-bank] export CSV 讀取失敗：${e.message}`);
    return { rows: [], colMap: {} };
  }
}

async function fetchExpiryBankSheet_(env, ctx) {
  const entry = await swrFetch_(env, ctx, 'expirybank:csv', () => fetchExpiryBankRaw_(env));
  return entry.data;
}

// GET /expiry-bank——純讀取，回全部批次（目前約50餘筆，資料量小，不用依產品篩選再分次拿，
// 前端自己依選到的產品篩選即可，見 field-v2.html 的 fv2GroupExpiryBankForProduct_）。
// 不在這裡做「資料待整理」分類（productId是否空白/不在產品清單內）——那需要全部產品清單
// 才能判斷，前端已經載入 /product-catalog，交給前端的 fv2ClassifyExpiryBankBatch_ 做，
// 跟 fv2PickCurrentShelfExpiryRecords_（店端效期記錄的「取目前這筆」）同一個「Worker 給原始
// 資料，業務邏輯在前端」的既有分工慣例，不是本次新發明。
async function handleExpiryBank(env, ctx) {
  const { rows, colMap } = await fetchExpiryBankSheet_(env, ctx);
  const batches = rows
    .map(row => {
      const expiryId = String(gvizGet(row, colMap, '效期ID') || '').trim();
      const expiryDateIso = gvizCellToIsoDate_(gvizGet(row, colMap, '效期日期'));
      const expiryYearMonth = expiryDateIso ? `${expiryDateIso.slice(2, 4)}/${expiryDateIso.slice(5, 7)}` : '';
      return {
        expiryId,
        productId: String(gvizGet(row, colMap, '產品編號') || '').trim(),
        expiryDateIso, expiryYearMonth,
        batchNo: String(gvizGet(row, colMap, '批號') || ''),
        note: String(gvizGet(row, colMap, '備註') || ''),
        barcode: String(gvizGet(row, colMap, '掃描輸入器') || ''),
      };
    })
    .filter(b => b.expiryId); // 效期ID是這張表的Key，沒有就不是有效列
  return json({ ok: true, batches });
}

// ============================================================
// 條碼對照（分支5，field-v2 掃條碼用）：退貨明細「掃描入口」欄的 產品ID／條碼 配對。
// 2026-11-30：掃條碼要把「掃到的條碼」反查成「產品編號」，條碼本質上是「產品」層級的識別碼，
// 不是某一家店專屬的，所以這裡回全部店家的配對（不含店名/客戶代號，只回 productId+scanCode
// 這兩個欄位，不洩露任何店家資料），跟 /expiry-bank 的「掃描輸入器」欄合併起來，前端就能組出
// 完整的「條碼 → 產品編號」對照表（見 field-v2.html 的 fv2BuildBarcodeIndex_）。純讀取
// SHEET_RETURN，走 fetchGvizSheet 既有 SWR 快取，不碰 fetchStoreOrdersAndReturns_／
// handlePharmacyProfile／handleStoreTimeline 共用的既有邏輯，不影響其他端點輸出。
async function handleReturnBarcodes(env, ctx) {
  if (!env.SHEET_RETURN) return json({ ok: true, pairs: [] });
  const { rows, colMap } = await fetchGvizSheet(env.SHEET_RETURN, null, env, ctx);
  const pairs = rows
    .map(row => ({
      productId: String(gvizGet(row, colMap, '產品ID') || '').trim(),
      scanCode: String(gvizGet(row, colMap, '掃描入口') || '').trim(),
    }))
    .filter(p => p.productId && p.scanCode);
  return json({ ok: true, pairs });
}

// ============================================================
// 新店定位永久快取（2026-11-04）：地圖模式每次重新整理都會對沒有 lat/lng 的新店打一次 Places API
// (New)，這把 key 每日上限 300 次，很快會打爆。前端 resolveStoreLocation_() 查到座標之後呼叫這支
// 存進 KV（key: geo:<店家id>，不設過期），下次 /api/plan 回傳同一家新店時直接附上 lat/lng，
// 前端就不用再查。只接受服務範圍內的座標（跟 planner.html 的 SERVICE_AREA_BOUNDS_ 同一組數字），
// 範圍外直接拒絕——這不是試算表/GAS 寫入，只是 KV 快取，不需要另外的寫入金鑰（沿用這個 Worker
// 其他直接寫 KV 的端點，例如 /calendar-plan、/api/plan POST，本來就沒有 token 機制，用資料本身的
// 驗證把關；這裡用範圍檢查）。
const GEO_CACHE_BOUNDS_ = { minLat: 24.6, maxLat: 25.35, minLng: 120.9, maxLng: 122.0 };
// 「臺北市」(異體字) vs 「台北市」比地址字串用，跟 planner.html 同名函式邏輯一致。
function normalizeCityChar_(s) {
  return String(s || '').replace(/臺/g, '台');
}
async function handleSaveGeo(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: '請求格式錯誤' }, 400);
  }
  const { id, address, lat, lng } = body || {};
  if (!id || typeof lat !== 'number' || typeof lng !== 'number' || isNaN(lat) || isNaN(lng)) {
    return json({ error: '缺少必要欄位（id/lat/lng）' }, 400);
  }
  if (lat < GEO_CACHE_BOUNDS_.minLat || lat > GEO_CACHE_BOUNDS_.maxLat ||
      lng < GEO_CACHE_BOUNDS_.minLng || lng > GEO_CACHE_BOUNDS_.maxLng) {
    return json({ error: '座標超出服務範圍，拒絕儲存' }, 400);
  }
  if (!env.TODOS_KV) return json({ error: '未設定 TODOS_KV' }, 500);
  try {
    await env.TODOS_KV.put(`geo:${id}`, JSON.stringify({ address: address || '', lat, lng, savedAt: Date.now() }));
  } catch (e) {
    console.warn('/api/geo 寫入 KV 失敗', id, e && e.message || e);
    return json({ error: 'KV 寫入失敗' }, 500);
  }
  return json({ ok: true });
}

// ============================================================
// A5 本週（2026-11-02）：/api/week、/api/week/day
// docs/SPEC.md 5.6、docs/PROPOSAL-A5-weekly.md。
// ============================================================

// A5「本週」存某一天選的區：對 plan:{date} KV 做讀取→合併→寫回，不是覆蓋——這個 key 平常由
// handleSavePlan 存 anchors/route，這裡只加/改 region 欄位，不能把既有的 anchors/route 洗掉。
async function handleSaveWeekDay(request, env) {
  const body = await request.json();
  const { date, region } = body;
  if (!date) return json({ error: '缺少 date' }, 400);
  if (!env.TODOS_KV) return json({ error: '未設定 TODOS_KV' }, 500);
  const existing = (await env.TODOS_KV.get(`plan:${date}`, 'json')) || {};
  existing.region = region || null;
  await env.TODOS_KV.put(`plan:${date}`, JSON.stringify(existing));
  return json({ ok: true });
}

// Google 主要日曆（唯讀、單一私密 iCal 網址，env.GCAL_ICAL_URL 是 wrangler secret，不進 Git）。
// 展開好的事件陣列快取在 TODOS_KV（key 'gcal:events'）1 小時，不是存原始 ICS 文字——/api/week
// 每次呼叫只做陣列篩選，不會每次都重新解析。還沒設定 GCAL_ICAL_URL 時回空陣列，不報錯（天氣/日曆
// 都是這次「先預留位置」的項目，缺金鑰不該讓整個 /api/week 掛掉）。
async function fetchGoogleCalendarEvents_(env) {
  if (!env.GCAL_ICAL_URL) return [];
  if (env.TODOS_KV) {
    const cached = await env.TODOS_KV.get('gcal:events', 'json');
    if (cached && Date.now() - cached.fetchedAt < 3600 * 1000) return cached.events;
  }
  const icsText = await fetch(env.GCAL_ICAL_URL).then(r => r.text());
  const events = parseIcsEvents_(icsText);
  if (env.TODOS_KV) {
    // 2026-11-04：KV put 失敗不能讓 /api/week 整個掛掉，events 已經解析好了，照樣回傳，
    // 只是這次沒存到快取，下次呼叫會再重新解析一次 ICS，不影響正確性。
    try {
      await env.TODOS_KV.put('gcal:events', JSON.stringify({ fetchedAt: Date.now(), events }), { expirationTtl: 3600 });
    } catch (e) {
      console.warn('gcal:events 寫入KV失敗（不影響這次回應）', e && e.message || e);
    }
  }
  return events;
}

// 天氣（2026-11-03，A5/A6 共用）：中央氣象署開放資料平臺鄉鎮天氣預報(一週)，資料集 F-D0047-071
// （新北市，含汐止區——2026-11-03 用 wrangler dev 實測過，29 個行政區都在裡面，確認是正確代碼）。
// 固定只查「汐止區」當代表點（業務出發地，CLAUDE.md 已記錄），不是每個「今天可以跑的區」各自查一次
// 天氣——7 類分區橫跨新北/台北/桃園/新竹，要每區分別查會複雜很多，且天氣本來就是「今天大概狀況」
// 的參考用途，不是逐區精算，用單一代表點是刻意簡化，不是忘記做。
// 回傳形狀：{ 'YYYY-MM-DD': { maxTemp, minTemp, pop, description } }，date 範圍由氣象署資料決定
// （實測約是「現在」起算未來 7 天，12 小時一個時段），超出範圍的日期查無資料，前端不特別處理，
// 單純不顯示天氣小卡即可（跟「寄單狀態」佔位文字同一種「缺資料時優雅跳過」處理原則）。
// 快取在 TODOS_KV（key 'weather:forecast'）3 小時，跟使用者 2026-11-03 決定的時間一致。
async function fetchWeatherForecast_(env) {
  if (!env.CWA_API_KEY) return {};
  if (env.TODOS_KV) {
    const cached = await env.TODOS_KV.get('weather:forecast', 'json');
    if (cached && Date.now() - cached.fetchedAt < 3 * 3600 * 1000) return cached.byDate || {};
  }
  let byDate = {};
  try {
    const key = env.CWA_API_KEY.trim();
    const apiUrl = `https://opendata.cwa.gov.tw/api/v1/rest/datastore/F-D0047-071?Authorization=${encodeURIComponent(key)}&format=JSON`;
    const res = await fetch(apiUrl);
    const data = await res.json();
    if (res.ok && (data.success === 'true' || data.success === true)) {
      const districts = data.records?.Locations?.[0]?.Location || [];
      const target = districts.find(l => l.LocationName === '汐止區');
      if (target) byDate = buildDailyWeatherFromElements_(target.WeatherElement || []);
    }
  } catch (e) { byDate = {}; } // 查不到就當作沒有天氣資料，不讓 /api/week、/api/month 掛掉
  if (env.TODOS_KV) {
    // KV put 失敗不能讓 /api/week、/api/month 整個掛掉，byDate 已經算好了，照樣回傳。
    try {
      await env.TODOS_KV.put('weather:forecast', JSON.stringify({ fetchedAt: Date.now(), byDate }), { expirationTtl: 3 * 3600 });
    } catch (e) {
      console.warn('weather:forecast 寫入KV失敗（不影響這次回應）', e && e.message || e);
    }
  }
  return byDate;
}

// 氣象署回傳的是逐 12 小時（白天 06-18、晚上 18-06）資料，A5/A6 的格子是「一天一個」，這裡把
// 同一個西曆日期（取 StartTime 的日期部分）的日/夜兩段合併成一天的摘要：降雨機率取較高者（保守，
// 當天任一時段有風險就標出來）、溫度取當天兩段的最高/最低，天氣描述優先採白天那段（業務實際跑
// 外勤是白天 13:30~17:30，晚上那段參考價值較低）。純函式，不呼叫任何外部資源，方便之後測試。
function buildDailyWeatherFromElements_(weatherElements) {
  function timesOf(name) {
    const el = weatherElements.find(e => e.ElementName === name);
    return el ? (el.Time || []) : [];
  }
  function valueOf(t, field) {
    const ev = t.ElementValue;
    return ev && ev[0] ? ev[0][field] : undefined;
  }
  function dateKeyOf(iso) { return String(iso || '').slice(0, 10); }
  function isDaytime(iso) { return /T06:00:00/.test(iso || ''); }

  const byDate = {};
  function ensure(dateKey) {
    return (byDate[dateKey] = byDate[dateKey] || { maxTemp: null, minTemp: null, pop: null, description: null });
  }
  timesOf('最高溫度').forEach(t => {
    const v = parseFloat(valueOf(t, 'MaxTemperature'));
    if (isNaN(v)) return;
    const d = ensure(dateKeyOf(t.StartTime));
    if (d.maxTemp === null || v > d.maxTemp) d.maxTemp = v;
  });
  timesOf('最低溫度').forEach(t => {
    const v = parseFloat(valueOf(t, 'MinTemperature'));
    if (isNaN(v)) return;
    const d = ensure(dateKeyOf(t.StartTime));
    if (d.minTemp === null || v < d.minTemp) d.minTemp = v;
  });
  // 2026-11-03 實測確認：這個元素雖然 Time 陣列有完整7天14段，但第4~7天的值氣象署直接給字串
  // "-"（代表還沒有精細降雨預報，不是欄位名稱錯或解析漏掉——文件原文「12小時降雨機率(3天內)」
  // 講的就是這件事，PDF 另外提到的「逐日 24小時降雨機率」同樣寫「(3天內)」，這個產品本來就只有
  // 精細降雨機率預報到3天，不是CWA哪個API欄位有更完整資料被我漏接）。parseFloat("-") 自然是
  // NaN，維持原樣跳過即可，pop 停留 null，前端顯示「尚無預報」而不是硬湊一個數字出來。
  timesOf('12小時降雨機率').forEach(t => {
    const v = parseFloat(valueOf(t, 'ProbabilityOfPrecipitation'));
    if (isNaN(v)) return;
    const d = ensure(dateKeyOf(t.StartTime));
    if (d.pop === null || v > d.pop) d.pop = v;
  });
  timesOf('天氣預報綜合描述').forEach(t => {
    const v = valueOf(t, 'WeatherDescription');
    if (!v) return;
    const d = ensure(dateKeyOf(t.StartTime));
    if (!d.description || isDaytime(t.StartTime)) d.description = v;
  });
  return byDate;
}

// GET /api/week?start=YYYY-MM-DD：start 為週一日期，回傳未來 7 天的「跑哪區/已確定路線/日曆事件」
// ＋「這週要做的」（還沒指定日期的請款／有期限的待追蹤／逾期沒去的店）。
// 7 天的 region/hasRoute 是原生 KV 讀取（便宜，不跑評分邏輯）；billingDue/overdueCustomers 靠
// buildCustomerOverview_ 只算一次（不是 7 天各算一次），因為這兩者是「現在」的狀態，不是逐日變化的東西。
async function handleWeekOverview(request, env, ctx) {
  const url = new URL(request.url);
  const startParam = url.searchParams.get('start');
  if (!startParam) return json({ error: '缺少 start' }, 400);
  const startDate = new Date(startParam);
  if (isNaN(startDate)) return json({ error: 'start 格式不對，要 YYYY-MM-DD' }, 400);

  const dateKeys = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(startDate);
    d.setDate(d.getDate() + i);
    dateKeys.push(d.toISOString().slice(0, 10));
  }

  const now = new Date();
  // Plan C：同 handlePlannerPlan，收集 cachedAt（日曆/天氣故意不算進來——它們本來就設計成
  // 1小時/3小時的長效快取，算進「最舊資料時間」只會讓顯示看起來比實際更舊，誤導使用者）。
  const cacheMeta = { oldest: Infinity };
  const [pharmaciesRes, visitsRes, orderData, returnOrderData, contractData, followupRows, ruleRows, calendarEvents, weatherByDate] = await Promise.all([
    handleGetPharmacies(null, env, ctx, cacheMeta).then(r => r.json()),
    handleVisitsSummary(env, ctx, cacheMeta).then(r => r.json()),
    env.SHEET_ORDER_MASTER ? fetchOrderMasterRows(env, ctx, cacheMeta) : Promise.resolve({ rows: [], colMap: {} }),
    fetchGvizSheet(env.SHEET_RETURN_ORDER, null, env, ctx, cacheMeta),
    env.SHEET_CONTRACT
      ? fetchGvizSheet(env.SHEET_CONTRACT, '客戶合約', env, ctx, cacheMeta).catch(() => ({ rows: [], colMap: {}, fetchError: true }))
      : Promise.resolve({ rows: [], colMap: {} }),
    env.SHEET_PLANNER ? fetchGvizRows(env.SHEET_PLANNER, '待追蹤', env, ctx, cacheMeta) : Promise.resolve([]),
    env.SHEET_PLANNER ? fetchGvizRows(env.SHEET_PLANNER, '店家規則', env, ctx, cacheMeta) : Promise.resolve([]),
    fetchGoogleCalendarEvents_(env).catch(() => []),
    fetchWeatherForecast_(env).catch(() => ({})),
  ]);

  const allPharmacies = pharmaciesRes.pharmacies || [];
  const visitMap = visitsRes.summary || {};
  const eligible = allPharmacies.filter(isEligibleForTiering_);
  const statsById = buildOrderStatsById_(orderData.rows, orderData.colMap, returnOrderData.rows, returnOrderData.colMap, eligible, now);
  const p70AvgMonthly = avgMonthlyPercentile_(statsById, 0.70);
  const medianAvgMonthly = avgMonthlyPercentile_(statsById, 0.50);

  // 跟 handlePlannerPlan 同一套寄賣/合約邏輯（只是這裡不分規劃日，用「現在」一次算，見 SPEC 4.5），
  // 2026-11-02 併成共用函式 buildConsignmentByStore_，順便修好「C014 有自己請款規則卻被通用7個月
  // 規則誤判」的 bug（見該函式註解）。
  const eligibleIds = new Set(eligible.map(p => p.id));
  const consignmentByStore = buildConsignmentByStore_(orderData.rows, orderData.colMap, eligibleIds, ruleRows, now);
  const contractByStore = {};
  contractData.rows.forEach(row => {
    const id = String(row.c[contractData.colMap['Customer_ID']]?.v || '').trim();
    if (!id) return;
    const status = String(row.c[contractData.colMap['合約狀態']]?.v || '').trim();
    if (status === '終止') return;
    const amount = parseFloat(row.c[contractData.colMap['切口金額']]?.v || 0) || 0;
    contractByStore[id] = amount;
  });

  const overview = buildCustomerOverview_(eligible, statsById, p70AvgMonthly, medianAvgMonthly, ruleRows, visitMap, followupRows, contractByStore, consignmentByStore, now);

  // 逾期沒去的店（ratio>=1）：保留全部，已經有「拜訪：」未完成待追蹤的附上 scheduledDate，前端顯示
  // 「已排 M/D」徽章而不是移除——使用者 2026-11-02 要求跟請款不同，逾期店要留著當參考，只是標示狀態。
  // 依倍數由高到低排序（2026-11-02 使用者要求：最逾期的排最前面）。
  const overdueCustomers = overview
    .filter(c => c.ratio >= 1)
    .map(c => {
      const scheduled = findActiveFollowupByPrefix_(followupRows, c.id, '拜訪：');
      return {
        id: c.id, name: c.name, ratio: c.ratio, tier: c.tier, avgMonthly: c.avgMonthly,
        region: (regionGroupOf_(c.city, c.district) || {}).key || 'other',
        scheduledDate: scheduled ? scheduled.deadline : null,
        scheduledFollowupId: scheduled ? scheduled.followupId : null,
      };
    })
    .sort((a, b) => b.ratio - a.ratio);

  // 請款待收：banner 永遠是真實合計（不管有沒有已經轉成待追蹤），「還沒指定日期的請款」清單排除
  // 已經有「請款」相關未完成待追蹤的店（findActiveBillingFollowup_ 用包含比對，不是嚴格比對
  // 「請款：」開頭，2026-11-02 松江健保案例修正，見該函式註解），避免同一筆錢在清單上重複出現。
  const billingTriggered = overview.filter(c =>
    c.isContracted ? c.consignmentAllTotal >= c.contractAmount * PLANNER_CONFIG.consignmentReconcileMultiplier : c.consignmentStaleCount > 0
  );
  const billingBanner = {
    count: billingTriggered.length,
    amount: billingTriggered.reduce((s, c) => s + c.consignmentAllTotal, 0),
  };
  // 這裡要帶齊 consignmentBadge()（planner-shared.js／planner.html 共用的門檻判斷）用到的全部欄位，
  // 不是只挑看起來會用到的幾個——沒合約分支的 detail 文字一定會算 consignmentStaleTotal.toLocaleString()，
  // 漏了這欄位會讓整張卡片的渲染直接丟例外（2026-11-02 weekly.html 實測踩到，修正記錄見 CLAUDE.md）。
  const billingDue = billingTriggered
    .filter(c => !findActiveBillingFollowup_(followupRows, c.id))
    .map(c => ({
      id: c.id, name: c.name, isContracted: c.isContracted, contractAmount: c.contractAmount,
      consignmentAllTotal: c.consignmentAllTotal, consignmentStaleCount: c.consignmentStaleCount,
      consignmentStaleMaxMonths: c.consignmentStaleMaxMonths, consignmentStaleTotal: c.consignmentStaleTotal,
    }))
    // 依寄賣月數由久到近排序（2026-11-02 使用者要求：拖最久的排最前面）；有合約、靠金額觸發、
    // 沒有「月數」概念的店 staleMaxMonths 是 0，排在後面，同月數再用寄賣總額決勝。
    .sort((a, b) => (b.consignmentStaleMaxMonths - a.consignmentStaleMaxMonths) || (b.consignmentAllTotal - a.consignmentAllTotal));

  // 7 天的「跑哪區／已確定路線」：原生讀 plan:{date} KV，不跑 handlePlannerPlan 整套評分（7 天各跑一次
  // 太貴，且這兩個欄位本來就是 handleSaveWeekDay/handleSavePlan 存的現成資料）。
  // 今日清單階段二（2026-11-06）：「已確定路線」標籤跟 hasRoute/savedAt 這套 KV 概念一起退休，
  // 改用「今日行程」表——一次抓整張表（走 fetchGvizRows 的 SWR 快取），7 天份用日期分組，
  // 不是每天各打一次 gviz（那樣 7 天會重複抓同一份東西 7 次）。
  const todayPlanAllRows = (await fetchTodayPlanRows_(env, ctx, cacheMeta)).map(todayPlanRowToObj_);
  const todayPlanByDate_ = {};
  todayPlanAllRows.forEach(r => { (todayPlanByDate_[r.date] = todayPlanByDate_[r.date] || []).push(r); });

  const days = await Promise.all(dateKeys.map(async dateKey => {
    const saved = env.TODOS_KV ? await env.TODOS_KV.get(`plan:${dateKey}`, 'json') : null;
    const dayRows = (todayPlanByDate_[dateKey] || [])
      .filter(r => r.status !== '移除')
      .sort((a, b) => (parseInt(a.seq) || 0) - (parseInt(b.seq) || 0));
    return {
      date: dateKey,
      region: saved?.region || null,
      todayPlan: {
        rows: dayRows.map(r => ({ seq: r.seq, name: r.name, storeId: r.storeId })),
        confirmed: dayRows.some(r => r.confirmed),
        // 近似值，不是精確到家時間，見 approxFinishTimeFromRows_ 註解
        finishTime: approxFinishTimeFromRows_(dayRows),
      },
      calendarEvents: calendarEvents.filter(e => e.date === dateKey),
      weather: weatherByDate[dateKey] || null, // 超出氣象署7天範圍時是 null，前端不顯示天氣小卡
    };
  }));

  return json({
    ok: true,
    start: dateKeys[0],
    days,
    billingBanner,
    billingDue,
    overdueCustomers,
    cachedAt: cacheMetaCachedAt_(cacheMeta),
    note: 'billingBanner 是真實合計；billingDue／overdueCustomers 的「已排」判斷靠事項文字開頭' +
      '「請款：」／「拜訪：」比對未完成待追蹤，跟 /api/plan 共用 buildCustomerOverview_ 保證倍數/寄賣數字一致。',
  });
}

// ============================================================
// A7 客戶總覽（SPEC 5.8，2026-11-02）：純讀取彙總，格子資料，沒有寫入。
// ============================================================

// 正式客戶的倍數/分級跟 /api/plan、/api/week 共用 buildCustomerOverview_（故意傳空的
// ruleRows/followupRows/contractByStore/consignmentByStore——A7 只要畫格子，不需要規則狀態/
// 待追蹤倍率/寄賣提醒這些，傳空值不影響 ratio/tier/city/district 的計算，保證 A7 看到的倍數
// 跟 A1/A5 永遠是同一套算法，不會自己兜一份另外的版本出來）。
async function handleOverview(env, ctx) {
  const now = new Date();
  const todayStr = formatDateIso_(now);

  const [pharmaciesRes, visitsRes, orderData, returnOrderData, screeningRows, stageHistoryRows, savedToday] = await Promise.all([
    handleGetPharmacies(null, env, ctx).then(r => r.json()),
    handleVisitsSummary(env, ctx).then(r => r.json()),
    env.SHEET_ORDER_MASTER ? fetchOrderMasterRows(env, ctx) : Promise.resolve({ rows: [], colMap: {} }),
    fetchGvizSheet(env.SHEET_RETURN_ORDER, null, env, ctx),
    env.SCREENING_API_TOKEN
      ? fetchScreeningRows_(env, ctx)
      : Promise.resolve([]),
    env.SHEET_PLANNER ? fetchGvizRows(env.SHEET_PLANNER, '階段歷程', env, ctx) : Promise.resolve([]),
    env.TODOS_KV ? env.TODOS_KV.get(`plan:${todayStr}`, 'json') : Promise.resolve(null),
  ]);

  const allPharmacies = pharmaciesRes.pharmacies || [];
  const eligible = allPharmacies.filter(isEligibleForTiering_);
  const visitMap = visitsRes.summary || {};
  const statsById = buildOrderStatsById_(orderData.rows, orderData.colMap, returnOrderData.rows, returnOrderData.colMap, eligible, now);
  const p70AvgMonthly = avgMonthlyPercentile_(statsById, 0.70);
  const medianAvgMonthly = avgMonthlyPercentile_(statsById, 0.50);
  const customerOverview = buildCustomerOverview_(eligible, statsById, p70AvgMonthly, medianAvgMonthly, [], visitMap, [], {}, {}, now);

  // 「今天已排進路線」：2026-11-02 跟使用者確認過（Q5）——用真正的今天，跟其他規劃層頁面共用的
  // 可調整「規劃日」無關，A7 是客戶層頁面，不吃 ?date= 參數。
  const onRouteIds = new Set((savedToday?.route || []).map(s => s.id));

  // 頂部漏斗：只算正式客戶 4 個分級（2026-11-02 跟使用者確認過，Q4），不含開發中階段——那是
  // A10 已經有的另一個漏斗，這裡重複會讓兩頁資訊重疊。順序照 SPEC 4.5 表格原文。
  const tierOrder = ['大咖', '潛力新店', '冷淡', '一般'];
  const top = tierOrder.map(tier => {
    const inTier = customerOverview.filter(c => c.tier === tier);
    return {
      tier, intervalDays: PLANNER_CONFIG.tierIntervalDays[tier],
      count: inTier.length, overCount: inTier.filter(c => c.ratio >= 1).length,
    };
  });

  // 開發中的店：跟 /api/funnel/overview 的 cards 同一套算法（故意複製一份，不是抽共用函式——
  // 這個檔案裡 /api/plan、/api/funnel/overview 也是各自獨立算一次，同一慣例），只是這裡不分欄、
  // 攤平成跟正式客戶同一種格子資料，給區域分組用。
  const possiblyConvertedIds = possiblyConvertedScreeningIds_(screeningRows, allPharmacies);
  const latestHistoryDate = latestStageHistoryDateByStore_(stageHistoryRows);
  const devStages = ['發現', '初訪後', '二訪後'];
  const developing = screeningRows
    .filter(r => r.decision === '要去' && devStages.indexOf(r.stage) >= 0 && !possiblyConvertedIds.has(r.id))
    .map(r => {
      const effectiveDate = latestHistoryDate[r.id] || r.stageDate;
      const interval = PLANNER_CONFIG.stageIntervalDays[r.stage] || null;
      const daysSince = effectiveDate ? daysBetween(effectiveDate, now) : null;
      const ratio = (daysSince !== null && interval) ? Math.round((daysSince / interval) * 100) / 100 : null;
      return {
        id: r.id, name: r.name, type: 'new-store', stage: r.stage,
        city: r.city, district: r.district,
        ratio, ratioTier: ratio === null ? null : ratioTierOf(ratio),
        isOnTodayRoute: onRouteIds.has(r.id),
      };
    });

  const customerCells = customerOverview.map(c => ({
    id: c.id, name: c.name, type: 'customer', tier: c.tier,
    city: c.city, district: c.district,
    ratio: c.ratio, ratioTier: ratioTierOf(c.ratio),
    isOnTodayRoute: onRouteIds.has(c.id),
  }));

  // 區域分組：帳單 7 分類（regionGroupOf_，跟 A1「今天可以跑的區」同一套），不是依城市分組——
  // 2026-11-02 跟使用者確認過的既定決定，取代 SPEC 5.8 原文字面上寫的「依城市分組」。
  const byGroupKey = {};
  PLANNER_CONFIG.regionGroups.forEach(g => { byGroupKey[g.key] = { key: g.key, label: g.label, stores: [] }; });
  const fallback = { key: 'other', label: PLANNER_CONFIG.regionFallbackLabel, stores: [] };
  function bucketOf(city, district) {
    const g = regionGroupOf_(city, district);
    return g ? byGroupKey[g.key] : fallback;
  }
  [...customerCells, ...developing].forEach(cell => { bucketOf(cell.city, cell.district).stores.push(cell); });
  const regions = PLANNER_CONFIG.regionGroups.map(g => byGroupKey[g.key]).filter(r => r.stores.length);
  if (fallback.stores.length) regions.push(fallback);
  regions.forEach(r => r.stores.sort((a, b) => (b.ratio ?? 0) - (a.ratio ?? 0))); // 倍數高到低，比較急的店排前面

  return json({
    ok: true,
    top,
    regions,
    excludedCount: {
      total: allPharmacies.length, afterExclude: eligible.length,
      dead: allPharmacies.filter(p => p.deadReason).length,
      dad: allPharmacies.filter(p => p.owner === '老爸').length,
      hsinchu: allPharmacies.filter(p => PLANNER_CONFIG.excludedCities.indexOf(p.city) >= 0).length,
      noVisit: allPharmacies.filter(p => p.status === '不拜訪').length,
    },
    note: '正式客戶倍數/分級跟 /api/plan、/api/week 共用 buildCustomerOverview_；開發中店倍數跟 ' +
      '/api/funnel/overview 同一套階段公式；區域分組用帳單7分類（regionGroupOf_），不是依城市；' +
      '排除名單（死客戶/老爸/新竹/不拜訪）完全不顯示；「今天已排」用真正今天的日期，不吃 ?date= 參數。',
  });
}

// ============================================================
// A6 本月（SPEC 5.7，2026-11-02）：月曆格資料＋本月累計統計，純讀取，沒有寫入端點。
// 假日/週末標示交給前端自己讀 holidays-{year}.json 疊加（跟 weekly.html 同一個模式，見
// planner-shared.js loadHolidays()），這支只處理拜訪量/預計區域/週期色帶/累計數字。
// ============================================================

function formatYearMonth_(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; }

// 2026-11-02 跟使用者確認過（Q8）：只能查「上個月／本月／下個月」，不開放任意回溯——
// handleAllVisits() 只回傳最近 500 筆拜訪紀錄，範圍再放寬可能漏算，「本月累計」等統計會不準。
function monthRangeOk_(requested, today) {
  const base = new Date(today.getFullYear(), today.getMonth(), 1);
  const prev = new Date(base); prev.setMonth(prev.getMonth() - 1);
  const next = new Date(base); next.setMonth(next.getMonth() + 1);
  return [formatYearMonth_(prev), formatYearMonth_(base), formatYearMonth_(next)].indexOf(requested) >= 0;
}

// 待追蹤表「建立日期」／「完成日期」有時是 gviz 原始字面值 Date(y,m,d)、有時是純文字日期，
// parseGvizDate() 兩種都處理，但它不會補零（January 可能回 "2026/1/5"）——直接 slice 字串
// 抓年月在單位數月份會抓錯，這裡改用真正的 Date 物件算年月，不管原始格式有沒有補零都準。
function monthKeyOfRaw_(rawDateStr) {
  const parsed = parseGvizDate(rawDateStr);
  if (!parsed) return null;
  const d = new Date(String(parsed).replace(/\//g, '-'));
  if (isNaN(d)) return null;
  return formatYearMonth_(d);
}

async function handleMonthOverview(request, env, ctx) {
  const url = new URL(request.url);
  const now = new Date();
  const month = url.searchParams.get('month') || formatYearMonth_(now);
  if (!/^\d{4}-\d{2}$/.test(month)) return json({ error: 'month 格式不對，要 YYYY-MM' }, 400);
  if (!monthRangeOk_(month, now)) return json({ error: '只能查詢上個月／本月／下個月' }, 400);

  const [year, monthNum] = month.split('-').map(Number);
  const monthIndex = monthNum - 1;
  const firstOfMonth = new Date(year, monthIndex, 1);
  const daysInMonth = new Date(year, monthIndex + 1, 0).getDate();
  const prevMonthDate = new Date(year, monthIndex - 1, 1);
  const nextMonthDate = new Date(year, monthIndex + 1, 1);
  const prevMonthKey = formatYearMonth_(prevMonthDate);
  const nextMonthKey = formatYearMonth_(nextMonthDate);

  const [pharmaciesRes, visitsRes, followupRows, weatherByDate, todayPlanRowsAll] = await Promise.all([
    handleGetPharmacies(null, env, ctx).then(r => r.json()),
    handleAllVisits(env).then(r => r.json()),
    env.SHEET_PLANNER ? fetchGvizRows(env.SHEET_PLANNER, '待追蹤', env, ctx) : Promise.resolve([]),
    fetchWeatherForecast_(env).catch(() => ({})),
    fetchTodayPlanRows_(env, ctx),
  ]);
  // 今日清單階段二（2026-11-06）：未來天的家數改從「今日行程」表算，不是只顯示「預計區域」文字
  // ——一次抓整張表分組，不是每天各打一次 gviz。
  const todayPlanByDate2_ = {};
  todayPlanRowsAll.map(todayPlanRowToObj_).forEach(r => {
    if (r.status === '移除') return;
    (todayPlanByDate2_[r.date] = todayPlanByDate2_[r.date] || []).push(r);
  });

  const allPharmacies = pharmaciesRes.pharmacies || [];
  const eligible = allPharmacies.filter(isEligibleForTiering_);
  const eligibleIds = new Set(eligible.map(p => p.id));

  // handleAllVisits() 的 date 欄位是 "YYYY/M/D"（月/日不補零），轉成 "YYYY-MM-DD" 當分組 key。
  function visitDateToIso_(s) {
    const m = String(s).match(/^(\d+)\/(\d+)\/(\d+)$/);
    if (!m) return null;
    return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
  }
  const visits = visitsRes.visits || [];
  const visitsByDate = {};
  const monthVisits = [];
  visits.forEach(v => {
    const iso = visitDateToIso_(v.date);
    if (!iso) return;
    (visitsByDate[iso] = visitsByDate[iso] || []).push(v);
    if (iso.slice(0, 7) === month) monthVisits.push(v);
  });
  // 階段3：「去了但沒記紀錄」——那天 storeId 有沒有任何一筆拜訪紀錄，用 storeId 比對（不比對
  // 店名文字，拜訪紀錄的 pharmacyId 就是店代號）。
  const visitedStoreIdsByDate_ = {};
  visits.forEach(v => {
    const iso = visitDateToIso_(v.date);
    if (!iso || !v.pharmacyId) return;
    (visitedStoreIdsByDate_[iso] = visitedStoreIdsByDate_[iso] || new Set()).add(v.pharmacyId);
  });

  const todayIso = formatDateIso_(now);
  const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const mondayIndexOf_ = jsDay => (jsDay + 6) % 7; // 週一=0…週日=6，月曆格一律週一開頭
  const leadingPad = mondayIndexOf_(firstOfMonth.getDay());
  const trailingPad = (7 - ((leadingPad + daysInMonth) % 7)) % 7;

  const days = [];
  for (let i = leadingPad; i > 0; i--) {
    const d = new Date(year, monthIndex, 1 - i);
    days.push({ date: formatDateIso_(d), inMonth: false });
  }
  for (let dayNum = 1; dayNum <= daysInMonth; dayNum++) {
    const date = new Date(year, monthIndex, dayNum);
    const iso = formatDateIso_(date);
    const isToday = iso === todayIso;
    const isPast = date < todayMidnight;
    const visitCount = (visitsByDate[iso] || []).length;
    const loadTier = (isPast || isToday)
      ? (visitCount >= 7 ? 'high' : visitCount >= 4 ? 'mid' : visitCount >= 1 ? 'low' : null)
      : null;
    // 降雨提醒（SPEC 5.7「未來日子顯示預計區域與降雨提醒」）：只給未來天，60% 以上才標記，
    // 跟 A5 同一個門檻（SPEC 4.4 以外的另一組門檻，使用者原文就是「60%以上標紅」）。氣象署資料
    // 只涵蓋未來約7天，超出範圍 weatherByDate 查無資料，rainWarning 自然是 false，前端不顯示。
    const weather = (!isPast && !isToday) ? (weatherByDate[iso] || null) : null;
    // 階段3：過去/今天也要有 plannedCount（今日行程表那天排了幾家），用來跟 visitCount 一起組成
    // 「完成／排定」格式；未來天維持原本只有 plannedCount（還沒發生，沒有 visitCount 可比）。
    const dayPlanRows = todayPlanByDate2_[iso] || [];
    const plannedCount = dayPlanRows.length;
    // 「去了但沒記紀錄」：那天今日行程狀態＝完成的店，卻沒有對應的拜訪紀錄（用 storeId 比對），
    // 只在過去/今天算（未來天狀態不可能是「完成」）。
    const warnCount = (isPast || isToday)
      ? dayPlanRows.filter(r => r.status === '完成' && r.storeId && !(visitedStoreIdsByDate_[iso] || new Set()).has(r.storeId)).length
      : 0;
    days.push({
      date: iso, inMonth: true, isToday, isPast, visitCount, loadTier,
      mailingBand: dayNum >= 1 && dayNum <= 5,   // 寄單期，跟 weekly.html 同一套規則（SPEC/CLAUDE.md）
      billingBand: dayNum >= 25 && dayNum <= 30, // 請款期，個別店家例外走「店家規則」，這裡不特殊處理
      region: null, // 只有未來天才補（見下面），過去/今天不需要
      plannedCount,
      warnCount,
      weather,
      rainWarning: !!(weather && weather.pop !== null && weather.pop >= 60),
    });
  }
  for (let i = 1; i <= trailingPad; i++) {
    const d = new Date(year, monthIndex, daysInMonth + i);
    days.push({ date: formatDateIso_(d), inMonth: false });
  }

  // 未來天的「預計區域」：讀 plan:{date} KV 的 region 欄位（跟 /api/week 同一個 key，原生讀取，
  // 不跑整套評分），過去/今天不用補這個欄位。
  if (env.TODOS_KV) {
    await Promise.all(days.filter(d => d.inMonth && !d.isPast && !d.isToday).map(async d => {
      const saved = await env.TODOS_KV.get(`plan:${d.date}`, 'json');
      d.region = saved?.region || null;
    }));
  }

  // 本月累計（2026-11-02 跟使用者確認過，Q9/Q10）：統計範圍是目前查詢的月份（跟月曆格對齊，
  // 不是固定今天所在的月份——切去上個月看，累計數字也跟著切，畫面才不會互相矛盾）。
  const coveredIds = new Set(monthVisits.map(v => v.pharmacyId).filter(id => eligibleIds.has(id)));
  const newDevVisitCount = monthVisits.filter(v => v.purpose === '新客開發').length;
  const notVisitedCustomerCount = eligible.length - coveredIds.size;

  // 請款進度（Q9 保守做法）：數「待追蹤」表事項文字以「請款：」開頭的，依「完成日期」(已完成)
  // 或「建立日期」(未完成) 落在這個月份，分「已完成」/「未完成」兩類數量——跟 A5 的
  // billingDue/billingBanner（即時判斷「現在該不該整理寄賣」）是不同的統計目的，這裡單純數
  // 這個月有多少請款待追蹤被建立/處理掉，資料來源一樣是「待追蹤」分頁，不是舊版 /invoice-tasks。
  let billingDone = 0, billingPending = 0;
  followupRows.forEach(f => {
    const item = f.get('事項') || '';
    if (!item.startsWith('請款：')) return;
    const status = f.get('狀態') || '未完成';
    const refDate = status === '已完成' ? f.get('完成日期') : f.get('建立日期');
    if (monthKeyOfRaw_(refDate) !== month) return;
    if (status === '已完成') billingDone++; else billingPending++;
  });

  return json({
    ok: true,
    month, prevMonth: prevMonthKey, nextMonth: nextMonthKey,
    canGoPrev: monthRangeOk_(prevMonthKey, now), canGoNext: monthRangeOk_(nextMonthKey, now),
    days,
    summary: {
      visitCount: monthVisits.length,
      coveredCustomerCount: coveredIds.size,
      newDevVisitCount,
      notVisitedCustomerCount,
      billing: { done: billingDone, pending: billingPending },
      mailingNote: '寄單流程還沒遷移到「待追蹤」表，暫不顯示進度（跟 CLAUDE.md「A5 本週」一節記錄的現況一致）',
    },
    note: '只能查上個月／本月／下個月（handleAllVisits 只回傳最近500筆，範圍再放寬可能漏算）；' +
      '假日/週末由前端讀 holidays-{year}.json 疊加顯示，跟 weekly.html 同一個模式，這支不處理；' +
      '請款進度數的是「待追蹤」表「請款：」開頭事項在這個月完成/建立的數量，不是 A5 即時寄賣金額判斷；' +
      '「覆蓋客戶數」「還沒去過的客戶數」只算排除規則篩過的名單內的正式客戶（跟 /api/plan 等一致）。',
  });
}

// ============================================================
// 階段3：單日詳情——本月頁點某天、昨日頁（固定查昨天）都共用這支，不要各自算一套。
// 過去/今天才判斷「已記/跳過/沒記」，未來天只回傳排定的站點（還沒發生，沒有結果可比）。
// ============================================================
async function handleDayDetail(request, env, ctx) {
  const url = new URL(request.url);
  const date = url.searchParams.get('date');
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: 'date 格式不對，要 YYYY-MM-DD' }, 400);

  const [todayPlanRowsAll, allVisitsRes, pharmaciesRes] = await Promise.all([
    fetchTodayPlanRows_(env, ctx),
    handleAllVisits(env).then(r => r.json()),
    handleGetPharmacies(null, env, ctx).then(r => r.json()),
  ]);
  const nameById = {};
  (pharmaciesRes.pharmacies || []).forEach(p => { nameById[p.id] = p.name; });

  const dayRows = todayPlanRowsAll.map(todayPlanRowToObj_).filter(r => r.date === date && r.status !== '移除')
    .sort((a, b) => (parseInt(a.seq) || 0) - (parseInt(b.seq) || 0));

  function dayDetailVisitDateToIso_(s) {
    const m = String(s).match(/^(\d+)\/(\d+)\/(\d+)$/);
    if (!m) return null;
    return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
  }
  // 2026-12-03「要補記的店」誤判修正：拜訪紀錄表「店名」欄歷史上可能存代號也可能存店名文字
  // （見上方 buildPharmacyNameResolver_ 2026-11-19 註解），handleAllVisits 內部已經會嘗試反查，
  // 但反查失敗時（例如對不到、或店名欄帶換行/全形空白跟今日行程欄位沒對齊）pharmacyId 會留著
  // 原始店名文字，這裡只用 storeId 比對就會把「其實已經有紀錄」的站判成 missing。改成 storeId
  // 比不到才再用店名比對一次（兩邊都先正規化：trim＋去除換行與全形空白），降低重複依賴同一次
  // 反查是否成功的風險。
  function normalizeStoreNameForMatch_(s) {
    return String(s || '').replace(/[\r\n　]+/g, '').trim();
  }
  const resolvePharmacyId_ = buildPharmacyNameResolver_(pharmaciesRes.pharmacies || []);
  const dayVisits = (allVisitsRes.visits || []).filter(v => dayDetailVisitDateToIso_(v.date) === date);
  const visitsByStoreId = {};
  const visitsByName = {};
  dayVisits.forEach(v => {
    if (v.pharmacyId) (visitsByStoreId[v.pharmacyId] = visitsByStoreId[v.pharmacyId] || []).push(v);
    const normName = normalizeStoreNameForMatch_(v.pharmacyName);
    if (normName) (visitsByName[normName] = visitsByName[normName] || []).push(v);
  });

  const todayIso = formatDateIso_(new Date());
  const isFuture = date > todayIso;

  const stops = dayRows.map(r => {
    let matched = r.storeId ? (visitsByStoreId[r.storeId] || []) : [];
    if (!matched.length) {
      const normRowName = normalizeStoreNameForMatch_(r.name);
      if (normRowName) {
        matched = visitsByName[normRowName] || [];
        if (!matched.length) {
          // 重用既有反查函式：把今日行程的店名解析回代號，再用代號去比對拜訪紀錄
          const resolvedId = resolvePharmacyId_(normRowName);
          if (resolvedId && resolvedId !== normRowName) matched = visitsByStoreId[resolvedId] || [];
        }
      }
    }
    let resultState;
    if (isFuture) resultState = 'scheduled'; // 還沒發生
    else if (r.status === '跳過') resultState = 'skipped';
    else if (matched.length) resultState = 'recorded';
    else if (r.status === '完成') resultState = 'missing'; // 標完成但找不到拜訪紀錄
    else resultState = 'pending'; // 過去/今天但還沒處理（待去/已到，可能當天還沒走完）
    return {
      storeId: r.storeId, name: r.name, address: r.address, purposes: r.purposes,
      purposeNote: r.purposeNote, status: r.status, note: r.note, resultState,
      visitSummary: matched.length ? (matched[0].summary || matched[0].content || '') : null,
    };
  });

  return json({
    ok: true, date, isFuture, stops,
    visits: dayVisits.map(v => ({
      pharmacyId: v.pharmacyId, storeName: nameById[v.pharmacyId] || v.pharmacyId,
      purpose: v.purpose, summary: v.summary, content: v.content,
    })),
    counts: {
      scheduled: stops.length,
      recorded: stops.filter(s => s.resultState === 'recorded').length,
      skipped: stops.filter(s => s.resultState === 'skipped').length,
      missing: stops.filter(s => s.resultState === 'missing').length,
    },
  });
}

// ============================================================
// 階段3：成果分頁——覆蓋率／拜訪次數分類／新店推進數／本月還沒碰到依分級。
// 分級/天數直接複用 buildCustomerOverview_（跟 /api/overview 同一套，數字不會對不起來）。
// ============================================================
async function handleRecap(request, env, ctx) {
  const url = new URL(request.url);
  const now = new Date();
  const month = url.searchParams.get('month') || formatYearMonth_(now);
  if (!/^\d{4}-\d{2}$/.test(month)) return json({ error: 'month 格式不對，要 YYYY-MM' }, 400);
  if (!monthRangeOk_(month, now)) return json({ error: '只能查上個月／本月／下個月' }, 400);

  const [pharmaciesRes, visitsRes, orderData, returnOrderData, stageHistoryRows] = await Promise.all([
    handleGetPharmacies(null, env, ctx).then(r => r.json()),
    handleAllVisits(env).then(r => r.json()),
    env.SHEET_ORDER_MASTER ? fetchOrderMasterRows(env, ctx) : Promise.resolve({ rows: [], colMap: {} }),
    fetchGvizSheet(env.SHEET_RETURN_ORDER, null, env, ctx),
    env.SHEET_PLANNER ? fetchGvizRows(env.SHEET_PLANNER, '階段歷程', env, ctx) : Promise.resolve([]),
  ]);
  const visitsRes2 = await handleVisitsSummary(env, ctx).then(r => r.json());

  const allPharmacies = pharmaciesRes.pharmacies || [];
  const eligible = allPharmacies.filter(isEligibleForTiering_);
  const eligibleIds = new Set(eligible.map(p => p.id));

  function recapVisitDateToIso_(s) {
    const m = String(s).match(/^(\d+)\/(\d+)\/(\d+)$/);
    return m ? `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}` : null;
  }
  const monthVisits = (visitsRes.visits || []).filter(v => recapVisitDateToIso_(v.date)?.slice(0, 7) === month);
  const visitedIds = new Set(monthVisits.map(v => v.pharmacyId).filter(id => eligibleIds.has(id)));

  // 叫貨也算「有碰到」：訂單主檔用訂單編號解析日期（跟 handlePharmacyProfile 的
  // extractOrderDateFromNo 同一個函式，YYMMDDNN 格式)。
  const orderedIds = new Set();
  orderData.rows.forEach(row => {
    const id = String(row.c[orderData.colMap['店名']]?.v || '').trim();
    if (!id || !eligibleIds.has(id)) return;
    const d = extractOrderDateFromNo(row.c[orderData.colMap['訂單編號']]?.v);
    if (d && d.slice(0, 7) === month) orderedIds.add(id);
  });
  const coveredIds = new Set([...visitedIds, ...orderedIds]);

  // 拜訪次數依類型分類
  const visitTypeCounts = {};
  monthVisits.forEach(v => { const p = v.purpose || '其他'; visitTypeCounts[p] = (visitTypeCounts[p] || 0) + 1; });

  // 新店推進數：這個月有階段歷程事件的不重複店數，細分推進中/轉正式/放棄
  const monthStageEvents = stageHistoryRows.filter(h => monthKeyOfRaw_(h.get('日期')) === month);
  const movedStoreIds = new Set(monthStageEvents.map(h => h.get('店代號')).filter(Boolean));
  const convertedCount = monthStageEvents.filter(h => h.get('到階段') === '轉正式').length;
  const droppedCount = monthStageEvents.filter(h => h.get('到階段') === '放棄').length;
  const advancedCount = Math.max(0, movedStoreIds.size - convertedCount - droppedCount);

  // 本月還沒碰到依分級＋天數：複用 /api/overview 同一套 buildCustomerOverview_，不是另外算一次
  const statsById = buildOrderStatsById_(orderData.rows, orderData.colMap, returnOrderData.rows, returnOrderData.colMap, eligible, now);
  const p70AvgMonthly = avgMonthlyPercentile_(statsById, 0.70);
  const medianAvgMonthly = avgMonthlyPercentile_(statsById, 0.50);
  const visitMap = visitsRes2.summary || {};
  const customerOverview = buildCustomerOverview_(eligible, statsById, p70AvgMonthly, medianAvgMonthly, [], visitMap, [], {}, {}, now);
  const notCovered = customerOverview.filter(c => !coveredIds.has(c.id));
  const tierOrder = ['大咖', '潛力新店', '冷淡', '一般'];
  const notCoveredByTier = {};
  tierOrder.forEach(t => {
    notCoveredByTier[t] = notCovered.filter(c => c.tier === t)
      .sort((a, b) => (b.daysSince ?? 0) - (a.daysSince ?? 0))
      .map(c => ({ id: c.id, name: c.name, daysSince: c.daysSince }));
  });

  return json({
    ok: true, month,
    coverage: { covered: coveredIds.size, total: eligible.length, rate: eligible.length ? Math.round(coveredIds.size / eligible.length * 1000) / 10 : 0 },
    visitTypeCounts, visitTotal: monthVisits.length,
    newStoreProgress: { advanced: advancedCount, converted: convertedCount, dropped: droppedCount, total: movedStoreIds.size },
    notCoveredByTier,
    note: '覆蓋率＝本月有拜訪或叫貨的正式客戶數/應拜訪正式客戶數（不含老爸/新竹/死客戶，排除規則跟 /api/overview 一致）；' +
      '新店推進數依「階段歷程」這個月的事件算，不是篩選分頁現在的「目前階段」文字。',
  });
}

// ============================================================
// 階段3 昨日頁 B：紅單放進抽屜——訂單主檔裡「訂單日期在起算日之後 且 歸還日期空白」的訂單，
// 沒勾的一直累積（不是只看「訂單日期=昨天」那一天，使用者原文的「昨天」是描述每天檢查的典型
// 情境，不是嚴格篩選條件，不然隔天沒勾的單就會從清單消失，跟「未勾的往後累積」互相矛盾）。
// 只讀/寫 SHEET_ORDER_MASTER（訂單主檔），跟收款單是兩張完全獨立的表，不受「還沒拿到收款單
// 試算表ID」卡住。
// ============================================================
const RED_SLIP_TEST_SHEET_NAME_ = '訂單主檔_TEST';
// 2026-11-14 下載 xlsx 解析 workbook.xml 查證的正式分頁真實名稱（跟 gas-backend/DadHandoffActions.js
// 的 ORDER_MASTER_FORMAL_SHEET_NAME 要完全一致，GAS 那邊現在用分頁名稱精確查找，不接受空白）。
const ORDER_MASTER_FORMAL_SHEET_NAME_ = '訂單主檔';
// 只列這天之後的訂單，避免把歷史上大量沒填歸還日期的舊單全部翻出來——2026-11-14 是這個功能
// 寫程式的日期，部署上線後才會真的開始累積，這天之前的舊單一律不算。
const RED_SLIP_CUTOVER_DATE_ = '2026-11-14'; // 寫這支功能的日期；部署前請確認/改成實際上線那天
// 2026-11-19 紅單流程重整：拜訪紀錄表的測試分頁，跟 ADD_VISIT_SHEET_WHITELIST 共用同一個名字，
// 讓「待放抽屜」判斷用的送貨／請款拜訪也能在 ?test=1 下查到 /add-visit 寫進 _TEST 的測試列。
const VISIT_TEST_SHEET_NAME_ = '拜訪紀錄_TEST';

// 2026-11-14 踩到的坑：daysBetween()／new Date(字串) 這條路徑，只要月、日剛好都是兩位數
// （像 11/14），不補零的「Y/M/D」字串跟補零的 ISO 字串長得一模一樣，一樣會被當成嚴格 ISO 8601
// 觸發 UTC 午夜解析，跟本地時間的 today 差 8 小時整天算錯（親自測到：當天建的測試訂單
// daysSince 算成 -1 不是 0）——這不是「補零 vs 不補零」能解的問題，兩位數的月/日本來就沒差。
// 改成完全不經過字串解析，直接用年/月/日數字組本地午夜 Date 物件相減，徹底避開這個模糊地帶。
function localMidnightFromIso_(iso) {
  const parts = iso.split('-').map(Number);
  return new Date(parts[0], parts[1] - 1, parts[2]);
}
function isoOfMidnight_(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
// 2026-11-16 使用者要求：紅單超時天數改算「工作日」（扣掉週六、週日），逾期門檻改成「超過3個
// 工作日」。從 fromMidnight 隔天數到 toMidnight（含 toMidnight 當天），只算週一～週五；
// 同一天回傳0。走純 Date 物件加減，不經字串解析，延續上面 localMidnightFromIso_ 的做法。
function workdaysBetween_(fromMidnight, toMidnight) {
  let count = 0;
  const cur = new Date(fromMidnight);
  while (cur < toMidnight) {
    cur.setDate(cur.getDate() + 1);
    const dow = cur.getDay();
    if (dow !== 0 && dow !== 6) count++;
  }
  return count;
}
// Cloudflare Workers 執行環境固定是 UTC，不依賴 runtime 時區，自己算台北（UTC+8）今天日期字串，
// 給「已郵寄」日期防呆（不得晚於今天）跟寫入用，避免用 new Date().toISOString() 這種跟著 UTC
// 算出來、半夜時段會早一天的寫法。
function todayIsoTaipei_() {
  const taipei = new Date(Date.now() + 8 * 3600000);
  return `${taipei.getUTCFullYear()}-${String(taipei.getUTCMonth() + 1).padStart(2, '0')}-${String(taipei.getUTCDate()).padStart(2, '0')}`;
}

// 2026-11-19 紅單流程重整：抓「送貨／請款類」拜訪，依店代號分組存日期清單，供 handleRedSlips／
// handleRedSlipAction 共用，判斷一張訂單是否已經有對應的送貨拜訪（決定要分到「待放抽屜」還是
// 「可郵寄」）。isDelivery/isPayment 判斷式照抄 field-v2.html fv2DadReminderTasks_ 既有邏輯
// （使用者核准：沿用同一套關鍵字，不要自己發明新的分類規則）。storeId 比對沿用 handleAllVisits
// 已經在用的「店名欄可能存代號也可能存店名文字，兩邊都查一次」反查邏輯（2026-11-19 補記不消失
// 那次修的根因），不是另外發明一套。
function isDeliveryVisitText_(purpose, content) {
  return purpose === '送貨' || /送貨|出貨|帳單|交貨/.test(content || '');
}
function isPaymentVisitText_(purpose, content) {
  return purpose === '請款' || /請款|資料袋|收款單|請款單/.test(content || '');
}
async function fetchRedSlipDeliveryVisitsByStore_(env, ctx, visitSheetNameParam, pharmacies, fresh) {
  const sheetName = visitSheetNameParam || '拜訪紀錄表';
  const { rows, colMap } = fresh
    ? await fetchGvizSheetRaw_(env.SHEET_VISIT, sheetName)
    : await fetchGvizSheet(env.SHEET_VISIT, sheetName, env, ctx);
  const resolvePharmacyId_ = buildPharmacyNameResolver_(pharmacies);
  const byStore = {};
  rows.forEach(row => {
    const rawStore = String(gvizGet(row, colMap, '店名') || '').trim();
    if (!rawStore) return;
    const purpose = String(gvizGet(row, colMap, '拜訪目的') || '');
    const content = String(gvizGet(row, colMap, '拜訪內容') || '');
    if (!isDeliveryVisitText_(purpose, content) && !isPaymentVisitText_(purpose, content)) return;
    const dateIso = rawDateToIso_(gvizGet(row, colMap, '拜訪日期'));
    if (!dateIso) return;
    const storeId = resolvePharmacyId_(rawStore);
    (byStore[storeId] = byStore[storeId] || []).push(localMidnightFromIso_(dateIso));
  });
  Object.keys(byStore).forEach(k => byStore[k].sort((a, b) => a - b));
  return byStore;
}
// 這家店在 orderMidnight 當天或之後最早一筆送貨／請款拜訪（找不到回 null）。
function findDeliveryVisitOnOrAfter_(deliveryVisitsByStore, storeId, orderMidnight) {
  const list = deliveryVisitsByStore[storeId] || [];
  for (const d of list) if (d >= orderMidnight) return d;
  return null;
}

// 2026-11-19 使用者要求重整：原本的「單一清單＋逾期標示」改成依「有沒有對應送貨拜訪」分兩類
// （toDrawer／canMail），且只列「我負責的店」（owner==='老爸' 的排除；查不到對應藥局資料的
// store 視為「我的」，跟其他地方 pharmacy?pharmacy.owner==='老爸':false 的預設一致，不是另外
// 發明規則）。只讀，沒有任何寫入。
async function handleRedSlips(request, env, ctx) {
  const url = new URL(request.url);
  const sheetNameParam = url.searchParams.get('sheetName');
  if (sheetNameParam && sheetNameParam !== RED_SLIP_TEST_SHEET_NAME_) {
    return json({ error: '不合法的 sheetName' }, 400);
  }
  const visitSheetNameParam = url.searchParams.get('visitSheetName');
  if (visitSheetNameParam && visitSheetNameParam !== VISIT_TEST_SHEET_NAME_) {
    return json({ error: '不合法的 visitSheetName' }, 400);
  }
  // 2026-11-15 Tasks 同步的完整比對帶 ?fresh=1：跳過 SWR 快取直接抓 gviz，而且「不寫回 KV」
  // （使用者要求同步功能的 KV 寫入增加量為 0）。跟 /pharmacies 的 fresh=1 不一樣，那邊會寫回。
  const fresh = url.searchParams.get('fresh') === '1';
  const [{ rows, colMap }, pharmaciesRes] = await Promise.all([
    fresh
      ? fetchOrderMasterSheetRaw_(env, sheetNameParam || null)
      : fetchOrderMasterSheet_(env, ctx, sheetNameParam),
    handleGetPharmacies(null, env, ctx).then(r => r.json()).catch(() => ({ pharmacies: [] })),
  ]);
  const pharmacies = pharmaciesRes.pharmacies || [];
  const ownerById = {};
  pharmacies.forEach(p => { ownerById[p.id] = p.owner; });
  const deliveryVisitsByStore = await fetchRedSlipDeliveryVisitsByStore_(env, ctx, visitSheetNameParam, pharmacies, fresh);

  const todayMidnight = new Date(); todayMidnight.setHours(0, 0, 0, 0);
  const toDrawer = [];
  const canMail = [];
  rows.forEach(row => {
    const orderNo = String(gvizGet(row, colMap, '訂單編號') || '').trim();
    if (!orderNo) return;
    const orderDateIso = rawDateToIso_(gvizGet(row, colMap, '訂單日期'));
    if (!orderDateIso || orderDateIso < RED_SLIP_CUTOVER_DATE_) return;
    const returnDateRaw = gvizGet(row, colMap, '歸還日期');
    if (returnDateRaw) return; // 已經歸位了
    const storeId = String(gvizGet(row, colMap, '店名') || '').trim();
    if (ownerById[storeId] === '老爸') return; // 只列我負責的店
    const storeName = String(gvizGet(row, colMap, '店名_中文') || storeId);
    const orderMidnight = localMidnightFromIso_(orderDateIso);
    const deliveryMidnight = findDeliveryVisitOnOrAfter_(deliveryVisitsByStore, storeId, orderMidnight);
    // 2026-12-03 planner「今天有出貨」補的唯讀欄位：borrowDate／totalAmount 本來就讀得到
    // （借出日期在上面本來就有算，總金額是訂單主檔既有欄位），只是之前沒吐給前端——這裡不碰
    // 任何寫入邏輯，單純多回傳兩個已經讀到的值。
    const borrowDateIso = rawDateToIso_(gvizGet(row, colMap, '借出日期'));
    const totalAmount = parseFloat(gvizGet(row, colMap, '總金額') || 0) || 0;
    if (deliveryMidnight) {
      const referenceMidnight = borrowDateIso ? localMidnightFromIso_(borrowDateIso) : deliveryMidnight;
      const daysSince = workdaysBetween_(referenceMidnight, todayMidnight);
      toDrawer.push({
        orderNo, storeId, storeName, orderDate: orderDateIso, totalAmount,
        deliveryVisitDate: isoOfMidnight_(deliveryMidnight),
        referenceDate: borrowDateIso || isoOfMidnight_(deliveryMidnight),
        referenceSource: borrowDateIso ? '借出日期' : '送貨拜訪日',
        borrowDate: borrowDateIso || null,
        daysSince, overdue: daysSince > 3,
      });
    } else {
      canMail.push({
        orderNo, storeId, storeName, orderDate: orderDateIso, totalAmount,
        deliveryVisitDate: null, referenceDate: null, referenceSource: null,
        borrowDate: borrowDateIso || null,
        daysSince: workdaysBetween_(orderMidnight, todayMidnight), overdue: false,
      });
    }
  });
  toDrawer.sort((a, b) => (b.daysSince ?? 0) - (a.daysSince ?? 0));
  canMail.sort((a, b) => a.orderDate.localeCompare(b.orderDate));
  // 2026-11-19 使用者審查發現：smartroute-tasks-sync 的 WorkerClient.js 讀的是舊版欄位
  // data.items（/api/red-slips?fresh=1），沒有 items 會被讀成空清單，可能誤清掉 Google Tasks
  // 裡的紅單任務——向下相容，items 合併 toDrawer/canMail，每筆欄位含舊版的
  // orderNo/storeId/storeName/orderDate/daysSince/overdue（外加新版多出來的欄位，不影響舊讀法），
  // 排序沿用舊版「daysSince 由大到小」。不要動 smartroute-tasks-sync 本身。
  const items = [...toDrawer, ...canMail].sort((a, b) => (b.daysSince ?? 0) - (a.daysSince ?? 0));
  return json({ ok: true, items, toDrawer, canMail, cutoverDate: RED_SLIP_CUTOVER_DATE_ });
}

// POST { orderNo, sheetName? }——sheetName 只允許 _TEST 測試分頁，不指定就一律代填正式分頁
// 真實名稱（ORDER_MASTER_FORMAL_SHEET_NAME_），不再靠 GAS 端「沒給 sheetName 就用第一個分頁」
// 這種位置性預設——2026-11-14 使用者要求 GAS 那邊改成只接受精確分頁名稱，Worker 這邊對應
// 一定要明確傳 sheetName，不能再省略給 GAS 自己猜。
// 2026-11-19：這支維持原樣（通用「標記歸還」），新增的 handleRedSlipAction 是另一組專用動作，
// 不是取代關係，兩支並存。
async function handleMarkOrderReturned(request, env, ctx) {
  const body = await request.json();
  const { orderNo, sheetName: sheetNameParam } = body;
  if (!orderNo) return json({ error: '缺少訂單編號' }, 400);
  if (sheetNameParam && sheetNameParam !== RED_SLIP_TEST_SHEET_NAME_) return json({ error: '不合法的 sheetName' }, 400);
  const sheetName = sheetNameParam || ORDER_MASTER_FORMAL_SHEET_NAME_;
  const res = await fetch(env.GAS_VISIT_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'markOrderReturned', orderNo, sheetName, token: env.PLANNER_API_TOKEN }),
    redirect: 'follow',
  });
  const data = await res.json();
  if (data.success) {
    await invalidateGvizCache_(env, env.SHEET_ORDER_MASTER, sheetNameParam || '');
    notifyTasksSync_(env, ctx, `SR:order:${orderNo}`);
  }
  return json({ ok: !!data.success, ...data });
}

// 2026-11-19 紅單流程重整：POST { orderNo, action: 'toDrawer'|'mailed', date?, sheetName?,
// visitSheetName? }。兩個動作完全照抄 AppSheet 訂單主檔既有 Action 的欄位寫法（使用者核准，見
// 回報裡的 AppSheet 規則讀取結果）：
//   toDrawer（照抄「標記借出」+「標記歸還」，不碰紅單實體狀態）：借出日期=送貨拜訪日（伺服端
//     重新算，不信任前端傳的日期）、歸還日期=今天。
//   mailed（照抄「寄郵局」）：貨運公司="郵局寄送"、借出日期=歸還日期=date（預設今天，不得晚於
//     今天，格式要是 YYYY-MM-DD）。
// 寫入前一定重新查一次這張訂單的「歸還日期」是否已有值（已有就拒絕，擋重複點擊）跟負責人是否是
// 老爸（是就拒絕），不信任前端傳來的任何判斷結果。
async function handleRedSlipAction(request, env, ctx) {
  const body = await request.json();
  const { orderNo, action, date: dateParam, sheetName: sheetNameParam, visitSheetName: visitSheetNameParam } = body;
  if (!orderNo) return json({ error: '缺少訂單編號' }, 400);
  if (action !== 'toDrawer' && action !== 'mailed') return json({ error: '不合法的 action' }, 400);
  if (sheetNameParam && sheetNameParam !== RED_SLIP_TEST_SHEET_NAME_) return json({ error: '不合法的 sheetName' }, 400);
  if (visitSheetNameParam && visitSheetNameParam !== VISIT_TEST_SHEET_NAME_) return json({ error: '不合法的 visitSheetName' }, 400);
  const sheetName = sheetNameParam || ORDER_MASTER_FORMAL_SHEET_NAME_;

  const { rows, colMap } = await fetchOrderMasterSheetRaw_(env, sheetName);
  const row = rows.find(r => String(gvizGet(r, colMap, '訂單編號') || '').trim() === String(orderNo).trim());
  if (!row) return json({ error: '找不到訂單：' + orderNo }, 404);
  if (gvizGet(row, colMap, '歸還日期')) return json({ error: '這張訂單已經有歸還日期，不能重複標記' }, 409);
  const storeId = String(gvizGet(row, colMap, '店名') || '').trim();
  const orderDateIso = rawDateToIso_(gvizGet(row, colMap, '訂單日期'));
  if (!orderDateIso) return json({ error: '這張訂單沒有訂單日期，無法判斷' }, 400);

  const pharmaciesRes = await handleGetPharmacies(null, env, ctx).then(r => r.json()).catch(() => ({ pharmacies: [] }));
  const pharmacies = pharmaciesRes.pharmacies || [];
  const pharmacy = pharmacies.find(p => p.id === storeId);
  if (pharmacy && pharmacy.owner === '老爸') return json({ error: '這是老爸負責的店，不開放這裡標記' }, 403);

  const today = todayIsoTaipei_();
  let gasAction, gasPayload;
  if (action === 'toDrawer') {
    const deliveryVisitsByStore = await fetchRedSlipDeliveryVisitsByStore_(env, ctx, visitSheetNameParam, pharmacies, true);
    const orderMidnight = localMidnightFromIso_(orderDateIso);
    const deliveryMidnight = findDeliveryVisitOnOrAfter_(deliveryVisitsByStore, storeId, orderMidnight);
    if (!deliveryMidnight) return json({ error: '找不到這家店在訂單日期之後的送貨／請款拜訪，無法標記待整理(抽屜)' }, 400);
    gasAction = 'redSlipToDrawer';
    gasPayload = { orderNo, sheetName, borrowDate: isoOfMidnight_(deliveryMidnight), returnDate: today };
  } else {
    const dateStr = dateParam || today;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return json({ error: '日期格式錯誤，要是 YYYY-MM-DD' }, 400);
    if (dateStr > today) return json({ error: '不能選未來日期' }, 400);
    gasAction = 'redSlipMailed';
    gasPayload = { orderNo, sheetName, date: dateStr };
  }

  const res = await fetch(env.GAS_VISIT_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: gasAction, ...gasPayload, token: env.PLANNER_API_TOKEN }),
    redirect: 'follow',
  });
  const data = await res.json();
  if (data.success) {
    await invalidateGvizCache_(env, env.SHEET_ORDER_MASTER, sheetNameParam || '');
    notifyTasksSync_(env, ctx, `SR:order:${orderNo}`);
  }
  return json({ ok: !!data.success, ...data });
}

// ============================================================
// 階段3 昨日頁 A(a)：收款單「現金交付、還沒交給老爸」清單。
// 2026-11-14 使用者確認正式資料後定案的判斷條件（不是只認「解繳狀態＝待繳回」字面值）：
//   收款方式="現金交付" AND 解繳狀態∈{空白,"待繳回"} AND 收款日期不是空白且 >= COLLECTION_CUTOVER_DATE_
// 原因：使用者的 AppSheet 實際流程是收款當下就選好收款方式，現金的話狀態留"待繳回"，
// 之後用 AppSheet 既有的「交給爸爸」按鈕結案（這支 worker 的 markCollectionHandedToDad
// 寫的是同一個欄位，兩邊並存不衝突）——正式表現在之所以 0 筆"待繳回"，是因為現有88筆都已
// 經處理完，不是這個狀態值沒人用。空白視為「還沒處理」一起算進來，是因為舊資料裡"解繳狀態"
// 欄本身沒有 Initial Value（AppSheet 新增列時這欄預設就是空白，不會自動帶"待繳回"）。
// 收款日期空白的現金收款不靜默排除——計入 missingDateCount，昨日頁要顯示提醒請業務補填，
// 跟"起算日之前的舊單直接不顯示"是兩件不同的事，不能混在一起用同一個數字。
// 收款單文件第19點記過的歷史髒資料：有些列「解繳狀態」被寫進不合法的 Enum 值
// "請選擇收款方式"（手機端舊 bug 留下的），讀到這種值要忽略、不當成待處理也不當機，
// 並把忽略筆數算進 ignoredInvalidCount 讓使用者知道有多少筆髒資料還沒清。
// ============================================================
const COLLECTION_TEST_SHEET_NAME_ = '收款單_TEST';
// 2026-11-14 下載 xlsx 解析 workbook.xml 查證的正式分頁真實名稱（跟 gas-backend/DadHandoffActions.js
// 的 COLLECTION_FORMAL_SHEET_NAME 要完全一致，GAS 那邊現在用分頁名稱精確查找，不接受空白）。
const COLLECTION_FORMAL_SHEET_NAME_ = '收款單';
const COLLECTION_VALID_STATUS_ = ['待繳回', '已交給爸爸', '不需經手'];
const COLLECTION_PENDING_STATUS_ = ['', '待繳回']; // 空白跟"待繳回"都算「還沒交給老爸」
const COLLECTION_CUTOVER_DATE_ = '2026-11-14'; // 跟紅單抽屜的 RED_SLIP_CUTOVER_DATE_ 比照，部署前請確認/改成實際上線那天

async function handleCollectionPending(request, env, ctx) {
  if (!env.SHEET_COLLECTION) {
    return json({ error: '收款單試算表ID還沒設定（env.SHEET_COLLECTION），這個功能還不能用', items: [], ignoredInvalidCount: 0, missingDateCount: 0 }, 501);
  }
  const url = new URL(request.url);
  const sheetNameParam = url.searchParams.get('sheetName');
  if (sheetNameParam && sheetNameParam !== COLLECTION_TEST_SHEET_NAME_) return json({ error: '不合法的 sheetName' }, 400);

  // 2026-11-15 Tasks 同步完整比對帶 ?fresh=1：收款單直接抓 gviz 不寫回 KV；店名對照改走
  // readPharmacyNameMapNoWrite_()（只讀 KV 既有快取、過期也不觸發背景重寫），整條路徑 KV 寫入為 0。
  const fresh = url.searchParams.get('fresh') === '1';
  const [{ rows, colMap }, nameById] = await Promise.all([
    fresh
      ? fetchGvizSheetRaw_(env.SHEET_COLLECTION, sheetNameParam || null)
      : fetchGvizSheet(env.SHEET_COLLECTION, sheetNameParam || null, env, ctx),
    fresh
      ? readPharmacyNameMapNoWrite_(env)
      : handleGetPharmacies(null, env, ctx).then(r => r.json()).then(res => {
          const m = {}; (res.pharmacies || []).forEach(p => { m[p.id] = p.name; }); return m;
        }),
  ]);

  let ignoredInvalidCount = 0;
  let missingDateCount = 0;
  const items = [];
  rows.forEach(row => {
    const id = String(gvizGet(row, colMap, '收款單號') || '').trim();
    if (!id) return;
    const status = String(gvizGet(row, colMap, '解繳狀態') || '').trim();
    if (status && COLLECTION_VALID_STATUS_.indexOf(status) < 0) { ignoredInvalidCount++; return; }
    if (COLLECTION_PENDING_STATUS_.indexOf(status) < 0) return;
    const method = String(gvizGet(row, colMap, '收款方式') || '').trim();
    if (method !== '現金交付') return;
    const collectionDate = rawDateToIso_(gvizGet(row, colMap, '收款日期'));
    if (!collectionDate) { missingDateCount++; return; }
    if (collectionDate < COLLECTION_CUTOVER_DATE_) return;
    const storeId = String(gvizGet(row, colMap, '店名') || '').trim();
    items.push({
      id, storeId, storeName: nameById[storeId] || storeId,
      amount: parseFloat(gvizGet(row, colMap, '實收金額')) || 0,
      collectionDate,
      note: String(gvizGet(row, colMap, '備註') || ''),
    });
  });
  return json({ ok: true, items, ignoredInvalidCount, missingDateCount });
}

// POST { collectionId, sheetName? }——跟 handleMarkOrderReturned 同一個模式：sheetName 只允許
// COLLECTION_TEST_SHEET_NAME_，不給就代填正式分頁真實名稱（COLLECTION_FORMAL_SHEET_NAME_），
// 一定要明確傳給 GAS，不能再靠 GAS 端「沒給就用第一個分頁」。
async function handleMarkCollectionHandedToDad(request, env, ctx) {
  if (!env.SHEET_COLLECTION) return json({ error: '收款單試算表ID還沒設定（env.SHEET_COLLECTION）' }, 501);
  const body = await request.json();
  const { collectionId, sheetName: sheetNameParam } = body;
  if (!collectionId) return json({ error: '缺少收款單號' }, 400);
  if (sheetNameParam && sheetNameParam !== COLLECTION_TEST_SHEET_NAME_) return json({ error: '不合法的 sheetName' }, 400);
  const sheetName = sheetNameParam || COLLECTION_FORMAL_SHEET_NAME_;
  const res = await fetch(env.GAS_VISIT_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'markCollectionHandedToDad', collectionId, sheetName, token: env.PLANNER_API_TOKEN }),
    redirect: 'follow',
  });
  const data = await res.json();
  if (data.success) {
    await invalidateGvizCache_(env, env.SHEET_COLLECTION, sheetNameParam || '');
    notifyTasksSync_(env, ctx, `SR:collection:${collectionId}`);
  }
  return json({ ok: !!data.success, ...data });
}

// ============================================================
// Google Tasks 雙向同步（2026-11-15，GAS 專案 smartroute-tasks-sync）
// 這支 Worker 只做兩件事：(1) 三種勾選寫入成功後背景通知 GAS 把對應 Task 標完成；
// (2) 昨日頁要顯示「小工具上次同步」時代問 GAS 的 status。兩件事都不碰 KV。
// 需要兩個 wrangler secret：TASKS_SYNC_URL（GAS web app /exec 網址）、TASKS_SYNC_TOKEN。
// 沒設定就整組靜默略過，不影響任何既有功能。
// ============================================================
function notifyTasksSync_(env, ctx, marker) {
  if (!env || !env.TASKS_SYNC_URL || !env.TASKS_SYNC_TOKEN || !ctx || !ctx.waitUntil) return;
  const p = fetch(env.TASKS_SYNC_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'complete', token: env.TASKS_SYNC_TOKEN, marker }),
    redirect: 'follow',
    signal: AbortSignal.timeout(20000),
  })
    .then(r => r.text())
    .then(t => console.log('tasks-sync 通知完成', marker, t.slice(0, 200)))
    .catch(e => console.warn('tasks-sync 通知失敗（定時比對會補）', marker, e && e.message || e));
  ctx.waitUntil(p);
}

// 收款單 fresh=1 路徑用：店名對照只讀 KV 既有的藥局快取，不經 swrFetch_（過期也不觸發背景重寫）；
// KV 裡沒有才直接抓一次 gviz，同樣不寫回。店名變動極少，拿到稍舊的對照表不影響。
async function readPharmacyNameMapNoWrite_(env) {
  const sheetName = '新客戶資料表_AppSheet';
  let data = null;
  if (env.TODOS_KV) {
    const cached = await env.TODOS_KV.get(`gviz:${env.SHEET_PHARMACY}:${sheetName}`, 'json').catch(() => null);
    if (cached && cached.data && cached.data.rows) data = cached.data;
  }
  if (!data) data = await fetchGvizSheetRaw_(env.SHEET_PHARMACY, sheetName);
  const m = {};
  data.rows.forEach(row => {
    const id = String(gvizGet(row, data.colMap, 'Customer_ID') || '').trim();
    if (id) m[id] = String(gvizGet(row, data.colMap, '店名') || id);
  });
  return m;
}

const TASKS_SYNC_STATUS_CACHE_URL_ = 'https://tasks-sync-status.internal/status';
async function handleTasksSyncStatus(request, env, ctx) {
  if (!env.TASKS_SYNC_URL || !env.TASKS_SYNC_TOKEN) {
    return json({ ok: false, configured: false, error: 'Tasks 同步尚未設定（缺 TASKS_SYNC_URL／TASKS_SYNC_TOKEN）' });
  }
  // Cache API 60 秒（不是 KV）：避免每次開昨日頁都打一次 GAS。wrangler dev 本機也支援 caches.default。
  const cache = (typeof caches !== 'undefined' && caches.default) ? caches.default : null;
  const cacheReq = new Request(TASKS_SYNC_STATUS_CACHE_URL_);
  if (cache) {
    const hit = await cache.match(cacheReq).catch(() => null);
    if (hit) return hit;
  }
  let payload;
  try {
    const u = new URL(env.TASKS_SYNC_URL);
    u.searchParams.set('action', 'status');
    u.searchParams.set('token', env.TASKS_SYNC_TOKEN);
    const r = await fetch(u.toString(), { redirect: 'follow', signal: AbortSignal.timeout(3000) });
    const text = await r.text();
    const data = JSON.parse(text);
    payload = { ok: true, configured: true, ...data, fetchedAt: new Date().toISOString() };
  } catch (e) {
    payload = { ok: false, configured: true, error: '讀不到同步狀態：' + (e && e.message || e), fetchedAt: new Date().toISOString() };
  }
  const res = new Response(JSON.stringify(payload, null, 2), {
    status: 200,
    headers: { ...CORS_HEADERS, 'Cache-Control': 'public, max-age=60' },
  });
  if (cache && ctx && ctx.waitUntil) ctx.waitUntil(cache.put(cacheReq, res.clone()).catch(() => {}));
  return res;
}

// ============================================================
// Phase 2：A8 藥局檔案抽屜 — 單店全部資料
// 分級/寄賣/簽約那一段直接複用 /api/plan 的同一組函數跟同一套資料來源，保證兩邊看到的數字一致；
// 不是另外寫一套算法。代價是跟 /api/plan 一樣要整批撈訂單/退貨/合約資料，但這是給抽屜用的低頻端點，不是列表。
// ============================================================
async function handleStoreDetail(request, env, ctx) {
  const url = new URL(request.url);
  const id = url.searchParams.get('id');
  if (!id) return json({ error: '缺少 id' }, 400);
  const planDate = new Date();

  const [pharmaciesRes, visitsRes, screeningRows, followupRows, ruleRows, orderData, returnOrderData, contractData] = await Promise.all([
    handleGetPharmacies(null, env, ctx).then(r => r.json()),
    handleVisitsSummary(env, ctx).then(r => r.json()),
    env.SCREENING_API_TOKEN
      ? fetchScreeningRows_(env, ctx)
      : Promise.resolve([]),
    env.SHEET_PLANNER ? fetchGvizRows(env.SHEET_PLANNER, '待追蹤', env, ctx) : Promise.resolve([]),
    env.SHEET_PLANNER ? fetchGvizRows(env.SHEET_PLANNER, '店家規則', env, ctx) : Promise.resolve([]),
    env.SHEET_ORDER_MASTER ? fetchOrderMasterRows(env, ctx) : Promise.resolve({ rows: [], colMap: {} }),
    fetchGvizSheet(env.SHEET_RETURN_ORDER, null, env, ctx),
    env.SHEET_CONTRACT
      ? fetchGvizSheet(env.SHEET_CONTRACT, '客戶合約', env, ctx).catch(() => ({ rows: [], colMap: {}, fetchError: true }))
      : Promise.resolve({ rows: [], colMap: {} }),
  ]);

  const allPharmacies = pharmaciesRes.pharmacies || [];
  const pharmacy = allPharmacies.find(p => p.id === id);
  const screeningRow = screeningRows.find(r => r.id === id);
  if (!pharmacy && !screeningRow) return json({ error: `找不到店家：${id}` }, 404);

  const myRules = ruleRows
    .filter(r => r.get('店家代號') === id)
    .map(r => ({
      ruleId: r.get('規則ID'), ruleType: r.get('規則類型'), weekdays: r.get('星期'), monthDays: r.get('每月日期'),
      timeFrom: r.get('時段起'), timeTo: r.get('時段迄'), note: r.get('說明'), action: r.get('排程處理'),
      source: r.get('來源'), status: r.get('狀態') || '有效',
    }))
    .filter(r => r.status === '有效');

  const myFollowups = followupRows
    .filter(f => f.get('店家代號') === id)
    .map(f => ({
      followupId: f.get('待追蹤ID'), item: f.get('事項'), who: f.get('誰交代') || '我',
      deadlineType: f.get('期限類型') || '下次經過', deadline: f.get('期限') || null,
      status: f.get('狀態') || '未完成',
    }))
    .filter(f => f.status === '未完成');

  // 老爸/新竹/不拜訪/死客戶：不列入分級，前端看 tiering===null 顯示「不列入分級」說明，不要自己再跑一次判斷
  let tiering = null;
  if (pharmacy && isEligibleForTiering_(pharmacy)) {
    const eligible = allPharmacies.filter(isEligibleForTiering_);
    const statsById = buildOrderStatsById_(orderData.rows, orderData.colMap, returnOrderData.rows, returnOrderData.colMap, eligible, planDate);
    const p70AvgMonthly = avgMonthlyPercentile_(statsById, 0.70);
    const medianAvgMonthly = avgMonthlyPercentile_(statsById, 0.50);
    const stat = statsById[id];
    const { tier, intervalDays, alert } = classifyTierAndAlert_(stat, p70AvgMonthly, medianAvgMonthly);
    const avgMonthly = stat.hasOrders ? stat.avgMonthly : 0;
    const visitMap = visitsRes.summary || {};
    const visitDate = (visitMap[id] || {}).lastDate || '';
    const orderDate = stat.hasOrders ? stat.lastOrderDate : '';
    const lastContactDate = laterDateOrNull_(visitDate, orderDate);
    const daysSince = lastContactDate ? daysBetween(lastContactDate, planDate) : null;
    // 2026-11-16 使用者要求：從沒拜訪紀錄的店，到店頁不該顯示「已N天未訪」（那個N其實是算最近一次
    // 叫貨的天數，不是真的沒人去過N天），改標成「從未拜訪」。沿用 handleRecommendToday 已經在用的
    // neverVisited 命名慣例（見該函式 v.visitCount 那段），這裡用 visitMap[id] 有沒有值來判斷。
    const neverVisited = !visitDate;
    const rawRatio = daysSince === null ? 1.0 : daysSince / intervalDays;
    const ratioCapForTier = PLANNER_CONFIG.tierRatioCap[tier];
    const ratio = ratioCapForTier ? Math.min(rawRatio, ratioCapForTier) : rawRatio;

    let contractAmount, isContracted = false;
    contractData.rows.forEach(row => {
      const cid = String(row.c[contractData.colMap['Customer_ID']]?.v || '').trim();
      if (cid !== id) return;
      const status = String(row.c[contractData.colMap['合約狀態']]?.v || '').trim();
      if (status === '終止') return;
      isContracted = true;
      contractAmount = parseFloat(row.c[contractData.colMap['切口金額']]?.v || 0) || 0;
    });
    let consignment = { allTotal: 0, staleCount: 0, staleMaxMonths: 0, staleTotal: 0 };
    orderData.rows.forEach(row => {
      const status = String(row.c[orderData.colMap['紅單實體狀態']]?.v || '').trim();
      if (status !== '寄賣中(資料夾)') return;
      if (String(row.c[orderData.colMap['店名']]?.v || '').trim() !== id) return;
      const d = parseGvizDate(row.c[orderData.colMap['訂單日期']]?.v || '');
      if (!d) return;
      const orderDateObj = new Date(String(d).replace(/\//g, '-'));
      if (isNaN(orderDateObj)) return;
      const amount = parseFloat(row.c[orderData.colMap['總金額']]?.v || 0) || 0;
      const monthsSince = monthsSinceJs(orderDateObj, planDate);
      consignment.allTotal += amount;
      // 2026-11-02：這家店有自己的「請款規則」（例如 C014 來福「隔月5號請款，不走寄賣7個月」）
      // 就不計入 staleXxx——跟 buildConsignmentByStore_（/api/plan、/api/week 共用）同一條件，
      // A8 藥局檔案抽屜這份是第三份複製（單店查詢，結構跟那邊的全店字典不同，沒有直接共用），
      // 但判斷條件要保持一致，不然這裡跟 A1/A5 看到的「該不該整理」會互相矛盾。
      if (monthsSince >= PLANNER_CONFIG.consignmentCleanupMonths && !hasActiveBillingRule_(ruleRows, id)) {
        consignment.staleCount += 1;
        consignment.staleTotal += amount;
        consignment.staleMaxMonths = Math.max(consignment.staleMaxMonths, monthsSince);
      }
    });
    let consignmentText = '';
    if (isContracted) {
      if (consignment.allTotal >= contractAmount * PLANNER_CONFIG.consignmentReconcileMultiplier) {
        consignmentText = `該對帳：寄賣中 $${Math.round(consignment.allTotal).toLocaleString()} / 切口 $${Math.round(contractAmount).toLocaleString()}`;
      }
    } else if (consignment.staleCount > 0) {
      consignmentText = `寄賣${consignment.staleCount}張待整理，最久${consignment.staleMaxMonths}個月，共 $${Math.round(consignment.staleTotal).toLocaleString()}`;
    }

    tiering = {
      tier, intervalDays, alert, avgMonthly, daysSince, neverVisited,
      ratio: Math.round(ratio * 100) / 100, rawRatio: Math.round(rawRatio * 100) / 100,
      isContracted, contractAmount: isContracted ? contractAmount : null,
      consignmentAllTotal: Math.round(consignment.allTotal), consignmentStaleCount: consignment.staleCount,
      consignmentStaleMaxMonths: consignment.staleMaxMonths, consignmentStaleTotal: Math.round(consignment.staleTotal),
      consignmentText,
      ruleStatus: evalRuleStatus(ruleRows, id, planDate),
    };
  }

  const excludeReason = pharmacy && !tiering
    ? (pharmacy.deadReason ? '死客戶' : pharmacy.owner === '老爸' ? '老爸客戶' : PLANNER_CONFIG.excludedCities.indexOf(pharmacy.city) >= 0 ? '新竹地區' : pharmacy.status === '不拜訪' ? '標記不拜訪' : null)
    : null;

  // 2026-10-28：A8 進貨長條圖原本讀「出貨明細」(SHEET_ORDER，透過店名_備份比對，/pharmacy-profile 用的那份)，
  // 跟評分(/api/plan 的月均叫貨、這裡的 tiering)讀的「訂單主檔」(SHEET_ORDER_MASTER，透過店名欄位比對)是
  // 兩張完全不同的表——出貨明細是逐品項的出貨紀錄，訂單主檔是整張訂單的金額+寄賣狀態追蹤，兩邊店家名單、
  // 日期完整度都不保證一致（C133 永佳健保藥局 2026/6/18 那筆 $32,270，評分讀得到，出貨明細那邊卻讀不到）。
  // 長條圖改成直接用這裡已經撈好的 orderData/returnOrderData（跟 tiering 同一份資料、同一個 planDate），
  // 淨額＝叫貨−退貨，邏輯照抄 buildOrderStatsById_ 的做法，不是另外發明一套。
  const monthlyNet = {};
  if (pharmacy) {
    const yearAgo = new Date(planDate); yearAgo.setMonth(yearAgo.getMonth() - 11); yearAgo.setDate(1);
    for (let i = 0; i < 12; i++) {
      const dt = new Date(yearAgo.getFullYear(), yearAgo.getMonth() + i, 1);
      monthlyNet[`${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`] = 0;
    }
    orderData.rows.forEach(row => {
      if (String(row.c[orderData.colMap['店名']]?.v || '').trim() !== id) return;
      const d = parseGvizDate(row.c[orderData.colMap['訂單日期']]?.v || '');
      if (!d) return;
      const dateObj = new Date(String(d).replace(/\//g, '-'));
      if (isNaN(dateObj)) return;
      const key = `${dateObj.getFullYear()}-${String(dateObj.getMonth() + 1).padStart(2, '0')}`;
      if (!(key in monthlyNet)) return;
      monthlyNet[key] += parseFloat(row.c[orderData.colMap['總金額']]?.v || 0) || 0;
    });
    returnOrderData.rows.forEach(row => {
      if (String(row.c[returnOrderData.colMap['店名']]?.v || '').trim() !== id) return;
      const d = parseGvizDate(row.c[returnOrderData.colMap['退貨日期']]?.v || '');
      if (!d) return;
      const dateObj = new Date(String(d).replace(/\//g, '-'));
      if (isNaN(dateObj)) return;
      const key = `${dateObj.getFullYear()}-${String(dateObj.getMonth() + 1).padStart(2, '0')}`;
      if (!(key in monthlyNet)) return;
      monthlyNet[key] -= parseFloat(row.c[returnOrderData.colMap['退貨金額']]?.v || 0) || 0;
    });
  }
  const monthlyOrders = Object.keys(monthlyNet).sort().map(key => ({ key, total: Math.round(monthlyNet[key]) }));

  return json({
    ok: true,
    id,
    name: pharmacy ? pharmacy.name : (screeningRow ? screeningRow.name : id),
    type: pharmacy ? 'customer' : 'new-store',
    stage: pharmacy ? '正式客戶' : (screeningRow ? screeningRow.stage : null),
    // 2026-11-05：新店（screeningRow）原本 address/city/district 全部回 null——這幾欄客戶表
    // 沒有才對，但篩選分頁本來就有同名欄位（new-pharmacy-screening/apps-script/Code.gs 的
    // FIELD 對照：address/city/district），正式客戶優先，沒有正式客戶資料才退回篩選分頁的值。
    // 篩選分頁沒有電話欄位（COLS 裡沒有「電話」），phone 維持只讀客戶表，新店永遠是 null，
    // 不是漏填，是資料來源真的沒有這欄。
    address: pharmacy ? pharmacy.address : (screeningRow ? screeningRow.address : null),
    city: pharmacy ? pharmacy.city : (screeningRow ? screeningRow.city : null),
    district: pharmacy ? pharmacy.district : (screeningRow ? screeningRow.district : null),
    greeting: pharmacy ? pharmacy.greeting : null,
    pharmacist: pharmacy ? pharmacy.pharmacist : null,
    chatTopics: pharmacy ? pharmacy.chatTopics : null,
    background: pharmacy ? pharmacy.background : null,
    profileNote: pharmacy ? pharmacy.profileNote : null,
    phone: pharmacy ? pharmacy.phone : null,
    isDadStore: pharmacy ? pharmacy.owner === '老爸' : false,
    excludeReason,
    tiering,
    monthlyOrders,
    rules: myRules,
    followups: myFollowups,
    // 篩選器裡對拜訪有用的欄位，原始值直接帶過去，「沒有值要不要顯示」交給前端判斷（store-drawer.js
    // 的「篩選資料」區塊）——這裡不先篩，保持 Worker 端單純轉資料，顯示規則別分散兩邊各寫一次。
    screening: screeningRow ? {
      setup: screeningRow.setup || null,         // 設立日期
      front: screeningRow.front,                 // 門前藥局（boolean）
      chain: screeningRow.chain,                 // 連鎖藥局（boolean）
      wrong: screeningRow.wrong,                 // 名單有誤（boolean）
      note: screeningRow.note || null,           // 備註
      stageDate: screeningRow.stageDate || null,  // 進入目前階段的日期
      flags: screeningRow.flags || null,         // 系統提醒（例如換負責人、地址同既有客戶）
    } : null,
  });
}

// 店家規則：新增/修改都轉送 GAS（gas-backend 的 addRule/updateRule action）
// 2026-10-28：addRule/updateRule/deleteRule 這幾個 action GAS 那邊現在要求帶 token，密鑰從
// wrangler secret（env.PLANNER_API_TOKEN）讀，由 Worker 代填——planner.html／store-drawer.js
// 只打這支 Worker 端點，永遠不會看到密鑰，也不會直接打 GAS。`{ ...body, action, token }`
// 故意把 action/token 放在展開之後，就算前端自己塞了同名欄位也會被這裡蓋掉，不是前端說了算。
// ============================================================
// A2 店家規則管理頁：全部店家＋全部規則（含店名），左側清單／右側規則卡只讀這一支就夠
// 2026-10-31：店家清單排除「停用」(死客戶) 跟新竹縣市，但保留「負責人=老爸」的店——老爸的店有固定
// 提醒規則（送貨還帳單、請款交錢），跟 isEligibleForTiering_（評分用，老爸也排除）不是同一條規則，
// 不能直接共用那個函式，這裡另外寫一個比較窄的排除條件（使用者 2026-10-31 明確要求保留老爸）。
// 2026-11-01 補：「不拜訪」特別通路（例：C135政治大學選舉研究中心）優先於「老爸保留」排除——
// 不拜訪的店就算負責人是老爸也不留在 A2；負責人是老爸、但狀態不是不拜訪的店照舊保留。這條判斷
// 跟 isEligibleForTiering_ 共用 isMarkedDoNotVisit_()，不是另外寫一次。
// ============================================================
function visibleForRuleManagement_(p) {
  if (p.deadReason) return false;
  if (isMarkedDoNotVisit_(p)) return false;
  if (PLANNER_CONFIG.excludedCities.indexOf(p.city) >= 0) return false;
  return true;
}

async function handleListPlannerRules(env, ctx) {
  const [pharmaciesRes, ruleRows] = await Promise.all([
    handleGetPharmacies(null, env, ctx).then(r => r.json()),
    env.SHEET_PLANNER ? fetchGvizRows(env.SHEET_PLANNER, '店家規則', env, ctx) : Promise.resolve([]),
  ]);

  const allPharmacies = (pharmaciesRes.pharmacies || []).filter(visibleForRuleManagement_);
  const nameById = {}; allPharmacies.forEach(p => { nameById[p.id] = p.name; });

  const rules = ruleRows
    .filter(r => nameById[r.get('店家代號')]) // 排除掉的店（停用/新竹）連帶不顯示它的規則
    .map(r => ({
      ruleId: r.get('規則ID'), storeId: r.get('店家代號'), storeName: nameById[r.get('店家代號')],
      ruleType: r.get('規則類型'), weekdays: r.get('星期'), monthDays: r.get('每月日期'),
      timeFrom: r.get('時段起'), timeTo: r.get('時段迄'), note: r.get('說明'),
      action: r.get('排程處理'), source: r.get('來源'), status: r.get('狀態') || '有效',
      createdDate: r.get('建立日期') || null,
    }));

  // 「有規則」篩選只算「有效」規則——停用的規則不代表這家店現在真的有規則在影響排程
  const ruleCountByStore = {};
  rules.forEach(r => { if (r.status === '有效') ruleCountByStore[r.storeId] = (ruleCountByStore[r.storeId] || 0) + 1; });

  // 2026-11-01：加 city/district 給 A2 左側清單的「市→區」分組用（store-rules.html），正規化
  // （臺→台）交給前端 planner-shared.js 的 groupStoresByRegion() 做，這裡維持原始欄位值。
  const stores = allPharmacies.map(p => ({ id: p.id, name: p.name, ruleCount: ruleCountByStore[p.id] || 0, city: p.city, district: p.district }));

  return json({ ok: true, stores, rules });
}

// ============================================================
// A3 待追蹤管理頁：全部待追蹤（不分規劃日），含店名解析、距上次接觸、對排程的影響
// 2026-10-31：「對排程的影響」刻意不發明新公式——忠實呈現 handlePlannerPlan 已經在用的兩套既有機制的
// 文字版（使用者確認過方向）：
//   新店開發：scoreFollowups 的逐筆期限分級點數（加總/封頂之前的中間值，不是另一套公式）
//   正式客戶：沒有逐筆分數，只有「整店 ×followupMultiplier」或「已到期，列入今天」兩種狀態文字
// ============================================================
function resolveFollowupStore_(storeId, pharmacyById, screeningById) {
  const p = pharmacyById[storeId];
  if (p) return { storeName: p.name, storeType: 'customer' };
  const s = screeningById[storeId];
  if (s) return { storeName: s.name, storeType: 'new-store' };
  return { storeName: storeId, storeType: 'unknown' };
}

function followupImpactText_(storeType, deadlineType, deadline, now) {
  if (storeType === 'new-store') {
    if ((deadlineType || '下次經過') === '下次經過') {
      return `+${PLANNER_CONFIG.followupScore.nextVisit}（下次經過）`;
    }
    const daysUntil = deadline ? -daysBetween(deadline, now) : null;
    if (daysUntil === null) return `+${PLANNER_CONFIG.followupScore.dueLater}（期限缺資料）`;
    if (daysUntil <= 3) return `+${PLANNER_CONFIG.followupScore.dueWithin3Days}（剩${daysUntil}天${daysUntil < 0 ? '，已逾期' : ''}）`;
    if (daysUntil <= 7) return `+${PLANNER_CONFIG.followupScore.dueWithin7Days}（剩${daysUntil}天）`;
    return `+${PLANNER_CONFIG.followupScore.dueLater}（剩${daysUntil}天）`;
  }
  // 正式客戶（含找不到店家類型時一併保守用這套）：沒有逐筆分數，只有到期/未到期兩種狀態
  if ((deadlineType || '下次經過') === '指定日期前' && deadline) {
    const daysUntil = -daysBetween(deadline, now);
    if (daysUntil <= 0) return '已到期，列入今天';
  }
  return `整店 ×${PLANNER_CONFIG.followupMultiplier}`;
}

async function handleListPlannerFollowups(env, ctx) {
  const now = new Date();
  const cacheMeta = { oldest: Infinity };
  const [pharmaciesRes, visitsRes, screeningRows, followupRows, orderData, returnOrderData] = await Promise.all([
    handleGetPharmacies(null, env, ctx, cacheMeta).then(r => r.json()),
    handleVisitsSummary(env, ctx, cacheMeta).then(r => r.json()),
    env.SCREENING_API_TOKEN
      ? fetchScreeningRows_(env, ctx, cacheMeta)
      : Promise.resolve([]),
    env.SHEET_PLANNER ? fetchGvizRows(env.SHEET_PLANNER, '待追蹤', env, ctx, cacheMeta) : Promise.resolve([]),
    env.SHEET_ORDER_MASTER ? fetchOrderMasterRows(env, ctx, cacheMeta) : Promise.resolve({ rows: [], colMap: {} }),
    fetchGvizSheet(env.SHEET_RETURN_ORDER, null, env, ctx, cacheMeta),
  ]);

  const allPharmacies = pharmaciesRes.pharmacies || [];
  const pharmacyById = {}; allPharmacies.forEach(p => { pharmacyById[p.id] = p; });
  const screeningById = {}; screeningRows.forEach(r => { screeningById[r.id] = r; });
  const visitMap = visitsRes.summary || {};

  // 「距上次接觸」要適用所有有待追蹤的店，不只 isEligibleForTiering_ 篩過的子集——
  // 老爸/新竹/死客戶/不拜訪的店一樣可能掛著待追蹤事項，所以這裡傳全部客戶去建統計，不是 eligible 子集。
  const statsById = buildOrderStatsById_(orderData.rows, orderData.colMap, returnOrderData.rows, returnOrderData.colMap, allPharmacies, now);

  const followups = followupRows.map(f => {
    const storeId = f.get('店家代號');
    const { storeName, storeType } = resolveFollowupStore_(storeId, pharmacyById, screeningById);
    const status = f.get('狀態') || '未完成';
    const deadlineType = f.get('期限類型') || '下次經過';
    const deadline = f.get('期限') || null;
    const visitDate = (visitMap[storeId] || {}).lastDate || '';
    const orderDate = (statsById[storeId] && statsById[storeId].hasOrders) ? statsById[storeId].lastOrderDate : '';
    const lastContactDate = laterDateOrNull_(visitDate, orderDate);
    return {
      followupId: f.get('待追蹤ID'), storeId, storeName, storeType,
      item: f.get('事項'), who: f.get('誰交代') || '我',
      deadlineType, deadline,
      createdDate: f.get('建立日期') || null,
      status,
      resolvedDate: f.get('完成日期') || null,
      resolvedFrom: f.get('完成來源') || null,
      lastContactDate: lastContactDate || null,
      daysSinceLastContact: lastContactDate ? daysBetween(lastContactDate, now) : null,
      impact: status === '未完成' ? followupImpactText_(storeType, deadlineType, deadline, now) : '—',
    };
  });

  // 隨手新增的店名搜尋清單：正式客戶全部（含老爸/新竹/不拜訪，跟 A1 手動加入同一個精神——
  // 管理頁不該讓這些店連「加一筆待追蹤」都做不到）＋開發中的新店（階段不是「放棄」「轉正式」的）。
  const addableStores = [
    ...allPharmacies.map(p => ({ id: p.id, name: p.name, type: 'customer' })),
    ...screeningRows.filter(r => r.stage && r.stage !== '放棄' && r.stage !== '轉正式')
      .map(r => ({ id: r.id, name: r.name, type: 'new-store' })),
  ];

  return json({
    ok: true,
    followups,
    addableStores,
    badges: { followupsDueSoon: computeFollowupsDueSoonBadge_(followupRows) },
    cachedAt: cacheMetaCachedAt_(cacheMeta),
  });
}

async function handlePlannerRules(request, env) {
  const body = await request.json();
  const action = body.delete ? 'deleteRule' : (body.ruleId ? 'updateRule' : 'addRule');
  const res = await fetch(env.GAS_VISIT_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, action, token: env.PLANNER_API_TOKEN }),
    redirect: 'follow',
  });
  const data = await res.json();
  // 寫成功才清「店家規則」的 gviz 快取（2026-11-03 加的 TTL 60秒讀取快取，見 fetchGvizRows），
  // 不然使用者剛改完規則，60秒內還會看到舊的。
  if (data.success) await invalidateGvizCache_(env, env.SHEET_PLANNER, '店家規則');
  return json({ ok: !!data.success, ...data });
}

// 待追蹤：新增/結案/刪除/修改都轉送 GAS（gas-backend 的 addFollowup/resolveFollowup/deleteFollowup/
// updateFollowup action），token 代填的理由同上。
// 2026-10-31：A3「編輯」用明確的 body.action === 'update'（不是用 followupId 存在與否去推斷，
// 跟 handlePlannerRules 的 ruleId 推斷寫法不一樣——使用者要求這裡要明確，避免未來改欄位時推斷邏輯誤判）。
async function handlePlannerFollowups(request, env, ctx) {
  const body = await request.json();
  const action = body.delete ? 'deleteFollowup'
    : body.resolve ? 'resolveFollowup'
    : body.action === 'update' ? 'updateFollowup'
    : 'addFollowup';
  const res = await fetch(env.GAS_VISIT_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, action, token: env.PLANNER_API_TOKEN }),
    redirect: 'follow',
  });
  const data = await res.json();
  // 寫成功才清「待追蹤」的 gviz 快取（同上，weekly.html 拖放指派到某天之後會立刻重新 GET
  // /api/followups，不清快取會讓使用者以為拖放沒生效）。
  if (data.success) await invalidateGvizCache_(env, env.SHEET_PLANNER, '待追蹤');

  // 2026-11-04：gas-backend 的 addFollowup 偵測到「同店同事項已有未完成待追蹤」時（3e98a30）
  // 只回傳既有那一筆的 followupId（duplicate:true），這次請求帶的 deadline/deadlineType/who
  // 整個被忽略——如果使用者其實是想改期限/改負責人（不是單純連點造成的重複），畫面會跟平常新增
  // 成功顯示一樣的提示，但設定完全沒套用，使用者不會發現。這裡補一層：讀出既有那一筆目前的
  // deadline/deadlineType/who，跟這次請求的值比對，不同就代呼叫 updateFollowup 把既有那一筆改成
  // 這次的值，再把前後差異回傳給前端，讓前端能分「已改期限」／「設定沒變，沒有重複新增」兩種情況
  // 分別提示（見 followups.html/weekly.html/funnel.html 的 handleFollowupDedupToast_）。
  // GAS 本身不用改——這是比對/決定要不要補一次 updateFollowup 呼叫的邏輯，放在 Worker 這一層。
  if (action === 'addFollowup' && data.success && data.duplicate && data.followupId) {
    const followupRows = await fetchGvizRows(env.SHEET_PLANNER, '待追蹤', env, ctx, { oldest: Infinity });
    const existing = followupRows.find(f => f.get('待追蹤ID') === data.followupId);
    const previousDeadlineType = existing ? (existing.get('期限類型') || '下次經過') : '下次經過';
    const previousDeadline = existing ? (existing.get('期限') || '') : '';
    const previousWho = existing ? (existing.get('誰交代') || '我') : '我';

    const patch = {};
    if (body.deadlineType !== undefined && body.deadlineType !== previousDeadlineType) patch.deadlineType = body.deadlineType;
    if (body.deadline !== undefined && (body.deadline || '') !== (previousDeadline || '')) patch.deadline = body.deadline;
    if (body.who && body.who !== previousWho) patch.who = body.who;

    let updated = false;
    if (Object.keys(patch).length > 0) {
      const updateRes = await fetch(env.GAS_VISIT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'updateFollowup', followupId: data.followupId, patch, token: env.PLANNER_API_TOKEN }),
        redirect: 'follow',
      });
      const updateData = await updateRes.json();
      if (updateData.success) {
        updated = true;
        await invalidateGvizCache_(env, env.SHEET_PLANNER, '待追蹤');
      }
    }

    return json({
      ok: true, success: true, duplicate: true, updated,
      followupId: data.followupId,
      previousDeadlineType, previousDeadline,
      deadlineType: updated && patch.deadlineType !== undefined ? patch.deadlineType : previousDeadlineType,
      deadline: updated && patch.deadline !== undefined ? patch.deadline : previousDeadline,
      previousWho, who: updated && patch.who !== undefined ? patch.who : previousWho,
    });
  }

  return json({ ok: !!data.success, ...data });
}

// ============================================================
// A10 新店開發（SPEC 5.9/3.7）：/api/funnel/overview、/api/funnel/result
// ============================================================

// 篩選分頁這一列的店名如果跟某個正式客戶完全相同，視為已經轉正——當場建檔（pharmacy-visit-app）
// 跟稅籍比對（new-pharmacy-screening）是兩套從不互相通知的建檔路徑，篩選分頁的「目前階段」欄位
// 不會自動變成「轉正式」（見下面 handlePlannerPlan 原本那段註解）。/api/plan 用這份結果直接濾掉
// 這些店（不列進推薦清單），A10 用同一份結果改標「可能已轉正，請確認」讓使用者自己確認後走
// 「確認已建檔」補正式代號——兩邊必須用同一份比對邏輯，不要各寫一次，否則判斷會兜不起來。
function possiblyConvertedScreeningIds_(screeningRows, allPharmacies) {
  const realCustomerNames = new Set(allPharmacies.map(p => String(p.name || '').trim()).filter(Boolean));
  const ids = new Set();
  screeningRows.forEach(r => {
    if (!r.stage || r.stage === '轉正式' || r.stage === '放棄') return;
    if (realCustomerNames.has(String(r.name || '').trim())) ids.add(r.id);
  });
  return ids;
}

// 階段歷程（店代號/日期都是文字欄位）依店代號取最新一筆的日期，給 /api/plan 跟 /api/funnel/overview
// 共用當「倍數起算日」——兩邊都要用同一個函式，不然 A1 跟 A10 看到的同一家店倍數會兜不起來。
// 日期是 yyyy-MM-dd 格式的文字，字串比較就能正確排序，不用轉成 Date 物件。
function latestStageHistoryDateByStore_(stageHistoryRows) {
  const result = {};
  stageHistoryRows.forEach(h => {
    const storeId = h.get('店代號');
    const date = h.get('日期');
    if (!storeId || !date) return;
    if (!result[storeId] || date > result[storeId]) result[storeId] = date;
  });
  return result;
}

// 階段歷程裡「到階段＝轉正式」那筆事件的正式代號，給 A10 看板「轉正式」欄的卡片顯示用。
function convertedCustomerIdByStore_(stageHistoryRows) {
  const result = {};
  stageHistoryRows.forEach(h => {
    if (h.get('到階段') !== '轉正式') return;
    const storeId = h.get('店代號');
    const customerId = h.get('正式代號');
    if (storeId && customerId) result[storeId] = customerId;
  });
  return result;
}

// 篩選分頁（new-pharmacy-screening）清單只是「顯示用」整批讀一次，被 /api/plan、/api/week、
// /api/followups、/api/funnel/overview 四個端點各自讀。改用 swrFetch_()；verifyScreeningStage_()／
// handleFunnelResult() 自己要核對「現在真正的階段」那兩處刻意不走這份快取（仍然直接 fetch），
// 避免寫入流程根據過期資料做決定。
async function fetchScreeningRowsRaw_(env) {
  const data = await fetch(`${env.SCREENING_API_URL}?token=${encodeURIComponent(env.SCREENING_API_TOKEN)}`).then(r => r.json());
  return data.rows || [];
}
async function fetchScreeningRows_(env, ctx, cacheMeta) {
  if (!env.SCREENING_API_TOKEN) return [];
  const entry = await swrFetch_(env, ctx, 'screening:rows', () => fetchScreeningRowsRaw_(env));
  noteCacheTime_(cacheMeta, entry.cachedAt);
  return entry.data;
}

// 呼叫 new-pharmacy-screening 的 doPost 更新篩選分頁階段（stageAction: advance/drop/confirm，
// 伺服器端驗證在 Code.gs，這裡不重複驗證階段順序）。回傳 {ok,stage} 或 {ok:false,error}，
// 不 throw——呼叫端要能分辨「這一步失敗」跟「網路本身出錯」，兩種都要走下面的核對流程。
async function callScreeningStageAction_(storeId, stageAction, dropReason, env) {
  if (!env.SCREENING_API_TOKEN) return { ok: false, error: '缺少 SCREENING_API_TOKEN（wrangler secret 未設定）' };
  try {
    const res = await fetch(env.SCREENING_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: env.SCREENING_API_TOKEN, id: storeId, patch: { stageAction, dropReason } }),
      redirect: 'follow',
    });
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch (e) { data = null; }
    if (data && data.ok) {
      if (env.TODOS_KV) await env.TODOS_KV.delete('screening:rows').catch(() => {});
      return { ok: true, stage: data.stage };
    }
    return { ok: false, error: (data && data.error) || `HTTP ${res.status}（回應內容：${text.slice(0, 200)}）` };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

// 2026-11-02（使用者要求）：篩選分頁那一步「看起來」失敗時，不能直接憑 POST 的回應內容決定要不要
// 把剛寫的階段歷程刪掉——2026-10-31 已經踩過一次「GAS 回應看起來失敗（curl 顯示 411），但伺服器端
// 其實已經執行成功」的坑。這裡用 doGet 重新讀一次那家店目前真正的階段，分三種結果處理：
//   已經是目標階段 → 其實成功了，不刪歷程
//   還是原本階段   → 真的沒執行，才刪歷程
//   讀不到／其他值 → 狀態不明，不刪歷程，回報給使用者手動確認
async function verifyScreeningStage_(storeId, env) {
  if (!env.SCREENING_API_TOKEN) return { verified: false };
  try {
    const res = await fetch(`${env.SCREENING_API_URL}?token=${encodeURIComponent(env.SCREENING_API_TOKEN)}`);
    const data = await res.json();
    const row = (data.rows || []).find(r => r.id === storeId);
    if (!row) return { verified: false };
    return { verified: true, stage: row.stage };
  } catch (e) {
    return { verified: false };
  }
}

// 回滾階段歷程（補償動作）：失敗本身只記錄，不再往外拋——拋出去會蓋掉 handleFunnelResult 真正要
// 回報的錯誤訊息，而且回滾失敗最壞情況只是多一筆孤兒歷程事件，人工清理即可，不是資料損壞。
async function rollbackStageHistory_(eventId, env) {
  if (!eventId) return;
  try {
    await fetch(env.GAS_VISIT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'deleteStageHistory', eventId, token: env.PLANNER_API_TOKEN }),
      redirect: 'follow',
    });
    await invalidateGvizCache_(env, env.SHEET_PLANNER, '階段歷程');
  } catch (e) { /* 回滾失敗不往外拋，見上方註解 */ }
}

// POST /api/funnel/result：A10「記結果」。action: advance/drop/keep/confirmed。
// 寫入順序固定：先寫階段歷程（唯一的事實記錄，失敗就整個中止）→ keep 到此結束；
// advance/drop/confirmed 才需要再寫篩選分頁階段，那一步失敗時走 verifyScreeningStage_ 核對再決定
// 要不要回滾，不清空前端表單內容（放棄原因不用重打），由前端自己保留使用者輸入。
async function handleFunnelResult(request, env, ctx) {
  const body = await request.json();
  const { storeId, storeName, action, dropReason, customerId, requestId } = body;
  if (!storeId) return json({ error: '缺少 storeId' }, 400);
  if (['advance', 'drop', 'keep', 'confirmed'].indexOf(action) < 0) {
    return json({ error: 'action 必須是 advance／drop／keep／confirmed' }, 400);
  }
  if (!env.SCREENING_API_TOKEN) return json({ error: '缺少 SCREENING_API_TOKEN（wrangler secret 未設定）' }, 500);

  const screeningRes = await fetch(`${env.SCREENING_API_URL}?token=${encodeURIComponent(env.SCREENING_API_TOKEN)}`).then(r => r.json());
  const row = (screeningRes.rows || []).find(r => r.id === storeId);
  if (!row) return json({ error: `篩選分頁找不到這家店：${storeId}` }, 404);
  const fromStage = row.stage;
  const stages = PLANNER_CONFIG.newStoreStages;
  const idx = stages.indexOf(fromStage);

  let toStage, stageAction;
  if (action === 'keep') {
    toStage = fromStage;
  } else if (action === 'advance') {
    // 2026-11-10 field-v2 階段1：拿掉「試賣中」階段，初訪後（idx===1）是現在最後一個能 advance 的
    // 階段，二訪後（idx===2）之後不再能用一般推進，只能 confirmed 或 drop（邊界跟 Code.gs 的
    // computeNextStage_ 同步）
    if (idx < 0 || idx > 1) {
      return json({ error: idx === 2 ? '二訪後之後請用「確認已建檔」或「放棄」，不能用一般推進' : '目前階段不允許推進' }, 400);
    }
    toStage = stages[idx + 1];
    stageAction = 'advance';
  } else if (action === 'drop') {
    if (idx < 0 || idx > 2) return json({ error: '目前階段不允許放棄（必須是發現～二訪後之一）' }, 400);
    if (!dropReason) return json({ error: '放棄必須填原因' }, 400);
    toStage = '放棄';
    stageAction = 'drop';
  } else { // confirmed
    if (idx < 0 || idx > 2) return json({ error: '目前階段不允許確認已建檔（必須是發現～二訪後之一）' }, 400);
    if (!customerId) return json({ error: '缺少 customerId' }, 400);
    const dupCheck = await checkConfirmedCustomerId_(storeId, customerId, env, ctx);
    if (dupCheck.error) return json({ error: dupCheck.error }, 400);
    toStage = '轉正式';
    stageAction = 'confirm';
  }

  // 第一步：寫階段歷程。失敗就整個中止，不碰篩選分頁——這是最安全的失敗模式，使用者可以直接重按。
  const historyRes = await fetch(env.GAS_VISIT_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'addStageHistory', storeId, storeName: storeName || row.name,
      fromStage, toStage, source: 'A10', customerId: action === 'confirmed' ? customerId : '',
      requestId, token: env.PLANNER_API_TOKEN,
    }),
    redirect: 'follow',
  }).then(r => r.json()).catch(e => ({ success: false, error: String(e && e.message || e) }));

  if (!historyRes.success) {
    return json({
      success: false, stageUpdated: false, historyWritten: false,
      error: '階段歷程寫入失敗，沒有任何改動：' + (historyRes.error || '未知錯誤'),
    }, 502);
  }
  // 階段歷程寫成功了（之後無論 keep 還是繼續寫篩選分頁，這筆歷程都不會再被回滾），先清快取——
  // 下面所有分支的回應都可能被前端拿去重新整理畫面。
  await invalidateGvizCache_(env, env.SHEET_PLANNER, '階段歷程');

  // keep：只寫歷程，沒有第二個寫入點，到這裡就結束（篩選分頁階段文字本來就沒變）
  if (action === 'keep') {
    return json({ success: true, stageUpdated: false, historyWritten: true, stage: fromStage });
  }

  // 第二步：寫篩選分頁階段——抽成 writeScreeningStageStep_()，跟 /api/funnel/create-customer
  // （建立正式客戶並轉正式，2026-12-02）共用這一步，那邊的階段歷程也是走同樣的格式寫入，差別
  // 只在呼叫端怎麼走到這一步，寫入/核對/回滾邏輯完全一樣，不要分開維護兩份。
  const stepResult = await writeScreeningStageStep_({ storeId, fromStage, toStage, stageAction, dropReason, historyEventId: historyRes.eventId, customerId: action === 'confirmed' ? customerId : undefined, env });
  return json(stepResult.body, stepResult.status);
}

// 2026-11-02 使用者要求：同一個正式代號不能被兩家開發中的店拿去轉正式（階段歷程裡已經有
// 「到階段=轉正式」且「正式代號」相同、但店代號不同的紀錄，就擋下，避免同一個代號記錯店）。
// 抽成共用函式：handleFunnelResult 的 confirmed 分支、/api/funnel/create-customer 建立客戶
// 後要轉正式前都要做這個檢查（後者理論上不會撞到重複，因為代號剛建立，但仍照同一套邏輯跑，
// 不另開特例）。
// reason 欄位（2026-12-02 補）：'not_found'（代號查不到，可能只是 gviz 短暫還沒反映剛建立的
// 新客戶，值得重試）或 'already_used'（確定性的衝突，重試沒有意義）——給
// /api/funnel/create-customer 的重試邏輯判斷用，handleFunnelResult 的 confirmed 分支不理會
// 這個欄位，行為不變。
async function checkConfirmedCustomerId_(storeId, customerId, env, ctx) {
  const pharmaciesRes = await handleGetPharmacies(null, env, ctx).then(r => r.json());
  const exists = (pharmaciesRes.pharmacies || []).some(p => p.id === customerId);
  if (!exists) return { error: `新客戶資料表找不到代號：${customerId}，請確認有沒有打錯字`, reason: 'not_found' };
  const historyRowsForDupCheck = env.SHEET_PLANNER ? await fetchGvizRows(env.SHEET_PLANNER, '階段歷程', env, ctx) : [];
  const dup = historyRowsForDupCheck.find(h =>
    h.get('到階段') === '轉正式' && h.get('正式代號') === customerId && h.get('店代號') !== storeId);
  if (dup) {
    return { error: `代號 ${customerId} 已經被另一家開發中的店（${dup.get('店代號')} ${dup.get('店名')}）用在轉正式紀錄裡，請確認是不是打錯代號`, reason: 'already_used' };
  }
  return { error: null, reason: null };
}

// 第二步：寫篩選分頁階段，失敗時核對真正狀態再決定要不要回滾（見 verifyScreeningStage_ 註解）。
// 抽成共用函式，見上面呼叫處的說明。
// customerId（2026-12-12 報價系統分批3）：只有 toStage==='轉正式' 時才有值，轉正式成功後
// 順便把「客戶報價」表裡這個篩選 id 的所有列回填 Customer_ID（SPEC.md §5）。這一步失敗不影響
// 轉正式本身的成敗（報價表只是輔助追蹤，不是轉正式流程的事實來源），只在回應裡加一個 warning。
async function writeScreeningStageStep_({ storeId, fromStage, toStage, stageAction, dropReason, historyEventId, customerId, env }) {
  const screeningWrite = await callScreeningStageAction_(storeId, stageAction, dropReason, env);
  if (screeningWrite.ok) {
    const body = { success: true, stageUpdated: true, historyWritten: true, stage: screeningWrite.stage };
    if (toStage === '轉正式' && customerId) {
      const backfill = await backfillQuoteCustomerId_(storeId, customerId, env).catch(e => ({ success: false, error: String(e && e.message || e) }));
      if (!backfill.success) body.quoteBackfillWarning = '報價表 Customer_ID 回填失敗（不影響轉正式）：' + (backfill.error || '未知錯誤');
    }
    return { status: 200, body };
  }

  // 第二步「看起來」失敗——核對真正的狀態再決定要不要回滾（見 verifyScreeningStage_ 註解）
  const verify = await verifyScreeningStage_(storeId, env);
  if (verify.verified && verify.stage === toStage) {
    const body = {
      success: true, stageUpdated: true, historyWritten: true, stage: verify.stage,
      warning: '篩選分頁的寫入回應異常，但核對後確認階段已經正確更新，階段歷程保留。',
    };
    if (toStage === '轉正式' && customerId) {
      const backfill = await backfillQuoteCustomerId_(storeId, customerId, env).catch(e => ({ success: false, error: String(e && e.message || e) }));
      if (!backfill.success) body.quoteBackfillWarning = '報價表 Customer_ID 回填失敗（不影響轉正式）：' + (backfill.error || '未知錯誤');
    }
    return { status: 200, body };
  }
  if (verify.verified && verify.stage === fromStage) {
    await rollbackStageHistory_(historyEventId, env);
    return {
      status: 502,
      body: {
        success: false, stageUpdated: false, historyWritten: false,
        error: '篩選分頁更新失敗：' + screeningWrite.error,
        detail: '已核對確認階段沒有被改動，剛寫入的階段歷程已回滾刪除，可以重新操作一次。',
      },
    };
  }
  // 讀不到這家店，或讀到的階段既不是原本的也不是目標的——狀態不明，不刪歷程，交給人工確認
  return {
    status: 502,
    body: {
      success: false, stageUpdated: null, historyWritten: true,
      error: '篩選分頁寫入後核對失敗，狀態不明，請手動檢查「藥局每日異動追蹤」篩選分頁這家店（' + storeId +
        '）目前的階段，並比對「階段歷程」分頁剛寫入的這筆事件（eventId=' + (historyEventId || '未知') + '）是否需要人工修正。',
    },
  };
}

// POST /api/funnel/create-customer：漏斗頁「建立正式客戶並轉正式」（分支
// feature/funnel-create-customer，2026-12-02）。目的是少一個步驟：原本要先在 AppSheet 建客戶
// 拿代號，再回漏斗頁填代號走「確認已建檔」；這支一次做完「建立正式客戶」＋「轉正式」兩件事。
// body: { storeId, requestId, name, addr, tel, keyManTitle, keyManName, owner, lat, lng,
// overrideDuplicate? }。
//
// 流程、重複檢查、冪等、快取時序的完整判斷都在 runFunnelCreateCustomer_()（純邏輯，依賴注入，
// 見 funnel-create-customer-logic.js），這支只負責組出真正的 fetch/KV 實作餵給它，跟
// handleFunnelUndo／runFunnelUndo_ 的分工方式一樣。
async function handleFunnelCreateCustomer(request, env, ctx) {
  let body;
  try { body = await request.json(); } catch { return json({ error: '請求格式錯誤' }, 400); }
  if (!env.SCREENING_API_TOKEN) return json({ error: '缺少 SCREENING_API_TOKEN（wrangler secret 未設定）' }, 500);
  if (!env.GAS_VISIT_URL) return json({ error: '缺少 GAS_VISIT_URL（wrangler secret 未設定）' }, 500);

  const { storeId, requestId, name, addr, tel, keyManTitle, keyManName, owner, lat, lng, overrideDuplicate } = body;

  const result = await runFunnelCreateCustomer_({
    storeId, requestId, name, addr, tel, keyManTitle, keyManName, owner, lat, lng, overrideDuplicate,
    fetchScreeningRow: async () => {
      const screeningRes = await fetch(`${env.SCREENING_API_URL}?token=${encodeURIComponent(env.SCREENING_API_TOKEN)}`).then(r => r.json());
      return (screeningRes.rows || []).find(r => r.id === storeId) || null;
    },
    fetchFreshPharmacies: async () => {
      // 跳過 SWR 快取直接即時抓一次（跟 funnel.html「確認已建檔」候選比對重新整理清單同一招，
      // 見 handleGetPharmacies 的 fresh=1 說明），確保重複檢查看的是最新的新客戶資料表。
      const res = await handleGetPharmacies({ url: 'https://internal/pharmacies?fresh=1' }, env, ctx).then(r => r.json());
      return res.pharmacies || [];
    },
    callCreateCustomer: async ({ requestId: rid, name: n, addr: a, tel: t, keyManTitle: kt, keyManName: kn, owner: o, lat: la, lng: ln }) => {
      return fetch(env.GAS_VISIT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          // source: '漏斗頁建立'（2026-12-02 使用者要求獨立來源字串）——GAS 端 handleNewPharmacyOnce_
          // 只在收到非空字串時才用它覆蓋原本的「App現場建檔」判斷，pharmacy-visit-app 沒帶這個
          // 欄位，行為不受影響。
          action: 'newPharmacy', requestId: rid, name: n, addr: a, tel: t || '',
          keyManTitle: kt || '', keyManName: kn || '', owner: o || '我', lat: la || '', lng: ln || '',
          source: '漏斗頁建立',
        }),
        redirect: 'follow',
      }).then(r => r.json()).catch(e => ({ success: false, error: String(e && e.message || e) }));
    },
    invalidatePharmacyCache: () => invalidateGvizCache_(env, env.SHEET_PHARMACY, '新客戶資料表_AppSheet'),
    checkCustomerIdUsable: async (customerId) => {
      const dupCheck = await checkConfirmedCustomerId_(storeId, customerId, env, ctx);
      // retryable：只有「找不到代號」值得重試（gviz 短暫讀取延遲），「已被其他店使用」是
      // 確定性衝突，不重試——見 funnel-create-customer-logic.js 的重試迴圈。
      return dupCheck.error ? { ok: false, error: dupCheck.error, retryable: dupCheck.reason === 'not_found' } : { ok: true };
    },
    callAddStageHistory: async ({ storeId: sid, storeName, fromStage, toStage, customerId, requestId: rid }) => {
      return fetch(env.GAS_VISIT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'addStageHistory', storeId: sid, storeName, fromStage, toStage,
          source: 'A10', customerId, requestId: rid, token: env.PLANNER_API_TOKEN,
        }),
        redirect: 'follow',
      }).then(r => r.json()).catch(e => ({ success: false, error: String(e && e.message || e) }));
    },
    invalidateHistoryCache: () => invalidateGvizCache_(env, env.SHEET_PLANNER, '階段歷程'),
    writeScreeningStage: ({ storeId: sid, fromStage, toStage, historyEventId, customerId }) =>
      writeScreeningStageStep_({ storeId: sid, fromStage, toStage, stageAction: 'confirm', dropReason: null, historyEventId, customerId, env }),
    sleep: (ms) => new Promise(resolve => setTimeout(resolve, ms)),
  });

  return json(result.body, result.status);
}

// POST /api/customers/create：外勤模式「新增正式客戶」（分支 feature/field-create-customer，
// 2026-12-03）。使用情境：站在老爸的店門口，要新增客戶檔案，原本只能回 AppSheet 手動建。
// body: { requestId, name, addr, tel, keyManTitle, keyManName, owner, lat, lng, overrideDuplicate? }。
//
// 流程、重複檢查、篩選分頁導向的完整判斷都在 runFieldCreateCustomer_()（純邏輯，依賴注入，見
// field-create-customer-logic.js），這支只負責組出真正的 fetch/KV 實作餵給它——跟
// handleFunnelCreateCustomer 分工方式一樣，重用同一套 checkCustomerDuplicate_／
// createCustomerAndVerify_ 核心。不寫階段歷程、不動篩選分頁（這家店本來就不在那個流程裡）。
// ignoreScreeningMatch 故意不從 body 讀——使用者要求預設不給前端用這個旗標。
async function handleCreateFieldCustomer(request, env, ctx) {
  let body;
  try { body = await request.json(); } catch { return json({ error: '請求格式錯誤' }, 400); }
  if (!env.GAS_VISIT_URL) return json({ error: '缺少 GAS_VISIT_URL（wrangler secret 未設定）' }, 500);
  if (!env.SCREENING_API_TOKEN) return json({ error: '缺少 SCREENING_API_TOKEN（wrangler secret 未設定）' }, 500);

  const { requestId, name, addr, tel, keyManTitle, keyManName, owner, lat, lng, overrideDuplicate } = body;

  const result = await runFieldCreateCustomer_({
    name, addr, tel, keyManTitle, keyManName, owner, lat, lng, requestId, overrideDuplicate,
    fetchFreshPharmacies: async () => {
      const res = await handleGetPharmacies({ url: 'https://internal/pharmacies?fresh=1' }, env, ctx).then(r => r.json());
      return res.pharmacies || [];
    },
    fetchScreeningRows: async () => {
      const screeningRes = await fetch(`${env.SCREENING_API_URL}?token=${encodeURIComponent(env.SCREENING_API_TOKEN)}`).then(r => r.json());
      return (screeningRes.rows || []).map(r => ({ id: r.id, name: r.name, address: r.address }));
    },
    callCreateCustomer: async ({ requestId: rid, name: n, addr: a, tel: t, keyManTitle: kt, keyManName: kn, owner: o, lat: la, lng: ln }) => {
      return fetch(env.GAS_VISIT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          // source: '外勤新增'（跟漏斗頁的 '漏斗頁建立' 區分來源，2026-12-03 使用者要求獨立
          // 來源字串）——GAS 端 handleNewPharmacyOnce_ 只在收到非空字串時才用它覆蓋原本的
          // 「App現場建檔」判斷，pharmacy-visit-app 沒帶這個欄位，行為不受影響。
          action: 'newPharmacy', requestId: rid, name: n, addr: a, tel: t || '',
          keyManTitle: kt || '', keyManName: kn || '', owner: o || '我', lat: la || '', lng: ln || '',
          source: '外勤新增',
        }),
        redirect: 'follow',
      }).then(r => r.json()).catch(e => ({ success: false, error: String(e && e.message || e) }));
    },
    invalidatePharmacyCache: () => invalidateGvizCache_(env, env.SHEET_PHARMACY, '新客戶資料表_AppSheet'),
    checkCustomerIdUsable: async (customerId) => {
      // 這裡沒有 storeId（這家店不在開發中流程裡），不用像 checkConfirmedCustomerId_ 那樣查
      // 「代號是否已被別家開發中店用在轉正式紀錄裡」——那個檢查只對漏斗轉正式有意義。只確認
      // 新客戶資料表真的讀得到這個剛建立的代號；讀不到一律當成「可能是 gviz 短暫延遲」值得重試。
      const pharmaciesRes = await handleGetPharmacies(null, env, ctx).then(r => r.json());
      const exists = (pharmaciesRes.pharmacies || []).some(p => p.id === customerId);
      return exists ? { ok: true } : { ok: false, error: `新客戶資料表找不到代號：${customerId}，請確認有沒有打錯字`, retryable: true };
    },
    sleep: (ms) => new Promise(resolve => setTimeout(resolve, ms)),
  });

  return json(result.body, result.status);
}

// 呼叫 new-pharmacy-screening 的 doPost 做「撤銷」（stageAction:'revert'）：targetStage 是要改回
// 的開發中階段，expectedStage 是「目前應該要是的階段」給 GAS 端核對（見 Code.gs
// computeRevertStage_，不符就拒絕，避免畫面資料過期時覆蓋掉別的操作）。stageDate 可選，沒有
// 就不傳，GAS 端維持「進入階段日期」現值不動，不會塞進今天的日期（那樣是錯的）。
async function callScreeningRevertAction_(storeId, targetStage, expectedStage, stageDate, env) {
  if (!env.SCREENING_API_TOKEN) return { ok: false, error: '缺少 SCREENING_API_TOKEN（wrangler secret 未設定）' };
  try {
    const patch = { stageAction: 'revert', targetStage, expectedStage };
    if (stageDate) patch.stageDate = stageDate;
    const res = await fetch(env.SCREENING_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: env.SCREENING_API_TOKEN, id: storeId, patch }),
      redirect: 'follow',
    });
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch (e) { data = null; }
    if (data && data.ok) {
      if (env.TODOS_KV) await env.TODOS_KV.delete('screening:rows').catch(() => {});
      return { ok: true, stage: data.stage };
    }
    return { ok: false, error: (data && data.error) || `HTTP ${res.status}（回應內容：${text.slice(0, 200)}）` };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

// POST /api/funnel/undo：撤銷該店「最新一筆」階段歷程事件（A10 漏斗頁「撤銷」按鈕，分支
// feature/funnel-undo，2026-12-01）。body: { storeId, requestId }。
//
// 寫入順序跟 handleFunnelResult 刻意反過來：這裡「先改篩選分頁、成功才刪階段歷程」——階段歷程
// 是事實記錄，刪掉它等於「這件事沒發生過」，要先確認篩選分頁真的改回去了才能刪，不然會出現
// 「歷程說已經撤銷，篩選分頁卻還停在轉正式」的半套狀態（跟 handleFunnelResult 先寫歷程、篩選
// 分頁失敗才回滾互補，兩邊都是「先做風險較低、容易重試的那一步」）。
//
// requestId 冪等：用 Worker 端 TODOS_KV 記錄這個 requestId 目前處理到哪一步（key:
// funnel_undo:<requestId>，TTL 1 小時——這是「補救重試」用途，使用者應該很快就會重試完成或
// 人工介入，不需要像 GAS 端 withRequestDedup_ 的 6 小時那麼長），存 { eventId, fromStage,
// toStage, customerId, screeningDone, historyDone }：
//   historyDone=true              → 整個流程都做完了，直接回當初的結果，不重做，也不重新去找
//                                    「最新事件」（這時候真正的最新事件可能已經是別的）。
//   screeningDone=true/historyDone=false → 篩選分頁已經改過，只重試刪除階段歷程這一步，用記錄
//                                    裡存的 eventId，不重新查「最新事件」。
//   沒有記錄                       → 全新流程，依現在真正的最新事件重新判斷。
// 不同 requestId（或沒帶 requestId）一律視為全新流程。
async function handleFunnelUndo(request, env, ctx) {
  const body = await request.json();
  const { storeId, requestId } = body;
  if (!storeId) return json({ error: '缺少 storeId' }, 400);
  if (!env.SCREENING_API_TOKEN) return json({ error: '缺少 SCREENING_API_TOKEN（wrangler secret 未設定）' }, 500);

  const kv = env.TODOS_KV;
  const result = await runFunnelUndo_({
    storeId, requestId,
    kvGetState: async (key) => {
      if (!kv) return null;
      const raw = await kv.get(key);
      return raw ? JSON.parse(raw) : null;
    },
    kvPutState: async (key, state) => {
      if (!kv) return;
      await kv.put(key, JSON.stringify(state), { expirationTtl: 3600 }).catch(() => {});
    },
    fetchHistoryRows: async () => {
      // 不走 swrFetch_ 的快取（跟 verifyScreeningStage_ 同一個理由——撤銷這個操作本身就是在
      // 核對/修正狀態，不能根據可能過期的快取資料做決定）。
      const historyRows = env.SHEET_PLANNER ? await fetchGvizRows(env.SHEET_PLANNER, '階段歷程', env, ctx) : [];
      return historyRows.map(r => ({
        eventId: r.get('事件ID'), storeId: r.get('店代號'), storeName: r.get('店名'),
        fromStage: r.get('從階段'), toStage: r.get('到階段'), date: r.get('日期'),
        source: r.get('來源'), customerId: r.get('正式代號'),
      }));
    },
    callScreeningRevert: (sId, targetStage, expectedStage, stageDate) =>
      callScreeningRevertAction_(sId, targetStage, expectedStage, stageDate, env),
    callDeleteHistory: async (eventId) => {
      return fetch(env.GAS_VISIT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'deleteStageHistory', eventId, token: env.PLANNER_API_TOKEN }),
        redirect: 'follow',
      }).then(r => r.json()).catch(e => ({ success: false, error: String(e && e.message || e) }));
    },
    invalidateCaches: () => invalidateGvizCache_(env, env.SHEET_PLANNER, '階段歷程'),
  });

  return json(result.body, result.status);
}

// GET /api/funnel/overview：A10 頂部四個數字＋每欄卡片＋每欄轉換率。period: 30｜90｜ytd
async function handleFunnelOverview(request, env, ctx) {
  const url = new URL(request.url);
  const period = url.searchParams.get('period') || '90';
  const now = new Date();

  const [pharmaciesRes, screeningRows, stageHistoryRows] = await Promise.all([
    handleGetPharmacies(null, env, ctx).then(r => r.json()),
    env.SCREENING_API_TOKEN
      ? fetchScreeningRows_(env, ctx)
      : Promise.resolve([]),
    env.SHEET_PLANNER ? fetchGvizRows(env.SHEET_PLANNER, '階段歷程', env, ctx) : Promise.resolve([]),
  ]);

  const allPharmacies = pharmaciesRes.pharmacies || [];
  const possiblyConvertedIds = possiblyConvertedScreeningIds_(screeningRows, allPharmacies);
  const latestHistoryDate = latestStageHistoryDateByStore_(stageHistoryRows);
  const convertedCustomerId = convertedCustomerIdByStore_(stageHistoryRows);
  const devStages = ['發現', '初訪後', '二訪後'];
  const stages = PLANNER_CONFIG.newStoreStages;

  // 2026-12-01（分支 feature/funnel-undo）：卡片的「撤銷」按鈕需要知道這家店最新一筆階段歷程
  // 事件是什麼，才能決定按鈕要不要顯示、確認視窗文案怎麼寫。直接重用上面 Promise.all 已經抓好
  // 的 stageHistoryRows 轉成 plain object 再查，不另外對 Worker 發一次請求（跟
  // handleFunnelUndo() 需要的格式一致，刻意共用同一個轉換方式／同一支 findLatestStageHistory
  // EventForStore_()，不是另外寫一份邏輯）。
  const plainHistoryRowsForLastEvent_ = stageHistoryRows.map(h => ({
    eventId: h.get('事件ID'), storeId: h.get('店代號'), storeName: h.get('店名'),
    fromStage: h.get('從階段'), toStage: h.get('到階段'), date: h.get('日期'),
    source: h.get('來源'), customerId: h.get('正式代號'),
  }));

  const cards = screeningRows
    .filter(r => r.decision === '要去' && r.stage)
    .map(r => {
      const effectiveDate = latestHistoryDate[r.id] || r.stageDate;
      const interval = PLANNER_CONFIG.stageIntervalDays[r.stage] || null;
      const daysSince = effectiveDate ? daysBetween(effectiveDate, now) : null;
      const ratio = (daysSince !== null && interval) ? Math.round((daysSince / interval) * 100) / 100 : null;
      const latestEvent = findLatestStageHistoryEventForStore_(plainHistoryRowsForLastEvent_, r.id);
      return {
        id: r.id, name: r.name, city: r.city, district: r.district, address: r.address, stage: r.stage,
        daysSince, ratio, possiblyConverted: possiblyConvertedIds.has(r.id),
        dropReason: r.stage === '放棄' ? (r.dropReason || null) : null,
        customerId: r.stage === '轉正式' ? (convertedCustomerId[r.id] || null) : null,
        lastEvent: latestEvent ? buildUndoneSummary_(latestEvent) : null,
      };
    });

  const developing = cards.filter(c => devStages.indexOf(c.stage) >= 0).length;
  const stuck = cards.filter(c => devStages.indexOf(c.stage) >= 0 && c.ratio !== null && c.ratio >= 1).length;

  // 期間篩選的起點（給「近90天轉正式家數」用，30/90 是天數，ytd 是今年 1/1）
  let periodStart = null;
  if (period === 'ytd') periodStart = new Date(now.getFullYear(), 0, 1);
  else { periodStart = new Date(now); periodStart.setDate(periodStart.getDate() - (Number(period) || 90)); }
  const periodStartStr = formatDateIso_(periodStart);

  // 轉正式家數：用階段歷程的「到階段=轉正式」事件算，不是數篩選分頁現在的「目前階段」文字——
  // 篩選分頁可能因為當場建檔漏標（見 possiblyConvertedScreeningIds_ 的註解）永遠停在舊階段，
  // 階段歷程才是記結果真正發生過的事實記錄，之後用 A10「確認已建檔」補記的轉正也會算進來。
  const convertedEvents = stageHistoryRows.filter(h => h.get('到階段') === '轉正式');
  const convertedInPeriod = convertedEvents.filter(h => { const d = h.get('日期'); return d && d >= periodStartStr; });

  // 發現到第一張正式單的平均天數：第一版還算不出來（見 docs/SPEC.md 討論）——需要「發現」事件的
  // 日期＋正式代號＋訂單主檔 join，階段歷程有了正式代號，但「發現」事件要等這個功能上線後才開始累積，
  // 現有資料不足，先回 null，前端顯示「資料累積中」。
  const avgDaysToFirstOrder = null;

  // 每欄轉換率：從階段歷程算「從 X 進來的不重複店數」vs「後來也出現過一筆 到階段=下一階段 的店數」。
  // 樣本數低於 funnelConversionMinSamples 時回 null，前端顯示「資料累積中」而不是誤導的百分比。
  function conversionRate_(fromStage) {
    const nextStage = stages[stages.indexOf(fromStage) + 1];
    const enteredIds = new Set(stageHistoryRows.filter(h => h.get('到階段') === fromStage).map(h => h.get('店代號')));
    if (enteredIds.size < PLANNER_CONFIG.funnelConversionMinSamples) {
      return { rate: null, samples: enteredIds.size };
    }
    const advancedCount = [...enteredIds].filter(id =>
      stageHistoryRows.some(h => h.get('店代號') === id && h.get('到階段') === nextStage)).length;
    return { rate: Math.round((advancedCount / enteredIds.size) * 1000) / 10, samples: enteredIds.size };
  }

  const columns = ['發現', '初訪後', '二訪後', '轉正式', '放棄'].map(stage => ({
    stage,
    intervalDays: PLANNER_CONFIG.stageIntervalDays[stage] || null,
    cards: cards.filter(c => c.stage === stage),
    conversion: (stage === '轉正式' || stage === '放棄') ? null : conversionRate_(stage),
  }));

  return json({
    ok: true,
    period,
    top: { developing, stuck, convertedInPeriod: convertedInPeriod.length, avgDaysToFirstOrder },
    columns,
    note: '轉正式家數/轉換率讀「階段歷程」分頁（事實記錄），不是篩選分頁現在的「目前階段」文字；' +
      '「發現到第一張正式單」第一版算不出來，見 docs/SPEC.md。',
  });
}

function formatDateIso_(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ============================================================
// POST /api/tag-suggest — AI 標籤建議（field-v2「標籤（可複選）」第一版關鍵字建議之後，
// 預留要接的 AI 來源，見 field-v2.html 的 fv2RequestAiTagHints_ 空殼函式）。
// 2026-11-20 新增。只讀 SHEET_PLANNER 的「標籤定義」分頁（可選覆蓋），不寫入任何正式資料；
// 唯一的 KV 寫入是 tagsuggest:count:YYYY-MM-DD 這把每日呼叫次數計數器。
// ============================================================

// 沿用專案裡其餘 4 處 Gemini 呼叫已經在用、且確認可用的同一顆模型（見檔案開頭 GEMINI_MODEL
// 常數）。查證：gemini-3.5-flash-lite 是目前 Google 官方的 GA Flash-Lite 機型（2026-07-21
// 發布），gemini-3.1-flash-lite 是更早一代、非目前建議版本——原本設計草稿寫的常數名稱
// TAG_SUGGEST_MODEL_ 保留，但預設值改採專案現有常數同一顆模型，不要再猜新名稱。
const TAG_SUGGEST_MODEL_ = GEMINI_MODEL;
const TAG_SUGGEST_DAILY_LIMIT_ = 100;
const TAG_SUGGEST_COUNT_TTL_SEC_ = 172800; // 2 天

// 標籤清單與判斷準則（內建預設，SHEET_PLANNER 的「標籤定義」分頁可選覆蓋，見 fetchTagDefs_）。
// 「其他」刻意沒有 AI 應該主動建議的情境說明——這顆標籤永遠只能手動選，見 handleTagSuggest_
// 組 enabledDefs 時把它濾掉，不會出現在送給 AI 的標籤清單裡。
const DEFAULT_TAG_DEFS_ = [
  {
    tag: '缺貨',
    definition: '店家說某個產品沒貨、斷貨、快賣完、上次叫的貨還沒到，或要求補貨。',
    examples: ['這個賣完了，什麼時候會有貨', '上次訂的還沒到', '庫存快沒了要補一點'],
    enabled: true,
  },
  {
    tag: '客訴',
    definition: '店家抱怨、不滿、要求退換貨，或對產品/服務品質有意見。',
    examples: ['這批品質跟以前不一樣', '客人反應吃了不舒服要退貨', '送貨太慢不滿意'],
    enabled: true,
  },
  {
    tag: '競品',
    definition: '店家提到別家廠牌或產品、有人在推銷別的牌子，或拿別家產品來比較。',
    examples: ['別的業務也有來推銷', '隔壁牌子價格比較低', '客人問有沒有像別牌那種的'],
    enabled: true,
  },
  {
    tag: '價格',
    definition: '店家覺得價格偏貴、想議價、詢問折扣，或在比較價格。',
    examples: ['這個價格可以再談嗎', '有沒有優惠或折扣', '別家賣得比較便宜'],
    enabled: true,
  },
  {
    tag: '滿意',
    definition: '店家表示產品賣得好、顧客反應好，或願意繼續回購。',
    examples: ['這個賣得不錯，客人都說好', '下次還要再訂', '效果好想再多訂一些'],
    enabled: true,
  },
  {
    tag: '其他',
    definition: '不屬於以上任何一種狀況。AI 不應主動建議這個標籤，只供手動選。',
    examples: [],
    enabled: true,
  },
];

// 地址片段（第一版，見已知限制）：縣/市/區/鄉/鎮 + 路/街（必要）+ 可選 段/巷/弄/號/樓。
// 沒有路名、只用「OO區OO號」這種寫法的地址抓不到，見回報裡的已知限制說明。
// 路/街前面那段「路名」原本直接吃任意 1~10 個中文字/數字，結果在沒有標點分隔的句子裡（例如
// 「店家在文化路100號」）會往前一路吃到不相干的字（吃成「店家在文化路」）——用一個常見語助詞
// /動詞黑名單擋掉這些字不能出現在路名裡，縮小誤判範圍（仍是啟發式規則，不保證完全不誤判）。
const TAG_SUGGEST_ADDR_BLACKLIST_ = '在說是的了要問跟我你他她就都還也去來想看聽打買賣叫到給讓請謝好嗎呢啊喔這那批件貨缺補家店老闆藥師先生小姐';
const TAG_SUGGEST_ADDRESS_RE_ = new RegExp(
  '(?:[\\u4e00-\\u9fa5]{1,6}(?:縣|市))?' +
  '(?:[\\u4e00-\\u9fa5]{1,6}(?:區|鄉|鎮))?' +
  `(?:(?![${TAG_SUGGEST_ADDR_BLACKLIST_}])[\\u4e00-\\u9fa50-9]){1,6}(?:路|街)` +
  '(?:[0-9一二三四五六七八九十]{1,3}段)?' +
  '(?:[0-9]{1,4}巷)?' +
  '(?:[0-9]{1,4}弄)?' +
  '(?:[0-9]{1,4}號)?' +
  '(?:[0-9]{1,3}樓)?',
  'g'
);
// 稱謂：姓氏（1~2字）+ 稱謂 → 只留稱謂。順序刻意把「老闆娘」排在「老闆」前面，避免規則命中
// 「老闆」就提早結束、留下「娘」字沒處理掉。
const TAG_SUGGEST_NAME_RE_ = /[一-龥]{1,2}(老闆娘|老闆|藥師|小姐|先生|店長|經理)/g;

// 送給 AI 之前的遮蔽（獨立函式，見下方 harness 單元測試）。storeName 有值時整段文字裡的店名
// 字面都換成「店家」；地址／電話／金額／連續長數字／稱謂姓氏，各自換成對應的佔位字串。
// 已知限制（第一版，未覆蓋的情況）：
//  1. 只用「OO區OO號」這種沒有路名的地址寫不到（TAG_SUGGEST_ADDRESS_RE_ 要求必須有路/街）。
//  2. 店名用簡稱/暱稱（不是完整 storeName 字面）時遮不到，例如 storeName="幸福藥局" 但文字裡
//     寫「幸福」兩個字。
//  3. 沒有「藥師/老闆/...」稱謂、直接寫人名的句子（例如「跟陳小明聊到」）完全遮不到，規則只
//     抓「姓氏+稱謂」這個固定樣式。
//  4. 4 個字以上的姓名前綴（罕見但存在）只會被規則留下稱謂、名字前綴超過 2 字的部分仍會露出
//     （例如「歐陽大文藥師」只會變成「陽大文」+ 被規則誤判，詳見「姓氏最多抓 2 字」的限制）。
//  5. 地址路名前綴用黑名單字元擋掉常見語助詞/動詞（見 TAG_SUGGEST_ADDR_BLACKLIST_），防止
//     沒有標點分隔時路名往前誤吃到無關文字；但如果路名本身剛好包含黑名單裡的字（實務上少見），
//     該路名會被錯誤截斷，只保留黑名單字之後的部分。
// storeName 先換成哨兵字元（\x00STORE\x00，不是合法中文字，後面任何規則都不會命中它），最後
// 一步才換成「店家」顯示字樣——2026-11-20 審查抓到：如果一開始就直接換成「店家」，「家」字會
// 被後面的稱謂規則（TAG_SUGGEST_NAME_RE_ 的「姓氏1~2字+老闆娘/藥師/...」樣式）當成姓氏吃掉，
// 例如 storeName="幸福店"、文字「幸福店老闆娘說缺貨」會被誤判成「店家」+「老闆娘」是同一組
// 姓氏+稱謂，整串被規則吃掉只剩「老闆娘」。用哨兵字元隔開，稱謂規則跑的時候看到的是不會匹配
// 中文字元類別的哨兵字串，不會被誤認成姓氏。
const TAG_SUGGEST_STORE_SENTINEL_ = '\x00STORE\x00';
function maskForAi_(text, storeName) {
  let t = String(text || '');
  if (storeName) {
    const esc = String(storeName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (esc) t = t.replace(new RegExp(esc, 'g'), TAG_SUGGEST_STORE_SENTINEL_);
  }
  t = t.replace(TAG_SUGGEST_ADDRESS_RE_, '[地址]');
  t = t.replace(/09\d{8}/g, '[數字]');
  t = t.replace(/0\d{1,2}-?\d{6,8}/g, '[數字]');
  t = t.replace(/\$\s?\d+/g, '[數字]');
  t = t.replace(/NT\$?\s?\d+/gi, '[數字]');
  t = t.replace(/\d+\s?元/g, '[數字]');
  t = t.replace(/\d{6,}/g, '[數字]');
  t = t.replace(TAG_SUGGEST_NAME_RE_, '$1');
  t = t.split(TAG_SUGGEST_STORE_SENTINEL_).join('店家');
  return t;
}

function tagSuggestDefEnabled_(raw) {
  if (raw === false) return false;
  if (raw === true || raw === '' || raw === null || raw === undefined) return true;
  const s = String(raw).trim().toLowerCase();
  return ['false', '否', '0', 'n', 'no'].indexOf(s) < 0;
}

// 讀 SHEET_PLANNER 的「標籤定義」分頁（欄位：標籤名稱／定義說明／範例情境／是否啟用），走既有
// fetchGvizSheet 的 SWR 快取，跟 handleListPlannerRules 等既有端點同一套。分頁不存在、讀取失敗、
// 或讀出來是空的，都直接回預設定義，不報錯——這支函式不應該讓整個 /api/tag-suggest 掛掉。
async function fetchTagDefs_(env, ctx) {
  if (!env.SHEET_PLANNER) return DEFAULT_TAG_DEFS_;
  try {
    const { rows, colMap } = await fetchGvizSheet(env.SHEET_PLANNER, '標籤定義', env, ctx);
    if (!rows || !rows.length) return DEFAULT_TAG_DEFS_;
    const defs = rows.map(row => {
      const tag = String(gvizGet(row, colMap, '標籤名稱') || '').trim();
      const definition = String(gvizGet(row, colMap, '定義說明') || '').trim();
      const exampleRaw = String(gvizGet(row, colMap, '範例情境') || '').trim();
      const examples = exampleRaw ? exampleRaw.split(/[、,，;；]/).map(s => s.trim()).filter(Boolean) : [];
      return { tag, definition, examples, enabled: tagSuggestDefEnabled_(gvizGet(row, colMap, '是否啟用')) };
    }).filter(d => d.tag);
    return defs.length ? defs : DEFAULT_TAG_DEFS_;
  } catch (e) {
    console.error('[tag-suggest] 讀取「標籤定義」分頁失敗，改用預設定義:', e.message);
    return DEFAULT_TAG_DEFS_;
  }
}

function buildTagSuggestPrompt_(defs, fields) {
  const defsBlock = defs.map(d => {
    const ex = d.examples && d.examples.length ? `（常見說法例如：${d.examples.join('、')}）` : '';
    return `- ${d.tag}：${d.definition}${ex}`;
  }).join('\n');
  const fieldsBlock = [
    fields.purpose ? `拜訪目的：${fields.purpose}` : '',
    fields.content ? `拜訪內容：${fields.content}` : '',
    fields.nextAction ? `下次要記得：${fields.nextAction}` : '',
    fields.urgent ? `緊急問題：${fields.urgent}` : '',
  ].filter(Boolean).join('\n');
  return `你是藥局業務拜訪紀錄的標籤分類助手。以下是可選的標籤定義：
${defsBlock}

規則：
1. 只回傳有明確文字證據支持的標籤，最多 3 個。
2. 每個標籤附一句不超過 20 字的中文理由，引用或改寫文字中的證據。
3. 證據不足或看不出符合任何標籤時，回傳空陣列，不要猜測。
4. 只能從上面列出的標籤名稱中選，不要自創新標籤名稱。

拜訪紀錄內容（部分敏感資訊已用方括號遮蔽）：
${fieldsBlock}`;
}

// 台北時區的 YYYY-MM-DD（每日上限計數用，不依賴 Worker 執行所在地的系統時區）。
function taipeiDateStr_() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());
}

// 呼叫 Gemini。金鑰放 header（x-goog-api-key）不放 URL query，避免進到 Cloudflare/瀏覽器的
// 請求日誌。responseMimeType+responseSchema 強制 JSON 輸出、temperature 0、maxOutputTokens
// 200（控制成本與延遲）。
// 2026-11-20 審查修正：gemini-3.5-flash-lite 屬於 Gemini 3.x 系列，官方文件（見下方查證來源）
// 說明 3.x 系列的思考設定改用字串列舉 thinkingConfig.thinkingLevel（minimal/low/medium/high），
// 舊版數值參數 thinkingBudget 屬於 2.x 世代的設計，兩者同時出現在同一次請求會直接被 API 擋下來
// 回 400 Bad Request（"thinking_level and thinking_budget cannot both be set"）。這裡改用
// thinkingLevel:'minimal'（該模型最低的思考程度，對應原本想要的「關閉或壓到最低」）。
// 查證來源：
//   https://ai.google.dev/gemini-api/docs/thinking（Gemini 3.5 Flash-Lite 預設即 MINIMAL，
//     支援 minimal/low/medium/high；「thinking_budget 在 Gemini 3.x 已不建議使用，改用
//     thinking_level 字串列舉」）
//   https://ai.google.dev/api/generate-content（ThinkingConfig 欄位：thinkingLevel 為列舉，
//     REST JSON 範例為 "thinkingConfig": { "thinkingLevel": "low" }）
//
// 2026-11-20 第二輪審查修正（實測 3 次真實呼叫裡有 1 次卡到 6 秒逾時，但另外 2 次都是
// 1~1.2 秒就回應，判斷是 Gemini 本身偶發延遲，不是遮蔽/程式邏輯問題）：單次逾時從 6 秒縮短成
// 3.5 秒、換成「逾時或暫時性錯誤就重試 1 次（最多嘗試 2 次）」，用重試去覆蓋偶發的慢回應，
// 不需要把單次逾時拉得很長去死等。只有 timeout／network_error／HTTP 5xx 這些「值得再試一次」
// 的暫時性錯誤才重試；4xx（通常是我方 payload 或金鑰設定有問題，重試也不會變好）、
// bad_json／empty_response／bad_shape（模型真的回了格式不對的內容，換下一次請求不代表會變好，
// 且這裡重試的目的是處理「暫時連不上/太慢」，不是處理模型輸出品質）都不重試。
// 2026-11-20 第三輪審查調整：3.5秒單次逾時+重試在實測 8 次真實呼叫裡有 2 次連重試都失敗——
// 成功案例的 latencyMs 本身就常態落在 2~3.4 秒，太貼近 3.5 秒門檻，不是單純偶發意外，代表這顆
// 模型正常情況下的回應時間本來就會逼近/偶爾超過 3.5 秒。改成 8 秒，給正常回應留足夠餘裕，重試
// 規則維持不變（只對 timeout/network_error/HTTP 5xx 重試一次，4xx/bad_json/empty_response/
// bad_shape 不重試）。
const TAG_SUGGEST_TIMEOUT_MS_ = 8000;
const TAG_SUGGEST_MAX_ATTEMPTS_ = 2;

function tagSuggestShouldRetry_(error) {
  if (error === 'timeout' || error === 'network_error') return true;
  return /^gemini_http_5\d\d$/.test(String(error || ''));
}

// 單次嘗試——每次呼叫都自己建一個 AbortController／setTimeout，彼此不共用，一次嘗試逾時/結束
// 不會影響到下一次嘗試的計時器狀態。
async function callGeminiAttemptOnce_(env, url, payload) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), TAG_SUGGEST_TIMEOUT_MS_);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    let data;
    try { data = await res.json(); } catch (e) { return { ok: false, error: 'bad_json' }; }
    if (!res.ok) return { ok: false, error: `gemini_http_${res.status}` };
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) return { ok: false, error: 'empty_response' };
    let parsed;
    try { parsed = JSON.parse(text); } catch (e) { return { ok: false, error: 'bad_json' }; }
    if (!parsed || !Array.isArray(parsed.suggestions)) return { ok: false, error: 'bad_shape' };
    return { ok: true, suggestions: parsed.suggestions };
  } catch (e) {
    return { ok: false, error: e.name === 'AbortError' ? 'timeout' : 'network_error' };
  } finally {
    clearTimeout(timeoutId);
  }
}

async function callGeminiForTagSuggest_(env, promptText) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${TAG_SUGGEST_MODEL_}:generateContent`;
  const payload = {
    contents: [{ parts: [{ text: promptText }] }],
    generationConfig: {
      temperature: 0,
      maxOutputTokens: 200,
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          suggestions: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: { tag: { type: 'STRING' }, reason: { type: 'STRING' } },
              required: ['tag', 'reason'],
            },
          },
        },
        required: ['suggestions'],
      },
      thinkingConfig: { thinkingLevel: 'minimal' },
    },
  };

  let attempts = 0;
  let result;
  for (let i = 0; i < TAG_SUGGEST_MAX_ATTEMPTS_; i++) {
    attempts++;
    result = await callGeminiAttemptOnce_(env, url, payload);
    if (result.ok || !tagSuggestShouldRetry_(result.error)) break;
  }
  return { ...result, attempts };
}

async function handleTagSuggest(request, env, ctx) {
  if (request.method !== 'POST') return json({ error: '不支援此 method' }, 405);

  let body;
  try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'bad_request' }, 400); }

  const content = String(body?.content || '');
  const nextAction = String(body?.nextAction || '');
  const urgent = String(body?.urgent || '');
  const purpose = String(body?.purpose || '');
  const storeName = String(body?.storeName || '');

  const combined = [content, nextAction, urgent].filter(Boolean).join('\n');
  const trimmedLen = combined.trim().length;

  // 太短／空字串：不呼叫 AI，直接回空建議（不算失敗）。太長：直接拒絕，不送到 AI。
  if (trimmedLen < 4) return json({ ok: true, suggestions: [] });
  if (combined.length > 600) return json({ ok: false, error: 'input_too_long' }, 400);

  if (!env.GEMINI_API_KEY) return json({ ok: false, error: 'not_configured' }, 503);

  // 每日全域上限（台北時區），只有確定要呼叫 AI 前才讀/寫這把 KV，避免白白浪費寫入量。
  const countKey = `tagsuggest:count:${taipeiDateStr_()}`;
  if (env.TODOS_KV) {
    const currentCount = parseInt((await env.TODOS_KV.get(countKey)) || '0', 10) || 0;
    if (currentCount >= TAG_SUGGEST_DAILY_LIMIT_) return json({ ok: false, error: 'daily_limit' }, 429);
    await env.TODOS_KV.put(countKey, String(currentCount + 1), { expirationTtl: TAG_SUGGEST_COUNT_TTL_SEC_ });
  }

  const allDefs = await fetchTagDefs_(env, ctx);
  const enabledDefs = allDefs.filter(d => d.enabled && d.tag !== '其他');
  const enabledNames = new Set(enabledDefs.map(d => d.tag));

  const maskedFields = {
    content: maskForAi_(content, storeName),
    nextAction: maskForAi_(nextAction, storeName),
    urgent: maskForAi_(urgent, storeName),
    purpose,
  };
  const promptText = buildTagSuggestPrompt_(enabledDefs, maskedFields);

  const t0 = Date.now();
  const result = await callGeminiForTagSuggest_(env, promptText);
  const latencyMs = Date.now() - t0;
  // 只記 ok／耗時／嘗試次數／錯誤代碼，不印拜訪內容或 AI 回應原文。latencyMs 是整個請求的
  // 總耗時（含重試），不是單次嘗試的耗時。
  console.log(`[tag-suggest] ok=${result.ok} latencyMs=${latencyMs} attempts=${result.attempts}${result.ok ? '' : ' error=' + result.error}`);

  if (!result.ok) return json({ ok: false, error: result.error }, 500);

  // 防幻覺：AI 回傳的標籤必須是「啟用中且非其他」清單的子集，其餘一律丟掉。
  const suggestions = (result.suggestions || [])
    .filter(s => s && typeof s.tag === 'string' && enabledNames.has(s.tag))
    .slice(0, 3)
    .map(s => ({ tag: s.tag, reason: String(s.reason || '').slice(0, 60) }));

  return json({ ok: true, suggestions, model: TAG_SUGGEST_MODEL_, latencyMs });
}

// ============================================================
// 報價系統分批3（對話A）：quote-system/TASKS-batch3.md「介面約定」表
// 產品資料來自 build-quote-data.mjs 打包的 QUOTE_PRODUCTS／QUOTE_APPSHEET_GROUPS（見檔頭 import
// 說明），客戶報價本身讀寫走 env.SHEET_ORDER 的「客戶報價」分頁（gviz 讀、GAS 寫），
// 開啟紀錄讀寫走 env.SHEET_VISIT（gas-backend 所在試算表）的「報價開啟紀錄」分頁。
// ============================================================

const QUOTE_SHEET_NAME_ = '客戶報價';
const QUOTE_LOG_SHEET_NAME_ = '報價開啟紀錄';
const QUOTE_PUBLIC_BASE_URL_ = 'https://bh06211301.github.io/quote-system/q.html';

// 2026-12-12 實測踩到的坑：gviz 對「sheet= 指定的分頁名稱不存在」會靜默 fallback 回該試算表
// 的第一個分頁，不會報錯，colMap 也看起來正常（只是變成完全不相關分頁的欄名）。如果那個分頁
// 剛好沒有任何一個我們要的欄位名稱，所有 .get() 都回傳 ''，比對空字串時會「誤把不相關分頁的
// 每一列當成一筆資料」（實測對到「報價開啟紀錄」還沒建出來、fallback 回「拜訪紀錄表」，263列
// 全被當成 報價單號='' 的開啟紀錄）。修法：讀出來的 colMap 至少要命中一個期待欄名，對不到就
// 視為「這個分頁還沒建出來／結構不對」，回空陣列，不要讓呼叫端拿到假資料。
async function fetchGvizRowsExpecting_(sheetId, sheetName, expectedLabel, env, ctx) {
  const { rows, colMap } = await fetchGvizSheet(sheetId, sheetName, env, ctx);
  if (colMap[expectedLabel] === undefined) return [];
  return rows.map(row => ({ get: (label) => row.c[colMap[label]]?.v ?? '' }));
}

async function fetchQuoteRows_(env, ctx) {
  const rows = await fetchGvizRowsExpecting_(env.SHEET_ORDER, QUOTE_SHEET_NAME_, '連結token', env, ctx);
  return rows.map(r => ({
    // 2026-12-13（對話B測出來）：建立時間要先轉成 Y/M/D，不然 gviz 回的是原始 "Date(y,m,d,h,i,s)"
    // 字串，q.html 浮水印直接印出來會變成「僅供XX參考 Date(2026,11,13,1,0,2)」。
    報價ID: r.get('報價ID'), 報價單號: r.get('報價單號'), 建立時間: parseGvizDate(r.get('建立時間')),
    店代號: r.get('店代號'), 店名: r.get('店名'), Customer_ID: r.get('Customer_ID'),
    產品ID: r.get('產品ID'), 報價單價: r.get('報價單價'), 搭贈: r.get('搭贈'),
    整張備註: r.get('整張備註'), 連結token: r.get('連結token'), 狀態: r.get('狀態'),
  })).filter(r => r.報價ID); // 保險再濾一次空報價ID（表頭誤判成資料列的情況）
}

async function fetchQuoteOpenLogRows_(env, ctx) {
  if (!env.SHEET_VISIT) return [];
  try {
    const rows = await fetchGvizRowsExpecting_(env.SHEET_VISIT, QUOTE_LOG_SHEET_NAME_, 'token', env, ctx);
    return rows.map(r => ({
      時間: r.get('時間'), token: r.get('token'), 報價單號: r.get('報價單號'),
      店代號: r.get('店代號'), 頁面: r.get('頁面'), UA摘要: r.get('UA摘要'), IP雜湊: r.get('IP前三段雜湊'),
    })).filter(r => r.時間); // 保險再濾一次空時間（表頭誤判成資料列的情況）
  } catch (e) {
    // 分頁可能還沒被建出來（使用者還沒觸發 setupQuoteLogSheet／還沒有人開過報價連結），
    // 開啟統計視為空，不讓整個端點失敗。
    return [];
  }
}

// 搭贈格式「12+1」→ {buy:12, give:1}；空白／「無」視為沒有贈量（1份不拆）
function parseBonus_(bonus) {
  const s = String(bonus || '').trim();
  if (!s || s === '無') return { buy: 1, give: 0 };
  const m = s.match(/^(\d+)\+(\d+)$/);
  if (!m) return { buy: 1, give: 0 };
  return { buy: parseInt(m[1], 10), give: parseInt(m[2], 10) };
}

// 實際成本＝進價×買量÷(買量＋贈量)，四捨五入到元（SPEC.md §2）。「進價」＝這張報價單的
// 報價單價（業務實際報給這家店的價格），不是 AppSheet 的「成本」或「批發單價」欄——2026-12-14
// 使用者發現的bug：原本錯用了 AppSheet「成本」欄，導致毛利算出來的數字跟報價單價完全無關
// （6B算出650，其實是900-250，250正是AppSheet成本欄，不是用報價單價400算的）。
function computeActualCost_(quotedPrice, bonus) {
  if (quotedPrice === '' || quotedPrice === null || quotedPrice === undefined || isNaN(Number(quotedPrice))) return null;
  const { buy, give } = parseBonus_(bonus);
  if (buy + give <= 0) return Math.round(Number(quotedPrice));
  return Math.round(Number(quotedPrice) * buy / (buy + give));
}

async function sha256Hex_(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

// IP 前三段雜湊（SPEC §3.2）：只雜湊前三段（不含最後一段，降低可逆性），IPv6 退回整串雜湊。
async function hashIpPrefix_(ip) {
  if (!ip) return '';
  const parts = String(ip).split('.');
  const prefix = parts.length === 4 ? parts.slice(0, 3).join('.') : String(ip);
  return (await sha256Hex_(prefix)).slice(0, 16);
}

// 產品圖片（2026-12-12 使用者確認）：不用 AppSheet「產品圖片」欄（那欄存的是 AppSheet 內部
// 圖片參照字串，不是可以直接當 <img src> 用的網址）——改沿用既有 R2 /product-photo/ 機制，
// key＝{產品ID}.jpg（跟盤點登記、店端效期用的是同一組 產品編號2／產品ID 命名，見 CLAUDE.md
// 「Cloudflare Worker 環境變數與 KV / R2」）。回傳相對路徑，前端自己接上目前在打的 Worker
// origin。目前 R2 bucket（pharmacy-product-photos）裡還沒有任何檔案（2026-12-12 實測 list 是
// 空的），所以每個產品現在都還是 404，要等照片真的上傳到 R2 才會顯示出來——這不是程式的問題。
function quotePhotoUrl_(productId) {
  return productId ? `/product-photo/${productId}.jpg` : '';
}

// AppSheet 原始規格字串轉成跟 JSON「顯示規格」同樣風格的簡短標籤（去掉斜線分隔，例："50/粒"→"50粒"）
function cleanSpecLabel_(spec) {
  return String(spec || '').replace(/\//g, '').trim();
}

// 2026-12-12（使用者決定）：同一個檔名有多種包裝規格時，報價選單要列出多個可分開點選的
// 選項；QUOTE_APPSHEET_GROUPS 本來就是「一個規格一組」，這裡只需要知道每個檔名總共展開成
// 幾組，用來決定顯示規格要不要帶上規格字串（只有一組時沿用 JSON 原本寫好的「顯示規格」，
// 比 AppSheet 原始字串好看；多組時才需要靠規格字串分辨，改用 AppSheet 規格）。
function countGroupsPerFile_() {
  const counts = {};
  QUOTE_APPSHEET_GROUPS.forEach(g => { if (g.檔名) counts[g.檔名] = (counts[g.檔名] || 0) + 1; });
  return counts;
}

// GET /api/quote/products：排除停售（目前靠 build-quote-data.mjs 建置時的硬編清單排除，
// AppSheet「停售」欄還沒加，加了之後要讓建置腳本改讀那一欄，見 CLAUDE.md「分批1進度」）。
// 批發單價／建議售價取 AppSheet（QUOTE_APPSHEET_GROUPS，build 時的快照）；品名／產地／分類／
// 特色標籤取產品 JSON（QUOTE_PRODUCTS）；沒有JSON的產品（例：強力褐藻醣膠，2026-12-12 使用者
// 確認還在賣但沒建檔）品名/顯示規格直接用 AppSheet 的，產地/分類/特色標籤留空、沒有詳細頁。
async function handleQuoteProducts(env, ctx) {
  const groupsPerFile = countGroupsPerFile_();
  const products = QUOTE_APPSHEET_GROUPS.map(g => {
    const p = g.檔名 ? QUOTE_PRODUCTS[g.檔名] : null;
    const multiSpec = g.檔名 && groupsPerFile[g.檔名] > 1;
    return {
      產品ID: g.代表產品ID,
      檔名: g.檔名,
      品名: (p ? p['產品名稱'] : g.品名) || '',
      顯示規格: multiSpec || !p ? cleanSpecLabel_(g.規格) : (p['顯示規格'] || cleanSpecLabel_(g.規格)),
      產地: p?.['產地'] || '',
      批發單價: g.批發單價,
      建議售價: g.建議售價 ?? p?.['建議售價'] ?? null,
      產品圖片: quotePhotoUrl_(g.代表產品ID),
      分類: p?.['分類'] || '',
      特色標籤: p?.['特色標籤'] || [],
    };
  });
  return json({ ok: true, products });
}

// GET /api/quote/stores?q=&lat=&lng=：合併正式客戶（新客戶資料表）與開發中店家（篩選分頁）。
function quoteDistanceKm_(lat1, lng1, lat2, lng2) {
  if ([lat1, lng1, lat2, lng2].some(v => v === null || v === undefined || isNaN(v))) return null;
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return Math.round(R * 2 * Math.asin(Math.sqrt(a)) * 10) / 10;
}

async function handleQuoteStores(request, env, ctx) {
  const url = new URL(request.url);
  const q = (url.searchParams.get('q') || '').trim().toLowerCase();
  const lat = parseFloat(url.searchParams.get('lat'));
  const lng = parseFloat(url.searchParams.get('lng'));

  const [pharmaciesRes, screeningRows, quoteRows] = await Promise.all([
    handleGetPharmacies(null, env, ctx).then(r => r.json()).catch(() => ({ pharmacies: [] })),
    fetchScreeningRows_(env, ctx).catch(() => []),
    fetchQuoteRows_(env, ctx).catch(() => []),
  ]);

  // 這家店最近一次報價的建立日期（取「有效」或「已撤回」皆可，只是顯示用，不限狀態）
  const lastQuoteDateByStore = {};
  quoteRows.forEach(r => {
    const key = r.Customer_ID || r.店代號;
    if (!key) return;
    if (!lastQuoteDateByStore[key] || String(r.建立時間) > String(lastQuoteDateByStore[key])) {
      lastQuoteDateByStore[key] = r.建立時間;
    }
  });

  const formalStores = (pharmaciesRes.pharmacies || []).filter(p => !p.deadReason).map(p => ({
    店代號: p.id, 店名: p.name, 類型: '正式', 階段: null, 地址: p.address || '',
    距離km: quoteDistanceKm_(lat, lng, p.lat, p.lng),
    今日清單: false,
    上次報價日: lastQuoteDateByStore[p.id] || null,
  }));
  const devStores = (screeningRows || []).filter(r => r.decision === '要去' && r.stage && r.stage !== '放棄' && r.stage !== '轉正式').map(r => ({
    店代號: r.id, 店名: r.name, 類型: '開發中', 階段: r.stage, 地址: r.address || '',
    距離km: null, // 篩選分頁目前沒有附帶座標，無法算距離
    今日清單: false,
    上次報價日: lastQuoteDateByStore[r.id] || null,
  }));

  let stores = [...formalStores, ...devStores];
  if (q) {
    stores = stores.filter(s =>
      String(s.店名 || '').toLowerCase().includes(q) ||
      String(s.地址 || '').toLowerCase().includes(q)
    );
  }
  if (!isNaN(lat) && !isNaN(lng)) {
    stores.sort((a, b) => (a.距離km ?? Infinity) - (b.距離km ?? Infinity));
  }
  return json({ ok: true, stores });
}

// GET /api/quote/last?store=：該店最近一張「有效」報價
async function handleQuoteLast(request, env, ctx) {
  const url = new URL(request.url);
  const store = url.searchParams.get('store') || '';
  if (!store) return json({ error: '缺少 store 參數' }, 400);

  const rows = (await fetchQuoteRows_(env, ctx)).filter(r =>
    r.狀態 === '有效' && (r.店代號 === store || r.Customer_ID === store)
  );
  if (!rows.length) return json({ ok: true, last: null });

  let latestNo = null, latestTime = '';
  rows.forEach(r => { if (String(r.建立時間) > latestTime) { latestTime = String(r.建立時間); latestNo = r.報價單號; } });
  const items = rows.filter(r => r.報價單號 === latestNo).map(r => ({
    產品ID: r.產品ID, 報價單價: r.報價單價, 搭贈: r.搭贈,
  }));
  return json({ ok: true, last: { 報價單號: latestNo, 日期: latestTime, 品項: items } });
}

// POST /api/quote：寫入客戶報價（轉送 GAS addQuote），body 格式見 TASKS-batch3.md 介面約定表
async function handleQuoteCreate(request, env, ctx) {
  let body;
  try { body = await request.json(); } catch { return json({ error: '請求格式錯誤' }, 400); }
  const { 店代號, 店名, Customer_ID, 品項, 整張備註, requestId } = body;
  if (!店代號) return json({ error: '缺少店代號' }, 400);
  if (!店名) return json({ error: '缺少店名' }, 400);
  if (!Array.isArray(品項) || !品項.length) return json({ error: '缺少報價項目' }, 400);
  if (!env.GAS_VISIT_URL) return json({ error: '缺少 GAS_VISIT_URL（wrangler secret 未設定）' }, 500);

  const gasRes = await fetch(env.GAS_VISIT_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'addQuote', requestId, storeId: 店代號, storeName: 店名, customerId: Customer_ID || '',
      items: 品項.map(it => ({ productId: it.產品ID, price: it.報價單價, bonus: it.搭贈 || '' })),
      note: 整張備註 || '', token: env.PLANNER_API_TOKEN,
    }),
    redirect: 'follow',
  }).then(r => r.json()).catch(e => ({ success: false, error: String(e && e.message || e) }));

  if (!gasRes.success) return json({ error: gasRes.error || '寫入失敗' }, 502);
  await invalidateGvizCache_(env, env.SHEET_ORDER, QUOTE_SHEET_NAME_);
  return json({ ok: true, 報價單號: gasRes.quoteNo, token: gasRes.token, url: `${QUOTE_PUBLIC_BASE_URL_}?t=${gasRes.token}` });
}

// POST /api/quote/revoke：撤回（轉送 GAS revokeQuote）
// 2026-12-14（使用者要求）：接受 token 或 報價單號 任一個定位要撤回哪張（token優先，見
// QuoteActions.js handleRevokeQuote_ 的說明）——同一個報價單號理論上不會重複，但單號產生
// 邏輯之前有撞號問題（已修，見 nextQuoteNo_），token 才是 SPEC 保證唯一的欄位，呼叫端
// 能帶 token 就儘量帶。C（web/api.js）、D（store-drawer.js）要配合改成優先傳 token，
// 不是只傳 報價單號——見這次回報裡列出的檔案/行號。
async function handleQuoteRevoke(request, env, ctx) {
  let body;
  try { body = await request.json(); } catch { return json({ error: '請求格式錯誤' }, 400); }
  const { token, 報價單號 } = body;
  if (!token && !報價單號) return json({ error: '缺少 token 或報價單號' }, 400);
  if (!env.GAS_VISIT_URL) return json({ error: '缺少 GAS_VISIT_URL（wrangler secret 未設定）' }, 500);

  const gasRes = await fetch(env.GAS_VISIT_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'revokeQuote', quoteToken: token, quoteNo: 報價單號, token: env.PLANNER_API_TOKEN }),
    redirect: 'follow',
  }).then(r => r.json()).catch(e => ({ success: false, error: String(e && e.message || e) }));

  if (!gasRes.success) return json({ error: gasRes.error || '撤回失敗' }, 502);
  await invalidateGvizCache_(env, env.SHEET_ORDER, QUOTE_SHEET_NAME_);
  return json({ ok: true, 報價單號: gasRes.quoteNo, updated: gasRes.updated });
}

// 轉正式回填：見 writeScreeningStageStep_() 呼叫處的註解（handleFunnelResult／
// handleFunnelCreateCustomer 轉正式成功後呼叫）
async function backfillQuoteCustomerId_(storeId, customerId, env) {
  if (!env.GAS_VISIT_URL) return { success: false, error: '缺少 GAS_VISIT_URL（wrangler secret 未設定）' };
  const res = await fetch(env.GAS_VISIT_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'backfillQuoteCustomerId', storeId, customerId, token: env.PLANNER_API_TOKEN }),
    redirect: 'follow',
  }).then(r => r.json()).catch(e => ({ success: false, error: String(e && e.message || e) }));
  if (res.success) await invalidateGvizCache_(env, env.SHEET_ORDER, QUOTE_SHEET_NAME_);
  return res;
}

// GET /api/quote/by-store?store=：SmartRoute 店家抽屜「最近報價」用
function isAbnormalQuoteOpen_(logsForQuote) {
  if (!logsForQuote.length) return false;
  const distinctUa = new Set(logsForQuote.map(l => l.UA摘要).filter(Boolean));
  if (distinctUa.size >= 3) return true;
  return logsForQuote.some(l => {
    const m = String(l.時間 || '').match(/(\d{1,2}):\d{2}:\d{2}$/);
    if (!m) return false;
    const hour = parseInt(m[1], 10);
    return hour >= 0 && hour < 6;
  });
}

// 依報價單號分組＋併上開啟統計，handleQuoteByStore／handleQuoteRecent 共用（2026-12-12
// 介面補充：by-store 跟 recent 都要帶 token／url，不要分開各寫一份一樣的分組邏輯）。
function groupQuoteRowsWithStats_(rows, logRows) {
  const byNo = {};
  rows.forEach(r => {
    if (!byNo[r.報價單號]) {
      byNo[r.報價單號] = {
        報價單號: r.報價單號, 日期: r.建立時間, 店代號: r.店代號, 店名: r.店名,
        品項數: 0, 狀態: r.狀態, token: r.連結token,
      };
    }
    byNo[r.報價單號].品項數++;
    // 同一單號的狀態理論上一致（撤回是整單改），萬一不一致以「有效」優先顯示
    if (r.狀態 === '有效') byNo[r.報價單號].狀態 = '有效';
  });

  return Object.values(byNo).map(entry => {
    const logs = logRows.filter(l => l.報價單號 === entry.報價單號);
    const lastOpen = logs.reduce((max, l) => (String(l.時間) > max ? String(l.時間) : max), '');
    return {
      ...entry,
      url: entry.token ? `${QUOTE_PUBLIC_BASE_URL_}?t=${entry.token}` : null,
      開啟次數: logs.length,
      最後開啟: lastOpen || null,
      異常提醒: isAbnormalQuoteOpen_(logs),
    };
  }).sort((a, b) => String(b.日期).localeCompare(String(a.日期)));
}

async function handleQuoteByStore(request, env, ctx) {
  const url = new URL(request.url);
  const store = url.searchParams.get('store') || '';
  if (!store) return json({ error: '缺少 store 參數' }, 400);

  const [quoteRows, logRows] = await Promise.all([fetchQuoteRows_(env, ctx), fetchQuoteOpenLogRows_(env, ctx)]);
  const mine = quoteRows.filter(r => r.店代號 === store || r.Customer_ID === store);
  // by-store：呼叫端已經知道是哪家店，不用重複帶店代號／店名；但要帶 token／url（2026-12-12
  // 介面補充：SmartRoute 抽屜「複製連結」用）
  const result = groupQuoteRowsWithStats_(mine, logRows).map(({ 店代號, 店名, ...rest }) => rest);
  return json({ ok: true, quotes: result });
}

// GET /api/quote/recent?limit=50：最近報價（不分店），手機工具「紀錄」畫面用（2026-12-12 介面補充）
async function handleQuoteRecent(request, env, ctx) {
  const url = new URL(request.url);
  const limit = Math.max(1, Math.min(200, parseInt(url.searchParams.get('limit') || '50', 10) || 50));

  const [quoteRows, logRows] = await Promise.all([fetchQuoteRows_(env, ctx), fetchQuoteOpenLogRows_(env, ctx)]);
  const result = groupQuoteRowsWithStats_(quoteRows, logRows)
    .map(({ token, ...rest }) => rest)
    .slice(0, limit);
  return json({ ok: true, quotes: result });
}

// GET /api/q/:token 與 GET /api/q/:token/product/:檔名：公開端點，只靠 token。
async function handleQuotePublic(request, env, ctx, path) {
  const rest = path.slice('/api/q/'.length); // "{token}" 或 "{token}/product/{檔名}"
  const segs = rest.split('/').filter(Boolean);
  const token = decodeURIComponent(segs[0] || '');
  if (!token) return json({ error: '缺少 token' }, 400);

  const quoteRows = (await fetchQuoteRows_(env, ctx)).filter(r => r.連結token === token);
  const activeRows = quoteRows.filter(r => r.狀態 === '有效');
  if (!activeRows.length) return json({ error: '此報價已失效或不存在' }, 404);

  // 產品ID -> 所屬的那組（含檔名/建議售價），從 QUOTE_APPSHEET_GROUPS 的「全部產品ID」
  // 展開——不是只用代表產品ID，因為報價表裡實際存的可能是同組裡任何一個包裝款式的ID
  // （見 build-quote-data.mjs「全部產品ID」欄位說明）。
  const groupByProductId = {};
  QUOTE_APPSHEET_GROUPS.forEach(g => { (g.全部產品ID || []).forEach(id => { groupByProductId[id] = g; }); });
  const idToKey = {};
  Object.values(groupByProductId).forEach(g => { if (g.檔名) g.全部產品ID.forEach(id => { idToKey[id] = g.檔名; }); });

  const ip = request.headers.get('CF-Connecting-IP') || '';
  const ua = (request.headers.get('User-Agent') || '').slice(0, 120);
  const ipHash = await hashIpPrefix_(ip);

  if (segs[1] === 'product' && segs[2]) {
    const wantedKey = decodeURIComponent(segs[2]);
    const row = activeRows.find(r => idToKey[r.產品ID] === wantedKey);
    if (!row) return json({ error: '此報價內沒有這個產品，或報價已失效' }, 404);
    const productJson = QUOTE_PRODUCTS[wantedKey];
    if (!productJson) return json({ error: '找不到產品資料' }, 404);

    if (env.GAS_VISIT_URL) {
      ctx.waitUntil(fetch(env.GAS_VISIT_URL, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'logQuoteOpen', quoteToken: token, quoteNo: row.報價單號, storeId: row.店代號, page: wantedKey, ua, ipHash, token: env.PLANNER_API_TOKEN }),
        redirect: 'follow',
      }).catch(() => {}));
    }

    return json({
      ok: true, 店名: row.店名,
      ...productJson,
      報價單價: row.報價單價, 搭贈: row.搭贈,
    });
  }

  if (segs[1]) return json({ error: '不支援的路徑' }, 404);

  const first = activeRows[0];
  const items = activeRows.map(r => {
    const g = groupByProductId[r.產品ID];
    const key = g?.檔名 || null;
    const p = key ? QUOTE_PRODUCTS[key] : null;
    const actualCost = computeActualCost_(r.報價單價, r.搭贈);
    const suggestedPrice = (g?.建議售價 ?? null) ?? p?.['建議售價'] ?? null;
    return {
      產品ID: r.產品ID, 檔名: key,
      品名: p?.['產品名稱'] || g?.品名 || '', 顯示規格: p?.['顯示規格'] || cleanSpecLabel_(g?.規格) || '', 產地: p?.['產地'] || '',
      特色標籤: p?.['特色標籤'] || [],
      報價單價: r.報價單價, 搭贈: r.搭贈,
      建議售價: suggestedPrice,
      實際成本: actualCost,
      毛利: (suggestedPrice !== null && actualCost !== null) ? (suggestedPrice - actualCost) : null,
      產品圖片: quotePhotoUrl_(r.產品ID),
    };
  });

  if (env.GAS_VISIT_URL) {
    ctx.waitUntil(fetch(env.GAS_VISIT_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'logQuoteOpen', quoteToken: token, quoteNo: first.報價單號, storeId: first.店代號, page: '報價頁', ua, ipHash, token: env.PLANNER_API_TOKEN }),
      redirect: 'follow',
    }).catch(() => {}));
  }

  return json({ ok: true, 店名: first.店名, 報價單號: first.報價單號, 日期: first.建立時間, 整張備註: first.整張備註, 品項: items });
}

// ============================================================
// 工具函式
// ============================================================
function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: CORS_HEADERS
  });
}
