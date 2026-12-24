// CarPlay 出發清單（2026-12-07）：iPhone 捷徑呼叫 GET /api/departure-brief，拿到一段給通知顯示、
// 也給 Siri「朗讀」的文字。這裡只放純函式（不碰 fetch/KV/試算表），worker.js 負責把「今日行程／
// 待追蹤／店家規則」整理成下面的純物件再丟進來，測試直接 import 這支。
//
// 2026-12-07 晚 v2：改成口語（使用者實際用 Siri 聽，條列的「1.」「｜」「（）」唸起來很怪），並加 mode：
//   mode='all'（預設）  全部剩下的站，一站一句
//   mode='next'         只講下一站要做什麼＋後面還有幾站（CarPlay 每次上車用）
//   mode='bring'        只講今天要帶的東西＋第一站（離開公司時用）
//
// 輸入：
//   date       'YYYY-MM-DD'
//   rows       今日行程列（todayPlanRowToObj_ 的形狀，已排除「移除」並依順序排好）
//   followups  [{ storeId, item }]（只放「未完成」）
//   rules      { [storeId]: { status, rules:[說明文字] } }（evalRuleStatus 的結果，只放非「可以去」）
//   mode       'all' | 'next' | 'bring'
// 輸出：{ date, mode, total, remaining, stops:[...], text }
//
// 只算「還沒做完」的站（狀態＝待去／已到），已完成／跳過的不再提醒。

const DONE_STATUSES_ = ['完成', '跳過', '移除'];
const ORDINALS_ = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二', '十三', '十四', '十五'];
export const BRIEF_MODES_ = ['all', 'next', 'bring'];

export function shortName_(name) {
  const s = String(name || '').trim();
  return s.replace(/(健保|大|藥師)?藥局$/, '').trim() || s;
}

// 金額唸法：Siri 看到「$3,200」會唸成「三千兩百美元」，改成「3200元」
function amountSpeech_(v) {
  const n = Number(String(v || '').replace(/[^\d.-]/g, ''));
  return Number.isFinite(n) && n > 0 ? Math.round(n) + '元' : '';
}

// 「要做的事」是 planner 自動組的短文字（例：「對帳 3 張 $28,450」），把金額符號改成唸得順的格式
export function speechify_(text) {
  return String(text || '')
    .replace(/\$\s*([\d,]+)/g, (_, d) => d.replace(/,/g, '') + '元')
    .replace(/[｜|]/g, '，')
    .replace(/[（(]/g, '，').replace(/[）)]/g, '')
    .replace(/([\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])/g, '$1，') // 「整理帳單 下週來整理」→「整理帳單，下週來整理」
    .replace(/\s+/g, ' ')
    .trim();
}

// 'HH:MM'（24 小時制）→「下午4點22分」；格式不對就回空字串，不唸
export function timeSpeech_(hhmm) {
  const m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})/);
  if (!m) return '';
  const h = parseInt(m[1], 10), min = parseInt(m[2], 10);
  if (h > 23 || min > 59) return '';
  const period = h < 5 ? '凌晨' : h < 12 ? '早上' : h < 13 ? '中午' : h < 18 ? '下午' : '晚上';
  const h12 = h > 12 ? h - 12 : (h === 0 ? 12 : h);
  return `${period}${h12}點${min ? min + '分' : ''}`;
}

// demo=1 用的寫死假資料（給 worker.js 在不想碰試算表時直接套用）：4 站，第一站已完成（驗證
// 「跑完的站不唸」），其餘待去各自示範送貨／對帳／老爸帳＋待追蹤＋目的備註＋店家規則四種情境。
export const DEMO_BRIEF_INPUT_ = {
  rows: [
    { storeId: 'DEMO1', regionKey: 'No2', name: '牧風藥局', types: [], purposes: ['例行拜訪'], arrival: '13:50', status: '完成', autoTask: '', purposeNote: '', amount: '' },
    { storeId: 'DEMO2', regionKey: 'No3', name: '熊羽健保藥局', types: ['送貨'], purposes: ['送貨'], arrival: '14:05', status: '待去', autoTask: '送貨 $3,200', purposeNote: '', amount: '3200' },
    { storeId: 'DEMO3', regionKey: 'No1', name: '松江健保藥局', types: ['寄賣對帳'], purposes: ['對帳請款'], arrival: '14:40', status: '待去', autoTask: '對帳 3 張 $28,450', purposeNote: '帶新品試用包', amount: '' },
    { storeId: 'DEMO4', regionKey: 'No4', name: '仁愛藥局', types: [], purposes: ['例行拜訪'], arrival: '15:20', status: '待去', autoTask: '帳單還老爸', purposeNote: '', amount: '' },
  ],
  followups: [
    { storeId: 'DEMO2', item: '確認退貨' },
  ],
  rules: {
    DEMO4: { status: '提醒', rules: ['拜訪前先打電話'] },
  },
  deliveryCounts: { DEMO2: 2 },
  nextReminders: { DEMO3: '跟藥師確認新品試用的反應', DEMO4: '問老闆娘下個月要不要補貨' },
};

// 2026-12-08：送貨改講「幾筆貨」不講金額（使用者：金額對出門沒意義）。筆數＝訂單主檔當天
// 業務親送的訂單數，worker.js 算好丟進來（deliveryCounts）。
const COUNT_ZH_ = ['', '一', '兩', '三', '四', '五', '六', '七', '八', '九', '十'];
export function countZh_(n) {
  const k = parseInt(n, 10);
  return k > 0 && k <= 10 ? COUNT_ZH_[k] : (k > 0 ? String(k) : '');
}
function deliveryPhrase_(count) {
  const c = countZh_(count);
  return c ? `送${c}筆貨` : '送貨';
}

function ordinal_(i) { return ORDINALS_[i] || String(i + 1); }

function joinZh_(items) {
  if (items.length <= 1) return items.join('');
  return items.slice(0, -1).join('、') + '，還有' + items[items.length - 1];
}

function endSentence_(s) {
  const t = String(s || '').trim().replace(/[，,、。；;]+$/, '');
  return t ? t + '。' : '';
}

// 拜訪內容裡 field-v2 存的「下次要記得：xxx」（field-v2.html 把下次要記得附在拜訪內容最後一行）
export function extractNextReminder_(content) {
  const m = String(content || '').match(/下次要記得[：:]\s*([^\n]+)/);
  return m ? m[1].trim() : '';
}

// 今日行程列 → 還沒做完的站（出發清單跟到站播報共用同一套整理規則）
function pendingStops_({ rows, followups, rules, deliveryCounts, nextReminders }) {
  const pending = rows.filter(r => DONE_STATUSES_.indexOf(r.status || '待去') < 0);

  const followupsByStore = {};
  (followups || []).forEach(f => {
    if (!f.storeId || !f.item) return;
    (followupsByStore[f.storeId] = followupsByStore[f.storeId] || []).push(f);
  });

  return pending.map((r, i) => {
    const types = r.types || [];
    const purposes = (r.purposes || []).filter(Boolean);
    const autoTask = String(r.autoTask || '').trim();
    const fus = (r.storeId && followupsByStore[r.storeId]) || [];
    const rule = (r.storeId && rules && rules[r.storeId]) || null;
    return {
      order: i + 1,
      storeId: r.storeId || '',
      name: String(r.name || '').trim(),
      arrival: r.arrival || '',
      status: r.status || '待去',
      purposes,
      isDelivery: types.includes('送貨') || purposes.includes('送貨'),
      isRecon: types.includes('寄賣對帳') || purposes.includes('對帳請款'),
      forDad: /老爸/.test(autoTask),
      amount: amountSpeech_(r.amount),
      deliveryCount: (r.storeId && deliveryCounts && deliveryCounts[r.storeId]) || 0,
      regionKey: r.regionKey || '',
      nextReminder: String((r.storeId && nextReminders && nextReminders[r.storeId]) || '').trim(),
      autoTask,
      purposeNote: String(r.purposeNote || '').trim(),
      followups: fus.map(f => String(f.item).split(/\r?\n/)[0].trim()).filter(Boolean),
      ruleNotes: rule ? (rule.rules || []).filter(Boolean) : [],
      ruleBlocked: !!(rule && rule.status === '擋住'),
    };
  });
}

export function buildDepartureBrief_({ date, rows, followups, rules, mode, demo, deliveryCounts, nextReminders, folderColors }) {
  const m = BRIEF_MODES_.includes(mode) ? mode : 'all';
  const all = Array.isArray(rows) ? rows : [];
  // 2026-12-24 使用者：沒排行程的日子（假日）不要播報 → 回空內容，捷徑看到空的就靜默結束。
  // empty 只在這種情況才帶，有行程時的輸出跟以前完全一樣。
  if (!all.length) return { date, mode: m, demo: !!demo, empty: true, total: 0, remaining: 0, stops: [], text: '' };
  const stops = pendingStops_({ rows: all, followups, rules, deliveryCounts, nextReminders });

  const rawText = m === 'next' ? renderNextText_(stops, all.length, folderColors)
    : m === 'bring' ? renderBringText_(stops, all.length, folderColors)
    : renderBriefText_(stops, all.length, folderColors);
  const text = demo ? '這是測試資料。\n' + rawText : rawText;
  return { date, mode: m, demo: !!demo, total: all.length, remaining: stops.length, stops, text };
}

function emptyText_(stops, total) {
  if (!stops.length) return `今天${countZh_(total) || total}個站都跑完了，收工！`;
  return null;
}

// 一站講一段：「第一站光唯，預計下午4點22分到，這次是例行拜訪。要對帳3張28450元。要追蹤確認退貨。注意，週一公休。」
// 「要做的事」唸稿：送貨→「送兩筆貨」、對帳→「對帳五張」（都不唸金額）
export function taskSpeech_(s) {
  return speechify_(String(s.autoTask || '')
    .replace(/送貨\s*\$?\s*[\d,]*\s*元?/, m => (s.isDelivery ? deliveryPhrase_(s.deliveryCount) : m))
    .replace(/對帳\s*(\d+)\s*張\s*\$?\s*[\d,]*\s*元?/g, (_, n) => `對帳${countZh_(n) || n}張`));
}

export function stopSpeech_(s, idx, { withOrdinal = true } = {}) {
  const parts = [];
  // 2026-12-09 使用者：預計到達時間不用唸；例行拜訪不用特別講；對帳只講張數不講金額。
  const lead = withOrdinal ? `第${ordinal_(idx)}站${s.name}` : s.name;
  let head = lead;
  const task = taskSpeech_(s);
  // 「要做的事」開頭已經是目的（例：送兩筆貨、對帳五張）就不再重複說「這次是…」
  const purposes = s.purposes.filter(p => p !== '例行拜訪' && !task.startsWith(p.slice(0, 2)) && !(p === '送貨' && /^送.*貨/.test(task)));
  if (purposes.length) head += `，這次是${purposes.join('跟')}`;
  if (task) head += '，' + task;
  parts.push(endSentence_(head));
  if (s.purposeNote) parts.push(endSentence_(speechify_(s.purposeNote)));
  const reminds = remindItems_(s);
  if (reminds.length) parts.push(endSentence_('要記得' + reminds.join('，還有')));
  if (s.ruleNotes.length) parts.push(endSentence_((s.ruleBlocked ? '要注意，' : '提醒你，') + s.ruleNotes.map(speechify_).join('，')));
  return parts.join('');
}

// 帳單資料夾：只有要寄單／請款／對帳，或有老爸帳的站才需要（使用者 2026-12-08：送貨不用帶）。
// 這些站各在哪一區（No1~No7，一區一個實體資料夾），依出現順序去重。
// 「No1」唸成「一號」，有設定顏色就唸「一號紅色資料夾」。
export function needsFolder_(s) {
  return s.isRecon || s.forDad || /請款|寄單|對帳/.test(s.autoTask || '') || (s.purposes || []).some(p => /請款|對帳/.test(p));
}
export function folderPhrase_(stops, folderColors) {
  const keys = [];
  stops.filter(needsFolder_).forEach(s => { if (s.regionKey && !keys.includes(s.regionKey)) keys.push(s.regionKey); });
  if (!keys.length) return '';
  const names = keys.map(k => {
    if (k === 'other') return '其他資料夾';
    const n = parseInt(String(k).replace(/\D/g, ''), 10);
    const num = n ? (n === 2 ? '二' : countZh_(n)) + '號' : String(k);
    const color = (folderColors && folderColors[k]) || '';
    return num + color + '資料夾';
  });
  return names.length === 1 ? names[0] : names.slice(0, -1).join('、') + '跟' + names[names.length - 1];
}

function bringItems_(stops, folderColors) {
  const items = [];
  const folder = folderPhrase_(stops, folderColors);
  if (folder) items.push(folder);
  stops.filter(s => s.isDelivery).forEach(s => { const c = countZh_(s.deliveryCount); items.push(`${shortName_(s.name)}要送的${c ? c + '筆' : ''}貨`); });
  stops.filter(s => s.isRecon).forEach(s => items.push(`${shortName_(s.name)}的對帳單`));
  stops.filter(s => s.forDad).forEach(s => items.push(`${shortName_(s.name)}要給老爸的帳`));
  stops.filter(s => /帶/.test(s.purposeNote)).forEach(s => items.push(`${shortName_(s.name)}那邊${speechify_(s.purposeNote).replace(/^帶/, '要帶')}`));
  return items;
}

function headSentence_(stops, total) {
  return `今天${stops.length === total ? '有' : '還剩'}${countZh_(stops.length) || stops.length}個站。`;
}

// 2026-12-08 使用者回饋：全覽版只留「今天有幾個站＋要帶的東西」，每站逐一唸太重複；改成再加
// 「要記得的事」＝上次拜訪「下次要記得」＋未完成待追蹤（重複的只講一次）。
export function remindItems_(s) {
  const items = [];
  const push = t => {
    const v = speechify_(t).replace(/[。；;]+$/, '');
    if (!v) return;
    if (items.some(x => x.includes(v) || v.includes(x))) return;
    items.push(v);
  };
  if (s.nextReminder) push(s.nextReminder);
  s.followups.filter(f => !(s.autoTask && s.autoTask.includes(f))).forEach(push);
  return items;
}

// 2026-12-08/09 使用者回饋：「要帶」跟「要記得」合成同一句；同樣的東西把店名合在一起講：
// 「記得帶三號黑色資料夾跟五號白色資料夾，柏仁、良方、美安、禾宥帶對帳單；熊羽送兩筆貨；良方還要整理帳單，下週來整理。」
export function groupedTaskPhrases_(stops) {
  const names = arr => arr.map(s => shortName_(s.name)).join('、');
  const phrases = [];
  // 2026-12-09 使用者：「柏仁、良方、美安、禾宥，這四家需要帶對帳單」
  const groupPhrase = (arr, what) => arr.length > 1
    ? `${names(arr)}，這${countZh_(arr.length) || arr.length}家需要帶${what}`
    : `${names(arr)}需要帶${what}`;
  const recon = stops.filter(s => s.isRecon);
  if (recon.length) phrases.push(groupPhrase(recon, '對帳單'));
  const dad = stops.filter(s => s.forDad);
  if (dad.length) phrases.push(groupPhrase(dad, '老爸的帳'));
  const extrasOf = s => {
    const extra = [];
    if (/帶/.test(s.purposeNote)) extra.push('帶' + speechify_(s.purposeNote).replace(/^要?帶/, '').replace(/[。；;]+$/, ''));
    remindItems_(s).forEach(r => extra.push(r));
    return extra;
  };
  // 送貨的店：送幾筆貨跟它自己的事講在一起（「熊羽送兩筆貨、確認退貨」）
  stops.filter(s => s.isDelivery).forEach(s => phrases.push(shortName_(s.name) + [deliveryPhrase_(s.deliveryCount), ...extrasOf(s)].join('、')));
  stops.filter(s => !s.isDelivery).forEach(s => {
    const extra = extrasOf(s);
    if (!extra.length) return;
    phrases.push(shortName_(s.name) + (s.isRecon || s.forDad ? '還要' : '') + extra.join('，還有'));
  });
  return phrases;
}

export function renderBriefText_(stops, total, folderColors) {
  const empty = emptyText_(stops, total);
  if (empty) return empty;
  const out = [headSentence_(stops, total)];
  const folder = folderPhrase_(stops, folderColors);
  const phrases = groupedTaskPhrases_(stops);
  if (folder || phrases.length) {
    out.push(endSentence_('記得' + (folder ? '帶' + folder + (phrases.length ? '，' : '') : '') + phrases.join('；')));
  }
  return out.join('\n');
}

// 2026-12-08：CarPlay 只設一個自動化（mode=next）。今天一站都還沒處理（剛從公司出發）時，
// 先講全覽（幾個站＋要帶的資料夾/東西＋要記得），再講第一站；跑過任何一站之後只講下一站。
export function renderNextText_(stops, total, folderColors) {
  const empty = emptyText_(stops, total);
  if (empty) return empty;
  // 2026-12-09 修正：使用者在店裡按了「我到了」（狀態＝已到）但還沒存拜訪紀錄就上車，
  // 舊版把「已到」也當「還沒處理」，以為今天還沒出發，又唸一次全天＋第一站。
  // 改成：任何一站不是「待去」就算已經出發；下一站＝第一個「待去」；
  // 「已到」但還沒記錄的店，提醒補記。
  const started = stops.length < total || stops.some(s => s.status !== '待去');
  const out = [];
  if (!started) {
    const s = stops[0];
    out.push(renderBriefText_(stops, total, folderColors));
    out.push('第一站，' + stopSpeech_(s, 0, { withOrdinal: false }));
    const rest = stops.length - 1;
    out.push(rest ? `這家跑完，後面還有${countZh_(rest) || rest}個站。` : '這是今天最後一站了。');
    return out.join('\n');
  }
  const arrived = stops.filter(s => s.status === '已到');
  const todo = stops.filter(s => s.status !== '已到');
  if (arrived.length) out.push(endSentence_(arrived.map(s => shortName_(s.name)).join('、') + '記得補拜訪紀錄'));
  if (!todo.length) {
    out.push('今天排的店都去過了，補完紀錄就可以收工。');
    return out.join('\n');
  }
  out.push('下一站，' + stopSpeech_(todo[0], 0, { withOrdinal: false }));
  const rest = todo.length - 1;
  out.push(rest ? `這家跑完，後面還有${countZh_(rest) || rest}個站。` : '這是今天最後一站了。');
  return out.join('\n');
}

export function renderBringText_(stops, total, folderColors) {
  const empty = emptyText_(stops, total);
  if (empty) return empty;
  const out = [headSentence_(stops, total)];
  const items = bringItems_(stops, folderColors);
  out.push(items.length ? endSentence_('出門前確認一下，要帶' + joinZh_(items)) : '今天不用特別帶東西。');
  out.push(endSentence_(`第一站是${stops[0].name}`));
  return out.join('\n');
}

// ============================================================
// 到站播報（2026-12-24）：iPhone 捷徑在 CarPlay 斷開時呼叫 GET /api/arrival-brief，念「現在這一家」
// 的店家資訊。跟出發清單共用 pendingStops_／stopSpeech_／remindItems_，只多了「挑哪一家」跟「藥師稱呼」。
//
// 額外輸入：
//   position     { lat, lng } 或 null（沒定位）
//   stores       { [storeId]: 客戶表那一列（greeting、confirmedLat/Lng、lat/lng）}
//   distanceKm   (a, b) => 公里（worker.js 傳 haversineKm_ 進來）
//   maxKm        距離上限：最近的待去站比這還遠就回空內容（加油、吃飯、回家時斷開 CarPlay 不誤播）。
//                只管「有定位也有座標」的情況；退回行程順序的那條路不受影響
//   followups    可帶 score（越大越急），待追蹤太多時先念急的
// 輸出：{ date, empty, storeId, name, pickedBy:'nearest'|'order'|'', distanceKm, text }
// ============================================================
export const ARRIVAL_MAX_REMINDS_ = 2;
export const ARRIVAL_MAX_KM_ = 1;

// 沒帶、不是數字、或不是正數都用預設值
export function parseMaxKm_(raw) {
  const n = parseFloat(raw);
  return Number.isFinite(n) && n > 0 ? n : ARRIVAL_MAX_KM_;
}

// 網址參數 → 座標。空字串不能當 0（Number('') 是 0），超出範圍或 0,0（定位失敗常見值）都當沒定位。
export function parsePosition_(latRaw, lngRaw) {
  const num = v => (String(v ?? '').trim() === '' ? NaN : Number(v));
  const lat = num(latRaw), lng = num(lngRaw);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return null;
  return { lat, lng };
}

// 現場校正過的座標優先，沒有才用建檔的概算值。兩個欄位要成對，不混用。
export function storeCoord_(store) {
  const pair = (lat, lng) => (Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null);
  return store ? pair(store.confirmedLat, store.confirmedLng) || pair(store.lat, store.lng) : null;
}

// 到站時旁邊可能就是藥師，任何一段文字裡的金額都不念（「$3,200」「3,200元」）
export function stripAmounts_(text) {
  return String(text || '')
    .replace(/(?:NT)?[$＄]\s*\d[\d,]*(?:\.\d+)?\s*[萬千]?\s*元?/gi, '')
    .replace(/\d[\d,]*(?:\.\d+)?\s*[萬千]?\s*(?:元|塊錢)/g, '')
    .replace(/\s+(?=[、，。；]|$)/g, '');
}

function pickArrivalStop_(stops, { position, stores, distanceKm }) {
  if (position) {
    const near = stops
      .map(stop => ({ stop, coord: storeCoord_(stores && stores[stop.storeId]) }))
      .filter(x => x.coord)
      .map(x => ({ stop: x.stop, km: distanceKm(position, x.coord) }))
      .sort((a, b) => a.km - b.km)[0];
    if (near) return { stop: near.stop, pickedBy: 'nearest', km: near.km };
  }
  return { stop: stops.find(s => s.status === '待去') || stops[0], pickedBy: 'order', km: null };
}

export function arrivalSpeech_(stop, greeting) {
  const s = {
    ...stop,
    autoTask: stripAmounts_(stop.autoTask),
    purposeNote: stripAmounts_(stop.purposeNote),
    ruleNotes: stop.ruleNotes.map(stripAmounts_).filter(Boolean),
    nextReminder: stripAmounts_(stop.nextReminder),
    followups: stop.followups.map(stripAmounts_).filter(Boolean),
  };
  const [first = '', ...rest] = remindItems_(s).slice(0, ARRIVAL_MAX_REMINDS_);
  const call = String(greeting || '').split(/\r?\n/)[0].trim();
  return stopSpeech_({ ...s, name: s.name + (call ? '，藥師稱呼' + call : ''), nextReminder: first, followups: rest }, 0, { withOrdinal: false });
}

export function buildArrivalBrief_({ date, rows, followups, rules, demo, deliveryCounts, nextReminders, position, stores, distanceKm, maxKm = ARRIVAL_MAX_KM_ }) {
  const byUrgency = [...(followups || [])].sort((a, b) => (b.score || 0) - (a.score || 0));
  const stops = pendingStops_({ rows: Array.isArray(rows) ? rows : [], followups: byUrgency, rules, deliveryCounts, nextReminders });
  const silent = { date, demo: !!demo, empty: true, storeId: '', name: '', pickedBy: '', distanceKm: null, text: '' };
  if (!stops.length) return silent;
  const { stop, pickedBy, km } = pickArrivalStop_(stops, { position, stores, distanceKm });
  if (pickedBy === 'nearest' && km > maxKm) return silent;
  const store = stores && stores[stop.storeId];
  const text = (demo ? '這是測試資料。\n' : '')
    + (pickedBy === 'order' ? '沒辦法確認你在哪一家，先講下一站，' : '')
    + arrivalSpeech_(stop, store && store.greeting);
  return {
    date, demo: !!demo, empty: false, storeId: stop.storeId, name: stop.name, pickedBy,
    distanceKm: km === null ? null : Math.round(km * 100) / 100, text,
  };
}
