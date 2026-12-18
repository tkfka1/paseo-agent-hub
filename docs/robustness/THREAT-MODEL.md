# 위협 모델 (STRIDE)

범위: Paseo Agent Hub 자체 호스팅 단일 노드(허브 서버 + 브라우저 UI + 저장소 + Paseo 데몬 연결 + 백업/푸시).
작성일: 2026-12-17

## 자산

1. **접근 토큰·세션·계정**: `HUB_TOKEN`(사실상 root 권한), scrypt 비밀번호 해시, 서명된 세션 쿠키, 패스키 공개키.
2. **원격 제어 권한**: Paseo 데몬 비밀번호/페어링 링크, 에이전트 프롬프트·권한 승인·터미널 입력.
3. **데이터**: 호스트/보드/메모/기록/위키/자동화/Auto-approve 규칙, 대화 타임라인, 업로드 파일/미리보기, 백업(S3 포함).
4. **로컬 자원**: 허브 데이터 디렉터리, 에이전트 작업 폴더 파일, 호스트에서 실행되는 도구 설치/프로브 명령.

## 행위자와 신뢰 경계

- **비인증 외부 클라이언트** → 허브 HTTP/WebSocket. `/api/*`는 세션 쿠키 또는 Bearer 토큰이 필요하다. 공개 예외는 로그인/세션·버전 엔드포인트(`/api/session`, `/api/login`, `/api/logout`, `/api/version`, `/api/passkeys/login/options`, `/api/passkeys/login`)와 정적 UI, liveness/readiness(`/healthz`, `/readyz`)뿐이며 `/api/metrics`는 인증 대상이다. 비밀번호·토큰·패스키 로그인 시도는 IP당 10회/분 제한된다(프로세스 메모리 기반).
- **인증된 사용자 브라우저** → 허브 API/WS. 토큰 소지자는 모든 호스트의 에이전트·터미널을 제어할 수 있음(문서화된 설계).
- **허브** → Paseo 데몬. 데몬은 신뢰 경계 밖의 원격 프로세스이며 임의의 에이전트 제목/대화/파일/권한 요청을 보낼 수 있음.
- **허브** → 저장소(파일/SQL/Redis/S3). `HUB_ENCRYPTION_KEY`가 있으면 저장 문서는 AES-256-GCM으로 봉인.
- **에이전트/모델 출력** → UI 렌더링. 이미지/링크/코드 블록은 신뢰하지 않는 입력으로 취급.

## STRIDE별 점검표

| 영역 | 위협 (STRIDE) | 현재 통제 | 증거/코드 | 잔여 위험·후속 |
|---|---|---|---|---|
| 로그인/토큰 | **S**poofing: 토큰·비밀번호 추측 | 상수 시간 비교, scrypt, 비밀번호·토큰·패스키 로그인 IP당 10회/분 제한, 16자 이상 토큰 강제 | `server/auth.ts`, `server/routes/auth.ts`, `test/auth.test.ts`, `test/http-hooks.test.ts` | 제한기는 프로세스 메모리라 재시작 시 초기화. 인터넷 노출 시 VPN/인증 프록시 권장 |
| 세션 쿠키 | **S**poofing / **T**ampering: 쿠키 위조·재사용 | HMAC 서명, 만료, 계정 epoch/로그아웃 epoch 무효화, 기기별 폐기, HttpOnly/SameSite=Lax, HTTPS 요청 시에만 Secure(`HUB_TRUST_PROXY`로 프록시 프로토콜 신뢰) | `TokenAuth.checkSession/issueSession`, `server/routes/auth.ts`, `test/auth.test.ts` | 토큰·계정·세션(`sessions`)·패스키는 백업에 포함되지 않음. 새 환경 복원 시 새 토큰/로그인/계정/패스키 설정 필요 |
| 쿠키 파싱 | **D**oS: 잘못된 퍼센트 인코딩 쿠키로 예외 유발 | `readCookie`가 `decodeURIComponent`의 `URIError`만 원문 반환으로 완화; HTTP 수준에서 비정상 쿠키도 401(500 아님)로 처리 (**3단계 수정**) | `server/auth.ts`, `test/auth.test.ts`, `test/http-hooks.test.ts` | — |
| 패스키 | **S**poofing: 피싱·다른 origin | `HUB_PUBLIC_URL`의 RP ID/origin 고정, 챌린지 1회용·5분 TTL, UV 필수, 카운터 증가, options/login 모두 로그인 제한 공유 | `server/passkeys.ts`, `server/routes/auth.ts`, `test/auth.test.ts`, `test/http-hooks.test.ts` | 멀티 인스턴스 환경에서는 챌린지가 프로세스 메모리라 공유되지 않음(단일 노드 전제) |
| CSRF / 교차 출처 | **S**poofing: 교차 사이트 요청·WebSocket 하이재킹 | 세션 쿠키 SameSite=Lax, JSON API는 `application/json`/octet-stream 중심, CORS 미허용, `/api/backup/restore`는 `text/plain`(암호화 백업 문자열용) 또는 JSON을 받음, **모든 HTTP 요청과 WS 업그레이드에서 Origin 검증**: http/https origin-only(경로·쿼리·해시·자격증명·공백·빈 값·배열/다중 값 거부) 정규화 후 신뢰 프록시 기반 `request.protocol`+`request.host` 또는 `HUB_PUBLIC_URL` 단일 origin과 비교, 불일치 403 `bad_origin`+`Cache-Control: no-store`, CORS 헤더 없음. XFH/XFP는 `HUB_TRUST_PROXY` 신뢰 피어의 마지막 comma 항목만 사용(빈 XFH는 Host 폴백), `HUB_PUBLIC_URL`은 시작 시 검증·정규화(무효 시 fail-fast), WebSocket 거부는 인증 전이며 raw 업그레이드 소켓 정리 | `server/origin.ts`, `server/index.ts`, `server/routes/auth.ts`, `server/routes/backup.ts`, `server/http.ts`, `test/origin.test.ts`, `test/origin-integration.test.ts`, `test/http-hooks.test.ts`, `test/index-lifecycle.test.ts` | Origin 헤더가 없는 스크립트 요청(특히 쿠키 인증 상태 변경 요청)은 허용되어 SameSite=Lax와 인증에 의존하며 별도 CSRF 토큰/Referer 강제 없음. 단일 public origin만 지원(와일드카드·다중 origin 없음). `HUB_PUBLIC_URL` 없으면 요청 Host(포트 포함)를 기준으로 하므로 리버스 프록시가 Host를 보존하거나 public URL을 설정해야 하며, 프록시가 포트를 바꾸거나 XFH/XFP를 표준(last-entry)과 다르게 전달하면 정상 요청도 403 또는 잘못된 origin 판정 가능. `HUB_TRUST_PROXY`를 과도하게 넓히면 미신뢰 클라이언트의 XFH/XFP 스푸핑으로 scheme/host가 바뀔 수 있고, 너무 좁히면 HTTPS/실제 Host 불일치로 정상 요청이 403이 될 수 있음. 포트·스킴·대소문자·IDN·IPv6·후행 점은 정규화되지만 non-default 포트/스킴 불일치는 의도적으로 거부됨 |
| Auto-approve | **E**levation: 셸 체이닝·리다이렉션으로 규칙 우회 | 셸 규칙은 접두어 필수, 세미콜론·`&`·파이프·백틱·`$`·`>`·`<`·`^`·`%`·`!`·백슬래시·괄호·중괄호와 제어 문자·유니코드 줄 구분자·`..` 경로 구간 포함 명령 거부, 단어/`/` 경계 검사, 도구/종류 스코프, 계획·질문·모드 변경은 대상 아님 | `shared/autoApprovePolicy.ts`, `server/autoapprove.ts`, `test/autoapprove.property.test.ts`, `test/autoapprove-rules.test.ts` | 규칙은 사용자가 의도적으로 추가한 넓은 접두어(예: `npm`)까지 허용함. 기본 비활성·감사 로그 200개 유지 |
| 파일 API | **I**nfo disclosure / **T**ampering: 경로 traversal | `..` 세그먼트·절대/드라이브 경로 거부, 허브는 에이전트 폴더 기준으로만 읽음, raw는 이미지/PDF 외 첨부 다운로드, `nosniff`, PDF CSP | `server/routes/files.ts`, `server/hostOps.ts` (`readAgentFile`) | 인증된 사용자는 에이전트가 볼 수 있는 파일을 볼 수 있음(의도된 권한) |
| 파일 렌더링 | **S**cript injection: SVG/HTML XSS | HTML/SVG 등은 다운로드, 기본 CSP `default-src 'self'`, `frame-ancestors 'none'`, 이미지 inline 허용 목록. PDF 뷰는 자체 CSP와 `X-Frame-Options: SAMEORIGIN`을 유지하면서도 공통 보안 헤더와 `x-request-id`를 받음 | `server/http.ts`, `server/routes/files.ts`, `test/http-hooks.test.ts` | Markdown/이미지 렌더러 변경 시 CSP 회귀 테스트 필요 |
| 업로드 | **D**oS / **T**ampering: 대용량·부분 업로드·악성 파일명 | 90MB 제한(알려진 초과 길이는 읽기 전 413), 컨테이너 메모리 여유 검사(알려진 길이 503, 청크는 증가 중 검사), 동시 2개 슬롯을 content-type 파서에서 **본문 버퍼링 전에 예약**하고 초과 동시 느린 요청은 읽지 않고 429, 슬롯은 파서 오류/중단 또는 라우트 finally에서 정확히 1회 반환, content-length/실제 길이 불일치·스트림 오류 400, `safeFileName`/`safeMime`, 업로드 id 바인딩, 모든 결과를 경계 라벨 메트릭으로 정확히 1회 계측 | `server/routes/uploads.ts`, `server/uploads.ts`, `test/uploads.test.ts` | 메모리 버퍼 방식이라 두 개의 90MB 업로드가 동시에 진행되면 큰 메모리를 쓸 수 있어 503/429로 거절. 허용 길이 초과 청크도 413 |
| 터미널/도구 설치 | **E**levation: 허브를 통한 호스트 명령 실행 | 인증된 사용자만, 도구 명령은 서버 고정 목록(브라우저는 id만 전송). 설치/업데이트 전 확인 대화상자는 UI 안전장치 | `server/tools.ts`, `server/routes/tools.ts`, `server/hostOps.ts` | 확인 대화상자는 서버 강제가 아니므로 인증된 토큰/클라이언트는 API를 직접 호출해 설치를 시작할 수 있음. 토큰은 root 비밀번호로 취급해야 함 |
| 호스트 연결 | **S**poofing / **I**nfo disclosure: 데몬 비밀번호·페어링 | 비밀번호는 서버에만 보관, 브라우저로 전송 안 함, 선택적 `HUB_ENCRYPTION_KEY` 봉인, 추가 시 연결 검증 | `server/hosts.ts`, `server/store.ts`, `server/storage.ts` | 키 미설정 시 저장소 평문. 백업 파일에도 비밀번호 포함 가능 |
| 백업 | **I**nfo disclosure / **T**ampering / **D**oS | 다운로드 백업은 평문 경고, 예약 백업은 키 설정 시 `.enc`, 정렬된 데이터 기준 무키 SHA-256 체크섬(우발적 손상·단순 편집 탐지용 선택 필드, 구버전은 체크섬 없이 형식 검증 후 허용), 봉투·전체 키 구조 검증, 실패 시 이전 값 스냅샷 역순 롤백(신규 키 삭제, `committed: true` 쓰기 포함, 롤백 실패 구조화 보고), 토큰·계정·세션·패스키·썸네일/파일 메타·감사 로그는 백업 제외, 복원 API에도 교차 출처 Origin 검증 적용(불일치 403 `bad_origin`, 인증 전) | `server/backup.ts`, `server/routes/backup.ts`, `server/origin.ts`, `test/backup-drill.test.ts`, `test/backup-integrity.test.ts`, `test/backup-audit.test.ts`, `test/origin.test.ts`, `test/origin-integration.test.ts` | 키 분실 시 복호화 불가. 백업 파일 보관 권한·수명 관리 필요. 복원 API는 `text/plain` 허용 및 별도 CSRF 토큰이 없고 Origin 헤더가 없는 요청은 SameSite=Lax 세션 쿠키/인증 헤더에 의존하는 잔여 위험이 있음. 체크섬은 무키 선택 필드라 제거/재계산으로 우회 가능하고 `createdAt`/`format`/`version` 메타데이터·최신성 미보호, 체크섬 없는 레거시는 무결성 미검증. 복원은 실행 중 서비스 쓰기와 원자적이지 않아 동시 쓰기와 경합 가능 |
| 관측성 | **R**epudiation / **I**nfo disclosure | 구조화 로그, 인증 없는 `/healthz` liveness(저장소 종류 등 요약)와 일반 코드만 반환하는 `/readyz`(bounded timeout, `Cache-Control: no-store`), 인증 보호 `/api/metrics`, 호스트/라우트 패턴/결과 라벨 카디널리티 제한, 호스트 제거·조정 시 시리즈 삭제, 검증된 인바운드 또는 UUID `x-request-id` | `server/health.ts`, `server/metrics.ts`, `server/hostMetrics.ts`, `server/http.ts`, `server/routes/metrics.ts`, `test/metrics.test.ts`, `test/http-hooks.test.ts` | HTTP 메트릭은 완료된 응답만 집계(중단 요청 미포함, 미매칭 라우트는 `unmatched`). 감사 추적은 아래 감사 행 참고. Docker `HEALTHCHECK`는 `/healthz` liveness이며 `/readyz`는 별도 오케스트레이터/로드밸런서용 |
| 감사 | **R**epudiation / **I**nfo disclosure / **D**oS | `server/audit.ts`: 로그인·계정/패스키·실제 세션 폐기만 하는 로그아웃·호스트·Auto-approve 규칙/승인/최종 실패·수동/예약 백업·복원 성공/실패·컨트롤러/직접 권한 응답·도구 작업을 최근 1000개 기록. 로드 시 항목 검증(불량/비배열 경고 후 제외, 최신 상한), 키 이름+값 패턴(URL/DSN/Bearer/key=value/토큰 형태) 마스킹, 안전한 객체 생성·정규화, `record()` 예외 격리로 요청/로그 저장 흐름 비차단. actor는 실제 인증된 자격(Bearer 검증 또는 세션)에서 도출하고 대소문자/헤더 배열을 일관 처리. 공개 `/api/logout`은 실제 세션 폐기 시에만 감사해 무인증 플러딩 방지. `/api/audit`는 인증 필요·`Cache-Control: no-store`·복사본 반환 | `server/audit.ts`, `server/auth.ts`, `server/routes/auth.ts`, `server/routes/audit.ts`, `test/audit.test.ts`, `test/audit-flows.test.ts`, `test/backup-audit.test.ts`, `test/robustness-assets.test.ts`, `test/auth.test.ts`, `test/http-hooks.test.ts` | 300ms 디바운스 중 급작스러운 종료 시 최신 항목 유실 가능, 저장 실패 후 자동 재시도 타이머 없음(다음 기록/flush 재시도), 감사 로그는 백업 제외(복원 시 현재 로그 유지)·`copy-storage` 포함, 외부 변조 방지/불변 보관·페이지네이션 없음, IP 원문 저장(신뢰 프록시 설정 필요) |
| 프롬프트/에이전트 출력 | **T**ampering / 사회공학: 악성 링크·`hub` 요청 | 이미지·외부 링크는 허브가 프록시하지 않고 링크로 표시, `hub` 블록 실행은 사용자 확인/자동화 규칙에 따름 | `web/`, `server/controller.ts`, `server/automation.ts` | 확인 단계는 UI 경계이며, 인증된 클라이언트가 API를 직접 호출하는 것까지 서버가 막지 않음. 에이전트가 생성한 텍스트는 신뢰하지 않는 콘텐츠로 취급해야 함 |

## 3단계에서 반영한 보안 수정

- `server/auth.ts`: 비정상 쿠키 값(`%E0%A4%A` 등)의 `decodeURIComponent` `URIError`만 원문으로 반환하도록 좁혀 요청을 500으로 만들지 않는다. `test/auth.test.ts`의 단위 테스트와 `test/http-hooks.test.ts`의 HTTP 401 회귀 테스트로 확인한다.
- `server/routes/auth.ts`: `/api/passkeys/login`도 기존 로그인 제한을 공유한다.
- `/api/metrics`는 `/api/*` 인증 훅 뒤에 있고 `PUBLIC_API`에 포함되지 않는다. 인증 없는 요청은 401, Bearer 토큰/세션 쿠키는 200이며 `test/metrics.test.ts`·`test/http-hooks.test.ts`에서 검증한다. Prometheus 스크рей프에는 `authorization: Bearer <HUB_TOKEN>`을 사용한다.
- `server/metrics.ts`·`server/hostMetrics.ts`: Prometheus 라벨 이스케이프/복사/빈 값 구분, 히스토그램 경계 검증, 시리즈 삭제를 추가하고 호스트 제거/복원 시 온라인·드롭 시리즈를 정리한다.
- `server/routes/uploads.ts`: 업로드 슬롯을 파서에서 본문 버퍼링 전에 예약하고 파서 거부/중단 및 라우트 finally에서 정확히 1회 반환하며, 모든 성공/거부/중단 결과를 경계 라벨로 1회 계측한다.
- `server/http.ts`: 기본 응답뿐 아니라 자체 CSP를 쓰는 PDF 응답에도 `x-request-id`·비-CSP 보안 헤더를 적용하고, 인바운드 `x-request-id`는 안전한 문자/길이만 받아들이며 아니면 UUID를 생성한다.

## 잔여 위험과 다음 조치

- 의존성 중간 위험도 7건은 `docs/robustness/README.md`에 기록(고위험/치명 0). `npm audit`·OSV 야간 스캔으로 추적.
- 로그인 제한/챌린지 저장이 프로세스 메모리 기반이므로 다중 인스턴스 배포 시 외부 저장소(Redis 등)로 이전 필요.
- 정기 ZAP baseline DAST는 `.github/workflows/dast.yml`(수동/주간)로 실행하고 결과 리포트를 확인한다. 이 스캔은 **인증 없는 공개 UI 기준선**만 대상으로 하며 `/api/*` 인증 영역은 세션 없이 스캔하지 않는다. 경고도 작업 실패(exit 2)로 처리하도록 `-I`를 제거했고, 특정 경고를 허용하려면 고정된 ZAP 설정 파일로 명시적으로 분류해야 한다.
- UI 확인 대화상자의 서버 강제, 새 환경 복원 시 토큰/계정/패스키 재설정 안내는 후속 개선 후보.
- 백업 체크섬은 무키 SHA-256 선택 필드라 제거/재계산에는 취약하고 봉투 메타데이터(`createdAt`/`format`/`version`)·최신성·체크섬 없는 레거시는 보호하지 않는다. 키 기반 HMAC/서명·버전 2 무결성과 복원 중 실시간 쓰기 일시 중지/조정은 후속 개선 후보다.
