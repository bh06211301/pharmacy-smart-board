// ============================================================
// 前端共用：Worker 存取金鑰 — 登入框版（分支 feature/access-login-prompt，2026-12-01）。
// 取代先前「固定角標＋設定面板」的版本：改成「未登入才跳登入框，登入後畫面不顯示任何東西」。
// 跟 worker-url.js 一樣的做法：集中寫一次，所有頁面載入這個檔案就自動生效，不用去改散落各處
// 的 fetch(WORKER + ...) 呼叫點（field-v2.html 一份就有 28 處）。
//
// 行為總覽：
// 1. 完全不顯示固定角標／狀態文字——登入成功後畫面上不會有任何跟金鑰相關的東西。
// 2. 觸發登入框的三種情況：
//    a. 本機沒有儲存金鑰（頁面載入時立即判斷，不用等網路）。
//    b. 本機有金鑰，但背景用 GET /access-check 驗證回來是「不正確」（wrong）。
//    c. 任何打 Worker 的請求收到 401（enforce 模式才會發生）。
//    401 永遠會跳登入框（即使使用者之前按過「稍後」），因為那是一次真正被擋下的操作，不能
//    放著不管；a/b 兩種「主動」情況按過「稍後」後這次分頁期間不再重複出現。
// 3. 登入框是單例（loginModalEl_），已經開著就不會疊第二個，只更新裡面的訊息文字。
// 4. 金鑰驗證一律用「頁面載入時就先抓好的原生 fetch」（nativeFetch_），不透過下面會被我們
//    自己патch過的 window.fetch，避免驗證请求本身又被自己的攔截邏輯繞進去。
// 5. ?resetkey=1：只做「清除本機金鑰＋跳登入框」，不接受任何金鑰值；處理完用
//    history.replaceState 把這個參數從網址拿掉（不留在網址列、不留在瀏覽紀錄）。
// 6. localStorage（金鑰）／sessionStorage（這次分頁期間稍後狀態）都包 try/catch，失敗一律退回
//    只存在記憶體變數（這次頁面存活期間還有效，重新整理或開新分頁就沒了）。
//
// 純邏輯（URL 判斷、標頭合併、resetkey 參數解析、要不要跳登入框的判斷、失敗訊息文字）都寫成
// 不碰 DOM／localStorage／fetch 的獨立函式，方便直接測試（tools/test-worker-access-guard.mjs
// 直接 import 這個檔案；Node 用 module.exports 走 CommonJS 互通，瀏覽器用
// window.AccessKeyClient，兩邊共用同一份程式碼，不是複製兩份）。
// ============================================================
(function () {
  const STORAGE_KEY_ = 'smartroute_access_key';
  const DISMISS_KEY_ = 'smartroute_access_login_dismissed';
  const HEADER_NAME_ = 'X-Access-Key';
  const GUARD_HEADER_NAME_ = 'X-Access-Guard';
  const KNOWN_WORKER_ORIGINS_ = [
    'https://still-meadow-0efd.bh06211301.workers.dev',
    'http://127.0.0.1:8787',
    'http://localhost:8787',
  ];
  // 登入框用 2000：高於頁面上已知最高的 999（field-v2.html 的 toast），也高於 .sheet-backdrop
  // 既有用法（200），但不是 999998 那種極端值。登入框本身帶全螢幕半透明背景，蓋在 sheet-backdrop
  // 跟「復原」提示上面是故意的（標準登入對話框蓋住底下內容的做法）——「復原」提示自己的 5 秒
  // 倒數計時跟登入框完全無關，不會因為被蓋住就被取消或出錯，登入框關閉後若倒數還沒到，提示會
  // 繼續原樣顯示；只是視覺上這段時間使用者看不到它，這是故意的取捨（登入這件事優先），不是bug。
  const MODAL_Z_INDEX_ = 2000;

  // ---------- 純函式（可測試，不碰 DOM/localStorage/fetch） ----------

  function toUrlString_(input) {
    if (typeof input === 'string') return input;
    if (typeof URL !== 'undefined' && input instanceof URL) return input.href;
    if (input && typeof input.url === 'string') return input.url; // Request 物件
    return String(input == null ? '' : input);
  }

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
  // input.headers 當底，金鑰已經有同名標頭就不覆蓋，沒有金鑰就完全不動。
  function buildMergedHeaders_(input, init, key) {
    let base;
    if (init && init.headers !== undefined) base = init.headers;
    else if (typeof Request !== 'undefined' && input instanceof Request) base = input.headers;
    const headers = new Headers(base || {});
    if (key && !headers.has(HEADER_NAME_)) headers.set(HEADER_NAME_, key);
    return headers;
  }

  // ?resetkey=1：只認這個參數的存在與否，不讀也不處理任何金鑰值。回傳是否有這個參數，以及
  // 拿掉它之後的網址字串（給 history.replaceState 用）。
  function parseAndStripResetKeyParam_(urlString) {
    try {
      const url = new URL(urlString);
      const had = url.searchParams.has('resetkey');
      if (had) url.searchParams.delete('resetkey');
      return { hadResetKey: had, newUrl: url.toString() };
    } catch (e) {
      return { hadResetKey: false, newUrl: urlString };
    }
  }

  // 頁面載入當下，有沒有金鑰就該不該立刻跳登入框（不用等任何網路請求）。
  function shouldAutoPromptOnLoad_({ hasKey, dismissed }) {
    return !hasKey && !dismissed;
  }

  // 背景驗證（頁面載入時已有金鑰，GET /access-check 驗證一次）回來之後，要不要跳登入框。
  // 只有 outcome==='wrong' 才要；off/unconfigured/ok 等其餘情況一律不跳（沒有在擋，不用管使用者）。
  function shouldPromptAfterBackgroundCheck_({ outcome, dismissed }) {
    return outcome === 'wrong' && !dismissed;
  }

  // 401 一律要跳登入框，不受「稍後」影響——那是一次真正被擋下的請求，跟主動背景檢查不一樣。
  function shouldPromptOn401_() {
    return true;
  }

  // 登入成功後要不要自動整頁重新整理——2026-12-04 新增：只有「頁面剛載入、還沒存金鑰」這種
  // 情況（isInitialLoad）才能安全地自動整頁重新整理，因為這時使用者不可能已經在填任何表單。
  // 背景驗證發現金鑰過期、或任何一次 fetch 收到 401 才跳出的登入框，都代表使用者可能正在使用
  // 中（填拜訪紀錄、新增客戶表單等），這兩種情況絕對不能自動重新整理，否則會把使用者還沒送出
  // 的輸入內容整頁清空——只能關閉登入框、顯示一次性提示，讓使用者自己決定要不要重新整理。
  function shouldAutoReloadOnLogin_({ isInitialLoad }) {
    return !!isInitialLoad;
  }

  // 登入框裡要顯示的訊息文字。
  function describeLoginFailureMessage_(kind) {
    switch (kind) {
      case 'wrong': return '金鑰不正確';
      case 'network': return '連線失敗，請稍後再試';
      case 'expired': return '金鑰已失效，請重新登入';
      default: return '';
    }
  }

  // ---------- localStorage／sessionStorage：失敗就退回只存記憶體 ----------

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
    try { localStorage.setItem(STORAGE_KEY_, v); } catch (e) { /* 退回只存記憶體 */ }
  }
  function clearStoredKey_() {
    memoryKeyFallback_ = '';
    try { localStorage.removeItem(STORAGE_KEY_); } catch (e) { /* 同上 */ }
  }

  let memoryDismissFallback_ = false;
  function getDismissedFlag_() {
    try { return sessionStorage.getItem(DISMISS_KEY_) === '1'; }
    catch (e) { return memoryDismissFallback_; }
  }
  function setDismissedFlag_(v) {
    memoryDismissFallback_ = !!v;
    try { sessionStorage.setItem(DISMISS_KEY_, v ? '1' : '0'); } catch (e) { /* 退回只存記憶體 */ }
  }

  // ---------- 取得這個頁面該用的 Worker 來源（跟 worker-url.js 同一套判斷） ----------

  function resolveWorkerBase_() {
    try {
      if (window.SR_WORKER_URL) return window.SR_WORKER_URL;
      if (['localhost', '127.0.0.1', ''].includes(location.hostname)) return 'http://127.0.0.1:8787';
    } catch (e) { /* 取不到 location 就用預設值 */ }
    return KNOWN_WORKER_ORIGINS_[0];
  }

  // 用「原生、未被自己patch過」的 fetch 打 /access-check，帶指定金鑰（可能是候選金鑰、也可能是
  // 目前已存的金鑰），回傳 outcome 字串（ok/wrong/missing/off/unconfigured/''）。
  // ''（空字串）代表網路失敗或連不到，呼叫端自己判斷要不要當成「network」錯誤。
  async function checkKeyAgainstServer_(candidateKey) {
    const base = resolveWorkerBase_();
    const headers = buildMergedHeaders_(base + '/access-check', {}, candidateKey);
    const res = await nativeFetch_(base + '/access-check', { headers });
    return res.headers.get(GUARD_HEADER_NAME_) || '';
  }

  // ---------- 登入框（單例，一次只有一個；不是固定角標，不會持續顯示） ----------

  let modalEl_ = null;
  // 這次跳出的登入框是不是「頁面剛載入、還沒存金鑰」那種（見 shouldAutoReloadOnLogin_ 註解）。
  // 已經開著的登入框只更新訊息、不疊第二個時，這個值維持原本第一次顯示時的狀態。
  let modalIsInitialLoad_ = false;

  function closeLoginModal_() {
    try { if (modalEl_) { modalEl_.remove(); modalEl_ = null; } } catch (e) {}
  }

  function setModalMessage_(text) {
    try {
      if (!modalEl_) return;
      const el = modalEl_.querySelector('[data-role="msg"]');
      if (el) el.textContent = text || '';
    } catch (e) {}
  }

  // 登入成功但不自動重新整理時顯示的一次性提示：非阻塞、不蓋住頁面，使用者自己決定要不要點
  // 「重新整理」。幾秒後自動淡出，不需要使用者手動關閉也不會一直卡在畫面上。
  function showPostLoginNotice_() {
    try {
      const el = document.createElement('div');
      el.setAttribute('style', [
        'position:fixed', 'left:50%', 'bottom:20px', 'transform:translateX(-50%)',
        `z-index:${MODAL_Z_INDEX_ - 1}`, 'background:#1a1a1a', 'color:#fff',
        'padding:10px 14px', 'border-radius:8px', 'font-size:13px',
        'font-family:system-ui,-apple-system,sans-serif', 'display:flex', 'align-items:center',
        'gap:10px', 'box-shadow:0 2px 10px rgba(0,0,0,.3)', 'max-width:90vw', 'box-sizing:border-box',
      ].join(';'));
      el.innerHTML = `
        <span>已登入</span>
        <button style="padding:4px 10px;border:none;border-radius:6px;background:#2a6;color:#fff;font-size:12px;">重新整理</button>
      `;
      el.querySelector('button').addEventListener('click', () => location.reload());
      document.body.appendChild(el);
      setTimeout(() => { try { el.remove(); } catch (e) {} }, 6000);
    } catch (e) { /* 提示顯示失敗不影響已經成功的登入狀態 */ }
  }

  // bypassDismiss：401 情境用，無視「稍後」狀態強制顯示。已經開著的登入框只更新訊息，不疊第二個。
  // isInitialLoad：這次顯示是不是「頁面剛載入、還沒存金鑰」那種（見 shouldAutoReloadOnLogin_）。
  function showLoginModal_(message, isInitialLoad) {
    try {
      if (modalEl_) { setModalMessage_(message); return; }
      modalIsInitialLoad_ = !!isInitialLoad;

      const backdrop = document.createElement('div');
      backdrop.setAttribute('style', [
        'position:fixed', 'inset:0', `z-index:${MODAL_Z_INDEX_}`,
        'background:rgba(0,0,0,.4)', 'display:flex', 'align-items:center', 'justify-content:center',
        'padding:16px', 'box-sizing:border-box',
      ].join(';'));

      const box = document.createElement('div');
      box.setAttribute('style', [
        'background:#fff', 'color:#1a1a1a', 'border-radius:10px', 'padding:18px',
        'width:100%', 'max-width:300px', 'box-shadow:0 4px 20px rgba(0,0,0,.3)',
        'font-size:14px', 'font-family:system-ui,-apple-system,sans-serif', 'box-sizing:border-box',
      ].join(';'));
      box.innerHTML = `
        <div style="margin-bottom:8px;">請輸入存取金鑰</div>
        <div data-role="msg" style="min-height:16px;margin-bottom:8px;color:#c33;font-size:13px;">${message ? String(message) : ''}</div>
        <input type="password" autocomplete="off" style="width:100%;box-sizing:border-box;padding:8px;margin-bottom:10px;border:1px solid #ccc;border-radius:6px;font-size:14px;">
        <div style="display:flex;gap:8px;">
          <button data-act="later" style="flex:1;padding:8px;border:1px solid #ccc;border-radius:6px;background:#fff;font-size:14px;">稍後</button>
          <button data-act="login" style="flex:1;padding:8px;border:none;border-radius:6px;background:#2a6;color:#fff;font-size:14px;">登入</button>
        </div>
      `;
      backdrop.appendChild(box);
      document.body.appendChild(backdrop);
      modalEl_ = backdrop;

      const input = box.querySelector('input');
      const doLogin = async () => {
        const candidate = input.value.trim();
        input.value = ''; // 金鑰不留在輸入框畫面上
        if (!candidate) return;
        setModalMessage_('驗證中…');
        let outcome = '';
        try {
          outcome = await checkKeyAgainstServer_(candidate);
        } catch (e) {
          setModalMessage_(describeLoginFailureMessage_('network'));
          return;
        }
        if (outcome === 'ok') {
          setStoredKey_(candidate);
          const reloadAfterClose = shouldAutoReloadOnLogin_({ isInitialLoad: modalIsInitialLoad_ });
          closeLoginModal_();
          if (reloadAfterClose) {
            location.reload();
          } else {
            showPostLoginNotice_();
          }
        } else if (outcome === 'wrong') {
          setModalMessage_(describeLoginFailureMessage_('wrong'));
        } else {
          // off/unconfigured/missing（理論上不該收到 missing，因為我們有帶候選金鑰）等其他情況，
          // 一律視為「暫時沒有在擋」，也存起來關閉——不卡使用者，下次背景驗證還是會再檢查一次。
          setStoredKey_(candidate);
          closeLoginModal_();
        }
      };
      box.querySelector('[data-act="login"]').addEventListener('click', doLogin);
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin(); });
      box.querySelector('[data-act="later"]').addEventListener('click', () => {
        setDismissedFlag_(true);
        closeLoginModal_();
      });
    } catch (e) { /* 登入框顯示失敗不影響頁面其他功能 */ }
  }

  // ---------- 啟動流程 ----------

  function handleResetKeyParamOnLoad_() {
    try {
      const { hadResetKey, newUrl } = parseAndStripResetKeyParam_(location.href);
      if (hadResetKey) {
        clearStoredKey_();
        history.replaceState(null, '', newUrl);
      }
      return hadResetKey;
    } catch (e) {
      return false;
    }
  }

  function runStartupFlow_() {
    const wasReset = handleResetKeyParamOnLoad_();
    const hasKey = !!getStoredKey_();
    const dismissed = !wasReset && getDismissedFlag_();

    if (shouldAutoPromptOnLoad_({ hasKey, dismissed })) {
      showLoginModal_('', true); // 頁面剛載入、還沒存金鑰：登入成功後可以安全地自動重新整理
      return;
    }
    if (hasKey) {
      // 背景驗證，不擋畫面：成功且 outcome 不是 wrong 就什麼都不顯示；網路失敗靜默。
      checkKeyAgainstServer_(getStoredKey_())
        .then(outcome => {
          if (shouldPromptAfterBackgroundCheck_({ outcome, dismissed: getDismissedFlag_() })) {
            // 使用者可能已經在使用頁面（填表單中），不能自動重新整理，見 showPostLoginNotice_。
            showLoginModal_(describeLoginFailureMessage_('expired'), false);
          }
        })
        .catch(() => { /* 網路失敗或離線：靜默，不彈窗、不阻擋畫面 */ });
    }
  }

  // ---------- 掛上 window.fetch（只掛一次，避免多個 <script> 載入時重複包裝） ----------

  // 預先存一份保底用的 fetch 參照：萬一這個檔案被同一頁重複載入兩次（不應該發生，但保險起見），
  // 第二次執行時 installFetchPatch_() 會因為 window.__accessKeyFetchPatched__ 已經是 true 而
  // 提早 return，不會再指派 nativeFetch_——這裡先指派一次預設值，確保 checkKeyAgainstServer_
  // 一定有函式可用，不會因為 nativeFetch_ 是 null 而整個登入流程炸掉。
  let nativeFetch_ = (typeof window !== 'undefined' && typeof window.fetch === 'function')
    ? window.fetch.bind(window)
    : null;

  function installFetchPatch_() {
    if (typeof window === 'undefined' || typeof window.fetch !== 'function') return;
    if (window.__accessKeyFetchPatched__) return;
    window.__accessKeyFetchPatched__ = true;
    nativeFetch_ = window.fetch.bind(window);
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

      return nativeFetch_(input, patchedInit).then(res => {
        try {
          if (isWorker && res.status === 401 && shouldPromptOn401_()) {
            // 這次請求是在頁面使用中發出的（不是剛載入），使用者可能正在填表單，不能自動重新
            // 整理，見 showPostLoginNotice_。
            showLoginModal_('', false);
          }
        } catch (e) { /* 提示顯示失敗不影響回應本身 */ }
        return res;
      });
    };
  }

  function installLoginFlow_() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const run = () => runStartupFlow_();
    if (document.body) run();
    else document.addEventListener('DOMContentLoaded', run, { once: true });
  }

  const api = {
    toUrlString_, originOf_, isWorkerUrl_, buildMergedHeaders_,
    parseAndStripResetKeyParam_,
    shouldAutoPromptOnLoad_, shouldPromptAfterBackgroundCheck_, shouldPromptOn401_,
    shouldAutoReloadOnLogin_,
    describeLoginFailureMessage_,
    getStoredKey_, setStoredKey_, clearStoredKey_,
    getDismissedFlag_, setDismissedFlag_,
  };
  if (typeof window !== 'undefined') {
    window.AccessKeyClient = api;
    installFetchPatch_();
    installLoginFlow_();
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})();
