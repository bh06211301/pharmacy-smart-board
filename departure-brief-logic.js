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
    { storeId: 'DEMO1', name: '牧風藥局', types: [], purposes: ['例行拜訪'], arrival: '13:50', status: '完成', autoTask: '', purposeNote: '', amount: '' },
    { storeId: 'DEMO2', name: '熊羽健保藥局', types: ['送貨'], purposes: ['送貨'], arrival: '14:05', status: '待去', autoTask: '送貨 $3,200', purposeNote: '', amount: '3200' },
    { storeId: 'DEMO3', name: '松江健保藥局', types: ['寄賣對帳'], purposes: ['對帳請款'], arrival: '14:40', status: '待去', autoTask: '對帳 3 張 $28,450', purposeNote: '帶新品試用包', amount: '' },
    { storeId: 'DEMO4', name: '仁愛藥局', types: [], purposes: ['例行拜訪'], arrival: '15:20', status: '待去', autoTask: '帳單還老爸', purposeNote: '', amount: '' },
  ],
  followups: [
    { storeId: 'DEMO2', item: '確認退貨' },
  ],
  rules: {
    DEMO4: { status: '提醒', rules: ['拜訪前先打電話'] },
  },
};

function ordinal_(i) { return ORDINALS_[i] || String(i + 1); }

function joinZh_(items) {
  if (items.length <= 1) return items.join('');
  return items.slice(0, -1).join('、') + '，還有' + items[items.length - 1];
}

function endSentence_(s) {
  const t = String(s || '').trim().replace(/[，,、。；;]+$/, '');
  return t ? t + '。' : '';
}

export function buildDepartureBrief_({ date, rows, followups, rules, mode, demo }) {
  const m = BRIEF_MODES_.includes(mode) ? mode : 'all';
  const all = Array.isArray(rows) ? rows : [];
  const pending = all.filter(r => DONE_STATUSES_.indexOf(r.status || '待去') < 0);

  const followupsByStore = {};
  (followups || []).forEach(f => {
    if (!f.storeId || !f.item) return;
    (followupsByStore[f.storeId] = followupsByStore[f.storeId] || []).push(f);
  });

  const stops = pending.map((r, i) => {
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
      autoTask,
      purposeNote: String(r.purposeNote || '').trim(),
      followups: fus.map(f => String(f.item).split(/\r?\n/)[0].trim()).filter(Boolean),
      ruleNotes: rule ? (rule.rules || []).filter(Boolean) : [],
      ruleBlocked: !!(rule && rule.status === '擋住'),
    };
  });

  const rawText = m === 'next' ? renderNextText_(stops, all.length)
    : m === 'bring' ? renderBringText_(stops, all.length)
    : renderBriefText_(stops, all.length);
  const text = demo ? '這是測試資料。\n' + rawText : rawText;
  return { date, mode: m, demo: !!demo, total: all.length, remaining: stops.length, stops, text };
}

function emptyText_(stops, total) {
  if (!total) return '今天還沒有排今日清單。';
  if (!stops.length) return `今天${total}站都跑完了，收工！`;
  return null;
}

// 一站講一段：「第一站光唯，預計下午4點22分到，這次是例行拜訪。要對帳3張28450元。要追蹤確認退貨。注意，週一公休。」
export function stopSpeech_(s, idx, { withOrdinal = true } = {}) {
  const parts = [];
  const t = timeSpeech_(s.arrival);
  const lead = withOrdinal ? `第${ordinal_(idx)}站${s.name}` : s.name;
  let head = lead;
  if (t) head += `，預計${t}到`;
  const task = speechify_(s.autoTask);
  // 「要做的事」開頭已經是目的（例：送貨 3200元）就不再重複說「這次是送貨」
  const purposes = s.purposes.filter(p => !task.startsWith(p.slice(0, 2)));
  if (purposes.length) head += `，這次是${purposes.join('跟')}`;
  parts.push(endSentence_(head));
  if (task) parts.push(endSentence_(task));
  if (s.purposeNote) parts.push(endSentence_(speechify_(s.purposeNote)));
  const fus = s.followups.filter(f => !(s.autoTask && s.autoTask.includes(f)));
  if (fus.length) parts.push(endSentence_('還要追蹤' + fus.map(speechify_).join('，還有')));
  if (s.ruleNotes.length) parts.push(endSentence_((s.ruleBlocked ? '要注意，' : '提醒你，') + s.ruleNotes.map(speechify_).join('，')));
  return parts.join('');
}

function bringItems_(stops) {
  const items = [];
  stops.filter(s => s.isDelivery).forEach(s => items.push(`${shortName_(s.name)}要送的貨${s.amount ? '，' + s.amount : ''}`));
  stops.filter(s => s.isRecon).forEach(s => items.push(`${shortName_(s.name)}的對帳單`));
  stops.filter(s => s.forDad).forEach(s => items.push(`${shortName_(s.name)}要給老爸的帳`));
  stops.filter(s => /帶/.test(s.purposeNote)).forEach(s => items.push(`${shortName_(s.name)}那邊${speechify_(s.purposeNote).replace(/^帶/, '要帶')}`));
  return items;
}

function headSentence_(stops, total) {
  return stops.length === total ? `今天有${stops.length}站。` : `今天還剩${stops.length}站。`;
}

export function renderBriefText_(stops, total) {
  const empty = emptyText_(stops, total);
  if (empty) return empty;
  const out = [headSentence_(stops, total)];
  const items = bringItems_(stops);
  if (items.length) out.push(endSentence_('記得帶' + joinZh_(items)));
  stops.forEach((s, i) => out.push(stopSpeech_(s, i)));
  out.push('就這些，路上小心。');
  return out.join('\n');
}

export function renderNextText_(stops, total) {
  const empty = emptyText_(stops, total);
  if (empty) return empty;
  const s = stops[0];
  const out = ['下一站，' + stopSpeech_(s, 0, { withOrdinal: false })];
  const rest = stops.length - 1;
  out.push(rest ? `這家跑完，後面還有${rest}站。` : '這是今天最後一站了。');
  return out.join('\n');
}

export function renderBringText_(stops, total) {
  const empty = emptyText_(stops, total);
  if (empty) return empty;
  const out = [headSentence_(stops, total)];
  const items = bringItems_(stops);
  out.push(items.length ? endSentence_('出門前確認一下，要帶' + joinZh_(items)) : '今天不用特別帶東西。');
  const first = stops[0];
  const t = timeSpeech_(first.arrival);
  out.push(endSentence_(`第一站是${first.name}${t ? '，預計' + t + '到' : ''}`));
  return out.join('\n');
}
