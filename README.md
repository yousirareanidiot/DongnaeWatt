# 동네와트

한전 공개 데이터로 우리 집 전기 사용량을 같은 시군구·시도의 가구 평균과 비교하는 분석 사이트입니다.

- 사이트: https://yousirareanidiot.github.io/DongnaeWatt/
- 프록시 서버: https://dongne-watt.dnwatt.workers.dev/api/health
- 만든 사람: 여승민 (배재대학교 IT경영정보학과 2435003) · 빅데이터분석개론 과제

## 프록시 서버

한전 전력데이터 개방포털의 「가구평균 전력사용량 API」를 브라우저 대신 호출해 주는 서버입니다.
Cloudflare Workers에 무료로 올릴 수 있고, 동네와트 웹페이지도 같은 주소에서 함께 서비스합니다.

## 왜 프록시 서버가 필요한가

브라우저에서 한전 API를 바로 부르면 두 가지 문제가 생깁니다.

1. **인증키가 노출됩니다.** 웹페이지 코드는 누구나 볼 수 있어서, 키를 넣으면 그대로 공개됩니다.
2. **브라우저가 요청을 막습니다.** 한전 서버가 다른 사이트에서 오는 요청(CORS)을 허용하지 않습니다.

그래서 중간에 서버를 하나 둡니다. 웹페이지는 같은 주소의 `/api/...`만 부르고, 서버가 비밀 변수에 보관한 키로 한전 API를 대신 호출합니다.

```
[사용자 브라우저] --/api/region?metroCd=11--> [Cloudflare Worker] --apiKey 포함--> [한전 API]
        ^                                        |  12개월치를 모아 정리하고
        └────────── 화면용 JSON / CSV ────────────┘  캐시에 저장(다음 요청은 바로 응답)
```

## 폴더 구성

| 경로 | 내용 |
|---|---|
| `src/index.js` | 프록시 서버(Worker) 코드 |
| `wrangler.toml` | Cloudflare 배포 설정 |
| `web/template.html` | 동네와트 웹페이지 원본 |
| `web/kepco.json` | 미리 받아 둔 한전 데이터(2025.8~2026.7). 서버가 응답하지 않을 때 화면이 이 데이터를 씁니다 |
| `scripts/build-page.mjs` | 위 두 파일을 합쳐 `public/index.html`(Worker용)이나 `docs/index.html`(GitHub Pages용, `--pages`)을 만듭니다 |
| `site.config.json` | GitHub Pages 화면이 부를 Worker 주소(`apiBase`)와 내 도메인(`customDomain`) |
| `docs/` | GitHub Pages에 올릴 폴더 |
| `scripts/local-mock.mjs` | 인증키 없이 내 컴퓨터에서 화면을 확인하는 가짜 서버 |
| `test/worker.test.mjs` | 서버 동작 테스트 |

## 배포하기 (처음 한 번, 약 10분)

**준비물:** [Node.js](https://nodejs.org) 20 이상, [Cloudflare](https://dash.cloudflare.com/sign-up) 무료 계정, 한전 API 인증키

1. 이 폴더에서 터미널을 열고 필요한 도구를 설치합니다.
   ```bash
   npm install
   ```
2. Cloudflare 계정에 로그인합니다. 브라우저 창이 열리면 허용을 누르세요.
   ```bash
   npx wrangler login
   ```
3. 한전 API 인증키를 **비밀 변수**로 등록합니다. 명령을 실행하면 키를 붙여 넣으라는 안내가 나옵니다.
   키는 Cloudflare에 암호화되어 저장되고, 코드나 웹페이지에는 남지 않습니다.
   ```bash
   npx wrangler secret put KEPCO_API_KEY
   ```
4. (권장) 캐시용 KV 저장소를 만듭니다. 출력된 `id`를 `wrangler.toml` 맨 아래 `[[kv_namespaces]]` 부분에 넣고 주석(`#`)을 지우세요.
   ```bash
   npx wrangler kv namespace create CACHE_KV
   ```
   무료 주소(`*.workers.dev`)에서는 Cloudflare의 기본 캐시가 동작하지 않아서, KV가 없으면 매 요청마다 한전 API를 12~26번 호출합니다.
5. 배포합니다.
   ```bash
   npm run deploy
   ```
   끝나면 `https://dongne-watt.<내 계정>.workers.dev` 주소가 출력됩니다. 이 주소가 동네와트 사이트입니다.

## 잘 되는지 확인하기

브라우저 주소창에 아래를 차례로 열어 보세요.

| 주소 | 기대 결과 |
|---|---|
| `/api/health` | `"keyConfigured": true` |
| `/api/region?metroCd=11` | 서울 25개 구의 최근 12개월 데이터(JSON) |
| `/api/region.csv?metroCd=11` | CSV 파일 다운로드 |
| `/` | 동네와트 화면, 하단 "데이터 연결"에 **한전 API 실시간** 표시 |

## GitHub Pages에 화면 올리기 (프록시 서버는 그대로)

화면은 GitHub Pages가, 데이터는 지금 배포된 Worker가 맡습니다. 인증키는 계속 Cloudflare에만 있으므로 GitHub 저장소를 공개해도 키가 드러나지 않습니다.

```
[사용자] → https://아이디.github.io/dongne-watt/   (GitHub Pages: 화면)
              └─ 데이터 요청 → https://dongne-watt.dnwatt.workers.dev/api/...   (Worker: 한전 API 대신 호출)
```

1. **Worker에 Pages 주소 허용하기:** `wrangler.toml`의 `ALLOWED_ORIGINS`에 Pages 주소를 적고 다시 배포합니다.
   ```toml
   ALLOWED_ORIGINS = "https://아이디.github.io"
   ```
   ```powershell
   npm.cmd run deploy
   ```
   주소 뒤의 `/dongne-watt/` 같은 경로는 빼고 도메인까지만 적습니다. 브라우저는 "어느 도메인에서 온 요청인지"만 비교하기 때문입니다.
2. **Pages용 화면 만들기:** `site.config.json`의 `apiBase`가 내 Worker 주소인지 확인하고 실행합니다. `docs` 폴더에 `index.html`이 만들어집니다.
   ```powershell
   npm.cmd run build:pages
   ```
3. **GitHub에 올리기:** github.com에서 새 저장소(예: `dongne-watt`, Public)를 만들고, "uploading an existing file"을 눌러 `docs` 폴더를 통째로 끌어다 놓은 뒤 **Commit changes**를 누릅니다.
4. **Pages 켜기:** 저장소의 **Settings → Pages**에서 Source를 **Deploy from a branch**, Branch를 **main**, 폴더를 **/docs**로 고르고 Save합니다. 1~2분 뒤 `https://아이디.github.io/dongne-watt/`에서 열립니다.
5. **확인:** 화면 하단 "데이터 연결"이 **한전 API 실시간**이면 끝입니다. "저장된 한전 데이터"로 나오면 괄호 안 안내대로 1단계의 허용 주소를 확인하세요.

화면을 고친 뒤에는 2단계를 다시 실행하고, 바뀐 `docs/index.html`만 GitHub에 다시 올리면 됩니다.

### 내 도메인 연결하기 (선택)

`www.example.com` 같은 도메인이 있다면:

1. `site.config.json`의 `customDomain`에 `www.example.com`을 적고 `npm.cmd run build:pages`를 다시 실행합니다(`docs/CNAME` 파일이 생깁니다). 바뀐 `docs` 폴더를 다시 올립니다.
2. 도메인을 산 곳의 DNS 설정에서 `www`를 `CNAME` → `아이디.github.io`로 추가합니다. `www` 없는 주소도 쓰려면 `@`에 `A` 레코드 4개(185.199.108.153, 185.199.109.153, 185.199.110.153, 185.199.111.153)를 추가합니다.
3. GitHub **Settings → Pages**에서 도메인 확인이 끝나면 **Enforce HTTPS**를 켭니다.
4. `wrangler.toml`의 `ALLOWED_ORIGINS`에 `https://www.example.com`을 쉼표로 덧붙이고 `npm.cmd run deploy`를 실행합니다.

## 내 컴퓨터에서 실행하기

- **인증키 없이 화면만 확인:** `npm run mock` 후 http://127.0.0.1:8787 접속. 가짜 한전 API가 저장된 데이터를 돌려줍니다.
- **실제 한전 API로 확인:** `.dev.vars.example`을 `.dev.vars`로 복사해 키를 적고 `npm run dev`.
- **테스트:** `npm test`

## API 명세

모든 요청은 `GET`입니다. 시도 코드: 11 서울, 26 부산, 27 대구, 28 인천, 30 대전, 31 울산, 36 세종, 41 경기, 43 충북, 44 충남, 47 경북, 48 경남, 50 제주, 51 강원, 52 전북, 12 전남광주통합특별시

| 경로 | 설명 |
|---|---|
| `/api/health` | 서버 상태, 인증키 설정 여부, 캐시 방식 |
| `/api/region?metroCd=11` | 가장 최근 공개월부터 거꾸로 12개월의 시군구별 가구 수·평균 사용량·평균 요금 |
| `/api/region.csv?metroCd=11` | 위 데이터를 엑셀용 CSV(UTF-8 BOM)로 다운로드 |
| `/api/probe?metroCd=11` | 최근 6개월에 대해 한전 API를 캐시 없이 직접 불러 달마다 응답 상태를 보여줌 (점검용) |
| `/api/house-avg?year=2026&month=07&metroCd=11[&cityCd=680]` | 한전 API 원본 응답 그대로 (확인용) |

`/api/region` 응답 예시:
```json
{
  "metroCd": "11", "metro": "서울특별시",
  "months": ["2025-08", "...", "2026-07"], "latest": "2026-07", "missingMonths": [],
  "cities": { "관악구": { "h": 307801, "u": [286.82, "...", 214.9], "b": [43145, "...", 30020] } },
  "fetchedAt": "2026-11-05T02:00:00.000Z"
}
```
`h`는 최근 달의 가구 수, `u`는 월별 가구 평균 사용량(kWh), `b`는 월별 가구 평균 요금(원)입니다. 응답이 없던 달은 `null`이고 `missingMonths`에 적힙니다.

## 서버가 처리하는 것

- **최근 공개월 찾기:** 한전 데이터는 1~2개월 늦게 공개되므로, 지난달부터 최대 6개월 거슬러 올라가며 데이터가 있는 달을 찾습니다.
- **행정구역 개편:** 전남광주통합특별시(12)는 2026년 6월 이전 달을 옛 코드(광주 29, 전남 46)로 조회해 합칩니다. 가구 수 1,000호 미만인 행은 제외합니다.
- **재시도:** 한전 API가 가끔 401·5xx를 돌려줘서 최대 3번까지 다시 시도합니다.
- **캐시:** 지난 달 데이터는 하루, 아직 공개되지 않은 달은 3시간, 화면용 묶음은 6시간 저장합니다. 캐시 키에는 인증키가 들어가지 않습니다.

## 사용자 데이터 다운로드

화면의 "결과 내려받기"에서 세 가지 파일을 받을 수 있습니다.

| 버튼 | 내용 | 만드는 곳 |
|---|---|---|
| 내 결과 CSV | 입력값, 지역 평균과의 비교, 12개월 추이(우리 집 추정 포함), 누진 구간, 절약 팁 | 브라우저 |
| 내 결과 JSON | 위와 같은 내용을 다른 프로그램에서 쓰기 좋은 형태로 | 브라우저 |
| 지역 데이터 CSV | 선택한 시도의 시군구별 12개월 한전 데이터 | 서버(`/api/region.csv`) |

사용자가 입력한 사용량과 가구 정보는 **서버로 보내지 않습니다.** 파일은 브라우저 안에서 만들어져 바로 저장됩니다.

## 비용과 한도 (Cloudflare 무료 요금제 기준)

- 하루 요청 10만 건까지 무료입니다. 과제나 시연 용도로는 충분합니다.
- 요청 한 번에 외부 호출이 50회로 제한됩니다. 이 서버는 시도 하나를 모을 때 많아야 26회 정도 호출합니다.
- KV는 하루 쓰기 1,000회, 읽기 10만 회까지 무료입니다.

## 문제가 생기면

| 증상 | 해결 |
|---|---|
| `/api/health`에서 `keyConfigured: false` | 3단계 `wrangler secret put KEPCO_API_KEY`를 다시 실행 |
| `502 ... 한전 API 응답 401` | 인증키가 틀렸거나 일시적인 오류입니다. 키를 확인하고 잠시 뒤 다시 시도 |
| 화면에 "저장된 한전 데이터 · 2026년 7월"로 표시 | 서버에서 최신 데이터를 받지 못한 상태입니다. 화면 하단 괄호 안에 원인이 나옵니다. `/api/probe?metroCd=11`을 열어 달마다 한전 응답을 확인하세요 |
| `/api/probe`에서 모든 달이 `403`이거나 시간 초과 | 한전 서버가 Cloudflare에서 오는 요청을 막고 있는 경우입니다. 국내 서버에서 프록시를 실행해야 합니다 |
| `/api/probe`에서 최근 달은 `rows: 0`, 7월만 `rows`가 있음 | 서버는 정상이고, 한전이 8월 이후 데이터를 아직 공개하지 않은 상태입니다 |
| `/api/probe`에서 `503`이나 "응답이 없음"이 나옴 | 한전 서버 점검·장애입니다. 서버는 바로 포기하고, KV가 연결돼 있으면 마지막으로 받아 둔 데이터를 대신 보여줍니다. 한전이 복구되면 자동으로 최신 데이터로 돌아옵니다 |
| `/api/health`에서 `"cache": "cache-api"` | KV가 연결되지 않은 상태입니다. `wrangler.toml` 맨 아래 KV 부분을 채우고 다시 배포하세요 |
| 다른 사이트에서 API를 부르고 싶음 | `wrangler.toml`의 `ALLOWED_ORIGINS`에 그 사이트 주소를 적고 다시 배포 |

## 보안 메모

- 인증키를 코드, `wrangler.toml`, 깃 저장소에 적지 마세요. `.dev.vars`는 `.gitignore`에 들어 있습니다.
- 인증키가 채팅이나 문서에 노출된 적이 있다면 개방포털에서 재발급한 뒤 새 키로 등록하세요.
