# 백업·복구 및 장애 대응 런북

## 목표

| 항목 | 목표 | 비고 |
|---|---|---|
| **RPO** (허용 데이터 손실) | 자동 백업 기준 최대 24시간, 위험한 변경 전 수동 백업 권장 | `scheduleBackups`가 시작 60초 후 1회, 이후 24시간마다 실행. 허브가 계속 실행 중이고 예약 실행이 성공한다는 가정이며, 실행 실패는 로그만 남기고 다음 주기까지 재시도하지 않음. 중지 중 놓친 백업도 자동으로 따라잡지 않음 |
| **RTO** (복구 목표 시간) | 단일 허브 기준 15분 이내 목표(아직 실제 운영 드릴로 검증되지 않음) | 단위/CLI 인메모리 드릴은 수 초 이내지만 이는 파싱·복호화·인메모리 SQLite 복원·비교·재추출 시간일 뿐 실제 서비스 복구 시간이 아니다. 실제 데이터 규모 복구 시간은 미측정이며 정기 드릴에서 실측해 갱신 |
| 백업 보존 | `HUB_BACKUP_KEEP` 기본 14개 | 디렉터리와 S3 각각 적용 |

백업 대상 키는 `server/backup.ts`의 `KEYS`: hosts, boards, vapid, push, autoApprove, autoApproveLog, settings, held, scratch, turns, records-notes/ideas/wiki/wiki-history, favoritesConfig, controllerState, automation, automation-sent. **토큰(`token`)·계정(`account`)·세션(`sessions`, `sessionEpoch`)·패스키(`passkeys`, `passkeyUser`)·썸네일/파일 메타(`thumbs-index`, `files-*`)·감사 로그(`auditLog`)는 백업에 포함되지 않는다.** 감사 로그는 복원 시 현재 로그를 유지하고 복원 시도 결과(`backup.restore`/`backup.restore_failed`)를 새로 기록한다. 저장소 마이그레이션용 `copy-storage`는 `auditLog`를 포함해 복사한다.

백업 파일에는 암호화하지 않은 한 Paseo 데몬 비밀번호와 사용자 데이터가 들어 있다. 다운로드한 파일과 디렉터리/S3 백업물은 비밀로 취급해 권한을 제한하고, 평문 `.json`을 오래 보관하지 않는다. 최신 백업의 `checksum`은 정렬된 `data` 기준 무키 SHA-256으로 우발적 손상·단순 편집 탐지용일 뿐 악의적 변조 방지가 아니다: 제거하면 구버전으로 보여 허용되고 재계산도 가능하며 `createdAt`/`format`/`version` 메타데이터와 최신성은 보호하지 않는다.

## 준비

- 백업 디렉터리(`HUB_BACKUP_DIR`) 또는 S3(`HUB_BACKUP_S3_*`)가 설정되어 있고 최근 파일이 있는지 확인한다. `HUB_ENCRYPTION_KEY`가 설정된 허브가 만든 자동 백업은 `.json.enc`다.
- `HUB_ENCRYPTION_KEY`를 설정했다면 **같은 키**를 복구 환경에서도 사용할 수 있어야 한다(키 분실 시 `.enc` 복호화 불가). 키를 명령줄에 직접 쓰면 셸 히스토리에 남으므로 제한된 환경 파일이나 시크릿 저장소에서 불러온다(예: root가 아닌 운영자가 읽을 수 있는 권한으로 환경 파일을 준비하고 `set -a; . /path/to/env; set +a`).
- 저장소가 파일인지 DB인지 확인한다: `HUB_DATA_DIR` / `HUB_DATABASE_URL`. 파일 저장소를 백업/복사할 때는 쓰기 도중 파일을 복사하지 않도록 허브를 잠시 중지하거나 파일시스템 스냅샷을 사용한다.
- 복원 드릴(`npm run drill:restore`)은 `tsx` 등 dev 의존성이 필요하며 프로덕션 Docker 이미지에는 포함되지 않는다. 저장소 체크아웃에서 실행하거나 dev 의존성이 있는 운영 도구 환경에서 실행한다.
- 복구 전 현재 데이터를 한 번 더 보존한다: 파일 저장소는 허브를 잠시 중지한 뒤 `cp -a /var/lib/agent-hub /var/lib/agent-hub.before-restore`(또는 일관된 스냅샷), DB는 스냅샷/덤프. 이 복사본은 백업 복원 자체가 실패했을 때의 되돌림 수단이다.

## 복원 절차

1. **백업 파일 검증(필수)** — 운영 데이터를 건드리지 않고 임시 SQLite 메모리에서 복원 왕복 검증. 최신 백업에는 정렬된 데이터 기준 SHA-256 체크섬이 있어 우발적 손상이나 단순 편집(체크섬 불일치)을 복원 전에 400 `backup_corrupt`로 거부한다. 이 체크섬은 무키 SHA-256 선택 필드라 **악의적 변조 방지가 아니다**: 체크섬을 제거하면 구버전 백업처럼 보여 허용되고, 데이터를 바꾼 뒤 재계산해도 통과하며, `createdAt`/`format`/`version` 봉투 메타데이터와 최신성은 보호하지 않는다. 체크섬 없는 구버전 백업은 형식/구조 검증만 하고 무결성 미검증 상태로 복원한다:
   ```sh
   # HUB_ENCRYPTION_KEY는 시크릿 저장소/환경 파일에서 export한 뒤 실행
   npm run drill:restore -- /path/to/agent-hub-YYYY-MM-DD.json.enc
   ```
   `restore drill OK: N key(s) restored (<keys>) in <N> ms`가 나와야 한다. 손상/다른 키/형식 오류/체크섬 불일치(단순 편집 포함)는 여기서 거절된다. 뒤의 `in N ms`는 파일 읽기·파싱/복호화·인메모리 SQLite 열기·가져오기·검증·재추출까지의 드릴 소요 시간이며, 서비스 재시작과 UI/호스트 재연결을 포함한 실제 복구 RTO가 아니다.
2. 허브가 **실행 중인 상태**에서 UI의 **Settings → Backup → 복원**으로 파일을 업로드하거나, 같은 환경 변수(`HUB_ENCRYPTION_KEY`, 저장소 설정)로 실행 중인 허브의 `/api/backup/restore`를 호출한다. 허브를 중지한 상태에서는 UI/API 복원을 호출할 수 없으므로 중지 후 파일을 직접 덮어쓰는 대신, 아래 온라인 복원을 사용하고 원본 보존용 복사본만 허브를 잠시 중지해 만든다.
   - API는 `/api/*` 인증 대상이므로 `Authorization: Bearer <HUB_TOKEN>` 또는 세션 쿠키가 필요하다. 암호화 백업 텍스트와 평문 JSON 모두 `Content-Type: text/plain`으로 보낼 수 있고 본문 상한은 20MB다(JSON 객체를 보내면 `application/json`도 가능).
   ```sh
   curl -sf -X POST http://127.0.0.1:8787/api/backup/restore \
     -H "Authorization: Bearer $HUB_TOKEN" \
     -H "Content-Type: text/plain" \
     --data-binary @/path/to/agent-hub-YYYY-MM-DD.json.enc
   ```
   - 복원 엔드포인트를 포함한 모든 HTTP/WS 요청은 `Origin` 헤더가 있으면 교차 출처 검사를 받는다: 신뢰 프록시 기반 `request.protocol`+`request.host`(또는 `HUB_PUBLIC_URL`의 단일 origin)와 다르거나 http(s) origin-only 형식이 아니면 인증 전에 403 `bad_origin`(`Cache-Control: no-store`)이다. `curl`처럼 `Origin` 헤더가 없는 요청은 허용되어 SameSite=Lax 세션 쿠키/인증 헤더에 의존한다(별도 CSRF 토큰은 없는 잔여 위험). 리버스 프록시 뒤에서 복원 API를 호출할 때 Host(포트 포함)가 보존되지 않거나 `HUB_PUBLIC_URL`이 실제 공개 origin과 다르면 브라우저/도구의 Origin이 403으로 거부될 수 있으므로 복원 전에 같은 Origin(또는 Origin 없는 관리 curl)으로 도달 가능한지 확인하고, 신뢰할 수 있는 관리 네트워크에서 호출하며 토큰을 노출하지 않는다.
      - 복원은 봉투·체크섬(있는 경우)을 키 구조 검사보다 먼저 검증하고(변경 전), 공유 복원 게이트로 실행 중 변경 요청과 다단계 작업/저장을 배수한 뒤 호스트 중지→가져오기→모든 상태 서비스 재로드→호스트 재연결 순서로 진행한다. 이전 값 스냅샷 후 일부 쓰기 실패 시 이미 덮어쓴 키를 역순으로 롤백한다(신규 키는 삭제, rename 후 fsync 실패 등 `committed: true`로 보고된 쓰기도 롤백 대상). 가져오기 실패 또는 가져오기 커밋 후 재로드 실패로 롤백 자체가 실패하면 `restore_rollback_failed`(원래 statusCode/code 보존)와 `failedKeys`/`rollbackFailures`/`rollbackFailed`를 오류·감사 로그에 구조적으로 남기며, 실패한 키의 복구는 보장되지 않으므로 복원 전 보존 사본을 유지한다. 복원은 실행 중 서비스 쓰기와 원자적이지 않다(가져오기~재로드 사이 쓰기와 경합): 가능하면 유지보수 시간에 쓰기를 멈추거나 호스트를 중지한 상태에서 실행하고 복원 중 사용자/자동화 쓰기를 피한다. 성공하면 상태 서비스와 호스트 연결을 재로드하므로 실행 중인 허브에 바로 반영된다(호스트 메트릭 시리즈도 현재 호스트 목록에 맞게 조정됨). prepare 이후 실패하면 실제 저장소 기준으로 모든 서비스(HostStore 포함)를 한 번만 복구 재로드·재연결하고, 이 복구마저 실패하면 게이트를 영구 `failClosed`(이후 변경 503 `restore_gate_closed`, 호스트 중지 유지·재시작 필요)한다. 구조/가져오기/재로드/롤백이 실패해도 감사 로그에 `backup.restore_failed`가 남고(가져오기가 커밋된 뒤 재로드만 실패했거나 롤백이 실패한 경우 `keys` 포함, 롤백 실패 시 `rollbackFailed: true` 포함), 감사 기록 실패가 복원 요청을 깨지 않는다.
   - 파일 저장소: `HUB_DATA_DIR`의 백업 대상 키 JSON을 덮어쓰며, 백업에 없는 키(토큰/계정/세션/패스키/썸네일)는 그대로 남는다. DB 저장소: 같은 `HUB_DATABASE_URL`에 쓰며 백업에 없는 키는 그대로 남는다.
3. 복원 후 확인한다:
   - `curl -sf http://127.0.0.1:8787/healthz` 및 `/readyz` → `{"ok":true,...}` (`/healthz`는 liveness, `/readyz`는 저장소 준비 상태 확인)
   - 같은 환경이면 기존 토큰/계정/세션으로, **새 환경이면** 첫 시작 시 생성된 새 액세스 토큰(`dataDir/token` 또는 최초 콘솔 출력)으로 로그인한다. 백업에 토큰·계정·패스키·세션이 없으므로 새 환경에서는 계정/패스키를 다시 설정해야 하고 기존 세션은 없다.
   - 로그인 후 **호스트** 화면에서 각 Paseo 데몬이 `online`인지 확인한다. 브라우저 페이지와 실시간 WebSocket이 403 `bad_origin` 없이 연결되는지도 확인한다(프록시 Host/포트 불일치·잘못된 `HUB_PUBLIC_URL` 조기 발견).
   - 교차 출처 보호가 살아 있는지 악성 `Origin`으로 `curl -H "Origin: https://evil.example" -H "X-Forwarded-Host: evil.example" -H "Authorization: Bearer $HUB_TOKEN" http://127.0.0.1:8787/api/backup/restore` 같은 요청이 인증/복원 전에 403 `bad_origin`과 `Cache-Control: no-store`를 반환하는지 확인한다(정상 복원 요청은 Origin 없이 또는 같은 Origin으로 수행).
   - 대표 데이터 확인: 보드/그룹, 메모장·위키 문서 1개, Auto-approve 규칙과 로그, 즐겨찾기, 자동화 예약.
   - 필요하면 브라우저에서 한 번 수정해 저장이 반영되는지 확인한다.
4. 복구 완료 시각과 실제 소요 시간(RTO), 데이터 마지막 시점(RPO, 마지막 성공 자동 백업 시각 기준)을 아래 드릴 기록에 남긴다.

## 드릴 기록

| 날짜 | 유형 | 백업 시점 | 복원 대상 | 결과 | 소요 시간 | 비고 |
|---|---|---|---|---|---|---|
| 2026-12-17 | 단위 자동화 (`test/backup-drill.test.ts`) | 테스트 생성 직후 | 빈 SQLite + 파일 | 통과 (왕복 데이터 일치, 손상/다른 키 거부) | < 1초 | `npm test`에 포함, 실제 RTO 아님 |
| 2026-12-17 | CLI 스모크 (`npm run drill:restore`) | 6키 암호화/평문 백업 (`hosts`, `boards`, `settings`, `records-wiki`, `records-wiki-history`, `automation`) | 임시 SQLite 메모리 | 통과 (평문/암호화 복원, 다른 키/손상 거부, 도움말/오류 종결, 출력 끝 `in N ms` 확인) | 출력된 `in N ms` (수 초 이내) | 야간 워크플로에서도 단위 드릴 실행. 타이밍은 인메모리 드릴 소요 시간이며 실제 RTO 아님 |

**다음 정기 드릴(예: 분기 1회)**: 실제 운영 백업 파일로 위 절차를 수행하고 소요 시간을 측정해 RTO 목표를 검증·갱신한다.

## soak 검증 기록 (백업·복원 드릴 아님)

soak 결과는 백업·복원 RTO 근거가 아니므로 위 드릴 표와 분리해 기록한다. 스크립트 기본 duration은 60초이고 야간 워크플로는 `SOAK_DURATION_SEC=120`, CI 스모크는 2초로 실행한다.

| 날짜 | 실행 | 결과 | 비고 |
|---|---|---|---|
| 2026-12-17 | `SOAK_DURATION_SEC=2 npm run test:soak` | 통과: HTTP 368건 오류 0, WS 2/2 연결·2/2 응답, ping/pong 8/8, 종료 후 WS 0, FD 28→28, 힙 +12.9MB, SIGTERM exit 0 | Linux `/proc/<pid>/fd` 필요, 로컬 기본 60초/야간 120초/CI 2초 |

## 장애 대응·사후 분석 템플릿

- **탐지**: `/healthz`·`/readyz` 실패, 야간 워크플로(mutation/security/restore-drill/soak/DAST 등) 실패, 호스트 오프라인, 사용자 신고 중 무엇으로 알았는가?
- **영향**: 영향 범위(호스트/에이전트/데이터 키), 데이터 손실 여부, 지속 시간.
- **타임라인**: 발생 → 탐지 → 완화 → 복구 시각(UTC/KST).
- **원인**: 직접 원인과 이를 가능하게 한 조건(테스트/모니터링/설계 공백 포함).
- **복구**: 사용한 백업 파일/키/명령, RPO/RTO 실제 값.
- **재발 방지**: 코드 수정, 회귀 테스트, 메트릭/알림, 런북 갱신 항목과 담당자·기한.
- **비난 없는 회고**: 개인 실수보다 시스템·절차의 개선에 집중한다.
