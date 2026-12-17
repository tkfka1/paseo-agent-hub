# 강건성 작업 노트

1단계(빠른 성과) 결과와 앞으로의 순서를 정리한다.

## 1단계에서 한 일

- `docs/robustness/FMEA.md`: 핵심 흐름 12개의 실패 모드·영향·완화·증거와 남은 한계 정리.
- `fast-check` 도입(고정 기본 시드, `FAST_CHECK_SEED`로 변경 가능):
  - `test/autoapprove.property.test.ts`: 셸 메타/제어 문자(플랫폼 문자 `^ % !` 포함), 단어/디렉터리 경계, `..` 경로 우회 거부, 알 수 없는 셸 도구/명령 입력 기본 거부, 활성 비셸 규칙의 정상 매칭.
  - `test/automation.property.test.ts`: 여러 시간대, 인접 분, 형식 오류(`24:00` 등), 요일/once 규칙.
- `shared/autoApprovePolicy.ts` + `server/autoapprove.ts`:
  - 셸 도구 분류(`isShellTool`, 대소문자 무시), 위험 문자(`UNSAFE_SHELL`)·경로 순회(`PATH_TRAVERSAL`) 검사, 접두어 검증(`validateCommandPrefix`)을 서버와 웹 권한 카드가 공유하는 단일 모듈로 분리(UI가 같은 기준으로 접두어 입력/차단).
  - 저장/추가 규칙을 Zod로 검증하고, 저장소의 손상된 규칙/로그 항목은 경고 후 개별 제외(비배열도 경고 후 빈 상태). 로드/재로드는 하나의 경로로 레거시 규칙을 정규화/제거하며, 정책상 잘못된 레거시 규칙은 경고 후 제외.
  - 규칙 add/update/remove를 직렬화하고 저장 성공 후에만 메모리 상태를 커밋(실패 시 롤백). 보드 배정 변경도 대기 요청을 재검사.
  - `handled`는 삽입 순서 Map(LRU 아님). 진행 중·재시도·실패 항목은 지우지 않고, 스냅샷에서 사라진 요청만 정리하며 상한(기본 5000)에서 완료(`approved`) 항목만 오래된 순서로 제거.
  - 응답 실패는 영구/일시 오류 구분, 지수 백오프·시도 상한(기본 4)·RPC 타임아웃(30초), 모든 거부를 안전하게 포맷/포착하고 컨텍스트(호스트/에이전트/요청/규칙/시도)를 로그에 포함. 일시 오류는 `unref()`된 키별 타이머로 백오프 후 자동 재시도하며 정리/승인/영구 실패/규칙 변경/재로드 시 타이머를 정리(에이전트가 사라지면 항목 제거). 타임아웃은 응답이 이미 처리되었을 수 있어 중복 승인을 피하도록 결과 미상으로 보고 자동 재시도하지 않음.
  - 로그는 저장 전 스냅샷을 만들고 직렬 저장; 승인 성공 후 로그 저장 실패는 중복 승인하지 않음. 재로드 세대(generation)로 이전 승인 완료가 복원된 로그를 덮어쓰지 못하게 함.
  - 규칙 ID는 전체 UUID. 셸 접두어는 원본 검증 후 공백 정규화하며, 셸 도구가 아니면 접두어를 거부. 접두어는 인자 샌드박스가 아님을 문서화.
- `server/storage.ts`:
  - `FileStorage`: 호출 즉시 스냅샷/직렬화, 키별 쓰기·삭제 순서 보장, `wx` 고유 임시 파일 + 파일 fsync + 원자적 rename + (지원 플랫폼) 디렉터리 fsync, 실패 시 임시 파일 정리 오류도 보고, 시작 시 1시간 넘은 임시 파일 정리, 디렉터리 0700/파일 0600. rename 성공 후 디렉터리 fsync 실패는 이미 커밋된 쓰기임을 `committed: true` 오류로 구분해 보고.
  - 모든 백엔드에 `delete` 계약 추가(백업 롤백에 사용).
- `server/backup.ts` + `scripts/restore-drill.ts` + `server/restore.ts`:
  - `parseBackup`/`importBackup`이 전체 백업 봉투와 모든 키의 구조 스키마를 검증(알 수 없는 키·null·배열/형식 오류 거부, `autoApproveLog`·`automation-sent` 포함). `autoApprove`는 구조만 검증하므로 이전 릴리스의 정책 위반 레거시 규칙도 백업 복원과 export→import 왕복이 가능하고, `AutoApprover` 로드/재로드가 경고와 함께 정규화/제외.
  - 이전 값 스냅샷 후 실패 시 역순 롤백(신규 키는 `delete`), 롤백 실패도 오류에 포함.
  - HTTP 복원 후 중지→재시작 순서로 모든 상태 서비스를 저장소에서 다시 읽음: boards/records/thumbs, held/turns(이벤트 발행), 설정/알림 필터, notifier(VAPID·구독·`setVapidDetails`), autoApprover(규칙·로그·handled·타이머), automation(config·sent·알림), favorites controller(config·pending·log·알림), manager 재연결.
  - 복원 드릴은 `sqlite::memory:`로 복원해 복호화된 비밀을 디스크에 쓰지 않고, 기대 키/기록 키/재추출 키와 값을 모두 비교. CLI는 `--help`를 stdout으로, 오류는 스택 없이 간결하게 출력하며 테스트에서 CLI를 직접 실행.
- Stryker mutation testing: `stryker.conf.json`은 테스트 glob, HTML/JSON 리포트(`reports/mutation`), `thresholds.break: 65`를 사용하고 Nightly가 리포트를 artifact로 업로드. 현재 기준선은 813 뮤턴트 중 69.25%(killed 457 + timeout 106, survived 250)이며 자세한 내용은 `docs/robustness/mutation-baseline.md`.
- CI/Nightly:
  - CI: Node 22/24 매트릭스에서 `npm ci` → `typecheck`(서버/웹/테스트·스크립트) → `npm test` → `build` → prod 전용 설치 확인. 모든 잡에 timeout/concurrency, 최소 권한(`contents: read`), checkout `persist-credentials: false`.
  - 보안: action/reusable workflow는 검증한 커밋 SHA로 고정, Semgrep은 `1.189.0` 고정 + 저장소 로컬 규칙(`.github/semgrep.yml`, `--metrics=off`, web 포함), OSV reusable workflow는 SHA 고정. `npm run audit`(high/critical)이 실제 게이트이며 CI와 Nightly 모두 동일하게 실행.
  - Nightly: mutation 리포트 artifact, 보안 감사, restore-drill 도움말 스모크 + 백업/복원 CLI 포함 테스트, CI와 같은 OSV 정책.
- 테스트 누수 정리: `test/hostqueue.test.ts`가 30초 타이머 때문에 테스트 프로세스를 붙잡던 문제 수정(전체 `npm test` 32초 → 약 22초).

## 1단계 확인 명령

```sh
npm run typecheck              # server + web + test + scripts
npm test
npm run test:mutation          # server/autoapprove.ts, 리포트는 reports/mutation
npm run drill:restore -- /path/to/agent-hub-YYYY-MM-DD.json.enc   # HUB_ENCRYPTION_KEY 필요, tsx(dev deps) 필요
npm audit --audit-level=high
```

## 보안 게이트 정책과 알려진 한계

- 2026-12-17 기준 `npm audit`에는 moderate 7건이 있고 high/critical은 없다. 내역: 프로덕션 SDK 의존성 `@getpaseo/client`·`@getpaseo/protocol`(→ `semver`), 개발 도구 `@stryker-mutator/core`(→ `minimatch`, `typed-rest-client` → `qs`). `@getpaseo` 수정은 `--force`가 필요한 breaking 변경이라 자동 적용하지 않았다.
- `npm audit`은 기본적으로 dev 의존성도 포함한다. 이 저장소의 게이트는 **high/critical만 실패**시키는 `npm audit --audit-level=high`이며, CI와 Nightly가 같은 명령을 실행한다. OSV 스캔은 모든 심각도를 보고하므로 기존 moderate 때문에 즉시 실패하지 않도록 `fail-on-vuln: false`로 SARIF/보고만 하고(포크 PR은 SARIF 업로드 권한이 없어 건너뜀), high/critical은 `npm audit`이 차단한다. 남은 moderate는 `@getpaseo` 수정 가능 시 재검토한다.
- 파일 스토리지의 디렉터리 fsync는 플랫폼/파일시스템이 지원할 때만 수행한다(미지원 오류 코드는 무시, 그 외 오류는 전파). rename은 같은 디렉터리 안에서 원자적이며, rename 이후 디렉터리 fsync가 실패하면 이미 커밋된 값을 되돌린 척하지 않고 `committed: true`가 붙은 오류로 보고한다. 파일과 디렉터리 권한은 0700/0600으로 강제한다.
- Auto-approve 접두어는 인자 샌드박스가 아니다. 접두어 뒤의 옵션/인자는 에이전트가 정할 수 있고, 셸의 별칭·심볼릭 링크 해석까지 막지 않는다. 셸 규칙은 알려진 셸 도구에만 붙고(목록은 서버/웹 공용 `shared/autoApprovePolicy.ts`), 알 수 없는 도구라도 명령 입력이 있으면 접두어 없는 규칙은 매칭하지 않는다. 새 셸 도구를 지원하려면 공용 분류 목록에 추가해야 서버와 UI가 함께 인식한다. 타임아웃된 승인 요청은 결과 미상으로 간주해 자동 재시도하지 않으므로, 사용자가 카드에서 수동으로 답해야 할 수 있다.
- 타임아웃·`handled` 상한 관련 문서: `handled`는 LRU가 아니라 삽입 순서 Map이며, 상한 초과 시 `approved` 항목만 제거한다. 대기 중인 `failed`/`retry`/`in-flight` 항목은 요청이 스냅샷에서 사라질 때까지 유지되어 주기적 재승인을 막는다.
- 다운로드한 백업은 평문이다. `HUB_BACKUP_DIR`/S3 자동 백업은 `HUB_ENCRYPTION_KEY`가 있을 때만 암호화된다. 복원 드릴은 dev 의존성(`tsx`)이 필요해 프로덕션 Docker 이미지에는 포함되지 않는다.

## Nightly

`.github/workflows/nightly.yml`은 매일 18:00 UTC(03:00 Asia/Seoul)와 수동 실행에서 돈다.

- `mutation`: `npm run test:mutation`(Stryker) 후 `reports/mutation`을 artifact로 보관. `thresholds.break` 미달 시 실패한다.
- `security`: CI와 같은 `npm run audit`(high/critical) 게이트.
- `restore-drill`: `npm run drill:restore -- --help`와 `test/backup-drill.test.ts`(암호화/평문/실패/CLI 포함) 실행.
- `dependency-scan`: CI와 같은 SHA·정책으로 OSV 스캔.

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

## 3단계 후보 (아직 미완)

- Testcontainers 기반 로컬 DB 매트릭스(MSSQL/Oracle 포함)와 백업 S3 실패 주입.
- k6/장시간 soak(야간)로 메모리·파일 핸들·WebSocket 누수 추적.
- OpenTelemetry/Prometheus 지표와 요청·호스트·작업 상관 로그 필드.
- STRIDE 위협 모델, ZAP DAST, 정기 복원 훈련의 RPO/RTO 기록.
