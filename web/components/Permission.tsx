import { useEffect, useMemo, useRef, useState } from "react";
import { takeAsk } from "../ask";
import { api } from "../api";
import { placementOf } from "../boards";
import { useLive } from "../live";
import type { Agent, PermissionRequest } from "../types";
import { isShellTool, requestInputOf, ruleToolOf, validateCommandPrefix, type CommandPrefixIssue } from "../../shared/autoApprovePolicy";

const DESTINATION: Record<string, string> = {
  session: "이 세션",
  localSettings: "이 프로젝트 (내 설정)",
  projectSettings: "이 프로젝트 (공유 설정)",
  userSettings: "모든 프로젝트",
  cliArg: "이 실행",
};

function commandOf(input: Record<string, unknown> | undefined): string | null {
  const v = input?.command ?? input?.cmd;
  if (typeof v === "string") return v.trim();
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v.join(" ").trim();
  return null;
}

/** One line for a request: the command, file, or URL it touches. */
export function requestSummary(request: PermissionRequest): string {
  const input = request.input ?? {};
  // A question: what it asks (the title is only "Question"), and how many more there are.
  const questions = Array.isArray(input.questions) ? (input.questions as Array<{ question?: unknown }>).filter((q) => typeof q?.question === "string") : [];
  if (questions.length) return `질문: ${String(questions[0].question)}${questions.length > 1 ? ` 외 ${questions.length - 1}개` : ""}`;
  const target = commandOf(input) ?? input.file_path ?? input.path ?? input.url ?? input.pattern ?? "";
  return `${request.title ?? request.name}${target ? `: ${String(target)}` : ""}`;
}

/** Human label for a provider suggestion such as Claude's `{ type: "addRules", rules: [...] }`. */
function suggestionLabel(s: Record<string, unknown>): string {
  const where = DESTINATION[String(s.destination ?? "")] ?? "";
  const tail = where ? ` · ${where}` : "";
  if (s.type === "addRules" && Array.isArray(s.rules)) {
    const rules = (s.rules as Array<{ toolName?: string; ruleContent?: string }>).map((r) =>
      r.ruleContent ? `${r.toolName}(${r.ruleContent})` : String(r.toolName ?? ""),
    );
    return `${s.behavior === "deny" ? "항상 거절" : "항상 허용"}: ${rules.join(", ")}${tail}`;
  }
  if (s.type === "setMode") return `모드 바꾸기: ${String(s.mode)}${tail}`;
  if (s.type === "addDirectories" && Array.isArray(s.directories)) return `폴더 허용: ${(s.directories as string[]).join(", ")}${tail}`;
  return `규칙 적용${tail}`;
}

type Question = {
  question: string;
  id?: string;
  header?: string;
  /** Codex: a free-text answer is allowed. */
  isOther?: boolean;
  multiSelect?: boolean;
  allowOther?: boolean;
  options?: Array<{ label: string; description?: string }>;
};

function questionsOf(request: PermissionRequest): Question[] | null {
  const list = request.input?.questions;
  if (!Array.isArray(list)) return null;
  const qs = list.filter((q): q is Question => !!q && typeof q === "object" && typeof (q as Question).question === "string");
  return qs.length ? qs : null;
}

/**
 * Each provider looks answers up by a different key: Claude by the question text (or its header),
 * Codex by its header, Codex's async questions by the index ("0") or "Question 1". Send every key
 * that names the question, so the answer arrives whichever it is.
 */
export function answerKeys(questions: Array<{ question: string; id?: string; header?: string }>, answerOf: (i: number) => string): Record<string, string> {
  const out: Record<string, string> = {};
  questions.forEach((q, i) => {
    const a = answerOf(i);
    for (const k of [q.question, q.header, q.id, String(i), `Question ${i + 1}`]) if (k && !(k in out)) out[k] = a;
  });
  return out;
}

/** A question from the agent with choices (Claude's AskUserQuestion and similar). */
function QuestionPrompt({ agent, request, questions }: { agent: Agent; request: PermissionRequest; questions: Question[] }) {
  const [picked, setPicked] = useState<Record<number, string[]>>({});
  const [other, setOther] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const answerOf = (i: number) => {
    const typed = other[i]?.trim();
    const chosen = picked[i] ?? [];
    return [...chosen, ...(typed ? [typed] : [])].join(", ");
  };
  const complete = questions.every((_, i) => answerOf(i));
  const box = useRef<HTMLDivElement>(null);
  const [asked, setAsked] = useState(false);
  // Opened from the question's push: bring the choices into view and onto the first one.
  useEffect(() => {
    if (!takeAsk(request.id) || !box.current) return;
    box.current.scrollIntoView({ block: "nearest" });
    box.current.querySelector<HTMLButtonElement>(".question-option")?.focus({ preventScroll: true });
    setAsked(true);
    const t = setTimeout(() => setAsked(false), 2400);
    return () => clearTimeout(t);
  }, [request.id]);
  const toggle = (i: number, label: string, multi: boolean) =>
    setPicked((p) => {
      const cur = p[i] ?? [];
      const next = multi ? (cur.includes(label) ? cur.filter((l) => l !== label) : [...cur, label]) : cur[0] === label ? [] : [label];
      return { ...p, [i]: next };
    });
  const send = async (behavior: "allow" | "deny") => {
    setBusy(true);
    setError(null);
    try {
      const answers = answerKeys(questions, answerOf);
      await api.permission(agent.hostId, agent.id, {
        requestId: request.id,
        behavior,
        ...(behavior === "allow" ? { updatedInput: { ...(request.input ?? {}), answers } } : {}),
      });
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <div ref={box} className={`permission question ${asked ? "asked" : ""}`}>
      <div className="permission-head">
        <strong>질문</strong>
        {request.description ? <span className="muted"> {request.description}</span> : null}
      </div>
      {questions.map((q, i) => (
        <fieldset key={i} className="question-item">
          <legend>
            {q.header ? <span className="question-header">{q.header}</span> : null}
            {q.question}
            {q.multiSelect ? <span className="muted small"> (여러 개 선택)</span> : null}
          </legend>
          <div className="question-options">
            {(q.options ?? []).map((o) => {
              const on = (picked[i] ?? []).includes(o.label);
              return (
                <button
                  key={o.label}
                  type="button"
                  className={`question-option ${on ? "on" : ""}`}
                  aria-pressed={on}
                  disabled={busy}
                  onClick={() => toggle(i, o.label, Boolean(q.multiSelect))}
                >
                  <span className={`question-mark ${q.multiSelect ? "q-box" : "q-radio"}`} aria-hidden="true" />
                  <span className="question-text">
                    <strong>{o.label}</strong>
                    {o.description ? <span className="muted small">{o.description}</span> : null}
                  </span>
                </button>
              );
            })}
          </div>
          {q.allowOther !== false || q.isOther ? (
            <input
              className="question-other"
              value={other[i] ?? ""}
              onChange={(e) => setOther((o) => ({ ...o, [i]: e.target.value }))}
              // Enter answers (once every question has an answer); not while composing Korean.
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && !e.shiftKey) {
                  e.preventDefault();
                  if (!busy && complete) void send("allow");
                }
              }}
              enterKeyHint="send"
              placeholder={q.options?.length ? "직접 입력 (선택)" : "답"}
              disabled={busy}
            />
          ) : null}
        </fieldset>
      ))}
      <div className="actions">
        <button className="button primary" disabled={busy || !complete} onClick={() => void send("allow")}>
          답하기
        </button>
        <button className="button" disabled={busy} onClick={() => void send("deny")}>
          건너뛰기
        </button>
        {error ? <span className="error small">{error}</span> : null}
      </div>
    </div>
  );
}

export function PermissionPrompt({ agent, request }: { agent: Agent; request: PermissionRequest }) {
  const questions = questionsOf(request);
  if (questions) return <QuestionPrompt agent={agent} request={request} questions={questions} />;
  return <ToolPrompt agent={agent} request={request} />;
}

function ToolPrompt({ agent, request }: { agent: Agent; request: PermissionRequest }) {
  const { hostId, id: agentId } = agent;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [denying, setDenying] = useState(false);
  const [reason, setReason] = useState("");
  const [stop, setStop] = useState(false);
  const [ruling, setRuling] = useState(false);

  const respond = async (body: Omit<Parameters<typeof api.permission>[2], "requestId">) => {
    setBusy(true);
    setError(null);
    try {
      await api.permission(hostId, agentId, { requestId: request.id, ...body });
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  const actions = request.actions?.length
    ? request.actions
    : [
        { id: "", label: "허용", behavior: "allow" as const, variant: "primary" as const },
        { id: "", label: "거절", behavior: "deny" as const, variant: "danger" as const },
      ];
  const suggestions = (request.suggestions ?? []).filter((s) => s && typeof s === "object");
  const input = request.input ? JSON.stringify(request.input, null, 2) : "";
  return (
    <div className="permission">
      <div className="permission-head">
        <strong>권한 요청</strong> <span className="muted">{request.title ?? request.name}</span>
      </div>
      {request.description ? <div className="small">{request.description}</div> : null}
      {input ? <pre className="small">{input.slice(0, 4000)}</pre> : null}
      <div className="actions">
        {actions.map((action, i) => (
          <button
            key={`${action.id}-${i}`}
            className={`button ${action.variant === "danger" ? "danger" : action.variant === "primary" || action.behavior === "allow" ? "primary" : ""}`}
            disabled={busy}
            onClick={() => void respond({ behavior: action.behavior, selectedActionId: action.id || undefined })}
          >
            {action.label}
          </button>
        ))}
        {!request.actions?.length ? (
          <button className="button" disabled={busy} onClick={() => setDenying(!denying)} aria-expanded={denying}>
            이유와 함께 거절
          </button>
        ) : null}
        {request.kind === "tool" ? (
          <button className="button" disabled={busy} onClick={() => setRuling(!ruling)} aria-expanded={ruling}>
            허브 자동 허용…
          </button>
        ) : null}
        {error ? <span className="error small">{error}</span> : null}
      </div>
      {suggestions.length ? (
        <div className="permission-suggestions">
          {suggestions.map((s, i) => (
            <button
              key={i}
              className="button small"
              disabled={busy}
              title="에이전트 쪽 설정에 규칙을 추가하고 이번 요청을 허용합니다"
              onClick={() => void respond({ behavior: s.behavior === "deny" ? "deny" : "allow", updatedPermissions: [s] })}
            >
              {suggestionLabel(s)}
            </button>
          ))}
        </div>
      ) : null}
      {denying ? (
        <form
          className="permission-deny"
          onSubmit={(e) => {
            e.preventDefault();
            void respond({ behavior: "deny", message: reason.trim() || undefined, interrupt: stop || undefined });
          }}
        >
          <textarea autoFocus rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="에이전트에게 전할 말 (예: 테스트만 돌려)" />
          <label className="small check">
            <input type="checkbox" checked={stop} onChange={(e) => setStop(e.target.checked)} /> 작업도 멈추기
          </label>
          <button className="button danger" disabled={busy}>
            거절
          </button>
        </form>
      ) : null}
      {ruling ? <RuleForm agent={agent} request={request} onDone={() => setRuling(false)} /> : null}
    </div>
  );
}

function commandPrefixError(issue: CommandPrefixIssue): string {
  switch (issue) {
    case "path-traversal":
      return "명령 접두어에 .. 경로 구간은 쓸 수 없습니다.";
    case "empty":
      return "명령 접두어를 입력하세요.";
    case "too-long":
      return "명령 접두어는 200자 이하여야 합니다.";
    case "unsafe-characters":
      return "; & | $ < > ^ % ! ` \\ ( ) { } 와 제어 문자는 쓸 수 없습니다.";
    case "invalid":
      return "명령 접두어에 쓸 수 없는 문자가 있습니다.";
  }
}

function RuleForm({ agent, request, onDone }: { agent: Agent; request: PermissionRequest; onDone: () => void }) {
  const { agents, boards } = useLive();
  const byKey = useMemo(() => new Map(agents.map((a) => [`${a.hostId}:${a.id}`, a])), [agents]);
  const groupId = placementOf(agent, boards, byKey)?.groupId ?? null;
  const group = boards.groups.find((g) => g.id === groupId);
  // Kiro names a shell request after its command ("Running: git status"): the rule is for "execute".
  const input = requestInputOf(request);
  const tool = ruleToolOf(request.name, input);
  const shell = isShellTool(tool);
  const command = commandOf(input) ?? "";
  const [scope, setScope] = useState<"agent" | "group" | "all">("agent");
  // Default: the command word plus the folder of its first path argument, e.g. "touch /repo/src/".
  const [prefix, setPrefix] = useState(() => {
    const [word, arg] = command.split(/\s+/);
    if (arg?.startsWith("/") && arg.includes("/", 1)) return `${word} ${arg.slice(0, arg.lastIndexOf("/") + 1)}`;
    return [word, arg].filter(Boolean).join(" ");
  });
  const [error, setError] = useState<string | null>(null);
  const prefixCheck = shell ? validateCommandPrefix(prefix) : null;
  const prefixIssue = prefixCheck && !prefixCheck.ok ? prefixCheck.issue : null;
  const save = async () => {
    setError(null);
    if (shell) {
      const check = validateCommandPrefix(prefix);
      if (!check.ok) {
        setError(commandPrefixError(check.issue));
        return;
      }
    }
    try {
      await api.addRule({
        scope: scope === "all" ? { type: "all" } : scope === "group" && groupId ? { type: "group", id: groupId } : { type: "agent", hostId: agent.hostId, agentId: agent.id },
        tool,
        ...(shell ? { commandPrefix: prefix } : {}),
      });
      onDone();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <div className="permission-rule">
      <div className="small">
        허브가 다음 요청을 자동으로 허용합니다. <strong>{tool === request.name ? tool : "셸 명령"}</strong>
        {shell ? " 명령 중 아래로 시작하는 것만. 끝이 /이면 그 폴더 아래 전부. ; & | $ > < ^ % ! ` \\ ( ) { } · 제어문자 · .. 경로가 든 명령은 제외." : " 도구 전체"}
      </div>
      {shell ? <input value={prefix} onChange={(e) => setPrefix(e.target.value)} placeholder="명령 접두어 (예: npm test)" /> : null}
      <div className="row">
        <select value={scope} onChange={(e) => setScope(e.target.value as typeof scope)}>
          <option value="agent">이 에이전트만</option>
          {group ? <option value="group">그룹 "{group.name}"</option> : null}
          <option value="all">모든 에이전트</option>
        </select>
        <button className="button primary" disabled={shell && prefixIssue !== null} onClick={() => void save()}>
          규칙 추가하고 허용
        </button>
        <button className="button" onClick={onDone}>
          취소
        </button>
      </div>
      {prefixIssue ? <div className="error small">{commandPrefixError(prefixIssue)}</div> : null}
      {error ? <div className="error small">{error}</div> : null}
    </div>
  );
}
