// worker-access-guard.js（後端存取保護）+ access-key-client.js（前端附帶標頭/登入框）單元測試
// （分支 feature/worker-access-guard，含 2026-11-30 修正輪、2026-12-01 登入框改版）。直接
// import 真實模組，執行：
//   node tools/test-worker-access-guard.mjs

import {
  constantTimeEqual_,
  normalizeAccessGuardMode_,
  normalizeCorsRestrict_,
  parseOriginList_,
  isAccessGuardPublicPath_,
  evaluateAccessGuard_,
  buildAllowedOriginList_,
  resolveCorsOrigin_,
  buildCorsHeaders_,
  applyGuardResponseHeaders_,
  DEFAULT_ALLOWED_ORIGIN_,
} from '../worker-access-guard.js';

// access-key-client.js 是給瀏覽器用的 UMD 風格檔案（window.AccessKeyClient／module.exports 都有），
// Node 的 ESM loader 會把它當 CommonJS 處理，import 進來的就是 module.exports 那個物件本身。
import AccessKeyClient from '../access-key-client.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const {
  toUrlString_, originOf_, isWorkerUrl_, buildMergedHeaders_,
  parseAndStripResetKeyParam_,
  shouldAutoPromptOnLoad_, shouldPromptAfterBackgroundCheck_, shouldPromptOn401_,
  shouldAutoReloadOnLogin_,
  describeLoginFailureMessage_,
} = AccessKeyClient;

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

const KEY = 'test-key-abc123';
const WORKER_ORIGIN = 'https://still-meadow-0efd.bh06211301.workers.dev';

// ============================================================
// 後端：worker-access-guard.js
// ============================================================

// ---- normalizeAccessGuardMode_ ----
assertEqual('off 原樣', normalizeAccessGuardMode_('off'), 'off');
assertEqual('enforce 原樣', normalizeAccessGuardMode_('enforce'), 'enforce');
assertEqual('observe 原樣', normalizeAccessGuardMode_('observe'), 'observe');
assertEqual('大小寫不敏感：OFF', normalizeAccessGuardMode_('OFF'), 'off');
assertEqual('大小寫不敏感：Enforce', normalizeAccessGuardMode_('Enforce'), 'enforce');
assertEqual('未設定(undefined)預設observe', normalizeAccessGuardMode_(undefined), 'observe');
assertEqual('空字串預設observe', normalizeAccessGuardMode_(''), 'observe');
assertEqual('拼錯字預設observe（安全預設，不因打錯字就擋所有人）', normalizeAccessGuardMode_('enforcee'), 'observe');

// ---- normalizeCorsRestrict_ ----
assertTrue('CORS_RESTRICT="on" 為true', normalizeCorsRestrict_('on') === true);
assertTrue('CORS_RESTRICT="true" 為true', normalizeCorsRestrict_('true') === true);
assertTrue('CORS_RESTRICT="1" 為true', normalizeCorsRestrict_('1') === true);
assertTrue('CORS_RESTRICT="off" 為false', normalizeCorsRestrict_('off') === false);
assertTrue('CORS_RESTRICT未設定(undefined)預設false', normalizeCorsRestrict_(undefined) === false);
assertTrue('CORS_RESTRICT空字串預設false', normalizeCorsRestrict_('') === false);
assertTrue('CORS_RESTRICT拼錯字預設false（安全預設，跟現況相同不會突然壞掉）', normalizeCorsRestrict_('onn') === false);

// ---- parseOriginList_ / buildAllowedOriginList_（逗號分隔多來源） ----
assertEqual('單一來源', parseOriginList_('https://a.example'), ['https://a.example']);
assertEqual('逗號分隔兩個來源', parseOriginList_('https://a.example,https://b.example'), ['https://a.example', 'https://b.example']);
assertEqual('逗號分隔含空白會trim', parseOriginList_('https://a.example , https://b.example'), ['https://a.example', 'https://b.example']);
assertEqual('空字串回空陣列', parseOriginList_(''), []);
assertEqual('只有主要來源', buildAllowedOriginList_('https://a.example', ''), ['https://a.example']);
assertEqual('主要(逗號多個)+開發來源', buildAllowedOriginList_('https://a.example,https://b.example', 'http://localhost:3000'), ['https://a.example', 'https://b.example', 'http://localhost:3000']);
assertEqual('開發來源跟主要來源重複時不重複列出', buildAllowedOriginList_('https://a.example', 'https://a.example'), ['https://a.example']);

// ---- constantTimeEqual_ ----
assertTrue('相同字串比對為true', constantTimeEqual_(KEY, KEY));
assertTrue('不同字串比對為false', !constantTimeEqual_(KEY, 'wrong-key'));
assertTrue('長度不同比對為false', !constantTimeEqual_(KEY, KEY + 'x'));
assertTrue('空字串對空字串為true', constantTimeEqual_('', ''));
assertTrue('undefined對undefined視為空字串相等', constantTimeEqual_(undefined, undefined));
assertTrue('一邊undefined一邊有值為false', !constantTimeEqual_(undefined, KEY));

// ---- isAccessGuardPublicPath_（白名單；/access-check 不應該在白名單內） ----
assertTrue('/health 在白名單', isAccessGuardPublicPath_('/health'));
assertTrue('/product-photo/1A.jpg 在白名單（前綴比對）', isAccessGuardPublicPath_('/product-photo/1A.jpg'));
assertTrue('/pharmacies 不在白名單', !isAccessGuardPublicPath_('/pharmacies'));
assertTrue('/access-check 不在白名單（要受正常金鑰檢查，前端拿它驗證金鑰對不對）', !isAccessGuardPublicPath_('/access-check'));
assertTrue('/product-photo-fake 不算前綴命中（少了斜線）', !isAccessGuardPublicPath_('/product-photo-fake'));

// ---- evaluateAccessGuard_：OPTIONS 一律放行（不受模式/金鑰影響） ----
assertEqual('OPTIONS 放行', evaluateAccessGuard_({ mode: 'enforce', method: 'OPTIONS', path: '/pharmacies', providedKey: '', expectedKey: KEY }).outcome, 'preflight');
assertTrue('OPTIONS allow=true', evaluateAccessGuard_({ mode: 'enforce', method: 'OPTIONS', path: '/pharmacies', providedKey: '', expectedKey: KEY }).allow);

// ---- evaluateAccessGuard_：白名單路由一律放行（不受模式/金鑰影響） ----
assertEqual('/health 在 enforce 下也放行', evaluateAccessGuard_({ mode: 'enforce', method: 'GET', path: '/health', providedKey: '', expectedKey: KEY }).outcome, 'public');
assertEqual('/product-photo 在 enforce 下也放行', evaluateAccessGuard_({ mode: 'enforce', method: 'GET', path: '/product-photo/1A.jpg', providedKey: '', expectedKey: KEY }).outcome, 'public');

// ---- evaluateAccessGuard_：/access-check 受正常規則約束（不是白名單） ----
{
  const base = { method: 'GET', path: '/access-check', expectedKey: KEY };
  assertEqual('/access-check 缺金鑰+enforce：outcome=missing', evaluateAccessGuard_({ ...base, mode: 'enforce', providedKey: '' }).outcome, 'missing');
  assertTrue('/access-check 缺金鑰+enforce：擋下', evaluateAccessGuard_({ ...base, mode: 'enforce', providedKey: '' }).shouldBlock);
  assertEqual('/access-check 對金鑰+enforce：outcome=ok', evaluateAccessGuard_({ ...base, mode: 'enforce', providedKey: KEY }).outcome, 'ok');
}

// ---- evaluateAccessGuard_：off 模式完全不檢查 ----
assertEqual('off 模式缺金鑰也視為off', evaluateAccessGuard_({ mode: 'off', method: 'GET', path: '/pharmacies', providedKey: '', expectedKey: KEY }).outcome, 'off');
assertTrue('off 模式一律放行', evaluateAccessGuard_({ mode: 'off', method: 'GET', path: '/pharmacies', providedKey: '', expectedKey: KEY }).allow);

// ---- evaluateAccessGuard_：Worker secret 還沒設定（expectedKey空）視同未啟用，但標記unconfigured ----
assertEqual('expectedKey空時outcome=unconfigured', evaluateAccessGuard_({ mode: 'enforce', method: 'GET', path: '/pharmacies', providedKey: '', expectedKey: '' }).outcome, 'unconfigured');
assertTrue('expectedKey空時放行（不能因忘了設定就擋所有人）', evaluateAccessGuard_({ mode: 'enforce', method: 'GET', path: '/pharmacies', providedKey: '', expectedKey: '' }).allow);

// ---- evaluateAccessGuard_：缺金鑰（三種模式） ----
{
  const base = { method: 'GET', path: '/pharmacies', providedKey: '', expectedKey: KEY };
  const off = evaluateAccessGuard_({ ...base, mode: 'off' });
  const observe = evaluateAccessGuard_({ ...base, mode: 'observe' });
  const enforce = evaluateAccessGuard_({ ...base, mode: 'enforce' });
  assertEqual('缺金鑰+off：outcome=off', off.outcome, 'off');
  assertEqual('缺金鑰+observe：outcome=missing', observe.outcome, 'missing');
  assertTrue('缺金鑰+observe：allow=true（不擋）', observe.allow);
  assertTrue('缺金鑰+observe：shouldBlock=false', !observe.shouldBlock);
  assertEqual('缺金鑰+enforce：outcome=missing', enforce.outcome, 'missing');
  assertTrue('缺金鑰+enforce：allow=false（擋）', !enforce.allow);
  assertTrue('缺金鑰+enforce：shouldBlock=true', enforce.shouldBlock);
}

// ---- evaluateAccessGuard_：錯金鑰（三種模式） ----
{
  const base = { method: 'GET', path: '/pharmacies', providedKey: 'wrong-key', expectedKey: KEY };
  const off = evaluateAccessGuard_({ ...base, mode: 'off' });
  const observe = evaluateAccessGuard_({ ...base, mode: 'observe' });
  const enforce = evaluateAccessGuard_({ ...base, mode: 'enforce' });
  assertEqual('錯金鑰+off：outcome=off', off.outcome, 'off');
  assertEqual('錯金鑰+observe：outcome=wrong', observe.outcome, 'wrong');
  assertTrue('錯金鑰+observe：allow=true（不擋）', observe.allow);
  assertEqual('錯金鑰+enforce：outcome=wrong', enforce.outcome, 'wrong');
  assertTrue('錯金鑰+enforce：allow=false（擋）', !enforce.allow);
  assertTrue('錯金鑰+enforce：shouldBlock=true', enforce.shouldBlock);
}

// ---- evaluateAccessGuard_：對金鑰（三種模式一律放行，outcome=ok） ----
{
  const base = { method: 'GET', path: '/pharmacies', providedKey: KEY, expectedKey: KEY };
  for (const mode of ['off', 'observe', 'enforce']) {
    const r = evaluateAccessGuard_({ ...base, mode });
    assertTrue(`對金鑰+${mode}：allow=true`, r.allow);
    assertTrue(`對金鑰+${mode}：shouldBlock=false`, !r.shouldBlock);
  }
  assertEqual('對金鑰+off：outcome固定為off（不檢查金鑰）', evaluateAccessGuard_({ ...base, mode: 'off' }).outcome, 'off');
  assertEqual('對金鑰+observe：outcome=ok', evaluateAccessGuard_({ ...base, mode: 'observe' }).outcome, 'ok');
  assertEqual('對金鑰+enforce：outcome=ok', evaluateAccessGuard_({ ...base, mode: 'enforce' }).outcome, 'ok');
}

// ---- CORS：resolveCorsOrigin_（CORS_RESTRICT=on 的情境，不在清單內回空字串，不是預設值） ----
{
  const allowed = ['https://bh06211301.github.io', 'http://localhost:3000'];
  assertEqual('允許清單內的Origin原樣回傳', resolveCorsOrigin_('https://bh06211301.github.io', allowed), 'https://bh06211301.github.io');
  assertEqual('開發來源也在清單內可以回傳', resolveCorsOrigin_('http://localhost:3000', allowed), 'http://localhost:3000');
  assertEqual('非允許來源：回空字串（不是清單第一個，真的不給）', resolveCorsOrigin_('https://evil.example', allowed), '');
  assertEqual('沒有Origin標頭（非瀏覽器呼叫端）：回空字串', resolveCorsOrigin_(null, allowed), '');
}

// ---- CORS：buildCorsHeaders_ — CORS_RESTRICT off（預設，跟上線前行為相同） ----
{
  const allowed = [DEFAULT_ALLOWED_ORIGIN_];
  const headersOff = buildCorsHeaders_('https://evil.example', allowed, { corsRestrict: false });
  assertEqual('CORS_RESTRICT=off：Allow-Origin固定為*（即使來源不在清單內）', headersOff['Access-Control-Allow-Origin'], '*');
  assertTrue('CORS_RESTRICT=off：仍然有Allow-Headers含自訂金鑰標頭', headersOff['Access-Control-Allow-Headers'].includes('X-Access-Key'));
  assertEqual('CORS_RESTRICT=off：Max-Age預設86400', headersOff['Access-Control-Max-Age'], '86400');
  assertEqual('CORS_RESTRICT=off：Expose-Headers含X-Access-Guard', headersOff['Access-Control-Expose-Headers'], 'X-Access-Guard');
}

// ---- CORS：buildCorsHeaders_ — CORS_RESTRICT on ----
{
  const allowed = [DEFAULT_ALLOWED_ORIGIN_, 'http://localhost:3000'];
  const headersAllowed = buildCorsHeaders_(DEFAULT_ALLOWED_ORIGIN_, allowed, { corsRestrict: true });
  assertEqual('CORS_RESTRICT=on：允許來源原樣回傳', headersAllowed['Access-Control-Allow-Origin'], DEFAULT_ALLOWED_ORIGIN_);

  const headersEvil = buildCorsHeaders_('https://evil.example', allowed, { corsRestrict: true });
  assertEqual('CORS_RESTRICT=on：非允許來源完全不回Allow-Origin標頭', headersEvil['Access-Control-Allow-Origin'], undefined);

  const headersDev = buildCorsHeaders_('http://localhost:3000', allowed, { corsRestrict: true });
  assertEqual('CORS_RESTRICT=on：逗號清單裡的開發來源也能通過', headersDev['Access-Control-Allow-Origin'], 'http://localhost:3000');

  const headersCustomMaxAge = buildCorsHeaders_(DEFAULT_ALLOWED_ORIGIN_, allowed, { corsRestrict: true, maxAgeSeconds: 60 });
  assertEqual('Max-Age 可自訂', headersCustomMaxAge['Access-Control-Max-Age'], '60');
}

// ---- applyGuardResponseHeaders_（迴歸測試：曾經有「舊的 '*' 沒被刪掉」的bug，見commit說明） ----
{
  // 模擬 routeRequest_() 回來的 Response 已經帶著 json() 用靜態 CORS_HEADERS 組出來的舊
  // 'Access-Control-Allow-Origin: *'；這次算出來的 corsHeaders（CORS_RESTRICT=on 且來源不在
  // 白名單）故意不含這個 key——結果必須是「整個標頭消失」，不能是殘留舊的 '*'。
  const staleHeaders = new Headers({ 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' });
  const newCorsHeaders = buildCorsHeaders_('https://evil.example', [DEFAULT_ALLOWED_ORIGIN_], { corsRestrict: true });
  const result = applyGuardResponseHeaders_(staleHeaders, newCorsHeaders, 'ok');
  assertEqual('迴歸測試：CORS_RESTRICT=on+不允許來源，舊的*會被刪掉、不會殘留', result.get('Access-Control-Allow-Origin'), null);
  assertEqual('applyGuardResponseHeaders_: 仍然會設定X-Access-Guard', result.get('X-Access-Guard'), 'ok');

  // 允許的來源：舊的*要被換成正確的限制值，不是保留舊值。
  const staleHeaders2 = new Headers({ 'Access-Control-Allow-Origin': '*' });
  const corsHeadersAllowed = buildCorsHeaders_(DEFAULT_ALLOWED_ORIGIN_, [DEFAULT_ALLOWED_ORIGIN_], { corsRestrict: true });
  const result2 = applyGuardResponseHeaders_(staleHeaders2, corsHeadersAllowed, 'ok');
  assertEqual('CORS_RESTRICT=on+允許來源：舊的*被換成正確限制值', result2.get('Access-Control-Allow-Origin'), DEFAULT_ALLOWED_ORIGIN_);

  // CORS_RESTRICT=off：維持 '*'（不管舊值是什麼，結果都應該是 '*'）。
  const staleHeaders3 = new Headers({ 'Access-Control-Allow-Origin': 'https://something-else.example' });
  const corsHeadersOff = buildCorsHeaders_('https://evil.example', [DEFAULT_ALLOWED_ORIGIN_], { corsRestrict: false });
  const result3 = applyGuardResponseHeaders_(staleHeaders3, corsHeadersOff, 'off');
  assertEqual('CORS_RESTRICT=off：不管舊值，結果固定是*', result3.get('Access-Control-Allow-Origin'), '*');
}

// ============================================================
// 前端：access-key-client.js
// ============================================================

// ---- toUrlString_ ----
assertEqual('toUrlString_: 字串原樣', toUrlString_('https://a.example/x'), 'https://a.example/x');
assertEqual('toUrlString_: URL物件取href', toUrlString_(new URL('https://a.example/x')), 'https://a.example/x');
assertEqual('toUrlString_: Request物件取url', toUrlString_(new Request('https://a.example/x')), 'https://a.example/x');

// ---- originOf_ ----
assertEqual('originOf_: 絕對網址', originOf_('https://a.example/x/y?z=1'), 'https://a.example');
assertEqual('originOf_: 相對路徑+base', originOf_('/pharmacies', 'https://a.example/page.html'), 'https://a.example');
assertEqual('originOf_: 相對路徑無base解析失敗回空字串', originOf_('/pharmacies'), '');
assertEqual('originOf_: 不是合法URL回空字串', originOf_('not a url'), '');

// ---- isWorkerUrl_（字串/URL物件/Request物件/相對路徑，含「字串前綴相同但其實是別的網域」防誤判） ----
assertTrue('isWorkerUrl_: 正式Worker網址(字串)命中', isWorkerUrl_(`${WORKER_ORIGIN}/pharmacies`));
assertTrue('isWorkerUrl_: 正式Worker網址(URL物件)命中', isWorkerUrl_(new URL(`${WORKER_ORIGIN}/pharmacies`)));
assertTrue('isWorkerUrl_: 正式Worker網址(Request物件)命中', isWorkerUrl_(new Request(`${WORKER_ORIGIN}/pharmacies`)));
assertTrue('isWorkerUrl_: 本機wrangler dev網址命中', isWorkerUrl_('http://127.0.0.1:8787/health'));
assertTrue('isWorkerUrl_: 透過額外來源(window.SR_WORKER_URL)命中', isWorkerUrl_('http://localhost:9999/pharmacies', ['http://localhost:9999']));
assertTrue('isWorkerUrl_: 其他網址(Maps API)不命中', !isWorkerUrl_('https://routes.googleapis.com/directions/v2:computeRoutes'));
assertTrue('isWorkerUrl_: 空字串不命中', !isWorkerUrl_(''));
assertTrue('isWorkerUrl_: 字串前綴相同但其實是別的網域不命中（防誤判）', !isWorkerUrl_(`${WORKER_ORIGIN}.evil.example/pharmacies`));
assertTrue('isWorkerUrl_: 相對路徑在有base(location.href)時依頁面origin判斷，不會誤判成Worker', !isWorkerUrl_('/pharmacies', [], 'https://bh06211301.github.io/pharmacy-smart-board/field-v2.html'));

// ---- buildMergedHeaders_ ----
{
  const headers1 = buildMergedHeaders_('https://x.example', { method: 'GET' }, KEY);
  assertEqual('buildMergedHeaders_: 無既有headers時附加金鑰', headers1.get('X-Access-Key'), KEY);

  const headers2 = buildMergedHeaders_('https://x.example', { headers: { 'X-Foo': 'bar' } }, KEY);
  assertEqual('buildMergedHeaders_: 保留既有其他標頭', headers2.get('X-Foo'), 'bar');
  assertEqual('buildMergedHeaders_: 同時附加金鑰', headers2.get('X-Access-Key'), KEY);

  const headers3 = buildMergedHeaders_('https://x.example', { headers: { 'X-Access-Key': 'caller-set-this' } }, KEY);
  assertEqual('buildMergedHeaders_: 不覆蓋呼叫端已設定的同名標頭', headers3.get('X-Access-Key'), 'caller-set-this');

  const headers4 = buildMergedHeaders_('https://x.example', {}, '');
  assertEqual('buildMergedHeaders_: 沒有金鑰時不附加標頭', headers4.get('X-Access-Key'), null);

  const req = new Request('https://x.example', { headers: { 'X-From-Request': '1' } });
  const headers5 = buildMergedHeaders_(req, undefined, KEY);
  assertEqual('buildMergedHeaders_: input是Request物件、init未給時從Request本身的headers取', headers5.get('X-From-Request'), '1');
  assertEqual('buildMergedHeaders_: Request物件情境也會附加金鑰', headers5.get('X-Access-Key'), KEY);
}

// ---- parseAndStripResetKeyParam_（?resetkey=1：只認存在與否，不處理任何金鑰值） ----
{
  const r1 = parseAndStripResetKeyParam_('https://a.example/page.html?resetkey=1');
  assertTrue('parseAndStripResetKeyParam_: 偵測到resetkey', r1.hadResetKey);
  assertEqual('parseAndStripResetKeyParam_: 新網址已移除resetkey參數', r1.newUrl, 'https://a.example/page.html');

  const r2 = parseAndStripResetKeyParam_('https://a.example/page.html?foo=bar&resetkey=1&baz=2');
  assertTrue('parseAndStripResetKeyParam_: 混在其他參數中仍能偵測到', r2.hadResetKey);
  assertEqual('parseAndStripResetKeyParam_: 只移除resetkey，保留其他參數', r2.newUrl, 'https://a.example/page.html?foo=bar&baz=2');

  const r3 = parseAndStripResetKeyParam_('https://a.example/page.html?resetkey=abc123');
  assertTrue('parseAndStripResetKeyParam_: 不管resetkey的值是什麼，只要存在就算（不處理值本身）', r3.hadResetKey);

  const r4 = parseAndStripResetKeyParam_('https://a.example/page.html');
  assertTrue('parseAndStripResetKeyParam_: 沒有resetkey時hadResetKey為false', !r4.hadResetKey);
  assertEqual('parseAndStripResetKeyParam_: 沒有resetkey時網址不變', r4.newUrl, 'https://a.example/page.html');

  const r5 = parseAndStripResetKeyParam_('not a url');
  assertTrue('parseAndStripResetKeyParam_: 不合法網址不丟錯，回傳hadResetKey=false', !r5.hadResetKey);
}

// ---- shouldAutoPromptOnLoad_（頁面載入時，沒金鑰就該跳登入框；按過稍後就不跳） ----
assertTrue('shouldAutoPromptOnLoad_: 沒金鑰+沒按過稍後 → 跳', shouldAutoPromptOnLoad_({ hasKey: false, dismissed: false }));
assertTrue('shouldAutoPromptOnLoad_: 沒金鑰+按過稍後 → 不跳（這次分頁期間）', !shouldAutoPromptOnLoad_({ hasKey: false, dismissed: true }));
assertTrue('shouldAutoPromptOnLoad_: 有金鑰 → 不跳（不管有沒有按過稍後）', !shouldAutoPromptOnLoad_({ hasKey: true, dismissed: false }));
assertTrue('shouldAutoPromptOnLoad_: 有金鑰+按過稍後 → 不跳', !shouldAutoPromptOnLoad_({ hasKey: true, dismissed: true }));

// ---- shouldPromptAfterBackgroundCheck_（背景驗證回來是wrong才跳；按過稍後就不跳） ----
assertTrue('shouldPromptAfterBackgroundCheck_: outcome=wrong+沒按過稍後 → 跳', shouldPromptAfterBackgroundCheck_({ outcome: 'wrong', dismissed: false }));
assertTrue('shouldPromptAfterBackgroundCheck_: outcome=wrong+按過稍後 → 不跳', !shouldPromptAfterBackgroundCheck_({ outcome: 'wrong', dismissed: true }));
assertTrue('shouldPromptAfterBackgroundCheck_: outcome=ok → 不跳（金鑰正確，不顯示任何東西）', !shouldPromptAfterBackgroundCheck_({ outcome: 'ok', dismissed: false }));
assertTrue('shouldPromptAfterBackgroundCheck_: outcome=off → 不跳（伺服器沒在檢查）', !shouldPromptAfterBackgroundCheck_({ outcome: 'off', dismissed: false }));
assertTrue('shouldPromptAfterBackgroundCheck_: outcome=unconfigured → 不跳', !shouldPromptAfterBackgroundCheck_({ outcome: 'unconfigured', dismissed: false }));

// ---- shouldPromptOn401_（401 永遠跳，不受「稍後」影響——這是需求4的核心規則） ----
assertTrue('shouldPromptOn401_: 永遠回true（不吃dismissed參數，401不受稍後影響）', shouldPromptOn401_());

// ---- shouldAutoReloadOnLogin_（2026-12-04：登入成功後能不能自動整頁重新整理）----
// 只有「頁面剛載入、還沒存金鑰」這種情況才能安全自動重新整理，因為這時使用者不可能已經在填
// 任何表單；背景驗證金鑰過期、或任何一次請求收到401才跳出的登入框，使用者可能正在填表單
// （外勤拜訪紀錄、新增客戶表單等），自動重新整理會把還沒送出的輸入內容整頁清空，不能這麼做。
assertTrue('shouldAutoReloadOnLogin_: 頁面剛載入(isInitialLoad=true) → 可以自動重新整理', shouldAutoReloadOnLogin_({ isInitialLoad: true }));
assertTrue('shouldAutoReloadOnLogin_: 背景驗證/401觸發(isInitialLoad=false) → 不能自動重新整理', !shouldAutoReloadOnLogin_({ isInitialLoad: false }));
assertTrue('shouldAutoReloadOnLogin_: isInitialLoad未給(undefined) → 視為不能自動重新整理（安全預設）', !shouldAutoReloadOnLogin_({}));

// ---- describeLoginFailureMessage_ ----
assertEqual('describeLoginFailureMessage_: wrong', describeLoginFailureMessage_('wrong'), '金鑰不正確');
assertEqual('describeLoginFailureMessage_: network', describeLoginFailureMessage_('network'), '連線失敗，請稍後再試');
assertEqual('describeLoginFailureMessage_: expired', describeLoginFailureMessage_('expired'), '金鑰已失效，請重新登入');
assertEqual('describeLoginFailureMessage_: 未知kind回空字串', describeLoginFailureMessage_('something-else'), '');

// ---- 迴歸測試：不得有固定角標／狀態文字殘留（原始碼層級檢查，取代先前「角標」版本） ----
// 這次改版的核心要求就是「登入後畫面不顯示任何東西」——用原始碼掃描確認舊版角標/面板的
// 函式名稱跟外顯文字都已經移除，不是改個樣式继续留著。瀏覽器實際渲染沒有角標 DOM 元素這件事
// 在 Node 環境測不到（沒有 document），改用 Playwright 手動驗證（見回報「手動驗證」一節）。
{
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const sourceText = fs.readFileSync(path.join(__dirname, '..', 'access-key-client.js'), 'utf-8');
  assertTrue('原始碼不含舊版角標函式renderBadge_', !sourceText.includes('renderBadge_'));
  assertTrue('原始碼不含舊版設定面板函式openKeyPanel_', !sourceText.includes('openKeyPanel_'));
  assertTrue('原始碼不含舊版角標外顯文字「🔑 存取金鑰：」', !sourceText.includes('🔑 存取金鑰：'));
  assertTrue('原始碼不含舊版「已設定/未設定」狀態文字', !sourceText.includes('已設定') && !sourceText.includes('未設定'));
  assertTrue('原始碼不含舊版999998/999999極端z-index（當作實際CSS宣告使用，註解提到舊值沒關係）', !/z-index\s*:\s*999998|z-index\s*:\s*999999/.test(sourceText));
  assertTrue('原始碼含新版登入框函式showLoginModal_', sourceText.includes('showLoginModal_'));
  assertTrue('原始碼含resetkey處理', sourceText.includes('resetkey'));
}

console.log(`${passed}/${total} passed`);
if (passed !== total) process.exit(1);
