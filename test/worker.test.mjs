// 한전 API를 흉내 낸 가짜 응답으로 Worker 동작을 확인한다. 실행: npm test
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';

const KEY = 'x'.repeat(40);
let calls, failOnce, store, unpublishedStatus, downAll, throttle, inflight = 0;

// Cloudflare 런타임의 caches.default 흉내
globalThis.caches = { default: {
  match: async (req) => { const v = store.get(req.url); return v ? new Response(v) : undefined; },
  put: async (req, res) => { store.set(req.url, await res.text()); },
} };
const ctx = { waitUntil: (p) => p };

const CITIES = { '11': [['관악구', 300000, 200], ['강남구', 280000, 300], ['작은구', 229, 50]] };
const LEGACY = { '29': [['광산구', 216000, 220]], '46': [['나주시', 77000, 190]] };

globalThis.fetch = async (input, init = {}) => {
  const u = new URL(input); calls.push(u);
  // 실제 한전 서버처럼: 동시에 2개 넘게 요청하면 401로 거절
  if (throttle && inflight >= 2) return new Response('', { status: 401 });
  inflight++; await new Promise(r => setTimeout(r, 5)); inflight--;
  // 실제 한전 서버처럼: JSON만 받겠다는 요청은 406으로 거절
  const acc = (init.headers && (init.headers.accept || init.headers.Accept)) || '*/*';
  if (!/\*\/\*|text\/html/.test(acc)) return new Response('<html>406 Not Acceptable</html>', { status: 406, headers: { 'content-type': 'text/html' } });
  assert.equal(u.searchParams.get('apiKey'), KEY);
  const y = +u.searchParams.get('year'), m = +u.searchParams.get('month'), code = u.searchParams.get('metroCd');
  const t = y * 12 + m;
  if (downAll) return new Response('<html>blocked</html>', { status: 403 });
  if (t > 2026 * 12 + 9) return new Response('not found', { status: unpublishedStatus });  // 2026-10 이후 미공개
  if (failOnce && code === '11' && y === 2026 && m === 3) { failOnce = false; return new Response('', { status: 401 }); }
  let src = CITIES[code];
  if (code === '12') src = t >= 2026 * 12 + 7 ? [['광산구', 216649, 256], ['나주시', 77945, 240]] : null;
  if (!src) src = LEGACY[code];
  if (!src) return new Response('not found', { status: 404 });
  const metro = { '11': '서울특별시', '12': '전남광주통합특별시', '29': '광주광역시', '46': '전라남도' }[code];
  return new Response(JSON.stringify({ data: src.map(([city, h, base]) => ({ year: String(y), month: String(m).padStart(2, '0'), metro, city, houseCnt: h, powerUsage: base + m, bill: (base + m) * 140 })) }), { headers: { 'content-type': 'text/html;charset=UTF-8' } });
};

const env = { KEPCO_API_KEY: KEY, KEPCO_BASE: 'https://mock.kepco/api', ALLOWED_ORIGINS: 'https://allowed.example' };
const get = (path, e = env, headers = {}) => worker.fetch(new Request('https://dongne.test' + path, { headers }), e, ctx);

beforeEach(() => { calls = []; failOnce = false; unpublishedStatus = 404; downAll = false; throttle = false; inflight = 0; store = new Map(); Date.now = () => Date.UTC(2026, 10, 5, 2, 0); });

test('최근 공개월을 찾아 12개월 묶음을 돌려준다', async () => {
  const res = await get('/api/region?metroCd=11');
  assert.equal(res.status, 200);
  const r = await res.json();
  assert.equal(r.latest, '2026-09');
  assert.deepEqual([r.months[0], r.months.at(-1), r.months.length], ['2025-10', '2026-09', 12]);
  assert.deepEqual(Object.keys(r.cities).sort(), ['강남구', '관악구']); // 가구 수 1,000 미만 제외
  assert.equal(r.cities['관악구'].u.at(-1), 209);
  assert.equal(r.cities['관악구'].h, 300000);
});

test('일시적인 401 응답은 다시 시도한다', async () => {
  failOnce = true;
  const r = await (await get('/api/region?metroCd=11')).json();
  assert.equal(r.missingMonths.length, 0);
  assert.equal(r.cities['관악구'].u[5], 203); // 2026-03
});

test('통합특별시는 통합 이전 달을 옛 코드로 합친다', async () => {
  const r = await (await get('/api/region?metroCd=12')).json();
  assert.equal(r.metro, '전남광주통합특별시');
  assert.equal(r.cities['광산구'].u[0], 230);                // 2025-10, 옛 광주(29) 데이터
  assert.equal(r.cities['광산구'].u.at(-1), 265);            // 2026-09, 새 코드 12
  assert.ok(calls.some(u => u.searchParams.get('metroCd') === '46'));
});

test('같은 요청은 캐시에서 답하고 한전 API를 다시 부르지 않는다', async () => {
  await get('/api/region?metroCd=11'); const first = calls.length;
  await get('/api/region?metroCd=11');
  assert.equal(calls.length, first);
});

test('CSV 다운로드: BOM, 첨부 파일 헤더, 시군구×12개월 행', async () => {
  const res = await get('/api/region.csv?metroCd=11');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/csv/);
  assert.match(res.headers.get('content-disposition'), /attachment; filename="dongne-watt_region-11_2025-10_2026-09.csv"/);
  const bytes = new Uint8Array(await res.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf]); // 엑셀용 BOM
  const lines = new TextDecoder().decode(bytes).trim().split('\r\n');
  assert.equal(lines.length, 1 + 2 * 12);
  assert.equal(lines[0], '연월,시도,시군구,가구수(최근월),가구 평균 사용량(kWh),가구 평균 요금(원)');
});

test('인증키가 없거나 값이 잘못되면 분명한 오류를 돌려준다', async () => {
  assert.equal((await get('/api/region?metroCd=11', { ...env, KEPCO_API_KEY: '' })).status, 500);
  assert.equal((await get('/api/region?metroCd=abc')).status, 400);
  assert.equal((await get('/api/region?metroCd=99')).status, 400);
  assert.equal((await get('/api/nothing')).status, 404);
  const h = await (await get('/api/health')).json();
  assert.equal(h.keyConfigured, true);
});

test('응답에 인증키가 섞여 나가지 않는다', async () => {
  const text = await (await get('/api/region?metroCd=11')).text();
  assert.ok(!text.includes(KEY));
  for (const k of store.keys()) assert.ok(!k.includes(KEY));
});

test('CORS: 허용한 주소에만 헤더를 붙인다', async () => {
  const ok = await get('/api/health', env, { origin: 'https://allowed.example' });
  assert.equal(ok.headers.get('access-control-allow-origin'), 'https://allowed.example');
  const no = await get('/api/health', env, { origin: 'https://evil.example' });
  assert.equal(no.headers.get('access-control-allow-origin'), null);
});

test('KV를 연결하면 KV에 캐시한다 (workers.dev 주소용)', async () => {
  const kv = new Map();
  const CACHE_KV = {
    get: async (k, type) => (kv.has(k) ? (type === 'json' ? JSON.parse(kv.get(k)) : kv.get(k)) : null),
    put: async (k, v, o) => { assert.ok(o.expirationTtl >= 60); kv.set(k, v); },
  };
  const e = { ...env, CACHE_KV };
  await get('/api/region?metroCd=11', e); const first = calls.length;
  await new Promise(r => setTimeout(r, 0));
  assert.ok([...kv.keys()].some(k => k.startsWith('region/v2/11/')));
  await get('/api/region?metroCd=11', e);
  assert.equal(calls.length, first);
  assert.equal(store.size, 0); // Cache API는 쓰지 않음
  assert.equal((await (await get('/api/health', e)).json()).cache, 'kv');
});

test('한 번의 요청에서 한전 API 호출은 무료 요금제 한도(50회) 안에 든다', async () => {
  for (const code of ['11', '12']) {
    calls = []; store = new Map();
    await get('/api/region?metroCd=' + code);
    assert.ok(calls.length <= 40, `${code}: ${calls.length}회`);
  }
});

test('미공개 달이 404가 아닌 오류(401·500)여도 그 이전 달로 넘어간다', async () => {
  for (const status of [401, 500]) {
    unpublishedStatus = status; store = new Map();
    const res = await get('/api/region?metroCd=11');
    assert.equal(res.status, 200, `status ${status}`);
    const r = await res.json();
    assert.equal(r.latest, '2026-09');
    assert.equal(r.newerMonthsChecked[0].month, '2026-10');
  }
});

test('한전 API가 모두 막혀 있으면 원인을 담은 502를 돌려준다', async () => {
  downAll = true;
  const res = await get('/api/region?metroCd=11');
  assert.equal(res.status, 502);
  assert.match((await res.json()).error, /한전 API 응답 403/);
});

test('/api/probe: 달마다 응답 상태를 보여주고 인증키는 가린다', async () => {
  unpublishedStatus = 401;
  const r = await (await get('/api/probe?metroCd=11')).json();
  assert.equal(r.results.length, 6);
  assert.deepEqual(r.results.map(x => x.month).slice(0, 2), ['2026-10', '2026-09']);
  assert.equal(r.results[0].status, 401);
  assert.equal(r.results[1].status, 200);
  assert.equal(r.results[1].rows, 3);
  assert.ok(!JSON.stringify(r).includes(KEY));
});

test('동시 요청을 거절하는 서버에서도 12개월을 모두 받는다', async () => {
  throttle = true;
  const r = await (await get('/api/region?metroCd=11')).json();
  assert.deepEqual(r.missingMonths, []);
  assert.ok(r.cities['관악구'].u.every(v => v != null));
});

test('빠진 달이 있으면 이유를 알려주고, 짧게만 캐시한다', async () => {
  const kv = new Map(), ttls = {};
  const CACHE_KV = { get: async (k) => (kv.has(k) ? JSON.parse(kv.get(k)) : null), put: async (k, v, o) => { kv.set(k, v); ttls[k] = o.expirationTtl; } };
  downAll = false;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => (new URL(input).searchParams.get('month') === '03' ? new Response('', { status: 500 }) : realFetch(input, init));
  try {
    const r = await (await get('/api/region?metroCd=11', { ...env, CACHE_KV })).json();
    assert.deepEqual(r.missingMonths, ['2026-03']);
    assert.match(r.monthErrors[0].reason, /500/);
    await new Promise(res => setTimeout(res, 0));
    const regionKey = [...kv.keys()].find(k => k.startsWith('region/v2/11/'));
    assert.equal(ttls[regionKey], 600);
  } finally { globalThis.fetch = realFetch; }
});

// ---- 한전 서버 장애(503·무응답) 대응 ----
function kvStore() {
  const kv = new Map();
  return { kv, CACHE_KV: {
    get: async (k) => (kv.has(k) ? JSON.parse(kv.get(k)) : null),
    put: async (k, v) => { kv.set(k, v); },
  } };
}
function withFetch(fake, fn) {
  const real = globalThis.fetch;
  globalThis.fetch = (input, init) => fake(input, init, real);
  return fn().finally(() => { globalThis.fetch = real; });
}
const hang = (input, init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(init.signal.reason)));

test('한전이 503이면 재시도 없이 바로 포기하고 원인을 알려준다', async () => {
  await withFetch(async () => { calls.push(1); return new Response('<html>503</html>', { status: 503 }); }, async () => {
    const t0 = performance.now();
    const res = await get('/api/region?metroCd=11');
    assert.equal(res.status, 503);
    assert.match((await res.json()).error, /503/);
    assert.equal(calls.length, 1);                 // 첫 호출에서 바로 멈춤
    assert.ok(performance.now() - t0 < 2000);
  });
});

test('한전이 응답하지 않으면 정해진 시간 안에 포기한다', async (t) => {
  const e = { ...env, KEPCO_TIMEOUT_MS: '200', BUILD_BUDGET_MS: '3000' };
  // Node의 AbortSignal.timeout 타이머는 프로세스를 붙잡지 않으므로 테스트 동안만 살려 둔다.
  const keepAlive = setInterval(() => {}, 50);
  t.after(() => clearInterval(keepAlive));
  await withFetch(async (i, init) => { calls.push(1); return hang(i, init); }, async () => {
    const t0 = performance.now();
    const res = await get('/api/region?metroCd=11', e);
    assert.equal(res.status, 503);
    assert.match((await res.json()).error, /시간 초과/);
    assert.equal(calls.length, 1);
    assert.ok(performance.now() - t0 < 1500);
  });
});

test('장애 중에는 마지막으로 받아 둔 데이터를 바로 돌려준다', async () => {
  const { kv, CACHE_KV } = kvStore();
  const e = { ...env, CACHE_KV };
  const ok = await (await get('/api/region?metroCd=11', e)).json();   // 정상일 때 한 번 받아 둠
  await new Promise(r => setTimeout(r, 0));
  assert.ok(kv.has('region/last/11'));
  for (const k of [...kv.keys()]) if (!k.startsWith('region/last/')) kv.delete(k); // 짧은 캐시는 만료됐다고 가정
  await withFetch(async () => new Response('', { status: 503 }), async () => {
    const res = await get('/api/region?metroCd=11', e);
    assert.equal(res.status, 200);
    const r = await res.json();
    assert.equal(r.stale, true);
    assert.match(r.staleReason, /503/);
    assert.equal(r.latest, ok.latest);
    assert.deepEqual(r.cities['관악구'].u, ok.cities['관악구'].u);
  });
});

test('빠진 달이 있는 결과는 "마지막 정상 데이터"로 저장하지 않는다', async () => {
  const { kv, CACHE_KV } = kvStore();
  await withFetch(async (input, init, real) => (new URL(input).searchParams.get('month') === '03' ? new Response('', { status: 500 }) : real(input, init)), async () => {
    const r = await (await get('/api/region?metroCd=11', { ...env, CACHE_KV })).json();
    assert.deepEqual(r.missingMonths, ['2026-03']);
  });
  await new Promise(r => setTimeout(r, 0));
  assert.ok(!kv.has('region/last/11'));
});
