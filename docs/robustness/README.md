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

## 2단계 후보 (아직 미완)

환경 제약으로 이번 실행에서는 Docker 데몬 접근 권한이 없고 Toxiproxy/k6가 설치되어 있지 않아 아래 통합 검증은 보류했다.

1. `HUB_TEST_DATABASE_URLS` 계약 테스트를 Testcontainers/CI 매트릭스(Postgres/MySQL/MariaDB/MSSQL)로 확장.
2. Toxiproxy 또는 결정적 테스트 더블로 데몬 WebSocket 지연·절단·재시작 중 명령 전송/중복 테스트.
3. 업로드 부분 실패·디스크 부족·호스트 무응답 주입 테스트.
4. Playwright e2e에 오프라인/재연결/업로드 실패 시나리오 추가.
5. k6 부하·소크 기준선(WebSocket 동시 연결, 업로드, 작업 큐 적체).
6. Fastify/DB 작업에 요청·호스트·작업 상관 로그 필드와 `/readyz` 정리.
