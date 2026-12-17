# Mutation testing 기준선 (Stryker)

대상: `server/autoapprove.ts`, `server/hostQueue.ts`, `server/stores.ts`
테스트 명령: `node --import tsx --test test/autoapprove*.test.ts test/hostqueue*.test.ts test/held.test.ts` (glob, `stryker.conf.json`)
실행: `npm run test:mutation` (concurrency 4, 리포트 `reports/mutation/mutation.{json,html}`, 약 10분)
속성 테스트는 고정 기본 시드(`test/property.ts`)로 재현 가능하며 `FAST_CHECK_SEED`로 바꿀 수 있다.

## 1차 (1단계) — `autoapprove.ts`

| 시점 | 뮤턴트 | killed | timeout | survived | 점수 |
|---|---:|---:|---:|---:|---:|
| 1단계 초기 (기존 테스트) | 261 | 103 | 0 | 158 | **39.46%** |
| 리뷰 전 1차 보강 후 | 261 | 196 | 0 | 65 | **75.10%** |
| PR 리뷰 반영 후 (현재 autoapprove 기준선) | 813 | 457 | 106 | 250 | **69.25%** |

점수는 `(killed + timeout) / total`이다. PR 1 리뷰 반영 후 총 뮤턴트가 813개로 늘었고(스키마 검증·오류 메시지·재시도/백오프/타임아웃·정리/롤백/직렬화 등 분기 추가), 새 분기의 문자열/경계 뮤턴트 일부가 생존해 비율은 69.25%로 내려갔다. 회귀 게이트는 `thresholds.break: 65`로 고정했고, Nightly가 리포트 artifact를 올린다.

## 2차 (2단계) — 3개 파일로 확장

2026-12-17 실행, 약 5분 12초. 이 측정은 PR 1 리뷰 반영 전 `autoapprove.ts` 코드 기준이므로 참고값이며, 현재 `autoapprove.ts` 기준선은 위 1차 표의 69.25%이다.

| 파일 | 뮤턴트 | killed | timeout | survived | 점수 |
|---|---:|---:|---:|---:|---:|
| 전체 | 571 | 399 | 28 | 156 | **73.24%** |
| `server/autoapprove.ts` (리뷰 반영 전) | 261 | 196 | 0 | 65 | 75.10% |
| `server/hostQueue.ts` | 217 | 129 | 21 | 67 | 69.12% |
| `server/stores.ts` | 97 | 74 | 7 | 24 | 77.14% |

2단계에서 추가한 테스트: 편집 중 withdraw/resend 실패 시 원문 복구 롤백, 실패한 held 전달 재시도·중복 방지.

## 남은 생존 뮤턴트의 큰 범주

- 검증/오류 문구와 방어적 분기(`formatError`, 옵션 범위 검사, `statusOf`, 스키마 issue 문자열)
- `check()`/`groupOf()`/`inScope()`의 방어용 분기와 보드에 없는 그룹 id 무시
- 로그 요약의 nullish 대체 경로와 경고 상세 필드, 로그 200개 상한 경계
- `handled` 상한/정리와 `start()`의 이벤트 등록·초기 순회
- `hostQueue.ts`: 오래된 상태/시간 가드, 일부 Paseo 큐 구독 해제 경로, edit의 예외 분기
- `stores.ts`: 첨부가 없는 경우의 객체 스프레드와 옵셔널 체이닝, TurnStore 정렬 경계

현재 회귀 게이트는 `thresholds.break: 65`이며, 2단계에서 테스트를 늘린 뒤 75% 이상 안정화하면 단계적으로 올린다.
