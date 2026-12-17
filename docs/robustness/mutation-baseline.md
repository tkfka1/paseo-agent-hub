# Mutation testing 기준선 (Stryker)

대상: `server/autoapprove.ts` (보안 경계라 우선 선정)
테스트 명령: `node --import tsx --test test/autoapprove*.test.ts` (glob, `stryker.conf.json`)
실행: `npm run test:mutation` (concurrency 4, 리포트 `reports/mutation/mutation.{json,html}`, 약 10분)
속성 테스트는 고정 기본 시드(`test/property.ts`)로 재현 가능하며 `FAST_CHECK_SEED`로 바꿀 수 있다.

| 시점 | 뮤턴트 | killed | timeout | survived | 점수 |
|---|---:|---:|---:|---:|---:|
| 1단계 초기 (기존 테스트) | 261 | 103 | 0 | 158 | **39.46%** |
| 리뷰 전 1차 보강 후 | 261 | 196 | 0 | 65 | **75.10%** |
| PR 리뷰 반영 후 (현재 기준선) | 813 | 457 | 106 | 250 | **69.25%** |

점수는 `(killed + timeout) / total`이다. 리뷰 반영 후 총 뮤턴트가 813개로 늘었고(스키마 검증·오류 메시지·재시도/백오프/타임아웃·LRU·롤백/직렬화 등 분기 추가), 새 분기의 문자열/경계 뮤턴트 일부가 생존해 비율은 69.25%로 내려갔다. 회귀 게이트는 `thresholds.break: 65`로 고정했고, Nightly가 리포트 artifact를 올린다.

## 남은 생존 뮤턴트의 큰 범주

- 검증/오류 문구와 방어적 분기(`formatError`, 옵션 범위 검사, `statusOf`, 스키마 issue 문자열)
- `check()`/`groupOf()`/`inScope()`의 방어용 분기와 보드에 없는 그룹 id 무시
- 로그 요약의 nullish 대체 경로와 경고 상세 필드, 로그 200개 상한 경계
- `handled` 상한/정리와 `start()`의 이벤트 등록·초기 순회

다음 단계에서 이 범주를 겨냥해 테스트를 늘리고, `server/hostQueue.ts`·`server/stores.ts`로 대상 파일을 확장한다. 75% 이상 안정화 후 `thresholds.break`를 올린다.
