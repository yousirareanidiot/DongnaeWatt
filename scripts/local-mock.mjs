// 인증키·인터넷 없이 화면을 확인하는 로컬 서버: public/ 웹페이지 + Worker(/api) + 가짜 한전 API(/__mock)를 한 서버에서 띄운다.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import worker from '../src/index.js';

const snap = JSON.parse(readFileSync(new URL('../web/kepco.json', import.meta.url), 'utf8'));
const store = new Map();
globalThis.caches = { default: {
  match: async (r) => (store.has(r.url) ? new Response(store.get(r.url)) : undefined),
  put: async (r, res) => { store.set(r.url, await res.text()); },
} };
export let kepcoCalls = 0;

function mockKepco(u) {
  kepcoCalls++;
  const ym = `${u.searchParams.get('year')}-${u.searchParams.get('month')}`;
  const m = snap.metros[u.searchParams.get('metroCd')];
  const i = snap.months.indexOf(ym);
  if (!m || i < 0) return new Response('not found', { status: 404 });
  const data = Object.entries(m.cities).filter(([, c]) => c.u[i] != null)
    .map(([city, c]) => ({ year: ym.slice(0, 4), month: ym.slice(5), metro: m.name, city, houseCnt: c.h, powerUsage: c.u[i], bill: c.b[i] }));
  return Response.json({ data });
}

const PORT = +process.env.PORT || 8787;
const env = {
  KEPCO_API_KEY: 'k'.repeat(40), KEPCO_BASE: `http://127.0.0.1:${PORT}/__mock`, ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS || '',
  ASSETS: { fetch: async () => new Response(readFileSync(new URL('../public/index.html', import.meta.url)), { headers: { 'content-type': 'text/html; charset=utf-8' } }) },
};
http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const r = url.pathname.startsWith('/__mock') ? mockKepco(url)
    : await worker.fetch(new Request(url, { method: req.method, headers: req.headers }), env, { waitUntil: () => {} });
  res.writeHead(r.status, Object.fromEntries(r.headers));
  res.end(Buffer.from(await r.arrayBuffer()));
}).listen(PORT, () => console.log('listening', PORT));
