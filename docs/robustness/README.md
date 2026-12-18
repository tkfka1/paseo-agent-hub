# 강건성 작업 노트

> 이 저장소는 GitHub Actions를 쓰지 않아서 아래에 적힌 `.github/workflows/*`(CI, Nightly, DAST, CodeQL)는 머지할 때 뺐다. 같은 검사는 로컬에서 `npm run typecheck`, `npm test`, `npm run test:e2e`, `npm run test:mutation`, `npm run audit`, `npm run drill:restore`로 돌린다.

1~8단계 강건성 작업 결과와 앞으로의 순서를 정리한다.

## 1단계에서 한 일

- `docs/robustness/FMEA.md`: 핵심 흐름 14개의 실패 모드·영향·완화·증거와 남은 한계 정리.
- `fast-check` 도입(고정 기본 시드, `FAST_CHECK_SEED`로 변경 가능):
  - `test/autoapprove.property.test.ts`: 셸 메타/제어 문자(플랫폼 문자 `^ % !` 포함), 단어/디렉터리 경계, `..` 경로 우회 거부, 알 수 없는 셸 도구/명령 입력 기본 거부, 활성 비셸 규칙의 정상 매칭.
  - `test/automation.property.test.ts`: 여러 시간대, 인접 분, 형식 오류(`24:00` 등), 요일/once 규칙.
- `shared/autoApprovePolicy.ts` + `server/autoapprove.ts`:
  - 셸 도구 분류(`isShellTool`, 대소문자 무시), 위험 문자(`UNSAFE_SHELL`)·경로 순회(`PATH_TRAVERSAL`) 검사, 접두어 검증(`validateCommandPrefix`)을 서버와 웹 권한 카드가 공유하는 단일 모듈로 분리(UI가 같은 기준으로 접두어 입력/차단).
  - 저장/추가 규칙을 Zod로 검증하고, 저장소의 손상된 규칙/로그 항목은 경고 후 개별 제외(비배열도 경고 후 빈 상태). 로드/재로드는 하나의 경로로 레거시 규칙을 정규화/제거하며, 정책상 잘못된 레거시 규칙은 경고 후 제외.
  - 규칙 add/update/remove를 직렬화하고 저장 성공 후에만 메모리 상태를 커밋(실패 시 롤백). 보드 배정 변경도 대기 요청을 재검사.
  - `handled`는 삽입 순서 Map(LRU 아님). 진행 중·재시도·실패 항목과 대기 중인 `approved` 항목은 지우지 않고, 스냅샷에서 사라진 요청만 정리하며 상한(기본 5000)에서는 대기 중이 아닌 완료(`approved`) 항목만 오래된 순서로 제거(대기 중 항목이 차면 스냅샷에서 사라질 때까지 일시 초과).
  - 응답 실패는 영구/일시 오류 구분, 지수 백오프·시도 상한(기본 4)·RPC 타임아웃(30초), 모든 거부를 안전하게 포맷/포착하고 컨텍스트(호스트/에이전트/요청/규칙/시도)를 로그에 포함. 일시 오류는 `unref()`된 키별 타이머로 백오프 후 자동 재시도하며 정리/승인/영구 실패/규칙 변경/재로드 시 타이머를 정리(에이전트가 사라지면 항목 제거). 규칙 변경 시에는 더 이상 활성 규칙이 매칭하지 않는 요청의 재시도만 취소하고, 계속 매칭되는 요청의 시도 횟수·백오프는 유지. 타임아웃은 응답이 이미 처리되었을 수 있어 중복 승인을 피하도록 결과 미상으로 보고 자동 재시도하지 않음.
  - 로그는 저장 전 스냅샷을 만들고 직렬 저장; 승인 성공 후 로그 저장 실패는 중복 승인하지 않음. 재로드 세대(generation)로 이전 승인 완료가 복원된 로그를 덮어쓰지 못하게 함.
  - 규칙 ID는 전체 UUID. 셸 접두어는 원본 검증 후 공백 정규화하며, 셸 도구가 아니면 접두어를 거부. 접두어는 인자 샌드박스가 아님을 문서화.
- `server/storage.ts`:
  - `FileStorage`: 호출 즉시 스냅샷/직렬화, 키별 쓰기·삭제 순서 보장, `wx` 고유 임시 파일 + 파일 fsync + 원자적 rename + (지원 플랫폼) 디렉터리 fsync, 실패 시 임시 파일 정리 오류도 보고, 시작 시 1시간 넘은 임시 파일 정리, 디렉터리 0700/파일 0600. rename·삭제 성공 후 디렉터리 fsync 실패는 이미 커밋된 변경임을 `committed: true` 오류로 구분해 보고, 이를 받는 서비스는 경고 후 메모리/라이브 상태를 커밋된 값에 맞춰 계속 진행.
  - 모든 백엔드에 `delete` 계약 추가(백업 롤백에 사용).
- `server/backup.ts` + `scripts/restore-drill.ts` + `server/restore.ts`:
  - `parseBackup`/`importBackup`이 전체 백업 봉투와 모든 키의 구조 스키마를 검증(알 수 없는 키·null·배열/형식 오류 거부, `autoApproveLog`·`automation-sent` 포함). `autoApprove`는 구조만 검증하므로 이전 릴리스의 정책 위반 레거시 규칙도 백업 복원과 export→import 왕복이 가능하고, `AutoApprover` 로드/재로드가 경고와 함께 정규화/제외.
  - 이전 값 스냅샷 후 실패 시 역순 롤백(신규 키는 `delete`, `committed: true`로 보고된 키도 롤백 대상에 포함, 롤백 중 committed는 성공 처리), 롤백 실패는 `restore_rollback_failed`·failedKeys/rollbackFailures·원인 보존으로 구조화해 보고. 디렉터리 백업 파일은 rename 후 fsync 실패를 경고로 노출하고 파일은 유지.
  - HTTP 복원은 백업을 먼저 검증하고(변경 전), 공유 복원 게이트로 새 변경 요청을 막고 진행 중 저장과 다단계 호스트/보드/컨트롤러/즐겨찾기 작업을 하나의 단위로 배수한 뒤, 호스트 연결 중지→prepare/무효화→가져오기→모든 상태 서비스 저장소 재로드→호스트 재연결 순서로 진행한다. 재로드 대상: HostStore(hosts), boards/records/thumbs, held/turns(이벤트 발행), 설정/알림 필터, notifier(VAPID·구독·`setVapidDetails`), autoApprover(규칙·로그·handled·타이머), automation(config·sent·알림), favorites controller(config·pending·log·알림), manager 재연결. prepare 이후 어느 단계든 실패하면 실제 저장소 기준으로 모든 서비스(HostStore 포함)를 한 번만 복구 재로드한 뒤 호스트를 재연결하고, 이 단일 복구 재로드나 재연결마저 실패하면 게이트를 영구 `failClosed`한다: 이후 `run`/`waitUntilOpen`/`exclusive`는 503 `restore_gate_closed`로 즉시 거부되고 대기 중인 작업도 모두 깨워 거부하며 `runIfOpen`은 null을 반환, 호스트는 중지 상태로 남고 재시작이 필요하다. 원래 복원 오류는 보존해 보고한다. 가져오기 후 재로드 실패 시에는 가져온 키를 이전 값으로 되돌린 뒤 같은 단일 복구를 수행한다. 복원 중 이벤트성 held/turns 저장은 폐기하고, 서비스/HTTP 변경은 복원 후 상태에 적용.
  - BoardStore/HostStore/Automation의 변경은 저장소별 promise 큐로 직렬화해 동시 변경이 서로의 업데이트나 롤백을 덮지 않게 하며(쓰기 성공 후 커밋, 비커밋 실패 시 롤백), `HostStore.update`는 기존 `SavedHost` 객체를 변조하지 않고 새 객체로 교체한다. Automation 예약/사용량 타이머, Controller 알림 배치 타이머, Notifier 알림 전송 타이머의 거부는 기록하고 처리해 `unhandledRejection`으로 프로세스가 종료되지 않게 한다.
  - 복원 드릴은 `sqlite::memory:`로 복원해 복호화된 비밀을 디스크에 쓰지 않고, 기대 키/기록 키/재추출 키와 값을 모두 비교. CLI는 `--help`를 stdout으로, 오류는 스택 없이 간결하게 출력하며 테스트에서 CLI를 직접 실행.
- Stryker mutation testing: `stryker.conf.json`은 테스트 glob, HTML/JSON 리포트(`reports/mutation`), `thresholds.break: 65`를 사용하고 Nightly가 리포트를 artifact로 업로드. 1단계 `autoapprove.ts` PR 1 리뷰 반영 기준선은 813 뮤턴트 중 69.25%(killed 457 + timeout 106, survived 250)이고, 2단계 3개 파일 확장 측정은 PR 1 병합 전 역사적 값(583 뮤턴트, 73.24%)이다. 현재 트리 기준 재측정은 하지 않았으며 자세한 내용은 `docs/robustness/mutation-baseline.md`.
- CI/Nightly:
  - CI: Node 22/24 매트릭스에서 `npm ci` → `typecheck`(서버/웹/테스트·스크립트) → `npm test` → `build` → 2초 soak 스모크(Linux `/proc`) → prod 전용 설치 확인. 모든 잡에 timeout/concurrency, 최소 권한(`contents: read`), checkout `persist-credentials: false`.
  - 보안: action/reusable workflow는 검증한 커밋 SHA로 고정(CI·Nightly·DAST 포함), Semgrep은 `1.189.0` 고정 + 저장소 로컬 규칙(`.github/semgrep.yml`, `--metrics=off`, web 포함), OSV reusable workflow는 SHA 고정. `npm run audit`(high/critical)이 실제 게이트이며 CI와 Nightly 모두 동일하게 실행.
  - Nightly: mutation 리포트 artifact, 보안 감사, restore-drill 도움말 스모크 + 백업/복원 CLI 포함 테스트, 120초 soak와 JSON/진단 로그 artifact(`if: always()`), CI와 같은 OSV 정책.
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
- 타임아웃·`handled` 상한 관련 문서: `handled`는 LRU가 아니라 삽입 순서 Map이며, 상한 초과 시 대기 중이 아닌 `approved` 항목만 제거한다. 대기 중인 `failed`/`retry`/`in-flight`/`approved` 항목은 요청이 스냅샷에서 사라질 때까지 유지되어 주기적 재승인을 막는다.
- 다운로드한 백업은 평문이다. `HUB_BACKUP_DIR`/S3 자동 백업은 `HUB_ENCRYPTION_KEY`가 있을 때만 암호화된다. 복원 드릴은 dev 의존성(`tsx`)이 필요해 프로덕션 Docker 이미지에는 포함되지 않는다.
- 백업 체크섬은 무키(비밀키 없는) SHA-256 선택 필드라 우발적 손상·단순 편집만 탐지한다. 체크섬을 제거하면 체크섬 없는 구버전으로 보여 허용되고, 데이터를 바꾼 뒤 재계산해도 통과한다. 체크섬 없는 레거시 백업은 무결성 미검증이며 `createdAt`/`format`/`version` 등 봉투 메타데이터와 최신성은 보호하지 않는다. 악의적 변조 방지는 키 기반 HMAC/서명·버전 2 무결성 도입 전까지 보장하지 않는다. 복원은 실행 중 서비스 쓰기와 원자적이지 않으므로(가져오기~재로드 사이 쓰기와 경합 가능) 가능하면 유지보수 중 쓰기를 멈추고 실행한다.
- `/healthz`는 인증 없는 liveness 엔드포인트로 기존처럼 `storage.kind`, Oracle keepalive, timeline cache 통계를 포함한다. `/readyz`는 비인증 상태에서도 상세 저장소 오류와 클라이언트 정보를 노출하지 않고 일반 코드만 반환하며 `Cache-Control: no-store`를 사용한다. 상세 저장소 오류는 서버 로그(`readiness check failed`)에만 남긴다. Dockerfile의 `HEALTHCHECK`는 `/healthz` liveness를 사용하고, 저장소 준비 상태까지 확인하는 `/readyz`는 오케스트레이터/로드밸런서·수동 점검용으로 둔다.

## Nightly

`.github/workflows/nightly.yml`은 매일 18:00 UTC(03:00 Asia/Seoul)와 수동 실행에서 돈다.

- `mutation`: `npm run test:mutation`(Stryker) 후 `reports/mutation`을 artifact로 보관. `thresholds.break` 미달 시 실패한다.
- `security`: CI와 같은 `npm run audit`(high/critical) 게이트.
- `restore-drill`: `npm run drill:restore -- --help`와 `test/backup-drill.test.ts`(암호화/평문/실패/CLI 포함) 실행.
- `soak`: `npm run build` 후 `SOAK_DURATION_SEC=120 node scripts/soak-test.mjs`를 직접 실행해(npm 스크립트 배너 없이 순수 JSON stdout) 성공/실패와 무관하게 결과 JSON과 stderr 진단 로그를 artifact로 보관.
- `dependency-scan`: CI와 같은 SHA·정책으로 OSV 스캔.

## 2단계에서 한 일

- **DB 계약 테스트**: `test/storage-contract.test.ts`가 파일/SQLite와 `HUB_TEST_DATABASE_URLS`의 실제 DB에 같은 계약(누락/null/빈 키, 유니코드/중첩 JSON, 덮어쓰기, 64자 경계 키, 동시 쓰기, 멀티MB 유니코드 값, 재열기 후 유지, delete 계약과 재열기 후 삭제 유지, 다른 암호 키 거부, close 후 읽기 거부)을 실행하고, 실패해도 키 정리를 보장한다. DB 테스트 이름은 userinfo·쿼리·fragment를 마스킹한다. CI에 PostgreSQL 17 / MySQL 8.4 / MariaDB 11 서비스 컨테이너 잡을 추가하고 두 테스트 파일을 `--test-concurrency=1`로 실행해 테이블 생성 경쟁을 피한다. 로컬은 Docker 권한 거부로 파일·SQLite 계약만 실행했고, DB 잡은 GitHub Actions 설정만 확인했으며 로컬에서 실행하지 못했다.
- **데몬 연결/전송 장애**: `test/reconnect-faults.test.ts`. 디렉터리 조회 실패 시 클라이언트를 닫고 지수 백오프(1→2→4→8→16→30초)로 재시도하며, attempt는 디렉터리 성공/online 후에만 초기화한다. connect/디렉터리 await 뒤 세대·stopped·클라이언트를 확인해 중지·비밀번호 변경 중 상태 부활/클라이언트·구독 누수를 막고, 두 디렉터리 목록을 모두 받은 뒤 원자적으로 적용하며 실패/teardown 시 에이전트/워크스페이스를 정리한다. 디렉터리의 인증 오류는 재시도하지 않고 비밀번호를 요청한다. 전송 실패는 조용히 재전송하지 않으며, 같은 클라이언트가 SDK로 재연결하면 비인증 끊김에서 stale 큐 상태를 정리하고 connected/에이전트 스냅샷에서 busy 큐 구독과 held 전달을 다시 무장하며 다음 전송이 정상 동작한다. 업로드 타임아웃은 `60초 + ceil(bytes/1MB)×4초`(10바이트 64초, 5MB 80초)이며 타임아웃 후 늦은 응답/거부가 호스트 상태를 깨지 않는지 검증한다.
- **큐 복구**: `test/hostqueue-faults.test.ts`. Paseo 큐 편집은 꼬리부터 역순으로 철회해 부분 실패 시에도 원래 순서를 보존하고, resend/rollback에서 원문·첨부·messageId와 `providerSwitch`·에이전트 발신자 메타데이터를 보존한다(프로바이더 전환은 `switchAgentProvider`, 에이전트 발신은 `sourceAgentId`/`sourceAgentServerId`로 재전송). 알림·변경 요청 업데이트처럼 현재 클라이언트 API로 충실히 재전송할 수 없는 항목이 suffix에 있으면 철회 전에 409 `queue_edit_unsupported`로 명확히 거부한다. 롤백 전송 실패는 원인/statusCode/code를 유지한 집계 오류로 표면화하고, 복구하지 못한 메시지는 메타데이터와 함께 held 선두에 원래 순서로 저장해 나중에도 같은 API로 전달한다. 편집/철회/승격은 에이전트별로 직렬화하고(진행 중 편집 뒤의 settle는 완료 후 처리), held 전달은 20초 타임스탬프 추정 대신 실제 in-flight 토큰으로 추적하며 `reset`에서 정리한다. 실패한 held 전달은 held에 남아 다음 settle/재연결에서 재시도된다(배경 타이머 없음).
- **업로드 실패 주입**: content-type 파서에서 업로드 경로의 슬롯(동시 최대 2개)을 본문 버퍼링 전에 선점하고, 세 번째 동시 요청(느린 스트림 포함)은 429 `busy`로 본문을 읽지 않고 거부하며 핸들러에서도 슬롯을 재검사한다. 슬롯은 파싱 실패나 라우트 완료(중단 포함) 시 정확히 한 번 반환한다. 알려진 길이와 청크 업로드 모두 메모리 여유를 검사하고, content-length보다 일찍 끝난 본문·스트림 오류·중단을 400 `upload_aborted`(cause 보존)로 정규화한다. 클라이언트가 본문 파싱 후 중단하면 호스트 완료 결과를 레지스트리에 등록하지 않고 늦은 완료/실패를 로그로 남기며 슬롯을 반환한다. 호스트 업로드 실패 시 슬롯 반환·부분 등록 없음, 502/504 오류 처리기 통과를 테스트한다.
- **준비 상태/관측**: `/readyz`(`server/health.ts`)는 저장소 읽기를 기본 2초 타임아웃(unref·타이머 정리)과 single-flight로 실행한다. 타임아웃이 나도 실제 저장소 읽기가 끝날 때까지 single-flight 자리를 유지하므로, 그동안의 후속/동시 폴링은 새 쿼리나 중복 로그 없이 즉시 `storage_timeout`을 반환하고 읽기가 정리된 뒤에야 새 프로브를 시작한다. 응답은 `{ok, storage, error?}` 형태의 일반 코드(`storage_unavailable`/`storage_timeout`)만 포함하고 상세 오류는 서버 로그로만 남기며 `Cache-Control: no-store`를 설정한다. HTTP 200/503/타임아웃/마스킹/non-Error/close 후 저장소를 테스트한다. `/healthz`는 기존 liveness 응답을 유지한다.
- **부하 테스트 도구**: `scripts/load-test.mjs` + `scripts/load-test-lib.mjs` + `npm run test:load` (의존성 외부 도구 없이 인증된 `/api/state`와 `/api/ws` 태그된 ping/pong RTT 측정). 모든 환경 변수를 시작 전에 유한값/정수/범위로 검증해 잘못된 설정은 exit 2로 종료하고, URL의 userinfo·쿼리·fragment를 출력에서 제거하며 trailing slash를 모두 정리한다. 단일 deadline/AbortController로 요청·소켓 종료를 제한하고, 소켓당 ping 하나만 in-flight로 두며 서버 `pong`에 `id`를 echo해 짝을 검증한다. HTTP/WS 샘플 누락, WS 클라이언트 연결/응답 누락, 예상치 못한 close, missed ping, 오류율/p95 초과를 실패로 처리하고 percentile은 nearest-rank로 계산한다. 순수 설정/통계/게이트 로직 단위 테스트가 있다. 수정 후 로컬 3초 확인(동시 HTTP 4, WS 2, ping 500ms): HTTP 447건 오류 0, p50 1.2ms / p95 2.6ms / p99 4.6ms, WS 2/2 연결·2/2 응답, ping 12/12, 연결 p50 25.5ms, ping RTT p50 0.6ms / p95 2.6ms, `elapsedMs` 3004.
- **E2E 강건성 검사**: `e2e/robustness.mjs`가 `/readyz`(10초 timeout, no-store 확인)와 WebSocket 소켓을 정상 close(1000)한 뒤 UI가 "다시 연결하는 중" → "실시간 연결됨"으로 복구되는지 확인한다. `.conn`은 phone에서 사이드바가 숨겨져 있어 attached/textContent 기준으로 확인하고 MutationObserver로 짧은 off 상태를 놓치지 않게 기록하며, 새 페이지의 pageerror도 수집해 실패로 처리한다. readyz 확인은 실행당 한 번만 수행한다. 전체 `npm run test:e2e`는 이 환경에서 테스트용 Paseo 데몬이 503으로 떠 호스트 등록 단계(`POST /api/hosts` 422 `connect_failed`)에서 중단되어 미검증이다. 대신 빌드된 허브와 Chromium으로 같은 `/readyz`·소켓 재연결 검사를 desktop(1440×900)과 phone(390×844)에서 수동 실행해 통과를 확인했고, 스크립트 문법 검사(`node --check`)도 통과했다.
- **Mutation 확장**: Stryker 대상을 `hostQueue.ts`·`stores.ts`까지 늘리고 테스트 명령에 `test/uploads.test.ts`를 추가했다. 아래 수치는 PR 1 리뷰 병합 전 역사적 측정이며 현재 트리 기준 재측정은 하지 않았다.

## 2단계 확인 명령

```sh
npm run typecheck
npm test
node --import tsx --test test/storage-contract.test.ts   # DB URL을 주면 실제 DB 계약도 실행
npm run test:load                                        # 실행 중인 허브에 HUB_TOKEN 지정(HUB_URL 기본 http://127.0.0.1:8787); 잘못된 환경 변수는 exit 2
npm run test:mutation                                    # 3개 파일, 약 5–10분(2차 실측 5분 12초)
npm run test:e2e                                         # build 후, 전체 화면 회귀
```

## 3단계에서 한 일

- **지표/관측**: 의존성 없이 Prometheus 텍스트를 내보내는 `server/metrics.ts`와 인증 보호 `/api/metrics`(`server/routes/metrics.ts`) 추가. HTTP 완료 응답 수·상태·지연(라우트 패턴, 미매칭은 `unmatched`), `/api/ws` WebSocket 연결 수, 호스트 온라인/드롭 카운트, 업로드 결과, 프로세스 업타임/메모리를 기록한다. 라벨은 값 복사·빈 값 구분·제어 문자 정리·히스토그램 경계 검증을 갖추고, 카운터/게이지/히스토그램에 시리즈 삭제를 지원한다. 호스트 제거·중지·복원·시작 시 `server/hostMetrics.ts`가 온라인/드롭 시리즈를 현재 호스트 목록에 맞게 정리(삭제 호스트 시리즈 제거, 재생성 연결의 드롭 카운터 초기화)하고 `server/restore.ts`가 복원 전후에 호출한다. WS 게이지는 close 정리를 먼저 1회만 등록한 뒤 증가/전송한다(동기 전송 실패 시에도 누수 없음). `/api/metrics`는 인증 없는 요청 401, Bearer/세션 쿠키 200을 실제 인증 훅과 함께 테스트하고 `PUBLIC_API`에 포함되지 않음을 검증한다.
- **업로드 슬롯/메트릭**: content-type 파서에서 업로드 슬롯을 본문 버퍼링 전에 예약해 동시 느린 스트림 3개 중 세 번째가 본문을 읽지 않고 429로 거절되는 것을 테스트한다. 슬롯은 파서 거부/중단 및 라우트 finally에서 요청별 상태로 정확히 1회 반환한다. 모든 업로드 결과(성공, 검증 400/404/415/경계, 파서 413/503/400/중단/429, 라우팅 전 미디어 타입 415·잘못된 JSON 400·본문 크기 413 `onError` 분류, 호스트 오류 502/504)를 경계 라벨(`ok`, `aborted`, `too_large`, `no_memory`, `busy`, `invalid`, `not_found`, `unsupported`, `host_error`)로 정확히 1회 계측하고 경로별 카운트/중복 없음 테스트를 둔다.
- **보안 헤더/요청 ID**: `server/http.ts`로 보안 헤더·`/api` 인증·HTTP 메트릭 훅을 분리했다. 인바운드 `x-request-id`는 안전한 문자/길이만 수용하고 아니면 UUID를 생성하며, 자체 CSP를 쓰는 PDF/커스텀 라우트에도 `x-request-id`와 비-CSP 보안 헤더를 적용하되 라우트가 정한 `X-Frame-Options: SAMEORIGIN`·CSP는 보존한다. `readCookie`는 `URIError`만 원문 반환으로 좁히고, HTTP 수준 비정상 쿠키 401(500 아님) 응답과 혼합/중복/따옴표 쿠키 파싱을 테스트한다. `/api/passkeys/login`도 공유 로그인 제한을 적용한다.
- **위협 모델**: `docs/robustness/THREAT-MODEL.md`에 STRIDE 기준 자산·신뢰 경계·통제·잔여 위험 정리(공개 API 예외, `/healthz`·`/readyz`와 `/api/metrics` 구분, 패스키 로그인 제한, 세션 백업 제외, 조건부 Secure, 업로드 동시성/메트릭, 백업 복원의 `text/plain` 허용과 전역 Origin 검사 적용(8단계 참고, Origin 헤더 없는 요청은 SameSite=Lax/인증에 의존), UI 확인의 서버 경계 아님, 셸 금지 문자 목록 등).
- **DR 런북**: `docs/robustness/DR-RUNBOOK.md`에 RPO/RTO 가정(24시간 RPO는 연속 실행·성공 가정, 15분 RTO는 아직 미검증 목표), 정확한 백업 키/제외 키, 온라인 UI/API 복원 절차(인증·`Content-Type: text/plain`, 중지 중 호출 모순 제거), 새 환경의 토큰/계정/패스키 재설정, 시크릿/드릴 `tsx` 주의, 6키 CLI 드릴 기록, 사후 분석 템플릿 정리.
- **DAST 워크플로**: `.github/workflows/dast.yml` — checkout/setup-node/upload-artifact를 CI·Nightly와 같은 검증된 커밋 SHA로 고정하고 `persist-credentials: false`, Node 24, 최소 권한, concurrency/timeout, 실패해도 리포트·허브 로그 아티팩트 업로드(`if-no-files-found: warn`)를 적용했다. ZAP 이미지는 레지스트리에서 확인한 `2.17.0` 다이제스트(`sha256:9624669db72f54d86c4b46a7064518bd9bf79d8c61a4c31befa9923489f328af`)로 고정하고 `--network host` 대신 `--add-host=host.docker.internal:host-gateway`로 허브에 접속한다. `-I`를 제거해 경고도 실패(exit 2)로 게이트하며, 스캔 범위는 세션 없는 공개 UI 기준선이고 `/api/*` 인증 영역은 대상이 아님을 문서화했다. ZAP 컨테이너(UID 1000)가 러너 소유(UID 1001)의 바인드 마운트 `zap-report`에 리포트를 쓸 수 있도록 실행 전 `chmod 0777 zap-report`를 적용한다. 로컬 Docker 권한 제약으로 이 환경에서는 실행하지 못했고 GitHub Actions에서 검증 대상이다.
- **검증**: `test/metrics.test.ts`, `test/http-hooks.test.ts`, `test/uploads.test.ts`, `test/ws-metrics.test.ts`, `test/auth.test.ts`, `test/restore.test.ts`의 단위/HTTP 통합 테스트와 전체 `npm run typecheck`·`npm test`·`npm run build`로 확인한다.

## 4단계에서 한 일

- **soak 테스트**: `scripts/soak-test.mjs` + `scripts/soak-test-lib.mjs`(+`.d.mts`) + `npm run test:soak`. `dist-server` 허브를 임시 데이터 디렉터리/임시 포트로 띄워 HTTP `/api/state`와 WebSocket ping/pong 트래픽을 반복하고 `hub_ws_connections`, 힙/RSS, `/proc/<pid>/fd` 증가, SIGTERM 정상 종료를 확인한다. Linux `/proc/<pid>/fd`와 POSIX SIGTERM이 필요하며 미지원 플랫폼은 명확히 실패한다.
  - 모든 `SOAK_*` 환경 변수를 임시 파일 생성·자식 실행 전에 유한값·정수·범위로 검증하고(`SOAK_DURATION_SEC` 1~86400, 정수 concurrency/FD 임계값, `SOAK_WS_CLIENTS` 0 허용), 잘못된 설정은 exit 2로 종료한다. 자식 허브 환경은 상속된 모든 `HUB_*`를 제거하고 Oracle/DB/암호화/백업/S3/공개 URL/프록시 설정을 빈 값으로 명시해 실제 외부 대상과 분리한다.
  - 지표 파싱은 HTTP 성공과 유한값·gauge 타입·중복/라벨 부재를 검사하며, `hub_ws_connections` 부재는 `SOAK_WS_CLIENTS=0`일 때만 0으로 인정한다. WS는 클라이언트별 연결·ping 응답, 태그된 ping/pong id와 timeout, 예상치 못한 close/오류/connect·close timeout, 종료 후 게이지 0을 게이트하고 실패 이유를 JSON `failures`에 명시한다. 샘플러는 중복 실행되지 않게 abort 가능하게 돌고, fetch/준비/종료/전체 watchdog에 timeout을 두며, 신호(SIGINT/SIGTERM)·미처리 오류 시 자식 종료(필요 시 SIGKILL 대기)와 임시 디렉터리 정리를 멱등 수행하고 제한 길이 허브 로그를 진단에 포함한다.
  - 종료 linger 검사는 `SOAK_WS_CLIENTS>0`일 때만 수행한다(HTTP 전용 계약과 일치). 열린 WebSocket의 지속 오류 핸들러, connect timeout(`WS_CONNECT_TIMEOUT_MS`), 종료 대기 timeout·안전한 `terminate()`를 두고, JSON에 `lingerClosed`와 `lingerClose`(`code`/`reason`/`clean`/`afterOpenMs`/`closedBeforeHubExit`/`error`/`terminateError`)를 기록한다. 이는 허브 정상 종료 과정에서 연결이 닫히고 프로세스가 exit 0으로 내려오는지 확인한다. 다만 프로세스 종료 자체도 TCP를 닫으므로 연결이 서버 주도 WebSocket close handshake로 닫혔다는 것까지 보장하지 않으며, `clean`/close code와 타이밍 필드로 실제 코드를 진단한다. 현재 `forceCloseConnections: true` 경로에서는 클라이언트가 status 없는 close(1005, `clean:false`)를 관찰할 수 있고 이 경우에도 `closedBeforeHubExit`/close code/exit 0으로 종료 의미를 판단한다.
  - 로컬 2초 스모크: HTTP 368건 오류 0, WS 2/2 연결·2/2 응답, ping/pong 8/8, 종료 후 WS 0, FD 28→28, 힙 +12.9MB(짧은 실행의 JIT 초기 증가), RSS +6.8MB, SIGTERM exit 0. 야간 워크플로는 120초로 실행하고 JSON/진단 artifact를 보관하며 CI는 Node 22/24에서 2초 스모크를 돈다.
- **복원 드릴 시간 측정**: `drill:restore`가 `restore drill OK: ... in N ms`를 출력한다. 이 값은 파일 읽기·파싱/복호화·인메모리 SQLite 열기·가져오기·검증·재추출까지의 드릴 소요 시간이며 실제 서비스 복구 RTO가 아니며, DR 런북 절차/드릴 표 비고에 명시했다. soak 기록은 백업·복원 드릴 표와 분리했다.
- **모니터링 가이드**: `docs/robustness/MONITORING.md` — 엔드포인트, 실제 코드와 일치하는 메트릭·업로드 경계 라벨·`hub_host_drops_total` 의미, Prometheus 스크레이프·알림 규칙 예시, blackbox exporter 준비, 비인증 `/healthz` 공개 범위·토큰 보안 지침, soak/load 명령과 Linux `/proc` 제약.

## 4단계 확인 명령

```sh
npm run typecheck
npm test
npm run build
npm run test:soak                       # Linux /proc 필요, 기본 60초
SOAK_DURATION_SEC=2 npm run test:soak   # 짧은 스모크
SOAK_DURATION_SEC=abc npm run test:soak # 잘못된 설정은 exit 2
npm run drill:restore -- --help
```

## 5단계에서 한 일

- **영구 감사 로그**: `server/audit.ts` + `/api/audit`(인증 보호, 최신순, limit 1~1000, `Cache-Control: no-store`, 복사본 반환).
  - 기록 범위: 로그인 성공/실패·패스키 등록/삭제/로그인·계정 변경·세션 폐기(실제 세션이 폐기된 로그아웃만)·호스트 추가/수정/삭제·Auto-approve 규칙 추가/실제 변경/실제 삭제·자동 승인·자동 승인 **최종** 실패(일시 재시도는 기록하지 않고 `requestId`/`agentTitle`/`outcomeUnknown` 등 문맥 포함)·수동/예약 백업 성공/실패·복원 성공/실패(가져오기·서버 재로드 실패 포함)·직접/즐겨찾기 컨트롤러(사용자 결정·자동 규칙) 권한 응답·도구 설치/업데이트(작업 시작 성공 후).
  - 안전성: 저장된 감사 값은 로드 시 검증해 비배열이거나 잘못된 항목이 하나라도 있는 배열이면 실패한 로드로 간주해 경고를 남기고 빈 상태로 시작하되 저장된 원본은 보존한다. 실패한 로드 뒤에는 저장을 건너뛰고 다음 저장 시 재로드를 시도해, 저장 값이 유효하게 복구되어 재로드가 성공하면 기존 기록과 대기 중인 새 기록을 병합해 저장하고 최신 1000개로 자른다. `record()`는 getter/proxy/순환 참조/BigInt/함수/비평문 객체를 안전하게 정규화하고 민감 키 이름과 값 패턴(URL/DSN userinfo, Bearer/Basic, `key=value`, 일반 토큰 형태)을 마스킹하며 `defineProperty`로 `__proto__` 오염을 피한다. 감사 호출은 auto-approve 로그 저장/재시도 흐름과 분리되어 있고 `record()`는 예외를 밖으로 던지지 않는다. 300ms 디바운스 저장, 종료 시 flush, 저장 실패는 경고만 남기고 다음 기록/flush에서 재시도한다.
  - 전달/운영: `auditLog`는 백업에서 제외하되 복원 시 현재 로그를 유지하고(복원 성공/실패도 기록), `copy-storage`는 마이그레이션 시 `auditLog`를 함께 복사한다.
  - 한계: 300ms 디바운스 구간에 프로세스가 갑자기 죽으면 마지막 변경이 유실될 수 있고(정상 SIGTERM은 flush), 저장 실패는 자동 재시도 타이머 없이 다음 기록/flush에서 재시도하며, 페이지네이션·외부 변조 방지/불변 보관은 없다. 클라이언트 IP는 `HUB_TRUST_PROXY` 설정에 따라 저장되므로 운영 환경에서 신뢰 프록시를 정확히 설정해야 한다.
- **정적 분석 강화**: `.github/workflows/codeql.yml`(JavaScript/TypeScript security-extended, PR/push/주간). checkout과 codeql-action init/analyze를 검증한 업스트림 커밋 SHA로 고정하고 `persist-credentials: false`, 작업 범위 최소 권한(`actions: read`, `contents: read`, `security-events: write`), concurrency를 적용했다. 포크·Dependabot PR은 읽기 전용 토큰이라 SARIF 업로드가 불가능하므로 `ci.yml`의 `dependency-scan`과 같은 가드로 analyze 작업을 건너뛰고(동일 저장소 PR·main push·주간 스케줄은 계속 스캔/업로드), 실패한 업로드로 PR 체크가 깨지지 않게 했다.
- **운영 자산**: `deploy/prometheus.example.yml`·`deploy/alerts.example.yml`은 `docs/robustness/MONITORING.md`와 같은 알림 규칙/토큰 보안 지침을 따르며 blackbox `readyz` 스크레이프 잡을 포함한다. 업로드 실패 알림은 `result!="ok"`+`for:5m`, 모든 허브 지표 알림은 `job="paseo-agent-hub"`/`severity` 라벨을 사용하고 비활성 호스트는 `hub_host_online`에서 제외된다. `docs/robustness/GAME-DAY.md`의 업로드 중단·저장소 순단·백업 복원·감사 지속/복원·격리/정리 절차를 실제 동작에 맞게 수정했다.

## 6단계에서 한 일

- **정상 종료 오케스트레이션**: `server/lifecycle.ts` — SIGINT/SIGTERM에 대해 단계별 종료를 멱등하게 실행한다. 순서는 versions → HTTP(`app.close`, 예약 백업 정리 포함) → local-usage → notifier → automation → controller → timeline-cache → auto-approve → auth → hosts → host-metrics → audit(strict flush) → storage이며, 각 단계 실패는 로그만 남기고 계속하되 최종 exit 1로 반영한다. `HUB_SHUTDOWN_TIMEOUT_MS`(기본 10초, 1~86400000 정수)는 시작 시 검증해 빈 값/NaN/Infinity/0/음수/소수/범위 초과를 거부하고 명확한 메시지로 fail-fast한다. watchdog 타이머는 종료 완료까지 `unref()`하지 않아 핸들이 없는 hang 단계에서도 exit 1로 종료하며, 재진입은 시작 전 동기 가드로 중복 실행을 막는다. 로그/exit 콜백 예외는 격리해 약속이 항상 한 번 정착하고, 종료 중 later fatal은 exit code를 0→1로 승격(역방향 강등 없음)하며 이유를 로그로 남긴다. `process.on`으로 등록한 SIGINT/SIGTERM은 첫 신호만 종료를 시작하고 반복 신호는 명시적으로 로그 후 무시한다(cleanup/watchdog 유지).
- **종료 안전성/감사**: `AuditLog.flushStrict()`는 저장 중 추가된 항목까지 최신 revision이 저장될 때까지 제한적으로 반복하고 실패를 던져 종료 단계가 exit 1을 내게 한다(`record()`와 기본 `flush()`는 계속 비예외). 종료 중 타이머/백그라운드 작업이 storage close 뒤에 쓰지 않도록 localUsage/notifier/automation/controller/timelineCache/autoApprover/auth 정지·대기와 예약 백업 정리를 수행한다. Fastify `forceCloseConnections: true`는 열린 WebSocket/업로드/터미널 때문에 종료가 멈추지 않게 하지만 연결을 우아하게 drain하지 않고 끊으므로, 클라이언트는 재연결하고 진행 중 요청은 중단될 수 있다.
- **치명 오류/시작 실패 처리**: `unhandledRejection`/`uncaughtException` 핸들러를 저장소 열기 전에 등록하고 임의 값도 안전하게 문자열화해 로그하며 같은 종료 절차로 exit 1(로거 예외도 격리). 시작 코드는 try/catch로 실패 시 부분 초기화 자원을 같은 단계로 정리하고 exit 1로 실패한다.
- **soak 검증 강화**: `SOAK_WS_CLIENTS>0`일 때 SIGTERM 시점에 WebSocket 연결을 하나 열어둔 채로 종료하고, 허브가 exit 0으로 내려오며 연결이 닫히는지 확인한다. 런타임 오류 핸들러·connect/close timeout·안전한 terminate·리스너 정리를 갖추고, `lingerClosed`와 `lingerClose`(close code/reason/clean/타이밍/종료 전 닫힘 여부)를 JSON에 남기며 evaluator가 이를 게이트한다. `SOAK_WS_CLIENTS=0` HTTP 전용 실행에서는 linger를 건너뛰고 `lingerClosed: null`을 요구한다.
- **CI**: Semgrep을 실행하는 `static-analysis` 잡과 별도로 `audit` 잡이 `npm run audit`(high/critical gate)을 실행한다.
- **검증**: `test/lifecycle.test.ts`(잘못된 timeout, throwing log/exit, 동기 재진입, 0→1 승격, 빈 단계, watchdog 참조 여부 자식 프로세스), `test/audit.test.ts`(strict flush 실패/추가 기록 반영), `test/soak-test.test.ts`(linger watcher/error/timeout/evaluator/HTTP 전용), `test/index-lifecycle.test.ts`(잘못된 env fail-fast 및 실제 SIGTERM 종료)와 전체 `npm run typecheck`·`npm test`·`npm run build`로 확인한다.

## 7단계에서 한 일

- **백업 무결성**: `exportBackup`이 정렬된 데이터 기준 SHA-256 `checksum`을 포함하고, `parseBackup`/`importBackup`은 봉투 형식·생성 시각을 확인한 뒤 키/스키마 검사보다 먼저 체크섬을 검증해 불일치를 쓰기 전에 400 `backup_corrupt`로 거부한다. 정규화는 일반 JSON 객체/배열만 허용하고 키를 정렬하며 own `__proto__` 키를 안전하게 보존하고 순환 참조·깊이 제한 초과·접근자·비평문 객체(BigInt/Date/NaN 등)는 400 `backup_invalid_data`로 명시적으로 거부한다. 이 체크섬은 무키 SHA-256 선택 필드라 **악의적 변조 방지가 아니라 우발적 손상·단순 편집 탐지용**이다: 공격자는 `checksum`을 제거해 구버전 백업처럼 보이게 하거나 데이터를 바꾼 뒤 체크섬을 재계산할 수 있다. 체크섬 없는 레거시 백업은 구조 검증만 하고 무결성 미검증으로 복원되며, `createdAt`/`format`/`version` 등 봉투 메타데이터와 최신성은 체크섬에 포함되지 않는다. 키 기반 HMAC/서명·버전 2 무결성은 다음 작업 후보다.
- **복원 롤백**: 복원 전 모든 대상 키의 기존 값을 스냅샷하고, 중간 저장 실패 시 이미 덮어쓴 키를 역순으로 이전 값으로 되돌리며 복원 전에는 없던 신규 키는 삭제한다. rename 성공 후 디렉터리 fsync 실패처럼 storage가 `committed: true`로 보고한 쓰기도 실패 키로 보고 롤백 대상에 포함하고, 롤백 중 `committed: true` 오류는 해당 키가 이미 복원/삭제된 것으로 처리한다. 신규 키 삭제는 롤백이 성공한 경우에만 보장된다. 롤백 실패는 키·오류 목록(`failedKeys`/`rollbackFailures`), `rollbackFailed`와 안정된 `code: "restore_rollback_failed"`로 보고하며 원래 오류의 `statusCode`/`code`는 `originalStatusCode`/`originalCode`와 `cause`에 보존한다. 가져오기 실패뿐 아니라 가져오기 커밋 후 재로드 실패로 롤백이 실패한 경우에도 같은 구조화 오류를 사용한다. HTTP 복원 감사에는 `attemptedKeys`/`failedKeys`/`rollbackFailed`/`code`/`rollbackFailures`를 기록하고 성공 시 `createdAt`/`checksum` provenance를 남긴다. 복원은 실시간 서비스와 원자적이지 않으므로(가져오기~재로드 사이 서비스 쓰기와 경합 가능) 가능하면 쓰기를 멈추고 실행한다. 기존 PR1의 전체 키 구조 검증·레거시 autoApprove 처리·HTTP 복원 후 서비스 재로드와 함께 동작한다.
- **테스트**: `test/backup-integrity.test.ts` — 체크섬 불일치/잘못된 타입·길이·대문자, 중첩 키 순서 무관성, 배열/중첩 값 변조, 체크섬 제거/재계산 한계 문서화, own `__proto__` 체크섬 커버리지, 순환/깊이/BigInt/비평문/접근자/프록시 400, 프로토타입 검증 강화, 구버전 호환, 중간 실패 및 `committed: true` 롤백(기존/신규/롤백 중 committed), 구조화 롤백 오류, 후속 키 스냅샷 실패 시 무변경. `test/backup-drill.test.ts`의 평문/암호화 CLI 체크섬 불일치 거부와 `test/backup-audit.test.ts`의 400 `backup_corrupt`+감사/성공 provenance 검증도 추가했다.

## 8단계에서 한 일

- **교차 출처 요청 차단**: `server/origin.ts`의 `registerOriginPolicy`를 모든 HTTP 요청과 WebSocket 업그레이드의 `onRequest` 훅에 적용. `Origin` 헤더가 있으면 http/https origin-only(경로·쿼리·해시·자격증명·공백·빈 값·배열/다중 값·비정상 scheme 거부)로 파싱·정규화(대소문자, 기본 포트 제거, IDN/punycode, 후행 점, IPv6)하고 신뢰 프록시 기반 `request.protocol` + `request.host`와 비교한다. 불일치는 `/api` 인증 전에 403 `bad_origin` + `Cache-Control: no-store`이며 공통 보안 헤더·`x-request-id`는 유지하고 CORS 헤더는 보내지 않는다. `Origin` 없는 스크립트 요청은 기존 토큰/세션 인증에 맡기며, 쿠키 인증 상태 변경 요청의 잔여 위험으로 문서화한다.
- **프록시 신뢰 경계**: `X-Forwarded-Host`/`X-Forwarded-Proto`는 `HUB_TRUST_PROXY`로 신뢰한 피어에서만 Fastify의 마지막 comma 항목 의미로 사용한다. 미신뢰 피어의 스푸핑 헤더는 무시하고 (예: `Origin: evil` + `X-Forwarded-Host: evil`, 신뢰 프록시의 `evil, hub`에서 `Origin: evil`은 거부), 신뢰 프록시가 보낸 빈 XFH는 Host로 폴백한다. `HUB_TRUST_PROXY`는 `true`/`false` 또는 프록시 주소/CIDR 목록만 지원하며, Fastify 5가 무시하는 숫자 hop count는 시작 시 명확한 오류로 거부한다. WebSocket 플러그인을 차단 훅보다 먼저 등록해 거부된 업그레이드의 raw 소켓도 정리한다.
- **`HUB_PUBLIC_URL` 검증·정규화**: config 시작 시 `parsePublicUrl`로 1회 검증한다(http/https origin only, no path/query/credentials/hash; 주변 공백·단일 후행 슬래시·기본 포트·후행 점 정규화, 무효 값은 명확한 메시지로 fail-fast). 설정 시 해당 단일 공개 origin만 허용하며 scheme 불일치도 거부한다. 여러 origin/와일드카드는 지원하지 않는다.
- **CSP 정렬**: `registerSecurityHeaders`의 `connect-src` WebSocket host도 raw XFH 대신 trust-aware `request.host`를 사용한다.
- **검증**: `test/origin.test.ts` 단위 테스트(정규화·scheme·포트·후행 점·IPv6·IDN·빈/배열/다중 Origin·HUB_PUBLIC_URL 파싱/오류), `test/origin-integration.test.ts` Fastify inject 통합(정적/health/404/API, 403 헤더·`x-request-id`·메트릭·no CORS, same-origin/no-Origin 허용, `/api` 401, trustProxy 미신뢰/신뢰·스푸핑·빈 XFH·public URL)과 실제 TCP 기반 WebSocket 업그레이드(악성 Origin 403 `bad_origin`, same-origin/Origin 없는 인증 업그레이드 101, 인증 없는 same-origin 401), `test/http-hooks.test.ts` CSP, `test/index-lifecycle.test.ts` 무효 `HUB_PUBLIC_URL` fail-fast. 전체 허브 프로세스를 띄운 브라우저 수동 확인은 자동 테스트 범위 밖이다.

## 다음에 할 일 (선택)

- 백업 무결성 강화: 키 기반 HMAC/서명과 버전 2 형식으로 체크섬 제거·재계산을 막고 `createdAt`/봉투 메타데이터·최신성까지 보호.
- 복원 중 실시간 쓰기 일시 중지/조정 또는 원자적 교체 절차 검토.
- 현재 트리 기준 Stryker mutation 재측정과 기준선 갱신.
- Testcontainers 기반 로컬 DB 매트릭스(MSSQL/Oracle 포함)와 다른 백엔드 계약 검증, 백업 S3 실패 주입.
- OpenTelemetry/Prometheus 스택 연동 또는 관리형 오류 추적 도입 검토.
- 정기 복원 훈련에서 실제 RTO를 측정해 표에 기록, DAST/CodeQL 결과의 실제 지적 항목 추적.
- 야간 soak 결과 artifact를 분석해 임계값 조정 및 누수 회귀 방지 기준 구체화.
