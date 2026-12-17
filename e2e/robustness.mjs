import { B, browser, check, assert, storageState } from "./lib.mjs";

/** Preparedness and UI recovery: /readyz, and the live WebSocket coming back after it closes. */
export default async function ({ w, h, label }) {
  await check(`${label}: readyz answers and the live connection recovers after a socket drop`, async () => {
    const ready = await fetch(B + "/readyz");
    assert(ready.status === 200, `/readyz status ${ready.status}`);
    const body = await ready.json();
    assert(body.ok === true && body.storage, "readyz body");

    const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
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
      await v.goto(B + "/");
      await v.waitForSelector(".conn.on", { timeout: 10_000 });
      assert(/실시간 연결됨/.test(await v.locator(".conn").innerText()), "connected label");
      // Wait a tick so the store's socket is the one we captured, then drop it as a proxy restart would.
      await v.waitForFunction(() => window.__e2eSockets.length > 0);
      await v.evaluate(() => window.__e2eSockets.forEach((s) => s.close()));
      await v.waitForSelector(".conn.off", { timeout: 3_000 });
      assert(/다시 연결하는 중/.test(await v.locator(".conn").innerText()), "reconnecting label");
      await v.waitForSelector(".conn.on", { timeout: 8_000 });
      assert(/실시간 연결됨/.test(await v.locator(".conn").innerText()), "reconnected label");
    } finally {
      await v.close();
    }
  });
}
