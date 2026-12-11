import { useEffect, useState } from "react";
import { ACCENTS, type Accent } from "../accents";
import { api, type HubSettings } from "../api";
import { addPasskey, passkeyError, passkeysSupported } from "../passkey";
import { usePrefs, useStored } from "../hooks";
import { useLive } from "../live";
import { disablePush, enablePush, pushState, type PushState } from "../push";
import type { ProviderInfo } from "../types";
import { BackupPanel, RulesPanel } from "./hosts/Panels";
import { AutomationPanel } from "../automation";
import { recordsApi } from "../records";

function Segmented<T extends string | number>({ value, options, onChange }: { value: T; options: Array<[T, string]>; onChange: (v: T) => void }) {
  return (
    <div className="segmented" role="radiogroup">
      {options.map(([v, label]) => (
        <button key={String(v)} type="button" role="radio" aria-checked={value === v} className={value === v ? "active" : ""} onClick={() => onChange(v)}>
          {label}
        </button>
      ))}
    </div>
  );
}

function Row({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="setting-row">
      <div className="setting-label">
        <span>{label}</span>
        {hint ? <span className="muted small">{hint}</span> : null}
      </div>
      <div className="setting-control">{children}</div>
    </div>
  );
}

export function Settings() {
  const [theme, setTheme] = useStored<{ mode: "auto" | "light" | "dark" }>("theme", { mode: "auto" });
  const [accent, setAccent] = useStored<{ name: Accent }>("accent", { name: "classic" });
  const [prefs, setPrefs] = usePrefs();
  return (
    <div className="page narrow settings">
      <div className="page-header">
        <h1 className="hk-visually-hidden">설정</h1>
      </div>

      <section className="panel">
        <h3>화면</h3>
        <Row label="테마">
          <Segmented
            value={theme.mode}
            options={[
              ["auto", "자동"],
              ["light", "라이트"],
              ["dark", "다크"],
            ]}
            onChange={(mode) => setTheme({ mode })}
          />
        </Row>
        <Row label="테마 색" hint="버튼, 내 말풍선, 링크, 선택 표시">
          <fieldset className="hk-swatches accent-picker">
            <legend className="hk-visually-hidden">테마 색</legend>
            {ACCENTS.map(([name, label]) => (
              <label key={name} className="hk-swatch" style={{ ["--_swatch" as string]: `var(--hk-swatch-${name})` }}>
                <input type="radio" name="accent" value={name} checked={accent.name === name} onChange={() => setAccent({ name })} />
                <span>{label}</span>
              </label>
            ))}
          </fieldset>
        </Row>
        <Row label="글자 크기" hint="이 기기에만 적용">
          <Segmented
            value={prefs.scale}
            options={[
              [0.9, "작게"],
              [1, "보통"],
              [1.1, "크게"],
            ]}
            onChange={(scale) => setPrefs({ ...prefs, scale })}
          />
        </Row>
        <Row label="그룹 칸에 보일 카드" hint="넘치면 칸 안에서 스크롤">
          <Segmented
            value={prefs.cardsVisible}
            options={[2, 3, 4, 5].map((n) => [n, `${n}개`] as [number, string])}
            onChange={(cardsVisible) => setPrefs({ ...prefs, cardsVisible })}
          />
        </Row>
        <Row label="작업 중에 보낼 때" hint="이 기기의 기본값. 대화 화면에서 그때그때 바꿀 수 있고, Kiro처럼 끼어들기를 못 하는 에이전트에는 끝나면 보내기로 보냅니다">
          <Segmented
            value={prefs.sendWhileRunning}
            options={[
              ["queue", "끝나면 보내기"],
              ["steer", "지금 끼어들기"],
              ["interrupt", "멈추고 보내기"],
            ]}
            onChange={(sendWhileRunning) => setPrefs({ ...prefs, sendWhileRunning })}
          />
        </Row>
        <Row label="끝나면 보내기를 여러 개 걸면" hint="Paseo는 원래 한꺼번에 넣습니다">
          <Segmented
            value={prefs.queueOneByOne ? "one" : "all"}
            options={[
              ["one", "하나씩 차례로"],
              ["all", "한꺼번에"],
            ]}
            onChange={(v) => setPrefs({ ...prefs, queueOneByOne: v === "one" })}
          />
        </Row>
        <Row label="오른쪽 아래 위젯" hint="메모, 즐겨찾기, 확인·오류·실행, 사용량">
          <Segmented
            value={(prefs.widgets?.show ?? true) ? "on" : "off"}
            options={[
              ["on", "켜기"],
              ["off", "끄기"],
            ]}
            onChange={(v) => setPrefs({ ...prefs, widgets: { ...prefs.widgets, show: v === "on" } })}
          />
        </Row>
        <Row label="위젯 위치" hint="채팅 쪽: 채팅 창을 열었을 때 그 오른쪽 아래, 입력창 위 (폰은 늘 목록 쪽)">
          <Segmented
            value={prefs.widgets?.side ?? "list"}
            options={[
              ["list", "에이전트 목록 쪽"],
              ["chat", "채팅 쪽"],
            ]}
            onChange={(v) => setPrefs({ ...prefs, widgets: { show: prefs.widgets?.show ?? true, side: v as "list" | "chat" } })}
          />
        </Row>
        <Row label="위젯 배치" hint="메모, 즐겨찾기, 확인, 사용량">
          <Segmented
            value={prefs.widgetLayout}
            options={[
              ["row", "가로로 나란히"],
              ["column", "세로로 쌓기"],
            ]}
            onChange={(v) => setPrefs({ ...prefs, widgetLayout: v as "row" | "column" })}
          />
        </Row>
        <Row label="에이전트를 누르면" hint="카드, 오른쪽 아래 목록, 찾기(Ctrl K)">
          <Segmented
            value={prefs.openAgentIn}
            options={[
              ["pane", "오른쪽 창에 열기"],
              ["tab", "새 탭으로 열기"],
            ]}
            onChange={(openAgentIn) => setPrefs({ ...prefs, openAgentIn })}
          />
        </Row>
        <Row label="대화 속 링크" hint="에이전트 답변 안의 주소">
          <Segmented
            value={prefs.linksNewTab ? "tab" : "same"}
            options={[
              ["tab", "새 탭"],
              ["same", "같은 탭"],
            ]}
            onChange={(v) => setPrefs({ ...prefs, linksNewTab: v === "tab" })}
          />
        </Row>
        <Row label="말하기 · 읽어주기 언어" hint="입력창 🎤와 답변의 읽기 버튼">
          <Segmented
            value={prefs.voice?.lang ?? "ko-KR"}
            options={[
              ["ko-KR", "한국어"],
              ["en-US", "English"],
              ["ja-JP", "日本語"],
            ]}
            onChange={(v) => setPrefs({ ...prefs, voice: { ...(prefs.voice ?? { rate: 1.05, autoRead: false }), lang: v } })}
          />
        </Row>
        <Row label="읽는 속도">
          <Segmented
            value={String(prefs.voice?.rate ?? 1.05)}
            options={[
              ["0.85", "느리게"],
              ["1.05", "보통"],
              ["1.3", "빠르게"],
            ]}
            onChange={(v) => setPrefs({ ...prefs, voice: { ...(prefs.voice ?? { lang: "ko-KR", autoRead: false }), rate: Number(v) } })}
          />
        </Row>
        <Row label="새 답 읽어주기" hint="열어 둔 채팅의 작업이 끝나면 마지막 답을 소리 내어 읽습니다 (이 기기만)">
          <Segmented
            value={prefs.voice?.autoRead ? "on" : "off"}
            options={[
              ["on", "켜기"],
              ["off", "끄기"],
            ]}
            onChange={(v) => setPrefs({ ...prefs, voice: { ...(prefs.voice ?? { lang: "ko-KR", rate: 1.05 }), autoRead: v === "on" } })}
          />
        </Row>
        <Row label="카드에 마지막 메시지">
          <Segmented
            value={prefs.showPreview ? "on" : "off"}
            options={[
              ["on", "보기"],
              ["off", "숨기기"],
            ]}
            onChange={(v) => setPrefs({ ...prefs, showPreview: v === "on" })}
          />
        </Row>
      </section>

      <NotifySettings />
      <NewAgentDefaults />
      <AccountPanel />
      <RulesPanel />
      <AutomationPanel />
      <BackupPanel />
      <RecordsImport />
    </div>
  );
}

function NotifySettings() {
  const [push, setPush] = useState<PushState | "busy">("busy");
  const [settings, setSettings] = useState<HubSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    pushState().then(setPush).catch(() => setPush("unsupported"));
    api.settings().then(setSettings).catch((e) => setError((e as Error).message));
  }, []);
  const kind = (k: keyof HubSettings["notify"], label: string, hint: string) => (
    <Row label={label} hint={hint}>
      <Segmented
        value={settings?.notify[k] ? "on" : "off"}
        options={[
          ["on", "알림"],
          ["off", "끔"],
        ]}
        onChange={(v) => void api.setSettings({ notify: { [k]: v === "on" } }).then(setSettings).catch((e) => setError((e as Error).message))}
      />
    </Row>
  );
  return (
    <section className="panel">
      <h3>알림</h3>
      <Row
        label="이 기기에서 받기"
        hint={push === "denied" ? "브라우저 설정에서 허용해 주세요" : push === "unsupported" ? "이 브라우저는 알림을 지원하지 않습니다 (아이폰은 홈 화면에 추가 후)" : undefined}
      >
        <button
          className={`button ${push === "on" ? "primary" : ""}`}
          disabled={push === "busy" || push === "unsupported" || push === "denied"}
          onClick={() => {
            setPush("busy");
            (push === "on" ? disablePush() : enablePush()).then(setPush).catch((e) => (setError((e as Error).message), setPush("off")));
          }}
        >
          {push === "on" ? "켜짐 (끄기)" : push === "busy" ? "…" : "켜기"}
        </button>
      </Row>
      {settings ? (
        <>
          {kind("permission", "권한 요청", "도구 사용, 질문, 계획 승인")}
          {kind("finished", "작업 끝남", "에이전트가 답을 마쳤을 때")}
          {kind("error", "오류", "에이전트가 실패했을 때")}
          {kind("updates", "새 버전", "호스트의 Paseo나 프로바이더에 새 버전이 나왔을 때 (6시간마다 확인)")}
        </>
      ) : null}
      {error ? <p className="error small">{error}</p> : null}
    </section>
  );
}

function NewAgentDefaults() {
  const { hosts } = useLive();
  const [prefs, setPrefs] = usePrefs();
  const d = prefs.newAgent;
  const hostId = d.hostId || hosts.find((h) => h.status === "online")?.id || "";
  const [providers, setProviders] = useState<ProviderInfo[] | null>(null);
  useEffect(() => {
    if (!hostId) return;
    api.providers(hostId).then(setProviders).catch(() => setProviders([]));
  }, [hostId]);
  const current = providers?.find((p) => p.provider === d.provider);
  const set = (patch: Partial<typeof d>) => setPrefs({ ...prefs, newAgent: { ...d, ...patch } });
  return (
    <section className="panel">
      <h3>새 에이전트 기본값</h3>
      <p className="muted small">새 에이전트 화면에 처음 골라져 있을 값입니다. 비워 두면 Paseo 기본값을 씁니다.</p>
      <div className="grid2">
        <label>
          호스트
          <select value={d.hostId} onChange={(e) => set({ hostId: e.target.value, provider: "", model: "", modeId: "" })}>
            <option value="">처음 연결된 호스트</option>
            {hosts.map((h) => (
              <option key={h.id} value={h.id}>
                {h.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          프로바이더
          <select value={d.provider} onChange={(e) => set({ provider: e.target.value, model: "", modeId: "" })}>
            <option value="">기본</option>
            {(providers ?? []).map((p) => (
              <option key={p.provider} value={p.provider}>
                {p.label ?? p.provider}
              </option>
            ))}
          </select>
        </label>
        <label>
          모델
          <select value={d.model} disabled={!current} onChange={(e) => set({ model: e.target.value })}>
            <option value="">기본</option>
            {(current?.models ?? []).map((m) => (
              <option key={m.id} value={m.id}>
                {m.label ?? m.id}
              </option>
            ))}
          </select>
        </label>
        <label>
          모드
          <select value={d.modeId} disabled={!current} onChange={(e) => set({ modeId: e.target.value })}>
            <option value="">기본</option>
            {(current?.modes ?? []).map((m) => (
              <option key={m.id} value={m.id}>
                {m.label ?? m.id}
              </option>
            ))}
          </select>
        </label>
      </div>
    </section>
  );
}

/** Brings 메모장, 아이디어, 위키 over from mynote (or another hub): a JSON file with notes, ideas and wiki arrays. */
function RecordsImport() {
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <section className="panel settings-section">
      <h2>기록 가져오기</h2>
      <p className="muted small">
        mynote에서 내보낸 메모·아이디어·위키 JSON 파일(<code>{"{ notes, ideas, wiki }"}</code>)을 가져옵니다. 이미 있는 항목은 건너뜁니다.
      </p>
      <label className="button" aria-disabled={busy}>
        {busy ? "가져오는 중…" : "파일 고르기"}
        <input
          type="file"
          accept="application/json,.json"
          hidden
          disabled={busy}
          onChange={async (e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (!file) return;
            setBusy(true);
            setMsg(null);
            try {
              const data = JSON.parse(await file.text());
              const { added } = await recordsApi.import({ notes: data.notes, ideas: data.ideas, wiki: data.wiki ?? data.wikiDocs });
              setMsg(`메모 ${added.notes}개, 아이디어 ${added.ideas}개, 위키 ${added.wiki}개를 가져왔습니다.`);
            } catch (err) {
              setMsg(`가져오지 못했습니다: ${(err as Error).message}`);
            } finally {
              setBusy(false);
            }
          }}
        />
      </label>
      {msg ? <p className="small">{msg}</p> : null}
    </section>
  );
}

/** 계정: the 아이디·비밀번호 the login page asks for. Changing them signs out every other device. */
function AccountPanel() {
  const [info, setInfo] = useState<{ account: boolean; username?: string | null } | null>(null);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [current, setCurrent] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [revokeAsk, setRevokeAsk] = useState(false);
  const [devicesKey, setDevicesKey] = useState(0);
  useEffect(() => {
    api
      .session()
      .then((s) => {
        setInfo(s);
        if (s.username) setUsername(s.username);
      })
      .catch(() => {});
  }, []);
  if (!info) return null;
  const mismatch = again.length > 0 && again !== password;
  const ready = username.trim().length >= 3 && password.length >= 8 && password === again && (!info.account || current.length > 0);
  return (
    <section className="panel account-panel">
      <h3>계정</h3>
      <p className="muted small">
        {info.account
          ? `로그인 아이디: ${info.username ?? ""}. 바꾸면 다른 기기는 모두 로그아웃됩니다.`
          : "아직 아이디·비밀번호가 없어서 접근 토큰으로 들어오고 있습니다. 정하면 다음부터 로그인 화면이 아이디·비밀번호로 바뀝니다."}
      </p>
      <form
        className="account-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!ready || busy) return;
          setBusy(true);
          setMsg(null);
          api
            .setAccount(username.trim(), password, info.account ? current : undefined)
            .then((r) => {
              setInfo({ account: true, username: r.username });
              setPassword("");
              setAgain("");
              setCurrent("");
              setMsg({ ok: true, text: "저장했습니다. 다음 로그인부터 이 아이디·비밀번호를 씁니다." });
            })
            .catch((e) => setMsg({ ok: false, text: (e as Error).message }))
            .finally(() => setBusy(false));
        }}
      >
        <label>
          아이디
          <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} />
        </label>
        {info.account ? (
          <label>
            지금 비밀번호
            <input type="password" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" />
          </label>
        ) : null}
        <label>
          새 비밀번호 <span className="muted small">(8자 이상)</span>
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
        </label>
        <label>
          새 비밀번호 확인
          <input type="password" value={again} onChange={(e) => setAgain(e.target.value)} autoComplete="new-password" />
        </label>
        {mismatch ? <p className="error small">두 비밀번호가 다릅니다.</p> : null}
        {msg ? <p className={msg.ok ? "ok-text small" : "error small"}>{msg.text}</p> : null}
        <div>
          <button className="button primary" disabled={!ready || busy}>
            {busy ? "저장 중…" : info.account ? "바꾸기" : "정하기"}
          </button>
        </div>
      </form>
      <PasskeyRows />
      <DeviceRows key={devicesKey} />
      <div className="account-row">
        <span className="muted small">폰을 잃어버렸거나 남의 기기에서 로그인했을 때</span>
        {revokeAsk ? (
          <>
            <button
              type="button"
              className="button small danger"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                api
                  .revokeSessions()
                  .then(() => setMsg({ ok: true, text: "다른 기기는 모두 로그아웃됐습니다. 이 기기는 그대로입니다." }))
                  .catch((e) => setMsg({ ok: false, text: (e as Error).message }))
                  .finally(() => (setBusy(false), setRevokeAsk(false), setDevicesKey((k) => k + 1)));
              }}
            >
              로그아웃시키기
            </button>
            <button type="button" className="button small" onClick={() => setRevokeAsk(false)}>
              취소
            </button>
          </>
        ) : (
          <button type="button" className="button small" onClick={() => setRevokeAsk(true)}>
            다른 기기 모두 로그아웃
          </button>
        )}
      </div>
    </section>
  );
}

/** 패스키: the ones the hub knows, add one on this device (Face ID), remove one. */
function PasskeyRows() {
  const [list, setList] = useState<Array<{ id: string; name: string; createdAt: string; lastUsedAt: string | null }> | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const load = () => void api.passkeys().then((r) => setList(r.passkeys)).catch(() => setList([]));
  useEffect(load, []);
  const device = /iPhone|iPad/.test(navigator.userAgent) ? "iPhone" : /Mac/.test(navigator.userAgent) ? "Mac" : /Android/.test(navigator.userAgent) ? "Android" : "이 기기";
  const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("ko-KR", { month: "numeric", day: "numeric" }) : "아직");
  return (
    <div className="passkeys">
      <div className="account-row">
        <strong className="small">패스키</strong>
        <span className="muted small">아이디·비밀번호 없이 Face ID·Touch ID로 들어갑니다</span>
        {passkeysSupported() ? (
          <button
            type="button"
            className="button small primary"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              setMsg(null);
              addPasskey(`${device} ${new Date().toLocaleDateString("ko-KR", { month: "numeric", day: "numeric" })}`)
                .then(() => (setMsg({ ok: true, text: "추가했습니다. 다음 로그인부터 '패스키로 들어가기'를 누르면 됩니다." }), load()))
                .catch((e) => setMsg({ ok: false, text: passkeyError(e) }))
                .finally(() => setBusy(false));
            }}
          >
            {busy ? "기다리는 중…" : "이 기기에 패스키 추가"}
          </button>
        ) : (
          <span className="muted small">이 브라우저는 패스키를 지원하지 않습니다</span>
        )}
      </div>
      {list?.length ? (
        <ul className="passkey-list">
          {list.map((p) => (
            <li key={p.id}>
              <span>{p.name}</span>
              <span className="muted small">
                추가 {day(p.createdAt)} · 마지막 사용 {day(p.lastUsedAt)}
              </span>
              <button type="button" className="button small" onClick={() => void api.removePasskey(p.id).then(load)}>
                지우기
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {msg ? <p className={msg.ok ? "ok-text small" : "error small"}>{msg.text}</p> : null}
    </div>
  );
}

/** 로그인한 기기: which browsers are signed in, when each was last here; sign one out. */
function DeviceRows() {
  const [list, setList] = useState<Awaited<ReturnType<typeof api.devices>>["devices"] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = () => void api.devices().then((r) => setList(r.devices)).catch((e) => setErr((e as Error).message));
  useEffect(load, []);
  const when = (iso: string) => {
    const min = Math.round((Date.now() - Date.parse(iso)) / 60_000);
    if (min < 2) return "지금";
    if (min < 60) return `${min}분 전`;
    if (min < 48 * 60) return `${Math.round(min / 60)}시간 전`;
    return new Date(iso).toLocaleDateString("ko-KR", { month: "numeric", day: "numeric" });
  };
  return (
    <div className="devices">
      <div className="account-row">
        <strong className="small">로그인한 기기</strong>
      </div>
      {list?.length ? (
        <ul className="passkey-list device-list">
          {list.map((d) => (
            <li key={d.id}>
              <span>
                {d.device || "알 수 없음"}
                {d.current ? <span className="ok-text small"> · 이 기기</span> : null}
              </span>
              <span className="muted small">
                {when(d.lastSeenAt)} · {d.ip}
              </span>
              {d.current ? null : (
                <button type="button" className="button small" onClick={() => void api.revokeDevice(d.id).then(load).catch((e) => setErr((e as Error).message))}>
                  로그아웃
                </button>
              )}
            </li>
          ))}
        </ul>
      ) : list ? (
        <p className="muted small">아직 기록이 없습니다.</p>
      ) : null}
      {err ? <p className="error small">{err}</p> : null}
    </div>
  );
}
