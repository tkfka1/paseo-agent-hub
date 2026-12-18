import { B, browser, check, assert, storageState } from "./lib.mjs";

let readyChecked = false;

/** Preparedness and UI recovery: /readyz, and the live WebSocket coming back after it closes. */
export default async function ({ w, h, label }) {
  await check(`${label}: readyz answers and the live connection recovers after a socket drop`, async () => {
    if (!readyChecked) {
      const ready = await fetch(B + "/readyz", { signal: AbortSignal.timeout(10_000) });
      assert(ready.status === 200, `/readyz status ${ready.status}`);
      assert(/no-store/.test(ready.headers.get("cache-control") ?? ""), "readyz must not be cached");
      const body = await ready.json();
      assert(body.ok === true && typeof body.storage === "string" && body.storage.length > 0, "readyz body");
      readyChecked = true;
    }

    const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
    const errors = [];
    v.on("pageerror", (error) => errors.push(error.message));
    try {
      await v.addInitScript(() => {
        const Orig = window.WebSocket;
        window.__e2eSockets = [];
        window.WebSocket = class extends Orig {
          constructor(...args) {
            super(...args);
            window.__e2eSockets.push(this);
          }
        };
      });
      await v.goto(B + "/", { waitUntil: "domcontentloaded" });
      // .conn is in the sidebar footer, which is attached-but-hidden on the phone viewport: check
      // attached/text state rather than default visibility.
      await v.waitForSelector(".conn", { state: "attached", timeout: 10_000 });
      await v.waitForFunction(
        () => {
          const el = document.querySelector(".conn");
          return Boolean(el && el.classList.contains("on") && /실시간 연결됨/.test(el.textContent ?? ""));
        },
        undefined,
        { timeout: 10_000 },
      );
      await v.waitForFunction(() => (window.__e2eSockets?.length ?? 0) > 0, undefined, { timeout: 5_000 });
      // Record the transient reconnecting state with a MutationObserver so the ~500ms off window
      // cannot be missed under load, then close the captured socket gracefully as a proxy restart would.
      await v.evaluate(() => {
        const el = document.querySelector(".conn");
        const state = () => `${el.className}|${el.textContent}`;
        window.__e2eConnStates = [state()];
        window.__e2eObserver = new MutationObserver(() => {
          const next = state();
          if (window.__e2eConnStates.at(-1) !== next) window.__e2eConnStates.push(next);
        });
        window.__e2eObserver.observe(el, { attributes: true, childList: true, characterData: true, subtree: true });
        for (const socket of window.__e2eSockets) socket.close(1000, "e2e reconnect");
      });
      await v.waitForFunction(
        () => {
          const el = document.querySelector(".conn");
          const states = window.__e2eConnStates ?? [];
          const sawReconnecting = states.some((s) => /\boff\b/.test(s.split("|")[0]) && /다시 연결하는 중/.test(s));
          return Boolean(sawReconnecting && el && el.classList.contains("on") && /실시간 연결됨/.test(el.textContent ?? ""));
        },
        undefined,
        { timeout: 10_000 },
      );
      const states = await v.evaluate(() => {
        window.__e2eObserver?.disconnect();
        return [...(window.__e2eConnStates ?? []), `${document.querySelector(".conn").className}|${document.querySelector(".conn").textContent}`];
      });
      assert(
        states.some((s) => /\boff\b/.test(s.split("|")[0]) && /다시 연결하는 중/.test(s)),
        `reconnecting state observed: ${states.join(" -> ")}`,
      );
      assert(
        states.some((s) => /\bon\b/.test(s.split("|")[0]) && /실시간 연결됨/.test(s)),
        `connected state observed: ${states.join(" -> ")}`,
      );
      assert(!errors.length, `page errors: ${errors.join(" | ")}`);
    } finally {
      await v.close();
    }
  });
}
