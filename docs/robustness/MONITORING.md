# 모니터링·알림 가이드

## 엔드포인트

| 경로 | 인증 | 용도 |
|---|---|---|
| `GET /healthz` | 없음 | liveness (프로세스가 살아 있는지, Docker HEALTHCHECK). 응답에 `storage.kind`, Oracle `lastKeepAlive`, timeline cache 통계가 포함됨 |
| `GET /readyz` | 없음 | readiness (저장소 읽기 성공 시 200, 실패 시 503, `Cache-Control: no-store`) |
| `GET /api/metrics` | 세션 또는 `Authorization: Bearer <HUB_TOKEN>` | Prometheus text (0.0.4, `Cache-Control: no-store`) |
| `GET /api/audit` | 세션 또는 `Authorization: Bearer <HUB_TOKEN>` | 감사 로그 최신순 (`limit` 1~1000, 기본 200) |

`/api/metrics`는 기존 `/api/*` 인증 훅으로 보호되므로 Prometheus 설정에 Bearer 토큰이 필요하다. 이때 쓰는 토큰은 전체 권한을 가진 `HUB_TOKEN`이므로 아래 보안 지침을 따른다. `/healthz`는 비인증 엔드포인트이며 비밀 값은 없지만 저장소 종류·keepalive·캐시 통계를 노출하므로 필요하면 네트워크 경계로 접근을 제한한다.

## 주요 메트릭

- `hub_http_requests_total{method,route,status}` — 라우트 패턴 기준(원시 URL 아님, 미매칭은 `unmatched`) 완료 HTTP 응답 수
- `hub_http_request_duration_seconds` — 히스토그램 (`le` 버킷, `_sum`, `_count`)
- `hub_ws_connections` — 현재 열린 브라우저 WebSocket 수 (`/api/ws`; 클라이언트가 없으면 sample line이 없을 수 있음)
- `hub_host_online{host}` — 호스트별 온라인 1/비온라인 0. **비활성화(`disabled`) 호스트는 시리즈를 내보내지 않으므로** 오프라인 알림이 오발화하지 않는다(다시 활성화하면 connecting/offline 상태로 0이 다시 나타남)
- `hub_host_drops_total{host}` — **온라인 상태였던 호스트 연결이 비온라인으로 바뀐 횟수**의 누적. 초기 연결 실패나 재연결 시도 자체는 세지 않으며, `disabled` 전환도 드롭으로 세지 않는다. 호스트 제거·중지·복원 시 시리즈가 정리되고, 연결이 새로 만들어지면 드롭 카운터도 새 연결 기준으로 초기화된다
- `hub_uploads_total{result}` — 채팅 파일 업로드 결과. `result`는 경계 라벨 `ok`, `aborted`, `too_large`, `no_memory`, `busy`, `invalid`, `not_found`, `unsupported`, `host_error` 중 하나이며 모든 결과를 정확히 1회 계측한다
- `hub_process_uptime_seconds`, `hub_process_memory_rss_bytes`, `hub_process_memory_heap_used_bytes`

모든 HTTP 응답에는 `x-request-id`가 붙고, Fastify 로그의 `reqId`와 같은 값이다. 업로드 로그에는 `hostId`, `agentId`(성공 시 `size`, 중단 후 완료 시 `uploadId` 등)가 남고, 도구 설치/업데이트 시작 로그에는 `hostId`, `tool`, `kind`, `ip`가 남는다(`agentId`는 없음). 상세 오류는 서버 로그에만 남는다.

## Prometheus 스크레이프 예시

예시 파일 `deploy/prometheus.example.yml`도 같은 내용을 포함한다(blackbox 잡 포함).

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
  - job_name: blackbox-hub-readyz
    metrics_path: /probe
    params:
      module: [http_2xx]
    static_configs:
      - targets: ["https://hub.example.com/readyz"]
    relabel_configs:
      - source_labels: [__address__]
        target_label: __param_target
      - source_labels: [__param_target]
        target_label: instance
      - target_label: __address__
        replacement: blackbox-exporter:9115
```

- `/etc/prometheus/hub-token`은 Prometheus 프로세스만 읽을 수 있게 `0600` 권한과 최소 소유자로 두고, 토큰을 `prometheus.yml`이나 명령줄·버전 관리에 직접 적지 않는다.
- 스크레이프에 쓰는 값은 `HUB_TOKEN` 전체 토큰이다. 유출되면 모든 에이전트 제어·터미널·백업 API에 접근할 수 있으므로 루트 비밀번호처럼 취급하고 정기 교체·접근 감사를 한다.
- 가능하면 HTTPS와 방화벽/VPN/인증 프록시 뒤에서 모니터링 네트워크에만 `/api/metrics`와 `/healthz`를 노출한다.

## blackbox exporter 준비 (`/readyz` 감시)

`AgentHubNotReady` 알림은 `probe_success{job="blackbox-hub-readyz"}`를 사용하므로 [blackbox exporter](https://github.com/prometheus/blackbox_exporter)와 별도 스크레이프 잡이 있어야 동작한다. exporter의 예시 설정:

```yaml
modules:
  http_2xx:
    prober: http
    timeout: 5s
    http:
      valid_http_versions: ["HTTP/1.1", "HTTP/2.0"]
      valid_status_codes: [200]
      preferred_ip_protocol: "ip4"
```

Prometheus scrape 설정 예시:

```yaml
scrape_configs:
  - job_name: blackbox-hub-readyz
    metrics_path: /probe
    params:
      module: [http_2xx]
    static_configs:
      - targets: ["https://hub.example.com/readyz"]
    relabel_configs:
      - source_labels: [__address__]
        target_label: __param_target
      - source_labels: [__param_target]
        target_label: instance
      - target_label: __address__
        replacement: blackbox-exporter:9115
```

`/readyz`는 비인증이므로 exporter가 별도 토큰 없이 호출할 수 있다. 이 잡이 없으면 `AgentHubNotReady`는 평가할 시리즈가 없어 발화하지 않는다. `deploy/prometheus.example.yml`에도 이 잡이 포함되어 있지만, blackbox exporter와 `http_2xx` 모듈은 별도로 준비해야 한다.

## 알림 규칙 예시

```yaml
# Canonical source; deploy/alerts.example.yml mirrors this block.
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
        labels: { severity: critical }
      - alert: AgentHubHostOffline
        # Disabled hosts are omitted from hub_host_online, so they do not page as offline.
        expr: hub_host_online{job="paseo-agent-hub"} == 0
        for: 10m
        labels: { severity: warning }
      - alert: AgentHubHttp5xx
        expr: |
          sum(rate(hub_http_requests_total{job="paseo-agent-hub",status=~"5.."}[5m]))
          / clamp_min(sum(rate(hub_http_requests_total{job="paseo-agent-hub"}[5m])), 1e-9) > 0.02
        for: 5m
        labels: { severity: warning }
      - alert: AgentHubSlowP95
        expr: |
          histogram_quantile(0.95,
            sum(rate(hub_http_request_duration_seconds_bucket{job="paseo-agent-hub"}[5m])) by (le)
          ) > 2
        for: 10m
        labels: { severity: warning }
      - alert: AgentHubUploadFailures
        # result is one of ok/aborted/too_large/no_memory/busy/invalid/not_found/unsupported/host_error.
        expr: increase(hub_uploads_total{job="paseo-agent-hub",result!="ok"}[15m]) > 0
        for: 5m
        labels: { severity: warning }
      - alert: AgentHubMemoryHigh
        expr: hub_process_memory_rss_bytes{job="paseo-agent-hub"} > 1.5e9
        for: 15m
        labels: { severity: warning }
```

`hub_uploads_total{result!="ok"}`는 `ok`가 아닌 모든 경계 라벨(`aborted`, `too_large`, `no_memory`, `busy`, `invalid`, `not_found`, `unsupported`, `host_error`)을 포함한다. 특정 원인만 보고 싶으면 `result="host_error"`처럼 명시 라벨을 선택한다. 모든 허브 지표 알림은 `job="paseo-agent-hub"`로 한정하고, `AgentHubNotReady`는 `job="blackbox-hub-readyz"` 잡이 있어야 평가된다. 알림마다 `severity` 라벨을 붙였고, 비활성 호스트는 `hub_host_online`에서 제외된다.

## 로그·부하 확인

- `npm run test:load`: 인증된 `/api/state`와 `/api/ws` ping/pong 지연을 측정. `HUB_TOKEN`만 필수이고 `HUB_URL`은 기본 `http://127.0.0.1:8787`이다. 잘못된 환경 변수는 exit 2.
- `npm run build && npm run test:soak`: 임시 허브를 띄워 HTTP/WS 트래픽을 보내고 힙·RSS·FD·WebSocket 누수와 SIGTERM 정상 종료를 확인. 모든 `SOAK_*` 환경 변수는 임시 파일 생성/자식 실행 전에 유한값·정수·범위로 검증하며 잘못된 설정은 exit 2다. **Linux에서 `/proc/<pid>/fd`를 읽을 수 있어야 하며**(FD 누수 확인), POSIX SIGTERM이 필요하다. 지원하지 않는 플랫폼은 조용히 건너뛰지 않고 명확히 실패한다.
- 기본 duration은 60초이고, 야간 워크플로는 120초로 실행하며 `node scripts/soak-test.mjs`를 직접 호출해 stdout의 순수 JSON과 stderr 진단 로그를 artifact로 보관한다(`npm run test:soak` 출력은 npm 배너를 포함하므로 JSON 파일로 리다이렉트하지 않는다). CI는 Node 22/24에서 2초 스모크로 동작·호환성만 확인한다.
- soak의 기본 임계값: 힙 증가 64MB, RSS 증가 128MB, FD 증가 32개, 종료 후 열린 WS 0개. 베이스라인과 종료 지표는 각각 3회 읽기의 중앙값을 사용하고, 실행 중 샘플은 JSON `samples`와 `sampling`에 기록한다(짧은 실행은 JIT 초기 증가로 힙 증가가 크게 보일 수 있음). 실행 시간은 단조 시계(`performance.now()`)로 측정하고 경계에서 50ms 지터를 허용한다. WS 클라이언트를 0으로 두면 HTTP 전용으로 실행하며, 이때만 `hub_ws_connections` 시리즈 부재를 0으로 간주하고 종료 linger WebSocket 검사도 생략한다(`lingerClosed: null`). WS가 활성화되면 SIGTERM 중 열어둔 linger 연결의 종료를 `lingerClosed`/`lingerClose`(close code·reason·clean·타이밍)로 기록해 게이트하며, 프로세스 종료 자체도 소켓을 닫으므로 close handshake 품질은 `lingerClose.clean`/code로 진단한다(현재 `forceCloseConnections: true`에서는 1005/`clean:false`가 관찰될 수 있음).
- 정상 종료는 `HUB_SHUTDOWN_TIMEOUT_MS`(기본 10초) watchdog으로 bounded되며 SIGTERM/SIGINT에서 audit strict flush 실패 등 단계 오류는 exit 1로 반영한다. soak의 linger 검사는 이 정상 종료 경로에서 허브가 exit 0으로 내려오고 연결이 닫히는지 확인한다.
