// CarPlay 出發清單（2026-12-07）：iPhone 捷徑在「連上 CarPlay」時呼叫 GET /api/departure-brief，
// 拿到一段可以直接顯示成通知、或讓 Siri 唸出來的純文字。這裡只放純函式（不碰 fetch/KV/試算表），
// worker.js 負責把「今日行程／待追蹤／店家規則」整理成下面的純物件再丟進來，測試直接 import 這支。
//
// 輸入：
//   date       'YYYY-MM-DD'
//   rows       今日行程列（todayPlanRowToObj_ 的形狀，已排除「移除」並依順序排好）
//   followups  [{ storeId, item, deadlineType, deadline }]（只放「未完成」）
//   rules      { [storeId]: { status, rules:[說明文字] } }（evalRuleStatus 的結果，只放非「可以去」）
// 輸出：{ date, total, remaining, stops:[...], text }
//
// 只算「還沒做完」的站（狀態＝待去／已到），已完成／跳過的不再提醒——下午中途重新上車再觸發
// 一次時，清單會自動只剩後面的站。

const DONE_STATUSES_ = ['完成', '跳過', '移除'];

function shortName_(name) {
  return String(name || '').trim().replace(/(健保|大|藥師)?藥局$/, '').trim() || String(name || '').trim();
}

function money_(v) {
  const n = Number(String(v || '').replace(/[^\d.-]/g, ''));
  return Number.isFinite(n) && n > 0 ? '$' + n.toLocaleString('en-US') : '';
}

export function buildDepartureBrief_({ date, rows, followups, rules }) {
  const all = Array.isArray(rows) ? rows : [];
  const pending = all.filter(r => DONE_STATUSES_.indexOf(r.status || '待去') < 0);

  const followupsByStore = {};
  (followups || []).forEach(f => {
    if (!f.storeId || !f.item) return;
    (followupsByStore[f.storeId] = followupsByStore[f.storeId] || []).push(f);
  });

  const stops = pending.map((r, i) => {
    const types = r.types || [];
    const purposes = r.purposes || [];
    const isDelivery = types.includes('送貨') || purposes.includes('送貨');
    const isRecon = types.includes('寄賣對帳') || purposes.includes('對帳請款');
    const autoTask = String(r.autoTask || '').trim();
    const forDad = /老爸/.test(autoTask);
    const fus = (r.storeId && followupsByStore[r.storeId]) || [];
    const rule = (r.storeId && rules && rules[r.storeId]) || null;
    return {
      order: i + 1,
      storeId: r.storeId || '',
      name: String(r.name || '').trim(),
      arrival: r.arrival || '',
      status: r.status || '待去',
      isDelivery, isRecon, forDad,
      amount: money_(r.amount),
      autoTask,
      purposeNote: String(r.purposeNote || '').trim(),
      followups: fus.map(f => f.item),
      ruleNotes: rule ? (rule.rules || []) : [],
      ruleBlocked: !!(rule && rule.status === '擋住'),
    };
  });

  return { date, total: all.length, remaining: stops.length, stops, text: renderBriefText_(stops, all.length) };
}

// 文字刻意短：通知只看得到前幾行、Siri 唸太長會聽不完。順序：總覽 → 要帶的東西 → 每站一行 →
// 待追蹤 → 店家規則提醒。
export function renderBriefText_(stops, total) {
  if (!total) return '今天還沒有排今日清單。';
  if (!stops.length) return `今天 ${total} 站都跑完了，收工！`;

  const lines = [];
  const first = stops[0];
  const head = total === stops.length
    ? `今天 ${stops.length} 站`
    : `還剩 ${stops.length} 站（共 ${total}）`;
  lines.push(`${head}，第一站 ${first.name}${first.arrival ? '（' + first.arrival + '）' : ''}`);

  const bring = [];
  const deliveries = stops.filter(s => s.isDelivery);
  if (deliveries.length) bring.push(`送貨 ${deliveries.map(s => shortName_(s.name) + (s.amount ? ' ' + s.amount : '')).join('、')}`);
  const recons = stops.filter(s => s.isRecon);
  if (recons.length) bring.push(`對帳單 ${recons.map(s => shortName_(s.name)).join('、')}`);
  const dad = stops.filter(s => s.forDad);
  if (dad.length) bring.push(`老爸的帳 ${dad.map(s => shortName_(s.name)).join('、')}`);
  if (bring.length) lines.push('要帶：' + bring.join('；'));

  lines.push('');
  stops.forEach(s => {
    const bits = [];
    if (s.autoTask) bits.push(s.autoTask);
    if (s.purposeNote) bits.push(s.purposeNote);
    const mark = s.ruleBlocked ? '⚠️' : '';
    lines.push(`${s.order}. ${mark}${s.name}${s.arrival ? ' ' + s.arrival : ''}${bits.length ? '｜' + bits.join('；') : ''}`);
  });

  const fuLines = [];
  stops.forEach(s => {
    s.followups.forEach(item => {
      const firstLine = String(item).split(/\r?\n/)[0].trim();
      if (!firstLine) return;
      if (s.autoTask && s.autoTask.includes(firstLine)) return; // 要做的事已經帶出來了，不重複
      fuLines.push(`・${shortName_(s.name)}：${firstLine}`);
    });
  });
  if (fuLines.length) { lines.push(''); lines.push('待追蹤：'); lines.push(...fuLines); }

  const ruleLines = [];
  stops.forEach(s => s.ruleNotes.forEach(n => { if (n) ruleLines.push(`・${shortName_(s.name)}：${n}`); }));
  if (ruleLines.length) { lines.push(''); lines.push('店家提醒：'); lines.push(...ruleLines); }

  return lines.join('\n');
}
