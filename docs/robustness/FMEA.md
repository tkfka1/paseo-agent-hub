# 제품 강건성 FMEA (1단계 기준선)

영향도(Impact)와 발견도(Detection)는 높음/중간/낮음으로 적고, 발견도가 낮을수록(높음이 좋음) 위험이 크다.
각 항목의 "증거"는 이 저장소에서 해당 동작을 재현하는 테스트나 스크립트를 가리킨다.

| # | 기능/흐름 | 실패 모드 | 사용자 영향 | 발견도 | 완화/설계 | 증거 |
|---|---|---|---|---|---|---|
| 1 | Auto-approve 규칙 평가 (`shared/autoApprovePolicy.ts`, `autoapprove.ts`) | 셸 메타문자(`; & \| $ > < ^ % !` 등)·제어 문자·`..` 경로 우회, 알 수 없는 셸 도구 분류 누락, 서버/UI 규칙 불일치 | 임의 명령 실행(권한 상승) | 높음 | 셸 도구 분류·위험 문자·경로 순회·접두어 검증을 서버와 웹 권한 카드가 공용 모듈로 공유. 셸 규칙은 메타/제어 문자와 `..` 경로 구간 거부, 접두어 경계(단어/`/`) 검사, 알려진 셸 도구는 접두어 필수·명령 입력이 있는 미분류 도구도 기본 거부. 접두어는 인자 샌드박스가 아니며(뒤의 옵션/인자는 허용) 심볼릭 링크·별칭 해석은 범위 밖임을 문서화 | `test/autoapprove.test.ts`, `test/autoapprove.property.test.ts`, `test/autoapprove-rules.test.ts` |
| 2 | Auto-approve 응답/로그 저장 | 허가 응답은 성공했는데 로그 저장 실패 후 같은 요청을 중복 승인, 실패한 응답을 무한 재시도/미처리 거부, 이벤트 없이 일시 오류 재시도 누락, 재시작/재로드 후 늦은 완료가 복원 로그를 덮어씀 | 중복 응답, 추적 불가, 프로세스 종료 | 낮음→높음 | 응답 성공 후에는 handled 표시 유지(로그 실패는 경고만); 실패 응답은 지수 백오프·시도 상한·영구/일시 오류 구분·RPC 타임아웃, 일시 오류는 `unref()` 키별 타이머로 자동 재시도하고 정리/승인/영구 실패/규칙 변경/재로드/에이전트 소실 시 정리. handled는 삽입 순서 Map이며 상한에서는 대기 중이 아닌 승인 완료 항목만 제거(failed/retry/in-flight와 대기 중 approved 보존). 규칙 변경은 더 이상 매칭하지 않는 요청의 재시도만 취소하고 나머지 백오프·시도 횟수 유지. 타임아웃은 결과 미상으로 보아 중복 승인을 피하도록 자동 재시도 안 함. 모든 거부를 안전하게 포맷/포착; 규칙 변경은 저장 성공 후 커밋하고 실패 시 롤백, `committed: true` 쓰기는 메모리/디스크를 함께 커밋, 규칙 변경·로그 저장 직렬화, 재로드 세대 가드 | `test/autoapprove-failure.test.ts`, `test/autoapprove-rules.test.ts` |
| 3 | 파일 스토리지 쓰기 (`storage.ts` FileStorage) | 동시 저장 순서 뒤바뀜/같은 임시 파일 공유, 호출 후 값 변조, 중단으로 반쯤 쓴 파일이나 임시 파일 잔존, rename 후 디렉터리 fsync 실패로 롤백 의미 혼동 | 설정/메모/레코드 손상 | 높음 | 호출 즉시 값 스냅샷·직렬화, 키별 쓰기/삭제 순서 보장, 고유 `wx` 임시 파일 + 파일 fsync + 원자적 rename + (지원 플랫폼) 디렉터리 fsync, 실패 시 임시 파일 정리와 정리 오류 보고, rename 후 fsync 실패는 `committed: true` 오류로 보고, 시작 시 오래된 임시 파일 정리, 디렉터리 0700/파일 0600 | `test/storage.test.ts` 동시/권한/정리 테스트 |
| 4 | 백업/복원 (`backup.ts`, `restore.ts`) | 백업 파일 손상·암호 키 불일치·배열/누락/과거 키 형식·레거시 정책 위반 규칙 때문에 전체 백업 거부·복원 후 메모리 상태가 저장소를 덮어씀·다단계 변경이 복원과 교차해 복원된 상태를 훼손 | 데이터 유실 또는 부분 복원 | 중간 | 형식·생성 시각·전체 키 구조 스키마와 알 수 없는 키/null/배열을 먼저 검증(레거시 autoApprove는 구조만 검증하고 로드 시 정규화/제외), 쓰기 전 이전 값 스냅샷 후 실패 시 역순 롤백(신규 키는 delete, committed 키 포함, 롤백 실패도 보고), HTTP 복원은 백업을 변경 전에 검증하고 공유 게이트로 변경 요청을 막고 다단계 작업/저장을 배수한 뒤 호스트 중지→prepare/무효화→가져오기→모든 상태 서비스(HostStore 포함) 재로드→재연결; prepare 이후 실패하면 실제 저장소 기준으로 모든 서비스(HostStore 포함)를 한 번만 복구 재로드·재연결하고, 그 복구가 실패하면 영구 `failClosed`(run/waitUntilOpen/exclusive 503 `restore_gate_closed`, 대기자 거부, runIfOpen null, 호스트 중지 유지, 재시작 필요, 원래 오류 보존·보고). Board/Host/Automation 변경은 promise 큐로 직렬화하고 비커밋 실패 시 롤백, `HostStore.update`는 새 `SavedHost` 객체로 교체, 배경 타이머 거부는 기록. 복원 왕복 드릴은 메모리 DB에서 재추출 비교 | `test/backup.test.ts`, `test/backup-drill.test.ts`, `test/restore.test.ts`, `test/restore-atomicity.test.ts`, `test/non-committed-writes.test.ts`, `scripts/restore-drill.ts` |
| 5 | 데몬 WebSocket 재연결 (`hosts.ts`) | 끊김 중 명령 전송, 재접속 후 중복 전달 | 메시지 중복/누락, 작업 꼬임 | 중간 | SDK 재연결 + 지수 백오프, 연결 상태/명령 성공률 기록 | `test/reconnect.test.ts` (2단계에서 장애 주입 확장) |
| 6 | 대기 메시지 큐 (`hostQueue.ts`, `stores.ts`) | 재시도/상태 변경 중 같은 메시지 두 번 전송 | 에이전트에 중복 지시 | 중간 | `dispatching` 20초 가드, held 순서 보존, 연결 끊김 시 `reset` | `test/hostqueue.test.ts`, `test/held.test.ts` (2단계 속성/상태기계 확장) |
| 7 | 예약 보내기 (`automation.ts`) | 같은 분에 중복 실행 또는 잘못된 시각에 실행 | 중복/오발송 | 높음 | `lastRun` 분 단위 스탬프, 시간대 계산, `HH:MM`(00~23시/00~59분) 형식 검증, 설정/사용량 상태 변경 직렬화, 배경 타이머 실패 로깅 | `test/automation.test.ts`, `test/automation.property.test.ts` |
| 8 | 업로드 (`uploads.ts`) | 경로 traversal, 크기/MIME 우회, 부분 업로드 잔존 | 임의 파일 접근/디스크 고갈 | 중간 | 허브 업로드 id만 첨부, 서버측 크기·종류 검사 | `test/uploads.test.ts` (2단계 실패 주입 확장) |
| 9 | 다중 DB 백엔드 (`storage.ts`) | 백엔드별 SQL/타입/대용량 바인딩 차이, 삭제 계약 누락 | 저장 실패/데이터 손상 | 낮음 | 공통 `Storage` 계약(get/set/delete), 선택적 실 DB 테스트 | `test/storage.test.ts` `HUB_TEST_DATABASE_URLS` (2단계 Testcontainers 매트릭스) |
| 10 | 인증/세션/passkey (`auth.ts`, `passkeys.ts`) | 세션 재사용, rate limit 우회, 프록시 신뢰 오설정 | 계정 탈취 | 중간 | scrypt, HttpOnly/SameSite, 로그인 rate limit, origin/RP 검증 | `test/auth.test.ts` (2단계 ZAP/STRIDE 점검) |
| 11 | 백그라운드 작업 (`toolJobs.ts`, `automation.ts`, `hostOps.ts`) | 재시작 후 작업 유실, 무한 재시도, 큐 적체 | 설치/예약 작업 미완료 | 낮음 | 호스트별 1개 작업, 타임아웃, 오류 기록 | `test/tools.test.ts`, `test/hostops.test.ts` (2단계 재시작/적체 시나리오) |
| 12 | 관측성 (`/healthz`, Fastify 로그) | 장애 원인을 로그에서 구분 불가 | 복구 시간 증가 | 낮음 | 구조화 로그, `/healthz`에 storage/keepAlive/cache 상태 | 3단계에서 요청·호스트·작업 상관 필드와 지표 추가 |

## 1단계에서 닫은 항목

- #1 auto-approve 셸 우회: 위험 문자/제어 문자/`..` 경로·셸 도구 분류·접두어 경계를 서버/웹 공용 모듈로 단일화하고 결정적 속성 테스트(`fast-check`, 고정 시드)로 고정. 남은 한계(접두어 뒤 임의 옵션/인자, 셸 자체의 별칭/심볼릭 링크 해석)는 문서에 명시.
- #2 auto-approve 응답/로그 실패: 응답 성공 후 로그 저장 실패 시 중복 승인 방지, 실패 응답의 자동 백오프 재시도/상한/타임아웃(결과 미상은 자동 재시도 안 함)/안전한 오류 포맷, 규칙 저장 실패 롤백, 동시 로그 저장 직렬화, 타이머 정리 테스트 추가.
- #3 파일 스토리지: 고유 임시 파일 + 파일/디렉터리 fsync(지원 시) + 원자적 rename, 키별 쓰기 직렬화, 호출 전 스냅샷, 실패/잔여 임시 파일 정리, rename 후 fsync 실패 시 `committed: true` 보고, 권한 강화 테스트.
- #4 백업 복원: 전체 키 구조 스키마 검증(배열/null/미지 키 거부), 레거시 autoApprove 정규화/제외, 실패 시 롤백, HTTP 복원 후 모든 상태 서비스 재로드, 암호화 백업 → 메모리 DB 복원 → 재추출 비교 드릴과 CLI 테스트.
- #7 예약 실행: 시간대 여러 곳·인접 분·형식 오류·요일/once 규칙 속성 테스트와 `runSchedules` 인접 분 테스트.
- 테스트 품질 기준선: Stryker mutation testing 설정(임계값/리포트)과 실행 결과를 `docs/robustness/mutation-baseline.md`에 기록.
