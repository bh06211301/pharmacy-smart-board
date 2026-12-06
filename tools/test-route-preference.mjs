// 2026-12-06：今日清單「期望順序」標記（第一站／優先／最後一站／不指定）純邏輯測試。
// 跟 tools/test-reverse-route-order.mjs 同一個慣例：複製貼上 planner.html 的純邏輯函式，不是
// import（planner.html 只是一份內嵌 <script> 的靜態頁面，沒有對外匯出）。改動 planner.html 的
// setRoutePreference_／groupByRoutePreference_／hasAnyRoutePreference_／buildRoutePreferencePlan_／
// assembleRouteOrder_／routeOrderPreferenceWarnings_／priorityGroupAnchorIds_／
// unspecifiedGroupAnchorIds_ 時，這份測試也要同步複製貼上。
// 2026-12-07 審查後補充：§7「分段優化起訖點」涵蓋 calcRouteWithPreference_ 怎麼決定每一次
// optimize 呼叫的 origin/destination（純函式層級，不含實際打 API）。
// 執行：node tools/test-route-preference.mjs

// ---- 原封不動複製自 planner.html（2026-12-06 版）----
function setRoutePreference_(rows, id, pref) {
  const idx = rows.findIndex(r => r.id === id);
  if (idx < 0) return { rows, demoted: null };
  let demoted = null;
  const newRows = rows.map(r => ({ ...r }));
  if (pref === 'first' || pref === 'last') {
    const other = newRows.find(r => r.id !== id && r.routePref === pref);
    if (other) { demoted = { id: other.id, name: other.name, from: pref }; other.routePref = null; }
  }
  newRows[idx].routePref = pref || null;
  return { rows: newRows, demoted };
}

function groupByRoutePreference_(rows) {
  let first = null, last = null;
  const priority = [], unspecified = [];
  rows.forEach(r => {
    if (r.routePref === 'first' && !first) first = r;
    else if (r.routePref === 'last' && !last) last = r;
    else if (r.routePref === 'priority') priority.push(r);
    else unspecified.push(r);
  });
  return { first, priority, unspecified, last };
}

function hasAnyRoutePreference_(rows) {
  return rows.some(r => r.routePref === 'first' || r.routePref === 'priority' || r.routePref === 'last');
}

function buildRoutePreferencePlan_(rows) {
  const { first, priority, unspecified, last } = groupByRoutePreference_(rows);
  return {
    firstId: first ? first.id : null,
    lastId: last ? last.id : null,
    priorityIds: priority.map(r => r.id),
    unspecifiedIds: unspecified.map(r => r.id),
    needsOptimizeCall: { priority: priority.length >= 2, unspecified: unspecified.length >= 2 },
  };
}

function assembleRouteOrder_(plan, priorityOrderIds, unspecifiedOrderIds) {
  const order = [];
  if (plan.firstId) order.push(plan.firstId);
  order.push(...priorityOrderIds);
  order.push(...unspecifiedOrderIds);
  if (plan.lastId) order.push(plan.lastId);
  return order;
}

function priorityGroupAnchorIds_(plan) {
  return {
    originId: plan.firstId || null,
    destId: plan.lastId || (plan.unspecifiedIds.length ? plan.unspecifiedIds[0] : null),
  };
}

function unspecifiedGroupAnchorIds_(plan, priorityOrderIds) {
  const lastPriorityId = (priorityOrderIds && priorityOrderIds.length) ? priorityOrderIds[priorityOrderIds.length - 1] : null;
  return {
    originId: lastPriorityId || plan.firstId || null,
    destId: plan.lastId || null,
  };
}

function routeOrderPreferenceWarnings_(rows) {
  const warnings = {};
  if (!rows || !rows.length) return warnings;
  rows.forEach((r, i) => {
    if (r.routePref === 'first' && i !== 0) warnings[r.id] = '標記為「第一站」，但目前不在第一位';
    if (r.routePref === 'last' && i !== rows.length - 1) warnings[r.id] = '標記為「最後一站」，但目前不在最後一位';
  });
  return warnings;
}

// 跟 tools/test-reverse-route-order.mjs 同步的最新版（2026-12-06 加了第一站/最後一站的擋）：
const TODAY_LIST_IN_PROGRESS_STATUSES_ = ['已到', '完成', '跳過'];
function reverseRouteOrderDisabledReason_(rows, orderMode_, hasRouteData) {
  if (!rows || rows.length < 2) return '清單少於 2 站，不需要反轉順序';
  if (rows.some(r => r.routePref === 'first' || r.routePref === 'last')) {
    return '有「第一站」或「最後一站」標記，無法反轉順序';
  }
  if (orderMode_ === 'unordered' || !hasRouteData) return '尚未計算路線，請先按「計算路線」';
  if (rows.some(r => TODAY_LIST_IN_PROGRESS_STATUSES_.indexOf(r.status) >= 0)) {
    return '已有站點進行中（已到／完成／跳過），無法反轉順序';
  }
  return null;
}

// ---- assert helper（跟 tools/test-anchor-time-budget.mjs 同一套慣例） ----
let total = 0, passed = 0;
function assertEqual(name, got, expect) {
  total++;
  const ok = JSON.stringify(got) === JSON.stringify(expect);
  if (ok) passed++;
  else console.error(`✗ ${name}\n  got:    ${JSON.stringify(got)}\n  expect: ${JSON.stringify(expect)}`);
}
function assertTrue(name, cond) {
  total++;
  if (cond) passed++;
  else console.error(`✗ ${name}`);
}

function row(id, routePref, status) {
  return { id, name: `店${id}`, routePref: routePref || null, status: status || '待去' };
}

// ============================================================
// 1. setRoutePreference_：互斥（第一站/最後一站最多一家，新選一家頂掉原本那家）
// ============================================================
{
  const rows = [row('A'), row('B'), row('C')];
  const r1 = setRoutePreference_(rows, 'A', 'first');
  assertEqual('A 設第一站', r1.rows.map(r => [r.id, r.routePref]), [['A', 'first'], ['B', null], ['C', null]]);
  assertEqual('第一次設定沒有被頂掉的', r1.demoted, null);

  const r2 = setRoutePreference_(r1.rows, 'B', 'first');
  assertEqual('B 改設第一站，A 自動退回不指定', r2.rows.map(r => [r.id, r.routePref]), [['A', null], ['B', 'first'], ['C', null]]);
  assertEqual('demoted 回報 A 被頂掉', r2.demoted, { id: 'A', name: '店A', from: 'first' });

  const r3 = setRoutePreference_(r2.rows, 'C', 'last');
  const r4 = setRoutePreference_(r3.rows, 'A', 'last');
  assertEqual('最後一站同樣互斥：A 頂掉 C', r4.rows.map(r => [r.id, r.routePref]), [['A', 'last'], ['B', 'first'], ['C', null]]);
  assertEqual('demoted 回報 C 被頂掉（from:last）', r4.demoted, { id: 'C', name: '店C', from: 'last' });

  // 第一站/最後一站互不影響：同時存在
  const rows2 = [row('A'), row('B')];
  const s1 = setRoutePreference_(rows2, 'A', 'first').rows;
  const s2 = setRoutePreference_(s1, 'B', 'last').rows;
  assertEqual('第一站跟最後一站可以同時各一家，不互相頂掉', s2.map(r => [r.id, r.routePref]), [['A', 'first'], ['B', 'last']]);

  // 優先可多家，不互斥
  const rows3 = [row('A'), row('B'), row('C')];
  const p1 = setRoutePreference_(rows3, 'A', 'priority').rows;
  const p2 = setRoutePreference_(p1, 'B', 'priority').rows;
  assertEqual('優先可以多家，不會互相頂掉', p2.map(r => [r.id, r.routePref]), [['A', 'priority'], ['B', 'priority'], ['C', null]]);
  assertEqual('設優先不產生 demoted', setRoutePreference_(p1, 'B', 'priority').demoted, null);

  // 不存在的 id：原樣回傳
  const noop = setRoutePreference_(rows3, 'ZZZ', 'first');
  assertEqual('id 不存在：rows 原樣、demoted null', [noop.rows === rows3, noop.demoted], [true, null]);

  // 改回不指定（pref 傳 null）
  const back = setRoutePreference_(s2, 'A', null);
  assertEqual('改回不指定', back.rows.find(r => r.id === 'A').routePref, null);
}

// ============================================================
// 2. groupByRoutePreference_ / hasAnyRoutePreference_
// ============================================================
{
  const rows = [row('A', 'first'), row('B', 'priority'), row('C'), row('D', 'priority'), row('E', 'last')];
  const g = groupByRoutePreference_(rows);
  assertEqual('first', g.first && g.first.id, 'A');
  assertEqual('priority 順序保留', g.priority.map(r => r.id), ['B', 'D']);
  assertEqual('unspecified', g.unspecified.map(r => r.id), ['C']);
  assertEqual('last', g.last && g.last.id, 'E');

  assertTrue('有標記時 hasAnyRoutePreference_ 為 true', hasAnyRoutePreference_(rows));
  assertTrue('完全沒標記時為 false', !hasAnyRoutePreference_([row('A'), row('B')]));
  assertTrue('空陣列為 false', !hasAnyRoutePreference_([]));
}

// ============================================================
// 3. buildRoutePreferencePlan_：呼叫次數判斷（0~1家不用打 optimize，>=2家才要）
// ============================================================
{
  // 完全沒標記：兩組都落在 unspecified，但只有 >=2 才需要 optimize
  const noMarkers = [row('A'), row('B'), row('C')];
  assertEqual('沒標記、3家：unspecified 需要 optimize，priority 不需要',
    buildRoutePreferencePlan_(noMarkers).needsOptimizeCall, { priority: false, unspecified: true });

  // 優先2家+不指定1家：只有優先組需要 optimize
  const mixed = [row('A', 'priority'), row('B', 'priority'), row('C')];
  assertEqual('優先2家+不指定1家：只優先組要 optimize',
    buildRoutePreferencePlan_(mixed).needsOptimizeCall, { priority: true, unspecified: false });

  // 第一站+最後一站各一家，中間優先1家、不指定1家：兩組都不用 optimize（各組只有1家）
  const singleEach = [row('A', 'first'), row('B', 'priority'), row('C'), row('D', 'last')];
  const plan = buildRoutePreferencePlan_(singleEach);
  assertEqual('第一站/最後一站/優先1家/不指定1家：兩個 optimize 都不需要',
    plan.needsOptimizeCall, { priority: false, unspecified: false });
  assertEqual('firstId/lastId/各組 id 清單', [plan.firstId, plan.lastId, plan.priorityIds, plan.unspecifiedIds],
    ['A', 'D', ['B'], ['C']]);

  // 全部4家都優先且都不指定：兩組都要 optimize（最多3次API：2個optimize+1個算時間）
  const both = [row('A', 'priority'), row('B', 'priority'), row('C'), row('D')];
  assertEqual('優先2家+不指定2家：兩組都要 optimize',
    buildRoutePreferencePlan_(both).needsOptimizeCall, { priority: true, unspecified: true });

  // 空清單
  assertEqual('空清單：兩組都不用 optimize', buildRoutePreferencePlan_([]).needsOptimizeCall, { priority: false, unspecified: false });
}

// ============================================================
// 4. assembleRouteOrder_：起點→第一站→優先組→不指定組→最後一站→終點
// ============================================================
{
  assertEqual('第一站+優先組(已排)+不指定組(已排)+最後一站',
    assembleRouteOrder_({ firstId: 'A', lastId: 'E' }, ['B', 'D'], ['C']), ['A', 'B', 'D', 'C', 'E']);
  assertEqual('沒有第一站/最後一站：只接優先組+不指定組',
    assembleRouteOrder_({ firstId: null, lastId: null }, ['B'], ['C', 'D']), ['B', 'C', 'D']);
  assertEqual('只有第一站，沒有優先/不指定/最後一站',
    assembleRouteOrder_({ firstId: 'A', lastId: null }, [], []), ['A']);
  assertEqual('全空', assembleRouteOrder_({ firstId: null, lastId: null }, [], []), []);
}

// ============================================================
// 5. routeOrderPreferenceWarnings_：拖曳後順序違反標記的警示（不自動改回順序，只回報）
// ============================================================
{
  // 第一站在第0位、最後一站在最後一位：沒有違反，沒有警示
  const ok = [row('A', 'first'), row('B'), row('C', 'last')];
  assertEqual('順序符合標記：無警示', routeOrderPreferenceWarnings_(ok), {});

  // 拖曳把第一站拖到中間
  const violated = [row('B'), row('A', 'first'), row('C', 'last')];
  assertEqual('第一站不在第一位：有警示', routeOrderPreferenceWarnings_(violated),
    { A: '標記為「第一站」，但目前不在第一位' });

  // 拖曳把最後一站拖到中間
  const violated2 = [row('A', 'first'), row('C', 'last'), row('B')];
  assertEqual('最後一站不在最後一位：有警示', routeOrderPreferenceWarnings_(violated2),
    { C: '標記為「最後一站」，但目前不在最後一位' });

  assertEqual('空清單：無警示', routeOrderPreferenceWarnings_([]), {});
}

// ============================================================
// 6. reverseRouteOrderDisabledReason_：有第一站/最後一站標記時停用反轉
// ============================================================
{
  assertEqual('有第一站標記：停用（不管 orderMode/路線資料有沒有）',
    reverseRouteOrderDisabledReason_([row('A', 'first'), row('B')], 'route', true),
    '有「第一站」或「最後一站」標記，無法反轉順序');
  assertEqual('有最後一站標記：停用',
    reverseRouteOrderDisabledReason_([row('A'), row('B', 'last')], 'manual', true),
    '有「第一站」或「最後一站」標記，無法反轉順序');
  assertEqual('只有優先標記：不受這條新規則影響，照舊規則判斷（可以反轉）',
    reverseRouteOrderDisabledReason_([row('A', 'priority'), row('B')], 'route', true), null);
  assertEqual('完全沒標記：行為跟改動前一樣，可以反轉',
    reverseRouteOrderDisabledReason_([row('A'), row('B')], 'route', true), null);
  assertEqual('少於2站優先於標記檢查，訊息不變',
    reverseRouteOrderDisabledReason_([row('A', 'first')], 'route', true), '清單少於 2 站，不需要反轉順序');
}

// ============================================================
// 7. 分段優化起訖點（priorityGroupAnchorIds_／unspecifiedGroupAnchorIds_）：
//    calcRouteWithPreference_ 怎麼決定每一次 optimize 呼叫的 origin/destination，
//    涵蓋「只有優先組」「只有不指定組」「兩組皆有」「有第一站＋最後一站」「只有最後一站」。
// ============================================================
{
  // 7a. 只有優先組（第一站+優先2家，沒有不指定組、沒有最後一站）
  //     優先組 origin=第一站；destId 沒有最後一站也沒有不指定組 → null（呼叫端退回住家）
  const planA = buildRoutePreferencePlan_([row('S', 'first'), row('P1', 'priority'), row('P2', 'priority')]);
  assertEqual('7a 只有優先組：origin=第一站，dest=null（沒有最後一站/不指定組可借）',
    priorityGroupAnchorIds_(planA), { originId: 'S', destId: null });
  // 不指定組是空的，不會真的被呼叫，但函式本身仍可呼叫驗證：origin 接優先組排好的最後一家
  assertEqual('7a 不指定組起訖點：origin 接優先組排序結果最後一家，dest=null',
    unspecifiedGroupAnchorIds_(planA, ['P2', 'P1']), { originId: 'P1', destId: null });

  // 7b. 只有不指定組（沒有第一站/最後一站/優先組，就是完全沒標記的情況）
  //     優先組是空的，priorityGroupAnchorIds_ 仍可呼叫：origin=null，dest 借不指定組第一家
  const planB = buildRoutePreferencePlan_([row('U1'), row('U2'), row('U3')]);
  assertEqual('7b 只有不指定組：優先組 origin=null，dest 借不指定組清單第一家當方向參考',
    priorityGroupAnchorIds_(planB), { originId: null, destId: 'U1' });
  assertEqual('7b 不指定組起訖點：沒有優先組排序結果、沒有第一站 → origin=null，dest=null',
    unspecifiedGroupAnchorIds_(planB, []), { originId: null, destId: null });

  // 7c. 兩組皆有（第一站+優先2家+不指定2家+最後一站）
  const planC = buildRoutePreferencePlan_([
    row('S', 'first'), row('P1', 'priority'), row('P2', 'priority'),
    row('U1'), row('U2'), row('E', 'last'),
  ]);
  assertEqual('7c 優先組：origin=第一站，dest=最後一站（兩組皆有時優先用最後一站，不借不指定組）',
    priorityGroupAnchorIds_(planC), { originId: 'S', destId: 'E' });
  assertEqual('7c 不指定組：origin 接優先組排序結果最後一家，dest=最後一站',
    unspecifiedGroupAnchorIds_(planC, ['P2', 'P1']), { originId: 'P1', destId: 'E' });

  // 7d. 有第一站＋最後一站，但中間優先/不指定都只有 1 家（不會真的打 optimize，仍驗證起訖點邏輯）
  const planD = buildRoutePreferencePlan_([row('S', 'first'), row('P1', 'priority'), row('U1'), row('E', 'last')]);
  assertEqual('7d 優先組：origin=第一站，dest=最後一站', priorityGroupAnchorIds_(planD), { originId: 'S', destId: 'E' });
  assertEqual('7d 不指定組：origin=優先組（只有1家，排序結果就是自己），dest=最後一站',
    unspecifiedGroupAnchorIds_(planD, ['P1']), { originId: 'P1', destId: 'E' });

  // 7e. 只有最後一站（沒有第一站，優先/不指定都有多家）
  const planE = buildRoutePreferencePlan_([row('P1', 'priority'), row('P2', 'priority'), row('U1'), row('U2'), row('E', 'last')]);
  assertEqual('7e 優先組：origin=null（沒有第一站），dest=最後一站', priorityGroupAnchorIds_(planE), { originId: null, destId: 'E' });
  assertEqual('7e 不指定組：origin 接優先組排序結果最後一家（沒有第一站可退），dest=最後一站',
    unspecifiedGroupAnchorIds_(planE, ['P2', 'P1']), { originId: 'P1', destId: 'E' });
  // 優先組萬一是空的（理論上 planE 不會，這裡單獨驗證 unspecifiedGroupAnchorIds_ 的退階邏輯）
  assertEqual('7e 不指定組起訖點：優先組排序結果是空陣列、也沒有第一站 → origin=null',
    unspecifiedGroupAnchorIds_({ firstId: null, lastId: 'E' }, []), { originId: null, destId: 'E' });
}

console.log(`\n共 ${total} 筆斷言，通過 ${passed} 項`);
console.log(passed === total ? '全部通過' : '有測試沒過！');
process.exit(passed === total ? 0 : 1);
