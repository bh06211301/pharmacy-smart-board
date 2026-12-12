// ============================================================
// SmartRoute 規劃流程 v2 — A8 藥局檔案抽屜（共用模組）
// docs/SPEC.md 5.4、docs/DESIGN.md 2.12。設計成跟主頁面無關的獨立模組：
// 任何頁面只要 <script src="store-drawer.js"> 掛進去，呼叫 window.StoreDrawer.open(id) 就能用，
// 不用重寫。跟主頁面的整合點（「加入今天」按鈕）用 duck typing 偵測 window.addAnchor／
// window.toggleCol2 是否存在，不存在就顯示提示文字，不會因為掛在別的頁面而整個壞掉。
//
// WORKER 網址判斷集中在 worker-url.js（window.SR_WORKER_URL），引用這個檔案的頁面都要先載入
// <script src="worker-url.js"></script>，本機/正式環境會自動判斷，不用手動改。
// ============================================================
(function () {
  const DRAWER_WORKER = window.SR_WORKER_URL;
  // 2026-12-10：store-drawer.js 掛在 customers.html/funnel.html 等頁面時，那幾個頁面本身沒有
  // field-v2/planner.html 既有的 ?test=1 測試模式機制，但這裡新增的「加入今天」共用寫入路徑
  // 一樣要能安全測試，所以獨立判斷一次，不依賴主頁面有沒有自己的 TEST_MODE 變數。
  const TEST_MODE = new URLSearchParams(location.search).get('test') === '1';

  const RULE_TYPES = ['不拜訪日', '在店時段', '請款規則', '拜訪前先做', '其他提醒'];
  const RULE_ACTIONS = ['擋住', '提醒', '自動調整'];
  const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];
  const FOLLOWUP_WHO = ['我', '老爸', '藥師', '帳務', '篩選器'];
  const FOLLOWUP_DEADLINE_TYPE = ['下次經過', '指定日期前'];

  let currentId = null;
  let currentData = null;
  let styleInjected = false;

  function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // 待追蹤「期限」從 gviz 讀回來有時是原始字面值 "Date(2026,10,16)"（月份從0算），不是一般日期
  // 字串，直接顯示會讓使用者看到這段原始格式（2026-11-02 在 weekly.html／followups.html 抓到同一個
  // bug）。這份跟 planner-shared.js 的 gvizDateToIso() 邏輯刻意保持一致，但是獨立複製一份——
  // store-drawer.js 會掛在 planner.html（沒有載入 planner-shared.js），不能直接呼叫 window.PlannerAPI。
  function gvizDateToIso(s) {
    if (!s) return null;
    const m = String(s).match(/^Date\((\d+),(\d+),(\d+)\)$/);
    if (m) return `${m[1]}-${String(Number(m[2]) + 1).padStart(2, '0')}-${m[3].padStart(2, '0')}`;
    const d = new Date(String(s).replace(/\//g, '-'));
    return isNaN(d) ? null : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  // 2026-10-28：任何會寫入資料的按鈕都要經過這裡——按下立刻 disabled + 改文字，避免使用者看不到
  // 反應連點好幾次（實測踩到：新增待追蹤連點5次，因為按鈕沒變化，以為沒反應，結果建了5筆一樣的資料）。
  // disabled 本身就擋住了「同一顆按鈕」的重複點擊；失敗時要把按鈕還原成原狀＋跳錯誤訊息，
  // 成功時大多數呼叫端會整個重繪把這顆按鈕換掉，不用特別還原。
  async function withBusy(btn, busyLabel, fn) {
    if (!btn || btn.disabled) return;
    const originalLabel = btn.textContent;
    btn.disabled = true;
    btn.textContent = busyLabel;
    try {
      await fn();
    } catch (e) {
      alert('失敗：' + e.message);
    } finally {
      // 成功或失敗都還原：大部分情況 refresh() 會把 panel.innerHTML 整個換掉（還原一個已經
      // 不在畫面上的元素沒有影響），但像「加入今天」這種按鈕本身不會因為成功而被重繪，
      // 不還原就會卡在「新增中…」disabled 狀態出不來。
      btn.disabled = false;
      btn.textContent = originalLabel;
    }
  }

  // 請求ID：同一次使用者操作只產生一次，隨 POST 一起送出，後端（PlannerActions.js）用這個
  // 判斷是不是同一筆請求重送，不要真的寫兩次——雖然前端已經用 disabled 擋住同一顆按鈕的重複點擊，
  // 這個是多一層保險（例如網路重送這種前端攔不到的情況）。
  function genRequestId_() {
    if (window.crypto?.randomUUID) return window.crypto.randomUUID();
    return 'r' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
  }

  // 簡短提示（「已新增」），2秒後自動消失，讓使用者確實知道寫入成功了，不用只靠清單有沒有變化去猜。
  // 2026-12-10：isError=true 時改紅底、留久一點（4秒）——給「加入今天」的衝突/失敗/規則擋住用，
  // 取代原本的 alert()，不阻塞畫面操作，訊息內容不變、按鈕一樣會恢復成可再按的狀態。
  function toast(msg, isError) {
    const el2 = document.createElement('div');
    el2.className = isError ? 'sr-toast sr-toast-error' : 'sr-toast';
    el2.textContent = msg;
    document.body.appendChild(el2);
    setTimeout(() => el2.remove(), isError ? 4000 : 2000);
  }
  function el(html) {
    const d = document.createElement('div');
    d.innerHTML = html.trim();
    return d.firstElementChild;
  }
  // /api/store 內部平行打了好幾個資料源，其中「藥局每日異動追蹤」是外部 Google Apps Script
  // （SCREENING_API_URL），GAS 偶爾會很慢甚至長時間不回應，而且不受這個 Worker 控制。如果那個
  // fetch 掛著不動，await get(...) 會一路卡在「載入中…」看起來就像畫面凍結——2026-10-28 實際用
  // Playwright 點擊測過一次沒有重現真的凍結（約2~4秒就載入完成），但沒辦法排除外部服務偶爾真的
  // 很慢的情況，所以還是加逾時，寧可明確顯示「逾時」也不要無限期卡住看起來像壞掉。
  const FETCH_TIMEOUT_MS = 15000;
  async function fetchWithTimeout_(url, opts) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      return await fetch(url, { ...opts, signal: controller.signal });
    } catch (e) {
      if (e.name === 'AbortError') throw new Error(`逾時（超過 ${FETCH_TIMEOUT_MS / 1000} 秒未回應）`);
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }
  async function get(path) {
    const r = await fetchWithTimeout_(DRAWER_WORKER + path);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }
  async function post(path, body) {
    const r = await fetchWithTimeout_(DRAWER_WORKER + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = {}; }
    if (!r.ok || data.error) throw new Error(data.error || ('HTTP ' + r.status));
    return data;
  }

  // ---------- 樣式（用 design-tokens.css 的 --sr-* 變數，跟主頁面共用同一套token，不寫死色碼） ----------
  function injectStyles() {
    if (styleInjected) return;
    styleInjected = true;
    const style = document.createElement('style');
    style.textContent = `
      .sr-drawer-overlay { position: fixed; inset: 0; z-index: 9000; display: flex; justify-content: flex-end; }
      .sr-drawer-backdrop { position: absolute; inset: 0; background: rgba(0,0,0,0.08); }
      .sr-drawer-panel {
        position: relative; width: var(--sr-drawer-w); max-width: 100vw; height: 100%;
        background: var(--sr-bg); border-left: 2px solid var(--sr-ink); overflow-y: auto;
        font-family: var(--sr-font); color: var(--sr-ink); font-size: var(--sr-text-base);
      }
      .sr-drawer-close {
        position: absolute; top: 8px; right: 8px; width: 32px; height: 32px; display: flex;
        align-items: center; justify-content: center; background: none; border: none;
        color: var(--sr-ink-3); cursor: pointer; font-size: 16px; z-index: 1;
      }
      .sr-drawer-close:hover { background: var(--sr-bg-subtle); border-radius: var(--sr-radius-sm); }
      .sr-drawer-header { padding: var(--sr-space-8); border-bottom: 1px solid var(--sr-line); }
      .sr-drawer-title-row { display: flex; align-items: center; gap: var(--sr-space-4); flex-wrap: wrap; }
      .sr-drawer-name { font-size: var(--sr-text-2xl); font-weight: var(--sr-weight-bold); }
      .sr-drawer-stage { background: var(--sr-ink); color: var(--sr-on-dark); font-size: var(--sr-text-xs); padding: 2px 10px; border-radius: var(--sr-radius-sm); }
      .sr-drawer-meta { font-size: var(--sr-text-sm); color: var(--sr-ink-2); margin-top: var(--sr-space-2); }
      .sr-drawer-address { font-size: var(--sr-text-sm); margin-top: var(--sr-space-2); }
      .sr-drawer-address a { color: var(--sr-primary); text-decoration: underline; }
      .sr-screening-line { font-size: var(--sr-text-xs); color: var(--sr-ink-3); margin-top: 2px; }
      .sr-screening-line:first-child { margin-top: 0; }
      .sr-drawer-actions { display: flex; gap: var(--sr-space-4); margin-top: var(--sr-space-6); flex-wrap: wrap; }
      .sr-btn { height: var(--sr-btn-h); padding: 0 var(--sr-space-6); border-radius: var(--sr-radius-md); font-size: var(--sr-text-sm); font-weight: var(--sr-weight-bold); cursor: pointer; font-family: var(--sr-font); }
      .sr-btn-primary { background: var(--sr-primary); border: none; color: var(--sr-on-dark); }
      .sr-btn-primary:hover { background: var(--sr-primary-hover); }
      .sr-btn-secondary { background: var(--sr-bg); border: 1px solid var(--sr-ink); color: var(--sr-ink); }
      .sr-btn-secondary:hover { background: var(--sr-bg-subtle); }
      .sr-btn-tertiary { background: var(--sr-bg); border: 1px solid var(--sr-line); color: var(--sr-ink-2); }
      .sr-btn-tertiary:disabled { color: var(--sr-ink-3); cursor: not-allowed; }
      .sr-btn-sm { height: var(--sr-btn-h-sm); padding: 0 var(--sr-space-5); border-radius: var(--sr-radius-md); font-size: var(--sr-text-xs); font-weight: var(--sr-weight-bold); cursor: pointer; font-family: var(--sr-font); background: var(--sr-bg); border: 1px solid var(--sr-ink); color: var(--sr-ink); }
      .sr-btn-sm:hover { background: var(--sr-bg-subtle); }
      .sr-dad-reminder {
        margin: var(--sr-space-6) var(--sr-space-8) 0; padding: var(--sr-space-5);
        background: var(--sr-danger-tint); border-radius: var(--sr-radius-md);
        font-size: var(--sr-text-sm); color: var(--sr-danger); font-weight: var(--sr-weight-bold);
      }
      .sr-dad-reminder div + div { margin-top: var(--sr-space-2); }
      .sr-section { padding: var(--sr-space-7) var(--sr-space-8); border-bottom: 1px solid var(--sr-line-soft); }
      .sr-drawer-manage-rules-link { display: inline-block; margin-top: var(--sr-space-4); font-size: var(--sr-text-sm); color: var(--sr-primary); text-decoration: none; }
      .sr-drawer-manage-rules-link:hover { text-decoration: underline; }
      .sr-section-title { font-size: var(--sr-text-lg); font-weight: var(--sr-weight-bold); margin-bottom: var(--sr-space-5); display: flex; align-items: center; justify-content: space-between; }
      .sr-empty { font-size: var(--sr-text-sm); color: var(--sr-ink-3); border: 1px dashed var(--sr-line-dashed); border-radius: var(--sr-radius-md); padding: var(--sr-space-5); text-align: center; }
      .sr-tiering-badges { display: flex; gap: var(--sr-space-2); flex-wrap: wrap; margin-bottom: var(--sr-space-4); }
      .sr-badge-tier { background: var(--sr-ink); color: var(--sr-on-dark); font-size: var(--sr-text-xs); padding: 2px 9px; border-radius: var(--sr-radius-sm); font-weight: var(--sr-weight-bold); }
      .sr-badge-alert { background: var(--sr-danger-tint); color: var(--sr-danger); font-size: var(--sr-text-xs); padding: 2px 9px; border-radius: var(--sr-radius-sm); font-weight: var(--sr-weight-bold); }
      .sr-badge-consignment { background: var(--sr-danger-tint); color: var(--sr-danger); font-size: var(--sr-text-xs); padding: 2px 9px; border-radius: var(--sr-radius-sm); font-weight: var(--sr-weight-bold); }
      .sr-tiering-stats { display: flex; gap: var(--sr-space-8); margin-bottom: var(--sr-space-3); }
      .sr-stat-label { font-size: var(--sr-text-2xs); color: var(--sr-ink-3); }
      .sr-stat-value { font-size: var(--sr-text-lg); font-weight: var(--sr-weight-bold); font-variant-numeric: tabular-nums; }
      .sr-tiering-rule { font-size: var(--sr-text-xs); font-weight: var(--sr-weight-bold); color: var(--sr-danger); margin-top: var(--sr-space-3); }
      .sr-list-item { border: 1px solid var(--sr-line); border-radius: var(--sr-radius-md); padding: var(--sr-space-4) var(--sr-space-5); margin-bottom: var(--sr-space-3); display: flex; justify-content: space-between; align-items: start; gap: var(--sr-space-4); }
      .sr-list-item-main { font-size: var(--sr-text-sm); }
      .sr-list-item-sub { font-size: var(--sr-text-xs); color: var(--sr-ink-3); margin-top: 2px; }
      .sr-form { border: 1px dashed var(--sr-line-dashed); border-radius: var(--sr-radius-md); padding: var(--sr-space-5); margin-top: var(--sr-space-4); display: flex; flex-direction: column; gap: var(--sr-space-4); }
      .sr-form label { font-size: var(--sr-text-xs); color: var(--sr-ink-2); display: block; margin-bottom: 2px; }
      .sr-form input, .sr-form select { width: 100%; height: var(--sr-input-h); border: 1px solid var(--sr-line); border-radius: var(--sr-radius-md); padding: 0 var(--sr-space-4); font-size: var(--sr-text-sm); font-family: var(--sr-font); box-sizing: border-box; }
      .sr-form-row2 { display: grid; grid-template-columns: 1fr 1fr; gap: var(--sr-space-4); }
      .sr-form-actions { display: flex; gap: var(--sr-space-3); }
      .sr-visit-item, .sr-order-item { padding: var(--sr-space-3) 0; border-bottom: 1px solid var(--sr-line-row); font-size: var(--sr-text-sm); }
      .sr-visit-date { font-weight: var(--sr-weight-bold); }
      .sr-order-bars { display: flex; align-items: flex-end; gap: 4px; height: 60px; margin-bottom: var(--sr-space-4); }
      .sr-order-bar-col { flex: 1; display: flex; flex-direction: column; align-items: center; gap: 2px; }
      .sr-order-bar { width: 100%; background: var(--sr-ink); border-radius: 2px 2px 0 0; }
      .sr-order-bar-label { font-size: 9px; color: var(--sr-ink-3); }
      .sr-toast {
        position: fixed; bottom: 24px; left: 50%; transform: translateX(-50%); z-index: 9999;
        background: var(--sr-ink); color: var(--sr-on-dark); font-size: var(--sr-text-sm);
        padding: 10px 20px; border-radius: var(--sr-radius-md); font-family: var(--sr-font);
        max-width: 90vw; text-align: center;
      }
      .sr-toast-error { background: var(--sr-danger); color: var(--sr-on-dark); }
      /* 2026-11-13 項目8：AI 月摘要、時間軸 */
      .sr-ai-summary p { margin: 0 0 var(--sr-space-3); font-size: var(--sr-text-sm); line-height: 1.8; }
      .sr-ai-summary p:last-child { margin-bottom: 0; }
      .sr-timeline-filters { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: var(--sr-space-5); }
      .sr-filter-chip {
        height: 28px; padding: 0 var(--sr-space-5); border-radius: var(--sr-radius-pill);
        border: 1px solid var(--sr-line); background: var(--sr-bg); color: var(--sr-ink-2);
        font-size: var(--sr-text-xs); font-family: var(--sr-font); cursor: pointer;
      }
      .sr-filter-chip.selected { border-color: var(--sr-primary); background: var(--sr-primary-tint); color: var(--sr-primary-hover); font-weight: var(--sr-weight-bold); }
      .sr-timeline-item { border-left: 2px solid var(--sr-line); padding: 0 0 var(--sr-space-5) var(--sr-space-5); margin-bottom: var(--sr-space-5); }
      .sr-timeline-item:last-child { margin-bottom: 0; }
      .sr-timeline-date { font-size: var(--sr-text-xs); color: var(--sr-ink-3); margin-bottom: 2px; }
      .sr-timeline-tag { font-weight: var(--sr-weight-bold); color: var(--sr-ink-2); }
      .sr-timeline-body { font-size: var(--sr-text-sm); }
      .sr-timeline-expand { background: none; border: none; color: var(--sr-primary); font-size: var(--sr-text-xs); padding: 2px 0; cursor: pointer; font-family: var(--sr-font); }
      .sr-timeline-full { margin-top: var(--sr-space-3); padding: var(--sr-space-4); background: var(--sr-bg-subtle); border-radius: var(--sr-radius-md); font-size: var(--sr-text-xs); color: var(--sr-ink-2); display: flex; flex-direction: column; gap: var(--sr-space-2); white-space: pre-wrap; }
      .sr-timeline-full[hidden] { display: none; } /* [hidden] 的 UA 樣式specificity輸給上面那條 class 規則，要自己補回來，不然 hidden 屬性形同虛設 */
    `;
    document.head.appendChild(style);
  }

  function close() {
    const root = document.getElementById('sr-drawer-root');
    if (root) root.remove();
    document.removeEventListener('keydown', onKeydown);
  }
  function onKeydown(e) { if (e.key === 'Escape') close(); }

  async function open(id) {
    injectStyles();
    close();
    currentId = id;
    const root = el(`<div id="sr-drawer-root" class="sr-drawer-overlay">
      <div class="sr-drawer-backdrop"></div>
      <div class="sr-drawer-panel"><div class="sr-section"><div class="sr-empty">載入中…</div></div></div>
    </div>`);
    document.body.appendChild(root);
    root.querySelector('.sr-drawer-backdrop').addEventListener('click', close);
    document.addEventListener('keydown', onKeydown);
    // 委派在 root 上：panel.innerHTML 之後會整塊換掉很多次（每次 refresh/renderDrawer），
    // root 本身不會被取代，監聽只要掛一次就能一直吃到裡面動態產生的按鈕，不用每次重新綁定，
    // 也不會再有「把店代號/電話號碼拼進 onclick="..."字串」這種截斷屬性的風險（2026-10-28 修）。
    root.addEventListener('click', (e) => {
      const t = e.target.closest('[data-action]');
      if (!t) return;
      const action = t.dataset.action;
      if (action === 'close') close();
      else if (action === 'add-today') addToday(t, t.dataset.kind);
      else if (action === 'call-phone' && t.dataset.phone) window.open('tel:' + t.dataset.phone);
      else if (action === 'toggle-followup-form') toggleFollowupForm();
      else if (action === 'submit-followup') submitFollowup(t);
      else if (action === 'resolve-followup') resolveFollowup(t, t.dataset.id);
      else if (action === 'toggle-rule-form') toggleRuleForm();
      else if (action === 'submit-rule') submitRule(t);
      else if (action === 'gen-briefing') genBriefing();
      else if (action === 'gen-ai-summary') genAiSummary(t);
      else if (action === 'quote-copy-link') copyQuoteLink(t);
      else if (action === 'quote-revoke') revokeQuote(t, t.dataset.id);
      else if (action === 'timeline-filter') setTimelineFilter(t.dataset.filter);
      else if (action === 'toggle-timeline-detail') {
        const full = t.nextElementSibling;
        if (full) { full.hidden = !full.hidden; t.textContent = full.hidden ? '展開全文' : '收起'; }
      }
    });
    root.addEventListener('change', (e) => {
      const t = e.target.closest('[data-action]');
      if (!t) return;
      if (t.dataset.action === 'followup-deadline-type-change') onFollowupDeadlineTypeChange();
      else if (t.dataset.action === 'rule-type-change') onRuleTypeChange();
    });

    try {
      const data = await get('/api/store?id=' + encodeURIComponent(id));
      currentData = data;
      renderDrawer(data);
    } catch (e) {
      const panel = root.querySelector('.sr-drawer-panel');
      panel.innerHTML = `<button class="sr-drawer-close" data-action="close">✕</button>
        <div class="sr-section"><div class="sr-empty">載入失敗：${escapeHtml(e.message)}</div></div>`;
    }
  }

  // ---------- 分級與寄賣（今天新加的區塊：分級、淨額月均、三種提醒、寄賣或簽約對帳狀態） ----------
  function tieringBlockHtml(data) {
    const t = data.tiering;
    if (!t) {
      return `<div class="sr-section">
        <div class="sr-section-title">分級與寄賣</div>
        <div class="sr-empty">不列入分級（${escapeHtml(data.excludeReason || '排除規則')}）</div>
      </div>`;
    }
    const consignmentBadge = t.consignmentText ? `<span class="sr-badge-consignment">${escapeHtml(t.consignmentText)}</span>` : '';
    const ratioLine = t.daysSince === null
      ? '從未拜訪也從未叫貨，倍數固定 1.0'
      : `${t.daysSince} / ${t.intervalDays} 天 = ${t.rawRatio} 倍${t.ratio !== t.rawRatio ? `（封頂算 ${t.ratio}）` : ''}`;
    return `<div class="sr-section">
      <div class="sr-section-title">分級與寄賣</div>
      <div class="sr-tiering-badges">
        <span class="sr-badge-tier">${escapeHtml(t.tier)}</span>
        ${t.alert ? `<span class="sr-badge-alert">${escapeHtml(t.alert)}</span>` : ''}
        ${consignmentBadge}
        ${t.isContracted ? `<span class="sr-badge-tier">簽約店・切口 $${t.contractAmount.toLocaleString()}</span>` : ''}
      </div>
      <div class="sr-tiering-stats">
        <div><div class="sr-stat-label">月均叫貨（淨額）</div><div class="sr-stat-value">$${Math.round(t.avgMonthly).toLocaleString()}</div></div>
        <div><div class="sr-stat-label">寄賣中總額</div><div class="sr-stat-value">$${t.consignmentAllTotal.toLocaleString()}</div></div>
      </div>
      <div style="font-size:var(--sr-text-sm);color:var(--sr-ink-2)">${escapeHtml(ratioLine)}</div>
      ${t.ruleStatus?.rules?.length ? `<div class="sr-tiering-rule">規則：${escapeHtml(t.ruleStatus.rules.join('、'))}</div>` : ''}
    </div>`;
  }

  // ---------- 待追蹤（可勾選完成、可新增） ----------
  function followupsBlockHtml(data) {
    const items = data.followups || [];
    return `<div class="sr-section">
      <div class="sr-section-title">待追蹤<button class="sr-btn-sm" data-action="toggle-followup-form">＋新增</button></div>
      <div id="sr-followups-list">${items.length
        ? items.map(f => `<div class="sr-list-item">
            <div>
              <div class="sr-list-item-main">${escapeHtml(f.item)}</div>
              <div class="sr-list-item-sub">誰交代：${escapeHtml(f.who)}　${f.deadlineType === '指定日期前' && f.deadline ? '期限：' + escapeHtml(gvizDateToIso(f.deadline) || f.deadline) : '下次經過'}</div>
            </div>
            <button class="sr-btn-sm" data-action="resolve-followup" data-id="${escapeHtml(f.followupId)}">完成</button>
          </div>`).join('')
        : '<div class="sr-empty">目前沒有待追蹤事項</div>'}
      </div>
      <div id="sr-followup-form-root"></div>
    </div>`;
  }
  function toggleFollowupForm() {
    const root = document.getElementById('sr-followup-form-root');
    if (root.innerHTML) { root.innerHTML = ''; return; }
    root.innerHTML = `<div class="sr-form">
      <div><label>事項（必填）</label><input id="sr-f-item" type="text" placeholder="例：收9月貨款"></div>
      <div class="sr-form-row2">
        <div><label>誰交代</label><select id="sr-f-who">${FOLLOWUP_WHO.map(w => `<option>${w}</option>`).join('')}</select></div>
        <div><label>期限類型</label><select id="sr-f-deadline-type" data-action="followup-deadline-type-change">${FOLLOWUP_DEADLINE_TYPE.map(w => `<option>${w}</option>`).join('')}</select></div>
      </div>
      <div id="sr-f-deadline-row" style="display:none"><label>期限</label><input id="sr-f-deadline" type="date"></div>
      <div class="sr-form-actions">
        <button class="sr-btn sr-btn-primary" data-action="submit-followup">新增</button>
        <button class="sr-btn sr-btn-tertiary" data-action="toggle-followup-form">取消</button>
      </div>
    </div>`;
  }
  function onFollowupDeadlineTypeChange() {
    const v = document.getElementById('sr-f-deadline-type').value;
    document.getElementById('sr-f-deadline-row').style.display = v === '指定日期前' ? '' : 'none';
  }
  async function submitFollowup(btn) {
    const item = document.getElementById('sr-f-item').value.trim();
    if (!item) { alert('事項不能空白'); return; }
    const who = document.getElementById('sr-f-who').value;
    const deadlineType = document.getElementById('sr-f-deadline-type').value;
    const deadline = deadlineType === '指定日期前' ? document.getElementById('sr-f-deadline').value : '';
    const requestId = genRequestId_();
    await withBusy(btn, '新增中…', async () => {
      await post('/api/followups', { storeId: currentId, item, who, deadlineType, deadline, requestId });
      toast('已新增');
      await refresh();
    });
  }
  async function resolveFollowup(btn, followupId) {
    await withBusy(btn, '結案中…', async () => {
      await post('/api/followups', { resolve: true, followupId, resolvedFrom: 'A8藥局檔案手動結案' });
      toast('已結案');
      await refresh();
    });
  }

  // ---------- 店家規則（可新增） ----------
  // 篩選器資料（new-pharmacy-screening 專案，/api/store 的 data.screening）：新店正式建檔之前
  // 業務逐店判斷留下的紀錄，陌生拜訪前看一眼用。只有新店才會有 data.screening（見 worker.js
  // handleStoreDetail），沒有值的欄位不顯示，不要為了排版硬塞空白行。
  function screeningBlockHtml(data) {
    const s = data.screening;
    if (!s) return '';
    const lines = [];
    if (s.setup) lines.push(`設立日期：${escapeHtml(s.setup)}`);
    if (s.stageDate) lines.push(`進入「${escapeHtml(data.stage || '目前階段')}」日期：${escapeHtml(s.stageDate)}`);
    const judged = [];
    if (s.front) judged.push('門前藥局');
    if (s.chain) judged.push('連鎖藥局');
    if (s.wrong) judged.push('⚠ 名單可能有誤');
    if (judged.length) lines.push(judged.join('、'));
    if (s.flags) lines.push(`系統提醒：${escapeHtml(s.flags)}`);
    if (s.note) lines.push(`備註：${escapeHtml(s.note)}`);
    if (!lines.length) return '';
    return `<div class="sr-section">
      <div class="sr-section-title">篩選資料</div>
      ${lines.map(l => `<div class="sr-screening-line">${l}</div>`).join('')}
    </div>`;
  }

  function rulesBlockHtml(data) {
    const items = data.rules || [];
    return `<div class="sr-section">
      <div class="sr-section-title">店家規則<button class="sr-btn-sm" data-action="toggle-rule-form">＋新增</button></div>
      <div id="sr-rules-list">${items.length
        ? items.map(r => `<div class="sr-list-item">
            <div>
              <div class="sr-list-item-main">${escapeHtml(r.ruleType)}（${escapeHtml(r.action)}）</div>
              <div class="sr-list-item-sub">${escapeHtml(r.note || '')}${r.weekdays ? '　星期：' + escapeHtml(r.weekdays) : ''}${r.monthDays ? '　每月：' + escapeHtml(r.monthDays) : ''}</div>
            </div>
          </div>`).join('')
        : '<div class="sr-empty">目前沒有店家規則</div>'}
      </div>
      <div id="sr-rule-form-root"></div>
      <a class="sr-drawer-manage-rules-link" href="store-rules.html?store=${encodeURIComponent(data.id)}">管理規則 →</a>
    </div>`;
  }
  function toggleRuleForm() {
    const root = document.getElementById('sr-rule-form-root');
    if (root.innerHTML) { root.innerHTML = ''; return; }
    root.innerHTML = `<div class="sr-form">
      <div class="sr-form-row2">
        <div><label>規則類型</label><select id="sr-r-type" data-action="rule-type-change">${RULE_TYPES.map(w => `<option>${w}</option>`).join('')}</select></div>
        <div><label>排程處理</label><select id="sr-r-action">${RULE_ACTIONS.map(w => `<option>${w}</option>`).join('')}</select></div>
      </div>
      <div id="sr-r-weekdays-row" style="display:none">
        <label>星期（可多選）</label>
        <div style="display:flex;gap:6px;flex-wrap:wrap">${WEEKDAYS.map(w => `<label style="display:flex;align-items:center;gap:2px;width:auto;font-size:var(--sr-text-xs)"><input type="checkbox" value="${w}" class="sr-r-weekday-cb" style="width:auto;height:auto">${w}</label>`).join('')}</div>
      </div>
      <div id="sr-r-monthdays-row" style="display:none"><label>每月日期（格式 起-迄，例如 28-31）</label><input id="sr-r-monthdays" type="text" placeholder="28-31"></div>
      <div id="sr-r-time-row" style="display:none" class="sr-form-row2">
        <div><label>時段起</label><input id="sr-r-timefrom" type="time"></div>
        <div><label>時段迄</label><input id="sr-r-timeto" type="time"></div>
      </div>
      <div><label>說明</label><input id="sr-r-note" type="text" placeholder="例：林藥師週一公休"></div>
      <div class="sr-form-actions">
        <button class="sr-btn sr-btn-primary" data-action="submit-rule">新增</button>
        <button class="sr-btn sr-btn-tertiary" data-action="toggle-rule-form">取消</button>
      </div>
    </div>`;
    onRuleTypeChange();
  }
  function onRuleTypeChange() {
    const v = document.getElementById('sr-r-type').value;
    document.getElementById('sr-r-weekdays-row').style.display = (v === '不拜訪日') ? '' : 'none';
    document.getElementById('sr-r-monthdays-row').style.display = (v === '不拜訪日' || v === '請款規則') ? '' : 'none';
    document.getElementById('sr-r-time-row').style.display = (v === '在店時段') ? '' : 'none';
  }
  async function submitRule(btn) {
    const ruleType = document.getElementById('sr-r-type').value;
    // 2026-10-31 修正：這個欄位（排程處理）原本送出時叫 action，跟 Worker 轉送 GAS 時用來選路由
    // 的 action（'addRule'）撞名，會被蓋掉送到 GAS 變成「排程處理不合法：addRule」而新增失敗
    // （實測踩到，已確認 GAS 端同步改成讀 scheduleAction，兩邊要一起改才會生效）。
    const scheduleAction = document.getElementById('sr-r-action').value;
    const weekdays = [...document.querySelectorAll('.sr-r-weekday-cb:checked')].map(c => c.value).join('');
    const monthDaysEl = document.getElementById('sr-r-monthdays');
    const monthDays = monthDaysEl ? monthDaysEl.value.trim() : '';
    const timeFromEl = document.getElementById('sr-r-timefrom');
    const timeFrom = timeFromEl ? timeFromEl.value : '';
    const timeToEl = document.getElementById('sr-r-timeto');
    const timeTo = timeToEl ? timeToEl.value : '';
    const note = document.getElementById('sr-r-note').value.trim();
    const requestId = genRequestId_();
    await withBusy(btn, '新增中…', async () => {
      await post('/api/rules', { storeId: currentId, ruleType, scheduleAction, weekdays, monthDays, timeFrom, timeTo, note, source: '自己', requestId });
      toast('已新增');
      await refresh();
    });
  }

  // ---------- 拜訪前簡報（沿用既有 /generate-script） ----------
  async function genBriefing() {
    const root = document.getElementById('sr-briefing-root');
    root.innerHTML = '<div class="sr-empty">產生中…</div>';
    try {
      const visitsData = await get('/visits/' + encodeURIComponent(currentId));
      const d = await post('/generate-script', {
        pharmacyId: currentId, pharmacyName: currentData.name, pharmacist: currentData.greeting || '',
        lastVisitDays: visitsData.lastVisitDays, recentVisits: visitsData.visits || [],
        visitPurpose: '例行拜訪', recentOrders: [],
      });
      root.innerHTML = `<div style="font-size:var(--sr-text-sm);line-height:1.8;white-space:pre-wrap">${escapeHtml(d.script || '（沒有產生內容）')}</div>`;
    } catch (e) {
      root.innerHTML = `<div class="sr-empty">產生失敗：${escapeHtml(e.message)}</div>`;
    }
  }

  // ---------- AI 月摘要（預設不產生，按「產生本月摘要」才呼叫，沿用 /api/store-summary） ----------
  function currentYm_() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }
  function aiSummaryBlockHtml() {
    const month = currentYm_();
    return `<div class="sr-section">
      <div class="sr-section-title">AI 月摘要：${Number(month.slice(5, 7))} 月</div>
      <div id="sr-ai-summary-root" class="sr-ai-summary"><div class="sr-empty">載入中…</div></div>
    </div>`;
  }
  function renderAiSummary(summary, month) {
    const root = document.getElementById('sr-ai-summary-root');
    if (!root) return;
    if (!summary) {
      root.innerHTML = `<button class="sr-btn sr-btn-secondary" data-action="gen-ai-summary" data-month="${escapeHtml(month)}">產生本月摘要</button>`;
      return;
    }
    root.innerHTML = `
      <p><b>談了什麼：</b>${escapeHtml(summary.talked || '—')}</p>
      <p><b>藥師反應：</b>${escapeHtml(summary.reaction || '—')}</p>
      <p><b>要跟進：</b>${escapeHtml(summary.followUp || '—')}</p>
      <button class="sr-btn-sm" data-action="gen-ai-summary" data-month="${escapeHtml(month)}">重新產生</button>`;
  }
  async function loadAiSummary(id) {
    const month = currentYm_();
    try {
      const d = await get('/api/store-summary?id=' + encodeURIComponent(id) + '&month=' + month);
      renderAiSummary(d.summary, month);
    } catch (e) {
      const root = document.getElementById('sr-ai-summary-root');
      if (root) root.innerHTML = `<button class="sr-btn sr-btn-secondary" data-action="gen-ai-summary" data-month="${escapeHtml(month)}">產生本月摘要</button><div class="sr-empty" style="margin-top:var(--sr-space-3)">讀取快取失敗：${escapeHtml(e.message)}</div>`;
    }
  }
  async function genAiSummary(btn) {
    const month = btn.dataset.month || currentYm_();
    await withBusy(btn, '產生中…', async () => {
      const d = await post('/api/store-summary', { id: currentId, month });
      if (d.summary) { renderAiSummary(d.summary, month); toast('已產生本月摘要'); }
      else { toast(d.note || '沒有可整理的拜訪紀錄'); renderAiSummary(null, month); }
    });
  }

  // ---------- 時間軸（拜訪/叫貨/退貨/待追蹤建立結案/新店階段變化，沿用 /api/store-timeline） ----------
  const TIMELINE_FILTERS = [
    { key: 'all', label: '全部' }, { key: 'visit', label: '拜訪' }, { key: 'order', label: '叫貨' },
    { key: 'return', label: '退貨' }, { key: 'followup', label: '待追蹤' }, { key: 'stage', label: '新店階段' },
  ];
  let timelineEvents = [];
  let timelineFilter = 'all';
  function timelineFilterKeyOf_(type) {
    if (type === 'followup_created' || type === 'followup_resolved') return 'followup';
    if (type === 'stage_change') return 'stage';
    return type; // visit / order / return
  }
  // 拜訪預設顯示 Summary，沒有就顯示拜訪內容前兩行（外勤打字紀錄沒有 AI 欄位，常常只有這個）；
  // 有內容或逐字稿才給「展開全文」，純粹只有 Summary、沒有其他東西時不需要展開按鈕。
  function timelineVisitHtml_(ev) {
    const shortText = ev.summary || (ev.content || '').split('\n').slice(0, 2).join(' ') || '（沒有內容）';
    const hasMore = !!(ev.content || ev.rawTranscript);
    const fullParts = [];
    if (ev.content) fullParts.push(`<div><b>拜訪內容：</b>${escapeHtml(ev.content)}</div>`);
    if (ev.painPoints) fullParts.push(`<div><b>Pain Points：</b>${escapeHtml(ev.painPoints)}</div>`);
    if (ev.actionItems) fullParts.push(`<div><b>Action Items：</b>${escapeHtml(ev.actionItems)}</div>`);
    if (ev.rawTranscript) fullParts.push(`<div><b>逐字稿：</b>${escapeHtml(ev.rawTranscript)}</div>`);
    return `<div class="sr-timeline-item" data-timeline-type="visit">
      <div class="sr-timeline-date">${escapeHtml(ev.date || '日期不詳')}　<span class="sr-timeline-tag">拜訪${ev.purpose ? '・' + escapeHtml(ev.purpose) : ''}</span>${ev.tags ? '　' + escapeHtml(ev.tags) : ''}</div>
      <div class="sr-timeline-body">${escapeHtml(shortText)}</div>
      ${hasMore ? `<button class="sr-timeline-expand" data-action="toggle-timeline-detail">展開全文</button>
      <div class="sr-timeline-full" hidden>${fullParts.join('')}</div>` : ''}
    </div>`;
  }
  function timelineEventHtml_(ev) {
    if (ev.type === 'visit') return timelineVisitHtml_(ev);
    const dateLabel = escapeHtml(ev.date || '日期不詳');
    if (ev.type === 'order') {
      return `<div class="sr-timeline-item" data-timeline-type="order">
        <div class="sr-timeline-date">${dateLabel}　<span class="sr-timeline-tag">叫貨</span></div>
        <div class="sr-timeline-body">$${Math.round(ev.amount || 0).toLocaleString()}　${escapeHtml(ev.itemsText || '')}</div>
      </div>`;
    }
    if (ev.type === 'return') {
      return `<div class="sr-timeline-item" data-timeline-type="return">
        <div class="sr-timeline-date">${dateLabel}　<span class="sr-timeline-tag">退貨</span></div>
        <div class="sr-timeline-body">$${Math.round(ev.amount || 0).toLocaleString()}　${escapeHtml(ev.itemsText || '')}${ev.reasons ? '　原因：' + escapeHtml(ev.reasons) : ''}</div>
      </div>`;
    }
    if (ev.type === 'followup_created') {
      return `<div class="sr-timeline-item" data-timeline-type="followup">
        <div class="sr-timeline-date">${dateLabel}　<span class="sr-timeline-tag">待追蹤建立</span></div>
        <div class="sr-timeline-body">${escapeHtml(ev.item || '')}</div>
      </div>`;
    }
    if (ev.type === 'followup_resolved') {
      return `<div class="sr-timeline-item" data-timeline-type="followup">
        <div class="sr-timeline-date">${dateLabel}　<span class="sr-timeline-tag">待追蹤結案</span></div>
        <div class="sr-timeline-body">${escapeHtml(ev.item || '')}${ev.resolvedFrom ? '　（' + escapeHtml(ev.resolvedFrom) + '）' : ''}</div>
      </div>`;
    }
    if (ev.type === 'stage_change') {
      return `<div class="sr-timeline-item" data-timeline-type="stage">
        <div class="sr-timeline-date">${dateLabel}　<span class="sr-timeline-tag">新店階段</span></div>
        <div class="sr-timeline-body">${escapeHtml(ev.from || '')} → ${escapeHtml(ev.to || '')}</div>
      </div>`;
    }
    return '';
  }
  function timelineBlockHtml() {
    return `<div class="sr-section">
      <div class="sr-section-title">時間軸</div>
      <div class="sr-timeline-filters">${TIMELINE_FILTERS.map(f => `<button class="sr-filter-chip${f.key === 'all' ? ' selected' : ''}" data-action="timeline-filter" data-filter="${f.key}">${f.label}</button>`).join('')}</div>
      <div id="sr-timeline-root"><div class="sr-empty">載入中…</div></div>
    </div>`;
  }
  function renderTimeline() {
    const root = document.getElementById('sr-timeline-root');
    if (!root) return;
    const filtered = timelineFilter === 'all' ? timelineEvents : timelineEvents.filter(e => timelineFilterKeyOf_(e.type) === timelineFilter);
    root.innerHTML = filtered.length ? filtered.map(timelineEventHtml_).join('') : '<div class="sr-empty">這個分類沒有紀錄</div>';
  }
  function setTimelineFilter(key) {
    timelineFilter = key;
    document.querySelectorAll('.sr-filter-chip').forEach(b => b.classList.toggle('selected', b.dataset.filter === key));
    renderTimeline();
  }
  async function loadTimeline(id) {
    const root = document.getElementById('sr-timeline-root');
    try {
      const d = await get('/api/store-timeline?id=' + encodeURIComponent(id));
      timelineEvents = d.events || [];
      renderTimeline();
    } catch (e) {
      if (root) root.innerHTML = `<div class="sr-empty">載入失敗：${escapeHtml(e.message)}</div>`;
    }
  }

  // ---------- 進貨（近12個月長條＋常進品項，沿用既有 /pharmacy-profile） ----------
  // 2026-10-28 查到根本原因：長條圖原本讀「出貨明細」(/pharmacy-profile，SHEET_ORDER，用店名_備份比對)，
  // 跟評分(/api/plan、這個抽屜的「分級與寄賣」)讀的「訂單主檔」(SHEET_ORDER_MASTER，用店名欄位比對)是兩張
  // 完全不同的表，店家涵蓋範圍跟日期完整度都不保證一致——C133 永佳 2026/6/18 那筆 $32,270，評分讀得到
  // （tiering.consignmentAllTotal 已經證實撈得到這張單），出貨明細那邊卻讀不到。改成長條圖直接用
  // currentData.monthlyOrders（/api/store 用 orderData/returnOrderData 現算的，跟 tiering 同一份資料
  // 來源、同一個 planDate），不再另外打 /pharmacy-profile 的日期；常進品項維持用 /pharmacy-profile，
  // 因為訂單主檔沒有逐品項明細，只有出貨明細查得到，兩塊分開但各自跟對的資料源對齊。
  function monthlyOrdersChartHtml(monthlyOrders) {
    if (!monthlyOrders || !monthlyOrders.length) return '<div class="sr-empty">近12個月沒有叫貨紀錄</div>';
    const allZero = monthlyOrders.every(m => m.total === 0);
    if (allZero) return '<div class="sr-empty">近12個月沒有叫貨紀錄（訂單主檔查不到這家店近12個月的訂單）</div>';
    const maxTotal = Math.max(1, ...monthlyOrders.map(m => Math.max(0, m.total)));
    return `<div class="sr-order-bars">${monthlyOrders.map(m => {
      const label = m.key.slice(5, 7).replace(/^0/, '') + '月';
      const height = Math.round(Math.max(0, m.total) / maxTotal * 56);
      return `<div class="sr-order-bar-col">
        <div class="sr-order-bar" style="height:${height}px" title="${label}：$${m.total.toLocaleString()}（淨額，已扣退貨）"></div>
        <div class="sr-order-bar-label">${label}</div>
      </div>`;
    }).join('')}</div>`;
  }

  async function loadOrders(id) {
    const root = document.getElementById('sr-orders-root');
    const chartHtml = monthlyOrdersChartHtml(currentData?.monthlyOrders);
    try {
      const d = await get('/pharmacy-profile?pharmacy=' + encodeURIComponent(id));
      const orders = d.orders || [];
      const productTotals = {};
      orders.forEach(o => { productTotals[o.productName] = (productTotals[o.productName] || 0) + (o.qty || 0); });
      const topProducts = Object.entries(productTotals).sort((a, b) => b[1] - a[1]).slice(0, 5);

      root.innerHTML = `
        ${chartHtml}
        <div style="font-size:var(--sr-text-xs);color:var(--sr-ink-3);margin:var(--sr-space-4) 0">常進品項（不限近12個月，全部歷史紀錄，來自出貨明細）</div>
        ${topProducts.length
          ? topProducts.map(([name, qty]) => `<div class="sr-order-item">${escapeHtml(name)}　<span style="color:var(--sr-ink-2)">共 ${qty} 件</span></div>`).join('')
          : '<div class="sr-empty">還沒有出貨明細紀錄</div>'}
      `;
    } catch (e) {
      // 長條圖資料已經在 renderDrawer 時從 currentData 拿到了，/pharmacy-profile 失敗只影響「常進品項」那塊，
      // 不要把長條圖也一起蓋掉。
      root.innerHTML = `${chartHtml}<div class="sr-empty" style="margin-top:var(--sr-space-4)">常進品項載入失敗：${escapeHtml(e.message)}</div>`;
    }
  }

  // ---------- 最近報價（沿用 /api/quote/by-store，SPEC 見 quote-system/TASKS-batch3.md 對話D） ----------
  // 2026-12-12：A（Worker/GAS）對話還沒部署這支端點前，先用 QUOTE_USE_MOCK 開關接假資料開發，
  // D 完成後把這個改成 false 再問使用者合併／部署（見 TASKS-batch3.md 整合順序）。
  const QUOTE_USE_MOCK = true;
  // 「複製連結」要的完整網址：by-store 介面約定（TASKS-batch3.md 對話共用表）目前只列
  // 報價單號/日期/品項數/狀態/開啟次數/最後開啟/異常提醒，沒有附 token 或連結欄位——這裡盡量
  // 從常見欄位名湊出連結，真的湊不出來就讓按鈕停用顯示「尚無連結」，不會因為少一個欄位就整個壞掉。
  // 待確認：請 A 確認 by-store 要不要補一個 token/連結欄位，否則「複製連結」永遠灰色。
  const QUOTE_WEB_BASE = 'https://bh06211301.github.io/quote-system/q.html?t=';

  function quoteMockData_() {
    return [
      { 報價單號: 'Q26121101', 日期: '2026-12-11', 品項數: 6, 狀態: '有效', 開啟次數: 2, 最後開啟: '2026-12-11 20:15', 異常提醒: '', token: 'mocktoken1234567890ab' },
      { 報價單號: 'Q26120901', 日期: '2026-12-09', 品項數: 3, 狀態: '已撤回', 開啟次數: 0, 最後開啟: '', 異常提醒: '' },
      { 報價單號: 'Q26120501', 日期: '2026-12-05', 品項數: 8, 狀態: '有效', 開啟次數: 5, 最後開啟: '2026-12-06 01:20', 異常提醒: '同一連結被 4 個不同裝置開啟' },
    ];
  }
  function quoteLinkOf_(q) {
    if (q.url) return q.url;
    if (q.連結) return q.連結;
    const token = q.token || q.連結token || q.連結Token;
    return token ? QUOTE_WEB_BASE + encodeURIComponent(token) : null;
  }
  function quoteItemHtml_(q) {
    const link = quoteLinkOf_(q);
    const revoked = q.狀態 === '已撤回';
    return `<div class="sr-list-item">
      <div>
        <div class="sr-list-item-main">${escapeHtml(q.報價單號)}　${escapeHtml(q.日期 || '')}${revoked ? '　<span style="color:var(--sr-ink-3)">（已撤回）</span>' : ''}</div>
        <div class="sr-list-item-sub">${q.品項數 != null ? q.品項數 + ' 項' : ''}　開啟 ${q.開啟次數 || 0} 次${q.最後開啟 ? '　最後：' + escapeHtml(q.最後開啟) : ''}</div>
        ${q.異常提醒 ? `<div class="sr-list-item-sub" style="color:var(--sr-danger);font-weight:var(--sr-weight-bold)">⚠ ${escapeHtml(q.異常提醒)}</div>` : ''}
      </div>
      <div style="display:flex;flex-direction:column;gap:4px;align-items:flex-end">
        <button class="sr-btn-sm" data-action="quote-copy-link" data-link="${escapeHtml(link || '')}" ${link ? '' : 'disabled title="尚無連結"'}>複製連結</button>
        <button class="sr-btn-sm" data-action="quote-revoke" data-id="${escapeHtml(q.報價單號)}" ${revoked ? 'disabled' : ''}>撤回</button>
      </div>
    </div>`;
  }
  function quoteBlockHtml() {
    return `<div class="sr-section">
      <div class="sr-section-title">最近報價${QUOTE_USE_MOCK ? '<span style="font-size:var(--sr-text-xs);color:var(--sr-ink-3);font-weight:normal">（測試資料）</span>' : ''}</div>
      <div id="sr-quotes-root"><div class="sr-empty">載入中…</div></div>
    </div>`;
  }
  async function loadQuotes(id) {
    const root = document.getElementById('sr-quotes-root');
    if (!root) return;
    try {
      const list = QUOTE_USE_MOCK ? quoteMockData_() : await get('/api/quote/by-store?store=' + encodeURIComponent(id));
      root.innerHTML = list.length ? list.map(quoteItemHtml_).join('') : '<div class="sr-empty">目前沒有報價紀錄</div>';
    } catch (e) {
      root.innerHTML = `<div class="sr-empty">載入失敗：${escapeHtml(e.message)}</div>`;
    }
  }
  async function copyQuoteLink(btn) {
    const link = btn.dataset.link;
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      toast('已複製連結');
    } catch (e) {
      toast('複製失敗：' + e.message, true);
    }
  }
  async function revokeQuote(btn, quoteNo) {
    if (!confirm(`確定撤回報價 ${quoteNo}？撤回後對方開啟連結會顯示已失效。`)) return;
    await withBusy(btn, '撤回中…', async () => {
      if (QUOTE_USE_MOCK) {
        toast('（測試資料）已撤回');
        await loadQuotes(currentId);
        return;
      }
      await post('/api/quote/revoke', { 報價單號: quoteNo });
      toast('已撤回');
      await loadQuotes(currentId);
    });
  }

  // ---------- 加入今天：共用最小實作（2026-12-10） ----------
  // 給沒有 window.addAnchor／window.toggleCol2 的頁面（customers.html／funnel.html／monthly.html／
  // followups.html／records.html）用。planner.html 本身有 addAnchor/toggleCol2，行為完全不變，
  // 走下面 addToday() 裡的既有分支，不會進到這段。
  //
  // 只走現有 POST /api/today-plan（整天覆蓋，跟 planner.html saveTodayPlanNow_／field-v2.html
  // fv2SaveFullDayPlan_ 同一支端點），不開新端點、不加欄位。寫入前用台北時間的「今天」。
  function srTodayIsoTaipei_() {
    const taipei = new Date(Date.now() + 8 * 3600000);
    return `${taipei.getUTCFullYear()}-${String(taipei.getUTCMonth() + 1).padStart(2, '0')}-${String(taipei.getUTCDate()).padStart(2, '0')}`;
  }

  // 店家規則衝突判斷：從 planner.html resolveRuleStatus_／evalRuleStatusClient_ 搬最小一份過來
  // （不改 Worker/GAS，純前端邏輯）。rules 直接用開抽屜時 /api/store 已經回傳的 currentData.rules，
  // 不用再多打一次 API。
  const SR_WEEKDAY_NAMES_ = ['日', '一', '二', '三', '四', '五', '六'];
  function srMatchesWeekday_(weekdaysStr, planDate) {
    if (!weekdaysStr) return false;
    return String(weekdaysStr).split(/[、,]/).map(s => s.trim()).includes(SR_WEEKDAY_NAMES_[planDate.getDay()]);
  }
  function srMatchesMonthDay_(monthDaysStr, planDate) {
    if (!monthDaysStr) return false;
    const m = String(monthDaysStr).match(/^(\d+)\s*-\s*(\d+)$/);
    if (!m) return false;
    const day = planDate.getDate();
    return day >= parseInt(m[1], 10) && day <= parseInt(m[2], 10);
  }
  function srEvalRuleStatus_(rules, planDate) {
    const matched = (rules || []).filter(r => {
      if (!r.weekdays && !r.monthDays) return true;
      return srMatchesWeekday_(r.weekdays, planDate) || srMatchesMonthDay_(r.monthDays, planDate);
    });
    if (!matched.length) return { status: '可以去', rules: [] };
    if (matched.some(r => r.action === '擋住')) return { status: '擋住', rules: matched.map(r => r.note).filter(Boolean) };
    if (matched.some(r => r.action === '自動調整')) return { status: '自動調整', rules: matched.map(r => r.note).filter(Boolean) };
    return { status: '提醒', rules: matched.map(r => r.note).filter(Boolean) };
  }

  // clientUpdatedAt 衝突判斷基準：跟 planner.html loadTodayList_／field-v2.html fv2LatestUpdatedAt_
  // 同一套做法——這天所有列（不分現役/移除）裡最新的「更新時間」。
  function srLatestUpdatedAt_(rows) {
    return rows.reduce((max, r) => (r.updatedAt && (!max || r.updatedAt > max)) ? r.updatedAt : max, null);
  }
  // 「移除」標記列：跟 planner.html todayListRemovedRowPayload_／field-v2.html
  // fv2RemovedTodayRowPayload_ 同一套欄位，整天覆蓋時要原樣帶著送出，否則 GAS 會把「今天不去」
  // 的標記一起刪掉、再也放不回來。
  function srRemovedRowPayload_(m) {
    return {
      seq: '', storeId: m.storeId || '', name: m.name || '', address: '',
      types: [], purposes: [], purposeNote: '', autoTask: '', amount: '',
      stayMin: '', stayManual: false, arrival: '',
      source: m.source || '錨點', confirmed: false, status: '移除', note: '',
    };
  }

  const SR_ADD_TODAY_SOURCE_ = { anchor: '手動', maybe: '順路（分級頁加入）' };
  const SR_ADD_TODAY_LABEL_ = { anchor: '已加入今天一定要去', maybe: '已加入今天順路' };

  // withBusy 的 finally 永遠把按鈕復原成原狀，不適合這裡——成功時要把按鈕永久改成「已在今天」、
  // 失敗/衝突時才要復原讓使用者重試。另外寫一個不自動復原成功狀態的版本，不去改 withBusy
  // 本身（其他呼叫端都依賴它一律復原的行為）。
  // 2026-12-10 審查改：失敗/衝突/規則擋住原本用 alert() 擋住畫面，改成不阻塞的紅色 toast——
  // 訊息內容不變，只是不會卡住操作；按鈕一樣恢復成可再按的狀態。
  async function srWithBusyKeepOnSuccess_(btn, busyLabel, fn) {
    if (!btn || btn.disabled) return;
    const originalLabel = btn.textContent;
    btn.disabled = true;
    btn.textContent = busyLabel;
    try {
      await fn();
    } catch (e) {
      toast(e.message, true);
      btn.disabled = false;
      btn.textContent = originalLabel;
    }
  }

  function srMarkAlreadyInToday_(btn) {
    if (!btn) return;
    btn.disabled = true;
    btn.textContent = '已在今天';
  }

  // 開抽屜時先查一次今天的行程，已經在清單裡的話兩顆按鈕都直接顯示「已在今天」並停用——
  // 不是等使用者按下去才發現重複。查詢失敗就維持原按鈕文字，不擋使用者操作（之後按下去時
  // addTodaySharedWrite_ 自己還會再查一次、一樣會擋住重複寫入，這裡只是提早提示，不是唯一防線）。
  async function srCheckAlreadyInToday_() {
    const anchorBtn = document.querySelector('[data-action="add-today"][data-kind="anchor"]');
    const maybeBtn = document.querySelector('[data-action="add-today"][data-kind="maybe"]');
    if (!anchorBtn && !maybeBtn) return;
    try {
      const planRes = await get('/api/plan?date=' + srTodayIsoTaipei_());
      const already = (planRes.todayPlanRows || []).some(r => r.storeId === currentId);
      if (already) {
        srMarkAlreadyInToday_(anchorBtn);
        srMarkAlreadyInToday_(maybeBtn);
      }
    } catch (e) {
      console.warn('查詢今天行程失敗，略過「已在今天」預檢查', e);
    }
  }

  // 共用寫入本體：GET /api/plan 一次拿到 todayPlanRows（現役列）跟 todayPlanRemovedIds（今天不去
  // 標記），確認過 GET /api/today-plan 不會回傳移除列（worker.js handleGetTodayPlan 篩掉了
  // status==='移除'），所以不能只打那支——改打 /api/plan（較重，但不用改 Worker/GAS）同時拿到
  // 兩份，省掉另外多打一次 /api/today-plan。
  async function addTodaySharedWrite_(btn, kind) {
    await srWithBusyKeepOnSuccess_(btn, '加入中…', async () => {
      // planDate 從台北「今天」的日期字串建構（跟 planner.html resolveRuleStatus_ 同一套做法），
      // 不直接用 new Date()——瀏覽器本機時區不保證是台北時間，裝置時區設錯會算錯星期/日期。
      const dateIso = srTodayIsoTaipei_();
      const planDate = new Date(dateIso.replace(/-/g, '/'));
      const ruleStatus = srEvalRuleStatus_(currentData?.rules, planDate);
      if (ruleStatus.status === '擋住') {
        throw new Error('這家店今天被規則擋住，不能加入今天：' + (ruleStatus.rules.join('、') || '（規則沒有填說明）'));
      }

      const planRes = await get('/api/plan?date=' + dateIso);
      const activeRows = planRes.todayPlanRows || [];
      if (activeRows.some(r => r.storeId === currentId)) {
        srMarkAlreadyInToday_(btn);
        srMarkAlreadyInToday_(document.querySelector(`[data-action="add-today"][data-kind="${kind === 'anchor' ? 'maybe' : 'anchor'}"]`));
        toast('已在今天行程裡');
        return;
      }
      const removedToday = planRes.todayPlanRemovedIds || [];
      const clientUpdatedAt = srLatestUpdatedAt_([...activeRows, ...removedToday]);

      const newRow = {
        storeId: currentId, name: currentData.name, address: currentData.address || '',
        types: [], purposes: ['例行拜訪'], purposeNote: '', autoTask: '', amount: '',
        stayMin: 20, stayManual: false, arrival: '',
        source: SR_ADD_TODAY_SOURCE_[kind] || '手動', confirmed: false, status: '待去', note: '',
      };
      const renumbered = [...activeRows, newRow].map((r, i) => ({ ...r, seq: i + 1 }));
      const removedRows = removedToday.map(srRemovedRowPayload_);
      const body = { date: dateIso, rows: [...renumbered, ...removedRows], clientUpdatedAt };
      if (TEST_MODE) body.sheetName = '今日行程_TEST';

      const resp = await post('/api/today-plan', body);
      if (resp.conflict) throw new Error('今天行程剛被更新，請重新整理後再試一次');
      if (!resp.success) throw new Error(resp.error || '存檔失敗（伺服器回應沒有 success）');

      srMarkAlreadyInToday_(btn);
      srMarkAlreadyInToday_(document.querySelector(`[data-action="add-today"][data-kind="${kind === 'anchor' ? 'maybe' : 'anchor'}"]`));
      toast(SR_ADD_TODAY_LABEL_[kind] + (TEST_MODE ? '（測試分頁）' : ''));
    });
  }

  // ---------- 加入今天（跟主頁面的整合點，duck typing） ----------
  async function addToday(btn, kind) {
    if (kind === 'anchor' && typeof window.addAnchor === 'function') {
      await withBusy(btn, '加入中…', async () => {
        await window.addAnchor({ id: currentId, name: currentData.name, source: '手動', item: '藥局檔案加入', deadline: null });
        toast('已加入今天一定要去');
      });
      return;
    }
    if (kind === 'maybe' && typeof window.toggleCol2 === 'function') {
      // 跟主頁面整合的另一個坑：planner.html 的 planData 是用 let 宣告的全域變數，
      // 這種宣告不會變成 window.planData（跟 function 宣告會變成 window.xxx 不一樣），
      // 要用 typeof 檢查裸變數名稱是否存在，不能寫 window.planData（永遠是 undefined，會誤判）。
      const pd = (typeof planData !== 'undefined') ? planData : null;
      if (!pd?.recommended?.some(x => x.id === currentId)) {
        alert('這家店目前不在順路推薦清單裡（可能是已排除的店，或這個頁面沒有推薦清單）');
        return;
      }
      window.toggleCol2(currentId); // 純前端勾選，不寫入任何資料，不需要 busy 狀態
      toast('已加入今天順路清單');
      return;
    }
    // 沒有 window.addAnchor／window.toggleCol2（customers.html 等頁面）：走共用最小實作。
    await addTodaySharedWrite_(btn, kind);
  }

  async function refresh() {
    try {
      const data = await get('/api/store?id=' + encodeURIComponent(currentId));
      currentData = data;
      renderDrawer(data);
    } catch (e) {
      alert('重新載入失敗：' + e.message);
    }
  }

  function renderDrawer(data) {
    const root = document.getElementById('sr-drawer-root');
    const panel = root.querySelector('.sr-drawer-panel');
    // 區域顯示「縣市＋行政區」（例如新北市鶯歌區），不是內部歸檔用的「實體資料夾」；
    // 「藥師：」顯示的是 L 欄「稱呼」（真人姓名），不是 K 欄「Key Man」（那欄實際存的是職稱，
    // 固定寫「藥師」兩個字，CLAUDE.md 早就記錄過這個欄名跟內容對不上的坑，2026-10-28 改回正確欄位）。
    const cityDistrict = [data.city, data.district].filter(Boolean).join('');
    panel.innerHTML = `
      <button class="sr-drawer-close" aria-label="關閉" data-action="close">✕</button>
      <div class="sr-drawer-header">
        <div class="sr-drawer-title-row">
          <span class="sr-drawer-name">${escapeHtml(data.name)}</span>
          ${data.stage ? `<span class="sr-drawer-stage">${escapeHtml(data.stage)}</span>` : ''}
        </div>
        <div class="sr-drawer-meta">${escapeHtml(data.id)}${cityDistrict ? '　' + escapeHtml(cityDistrict) : ''}${data.greeting ? '　藥師：' + escapeHtml(data.greeting) : ''}</div>
        ${data.address ? `<div class="sr-drawer-address"><a href="https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(data.address)}" target="_blank" rel="noopener">📍 ${escapeHtml(data.address)}</a></div>` : ''}
        <div class="sr-drawer-actions">
          <button class="sr-btn sr-btn-primary" data-action="add-today" data-kind="anchor">加入今天：一定要去</button>
          <button class="sr-btn sr-btn-secondary" data-action="add-today" data-kind="maybe">加入今天：順路</button>
          ${TEST_MODE ? '<span style="align-self:center;font-size:var(--sr-text-xs);color:var(--sr-danger);font-weight:var(--sr-weight-bold)">測試模式：加入今天會寫到「今日行程_TEST」</span>' : ''}
          <button class="sr-btn sr-btn-tertiary" disabled title="排在之後的階段才做">延後</button>
          <button class="sr-btn sr-btn-tertiary" ${data.phone ? '' : 'disabled'} data-action="call-phone" data-phone="${escapeHtml(data.phone || '')}">打電話</button>
        </div>
      </div>
      ${data.isDadStore ? `<div class="sr-dad-reminder">
        <div>送貨：帳單要還給老爸</div>
        <div>請款：收到的錢要交給老爸</div>
      </div>` : ''}
      <div class="sr-drawer-body">
        ${tieringBlockHtml(data)}
        ${aiSummaryBlockHtml()}
        ${followupsBlockHtml(data)}
        ${rulesBlockHtml(data)}
        <div class="sr-section">
          <div class="sr-section-title">拜訪前簡報</div>
          <div id="sr-briefing-root"><button class="sr-btn sr-btn-secondary" data-action="gen-briefing">產生話術</button></div>
        </div>
        ${timelineBlockHtml()}
        <div class="sr-section">
          <div class="sr-section-title">進貨</div>
          <div id="sr-orders-root"><div class="sr-empty">載入中…</div></div>
        </div>
        ${quoteBlockHtml()}
        ${data.type === 'new-store' ? screeningBlockHtml(data) : ''}
        <div class="sr-section" style="border-bottom:none">
          <div class="sr-section-title">漏斗歷程</div>
          <div style="font-size:var(--sr-text-sm);color:var(--sr-ink-2)">${data.type === 'new-store' ? escapeHtml(data.stage || '') : '正式客戶'}</div>
        </div>
      </div>
    `;
    timelineFilter = 'all';
    loadAiSummary(data.id);
    loadTimeline(data.id);
    loadOrders(data.id);
    loadQuotes(data.id);
    // 共用「加入今天」預檢查：只有沒有 window.addAnchor 的頁面才需要（planner.html 自己的
    // anchors/todayList 狀態已經知道今天有哪些店，不用另外查一次）。
    if (typeof window.addAnchor !== 'function') srCheckAlreadyInToday_();
  }

  window.StoreDrawer = {
    open, close,
    _toggleFollowupForm: toggleFollowupForm,
    _onFollowupDeadlineTypeChange: onFollowupDeadlineTypeChange,
    _submitFollowup: submitFollowup,
    _resolveFollowup: resolveFollowup,
    _toggleRuleForm: toggleRuleForm,
    _onRuleTypeChange: onRuleTypeChange,
    _submitRule: submitRule,
    _genBriefing: genBriefing,
    _addToday: addToday,
    _copyQuoteLink: copyQuoteLink,
    _revokeQuote: revokeQuote,
  };
})();
