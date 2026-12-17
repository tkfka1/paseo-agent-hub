# Mutation testing 기준선 (Stryker)

대상: `server/autoapprove.ts` (보안 경계라 우선 선정)
테스트 명령: `node --import tsx --test test/autoapprove.test.ts test/autoapprove.property.test.ts test/autoapprove-failure.test.ts test/autoapprove-rules.test.ts`
실행: `npm run test:mutation` (약 1분 10초, concurrency 2)

| 시점 | 뮤턴트 | killed | survived | 점수 |
|---|---:|---:|---:|---:|
| 1단계 초기 (기존 테스트) | 261 | 103 | 158 | **39.46%** |
| 1단계 보강 후 | 261 | 196 | 65 | **75.10%** |

보강 내용: 규칙 추가 검증(셸 접두어 필수·금지 문자), 로그 필드/200개 상한, agent/group/workspace/parent 스코프, 승인 응답 실패 시 재시도와 로그 저장 실패 시 중복 승인 방지, 셸 접두어 우회 속성 테스트.

## 남은 생존 뮤턴트의 큰 범주

- `check()` / `groupOf()`의 방어용 분기(깊이 5 제한, 보드에 없는 그룹 id 무시 등)
- `approve()` 로그 요약의 nullish 대체 경로와 경고 메시지의 상세 필드
- `start()`의 `"agents"` 이벤트 처리 및 기존 에이전트 초기 순회
- `handled` 집합 5000개 초과 시 초기화 경계

다음 단계에서 이 범주를 겨냥해 테스트를 늘리고, `server/hostQueue.ts`·`server/stores.ts`로 대상 파일을 확장한다. 기준선이 낮은 편이므로 `thresholds.break`는 0으로 두었고, 80% 이상 안정화 후 올린다.
