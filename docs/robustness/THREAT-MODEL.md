# 위협 모델 (STRIDE)

범위: Paseo Agent Hub 자체 호스팅 단일 노드(허브 서버 + 브라우저 UI + 저장소 + Paseo 데몬 연결 + 백업/푸시).
작성일: 2026-12-17

## 자산

1. **접근 토큰·세션·계정**: `HUB_TOKEN`(사실상 root 권한), scrypt 비밀번호 해시, 서명된 세션 쿠키, 패스키 공개키.
2. **원격 제어 권한**: Paseo 데몬 비밀번호/페어링 링크, 에이전트 프롬프트·권한 승인·터미널 입력.
3. **데이터**: 호스트/보드/메모/기록/위키/자동화/Auto-approve 규칙, 대화 타임라인, 업로드 파일/미리보기, 백업(S3 포함).
4. **로컬 자원**: 허브 데이터 디렉터리, 에이전트 작업 폴더 파일, 호스트에서 실행되는 도구 설치/프로브 명령.

## 행위자와 신뢰 경계

- **비인증 외부 클라이언트** → 허브 HTTP/WebSocket. `/api/*`는 세션 쿠키 또는 Bearer 토큰이 필요하며 로그인은 IP당 10회/분 제한.
- **인증된 사용자 브라우저** → 허브 API/WS. 토큰 소지자는 모든 호스트의 에이전트·터미널을 제어할 수 있음(문서화된 설계).
- **허브** → Paseo 데몬. 데몬은 신뢰 경계 밖의 원격 프로세스이며 임의의 에이전트 제목/대화/파일/권한 요청을 보낼 수 있음.
- **허브** → 저장소(파일/SQL/Redis/S3). `HUB_ENCRYPTION_KEY`가 있으면 저장 문서는 AES-256-GCM으로 봉인.
- **에이전트/모델 출력** → UI 렌더링. 이미지/링크/코드 블록은 신뢰하지 않는 입력으로 취급.

## STRIDE별 점검표

| 영역 | 위협 (STRIDE) | 현재 통제 | 증거/코드 | 잔여 위험·후속 |
|---|---|---|---|---|
| 로그인/토큰 | **S**poofing: 토큰·비밀번호 추측 | 상수 시간 비교, scrypt, IP당 10회/분 제한, 16자 이상 토큰 강제 | `server/auth.ts`, `test/auth.test.ts` | 제한기는 프로세스 메모리라 재시작 시 초기화. 인터넷 노출 시 VPN/인증 프록시 권장 |
| 세션 쿠키 | **S**poofing / **T**ampering: 쿠키 위조·재사용 | HMAC 서명, 만료, 계정 epoch/로그아웃 epoch 무효화, 기기별 폐기, HttpOnly/SameSite/Secure | `TokenAuth.checkSession/issueSession`, `server/routes/auth.ts`, `test/auth.test.ts` | 세션 저장 key `sessions`는 백업에 포함되나 만료·epoch 검사됨 |
| 쿠키 파싱 | **D**oS: 잘못된 퍼센트 인코딩 쿠키로 예외 유발 | `readCookie`의 `decodeURIComponent` 실패를 원문 반환으로 완화 (**3단계 수정**) | `server/auth.ts`, `test/auth.test.ts` | — |
| 패스키 | **S**poofing: 피싱·다른 origin | `HUB_PUBLIC_URL`의 RP ID/origin 고정, 챌린지 1회용·5분 TTL, UV 필수, 카운터 증가 | `server/passkeys.ts`, `test/auth.test.ts` | 멀티 인스턴스 환경에서는 챌린지가 프로세스 메모리라 공유되지 않음(단일 노드 전제) |
| CSRF / 교차 출처 | **S**poofing: 교차 사이트 요청·WebSocket 하이재킹 | 세션 쿠키 SameSite=Lax, JSON API는 `application/json`/octet-stream 중심, CORS 미허용, **모든 HTTP 요청과 WS 업그레이드에서 Origin 검증**(불일치 403; `HUB_PUBLIC_URL` 있으면 그 origin만 허용) | `server/origin.ts`, `server/index.ts`, `test/origin.test.ts` | Origin 헤더가 없는 스크립트 요청은 토큰 인증에 맡김. 리버스 프록시가 Host/X-Forwarded-Host를 보존하지 않으면 `HUB_PUBLIC_URL` 설정 필요 |
| Auto-approve | **E**levation: 셸 체이닝·리다이렉션으로 규칙 우회 | 셸 규칙은 접두어 필수, `; & \| $ > < \` \\ () {}` 포함 명령 거부, 단어/`/` 경계 검사, 도구/종류 스코프, 계획·질문·모드 변경은 대상 아님 | `server/autoapprove.ts`, `test/autoapprove.property.test.ts`, `test/autoapprove-rules.test.ts` | 규칙은 사용자가 의도적으로 추가한 넓은 접두어(예: `npm`)까지 허용함. 기본 비활성·감사 로그 200개 유지 |
| 파일 API | **I**nfo disclosure / **T**ampering: 경로 traversal | `..` 세그먼트·절대/드라이브 경로 거부, 허브는 에이전트 폴더 기준으로만 읽음, raw는 이미지/PDF 외 첨부 다운로드, `nosniff`, PDF CSP | `server/routes/files.ts`, `server/hostOps.ts` (`readAgentFile`) | 인증된 사용자는 에이전트가 볼 수 있는 파일을 볼 수 있음(의도된 권한) |
| 파일 렌더링 | **S**cript injection: SVG/HTML XSS | HTML/SVG 등은 다운로드, CSP `default-src 'self'`, `frame-ancestors 'none'`, 이미지 inline 허용 목록 | `server/index.ts`, `server/routes/files.ts` | Markdown/이미지 렌더러 변경 시 CSP 회귀 테스트 필요 |
| 업로드 | **D**oS / **T**ampering: 대용량·부분 업로드·악성 파일명 | 90MB 제한과 메모리 여유 검사, 동시 2개 제한(429), content-length/실제 길이 불일치 400, 스트림 오류 400, `safeFileName`/`safeMime`, 업로드 id 바인딩 | `server/routes/uploads.ts`, `server/uploads.ts`, `test/uploads.test.ts` | 메모리 버퍼 방식이라 초대용량 동시 요청은 429/503으로 거절 |
| 터미널/도구 설치 | **E**levation: 허브를 통한 호스트 명령 실행 | 인증된 사용자만, 도구 명령은 서버 고정 목록(브라우저는 id만 전송), 설치 전 확인 대화상자 | `server/tools.ts`, `server/routes/tools.ts`, `server/hostOps.ts` | 토큰은 root 비밀번호로 취급해야 함 |
| 호스트 연결 | **S**poofing / **I**nfo disclosure: 데몬 비밀번호·페어링 | 비밀번호는 서버에만 보관, 브라우저로 전송 안 함, 선택적 `HUB_ENCRYPTION_KEY` 봉인, 추가 시 연결 검증 | `server/hosts.ts`, `server/store.ts`, `server/storage.ts` | 키 미설정 시 저장소 평문. 백업 파일에도 비밀번호 포함 가능 |
| 백업 | **I**nfo disclosure / **T**ampering / **D**oS | 다운로드 백업은 평문 경고, 예약 백업은 키 설정 시 `.enc`, SHA-256 체크섬으로 무결성 검증(구버전 백업은 체크섬 없이 허용), 복원 전 형식 검증, 실패 시 기존 키 롤백, 토큰/계정/패스키는 백업 제외 | `server/backup.ts`, `test/backup-drill.test.ts`, `test/backup-integrity.test.ts` | 키 분실 시 복호화 불가. 백업에 없던 키가 중간 실패로 일부 남을 수 있음(기존 키는 롤백). 백업 파일 보관 권한·수명 관리 필요 |
| 관측성 | **R**epudiation / **I**nfo disclosure | 구조화 로그, `/healthz`·`/readyz`, `/api/metrics`는 인증 필요, 메트릭 라벨은 호스트/라우트 패턴으로 제한 | `server/health.ts`, `server/metrics.ts`, `server/routes/metrics.ts`, `test/metrics.test.ts` | 감사 추적은 아래 감사 행 참고. 장기 보존은 외부 로그 수집 필요 |
| 감사 | **R**epudiation / **I**nfo disclosure | `server/audit.ts`: 로그인·계정/패스키·세션·호스트·Auto-approve·백업·권한 응답·도구 작업을 최근 1000개 기록, 민감 키 제거·문자열 절단, `/api/audit`는 인증 필요, 저장 실패는 서비스 영향 없음 | `server/audit.ts`, `server/routes/audit.ts`, `test/audit.test.ts` | 감사 로그는 백업 대상에서 제외(복원 시 현재 로그 유지). 장기 보존이 필요하면 외부 로그 수집 연동 |
| 프롬프트/에이전트 출력 | **T**ampering / 사회공학: 악성 링크·`hub` 요청 | 이미지·외부 링크는 허브가 프록시하지 않고 링크로 표시, `hub` 블록 실행은 사용자 확인/자동화 규칙에 따름, 위험 작업은 실행 확인 | `web/`, `server/controller.ts`, `server/automation.ts` | 에이전트가 생성한 텍스트는 신뢰하지 않는 콘텐츠로 취급해야 함 |

## 3단계에서 반영한 보안 수정

- `server/auth.ts`: 비정상 쿠키 값(`%E0%A4%A` 등)이 `decodeURIComponent`에서 예외를 던져 요청을 500으로 만들지 않도록 원문 반환. `test/auth.test.ts`에 회귀 테스트 추가.
- `/api/metrics`는 `/api/*` 인증 훅 뒤에 있어 Bearer 토큰/세션 없이 접근 불가. Prometheus 스크рей프에는 `authorization: Bearer <HUB_TOKEN>`을 사용한다.

## 잔여 위험과 다음 조치

- 의존성 중간 위험도 7건은 `docs/robustness/README.md`에 기록(고위험/치명 0). `npm audit`·OSV 야간 스캔으로 추적.
- 로그인 제한/챌린지 저장이 프로세스 메모리 기반이므로 다중 인스턴스 배포 시 외부 저장소(Redis 등)로 이전 필요.
- 정기 ZAP baseline DAST는 `.github/workflows/dast.yml`(수동/주간)로 실행하고 결과 리포트를 확인한다.
