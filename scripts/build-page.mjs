// web/template.html에 web/kepco.json(미리 받아 둔 데이터)을 넣어 웹페이지를 만든다.
// 프록시 서버가 응답하지 않을 때 화면이 이 데이터로 동작한다.
//
//   node scripts/build-page.mjs           → public/index.html  (Cloudflare Worker가 같은 주소에서 서비스)
//   node scripts/build-page.mjs --pages   → docs/index.html    (GitHub Pages용, site.config.json의 apiBase를 부름)
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const pages = process.argv.includes('--pages');
const tpl = readFileSync(new URL('web/template.html', root), 'utf8');
const data = readFileSync(new URL('web/kepco.json', root), 'utf8');
if (data.includes('</')) throw new Error('kepco.json에 </ 문자열이 있어 HTML에 넣을 수 없어요.');

let apiMeta = '';
let customDomain = '';
if (pages) {
  const cfg = JSON.parse(readFileSync(new URL('site.config.json', root), 'utf8'));
  const api = String(cfg.apiBase || '').trim();
  if (!/^https:\/\/[^/]+\/.*api$/.test(api)) throw new Error('site.config.json의 apiBase를 https://.../api 형식으로 적어 주세요.');
  apiMeta = `<meta name="dongne-api" content="${api.replace(/"/g, '')}">\n`;
  customDomain = String(cfg.customDomain || '').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
}

const body = tpl.replace('__DATA__', () => data);
const html = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="description" content="우리 집 전기 사용량을 한전 공개 데이터로 동네 가구 평균과 비교해 보세요.">
${apiMeta}<style>[hidden]{display:none!important}</style>
</head>
<body>
${body}
</body>
</html>
`;

const outDir = new URL(pages ? 'docs/' : 'public/', root);
mkdirSync(outDir, { recursive: true });
writeFileSync(new URL('index.html', outDir), html);
if (pages) {
  writeFileSync(new URL('.nojekyll', outDir), '');            // GitHub Pages가 파일을 그대로 서비스하도록
  if (customDomain) writeFileSync(new URL('CNAME', outDir), customDomain + '\n');
  else rmSync(new URL('CNAME', outDir), { force: true });
}
console.log((pages ? 'docs' : 'public') + '/index.html', (html.length / 1024).toFixed(0) + 'KB' + (customDomain ? ` · CNAME ${customDomain}` : ''));
