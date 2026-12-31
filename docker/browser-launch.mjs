// The browser pod: a headless Chromium served to the hub (Playwright's launchServer) behind a secret path,
// whose every connection goes through the egress guard below.
//
// Why a guard here and not only in the hub: this cluster's network plugin does not enforce NetworkPolicy,
// so the pod itself can reach the hub, the cloud metadata service and the cluster's API. The hub checks the
// address before a page opens, but a name can answer a public address to that check and a private one to
// Chromium a moment later (DNS rebinding), and a page's own scripts (WebSocket, fetch) do not pass the hub.
// So Chromium sends everything to this proxy, which resolves the name itself, refuses private addresses,
// and connects to the very address it checked.
import { lookup } from "node:dns/promises";
import { createServer, request as httpRequest } from "node:http";
import { connect as tcpConnect, isIP } from "node:net";
import { chromium } from "playwright-core";

const path = process.env.BROWSER_PATH ?? "";
if (!/^[A-Za-z0-9._~-]{16,}$/.test(path)) {
  console.error("BROWSER_PATH must be at least 16 letters, digits or . _ ~ -");
  process.exit(2);
}
const port = Number(process.env.PORT || 3000);

export function isPrivate(address) {
  const v = address.toLowerCase().replace(/^\[|\]$/g, "");
  const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivate(mapped[1]);
  if (isIP(v) === 4) {
    const [a, b] = v.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  if (isIP(v) === 6) return v === "::" || v === "::1" || /^f[cd]/.test(v) || /^fe[89ab]/.test(v) || /^ff/.test(v) || /^64:ff9b:/.test(v) || /^2002:/.test(v);
  return true; // not an address at all
}

/** The one public address to connect to for this host, or null when it is (or may be) private. */
async function resolvePublic(host) {
  const h = host.replace(/^\[|\]$/g, "");
  if (isIP(h)) return isPrivate(h) ? null : { address: h, family: isIP(h) };
  if (!h || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h.includes(".svc") || !h.includes(".")) return null;
  const all = await lookup(h, { all: true, verbatim: true }).catch(() => []);
  if (!all.length || all.some((a) => isPrivate(a.address))) return null;
  return all[0];
}

let blocked = 0;
const refuse = (what) => {
  blocked += 1;
  if (blocked <= 50 || blocked % 100 === 0) console.log(`blocked ${what} (${blocked} so far)`);
};

const proxy = createServer(async (req, res) => {
  // Plain http:// requests come as absolute URLs.
  let url;
  try {
    url = new URL(req.url);
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (url.protocol !== "http:") return void res.writeHead(400).end();
  const target = await resolvePublic(url.hostname);
  if (!target) {
    refuse(`http ${url.hostname}`);
    return void res.writeHead(403, { "content-type": "text/plain" }).end("blocked: private address");
  }
  const headers = { ...req.headers };
  delete headers["proxy-connection"];
  delete headers["proxy-authorization"];
  const up = httpRequest({ host: target.address, family: target.family, port: url.port || 80, method: req.method, path: url.pathname + url.search, headers, setHost: false }, (r) => {
    res.writeHead(r.statusCode ?? 502, r.headers);
    r.pipe(res);
  });
  up.on("error", () => res.headersSent ? res.destroy() : res.writeHead(502).end());
  req.pipe(up);
});
// https://, wss:// and ws:// (Chromium tunnels WebSockets) come as CONNECT host:port.
const tunnel = async (req, socket, head) => {
  const m = String(req.url).match(/^\[?([^\]]+?)\]?:(\d{1,5})$/);
  const target = m ? await resolvePublic(m[1]) : null;
  if (!m || !target) {
    refuse(`connect ${req.url}`);
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    return;
  }
  const up = tcpConnect({ host: target.address, port: Number(m[2]), family: target.family }, () => {
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head?.length) up.write(head);
    up.pipe(socket);
    socket.pipe(up);
  });
  up.on("error", () => socket.destroy());
  socket.on("error", () => up.destroy());
};
proxy.on("connect", tunnel);
proxy.on("upgrade", (req, socket) => (refuse(`upgrade ${req.url}`), socket.end("HTTP/1.1 403 Forbidden\r\n\r\n")));
await new Promise((ok) => proxy.listen(0, "127.0.0.1", ok));
const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;

const server = await chromium.launchServer({
  headless: true,
  host: "0.0.0.0",
  port,
  wsPath: `/${path}`,
  proxy: { server: proxyUrl, bypass: "<-loopback>" },
  args: [
    // Everything through the proxy, loopback too (Chromium skips the proxy for localhost by default).
    `--proxy-bypass-list=<-loopback>`,
    // WebRTC can send UDP around a proxy, which would reach private addresses directly.
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--disable-quic",
  ],
});
console.log(`Listening on ws://0.0.0.0:${port}/<secret> (egress guard ${proxyUrl})`);
let stopping = false;
const stop = async (code) => {
  stopping = true;
  await server.close().catch(() => {});
  process.exit(code);
};
// If Chromium dies, exit so the pod restarts instead of serving a dead browser.
server.process().on("exit", () => {
  if (stopping) return;
  console.error("chromium exited");
  process.exit(1);
});
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => void stop(0));
