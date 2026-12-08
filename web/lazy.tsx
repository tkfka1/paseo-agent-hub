import { lazy, Suspense, type ComponentType } from "react";

/**
 * Screens that most visits never open (terminal, records, settings, hosts) load on first use, so
 * the app itself starts smaller. `pick` names the export.
 */
export function lazyNamed<P extends object>(load: () => Promise<Record<string, unknown>>, pick: string): ComponentType<P> {
  const Inner = lazy(() => load().then((m) => ({ default: m[pick] as ComponentType<P> })));
  return (props: P) => (
    <Suspense fallback={<p className="muted small lazy-loading">불러오는 중…</p>}>
      <Inner {...props} />
    </Suspense>
  );
}
