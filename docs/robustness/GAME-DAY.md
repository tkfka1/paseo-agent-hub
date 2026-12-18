# Game Day 시나리오 (스테이징/개인 인스턴스용)

실제 운영 데이터가 아닌 별도 테스트 인스턴스에서 수행한다.
각 시나리오는 **주입 → 관찰 → 정상 복귀 확인 → 기록** 순서로 진행하고, 종료 조건을 만족하지 못하면 회고 항목으로 남긴다.

## 안전/격리 준비

- **격리 환경**: 테스트 전용 `HUB_DATA_DIR`(예: `mktemp -d`, 권한 0700)와 테스트용 Paseo 데몬만 사용한다. `HUB_DATABASE_URL`, `HUB_ORACLE_*`, `HUB_BACKUP_DIR`, `HUB_BACKUP_S3_*`, `HUB_PUBLIC_URL`, `HUB_ENCRYPTION_KEY`, `HUB_TRUST_PROXY` 및 상속된 `HUB_*` 환경 변수는 테스트 대상 외에는 비운다. `HUB_TOKEN`도 테스트 전용 값을 쓰거나 첫 시작 시 생성된 임시 토큰만 사용하고 실제 운영 토큰을 넣지 않는다. `HUB_HOST=127.0.0.1`처럼 로컬에만 바인딩하고 방화벽/네트워크로 외부 접근을 막는다.
- **백업/드릴 안전**: `npm run drill:restore -- <백업 파일>`은 `--help`/위치 인자 `<백업 파일>` 형식이며 인메모리 SQLite(`sqlite::memory:`)에서만 왕복 검증하고 실제 허브 데이터를 덮어쓰지 않는다. 복원 파일을 만들었다면 평문이면 권한 0600으로 제한하고 테스트 후 삭제한다. 실제 복원 테스트는 격리 인스턴스에서만 수행한다.
- **권한 변경/정리**: `chmod` 등으로 권한을 바꾼 경우 시나리오 종료 시 원래 권한으로 되돌린다. 테스트 허브/데몬 프로세스를 중지하고 임시 데이터 디렉터리·백업 파일·드릴 산출물을 삭제하며, 남은 포트/프로세스가 없는지 확인한다. 운영 데이터·토큰·실제 백업물을 정리 대상에 포함하지 않는다.

| 시나리오 | 주입 방법 | 관찰할 것 | 통과 기준 |
|---|---|---|---|
| Paseo 데몬 순단 | 테스트 데몬을 잠시 중지하거나 방화벽으로 포트 차단 | 호스트 상태 `offline` 전환, `hub_host_drops_total` 증가, 재시작 후 `online` 복귀 | 드롭 카운트 1회 증가, 재연결 후 에이전트 목록 복구, 허브 재시작 불필요 |
| 허브 재시작 중 대기 메시지 | 에이전트를 busy로 두고 메시지 hold 후 허브 SIGTERM → 재기동 | `held` 저장 키 유지, 재기동 후 `resumeHeld` 전달, 감사 로그 종료 flush | 메시지 중복/유실 없음, SIGTERM 정상 종료, 재기동 후 메시지 전달 |
| 업로드 중 연결 끊김 | 큰 파일 업로드 중 클라이언트 연결을 강제로 끊음(요청 취소/네트워크 차단) | 클라이언트는 정상 응답을 받지 못하지만 서버는 내부적으로 400 `upload_aborted`로 정규화하고 `hub_uploads_total{result="aborted"}`를 정확히 1회 증가시킴(업로드 결과 라벨은 `ok`/`aborted`/`too_large`/`no_memory`/`busy`/`invalid`/`not_found`/`unsupported`/`host_error`, `error` 라벨은 없음). 서버 로그에 처리되지 않은 거부/누수 없음. 슬롯·레지스트리는 외부에 직접 노출되지 않으므로 연속 업로드 성공으로 회복 확인 | `hub_uploads_total{result="aborted"}`가 1회만 증가하고 `result="ok"`는 증가하지 않음, 끊김 후 같은/다른 업로드가 정상 완료(동시성 슬롯 반환 확인), 미처리 예외·이중 계측 없음 |
| 저장소 순단 | `/readyz`는 저장소 **읽기**를 확인하므로 쓰기 권한만 제거하는 것으로는 503이 되지 않는다. DB 백엔드는 테스트 DB 중지/연결 차단, 파일 백엔드는 비루트 테스트 사용자로 `HUB_DATA_DIR` 읽기 불가(chmod 000 후 원복) 또는 저장 파일을 잠시 읽을 수 없게 함 | `/readyz` 503과 `{ok:false, storage, error:"storage_unavailable"\|"storage_timeout"}`(내부 오류·경로 비노출, `Cache-Control: no-store`), 서버 로그 `readiness check failed`에 상세 원인, 저장소 복구 후 200 자동 복귀 | 응답에 민감한 내부 정보 없이 503, 원인은 서버 로그에만 기록, 복구 후 자동 200, 요청 처리 실패가 프로세스 중단으로 번지지 않음, chmod 변경 시 권한 원복 |
| 백업 복원 드릴/실제 복원 | (1) `HUB_ENCRYPTION_KEY=... npm run drill:restore -- /path/to/agent-hub-YYYY-MM-DD.json[.enc]`로 인메모리 왕복 검증. (2) 격리 허브에서 UI 또는 인증된 `POST /api/backup/restore`(`Content-Type: text/plain`)로 실제 복원 | (1) `restore drill OK: N key(s) restored (...) in N ms` 출력(드릴 소요 시간일 뿐 실제 RTO 아님, 손상/다른 키/체크섬 불일치 거부). (2) 실제 복원 후 데이터 스팟 체크(보드/기록/Auto-approve/즐겨찾기/자동화), `backup.restore` 감사 항목, 실제 소요 시간(RTO)과 마지막 성공 자동 백업 시점(RPO) 기록 | 드릴은 손상/다른 키/체크섬 불일치를 거부하고 왕복 데이터 일치. 실제 복원은 데이터 일치·호스트 재연결·감사 기록까지 확인하고 측정 RTO를 기록. **15분 목표는 아직 실측 검증 목표이며 통과 기준으로 자동 충족되지 않음**. 체크섬은 무키 SHA-256 선택 필드라 제거/재계산·악의적 변조는 보장하지 않음 |
| 백업 체크섬 불일치/부분 복원 롤백 | (1) 최신 백업 JSON의 `data`를 편집하거나 `checksum`을 다른 64자리 hex로 바꾼 평문/암호화 사본을 만들어 `drill:restore`로 검증. (2) 격리 허브의 대상 키 쓰기가 중간에 실패하도록(예: 데이터 디렉터리/DB 권한 또는 저장소 오류) 기존 키와 신규 키가 함께 든 백업으로 `POST /api/backup/restore` 실행 | (1) 드릴은 체크섬 불일치를 손상/단순 편집으로 비정상 종료(스택 없음)로 거부하며, 체크섬 제거/재계산은 허용되는 한계임을 확인. (2) 이미 덮어쓴 키는 이전 값으로 복원되고 신규 키는 삭제됨. 롤백 자체가 실패하면 오류/감사에 `restore_rollback_failed`·`failedKeys`/`rollbackFailures`·`rollbackFailed`가 남고, 가져오기/재로드 실패는 `backup.restore_failed`로 감사됨. 복원 중 쓰기 경합 가능성과 복원 전 보존 사본 필요성 확인 | 드릴은 체크섬 불일치에서 exit 1과 손상 메시지, 실제 복원 실패 시 부분 복원 잔존 없음(또는 롤백 실패가 구조적으로 보고됨), 감사 기록과 데이터 일치 확인 |
| 감사 로그 지속·복원 | 로그인/규칙 변경/권한 응답 등 민감 작업 수행 후 `/api/audit` 확인 → 허브 SIGTERM 후 재기동 → 이전 시점 백업을 실제 복원. 반복적인 무인증 `POST /api/logout`도 호출 | `auditLog`가 재시작 후에도 유지(최신순, 1000개 상한), 백업에는 `auditLog`가 포함되지 않아 복원 시 현재 로그가 유지되고 `backup.restore`/실패 시 `backup.restore_failed`가 추가됨. 무인증 로그아웃은 감사 항목을 만들지 않음. `/api/audit`는 인증 없으면 401, `Cache-Control: no-store` | 민감 작업이 재시작 전후로 남아 있고, 복원 전후 로그가 사라지거나 백업의 과거 로그로 덮이지 않음, 복원 결과가 감사에 남음, 무인증 로그아웃 연타로 로그가 늘지 않음 |
| WebSocket 단절 | 브라우저 DevTools에서 오프라인 전환 또는 소켓 종료 | 배너 "다시 연결하는 중" → "실시간 연결됨", `hub_ws_connections` 복귀 | 열린 WS 수가 실제 연결 수와 일치 |
| 교차 출처 요청/WS 차단 | (1) 격리 허브에 악성 `Origin: https://evil.example`과 `X-Forwarded-Host: evil.example`로 정적/`/healthz`/`/api/*` HTTP 요청과 `/api/ws` 업그레이드를 보낸다. 프록시 신뢰 설정을 바꿔 미신뢰 피어의 스푸핑과 신뢰 피어의 append 체인(`evil.example, <허브 호스트>`, `Origin: evil.example`)을 각각 확인한다. (2) 같은 Origin과 `Origin` 없는 요청/WS를 인증 유무와 함께 보낸다. (3) `HUB_PUBLIC_URL`을 다른 scheme/호스트로 설정했을 때 거부되는지, 무효 값(경로·자격증명 등)으로 시작 시 fail-fast하는지 확인한다 | 악성 요청/WS는 인증 전 403 `bad_origin` JSON, `Cache-Control: no-store`, 공통 보안 헤더·`x-request-id`, `Access-Control-Allow-Origin` 없음, 데이터/상태 변경 없음. 같은 Origin과 Origin 없는 요청은 정상(인증 없는 `/api/*`는 401). `HUB_PUBLIC_URL` 불일치는 403, 잘못된 값은 시작 실패 | 403 응답 헤더/본문과 메트릭 403 기록 확인, 정상 요청/WS 복구, `HUB_PUBLIC_URL` 오설정 시 서버가 리스닝하지 않고 명확한 오류로 종료 |

## 기록 양식

- 일시/참여자:
- 시나리오/주입 명령(환경 격리 방법 포함):
- 탐지까지 걸린 시간, 복구까지 걸린 시간:
- 관찰한 메트릭/로그:
- 정리/권한 원복 확인:
- 예상과 달랐던 점과 후속 작업(담당/기한):
