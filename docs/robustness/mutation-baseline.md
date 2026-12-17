# Mutation testing 기준선 (Stryker)

실행: `npm run test:mutation` (concurrency 2)
대상: `server/autoapprove.ts`, `server/hostQueue.ts`, `server/stores.ts`
테스트 명령: `node --import tsx --test test/autoapprove.test.ts test/autoapprove.property.test.ts test/autoapprove-failure.test.ts test/autoapprove-rules.test.ts test/hostqueue.test.ts test/hostqueue-faults.test.ts test/held.test.ts`

## 1차 (1단계) — `autoapprove.ts`만

| 시점 | 뮤턴트 | killed | survived | 점수 |
|---|---:|---:|---:|---:|
| 1단계 초기 (기존 테스트) | 261 | 103 | 158 | **39.46%** |
| 1단계 보강 후 | 261 | 196 | 65 | **75.10%** |

보강 내용: 규칙 추가 검증(셸 접두어 필수·금지 문자), 로그 필드/200개 상한, agent/group/workspace/parent 스코프, 승인 응답 실패 시 재시도와 로그 저장 실패 시 중복 승인 방지, 셸 접두어 우회 속성 테스트.

## 2차 (2단계) — 3개 파일로 확장

2026-12-17 실행, 약 5분 12초.

| 파일 | 뮤턴트 | killed | timeout | survived | 점수 |
|---|---:|---:|---:|---:|---:|
| 전체 | 571 | 399 | 28 | 156 | **73.24%** |
| `server/autoapprove.ts` | 261 | 196 | 0 | 65 | 75.10% |
| `server/hostQueue.ts` | 217 | 129 | 21 | 67 | 69.12% |
| `server/stores.ts` | 97 | 74 | 7 | 24 | 77.14% |

2단계에서 추가한 테스트: 편집 중 withdraw/resend 실패 시 원문 복구 롤백, 실패한 held 전달 재시도·중복 방지.

## 남은 생존 뮤턴트의 큰 범주

- `autoapprove.ts`: `groupOf()`의 방어 분기(깊이 5 제한, 보드에 없는 그룹 id 무시), `check()`/`start()`의 이벤트 순회, 로그 요약의 nullish 대체 경로
- `hostQueue.ts`: 오래된 상태/시간 가드, 일부 Paseo 큐 구독 해제 경로, edit의 예외 분기
- `stores.ts`: 첨부가 없는 경우의 객체 스프레드와 옵셔널 체이닝, TurnStore 정렬 경계

기준선이 80% 미만이므로 `thresholds.break`는 0으로 두고 야간 리포트로 운영한다. 80% 이상 안정화 후 PR 게이트로 올린다.
