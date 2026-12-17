/**
 * Screen tests: `npm run build && npm run test:e2e`.
 *
 * Starts a throwaway Paseo daemon and a hub on free ports, adds two quick Kiro agents if Kiro is
 * installed (otherwise only the screens that need no agents run), then checks the main screens in
 * a headless Chromium at desktop and phone sizes, and in WebKit as iPhones. Needs `paseo` on PATH and
 * a Chromium from Playwright (`npx playwright-core install chromium-headless-shell`) or PLAYWRIGHT_CHROMIUM.
 * Everything is deleted afterwards. E2E_ONLY=text runs only the checks whose name contains it;
 * E2E_SHOTS=dir saves screenshots.
 *
 * Setup is in e2e/lib.mjs, the checks in e2e/<area>.mjs.
 */
import { agents, assert, browser, children, cleanup, page, results, sleep } from "./lib.mjs";
import pages from "./pages.mjs";
import widgets from "./widgets.mjs";
import phone from "./phone.mjs";
import files from "./files.mjs";
import boards from "./boards.mjs";
import chat from "./chat.mjs";
import favorites from "./favorites.mjs";
import robustness from "./robustness.mjs";

await import("./login.mjs");
console.log("hub screens");
for (const [w, h, label, dark] of [[1440, 900, "desktop", false], [1440, 900, "desktop dark", true], [390, 844, "phone", false]]) {
  const p = await page(w, h, dark);
  for (const area of [pages, widgets, phone, files, boards, chat, favorites, robustness]) await area({ p, w, h, label, dark });
  if (agents.length) assert(!p.errors.length, `page errors: ${p.errors.join(" | ")}`);
  await p.close();
}
await browser.close();

await import("./iphone.mjs");
// Last, because setting the account signs out the session every check above shares.
await import("./account.mjs");

const { passed, failures } = results();
console.log(`\n${passed} passed, ${failures.length} failed`);
for (const c of children) try { process.kill(-c.pid, "SIGTERM"); } catch {}
await sleep(1500);
cleanup();
process.exit(failures.length ? 1 : 0);
