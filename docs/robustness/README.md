# 강건성 작업 노트

1단계(빠른 성과) 결과와 앞으로의 순서를 정리한다.

## 1단계에서 한 일

- `docs/robustness/FMEA.md`: 핵심 흐름 12개의 실패 모드·영향·완화·증거 정리.
- `fast-check` 도입:
  - `test/autoapprove.property.test.ts`: 셸 메타문자 우회 불가, 접두어 단어 경계, 비활성/비도구 요청 거부.
  - `test/automation.property.test.ts`: 예약 실행의 시간대·1분 1회·요일/once 규칙.
- `server/autoapprove.ts`: 승인 응답 성공 후 로그 저장이 실패해도 같은 권한 요청을 다시 승인하지 않음(응답 실패일 때만 재시도). `test/autoapprove-failure.test.ts`.
- `server/storage.ts`: 파일 저장 시 호출마다 고유 임시 파일 + fsync + 원자적 rename, 실패 시 임시 파일 정리. 동시 쓰기 테스트 추가.
- 백업 복원 드릴: `test/backup-drill.test.ts`(암호화 백업 → 빈 SQLite로 복원 → 재추출 비교, 손상/다른 키/부분 검증 거부)와 운영용 스크립트 `npm run drill:restore -- <백업 파일>`.
- Stryker mutation testing 설정(`stryker.conf.json`) 및 기준선 `docs/robustness/mutation-baseline.md` (autoapprove 39.46% → 75.10%).
- CI `.github/workflows/ci.yml`: typecheck/test, OSV-Scanner, Semgrep(ERROR만 실패).
- 테스트 누수 정리: `test/hostqueue.test.ts`가 30초 타이머 때문에 테스트 프로세스를 붙잡던 문제 수정(전체 `npm test` 32초 → 약 22초).

## 1단계 확인 명령

```sh
npm run typecheck
npm test
npm run test:mutation          # autoapprove.ts, 약 1~2분
npm run drill:restore -- /path/to/agent-hub-YYYY-MM-DD.json.enc   # HUB_ENCRYPTION_KEY 필요
npm audit --audit-level=high
```

2026-12-17 기준 `npm audit`에는 moderate 7건(직접: `@getpaseo/client`, `@getpaseo/protocol`, `@stryker-mutator/core`의 전이 의존성 포함)이 있으며 high/critical은 없다. `@getpaseo` 수정은 `--force`가 필요한 breaking 변경이라 자동 적용하지 않았다.

## 2단계에서 한 일

- **DB 계약 테스트**: `test/storage-contract.test.ts`가 파일/SQLite와 `HUB_TEST_DATABASE_URLS`의 실제 DB에 같은 계약(누락 키, 유니코드/중첩 JSON, 덮어쓰기, 동시 쓰기, 1MB 이상 큰 값, 재열기 후 유지, 다른 암호 키 거부)을 실행. CI에 PostgreSQL 17 / MySQL 8.4 / MariaDB 11 서비스 컨테이너 잡 추가. 로컬은 Docker 권한 거부로 파일·SQLite 계약만 실행했고, DB 잡은 GitHub Actions에서 검증 대상.
- **데몬 연결/전송 장애**: `test/reconnect-faults.test.ts`. 첫 디렉터리 조회 실패 시 클라이언트를 닫고 1초 백오프로 재시도하도록 `server/hosts.ts` 보강. 전송 실패는 조용히 재전송하지 않고 오류를 그대로 전달하며 SDK 재연결 후 다음 전송이 정상 동작. 업로드 무응답 60초 타임아웃(504) 후 늦게 온 응답이 호스트를 깨지 않는지 검증.
- **큐 복구**: `test/hostqueue-faults.test.ts`. Paseo 큐 편집 중 withdraw/resend가 실패하면 이미 꺼낸 메시지를 원문 그대로 되돌리도록 `server/hostQueue.ts` 수정. 실패한 held 전달은 held에 남아 재시도되고, in-flight 중 중복 전송 방지 검증.
- **업로드 실패 주입**: 호스트 업로드 실패 시 슬롯 반환·레지스트리 미등록, 동시 2개 초과 시 429 busy 후 정상 복구, content-length보다 일찍 끝난 본문 400 거부, 스트림 오류를 400으로 정규화(`server/routes/uploads.ts`).
- **준비 상태/관측**: `/readyz` 추가(`server/health.ts`): 저장소에 작은 읽기를 시도해 실패 시 503과 오류 메시지 반환.
- **부하 테스트 도구**: `scripts/load-test.mjs` + `npm run test:load` (의존성 외부 도구 없이 인증된 `/api/state`와 `/api/ws` ping/pong RTT 측정). 로컬 5초 기준선(동시 HTTP 4, WS 2): HTTP 744건 오류 0, p50 1.6ms / p95 2.5ms / p99 5.9ms, WS 연결 p50 28ms, ping RTT p50 0.7ms / p95 2.1ms.
- **E2E 강건성 검사**: `e2e/robustness.mjs`가 `/readyz`와 WebSocket 강제 종료 후 UI가 "다시 연결하는 중" → "실시간 연결됨"으로 복구되는지 확인. 이 환경에서는 전체 e2e의 테스트용 Paseo 데몬이 503으로 떠서 전체 실행은 못 했고, 같은 검사를 실제 허브+Chromium으로 수동 실행해 통과 확인.
- **Mutation 확장**: Stryker 대상을 `hostQueue.ts`·`stores.ts`까지 늘리고 기준선 갱신(`73.24%`, 571 뮤턴트).

## 2단계 확인 명령

```sh
npm run typecheck
npm test
node --import tsx --test test/storage-contract.test.ts   # DB URL을 주면 실제 DB 계약도 실행
npm run test:load                                        # 실행 중인 허브에 HUB_URL/HUB_TOKEN 지정
npm run test:mutation                                    # 3개 파일, 약 5분
npm run test:e2e                                         # build 후, 전체 화면 회귀
```

## 3단계에서 한 일

- **지표/관측**: 의존성 없이 Prometheus 텍스트를 내보내는 `server/metrics.ts`와 인증 보호 `/api/metrics`(`server/routes/metrics.ts`) 추가. HTTP 요청 수·상태·지연(라우트 패턴 라벨), WebSocket 연결 수, 호스트 온라인/드롭 카운트, 업로드 성공/실패, 프로세스 업타임/메모리를 기록. 응답에 `x-request-id` 헤더 추가.
- **보안 하드닝**: `readCookie`가 깨진 퍼센트 인코딩 쿠키에서 예외를 던지지 않도록 수정(`server/auth.ts`, `test/auth.test.ts`).
- **위협 모델**: `docs/robustness/THREAT-MODEL.md`에 STRIDE 기준 자산·신뢰 경계·통제·잔여 위험 정리.
- **DR 런북**: `docs/robustness/DR-RUNBOOK.md`에 RPO 24시간/RTO 15분 목표, 복원 절차, 드릴 기록, 사후 분석 템플릿 정리.
- **DAST 워크플로**: `.github/workflows/dast.yml` — 수동/주간(월 04:00 KST)으로 임시 허브를 띄우고 OWASP ZAP baseline 스캔 리포트를 아티팩트로 업로드. 로컬 Docker 권한 제약으로 이 환경에서는 실행하지 못했고 GitHub Actions에서 검증 대상.
- **검증**: `/api/metrics` Bearer 인증 동작과 지표 렌더링 단위 테스트 통과, 전체 테스트 통과.

## 4단계에서 한 일

- **soak 테스트**: `scripts/soak-test.mjs` + `npm run test:soak`. `dist-server` 허브를 임시 데이터 디렉터리/포트로 띄워 HTTP `/api/state`와 WebSocket ping/pong 트래픽을 반복하고 `hub_ws_connections`, 힙/RSS, `/proc/<pid>/fd` 증가, SIGTERM 정상 종료를 확인한다. 야간 워크플로에 `soak` 잡(120초) 추가.
  - 로컬 8초 스모크 기준선: HTTP 1508건 오류 0, WS ping/pong 30/30, 종료 후 WS 0, FD 24→26, 힙 +0.3MB, SIGTERM exit 0.
- **복원 드릴 시간 측정**: `drill:restore`가 복원 소요 시간(ms)을 출력하고 DR 런북 드릴 표에 기록.
- **모니터링 가이드**: `docs/robustness/MONITORING.md` — 엔드포인트, 메트릭, Prometheus 스크레이프·알림 규칙 예시, soak/load 명령.

## 5단계에서 한 일

- **영구 감사 로그**: `server/audit.ts` + `/api/audit`(인증 보호, 최신순, limit 1~1000). 로그인 성공/실패·패스키·계정 변경·세션 폐기·호스트 추가/수정/삭제·Auto-approve 규칙/자동 승인/실패·백업 실행/복원·권한 응답·도구 설치/업데이트를 기록. 비밀번호/토큰/연결 문자열 등 민감 키는 저장 전 제거하고 긴 값은 잘라내며, 최근 1000개를 유지하고 300ms 디바운스로 저장(종료 시 flush). 저장 실패는 경고만 남기고 서비스 요청을 깨지 않음.
- **정적 분석 강화**: `.github/workflows/codeql.yml`(JavaScript/TypeScript security-extended, PR/push/주간) 추가.
- **운영 자산**: `deploy/prometheus.example.yml`·`deploy/alerts.example.yml` 예시, `docs/robustness/GAME-DAY.md` 시나리오 정리.

## 6단계에서 한 일

- **정상 종료 오케스트레이션**: `server/lifecycle.ts` — SIGINT/SIGTERM에 대해 단계별 종료(versions → HTTP → hosts → audit flush → storage)를 멱등하게 실행, 단계 실패는 로그만 남기고 계속, `HUB_SHUTDOWN_TIMEOUT_MS`(기본 10초) 초과 시 watchdog이 exit 1. Fastify `forceCloseConnections: true`로 열린 WebSocket이 있어도 종료가 멈추지 않음.
- **치명 오류 처리**: `unhandledRejection`/`uncaughtException`을 구조화 로그로 남기고 같은 종료 절차로 exit 1.
- **soak 검증 강화**: SIGTERM 시점에 WebSocket 연결을 하나 열어둔 채로 종료하고, 허브가 exit 0으로 내려오며 연결이 닫히는지 확인(`lingerClosed: true`).
- **CI**: `static-analysis` 잡에 `npm run audit` 추가.

## 7단계에서 한 일

- **백업 무결성**: `exportBackup`이 정렬된 데이터 기준 SHA-256 `checksum`을 포함하고, `importBackup`은 체크섬 불일치를 쓰기 전에 400 `backup_corrupt`로 거부. 체크섬 없는 구버전 백업은 계속 복원 가능.
- **복원 롤백(최선 노력)**: 복원 전 기존 키 값을 스냅샷하고, 중간 저장 실패 시 이미 덮어쓴 기존 키를 이전 값으로 되돌림. 기존에 없던 키는 Storage 인터페이스에 삭제 연산이 없어 일부 남을 수 있음(런북·위협 모델에 명시).
- **테스트**: `test/backup-integrity.test.ts` — 체크섬 변조/키 순서 무관성, 구버전 호환, 중간 실패 롤백, 사전 스냅샷 실패 시 무변경 검증.

## 8단계에서 한 일

- **교차 출처 요청 차단**: `server/origin.ts`의 `isAllowedOrigin`을 모든 요청/WebSocket 업그레이드의 `onRequest` 훅에 적용. `Origin`이 요청 Host/X-Forwarded-Host와 다르면 403 `bad_origin`; `HUB_PUBLIC_URL`이 있으면 그 origin만 허용하고 scheme까지 일치해야 함. Origin 없는 스크립트 요청은 기존 토큰/세션 인증에 맡김.
- **검증**: `test/origin.test.ts` 단위 테스트, 실제 허브에서 악성 Origin HTTP 403 / WS 403, 같은 Origin 200 / WS open 확인.

## 다음에 할 일 (선택)

- OpenTelemetry/Prometheus 스택 연동 또는 관리형 오류 추적 도입 검토.
- 정기 복원 훈련에서 실제 RTO를 측정해 표에 기록, DAST/CodeQL 결과의 실제 지적 항목 추적.
- 장시간 soak 결과를 기준으로 임계값 조정 및 누수 회귀 방지.
