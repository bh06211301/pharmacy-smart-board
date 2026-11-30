// worker-access-guard.js（後端存取保護）+ access-key-client.js（前端附帶標頭）單元測試
// （分支 feature/worker-access-guard）。直接 import 真實模組，執行：
//   node tools/test-worker-access-guard.mjs

import {
  constantTimeEqual_,
  normalizeAccessGuardMode_,
  isAccessGuardPublicPath_,
  evaluateAccessGuard_,
  buildAllowedOriginList_,
  resolveCorsOrigin_,
  buildCorsHeaders_,
  DEFAULT_ALLOWED_ORIGIN_,
} from '../worker-access-guard.js';

// access-key-client.js 是給瀏覽器用的 UMD 風格檔案（window.AccessKeyClient／module.exports 都有），
// Node 的 ESM loader 會把它當 CommonJS 處理，import 進來的就是 module.exports 那個物件本身。
import AccessKeyClient from '../access-key-client.js';
const { isWorkerUrl_, buildKeyHeaders_, attachKeyToInit_, is401_ } = AccessKeyClient;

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

// ---- normalizeAccessGuardMode_ ----
assertEqual('off 原樣', normalizeAccessGuardMode_('off'), 'off');
assertEqual('enforce 原樣', normalizeAccessGuardMode_('enforce'), 'enforce');
assertEqual('observe 原樣', normalizeAccessGuardMode_('observe'), 'observe');
assertEqual('大小寫不敏感：OFF', normalizeAccessGuardMode_('OFF'), 'off');
assertEqual('大小寫不敏感：Enforce', normalizeAccessGuardMode_('Enforce'), 'enforce');
assertEqual('未設定(undefined)預設observe', normalizeAccessGuardMode_(undefined), 'observe');
assertEqual('空字串預設observe', normalizeAccessGuardMode_(''), 'observe');
assertEqual('拼錯字預設observe（安全預設，不因打錯字就擋所有人）', normalizeAccessGuardMode_('enforcee'), 'observe');

// ---- constantTimeEqual_ ----
assertTrue('相同字串比對為true', constantTimeEqual_(KEY, KEY));
assertTrue('不同字串比對為false', !constantTimeEqual_(KEY, 'wrong-key'));
assertTrue('長度不同比對為false', !constantTimeEqual_(KEY, KEY + 'x'));
assertTrue('空字串對空字串為true', constantTimeEqual_('', ''));
assertTrue('undefined對undefined視為空字串相等', constantTimeEqual_(undefined, undefined));
assertTrue('一邊undefined一邊有值為false', !constantTimeEqual_(undefined, KEY));

// ---- isAccessGuardPublicPath_（白名單） ----
assertTrue('/health 在白名單', isAccessGuardPublicPath_('/health'));
assertTrue('/product-photo/1A.jpg 在白名單（前綴比對）', isAccessGuardPublicPath_('/product-photo/1A.jpg'));
assertTrue('/pharmacies 不在白名單', !isAccessGuardPublicPath_('/pharmacies'));
assertTrue('/api/store 不在白名單', !isAccessGuardPublicPath_('/api/store'));
assertTrue('/product-photo-fake 不算前綴命中（少了斜線）', !isAccessGuardPublicPath_('/product-photo-fake'));

// ---- evaluateAccessGuard_：OPTIONS 一律放行（不受模式/金鑰影響） ----
assertEqual('OPTIONS 放行', evaluateAccessGuard_({ mode: 'enforce', method: 'OPTIONS', path: '/pharmacies', providedKey: '', expectedKey: KEY }).outcome, 'preflight');
assertTrue('OPTIONS allow=true', evaluateAccessGuard_({ mode: 'enforce', method: 'OPTIONS', path: '/pharmacies', providedKey: '', expectedKey: KEY }).allow);

// ---- evaluateAccessGuard_：白名單路由一律放行（不受模式/金鑰影響） ----
assertEqual('/health 在 enforce 下也放行', evaluateAccessGuard_({ mode: 'enforce', method: 'GET', path: '/health', providedKey: '', expectedKey: KEY }).outcome, 'public');
assertEqual('/product-photo 在 enforce 下也放行', evaluateAccessGuard_({ mode: 'enforce', method: 'GET', path: '/product-photo/1A.jpg', providedKey: '', expectedKey: KEY }).outcome, 'public');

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
  // off 模式下金鑰對不對其實不檢查，outcome 固定是 'off'
  assertEqual('對金鑰+off：outcome固定為off（不檢查金鑰）', evaluateAccessGuard_({ ...base, mode: 'off' }).outcome, 'off');
  assertEqual('對金鑰+observe：outcome=ok', evaluateAccessGuard_({ ...base, mode: 'observe' }).outcome, 'ok');
  assertEqual('對金鑰+enforce：outcome=ok', evaluateAccessGuard_({ ...base, mode: 'enforce' }).outcome, 'ok');
}

// ---- CORS：buildAllowedOriginList_ / resolveCorsOrigin_ / buildCorsHeaders_ ----
assertEqual('只有主要來源', buildAllowedOriginList_('https://a.example', ''), ['https://a.example']);
assertEqual('主要+開發來源', buildAllowedOriginList_('https://a.example', 'http://localhost:3000'), ['https://a.example', 'http://localhost:3000']);
assertEqual('開發來源跟主要來源重複時不重複列出', buildAllowedOriginList_('https://a.example', 'https://a.example'), ['https://a.example']);

{
  const allowed = ['https://bh06211301.github.io', 'http://localhost:3000'];
  assertEqual('允許清單內的Origin原樣回傳', resolveCorsOrigin_('https://bh06211301.github.io', allowed), 'https://bh06211301.github.io');
  assertEqual('開發來源也在清單內可以回傳', resolveCorsOrigin_('http://localhost:3000', allowed), 'http://localhost:3000');
  assertEqual('非允許來源：改回傳清單第一個（不是原始Origin）', resolveCorsOrigin_('https://evil.example', allowed), 'https://bh06211301.github.io');
  assertEqual('沒有Origin標頭（非瀏覽器呼叫端）：回傳清單第一個', resolveCorsOrigin_(null, allowed), 'https://bh06211301.github.io');
}

{
  const allowed = [DEFAULT_ALLOWED_ORIGIN_];
  const headers = buildCorsHeaders_(DEFAULT_ALLOWED_ORIGIN_, allowed);
  assertEqual('CORS: Allow-Origin 回正式網域', headers['Access-Control-Allow-Origin'], DEFAULT_ALLOWED_ORIGIN_);
  assertTrue('CORS: Allow-Headers 含自訂金鑰標頭', headers['Access-Control-Allow-Headers'].includes('X-Access-Key'));
  assertEqual('CORS: Content-Type 固定 application/json', headers['Content-Type'], 'application/json');

  const headersFromEvil = buildCorsHeaders_('https://evil.example', allowed);
  assertEqual('非允許來源：Allow-Origin 不會回傳evil網域，改回預設', headersFromEvil['Access-Control-Allow-Origin'], DEFAULT_ALLOWED_ORIGIN_);
}

// ---- 前端 access-key-client.js 純函式 ----
assertTrue('isWorkerUrl_: 正式Worker網址命中', isWorkerUrl_('https://still-meadow-0efd.bh06211301.workers.dev/pharmacies'));
assertTrue('isWorkerUrl_: 本機wrangler dev網址命中', isWorkerUrl_('http://127.0.0.1:8787/health'));
assertTrue('isWorkerUrl_: 透過額外來源(window.SR_WORKER_URL)命中', isWorkerUrl_('http://localhost:9999/pharmacies', ['http://localhost:9999']));
assertTrue('isWorkerUrl_: 其他網址(Maps API)不命中', !isWorkerUrl_('https://routes.googleapis.com/directions/v2:computeRoutes'));
assertTrue('isWorkerUrl_: 空字串不命中', !isWorkerUrl_(''));

assertEqual('buildKeyHeaders_: 有金鑰時回傳標頭物件', buildKeyHeaders_(KEY), { 'X-Access-Key': KEY });
assertEqual('buildKeyHeaders_: 無金鑰時回傳空物件', buildKeyHeaders_(''), {});

{
  const init = attachKeyToInit_({ method: 'GET' }, KEY);
  assertEqual('attachKeyToInit_: 保留原有欄位', init.method, 'GET');
  assertEqual('attachKeyToInit_: 附加金鑰標頭', init.headers.get('X-Access-Key'), KEY);

  const initNoKey = attachKeyToInit_({ method: 'POST' }, '');
  assertEqual('attachKeyToInit_: 無金鑰時不附加標頭，原樣回傳', initNoKey, { method: 'POST' });

  const initUndefined = attachKeyToInit_(undefined, KEY);
  assertEqual('attachKeyToInit_: init為undefined時仍能正常附加', initUndefined.headers.get('X-Access-Key'), KEY);
}

assertTrue('is401_: 401回傳true', is401_(401));
assertTrue('is401_: 200回傳false', !is401_(200));
assertTrue('is401_: 404回傳false', !is401_(404));

console.log(`${passed}/${total} passed`);
if (passed !== total) process.exit(1);
