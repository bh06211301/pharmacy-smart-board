// ============================================================
// 前端共用：Worker 存取金鑰（feature/worker-access-guard，2026-11-30）。
// 跟 worker-url.js 一樣的做法：集中寫一次，所有頁面載入這個檔案就自動生效，不用去改散落各處
// 的 fetch(WORKER + ...) 呼叫點（field-v2.html 一份就有 28 處）。
//
// 做法：monkey-patch window.fetch，只對「打到 Worker 網址」的請求自動附加 X-Access-Key 標頭
// （本機沒存金鑰就不附加——observe 模式下這樣完全不影響任何人；Maps/Gemini/Places 等其他網址
// 的請求不受影響，不會把金鑰洩漏給第三方網址）。收到 401 時跳出小提示讓使用者重新輸入金鑰，
// 不阻擋畫面、不丟出未捕捉的錯誤。
//
// 使用方式：每個會打 Worker 的頁面，在呼叫 Worker 之前的位置加一行
//   <script src="access-key-client.js"></script>
// 不需要搭配 worker-url.js，兩者可以都有、也可以只有其中一個；這個檔案自己知道正式 Worker
// 網址跟常見本機開發網址（wrangler dev 預設 127.0.0.1:8787），加上 window.SR_WORKER_URL
// （如果該頁已經載入 worker-url.js 的話）一起判斷。
//
// 純邏輯（金鑰格式、要不要附加標頭、要不要判定為 Worker 網址、要不要顯示金鑰錯誤提示）都寫成
// 不碰 DOM／localStorage 的獨立函式，方便直接測試（tools/test-worker-access-guard.mjs 直接
// import 這個檔案；Node 用 module.exports 走 CommonJS 互通，瀏覽器用 window.AccessKeyClient，
// 兩邊共用同一份程式碼，不是複製兩份）。
// ============================================================
(function () {
  const STORAGE_KEY_ = 'smartroute_access_key';
  const HEADER_NAME_ = 'X-Access-Key';
  const KNOWN_WORKER_ORIGINS_ = [
    'https://still-meadow-0efd.bh06211301.workers.dev',
    'http://127.0.0.1:8787',
    'http://localhost:8787',
  ];

  // ---------- 純函式（可測試，不碰 DOM/localStorage/fetch） ----------

  function isWorkerUrl_(url, extraOrigins) {
    const s = String(url || '');
    const origins = KNOWN_WORKER_ORIGINS_.concat(Array.isArray(extraOrigins) ? extraOrigins.filter(Boolean) : []);
    return origins.some(origin => origin && s.startsWith(origin));
  }

  function buildKeyHeaders_(key) {
    return key ? { [HEADER_NAME_]: key } : {};
  }

  // 把金鑰標頭併進既有的 fetch init（不改動傳入物件本身，回傳新的物件）。
  function attachKeyToInit_(init, key) {
    const base = init || {};
    if (!key) return base;
    const headers = new Headers(base.headers || {});
    headers.set(HEADER_NAME_, key);
    return { ...base, headers };
  }

  function is401_(status) {
    return status === 401;
  }

  // ---------- localStorage 存取（try/catch 包起來，失敗就當沒有金鑰，不丟錯） ----------

  function getStoredKey_() {
    try { return localStorage.getItem(STORAGE_KEY_) || ''; } catch { return ''; }
  }
  function setStoredKey_(key) {
    try { localStorage.setItem(STORAGE_KEY_, String(key || '')); } catch { /* 存不進去就算了，不影響其他功能 */ }
  }
  function clearStoredKey_() {
    try { localStorage.removeItem(STORAGE_KEY_); } catch { /* 同上 */ }
  }

  // ---------- 401 提示 UI（純 DOM，不依賴各頁既有的 CSS/toast，失敗不影響頁面其他功能） ----------

  let promptEl_ = null;
  function showKeyPrompt_(message) {
    try {
      if (promptEl_) { promptEl_.remove(); promptEl_ = null; }
      const wrap = document.createElement('div');
      wrap.setAttribute('style', [
        'position:fixed', 'left:12px', 'right:12px', 'bottom:12px', 'z-index:999999',
        'max-width:360px', 'margin:0 auto', 'background:#fff', 'color:#1a1a1a',
        'border:1px solid #d33', 'border-radius:10px', 'box-shadow:0 2px 12px rgba(0,0,0,.2)',
        'padding:12px 14px', 'font-size:14px', 'font-family:system-ui,-apple-system,sans-serif',
      ].join(';'));
      wrap.innerHTML = `
        <div style="margin-bottom:8px;">⚠ ${message}</div>
        <input type="password" placeholder="輸入存取金鑰" style="width:100%;box-sizing:border-box;padding:6px 8px;margin-bottom:8px;border:1px solid #ccc;border-radius:6px;">
        <div style="display:flex;gap:8px;">
          <button data-act="save" style="flex:1;padding:6px 8px;border:none;border-radius:6px;background:#2a6;color:#fff;">儲存</button>
          <button data-act="clear" style="flex:1;padding:6px 8px;border:1px solid #ccc;border-radius:6px;background:#fff;">清除金鑰</button>
          <button data-act="dismiss" style="padding:6px 10px;border:1px solid #ccc;border-radius:6px;background:#fff;">×</button>
        </div>
      `;
      document.body.appendChild(wrap);
      promptEl_ = wrap;
      const input = wrap.querySelector('input');
      wrap.querySelector('[data-act="save"]').addEventListener('click', () => {
        setStoredKey_(input.value.trim());
        wrap.remove(); promptEl_ = null;
      });
      wrap.querySelector('[data-act="clear"]').addEventListener('click', () => {
        clearStoredKey_();
        wrap.remove(); promptEl_ = null;
      });
      wrap.querySelector('[data-act="dismiss"]').addEventListener('click', () => {
        wrap.remove(); promptEl_ = null;
      });
    } catch (e) { /* UI 顯示失敗不影響頁面其他功能，靜默略過 */ }
  }

  // ---------- 掛上 window.fetch（只掛一次，避免多個 <script> 載入時重複包裝） ----------

  function installFetchPatch_() {
    if (typeof window === 'undefined' || typeof window.fetch !== 'function') return;
    if (window.__accessKeyFetchPatched__) return;
    window.__accessKeyFetchPatched__ = true;
    const originalFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
      let url = '';
      let patchedInit = init;
      try {
        url = typeof input === 'string' ? input : (input && input.url) || '';
        const extraOrigins = window.SR_WORKER_URL ? [window.SR_WORKER_URL] : [];
        if (isWorkerUrl_(url, extraOrigins)) {
          const key = getStoredKey_();
          if (key) patchedInit = attachKeyToInit_(init, key);
        }
      } catch (e) { /* 附加標頭失敗就照原樣送出，不要讓這個功能擋住原本的請求 */ }

      return originalFetch(input, patchedInit).then(res => {
        try {
          if (is401_(res.status) && isWorkerUrl_(url, window.SR_WORKER_URL ? [window.SR_WORKER_URL] : [])) {
            showKeyPrompt_('金鑰錯誤或已更換，請重新輸入');
          }
        } catch (e) { /* 提示顯示失敗不影響回應本身 */ }
        return res;
      });
    };
  }

  const api = {
    isWorkerUrl_, buildKeyHeaders_, attachKeyToInit_, is401_,
    getStoredKey_, setStoredKey_, clearStoredKey_,
  };
  if (typeof window !== 'undefined') {
    window.AccessKeyClient = api;
    installFetchPatch_();
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})();
