import type { HostTools } from "../../api";
import type { ModelHint } from "../../modelHints";

/**
 * "Why is Opus 5.6 not in my list?": the models other hosts have and this one lacks, and which update
 * brings them (Paseo, the tool, or both), with the buttons for those updates.
 */
export function ModelHints({ host, hints, busy, onPaseo, onTool }: { host: HostTools; hints: ModelHint[]; busy: boolean; onPaseo: () => void; onTool: (tool: string) => void }) {
  if (!hints.length) return null;
  return (
    <div className="model-hints">
      {hints.map((h) => {
        const tool = host.tools.find((t) => t.id === h.provider);
        const canTool = Boolean(h.tool && tool && tool.update === "available" && tool.updateVia);
        const canPaseo = Boolean(h.paseo && host.paseo?.behind);
        return (
          <div key={h.provider} className="model-hint small" data-hint={h.provider}>
            <span>
              <b>{h.missing.map((m) => m.label).join(", ")}</b>: 다른 호스트에는 있는데 이 호스트의 {tool?.label ?? h.provider} 목록에는 없습니다.
            </span>
            {h.paseo || h.tool ? (
              <span className="model-hint-fix">
                {h.paseo ? (
                  <>
                    Paseo가 v{h.paseo} 이상이어야 합니다 (지금 v{host.paseo?.version ?? "?"}).{" "}
                    {canPaseo ? (
                      <button type="button" className="button small" disabled={busy} onClick={onPaseo}>
                        Paseo 업데이트
                      </button>
                    ) : null}
                  </>
                ) : null}{" "}
                {h.tool ? (
                  <>
                    {tool?.label ?? h.provider}가 {h.tool} 이상이어야 합니다 (지금 {tool?.version ?? "?"}).{" "}
                    {canTool ? (
                      <button type="button" className="button small" disabled={busy} onClick={() => onTool(h.provider)}>
                        {tool?.label ?? h.provider} 업데이트
                      </button>
                    ) : null}
                  </>
                ) : null}
              </span>
            ) : (
              <span className="muted"> 두 쪽 모두 새 버전이라 이유를 알 수 없습니다. 모델 목록 새로고침을 해 보세요 (호스트 화면).</span>
            )}
          </div>
        );
      })}
    </div>
  );
}
