/**
 * Tools that are a single program with its own updater (Kiro, Grok): not on npm, and Paseo has no
 * updater for them. They say themselves whether there is a newer version, and update themselves.
 * The commands are fixed here; the page only names the tool.
 */
export interface NativeTool {
  id: string;
  label: string;
  /** Asks the tool whether a newer version exists (changes nothing). */
  check: string;
  /** Updates the tool to the newest version. */
  update: string;
  /** Reads what `check` printed. */
  parse(output: string): NativeCheck;
}

export interface NativeCheck {
  version: string | null;
  latest: string | null;
  /** null: the tool did not say. */
  available: boolean | null;
}

const VERSION = /\d+\.\d+(?:\.\d+)?(?:-[\w.]+)?/g;

/** Grok: `grok update --check --json` → {"currentVersion":"1.0.116","latestVersion":"1.0.122","updateAvailable":true,"error":null}. */
export function parseGrokCheck(output: string): NativeCheck {
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  try {
    const j = JSON.parse(output.slice(start, end + 1)) as { currentVersion?: unknown; latestVersion?: unknown; updateAvailable?: unknown; error?: unknown };
    if (j.error) return { version: typeof j.currentVersion === "string" ? j.currentVersion : null, latest: null, available: null };
    return {
      version: typeof j.currentVersion === "string" ? j.currentVersion : null,
      latest: typeof j.latestVersion === "string" ? j.latestVersion : null,
      available: typeof j.updateAvailable === "boolean" ? j.updateAvailable : null,
    };
  } catch {
    return { version: null, latest: null, available: null };
  }
}

/**
 * Kiro: `kiro-cli update --check` prints "You are on the current version (3.14.0)" when there is
 * nothing newer. What it prints when there is something was not seen: a line that names a version
 * that is not the current one is taken as the newer one, and anything else is "did not say".
 */
export function parseKiroCheck(output: string): NativeCheck {
  const text = output.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
  const current = text.match(/current(?: version)?\s*[:(]?\s*v?(\d+\.\d+(?:\.\d+)?)/i)?.[1] ?? null;
  if (/you are on the current version|already (?:on|up to date)|up to date/i.test(text)) return { version: current, latest: current, available: false };
  const seen = [...new Set(text.match(VERSION) ?? [])];
  if (/new(?:er)? version|update(?:s)? (?:is |are )?available|available update|upgrade/i.test(text)) {
    // The highest version named that is not the current one.
    const newer = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true }) > 0;
    const latest = seen.filter((v) => v !== current).reduce<string | null>((hi, v) => (hi === null || newer(v, hi) ? v : hi), null);
    return { version: current ?? seen[0] ?? null, latest, available: latest ? true : null };
  }
  return { version: current, latest: null, available: null };
}

export const NATIVE_TOOLS: NativeTool[] = [
  { id: "grok", label: "Grok", check: "grok update --check --json", update: "grok update", parse: parseGrokCheck },
  { id: "kiro", label: "Kiro", check: "kiro-cli update --check", update: "kiro-cli update", parse: parseKiroCheck },
];

export const nativeOf = (id: string): NativeTool | undefined => NATIVE_TOOLS.find((t) => t.id === id);
