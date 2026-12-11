/**
 * 동네와트 프록시 서버 (Cloudflare Worker)
 *
 * 하는 일
 *  1. 한전 API 인증키를 서버(Worker 비밀 변수)에만 두고, 브라우저 대신 한전 API를 호출한다.
 *  2. 시도 하나의 최근 12개월 시군구 데이터를 한 번에 모아 화면이 바로 쓸 수 있는 형태로 돌려준다.
 *  3. 같은 데이터를 엑셀에서 바로 열 수 있는 CSV 파일로 내려받게 한다.
 *  4. 그 밖의 경로는 public/ 폴더의 웹페이지(index.html)를 그대로 보여준다.
 *
 * 엔드포인트
 *  GET /api/health                       서버 상태와 인증키 설정 여부
 *  GET /api/region?metroCd=11            최근 12개월 시군구별 가구 평균(JSON)
 *  GET /api/region.csv?metroCd=11        같은 데이터를 CSV 파일로 다운로드
 *  GET /api/probe?metroCd=11            최근 6개월 한전 API 응답 상태 점검(캐시 없이 직접 호출)
 *  GET /api/house-avg?year=2026&month=07&metroCd=11[&cityCd=680]
 *                                        한전 API 원본 응답을 그대로 전달(디버깅용)
 */

const KEPCO_DEFAULT = 'https://bigdata.kepco.co.kr/openapi/v1/powerUsage/houseAve.do';
// 한전 서버는 Accept: application/json 요청을 406으로 거절한다(응답을 다른 형식 이름으로 내보내기 때문).
// 브라우저처럼 어떤 형식이든 받겠다고 요청하고, 응답 본문을 직접 JSON으로 해석한다.
const KEPCO_HEADERS = { accept: '*/*', 'user-agent': 'Mozilla/5.0 (compatible; dongne-watt/1.0)' };

const METROS = {
  '11': '서울특별시', '26': '부산광역시', '27': '대구광역시', '28': '인천광역시',
  '30': '대전광역시', '31': '울산광역시', '36': '세종특별자치시', '41': '경기도',
  '43': '충청북도', '44': '충청남도', '47': '경상북도', '48': '경상남도',
  '50': '제주특별자치도', '51': '강원특별자치도', '52': '전북특별자치도',
  '12': '전남광주통합특별시',
};
// 2026년 7월 통합 이전 달은 옛 코드(광주 29, 전남 46)로 조회해 합친다.
const LEGACY = { '12': { codes: ['29', '46'], before: { y: 2026, m: 7 } } };

const MIN_HOUSEHOLDS = 1000;        // 행정구역 개편 과정에서 남은 소규모 행 제외
const MONTH_CACHE_TTL = 60 * 60 * 24; // 지난 달 데이터는 바뀌지 않으므로 하루 캐시
const EMPTY_CACHE_TTL = 60 * 60 * 3;  // "아직 공개 전"인 달은 3시간 뒤 다시 확인
const REGION_CACHE_TTL = 60 * 60 * 6; // 화면용 묶음 응답은 6시간 캐시
const PARTIAL_CACHE_TTL = 60 * 10;    // 빠진 달이 있는 묶음은 10분만 캐시하고 다시 시도
const REQUEST_GAP_MS = 150;           // 한전 서버가 연속 요청을 거절하지 않도록 호출 사이에 두는 간격
const LAST_GOOD_TTL = 60 * 60 * 24 * 60; // 마지막으로 완전하게 받은 묶음은 60일 보관 (한전 장애 때 대신 보여줌)
const FETCH_TIMEOUT_MS = 6000;        // 한전 호출 한 번을 기다리는 최대 시간
const BUILD_BUDGET_MS = 15000;        // 묶음 하나를 만드는 데 쓸 최대 시간 (화면은 25초까지 기다림)

/* ------------------------------------------------------------------ */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname.startsWith('/api/')) {
      if (request.method === 'OPTIONS') return preflight(request, env);
      if (request.method !== 'GET') return json({ error: 'GET 요청만 지원해요.' }, 405, request, env);
      try {
        const res = await route(url, { env, ctx, origin: url.origin });
        return withCors(res, request, env);
      } catch (err) {
        const status = err instanceof HttpError ? err.status : 502;
        return json({ error: err.message || '알 수 없는 오류' }, status, request, env);
      }
    }

    // 웹페이지(정적 파일)
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response('Not found', { status: 404 });
  },
};

async function route(url, cx) {
  const { env } = cx;
  const p = url.searchParams;
  switch (url.pathname) {
    case '/api/health':
      return json({ ok: true, keyConfigured: Boolean(env.KEPCO_API_KEY), cache: env.CACHE_KV ? 'kv' : 'cache-api', time: new Date().toISOString() });

    case '/api/house-avg': {
      requireKey(env);
      const year = need(p, 'year', /^\d{4}$/);
      const month = need(p, 'month', /^(0?[1-9]|1[0-2])$/).padStart(2, '0');
      const metroCd = need(p, 'metroCd', /^\d{2}$/);
      const cityCd = p.get('cityCd');
      if (cityCd && !/^\d{1,5}$/.test(cityCd)) throw new HttpError(400, 'cityCd 형식이 올바르지 않아요.');
      const rows = await kepcoMonth(cx, +year, +month, metroCd, cityCd || undefined);
      return json({ data: rows }, 200, null, null, MONTH_CACHE_TTL);
    }

    case '/api/region':
    case '/api/region.csv': {
      requireKey(env);
      const metroCd = need(p, 'metroCd', /^\d{2}$/);
      if (!METROS[metroCd]) throw new HttpError(400, `지원하지 않는 시도 코드예요: ${metroCd}`);
      const region = await cachedRegion(cx, metroCd);
      if (url.pathname === '/api/region') return json(region, 200, null, null, REGION_CACHE_TTL);
      return csvResponse(region);
    }

    case '/api/probe': {
      requireKey(env);
      const metroCd = need(p, 'metroCd', /^\d{2}$/);
      const start = shiftMonth(kstNow(), -1);
      const results = [];
      for (let i = 0; i < 6; i++) results.push(await probeMonth(env, shiftMonth(start, -i), metroCd));
      return json({ metroCd, checkedAt: new Date().toISOString(), note: '캐시를 쓰지 않고 한전 API를 직접 호출한 결과예요.', results });
    }

    default:
      throw new HttpError(404, '없는 API 경로예요.');
  }
}

/* ---------------------------- 시도 12개월 묶음 ---------------------------- */

async function cachedRegion(cx, metroCd) {
  // v2: 예전 버전이 저장해 둔 불완전한 결과를 쓰지 않도록 키를 바꿨다.
  const key = `region/v2/${metroCd}/${kstMonthKey()}`;
  const lastKey = `region/last/${metroCd}`;
  const hit = await cacheGet(cx, key);
  if (hit) return hit;

  cx.deadline = Date.now() + Number(cx.env.BUILD_BUDGET_MS || BUILD_BUDGET_MS);
  let region;
  try {
    region = await buildRegion(cx, metroCd);
  } catch (e) {
    // 한전 서버가 멈췄을 때: 마지막으로 완전하게 받아 둔 데이터를 대신 돌려준다.
    const last = await cacheGet(cx, lastKey);
    if (!last) throw e;
    const stale = { ...last, stale: true, staleReason: e.message };
    cachePut(cx, key, stale, PARTIAL_CACHE_TTL); // 10분 동안은 다음 방문자도 기다리지 않게
    return stale;
  }
  if (!region.missingMonths.length) {
    cachePut(cx, key, region, REGION_CACHE_TTL);
    cachePut(cx, lastKey, region, LAST_GOOD_TTL);
  } else {
    cachePut(cx, key, region, PARTIAL_CACHE_TTL);
  }
  return region;
}

async function buildRegion(cx, metroCd) {
  // 1) 가장 최근 공개월 찾기: 지난달부터 최대 6개월 거슬러 올라간다.
  //    아직 공개되지 않은 달은 404 말고 다른 오류가 올 수도 있으므로, 한 달이 실패해도
  //    전체를 멈추지 않고 그 이전 달로 넘어간다.
  let latest = null;
  const skipped = [];
  const start = shiftMonth(kstNow(), -1);
  for (let i = 0; i < 6 && !latest; i++) {
    const ym = shiftMonth(start, -i);
    try {
      const rows = await monthWithLegacy(cx, ym, metroCd);
      if (rows.length) latest = { ym, rows };
      else skipped.push({ month: monthLabel(ym), reason: '데이터 없음' });
    } catch (e) {
      if (e instanceof KepcoDown) throw e; // 한전 서버가 멈춘 상태면 더 기다리지 않는다
      skipped.push({ month: monthLabel(ym), reason: e.message });
    }
  }
  if (!latest) {
    const errs = skipped.filter(s => s.reason !== '데이터 없음');
    throw new HttpError(errs.length ? 502 : 404, errs.length
      ? `한전 API를 불러오지 못했어요: ${errs[0].month} ${errs[0].reason}`
      : '최근 6개월 안에 공개된 데이터가 없어요.');
  }

  // 2) 최근 12개월 모으기 (최근 달은 이미 받았으므로 11개월만 추가 호출)
  //    한전 서버는 동시에 여러 요청을 보내면 거절하므로 한 달씩 차례로 부른다.
  const list = [];
  for (let i = 11; i >= 0; i--) list.push(shiftMonth(latest.ym, -i));
  const all = [];
  const monthErrors = [];
  for (let i = 0; i < 12; i++) {
    if (i === 11) { all.push(latest.rows); break; }
    try {
      all.push(await monthWithLegacy(cx, list[i], metroCd));
    } catch (e) {
      all.push(null);
      monthErrors.push({ month: monthLabel(list[i]), reason: e.message });
    }
  }

  // 3) 최근 달에 있는 시군구 기준으로 시계열 만들기
  const cities = {};
  for (const row of latest.rows) {
    if (+row.houseCnt < MIN_HOUSEHOLDS) continue;
    cities[row.city] = { h: +row.houseCnt, u: [], b: [] };
  }
  const missing = [];
  all.forEach((rows, i) => {
    if (!rows || !rows.length) missing.push(monthLabel(list[i]));
    const byCity = new Map((rows || []).map(r => [r.city, r]));
    for (const [name, c] of Object.entries(cities)) {
      const r = byCity.get(name);
      c.u[i] = r ? round2(usageOf(r)) : null;
      c.b[i] = r ? Math.round(+r.bill) : null;
    }
  });

  return {
    metroCd,
    metro: latest.rows[0].metro || METROS[metroCd],
    months: list.map(monthLabel),
    latest: monthLabel(latest.ym),
    missingMonths: missing,
    monthErrors,
    newerMonthsChecked: skipped,
    cities,
    source: 'KEPCO 전력데이터 개방포털 · 가구평균 전력사용량',
    fetchedAt: new Date().toISOString(),
  };
}

// 통합특별시처럼 코드가 바뀐 시도는 통합 이전 달을 옛 코드로 조회해 합친다.
// (무료 요금제는 요청 한 번에 외부 호출이 50회로 제한되므로 필요한 코드만 부른다.)
async function monthWithLegacy(cx, ym, metroCd) {
  const legacy = LEGACY[metroCd];
  if (legacy && ym.y * 12 + ym.m < legacy.before.y * 12 + legacy.before.m) {
    const parts = [];
    for (const c of legacy.codes) parts.push(...await kepcoMonth(cx, ym.y, ym.m, c));
    return parts;
  }
  return kepcoMonth(cx, ym.y, ym.m, metroCd);
}

/* ------------------------------ 한전 API 호출 ------------------------------ */

async function kepcoMonth(cx, year, month, metroCd, cityCd) {
  const { env } = cx;
  const mm = String(month).padStart(2, '0');
  // 캐시 키에는 인증키를 넣지 않는다.
  const cacheKey = `kepco/${year}/${mm}/${metroCd}/${cityCd || 'all'}`;
  const hit = await cacheGet(cx, cacheKey);
  if (hit) return hit;

  const base = env.KEPCO_BASE || KEPCO_DEFAULT;
  const q = new URLSearchParams({ year: String(year), month: mm, metroCd, apiKey: env.KEPCO_API_KEY, returnType: 'json' });
  if (cityCd) q.set('cityCd', cityCd);

  // 같은 요청 안에서 한전 서버가 이미 멈춘 것으로 확인됐으면 바로 포기한다.
  if (cx.down) throw new KepcoDown(cx.down);

  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    await pace(cx, attempt ? 500 * attempt : REQUEST_GAP_MS);
    const left = (cx.deadline || Infinity) - Date.now();
    if (left < 1000) throw markDown(cx, '한전 서버 응답이 늦어 정해진 시간 안에 받지 못했어요.');
    const timeout = Math.min(Number(env.KEPCO_TIMEOUT_MS || FETCH_TIMEOUT_MS), left);
    try {
      const res = await fetch(`${base}?${q}`, { signal: AbortSignal.timeout(timeout), headers: KEPCO_HEADERS });
      // 한전 API는 해당 월 데이터가 아직 없으면 404를 돌려준다.
      if (res.status === 404) return store([], EMPTY_CACHE_TTL);
      // 503은 한전 서버 점검·과부하. 재시도해도 소용없으므로 바로 포기한다.
      if (res.status === 503) throw markDown(cx, '한전 서버가 지금 서비스를 멈춘 상태예요(503, 점검 또는 장애).');
      // 401·429·5xx는 일시적인 경우가 있어 다시 시도한다.
      if (res.status === 401 || res.status === 429 || res.status >= 500) { lastErr = new Error(`한전 API 응답 ${res.status}`); continue; }
      if (!res.ok) throw new HttpError(502, `한전 API 응답 ${res.status}`);
      const body = parseJson(await res.text());
      if (!body) throw new HttpError(502, '한전 API가 JSON이 아닌 응답을 돌려줬어요.');
      const rows = Array.isArray(body.data) ? body.data : [];
      return store(rows, rows.length ? MONTH_CACHE_TTL : EMPTY_CACHE_TTL);
    } catch (e) {
      if (e instanceof HttpError) throw e;
      if (e.name === 'TimeoutError') throw markDown(cx, '한전 서버가 응답하지 않아요(시간 초과).');
      lastErr = e;
    }
  }
  throw new HttpError(502, `${year}년 ${month}월 데이터를 받지 못했어요 (${lastErr?.message || '연결 실패'}).`);

  function store(rows, ttl) {
    cachePut(cx, cacheKey, rows, ttl);
    return rows;
  }
}

/* -------------------------------- 캐시 -------------------------------- */
// KV(CACHE_KV)를 연결하면 KV에, 아니면 Cloudflare Cache API에 저장한다.
// Cache API는 *.workers.dev 주소에서는 동작하지 않으므로 workers.dev로 배포할 때는 KV를 권장한다.

async function cacheGet(cx, key) {
  try {
    if (cx.env.CACHE_KV) return await cx.env.CACHE_KV.get(key, 'json');
    const res = await caches.default.match(new Request(`${cx.origin}/__cache/${key}`));
    return res ? await res.json() : null;
  } catch { return null; }
}

function cachePut(cx, key, value, ttl) {
  const body = JSON.stringify(value);
  const p = cx.env.CACHE_KV
    ? cx.env.CACHE_KV.put(key, body, { expirationTtl: Math.max(60, ttl) })
    : caches.default.put(new Request(`${cx.origin}/__cache/${key}`),
        new Response(body, { headers: { 'content-type': 'application/json', 'cache-control': `max-age=${ttl}` } }));
  cx.ctx.waitUntil(Promise.resolve(p).catch(() => {}));
}

// 점검용: 한 달을 캐시 없이 한 번만 호출해 응답 상태를 그대로 보여준다. 응답 내용에서 인증키는 가린다.
async function probeMonth(env, ym, metroCd) {
  const base = env.KEPCO_BASE || KEPCO_DEFAULT;
  const q = new URLSearchParams({ year: String(ym.y), month: String(ym.m).padStart(2, '0'), metroCd, apiKey: env.KEPCO_API_KEY, returnType: 'json' });
  const out = { month: monthLabel(ym) };
  const t0 = Date.now();
  try {
    const res = await fetch(`${base}?${q}`, { signal: AbortSignal.timeout(8000), headers: KEPCO_HEADERS });
    out.status = res.status;
    out.contentType = res.headers.get('content-type');
    const text = await res.text();
    const body = parseJson(text);
    out.rows = body && Array.isArray(body.data) ? body.data.length : 0;
    if (!out.rows) out.body = text.slice(0, 300);
  } catch (e) {
    out.error = e.name === 'TimeoutError' ? '8초 안에 응답이 없음' : e.message;
  }
  out.ms = Date.now() - t0;
  if (out.body && env.KEPCO_API_KEY) out.body = out.body.split(env.KEPCO_API_KEY).join('***');
  return out;
}

/* --------------------------------- CSV --------------------------------- */

function csvResponse(region) {
  const head = ['연월', '시도', '시군구', '가구수(최근월)', '가구 평균 사용량(kWh)', '가구 평균 요금(원)'];
  const lines = [head];
  for (const [name, c] of Object.entries(region.cities).sort((a, b) => a[0].localeCompare(b[0], 'ko'))) {
    region.months.forEach((m, i) => lines.push([m, region.metro, name, c.h, c.u[i] ?? '', c.b[i] ?? '']));
  }
  // 엑셀에서 한글이 깨지지 않도록 BOM을 붙인다.
  const body = '﻿' + lines.map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
  // 파일 이름은 어느 브라우저에서도 깨지지 않도록 영문으로 짓는다.
  const filename = `dongne-watt_region-${region.metroCd}_${region.months[0]}_${region.latest}.csv`;
  return new Response(body, {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="${filename}"`,
      'cache-control': `public, max-age=${REGION_CACHE_TTL}`,
    },
  });
}

function csvCell(v) {
  const s = String(v ?? '');
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/* -------------------------------- 공통 -------------------------------- */

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
// 한전 서버가 멈춘 상태(503·시간 초과). 한 번 확인되면 같은 요청 안의 나머지 호출은 바로 포기한다.
class KepcoDown extends HttpError {
  constructor(message) { super(503, message); }
}
function markDown(cx, message) { cx.down = message; return new KepcoDown(message); }

function requireKey(env) {
  if (!env.KEPCO_API_KEY) throw new HttpError(500, '서버에 KEPCO_API_KEY가 설정되지 않았어요. `wrangler secret put KEPCO_API_KEY`로 등록해 주세요.');
}

function need(params, name, re) {
  const v = params.get(name);
  if (!v || !re.test(v)) throw new HttpError(400, `${name} 값이 없거나 형식이 올바르지 않아요.`);
  return v;
}

function json(obj, status = 200, request, env, maxAge) {
  const headers = { 'content-type': 'application/json; charset=utf-8' };
  if (maxAge) headers['cache-control'] = `public, max-age=${maxAge}`;
  const res = new Response(JSON.stringify(obj), { status, headers });
  return request ? withCors(res, request, env) : res;
}

// 같은 도메인에서 쓰면 CORS가 필요 없다. 다른 도메인의 웹페이지에서 부르려면
// wrangler.toml의 ALLOWED_ORIGINS에 그 주소를 쉼표로 구분해 적는다.
function allowedOrigin(request, env) {
  const origin = request.headers.get('origin');
  if (!origin) return null;
  const list = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  return list.includes('*') || list.includes(origin) ? origin : null;
}

function withCors(res, request, env) {
  const origin = allowedOrigin(request, env);
  if (!origin) return res;
  const r = new Response(res.body, res);
  r.headers.set('access-control-allow-origin', origin);
  r.headers.set('access-control-expose-headers', 'content-disposition');
  r.headers.append('vary', 'origin');
  return r;
}

function preflight(request, env) {
  const origin = allowedOrigin(request, env);
  if (!origin) return new Response(null, { status: 403 });
  return new Response(null, {
    status: 204,
    headers: {
      'access-control-allow-origin': origin,
      'access-control-allow-methods': 'GET, OPTIONS',
      'access-control-max-age': '86400',
      vary: 'origin',
    },
  });
}

function kstNow() {
  const d = new Date(Date.now() + 9 * 3600 * 1000);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1 };
}
function kstMonthKey() { const n = kstNow(); return `${n.y}-${n.m}`; }
function shiftMonth({ y, m }, d) { const t = y * 12 + (m - 1) + d; return { y: Math.floor(t / 12), m: (t % 12) + 1 }; }
function monthLabel({ y, m }) { return `${y}-${String(m).padStart(2, '0')}`; }
function usageOf(r) { return +(r.powerUsage ?? r.powerUseage); } // 가이드 문서 표기(powerUseage)도 대응
function round2(v) { return Math.round(v * 100) / 100; }
// 직전 한전 호출로부터 최소 gap(ms)이 지나도록 기다린다.
async function pace(cx, gap) {
  const wait = (cx.lastCall || 0) + gap - Date.now();
  if (wait > 0) await sleep(wait);
  cx.lastCall = Date.now();
}
function parseJson(text) { try { return JSON.parse(text.replace(/^\uFEFF/, '')); } catch { return null; } }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
