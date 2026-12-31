// Starts the Playwright browser server and keeps its secret path out of the logs: `run-server` prints
// the whole address ("Listening on ws://…/<path>"), and anyone who can read pod logs could then drive the browser.
import { spawn } from "node:child_process";

const path = process.env.BROWSER_PATH ?? "";
if (!/^[A-Za-z0-9._~-]{16,}$/.test(path)) {
  console.error("BROWSER_PATH must be at least 16 letters, digits or . _ ~ -");
  process.exit(2);
}
const port = process.env.PORT || "3000";
const child = spawn(
  process.execPath,
  ["node_modules/playwright-core/cli.js", "run-server", "--host", "0.0.0.0", "--port", port, "--max-clients", process.env.MAX_CLIENTS || "4", "--path", `/${path}`],
  { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, BROWSER_PATH: undefined } },
);
const hide = (chunk) => chunk.toString().split(path).join("<secret>");
child.stdout.on("data", (c) => process.stdout.write(hide(c)));
child.stderr.on("data", (c) => process.stderr.write(hide(c)));
// The server does not stop on SIGTERM by itself: stop it, and do not wait on it for long.
for (const sig of ["SIGTERM", "SIGINT"])
  process.on(sig, () => {
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 3000).unref();
    setTimeout(() => process.exit(0), 4000).unref();
  });
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 0 : 1)));
