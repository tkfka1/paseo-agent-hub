# 모니터링·알림 가이드

## 엔드포인트

| 경로 | 인증 | 용도 |
|---|---|---|
| `GET /healthz` | 없음 | liveness (프로세스가 살아 있는지, Docker HEALTHCHECK) |
| `GET /readyz` | 없음 | readiness (저장소 읽기 성공 시 200, 실패 시 503) |
| `GET /api/metrics` | 세션 또는 `Authorization: Bearer <HUB_TOKEN>` | Prometheus text (0.0.4) |
| `GET /api/audit` | 세션 또는 `Authorization: Bearer <HUB_TOKEN>` | 감사 로그 최신순 (`limit` 1~1000, 기본 200) |

`/api/metrics`는 기존 `/api/*` 인증 훅으로 보호되므로 Prometheus 설정에 Bearer 토큰을 넣는다.

## 주요 메트릭

- `hub_http_requests_total{method,route,status}` — 라우트 패턴 기준(원시 URL 아님) 요청 수
- `hub_http_request_duration_seconds` — 히스토그램 (`le` 버킷, `_sum`, `_count`)
- `hub_ws_connections` — 현재 열린 브라우저 WebSocket 수
- `hub_host_online{host}` — 호스트별 온라인 1/오프라인 0
- `hub_host_drops_total{host}` — 연결 드롭 누적(재연결 시도 포함)
- `hub_uploads_total{result="ok|error"}` — 채팅 파일 업로드 결과
- `hub_process_uptime_seconds`, `hub_process_memory_rss_bytes`, `hub_process_memory_heap_used_bytes`

모든 HTTP 응답에는 `x-request-id`가 붙고, Fastify 로그의 `reqId`와 같은 값이다. 업로드/도구 작업 로그에는 `hostId`, `agentId` 등이 함께 남는다.

## Prometheus 스크레이프 예시

```yaml
scrape_configs:
  - job_name: paseo-agent-hub
    metrics_path: /api/metrics
    scheme: https
    static_configs:
      - targets: ["hub.example.com"]
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/hub-token
```

## 알림 규칙 예시

```yaml
groups:
  - name: agent-hub
    rules:
      - alert: AgentHubDown
        expr: up{job="paseo-agent-hub"} == 0
        for: 2m
        labels: { severity: critical }
      - alert: AgentHubNotReady
        expr: probe_success{job="blackbox-hub-readyz"} == 0
        for: 2m
      - alert: AgentHubHostOffline
        expr: hub_host_online == 0
        for: 10m
      - alert: AgentHubHttp5xx
        expr: |
          sum(rate(hub_http_requests_total{status=~"5.."}[5m]))
          / clamp_min(sum(rate(hub_http_requests_total[5m])), 1e-9) > 0.02
        for: 5m
      - alert: AgentHubSlowP95
        expr: |
          histogram_quantile(0.95,
            sum(rate(hub_http_request_duration_seconds_bucket[5m])) by (le)
          ) > 2
        for: 10m
      - alert: AgentHubUploadFailures
        expr: increase(hub_uploads_total{result="error"}[15m]) > 0
      - alert: AgentHubMemoryHigh
        expr: hub_process_memory_rss_bytes > 1.5e9
        for: 15m
```

`/readyz`는 blackbox exporter나 외부 업타임 모니터로 주기 확인하는 것을 권장한다.

## 로그·부하 확인

- `npm run test:load`: 인증된 `/api/state`와 `/api/ws` ping/pong 지연을 측정 (`HUB_URL`, `HUB_TOKEN` 필요).
- `npm run build && npm run test:soak`: 임시 허브를 띄워 HTTP/WS 트래픽을 보내고 힙·RSS·FD·WebSocket 누수와 SIGTERM 정상 종료를 확인. 야간 워크플로에서 120초로 실행.
- soak의 기본 임계값: 힙 증가 64MB, RSS 증가 128MB, FD 증가 32개, 종료 후 열린 WS 0개.
