// ============================================================
// 前端共用：Worker 存取金鑰（feature/worker-access-guard，2026-11-30，含修正輪）。
// 跟 worker-url.js 一樣的做法：集中寫一次，所有頁面載入這個檔案就自動生效，不用去改散落各處
// 的 fetch(WORKER + ...) 呼叫點（field-v2.html 一份就有 28 處）。
//
// 做法：monkey-patch window.fetch，只對「打到 Worker 來源（origin）」的請求自動附加 X-Access-Key
// 標頭（本機沒存金鑰就不附加——observe 模式下這樣完全不影響任何人；Google Maps/Gemini/Places/
// GAS 等其他網域的請求不受影響，不會把金鑰洩漏給第三方網址）。
//
// 【修正輪（2026-11-30）新增】
// 1. 不再只靠「收到 401 才跳提示」——所有模式下都會在畫面上放一個固定的小角標（🔑 存取金鑰：
//    已設定／未設定），點了可以輸入/檢視狀態/清除/驗證，不用等到真的被擋才知道要設定。
// 2. 判斷「是不是打 Worker」改用真正的 origin 比較（new URL(...).origin），不是字串 startsWith
//    前綴比對——避免類似 https://still-meadow-0efd.bh06211301.workers.dev.evil.example 這種
//    字串前綴相同但其實是別的網域被誤判成 Worker。能處理字串、URL 物件、Request 物件、相對路徑
//    四種 fetch() 輸入形式。
// 3. 不覆蓋呼叫端已經自己設定的同名標頭；不改變 method/body/signal/keepalive/credentials 等
//    選項；任何判斷/附加標頭過程中的錯誤都直接回退到原始 fetch 呼叫，不讓頁面壞掉。
// 4. localStorage 存取失敗（例如私密瀏覽模式封鎖）時退回只存在記憶體（這次瀏覽期間still有效，
//    重新整理後才會不見），不會整個功能直接失效。
//
// 使用方式：每個會打 Worker 的頁面，在呼叫 Worker 之前的位置加一行
//   <script src="access-key-client.js"></script>
// 不需要搭配 worker-url.js，兩者可以都有、也可以只有其中一個；這個檔案自己知道正式 Worker
// 來源跟常見本機開發來源（wrangler dev 預設 127.0.0.1:8787），加上 window.SR_WORKER_URL（如果
// 該頁已經載入 worker-url.js）跟各頁自己寫死的 const WORKER（field.html/field-v2.html/
// index.html/line-notes.html/pharmacy-profile.html/inventory.html 這 6 個頁面）——這 6 個頁面
// 的 WORKER 值跟這裡的 KNOWN_WORKER_ORIGINS_ 寫的是同一個網址字串，不需要它們額外做任何事，
// origin 比較時自然就會命中。
//
// 純邏輯（URL 判斷、標頭合併、驗證結果文字）都寫成不碰 DOM／localStorage 的獨立函式，方便直接
// 測試（tools/test-worker-access-guard.mjs 直接 import 這個檔案；Node 用 module.exports 走
// CommonJS 互通，瀏覽器用 window.AccessKeyClient，兩邊共用同一份程式碼，不是複製兩份）。
// ============================================================
(function () {
  const STORAGE_KEY_ = 'smartroute_access_key';
  const HEADER_NAME_ = 'X-Access-Key';
  const GUARD_HEADER_NAME_ = 'X-Access-Guard';
  const KNOWN_WORKER_ORIGINS_ = [
    'https://still-meadow-0efd.bh06211301.workers.dev',
    'http://127.0.0.1:8787',
    'http://localhost:8787',
  ];

  // ---------- 純函式（可測試，不碰 DOM/localStorage/fetch） ----------

  // 把 fetch() 可能收到的各種 input 轉成一個 URL 字串：字串本身、URL 物件（.href）、
  // Request 物件（.url）；其他型態一律轉字串（最後會解析失敗，isWorkerUrl_ 回 false，不當作
  // Worker 請求處理，比誤判成 Worker 更安全）。
  function toUrlString_(input) {
    if (typeof input === 'string') return input;
    if (typeof URL !== 'undefined' && input instanceof URL) return input.href;
    if (input && typeof input.url === 'string') return input.url; // Request 物件
    return String(input == null ? '' : input);
  }

  // 用 new URL() 算出真正的 origin（scheme+host+port），不是字串前綴比對——避免
  // "https://A.workers.dev.evil.example" 這種字串前綴相同但其實是別的網域被誤判。
  // baseHref 給相對路徑用（瀏覽器環境永遠是 location.href；Node 測試沒有 location，相對路徑
  // 解析不出 origin 時回空字串，isWorkerUrl_ 會回 false——這是對的：這個專案裡打 Worker 一律
  // 用絕對網址，相對路徑本來就是同頁來源的請求，不可能是 Worker）。
  function originOf_(urlString, baseHref) {
    try { return new URL(urlString, baseHref || undefined).origin; }
    catch (e) { return ''; }
  }

  function isWorkerUrl_(input, extraOrigins, baseHref) {
    const origin = originOf_(toUrlString_(input), baseHref);
    if (!origin) return false;
    const candidates = KNOWN_WORKER_ORIGINS_.concat(Array.isArray(extraOrigins) ? extraOrigins.filter(Boolean) : []);
    return candidates.some(c => originOf_(c) === origin);
  }

  // 算出這次 fetch 該用的 headers：以 init.headers（若有）或 input 是 Request 時的
  // input.headers 當底，金鑰已經有同名標頭就不覆蓋，沒有金鑰就完全不動。回傳 Headers 物件；
  // 其餘 method/body/signal/keepalive/credentials 等欄位呼叫端自己從 init 原樣帶過去，這個
  // 函式不碰、也不需要知道。
  function buildMergedHeaders_(input, init, key) {
    let base;
    if (init && init.headers !== undefined) base = init.headers;
    else if (typeof Request !== 'undefined' && input instanceof Request) base = input.headers;
    const headers = new Headers(base || {});
    if (key && !headers.has(HEADER_NAME_)) headers.set(HEADER_NAME_, key);
    return headers;
  }

  // /access-check（或任何非白名單路由）回應的 X-Access-Guard 值轉成畫面文字。
  function describeAccessCheckOutcome_(outcome) {
    switch (outcome) {
      case 'ok': return '金鑰正確';
      case 'missing': return '尚未輸入金鑰';
      case 'wrong': return '金鑰不正確';
      case 'off': return '目前未啟用金鑰檢查（off 模式）';
      case 'unconfigured': return '伺服器尚未設定金鑰（ACCESS_KEY 未設定）';
      case '': return '無法驗證（連不到伺服器或標頭被瀏覽器擋住）';
      default: return `未知狀態（${outcome}）`;
    }
  }

  function describeKeyStatus_(hasKey) {
    return hasKey ? '已設定' : '未設定';
  }

  // ---------- localStorage 存取：失敗就退回只存記憶體（這次頁面存活期間還能用，重新整理後消失） ----------

  let memoryKeyFallback_ = '';
  function getStoredKey_() {
    try {
      const v = localStorage.getItem(STORAGE_KEY_);
      return v == null ? memoryKeyFallback_ : v;
    } catch (e) {
      return memoryKeyFallback_;
    }
  }
  function setStoredKey_(key) {
    const v = String(key || '');
    memoryKeyFallback_ = v;
    try { localStorage.setItem(STORAGE_KEY_, v); } catch (e) { /* 存不進去就退回只存記憶體 */ }
  }
  function clearStoredKey_() {
    memoryKeyFallback_ = '';
    try { localStorage.removeItem(STORAGE_KEY_); } catch (e) { /* 同上 */ }
  }

  // ---------- 取得這個頁面該用的 Worker 來源（給 /access-check 驗證用；跟 worker-url.js 同一套判斷） ----------

  function resolveWorkerBase_() {
    try {
      if (window.SR_WORKER_URL) return window.SR_WORKER_URL;
      if (['localhost', '127.0.0.1', ''].includes(location.hostname)) return 'http://127.0.0.1:8787';
    } catch (e) { /* 取不到 location 就用預設值 */ }
    return KNOWN_WORKER_ORIGINS_[0];
  }

  // ---------- 金鑰設定面板（固定小角標，所有模式都顯示，不是只有 401 才跳出來） ----------

  let panelEl_ = null;
  function closeKeyPanel_() {
    try { if (panelEl_) { panelEl_.remove(); panelEl_ = null; } } catch (e) {}
  }

  async function runAccessCheck_() {
    try {
      const base = resolveWorkerBase_();
      const res = await window.fetch(base + '/access-check');
      return describeAccessCheckOutcome_(res.headers.get(GUARD_HEADER_NAME_) || '');
    } catch (e) {
      return describeAccessCheckOutcome_('');
    }
  }

  function openKeyPanel_(initialMessage) {
    try {
      closeKeyPanel_();
      const hasKey = !!getStoredKey_();
      const wrap = document.createElement('div');
      wrap.setAttribute('style', [
        'position:fixed', 'left:12px', 'right:12px', 'bottom:48px', 'z-index:999999',
        'max-width:360px', 'margin:0 auto', 'background:#fff', 'color:#1a1a1a',
        'border:1px solid #888', 'border-radius:10px', 'box-shadow:0 2px 12px rgba(0,0,0,.25)',
        'padding:12px 14px', 'font-size:14px', 'font-family:system-ui,-apple-system,sans-serif',
      ].join(';'));
      wrap.innerHTML = `
        <div style="margin-bottom:6px;font-weight:600;">🔑 存取金鑰（${describeKeyStatus_(hasKey)}）</div>
        <div data-role="msg" style="margin-bottom:8px;color:#555;">${initialMessage ? String(initialMessage) : '未驗證'}</div>
        <input type="password" placeholder="輸入存取金鑰" autocomplete="off" style="width:100%;box-sizing:border-box;padding:6px 8px;margin-bottom:8px;border:1px solid #ccc;border-radius:6px;">
        <div style="display:flex;gap:6px;">
          <button data-act="save" style="flex:1;padding:6px 6px;border:none;border-radius:6px;background:#2a6;color:#fff;">儲存並驗證</button>
          <button data-act="check" style="flex:1;padding:6px 6px;border:1px solid #ccc;border-radius:6px;background:#fff;">重新驗證</button>
          <button data-act="clear" style="padding:6px 8px;border:1px solid #ccc;border-radius:6px;background:#fff;">清除</button>
          <button data-act="dismiss" style="padding:6px 10px;border:1px solid #ccc;border-radius:6px;background:#fff;">×</button>
        </div>
      `;
      document.body.appendChild(wrap);
      panelEl_ = wrap;
      const input = wrap.querySelector('input');
      const msgEl = wrap.querySelector('[data-role="msg"]');
      const setMsg = (text) => { try { msgEl.textContent = text; } catch (e) {} };

      wrap.querySelector('[data-act="save"]').addEventListener('click', async () => {
        const v = input.value.trim();
        input.value = ''; // 金鑰不留在輸入框畫面上
        setStoredKey_(v);
        setMsg('驗證中…');
        setMsg(await runAccessCheck_());
        renderBadge_();
      });
      wrap.querySelector('[data-act="check"]').addEventListener('click', async () => {
        setMsg('驗證中…');
        setMsg(await runAccessCheck_());
      });
      wrap.querySelector('[data-act="clear"]').addEventListener('click', () => {
        clearStoredKey_();
        setMsg('已清除');
        renderBadge_();
      });
      wrap.querySelector('[data-act="dismiss"]').addEventListener('click', closeKeyPanel_);
    } catch (e) { /* 面板顯示失敗不影響頁面其他功能 */ }
  }

  // ---------- 固定角標：所有模式（off/observe/enforce）都顯示，不等 401 才出現 ----------

  let badgeEl_ = null;
  function renderBadge_() {
    try {
      if (badgeEl_) { badgeEl_.remove(); badgeEl_ = null; }
      const hasKey = !!getStoredKey_();
      const badge = document.createElement('div');
      badge.setAttribute('style', [
        'position:fixed', 'right:10px', 'bottom:10px', 'z-index:999998',
        'background:#1a1a1a', 'color:#fff', 'padding:6px 10px', 'border-radius:999px',
        'font-size:12px', 'font-family:system-ui,-apple-system,sans-serif', 'cursor:pointer',
        'box-shadow:0 1px 6px rgba(0,0,0,.3)', 'opacity:.85', 'user-select:none',
      ].join(';'));
      badge.setAttribute('title', '點擊設定/檢視 Worker 存取金鑰');
      badge.textContent = `🔑 存取金鑰：${describeKeyStatus_(hasKey)}`;
      badge.addEventListener('click', () => {
        if (panelEl_) closeKeyPanel_();
        else openKeyPanel_();
      });
      document.body.appendChild(badge);
      badgeEl_ = badge;
    } catch (e) { /* 角標顯示失敗不影響頁面其他功能 */ }
  }

  function installKeyStatusWidget_() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const render = () => renderBadge_();
    if (document.body) render();
    else document.addEventListener('DOMContentLoaded', render, { once: true });
  }

  // ---------- 掛上 window.fetch（只掛一次，避免多個 <script> 載入時重複包裝） ----------

  function installFetchPatch_() {
    if (typeof window === 'undefined' || typeof window.fetch !== 'function') return;
    if (window.__accessKeyFetchPatched__) return;
    window.__accessKeyFetchPatched__ = true;
    const originalFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
      let patchedInit = init;
      let isWorker = false;
      try {
        const extraOrigins = window.SR_WORKER_URL ? [window.SR_WORKER_URL] : [];
        isWorker = isWorkerUrl_(input, extraOrigins, location.href);
        if (isWorker) {
          const key = getStoredKey_();
          if (key) {
            const headers = buildMergedHeaders_(input, init, key);
            patchedInit = { ...(init || {}), headers };
          }
        }
      } catch (e) {
        // 判斷/附加標頭本身出錯，一律退回原始 init，不要讓這個功能擋住原本的請求。
        patchedInit = init;
      }

      return originalFetch(input, patchedInit).then(res => {
        try {
          if (isWorker && res.status === 401) {
            openKeyPanel_('金鑰錯誤或已更換，請重新輸入');
          }
        } catch (e) { /* 提示顯示失敗不影響回應本身 */ }
        return res;
      });
    };
  }

  const api = {
    toUrlString_, originOf_, isWorkerUrl_, buildMergedHeaders_,
    describeAccessCheckOutcome_, describeKeyStatus_,
    getStoredKey_, setStoredKey_, clearStoredKey_,
  };
  if (typeof window !== 'undefined') {
    window.AccessKeyClient = api;
    installFetchPatch_();
    installKeyStatusWidget_();
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})();
