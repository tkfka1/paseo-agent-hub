# 제품 강건성 FMEA (1단계 기준선)

영향도(Impact)와 발견도(Detection)는 높음/중간/낮음으로 적고, 발견도가 낮을수록(높음이 좋음) 위험이 크다.
각 항목의 "증거"는 이 저장소에서 해당 동작을 재현하는 테스트나 스크립트를 가리킨다.

| # | 기능/흐름 | 실패 모드 | 사용자 영향 | 발견도 | 완화/설계 | 증거 |
|---|---|---|---|---|---|---|
| 1 | Auto-approve 규칙 평가 (`autoapprove.ts`) | 셸 메타문자(`; & \| $ > <` 등)로 접두어 우회 | 임의 명령 실행(권한 상승) | 높음 | 셸 규칙은 안전한 문자만 허용, 접두어 경계(단어/`/`) 검사, 기본 거부 | `test/autoapprove.test.ts`, `test/autoapprove.property.test.ts`, `test/autoapprove-rules.test.ts` |
| 2 | Auto-approve 응답/로그 저장 | 허가 응답은 성공했는데 로그 저장 실패 후 같은 요청을 중복 승인 | 중복 응답, 추적 불가 | 낮음→높음 | 응답 성공 후에는 handled 표시 유지, 로그 실패는 경고만; 응답 실패 시에만 재시도 | `test/autoapprove-failure.test.ts` |
| 3 | 파일 스토리지 쓰기 (`storage.ts` FileStorage) | 동시 저장이 같은 임시 파일을 공유하거나 쓰기 중단으로 반쯤 쓴 파일이 최종 파일이 됨 | 설정/메모/레코드 손상 | 높음 | 요청별 고유 임시 파일 + fsync 후 원자적 rename, 실패 시 임시 파일 정리 | `test/storage.test.ts` 동시 쓰기 테스트 |
| 4 | 백업/복원 (`backup.ts`) | 백업 파일 손상·암호 키 불일치·복원 중 일부 키만 기록 | 데이터 유실 또는 부분 복원 | 중간 | 형식/키 검증을 먼저 수행, 복원 왕복 드릴로 재읽기 검증 | `test/backup.test.ts` 복원 드릴 |
| 5 | 데몬 WebSocket 재연결 (`hosts.ts`) | 끊김 중 명령 전송, 첫 디렉터리 조회 실패 후 고착, 업로드 무응답 | 메시지 중복/누락, 호스트가 error 상태로 멈춤 | 중간→높음 | SDK 재연결 + 지수 백오프, 조회 실패 시 클라이언트 정리 후 재시도, 업로드 60초 타임아웃 | `test/reconnect.test.ts`, `test/reconnect-faults.test.ts` |
| 6 | 대기 메시지 큐 (`hostQueue.ts`, `stores.ts`) | 재시도/상태 변경 중 같은 메시지 두 번 전송, 편집 실패 중 메시지 유실 | 에이전트에 중복/누락 지시 | 중간 | `dispatching` 20초 가드, held 순서 보존, 편집 실패 시 원문 복구 롤백 | `test/hostqueue.test.ts`, `test/hostqueue-faults.test.ts`, `test/held.test.ts` |
| 7 | 예약 보내기 (`automation.ts`) | 같은 분에 중복 실행 또는 잘못된 시각에 실행 | 중복/오발송 | 높음 | `lastRun` 분 단위 스탬프, 시간대 계산, 형식 검증 | `test/automation.test.ts`, `test/automation.property.test.ts` |
| 8 | 업로드 (`uploads.ts`) | 경로 traversal, 크기/MIME 우회, 부분 업로드 잔존, 호스트 실패 시 슬롯 고갈 | 임의 파일 접근/디스크 고갈/업로드 불능 | 중간→높음 | 허브 업로드 id만 첨부, 서버측 크기·종류 검사, 실패 시 슬롯 반환·레지스트리 미등록, 조기 종료 본문 400 거부 | `test/uploads.test.ts` |
| 9 | 다중 DB 백엔드 (`storage.ts`) | 백엔드별 SQL/타입/대용량 바인딩 차이, 동시 쓰기 | 저장 실패/데이터 손상 | 낮음→중간 | 공통 `Storage` 계약, CI의 PostgreSQL/MySQL/MariaDB 서비스 컨테이너 | `test/storage.test.ts`, `test/storage-contract.test.ts` |
| 10 | 인증/세션/passkey (`auth.ts`, `passkeys.ts`) | 세션 재사용, rate limit 우회, 프록시 신뢰 오설정 | 계정 탈취 | 중간 | scrypt, HttpOnly/SameSite, 로그인 rate limit, origin/RP 검증 | `test/auth.test.ts` (2단계 ZAP/STRIDE 점검) |
| 11 | 백그라운드 작업 (`toolJobs.ts`, `automation.ts`, `hostOps.ts`) | 재시작 후 작업 유실, 무한 재시도, 큐 적체 | 설치/예약 작업 미완료 | 낮음 | 호스트별 1개 작업, 타임아웃, 오류 기록 | `test/tools.test.ts`, `test/hostops.test.ts` (2단계 재시작/적체 시나리오) |
| 12 | 관측성 (`/healthz`, `/readyz`, `/api/metrics`, Fastify 로그) | 장애 원인을 로그에서 구분 불가, 저장소 장애를 헬스 체크가 놓침 | 복구 시간 증가 | 낮음 | 구조화 로그, `/healthz` liveness, `/readyz` 503, 인증된 Prometheus 지표(HTTP/WS/호스트/업로드) | `test/health.test.ts`, `test/metrics.test.ts`, `e2e/robustness.mjs` |

| 13 | 감사 추적 (`audit.ts`, `/api/audit`) | 권한 변경·자동 승인·복원 등 민감 작업의 사후 추적 불가, 감사 저장 실패로 요청 장애 | 침해/오작동 원인 파악 곤란 | 낮음→중간 | 민감 작업 기록(최근 1000개), 민감 필드 제거, 인증된 조회, 저장 실패는 경고만 | `test/audit.test.ts` |

| 14 | 교차 출처 요청/WS (`origin.ts`) | CSRF·Cross-Site WebSocket Hijacking: 외부 사이트가 쿠키를 실어 API/WS 호출 | 권한 없는 조작/정보 노출 | 중간 | Origin 헤더와 요청 호스트 비교, 불일치 403, `HUB_PUBLIC_URL` 있을 때 해당 origin만 허용 | `test/origin.test.ts` |

## 1단계에서 닫은 항목

- #1 auto-approve 셸 우회: 속성 기반 테스트(`fast-check`)로 불변식 고정.
- #2 auto-approve 로그 실패 시 중복 승인: 응답과 로그 저장을 분리하고 테스트 추가.
- #3 파일 스토리지 동시 저장: 고유 임시 파일 + fsync + 원자적 rename 및 동시 쓰기 테스트.
- #4 백업 복원: 암호화 백업 → 빈 저장소 복원 → 재추출 비교 드릴 테스트와 손상 파일 거부 테스트.
- #7 예약 실행: 시간대/형식/중복 방지 속성 테스트.
- 테스트 품질 기준선: Stryker mutation testing 설정과 초기 실행 결과를 `docs/robustness/mutation-baseline.md`에 기록.
