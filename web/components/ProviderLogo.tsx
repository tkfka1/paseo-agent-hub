/**
 * Official provider marks (from LobeHub Icons, MIT; the marks are trademarks of their owners and
 * are shown only to identify the provider). Multi-color marks are drawn as images; single-color
 * marks are drawn as a mask in the current text color, so they stay visible in dark mode.
 */
const MARKS: Record<string, { file: string; mono?: boolean }> = {
  claude: { file: "claude" },
  codex: { file: "codex" },
  mcodex: { file: "mcodex" },
  openai: { file: "openai", mono: true },
  kiro: { file: "kiro" },
  opencode: { file: "opencode", mono: true },
  grok: { file: "grok", mono: true },
  gemini: { file: "gemini" },
  antigravity: { file: "antigravity" },
  "qwen-code": { file: "qwen" },
  qwen: { file: "qwen" },
  copilot: { file: "githubcopilot", mono: true },
  pi: { file: "pi", mono: true },
  omp: { file: "pi", mono: true },
  muse: { file: "muse" },
};

export function ProviderLogo({ provider, size = 18 }: { provider: string; size?: number }) {
  const mark = MARKS[provider];
  const box = { width: size, height: size };
  if (mark?.mono)
    return (
      <span
        className="plogo-mark mono"
        style={{ ...box, WebkitMaskImage: `url(./providers/${mark.file}.svg)`, maskImage: `url(./providers/${mark.file}.svg)` }}
        title={provider}
        role="img"
        aria-label={provider}
      />
    );
  if (mark)
    return (
      <img className="plogo-mark" src={`./providers/${mark.file}.svg`} style={box} width={size} height={size} alt={provider} title={provider} draggable={false} />
    );
  return (
    <span className="plogo" style={box} title={provider} role="img" aria-label={provider}>
      <span className="plogo-text" style={{ fontSize: Math.max(9, size * 0.6) }}>
        {provider.slice(0, 1).toUpperCase()}
      </span>
    </span>
  );
}
