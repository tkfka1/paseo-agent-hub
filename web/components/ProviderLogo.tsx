import { PROVIDER_ICONS } from "../providerIcons";

/** Letter badges for providers without a public mark. */
const BADGES: Record<string, { text: string; color: string }> = {
  codex: { text: "Cx", color: "#10a37f" },
  mcodex: { text: "mC", color: "#10a37f" },
  kiro: { text: "K", color: "#7b3fe4" },
  opencode: { text: "OC", color: "#52525b" },
  pi: { text: "Pi", color: "#475569" },
  omp: { text: "Pi", color: "#475569" },
  muse: { text: "M", color: "#db2777" },
};

/** Small provider mark (16px) with the provider name as tooltip and accessible label. */
export function ProviderLogo({ provider, size = 16 }: { provider: string; size?: number }) {
  const icon = PROVIDER_ICONS[provider];
  if (icon) {
    return (
      <svg className="provider-logo" width={size} height={size} viewBox="0 0 24 24" role="img" aria-label={provider}>
        <title>{provider}</title>
        <path d={icon.path} fill={icon.color === "#000000" ? "currentColor" : icon.color} />
      </svg>
    );
  }
  const badge = BADGES[provider] ?? { text: provider.slice(0, 1).toUpperCase(), color: "#64748b" };
  return (
    <span
      className="provider-logo badge"
      style={{ width: size, height: size, background: badge.color, fontSize: size * (badge.text.length > 1 ? 0.48 : 0.62) }}
      title={provider}
      role="img"
      aria-label={provider}
    >
      {badge.text}
    </span>
  );
}
