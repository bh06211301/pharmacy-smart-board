// ============================================================
// Worker 存取保護（分支 feature/worker-access-guard，2026-11-30）：每台裝置存取金鑰 + CORS 限制。
// 不依賴 DOM／fetch／Worker 執行環境，純函式，方便單元測試（tools/test-worker-access-guard.mjs
// 直接 import 這個檔案）。worker.js 只負責呼叫這裡的函式、讀 env、組 Response，判斷邏輯都在這裡。
//
// 模式（env.ACCESS_GUARD_MODE，預設 observe）：
//   off      — 不檢查金鑰，完全跳過（等同這個功能關閉）
//   observe  — 不擋：缺金鑰／錯金鑰一樣放行，只標記 outcome 供 worker.js 記錄次數，不擋任何人
//   enforce  — 缺金鑰／錯金鑰回 401，只有金鑰正確或路由本身在白名單內才放行
// 這三種以外的值（含空字串、拼錯）一律視為 observe（安全預設：寧可暫時沒保護，不要因為設定打錯字
// 就把所有人擋在外面）。
//
// 白名單（不論模式一律放行，不檢查金鑰）：
//   /health            — 健康檢查，可能被外部監控工具呼叫，不會帶自訂標頭
//   /product-photo/*   — 給 <img src> 直接載入的縮圖，瀏覽器不會幫 <img> 附加自訂標頭
// OPTIONS 預檢請求不受此保護影響（CORS 本身的機制，由 worker.js 在呼叫 evaluateAccessGuard_ 前
// 就直接回應，這裡的 evaluateAccessGuard_ 對 method==='OPTIONS' 一樣回放行以防呼叫方式改變）。
// ============================================================

export const ACCESS_KEY_HEADER_ = 'X-Access-Key';
export const ACCESS_GUARD_RESPONSE_HEADER_ = 'X-Access-Guard';

export const ACCESS_GUARD_PUBLIC_PATHS_ = ['/health'];
// /api/q/ 加於 2026-12-12（報價系統分批3，見 ../quote-system/TASKS-batch3.md 對話A）：藥師
// 在手機上開報價連結不會帶 X-Access-Key，只靠 token 本身（撤回或不存在回404），必須放行。
export const ACCESS_GUARD_PUBLIC_PREFIXES_ = ['/product-photo/', '/api/q/'];

export const DEFAULT_ALLOWED_ORIGIN_ = 'https://bh06211301.github.io';

export function isAccessGuardPublicPath_(path) {
  const p = String(path || '');
  if (ACCESS_GUARD_PUBLIC_PATHS_.includes(p)) return true;
  return ACCESS_GUARD_PUBLIC_PREFIXES_.some(prefix => p.startsWith(prefix));
}

export function normalizeAccessGuardMode_(raw) {
  const v = String(raw || '').trim().toLowerCase();
  if (v === 'off') return 'off';
  if (v === 'enforce') return 'enforce';
  return 'observe';
}

// 固定時間比較，避免金鑰比對的時間差被用來逐字猜金鑰。長度不同一樣要跑完整個迴圈（用較長的
// 長度跑，缺的字元補 0），不能因為長度不同就提早 return。
export function constantTimeEqual_(a, b) {
  const sa = String(a ?? '');
  const sb = String(b ?? '');
  const lenDiffers = sa.length !== sb.length ? 1 : 0;
  const maxLen = Math.max(sa.length, sb.length, 1);
  let diff = 0;
  for (let i = 0; i < maxLen; i++) {
    const ca = i < sa.length ? sa.charCodeAt(i) : 0;
    const cb = i < sb.length ? sb.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0 && lenDiffers === 0;
}

// 回傳 { allow, shouldBlock, outcome, mode }
//   outcome: 'off' | 'public' | 'preflight' | 'unconfigured' | 'ok' | 'missing' | 'wrong'
//   shouldBlock 只有 enforce 模式下缺金鑰／錯金鑰才會是 true；其餘情況一律 false（observe/off
//   模式即使 outcome 是 missing/wrong 也不擋，只是標記起來讓 worker.js 記錄次數）。
export function evaluateAccessGuard_({ mode, method, path, providedKey, expectedKey }) {
  const normalizedMode = normalizeAccessGuardMode_(mode);

  if (String(method || '').toUpperCase() === 'OPTIONS') {
    return { allow: true, shouldBlock: false, outcome: 'preflight', mode: normalizedMode };
  }
  if (isAccessGuardPublicPath_(path)) {
    return { allow: true, shouldBlock: false, outcome: 'public', mode: normalizedMode };
  }
  if (normalizedMode === 'off') {
    return { allow: true, shouldBlock: false, outcome: 'off', mode: normalizedMode };
  }
  if (!expectedKey) {
    // Worker secret 還沒設定——不能因為忘了設定就把所有人擋在外面，視同未啟用，但 outcome
    // 標記成 unconfigured 方便從記錄裡發現「忘了 wrangler secret put」。
    return { allow: true, shouldBlock: false, outcome: 'unconfigured', mode: normalizedMode };
  }
  if (!providedKey) {
    return { allow: normalizedMode !== 'enforce', shouldBlock: normalizedMode === 'enforce', outcome: 'missing', mode: normalizedMode };
  }
  if (!constantTimeEqual_(providedKey, expectedKey)) {
    return { allow: normalizedMode !== 'enforce', shouldBlock: normalizedMode === 'enforce', outcome: 'wrong', mode: normalizedMode };
  }
  return { allow: true, shouldBlock: false, outcome: 'ok', mode: normalizedMode };
}

// ---------- CORS ----------
//
// 2026-11-30 修正輪：CORS 來源限制跟存取金鑰拆成兩個獨立開關（env.CORS_RESTRICT，預設 off）。
// 理由：金鑰機制可以先 observe 再 enforce 慢慢上線，但 CORS 來源限制是「立刻生效、沒有中間
// 狀態」的——只要 ALLOWED_ORIGIN 漏列一個合法來源，那個來源會立刻壞掉，沒有觀察期可言。拆開
// 之後，上線順序才能先開金鑰觀察，確認 ALLOWED_ORIGIN 清單正確後，才跟金鑰 enforce 一起（或
// 分別）打開 CORS 限制。
//   CORS_RESTRICT=off（預設）：Access-Control-Allow-Origin 固定回 '*'，跟這個功能上線前的行為
//                              完全相同——即使 ALLOWED_ORIGIN 設錯/漏列，也不會讓任何來源壞掉。
//   CORS_RESTRICT=on          ：只有 ALLOWED_ORIGIN 清單內的來源才會拿到 Access-Control-Allow-
//                              Origin（原樣回傳該來源）；不在清單內的來源則完全不回這個標頭
//                              （瀏覽器端就會擋下，讀不到回應內容——這是真的限制，不是誤判）。
// Access-Control-Allow-Headers／Allow-Methods／Max-Age／Expose-Headers 這幾個跟「CORS 來源限制」
// 是兩件事（來源限制只管 Allow-Origin），不受 CORS_RESTRICT 影響，一律都加，讓金鑰標頭跟預檢
// 快取在 CORS_RESTRICT 開關前後都正常運作。

export function normalizeCorsRestrict_(raw) {
  const v = String(raw || '').trim().toLowerCase();
  return v === 'on' || v === 'true' || v === '1';
}

// env.ALLOWED_ORIGIN 支援逗號分隔多個來源（例如正式網域 + 開發用 localhost）。
export function parseOriginList_(raw) {
  return String(raw || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
}

export function buildAllowedOriginList_(allowedOriginRaw, devOrigin) {
  const list = parseOriginList_(allowedOriginRaw);
  if (devOrigin && !list.includes(devOrigin)) list.push(devOrigin);
  return list;
}

// CORS_RESTRICT=on 時：白名單內的 Origin 原樣回傳；不在白名單（含沒有送 Origin 的非瀏覽器
// 呼叫端）回傳空字串，呼叫端不會得到 Access-Control-Allow-Origin 標頭。
export function resolveCorsOrigin_(requestOrigin, allowedOrigins) {
  if (requestOrigin && Array.isArray(allowedOrigins) && allowedOrigins.includes(requestOrigin)) {
    return requestOrigin;
  }
  return '';
}

// 把算出來的 corsHeaders／X-Access-Guard 蓋到一個既有的 Headers 物件上（就地修改並回傳）。
// 2026-11-30 修正輪踩過的坑：routeRequest_() 回來的 Response 可能已經帶著 json() 用靜態
// CORS_HEADERS 組出來的舊 'Access-Control-Allow-Origin: *'。CORS_RESTRICT=on 且來源不在白
// 名單時，新算出來的 corsHeaders 故意不含這個 key（代表「不給」）；如果只用 forEach 去 set
// 新值，沒有這個 key 的狀況下舊的 '*' 會原封不動留著，等於白限制了——所以一定要先刪掉舊值，
// 再視新算出來的 corsHeaders 有沒有這個 key 決定要不要補回去。獨立成函式方便測試（headers
// 參數需要是真的 Headers 實例，不是 plain object，才有 delete/set/get 可用）。
export function applyGuardResponseHeaders_(headers, corsHeaders, guardOutcome) {
  headers.delete('Access-Control-Allow-Origin');
  Object.entries(corsHeaders).forEach(([k, v]) => headers.set(k, v));
  if (guardOutcome) headers.set(ACCESS_GUARD_RESPONSE_HEADER_, guardOutcome);
  return headers;
}

export function buildCorsHeaders_(requestOrigin, allowedOrigins, opts) {
  const corsRestrict = !!(opts && opts.corsRestrict);
  const maxAgeSeconds = (opts && opts.maxAgeSeconds) || 86400;
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': `Content-Type, ${ACCESS_KEY_HEADER_}`,
    'Access-Control-Expose-Headers': ACCESS_GUARD_RESPONSE_HEADER_,
    'Access-Control-Max-Age': String(maxAgeSeconds),
    'Content-Type': 'application/json',
  };
  if (!corsRestrict) {
    headers['Access-Control-Allow-Origin'] = '*';
    return headers;
  }
  const origin = resolveCorsOrigin_(requestOrigin, allowedOrigins);
  if (origin) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}
