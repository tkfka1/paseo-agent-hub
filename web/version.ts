import { useEffect } from "react";

/**
 * Reloads the page when the hub starts serving a different frontend build, so a tab or home-screen
 * app left open never keeps running old code after a deploy. Drafts survive (sessionStorage).
 */
export function useAutoReload(): void {
  useEffect(() => {
    let first: string | null = null;
    const check = async () => {
      try {
        const r = await fetch("./api/version", { cache: "no-store", credentials: "same-origin" });
        if (!r.ok) return;
        const { version } = (await r.json()) as { version: string };
        if (first === null) first = version;
        else if (version !== first) location.reload();
      } catch {
        /* offline; try again later */
      }
    };
    void check();
    const timer = setInterval(check, 60_000);
    const onShow = () => document.visibilityState === "visible" && void check();
    document.addEventListener("visibilitychange", onShow);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, []);
}
