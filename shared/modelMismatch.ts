/**
 * The model the hub asked for and the model the provider's session says it is running. The host says
 * "ok" to a model change even when an old session ignores it, so the two can differ. Providers name the
 * same model slightly differently (a date suffix, a prefix), so a name that contains the other is the
 * same model, and the generic choices ("auto", "default") never count as a mismatch.
 */
const GENERIC = new Set(["auto", "default", ""]);

function norm(name: string): string {
  return name.trim().toLowerCase().replace(/^[a-z0-9_-]+\//, "");
}

export function modelMismatch(wanted: string | null | undefined, running: string | null | undefined): boolean {
  if (!wanted || !running) return false;
  const a = norm(wanted);
  const b = norm(running);
  if (GENERIC.has(a) || GENERIC.has(b)) return false;
  return a !== b && !a.startsWith(b) && !b.startsWith(a);
}
