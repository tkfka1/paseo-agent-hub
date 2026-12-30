import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { B, agents, assert, browser, check, storageState, token, work } from "./lib.mjs";

/** Pictures and files: images in replies, the files panel, photos made smaller before sending. Runs once per window size (desktop, desktop dark, phone) on the shared page `p`. */
export default async function ({ p, w, h, label, dark }) {
  if (agents.length && !dark && w > 900 && agents.length > 1) await check(`${label}: files on a message sit on their own row in a narrow pane, and a link in my message stays readable`, async () => {
    const v = await browser.newPage({ storageState, viewport: { width: 1100, height: h } });
    await v.route("**/timeline*", async (r) => {
      const res = await r.fetch(); const j = await res.json();
      j.entries = [...(j.entries ?? []), { timestamp: new Date().toISOString(), item: { type: "user_message", text: "이 링크 봐줘 https://example.com/a/b 그리고 [문서](https://example.com/doc)" } }];
      return r.fulfill({ json: j });
    });
    const open = agents.slice(0, 2).map((a) => `${encodeURIComponent(a.hostId)}/${encodeURIComponent(a.agentId)}`).join(",");
    await v.goto(B + `/#/?open=${open}`); await v.waitForSelector(".agent-page.pane .composer textarea", { timeout: 15_000 });
    const pane = v.locator(".agent-page.pane").first();
    for (const name of ["02 경력기술서-정한교.pdf", "01 이력서-정한교.pdf", "03 자기소개서-정한교.pdf"])
      await pane.locator(".composer-attach input[type=file]").setInputFiles({ name, mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n%%EOF\n") });
    await pane.locator(".composer-file").nth(2).waitFor();
    await pane.locator(".msg.user .bubble a").first().waitFor({ timeout: 15_000 });
    const m = await pane.evaluate((el) => {
      const c = el.querySelector(".composer"), rect = (q) => el.querySelector(q).getBoundingClientRect();
      const link = el.querySelector(".msg.user .bubble a"), bub = el.querySelector(".msg.user .bubble");
      return { composer: c.getBoundingClientRect().width, files: rect(".composer-images").width, filesTop: rect(".composer-images").top, box: rect(".composer textarea").width, boxTop: rect(".composer textarea").top, send: rect(".composer-actions .button.primary").height,
        link: link ? getComputedStyle(link).color : null, bubble: bub ? getComputedStyle(bub).backgroundColor : null, underline: link ? getComputedStyle(link).textDecorationLine : null };
    });
    if (process.env.E2E_SHOTS) await v.screenshot({ path: join(process.env.E2E_SHOTS, "pane-files.png") });
    assert(m.files > m.composer * 0.9 && m.filesTop < m.boxTop, `files on a row above the box: ${JSON.stringify(m)}`);
    assert(m.box > 120, `the message box keeps its width: ${JSON.stringify(m)}`);
    assert(m.send < 50, `보내기 stays on one line: ${JSON.stringify(m)}`);
    assert(m.link && m.link !== m.bubble && m.underline.includes("underline"), `a link in my message differs from the bubble: ${JSON.stringify(m)}`);
    await v.close();
  });
  if (agents.length) {
    if (agents.length && !dark && w > 900) await check(`${label}: an image in a reply shows, from the agent's folder only`, async () => {
      const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
      // 1×1 PNG for any file the page asks for; a reply with a picture in the folder, one outside it, one on another site.
      const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
      const asked = [], outside = [];
      await v.route("**/file/raw?*", (r) => { asked.push(new URL(r.request().url()).searchParams.get("path")); return r.fulfill({ body: png, contentType: "image/png" }); });
      await v.route("**/agents/*/image?*", (r) => { outside.push(new URL(r.request().url()).searchParams.get("path")); return r.fulfill({ body: png, contentType: "image/png" }); });
      const videos = [];
      await v.route("**/agents/*/media?*", (r) => { videos.push(new URL(r.request().url()).searchParams.get("path")); return r.fulfill({ status: 404, body: "" }); });
      await v.route("**/timeline*", async (r) => {
        const res = await r.fetch(); const j = await res.json();
        j.entries = [...(j.entries ?? []),
          { timestamp: new Date().toISOString(), item: { type: "tool_call", callId: "e2e-read-1", name: "read", status: "completed", detail: { type: "read", filePath: "shots/read.png" } } },
          { timestamp: new Date().toISOString(), item: { type: "assistant_message", text: "읽었습니다." } },
          { timestamp: new Date().toISOString(), item: { type: "tool_call", callId: "e2e-read-2", name: "Read", status: "completed", detail: { type: "read", filePath: "shots/twice.png", content: "[image]" } } },
          { timestamp: new Date().toISOString(), item: { type: "assistant_message", text: "![Image](shots/copy.png)" } },
          { timestamp: new Date().toISOString(), item: { type: "assistant_message", text: "[모바일 화면으로 보기 · 5초 영상](sandbox:/mnt/data/scroll.webm)" } },
          { timestamp: new Date().toISOString(), item: { type: "assistant_message", text: "결과입니다.\n\n![차트](out/chart.png)\n\n밖: ![x](sandbox:/mnt/data/x.png) 막힘: ![z](../z.png) 웹: ![y](https://example.com/y.png)\n\n저장: `out/chart.png`" } }];
        return r.fulfill({ json: j });
      });
      await v.goto(B + `/#/agent/${agents[0].hostId}/${agents[0].agentId}`);
      await v.waitForSelector(".md-image img", { timeout: 15_000 }); await v.waitForTimeout(400);
      await v.waitForTimeout(600);
      // A read tool's picture shows under its line; one the next reply already shows is not repeated.
      assert((await v.locator(".tool-image .md-image img").count()) === 1, "one preview under a read tool");
      assert((await v.locator(".md-image img").count()) === 4, `pictures: ${await v.locator(".md-image img").count()} (read, reply copy, folder, outside)`);
      assert(asked.length >= 1 && asked.every((p) => ["out/chart.png", "shots/read.png", "shots/copy.png"].includes(p)) && !asked.includes("shots/twice.png"), `files asked for: ${asked.join(", ")}`);
      assert(outside.length >= 1 && outside.every((p) => p === "/mnt/data/x.png"), `outside asked for: ${outside.join(", ")}`);
      assert(/열 수 없습니다/.test(await v.locator(".md-image-missing").first().innerText()), "a .. path says it cannot open");
      assert((await v.locator("a.md-image-link").getAttribute("href")) === "https://example.com/y.png", "another site stays a link");
      // A link to a video ([설명](sandbox:/…/x.webm)) is a player with its label, loading through the hub.
      // (The stub answers 404, so the player turns into "파일을 열 수 없습니다" with its label: both count.)
      const vid = await v.locator(".md-video, .md-image-missing", { hasText: "5초 영상" }).count();
      assert(vid === 1, "video link becomes a player (or says it cannot open), with its label");
      assert(videos.includes("/mnt/data/scroll.webm"), `video asked for: ${videos.join(", ")}`);
      await v.locator(".md-image-peek").first().click();
      // The dialog draws on the next frame: wait for it instead of looking at once.
      assert(await v.locator("dialog.image-zoom img").waitFor({ state: "visible", timeout: 5000 }).then(() => true, () => false), "보기 opens it large");
      await v.close();
    });
  }
  if (agents.length) {
    if (agents.length && !dark && w > 900) await check(`${label}: files panel plays audio, shows a PDF, and finds text inside a file`, async () => {
      const dir = join(work, "files"); mkdirSync(dir, { recursive: true });
      // One second of a 440 Hz tone (16-bit mono WAV), a one-page PDF, and a text file with three hits.
      const n = 8000, wav = Buffer.alloc(44 + n * 2);
      wav.write("RIFF", 0); wav.writeUInt32LE(36 + n * 2, 4); wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
      wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(n * 2, 40);
      for (let i = 0; i < n; i++) wav.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / 8000) * 8000), 44 + i * 2);
      writeFileSync(join(dir, "tone.wav"), wav);
      writeFileSync(join(dir, "doc.pdf"), "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n");
      writeFileSync(join(dir, "notes.txt"), Array.from({ length: 300 }, (_, i) => (i === 10 || i === 150 || i === 290 ? `line ${i} Needle here` : `line ${i}`)).join("\n"));
      const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
      await v.goto(B + `/#/?open=${agents[0].hostId}/${agents[0].agentId}/files`);
      await v.waitForSelector(".files-panel .file-row", { timeout: 15_000 });
      const into = async (name) => { await v.fill(".files-panel input[placeholder='이 폴더에서 찾기']", name); await v.locator(".file-row", { hasText: name }).first().click(); };
      await into(work.split("/").pop()); await v.waitForTimeout(400); await into("files");
      await v.waitForFunction(() => document.querySelector(".files-panel input[placeholder='이 폴더에서 찾기']")?.value === "", null, { timeout: 5000 }).catch(() => { throw new Error("the folder filter clears in a new folder"); });
      await v.waitForSelector(".file-row:has-text('tone.wav')");
      await v.locator(".file-row", { hasText: "tone.wav" }).click();
      await v.waitForSelector("audio.file-audio");
      const dur = await v.evaluate(() => new Promise((r) => { const a = document.querySelector("audio.file-audio"); if (a.readyState >= 1) r(a.duration); a.onloadedmetadata = () => r(a.duration); a.onerror = () => r(-1); setTimeout(() => r(-2), 8000); }));
      assert(Math.abs(dur - 1) < 0.05, `audio duration ${dur}`);
      await v.locator(".files-head button[aria-label='목록으로']").click();
      await v.locator(".file-row", { hasText: "doc.pdf" }).click();
      await v.waitForSelector("iframe.file-pdf");
      const pdf = await v.evaluate(async () => { const r = await fetch(document.querySelector("iframe.file-pdf").src); return { type: r.headers.get("content-type"), csp: r.headers.get("content-security-policy"), xfo: r.headers.get("x-frame-options"), disp: r.headers.get("content-disposition") }; });
      assert(pdf.type === "application/pdf" && /frame-ancestors 'self'/.test(pdf.csp) && /default-src 'none'/.test(pdf.csp) && pdf.xfo === "SAMEORIGIN" && /^inline/.test(pdf.disp), JSON.stringify(pdf));
      const main = await v.evaluate(async () => (await fetch("./")).headers.get("x-frame-options"));
      assert(main === "DENY", `the app itself still refuses frames: ${main}`);
      await v.locator(".files-head button[aria-label='목록으로']").click();
      await v.locator(".file-row", { hasText: "notes.txt" }).click();
      await v.waitForSelector(".file-text");
      await v.locator(".files-head button[aria-label='파일 안에서 찾기']").click();
      await v.fill(".file-find input", "needle");
      await v.waitForFunction(() => document.querySelector(".file-find-count")?.textContent === "1/3");
      await v.keyboard.press("Enter");
      await v.waitForFunction(() => document.querySelector(".file-find-count")?.textContent === "2/3");
      const seen = await v.evaluate(() => { const l = document.querySelector(".file-line.hit"); const b = document.querySelector(".file-body").getBoundingClientRect(); const r = l.getBoundingClientRect(); return { ln: l.dataset.ln, marks: document.querySelectorAll(".file-text mark").length, inView: r.top >= b.top && r.bottom <= b.bottom }; });
      assert(seen.ln === "150" && seen.marks === 3 && seen.inView, JSON.stringify(seen));
      await v.close();
    });
  }
  if (agents.length) {
    if (w > 900 && !dark) await check(`${label}: files dragged onto the chat: a cover shows, they upload to the host, go with the message by id, and a refused one can be tried again`, async () => {
      const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
      let sent = null;
      await v.route("**/agents/*/send", (r) => { sent = r.request().postDataJSON(); return r.fulfill({ json: { ok: true, queued: false } }); });
      await v.goto(B + "/"); await v.waitForSelector(".app-shell");
      await v.goto(B + `/#/agent/${agents[0].hostId}/${agents[0].agentId}`); await v.waitForSelector(".composer textarea");
      // Files from outside the page, as a real drag carries them.
      const drag = (sel, names, types) => v.evaluate(({ sel, names, types }) => {
        const dt = new DataTransfer();
        names.forEach((n, i) => dt.items.add(new File([n.startsWith("pic") ? Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0)) : `${n}: 내용`], n, { type: n.startsWith("pic") ? "image/png" : n.endsWith(".csv") ? "text/csv" : "text/plain" })));
        const t = document.querySelector(sel);
        return types.map((type) => t.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true })));
      }, { sel, names, types });
      // Over the conversation, not only the message box: the cover shows, and goes when the drag leaves.
      await drag(".timeline", ["a.txt"], ["dragenter", "dragover"]);
      await v.waitForSelector(".drop-overlay");
      await drag(".timeline", ["a.txt"], ["dragleave"]);
      assert((await v.locator(".drop-overlay").count()) === 0, "the cover goes when the drag leaves");
      // A drop: the picture is a picture, the other two are files uploaded to the host.
      await drag(".timeline", ["명단 테스트.csv", "notes.md", "pic.png"], ["dragenter", "drop"]);
      await v.waitForFunction(() => document.querySelectorAll(".composer-file.done").length === 2, null, { timeout: 20_000 });
      assert((await v.locator(".drop-overlay").count()) === 0 && (await v.locator(".composer-thumb").count()) === 1, "the picture went the picture way");
      assert((await v.locator(".composer-file-name").allInnerTexts()).join("|") === "명단 테스트.csv|notes.md", "chips in drop order");
      await v.locator(".composer textarea").fill("파일 확인");
      await v.getByRole("button", { name: "보내기", exact: true }).click();
      for (let i = 0; i < 40 && !sent; i++) await v.waitForTimeout(100);
      assert(sent?.files?.length === 2 && sent.files.every((id) => /^upload_/.test(id)) && sent.images?.length === 1, `sent: ${JSON.stringify(sent)?.slice(0, 200)}`);
      assert(!sent.files.some((f) => typeof f !== "string"), "only ids go to the hub, never a path");
      await v.waitForFunction(() => document.querySelectorAll(".composer-file").length === 0, null, { timeout: 5000 }).catch(() => { throw new Error("chips are cleared after sending"); });
      // The host refuses one: the chip says so, sending waits, and trying again works.
      let refuse = true;
      await v.route("**/agents/*/upload*", (r) => (refuse ? r.fulfill({ status: 502, json: { error: "호스트가 파일을 받지 못했습니다.", code: "upload_failed" } }) : r.fallback()));
      await drag(".composer textarea", ["x.log"], ["dragenter", "drop"]);
      await v.waitForSelector(".composer-file.error");
      assert(await v.getByRole("button", { name: "보내기", exact: true }).isDisabled(), "no sending with a file that failed");
      assert(/받지 못했습니다/.test(await v.locator(".composer-file-error").innerText()), "the reason is shown");
      refuse = false;
      await v.locator(".composer-file-retry").click();
      await v.waitForSelector(".composer-file.done");
      assert(!(await v.getByRole("button", { name: "보내기", exact: true }).isDisabled()), "sendable after the retry");
      // Eleven at once: ten go in, and it says so.
      await drag(".composer textarea", Array.from({ length: 11 }, (_, i) => `f${i}.txt`), ["dragenter", "drop"]);
      await v.waitForSelector(".composer .error");
      assert((await v.locator(".composer-file").count()) === 10 && /10개까지/.test(await v.locator(".composer .error").first().innerText()), "ten files at most");
      // Away from a chat a dropped file must not make the browser leave the app.
      const url = v.url();
      const outside = await drag(".hk-sidebar", ["x.txt"], ["dragover", "drop"]);
      assert(outside.every((notCancelled) => notCancelled === false), "a drop away from the chat is cancelled, not followed");
      assert(v.url() === url, "still on the chat");
      // The hub's side: no empty files, no unknown agents, no file ids that were not uploaded for this agent.
      const post = (path, init) => fetch(B + path, { method: "POST", ...init, headers: { authorization: `Bearer ${token}`, ...(init.headers ?? {}) } });
      const base = `/api/hosts/${agents[0].hostId}/agents/${agents[0].agentId}`;
      const bin = { "content-type": "application/octet-stream" };
      assert((await post(`${base}/upload?name=a.txt`, { headers: bin, body: Buffer.alloc(0) })).status === 400, "empty file refused");
      assert((await post(`/api/hosts/${agents[0].hostId}/agents/nope/upload?name=a.txt`, { headers: bin, body: Buffer.from("x") })).status === 404, "unknown agent refused");
      const gone = await post(`${base}/send`, { headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "x", files: ["upload_not-mine"] }) });
      assert(gone.status === 400 && (await gone.json()).code === "upload_gone", "an id that was not uploaded here is refused");
      await v.close();
    });
    if (agents.length > 1 && w > 900 && !dark) await check(`${label}: what is attached stays with its chat: uploads go on while you are in another chat, the card shows it, and a finished one survives a reload`, async () => {
      const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
      let sent = null;
      await v.route("**/agents/*/send", (r) => { sent = r.request().postDataJSON(); return r.fulfill({ json: { ok: true, queued: false } }); });
      // The upload takes a while, so there is time to leave the chat.
      await v.route("**/agents/*/upload*", async (r) => { await new Promise((res) => setTimeout(res, 2500)); await r.fallback(); });
      const here = `/#/agent/${agents[0].hostId}/${agents[0].agentId}`, other = `/#/agent/${agents[1].hostId}/${agents[1].agentId}`;
      await v.goto(B + "/"); await v.waitForSelector(".app-shell");
      await v.goto(B + here); await v.waitForSelector(".composer textarea");
      await v.evaluate(() => {
        const dt = new DataTransfer();
        dt.items.add(new File(["내용"], "유지 테스트.txt", { type: "text/plain" }));
        dt.items.add(new File([Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0))], "pic.png", { type: "image/png" }));
        const t = document.querySelector(".timeline");
        for (const type of ["dragenter", "drop"]) t.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
      });
      await v.waitForSelector(".composer-file.uploading, .composer-file.waiting");
      await v.waitForSelector(".composer-thumb");
      // Go to the list, then to another chat, while it is still going up.
      await v.evaluate(() => (location.hash = "#/"));
      await v.waitForSelector(".board .agent-card");
      const badge = await v.locator(`[data-agent="${agents[0].hostId}:${agents[0].agentId}"] .upload-badge`).first().innerText().catch(() => "");
      assert(/📎/.test(badge), `the chat's card says its files are going up: "${badge}"`);
      await v.evaluate((h) => (location.hash = h), other.slice(1));
      await v.waitForSelector(".composer textarea");
      assert((await v.locator(".composer-file").count()) === 0 && (await v.locator(".composer-thumb").count()) === 0, "the other chat has none of it");
      // Back: still there, and it finished while we were away.
      await v.evaluate((h) => (location.hash = h), here.slice(1));
      await v.waitForSelector(".composer textarea");
      assert((await v.locator(".composer-thumb").count()) === 1, "the picture is still attached");
      await v.waitForSelector(".composer-file.done", { timeout: 15_000 });
      assert((await v.locator(".composer-file-name").innerText()) === "유지 테스트.txt", "the file is still attached");
      // A reload keeps the finished file (not the picture, which is not saved).
      await v.reload(); await v.waitForSelector(".composer textarea");
      await v.waitForSelector(".composer-file.done");
      assert((await v.locator(".composer-file-name").innerText()) === "유지 테스트.txt", "the finished file survives a reload");
      assert((await v.locator(".composer-file-retry").count()) === 0, "nothing to retry with after a reload");
      await v.locator(".composer textarea").fill("유지");
      await v.getByRole("button", { name: "보내기", exact: true }).click();
      for (let i = 0; i < 40 && !sent; i++) await v.waitForTimeout(100);
      assert(sent?.files?.length === 1 && /^upload_/.test(sent.files[0]), `sent after the reload: ${JSON.stringify(sent)?.slice(0, 160)}`);
      await v.waitForFunction(() => !document.querySelector(".composer-file"), null, { timeout: 5000 });
      const kept = await v.evaluate(() => Object.keys(sessionStorage).filter((k) => k.startsWith("agent-hub:draft-files:")));
      assert(kept.length === 0, `nothing kept after sending: ${kept}`);
      await v.close();
    });
    if (w > 900 && !dark) await check(`${label}: a large photo is made smaller before it is sent, a small one is not`, async () => {
      const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
      const make = (W, H, q) => v.evaluate(async ([W, H, q]) => {
        const c = document.createElement("canvas"); c.width = W; c.height = H; const x = c.getContext("2d");
        for (let i = 0; i < 200; i++) { x.fillStyle = `hsl(${(i * 7) % 360},50%,${20 + (i % 50)}%)`; x.beginPath(); x.arc(Math.random() * W, Math.random() * H, 20 + Math.random() * 300, 0, 7); x.fill(); }
        const d = x.getImageData(0, 0, W, H); for (let i = 0; i < d.data.length; i += 4) { const n = (Math.random() - 0.5) * 30; d.data[i] += n; d.data[i + 1] += n; d.data[i + 2] += n; } x.putImageData(d, 0, 0);
        const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", q));
        const bytes = new Uint8Array(await blob.arrayBuffer()); let bin = ""; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return btoa(bin);
      }, [W, H, q]);
      let sent = null;
      await v.route("**/agents/*/send", (r) => { sent = r.request().postDataJSON(); return r.fulfill({ json: { ok: true, queued: false } }); });
      await v.goto(B + "/"); await v.waitForSelector(".app-shell");
      await v.goto(B + `/#/agent/${agents[0].hostId}/${agents[0].agentId}`);
      await v.waitForSelector(".composer textarea");
      const attach = async (b64, name) => { await v.locator(".composer-attach input[type=file]").setInputFiles({ name, mimeType: "image/jpeg", buffer: Buffer.from(b64, "base64") }); await v.waitForSelector(".composer-thumb"); };
      const big = await make(4032, 3024, 0.95);
      assert(big.length * 0.75 > 2_000_000, `test photo should be large: ${big.length * 0.75}`);
      await attach(big, "big.jpg");
      await v.locator(".composer textarea").fill("사진");
      await v.getByRole("button", { name: "보내기", exact: true }).click();
      await v.waitForFunction(() => true); for (let i = 0; i < 40 && !sent; i++) await v.waitForTimeout(100);
      assert(sent?.images?.length === 1, "one image sent");
      const out = sent.images[0];
      assert(out.data.length < 1_400_000, `sent ${(out.data.length / 1e6).toFixed(2)} MB of base64, original ${(big.length / 1e6).toFixed(2)}`);
      const dims = await v.evaluate((d) => new Promise((res) => { const i = new Image(); i.onload = () => res([i.width, i.height]); i.src = "data:image/jpeg;base64," + d; }), out.data);
      assert(Math.max(...dims) === 2048 && dims[0] / dims[1] > 1.3 && dims[0] / dims[1] < 1.36, `sent size ${dims}`);
      assert(sent.thumbs?.length === 1 && sent.thumbs[0].startsWith("data:image/jpeg"), "preview kept for the hub");
      // A small picture goes up untouched.
      sent = null;
      const small = await make(800, 600, 0.8);
      await attach(small, "small.jpg");
      await v.locator(".composer textarea").fill("작은 사진");
      await v.getByRole("button", { name: "보내기", exact: true }).click();
      for (let i = 0; i < 40 && !sent; i++) await v.waitForTimeout(100);
      assert(sent?.images?.[0]?.data === small, "small picture is sent as it is");
      assert((await v.locator(".image-original").count()) === 0, "no 원본 toggle when nothing was made smaller");
      // The original can be chosen for a message.
      sent = null;
      await attach(big, "big2.jpg");
      const toggle = v.locator(".image-original");
      await toggle.waitFor();
      assert(/원본으로\?/.test(await toggle.innerText()), "offers the original");
      await toggle.click();
      assert(/원본으로 보내기 · \d+\.\dMB/.test(await toggle.innerText()), `shows the size: ${await toggle.innerText()}`);
      await v.locator(".composer textarea").fill("원본");
      await v.getByRole("button", { name: "보내기", exact: true }).click();
      for (let i = 0; i < 60 && !sent; i++) await v.waitForTimeout(100);
      assert(sent?.images?.[0]?.data === big, "the original is sent byte for byte");
      sent = null;
      await attach(big, "big3.jpg");
      assert(/원본으로\?/.test(await v.locator(".image-original").innerText()), "the choice does not carry over to the next message");
      await v.close();
    });
  }
}
