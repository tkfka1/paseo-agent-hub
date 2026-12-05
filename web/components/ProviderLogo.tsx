import { PROVIDER_ICONS } from "../providerIcons";

/** Short labels for providers without a public mark; drawn in the same chip as the marks. */
const LETTERS: Record<string, string> = {
  codex: "Cx",
  mcodex: "mC",
  kiro: "K",
  opencode: "OC",
  pi: "Pi",
  omp: "Pi",
  muse: "M",
};

/**
 * Provider mark in a small neutral chip. All providers share one shape and one ink color,
 * so the list reads calmly; the provider name is the tooltip and accessible label.
 */
export function ProviderLogo({ provider, size = 18 }: { provider: string; size?: number }) {
  const icon = PROVIDER_ICONS[provider];
  const text = LETTERS[provider] ?? provider.slice(0, 1).toUpperCase();
  return (
    <span className="plogo" style={{ width: size, height: size }} title={provider} role="img" aria-label={provider}>
      {icon ? (
        <svg width={Math.round(size * 0.66)} height={Math.round(size * 0.66)} viewBox="0 0 24 24" aria-hidden="true">
          <path d={icon.path} fill="currentColor" />
        </svg>
      ) : (
        <span className="plogo-text" style={{ fontSize: Math.max(9, size * (text.length > 1 ? 0.5 : 0.6)) }}>
          {text}
        </span>
      )}
    </span>
  );
}
