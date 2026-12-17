# 백업·복구 및 장애 대응 런북

## 목표

| 항목 | 목표 | 비고 |
|---|---|---|
| **RPO** (허용 데이터 손실) | 자동 백업 기준 최대 24시간, 위험한 변경 전 수동 백업 권장 | `scheduleBackups`가 시작 60초 후 1회, 이후 24시간마다 실행 |
| **RTO** (복구 목표 시간) | 단일 허브 기준 15분 이내 | 복원 드릴로 실제 시간을 측정해 갱신 |
| 백업 보존 | `HUB_BACKUP_KEEP` 기본 14개 | 디렉터리와 S3 각각 적용 |

백업 대상 키는 `server/backup.ts`의 `KEYS`: hosts, boards, vapid, push, autoApprove, settings, held, scratch, turns, records-notes/ideas/wiki/wiki-history, favoritesConfig, controllerState, automation. **토큰·계정(`account`)·패스키·세션은 백업에 포함되지 않는다.**

## 준비

- 백업 디렉터리(`HUB_BACKUP_DIR`) 또는 S3(`HUB_BACKUP_S3_*`)가 설정되어 있고 최근 파일이 있는지 확인.
- `HUB_ENCRYPTION_KEY`를 설정했다면 **같은 키**를 복구 환경에서도 사용할 수 있어야 함(키 분실 시 `.enc` 복호화 불가).
- 저장소가 파일인지 DB인지 확인: `HUB_DATA_DIR` / `HUB_DATABASE_URL`.
- 복구 전 현재 데이터를 한 번 더 보존(예: `cp -a /var/lib/agent-hub /var/lib/agent-hub.before-restore` 또는 DB 스냅샷).

## 복원 절차

1. **백업 파일 검증(필수)** — 운영 데이터를 건드리지 않고 임시 디렉터리에서 복원 왕복 검증. 최신 백업에는 SHA-256 체크섬이 있어 손상/변조를 복원 전에 거부한다:
   ```sh
   HUB_ENCRYPTION_KEY=... npm run drill:restore -- /path/to/agent-hub-YYYY-MM-DD.json.enc
   ```
   `restore drill OK: N key(s) restored (...) in X ms`가 나와야 한다.
2. 허브를 중지한다(systemd: `sudo systemctl stop agent-hub-web`).
3. 백업을 복원한다.
   - UI에서 **Settings → Backup → 복원**으로 파일 업로드, 또는 기존에 사용하던 것과 같은 환경 변수로 허브를 띄우고 `/api/backup/restore`를 호출한다.
   - 파일 저장소: `HUB_DATA_DIR`의 키 JSON을 덮어쓰는 방식이며, 백업에 없는 키(토큰/계정/세션/썸네일)는 그대로 남는다.
   - DB 저장소: 같은 `HUB_DATABASE_URL`로 복원한다. 백업에 없는 키는 그대로 남는다.
4. 허브를 시작하고 확인한다:
   - `curl -sf http://127.0.0.1:8787/healthz` 및 `/readyz` → `{"ok":true,...}`
   - 로그인 후 **호스트** 화면에서 각 Paseo 데몬이 `online`인지 확인.
   - 대표 데이터 확인: 보드/그룹, 메모장·위키 문서 1개, Auto-approve 규칙과 로그, 즐겨찾기, 자동화 예약.
   - 필요하면 브라우저에서 한 번 수정해 저장이 반영되는지 확인.
5. 복구 완료 시각과 실제 소요 시간(RTO), 데이터 마지막 시점(RPO)을 아래 드릴 기록에 남긴다.

## 드릴 기록

| 날짜 | 유형 | 백업 시점 | 복원 대상 | 결과 | 소요 시간 | 비고 |
|---|---|---|---|---|---|---|
| 2026-12-17 | 단위 자동화 (`test/backup-drill.test.ts`) | 테스트 생성 직후 | 빈 SQLite + 파일 | 통과 (왕복 데이터 일치, 손상/다른 키 거부) | < 1초 | `npm test`에 포함 |
| 2026-12-17 | CLI 스모크 (`npm run drill:restore`) | 4키 암호화 백업 | 임시 파일 저장소 | 통과 (`hosts`, `boards`, `settings`, `records-wiki` 복원) | **23 ms** | 야간 워크플로에서도 단위 드릴 실행 |
| 2026-12-17 | soak 스모크 (`npm run test:soak`, 8초) | — (허브 임시 기동) | HTTP 1508건 / WS 2클라이언트 | 통과: 오류 0, 종료 후 WS 0, FD +2, 힙 +0.3MB, SIGTERM exit 0 | 8초 | 야간 120초 기본 |

**다음 정기 드릴(예: 분기 1회)**: 실제 운영 백업 파일로 위 절차를 수행하고 소요 시간을 측정한다.

## 장애 대응·사후 분석 템플릿

- **탐지**: `/healthz`·`/readyz` 실패, 야간 워크플로 실패, 호스트 오프라인, 사용자 신고 중 무엇으로 알았는가?
- **영향**: 영향 범위(호스트/에이전트/데이터 키), 데이터 손실 여부, 지속 시간.
- **타임라인**: 발생 → 탐지 → 완화 → 복구 시각(UTC/KST).
- **원인**: 직접 원인과 이를 가능하게 한 조건(테스트/모니터링/설계 공백 포함).
- **복구**: 사용한 백업 파일/키/명령, RPO/RTO 실제 값.
- **재발 방지**: 코드 수정, 회귀 테스트, 메트릭/알림, 런북 갱신 항목과 담당자·기한.
- **비난 없는 회고**: 개인 실수보다 시스템·절차의 개선에 집중한다.
