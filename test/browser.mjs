// End-to-end test in a separate, muted, headless Chrome. Usage: node test/browser.mjs [name filter]
// NO_HELPER=1 runs the check for a missing helper instead.
// Needs: VIDEO_SAVER_PROFILE=$PWD/test/.profile ./install.sh
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { cpSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const OUT = process.env.OUT ?? path.join(ROOT, "test/out/e2e");
const MEDIA = path.join(ROOT, "test/out/media");
// A fresh profile each run: Chrome caches the extension's worker between runs.
const PROFILE = mkdtempSync(path.join(tmpdir(), "video-saver-"));
const NO_HELPER = Boolean(process.env.NO_HELPER);
if (!NO_HELPER) cpSync(path.join(ROOT, "test/.profile/NativeMessagingHosts"), `${PROFILE}/NativeMessagingHosts`, { recursive: true });
const only = process.argv[2];
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- media
if (!existsSync(`${MEDIA}/hls/master.m3u8`)) {
  mkdirSync(`${MEDIA}/hls`, { recursive: true });
  const ff = (...args) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args]);
  ff("-f", "lavfi", "-i", "testsrc2=s=1280x720:d=12:r=24", "-f", "lavfi", "-i", "sine=d=12", "-c:v", "libx264", "-preset", "veryfast",
    "-g", "48", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", `${MEDIA}/clip.mp4`);
  ff("-i", `${MEDIA}/clip.mp4`, "-c", "copy", "-movflags", "frag_keyframe+empty_moov+default_base_moof", `${MEDIA}/frag.mp4`);
  for (const [height, rate] of [[720, "900k"], [360, "300k"]])
    ff("-i", `${MEDIA}/clip.mp4`, "-vf", `scale=-2:${height}`, "-c:v", "libx264", "-preset", "veryfast", "-b:v", rate, "-g", "48", "-c:a", "aac",
      "-hls_time", "2", "-hls_playlist_type", "vod", "-hls_segment_filename", `${MEDIA}/hls/${height}_%d.ts`, `${MEDIA}/hls/${height}.m3u8`);
  writeFileSync(`${MEDIA}/hls/master.m3u8`, "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1100000,RESOLUTION=1280x720\n720.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=450000,RESOLUTION=640x360\n360.m3u8\n");
}

const player = (setup) => `<!doctype html><title>Stream page</title><body style="margin:0;background:#111"><video id=v muted loop style="width:960px;height:540px;display:block"></video><script>
const v=document.getElementById("v");(async()=>{${setup}
const ms=new MediaSource();v.src=URL.createObjectURL(ms);await new Promise(r=>ms.onsourceopen=r);
const sb=ms.addSourceBuffer('video/mp4; codecs="avc1.64001f,mp4a.40.2"');sb.appendBuffer(await (await fetch("/frag.mp4")).arrayBuffer());
await new Promise(r=>sb.onupdateend=r);ms.endOfStream();v.play()})()</script>`;
const PAGES = {
  "/file": `<!doctype html><title>File: a/b test</title><body style="margin:0"><video src="/clip.mp4" muted autoplay loop style="width:960px;height:540px"></video>`,
  "/hls": player(`await fetch("/hls/master.m3u8");await fetch("/hls/360.m3u8");`),
  "/refused": `<!doctype html><title>Referrer only</title><body style="margin:0"><video src="/guarded.mp4" muted autoplay loop style="width:960px;height:540px"></video>`,
  "/none": `<!doctype html><title>Nothing here</title><p>text</p>`,
};
let slow = false;
const server = createServer((request, response) => {
  const { pathname } = new URL(request.url, "http://x");
  if (pathname === "/frame") return response.setHeader("content-type", "text/html").end(`<!doctype html><title>Article with player</title><body style="margin:0"><iframe src="http://localhost:${server.address().port}/hls" style="width:1000px;height:560px;border:0"></iframe>`);
  if (PAGES[pathname]) return response.setHeader("content-type", "text/html").end(PAGES[pathname]);
  let file = path.join(MEDIA, path.normalize(pathname));
  if (pathname === "/guarded.mp4") {
    if (!request.headers.referer) return response.writeHead(403).end();
    file = `${MEDIA}/clip.mp4`;
  }
  if (!existsSync(file)) return response.writeHead(404).end();
  const size = statSync(file).size;
  const range = /bytes=(\d+)-(\d*)/.exec(request.headers.range ?? "");
  const [from, to] = range ? [Number(range[1]), range[2] ? Number(range[2]) : size - 1] : [0, size - 1];
  const type = { ".mp4": "video/mp4", ".m3u8": "application/vnd.apple.mpegurl", ".ts": "video/mp2t" }[path.extname(file)];
  response.writeHead(range ? 206 : 200, { "content-type": type, "content-length": to - from + 1, "accept-ranges": "bytes", ...(range && { "content-range": `bytes ${from}-${to}/${size}` }) });
  const delay = slow && file.endsWith(".ts") ? 4000 : 0;
  setTimeout(() => createReadStream(file, { start: from, end: to }).pipe(response), delay);
});
await new Promise((resolve) => server.listen(0, resolve));
const BASE = `http://127.0.0.1:${server.address().port}`;

// --------------------------------------------------------------- chrome
mkdirSync(`${PROFILE}/Default`, { recursive: true });
writeFileSync(`${PROFILE}/Default/Preferences`, JSON.stringify({ download: { default_directory: OUT, prompt_for_download: false } }));
const chrome = spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", [
  "--headless=new", "--mute-audio", "--no-first-run", "--remote-debugging-pipe", "--enable-unsafe-extension-debugging",
  "--window-size=1280,800",
  "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", "--disable-background-timer-throttling", `--user-data-dir=${PROFILE}`, "about:blank",
], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], env: { ...process.env, VIDEO_SAVER_DIR: OUT } });
process.on("exit", () => {
  chrome.kill();
  rmSync(PROFILE, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
let nextId = 1, buffer = "";
const waiting = new Map(), listeners = new Set();
chrome.stdio[4].on("data", (chunk) => {
  buffer += chunk;
  for (let end; (end = buffer.indexOf("\0")) >= 0; buffer = buffer.slice(end + 1)) {
    const message = JSON.parse(buffer.slice(0, end));
    if (message.id) {
      const { resolve, reject } = waiting.get(message.id);
      waiting.delete(message.id);
      message.error ? reject(new Error(message.error.message)) : resolve(message.result);
    } else for (const listener of listeners) listener(message);
  }
});
const cdp = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const id = nextId++;
  waiting.set(id, { resolve, reject });
  chrome.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + "\0");
});
async function evaluate(session, expression) {
  const { result, exceptionDetails } = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, session);
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  return result.value;
}
async function until(what, check, ms = 15000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    if ((last = await check())) return last;
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const assert = (condition, message) => { if (!condition) throw new Error(message); };

const { id: EXTENSION } = await cdp("Extensions.loadUnpacked", { path: path.join(ROOT, "extension") });

class Page {
  static async open(url, before) {
    const page = new Page();
    ({ targetId: page.target } = await cdp("Target.createTarget", { url: "about:blank", newWindow: true }));
    ({ sessionId: page.session } = await cdp("Target.attachToTarget", { targetId: page.target, flatten: true }));
    await cdp("Page.enable", {}, page.session);
    await before?.(page);
    await cdp("Page.navigate", { url }, page.session);
    return page;
  }
  run(expression) { return evaluate(this.session, expression); }
  async mouse(type, x, y) {
    await cdp("Input.dispatchMouseEvent", { type, x, y, ...(type !== "mouseMoved" && { button: "left", clickCount: 1 }) }, this.session);
  }
  async click(x, y) { for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await this.mouse(type, x, y); }
  // The button lives in a closed shadow root; only the debugger can see inside.
  async ui() {
    const { root } = await cdp("DOM.getDocument", { depth: -1, pierce: true }, this.session);
    const found = [];
    const text = (node) => (node.nodeValue ?? "") + (node.children ?? []).map(text).join("");
    const walk = (node, inside) => {
      const mine = inside || node.localName === "video-saver-button";
      if (mine && ["button", "p"].includes(node.localName)) found.push({ id: node.nodeId, text: text(node) });
      for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? []), ...(node.contentDocument ? [node.contentDocument] : [])]) walk(child, mine);
    };
    walk(root, false);
    for (const item of found) item.quad = (await cdp("DOM.getContentQuads", { nodeId: item.id }, this.session).catch(() => ({ quads: [] }))).quads[0];
    return found.filter((item) => item.quad);
  }
  async press(label, x = 400, y = 250) {
    const start = Date.now();
    const item = await until(`button "${label}"`, async () => {
      await this.mouse("mouseMoved", x + Math.random() * 5, y);
      return (await this.ui()).find((entry) => entry.text === label);
    });
    const [x1, y1, , , x2, y2] = item.quad;
    await this.click((x1 + x2) / 2, (y1 + y2) / 2);
    if (process.env.TIMING) console.log(`      press ${label}: ${Date.now() - start}ms`);
  }
  async sees(label, ms) {
    return until(`"${label}" on the video`, async () => {
      await this.mouse("mouseMoved", 400 + Math.random() * 5, 250);
      return (await this.ui()).some((entry) => entry.text.includes(label));
    }, ms);
  }
  async shot(name) {
    const { data } = await cdp("Page.captureScreenshot", {}, this.session);
    writeFileSync(path.join(OUT, `${name}.png`), Buffer.from(data, "base64"));
  }
}
// Don't open pages before the extension is listening for requests.
await until("service worker", async () => {
  const { targetInfos } = await cdp("Target.getTargets");
  const worker = targetInfos.find((t) => t.type === "service_worker" && t.url.includes(EXTENSION));
  if (!worker) return false;
  const { sessionId } = await cdp("Target.attachToTarget", { targetId: worker.targetId, flatten: true });
  const listening = await evaluate(sessionId, `Boolean(globalThis.chrome?.webRequest?.onHeadersReceived.hasListeners())`);
  await cdp("Target.detachFromTarget", { sessionId });
  return listening;
});

const popup = async (url) => {
  const page = await Page.open(`chrome-extension://${EXTENSION}/popup.html?tab=0`);
  const id = await until("tab id", () => page.run(`chrome.tabs?.query({}).then(t=>t.find(x=>x.url===${JSON.stringify(url)})?.id)`));
  await cdp("Emulation.setDeviceMetricsOverride", { width: 340, height: 420, deviceScaleFactor: 2, mobile: false }, page.session);
  await cdp("Page.navigate", { url: `chrome-extension://${EXTENSION}/popup.html?tab=${id}` }, page.session);
  await until("popup", () => page.run(`document.getElementById("title")?.textContent !== "Looking for a video…"`));
  return page;
};
const popupReady = async (url) => {
  const page = await popup(url);
  await until("quality choices", () => page.run(`!document.getElementById("form").hidden && !document.getElementById("save").disabled`), 20000);
  return page;
};
// Wait for one download's row to finish, ignoring the other tests' rows.
const rowStatus = (page, title) => until(`"${title}" to finish`, () => page.run(`(() => {
  const row = [...document.querySelectorAll("#jobs li")].find((li) => li.querySelector(".name").textContent.includes(${JSON.stringify(title)}));
  const text = row?.querySelector(".status, .failed")?.textContent ?? "";
  return /^(Saved,|Saved$)|Cancelled/.test(text) || row?.querySelector(".failed") ? text : "";
})()`), 40000);
const probe = (file) => JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", file]));
const saved = (pattern) => readdirSync(OUT).find((name) => pattern.test(name));

// ------------------------------------------------------------ scenarios
const tests = {
  async "plain file downloads in the browser"() {
    const page = await Page.open(`${BASE}/file`);
    await page.press("Save");
    await page.press("Original file");
    await page.sees("Saved");
    const file = await until("file", () => saved(/^File.*\.mp4$/));
    assert(file === "File a b test.mp4", `name was ${file}`);
    assert(statSync(path.join(OUT, file)).size === statSync(`${MEDIA}/clip.mp4`).size, "size differs");
  },
  async "refused file falls back to the helper"() {
    const page = await Page.open(`${BASE}/refused`);
    await page.press("Save");
    await page.press("Original file");
    await page.sees("Saved", 30000);
    assert(saved(/^Referrer only.*\.mp4$/), "no file");
  },
  async "stream saves at the chosen quality"() {
    const page = await Page.open(`${BASE}/hls`);
    await page.press("Save");
    await page.sees("Best available");
    await page.shot("menu");
    await page.press("480p");
    await page.sees("Saved", 30000);
    await page.shot("saved");
    const info = probe(path.join(OUT, saved(/^Stream page \[360p\]\.mp4$/)));
    assert(info.streams.length === 2 && Math.abs(info.format.duration - 12) < 1, "wrong streams or length");
  },
  async "embedded player saves from the popup"() {
    await Page.open(`${BASE}/frame`);
    const page = await popupReady(`${BASE}/frame`);
    assert((await page.run(`document.getElementById("title").textContent`)) === "Article with player", "wrong title");
    await page.run(`document.querySelector("[value='720']").click()`);
    await page.shot("popup");
    await page.run(`document.getElementById("save").click()`);
    const status = await rowStatus(page, "Article with player");
    assert(/^Saved/.test(status), `status was "${status}"\n${await state()}`);
    assert(saved(/^Article with player \[720p\]\.mp4$/), "no 720p file");
  },
  async "feed video resolves to its own post"() {
    const html = `<!doctype html><title>Home / X</title><body style="margin:0"><article><a href="/someone">name</a><a href="/someone/status/111">1h</a><p>first</p></article>
      <article><a href="/other">name</a><a href="/other/status/222"><time>2h</time></a><div><div id=h></div></div></article>
      <script>const s=document.getElementById("h").attachShadow({mode:"closed"});const v=document.createElement("video");Object.assign(v,{muted:true,loop:true,autoplay:true,src:"/clip.mp4"});v.style.cssText="width:900px;height:500px";s.append(v)</script>`;
    await Page.open("https://x.com/home", async (page) => {
      listeners.add(({ method, params, sessionId }) => {
        if (method !== "Fetch.requestPaused" || sessionId !== page.session) return;
        const clip = params.request.url.endsWith("/clip.mp4");
        const body = clip ? readFileSync(`${MEDIA}/clip.mp4`) : Buffer.from(html);
        cdp("Fetch.fulfillRequest", { requestId: params.requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: clip ? "video/mp4" : "text/html" }], body: body.toString("base64") }, sessionId);
      });
      await cdp("Fetch.enable", { patterns: [{ urlPattern: "https://x.com/*" }] }, page.session);
    });
    const page = await popup("https://x.com/home");
    const found = await until("video", () => page.run(`chrome.runtime.sendMessage({type:"find",tabId:Number(new URLSearchParams(location.search).get("tab"))})`));
    assert(found.video.page === "https://x.com/other/status/222", `resolved to ${found.video.page}`);
  },
  async "page without video says so"() {
    await Page.open(`${BASE}/none`);
    const page = await popup(`${BASE}/none`);
    assert(await until("message", () => page.run(`document.getElementById("title").textContent === "No video on this page"`)), "wrong message");
  },
  async "youtube watch page"() {
    const url = "https://www.youtube.com/watch?v=jNQXAC9IVRw";
    const page = await Page.open(url);
    await until("player", () => page.run(`document.querySelector("video")?.readyState > 0`), 25000);
    // YouTube keeps the <video> off screen until it plays, and autoplay is blocked here.
    const onScreen = `document.querySelector("video").getBoundingClientRect().top >= 0`;
    await until("playback", async () => {
      if (await page.run(onScreen)) return true;
      await page.click(414, 367);
      await sleep(1200);
      return page.run(onScreen);
    });
    await page.sees("Save");
    const right = await page.run(`document.querySelector("video").getBoundingClientRect().right`);
    const edge = (await page.ui()).find((item) => item.text === "Save").quad[2];
    assert(Math.abs(right - 12 - edge) <= 1, `button ends at ${edge}, video at ${right}`);
    await page.shot("youtube-button");
    const view = await popupReady(await page.run("location.href"));
    await view.run(`document.getElementById("save").click()`);
    const status = await rowStatus(view, "Me at the zoo");
    await view.shot("youtube-popup");
    assert(/^Saved/.test(status) && saved(/^Me at the zoo.*\.mp4$/), `status was "${status}"`);
  },
};

async function state() {
  const page = await Page.open(`chrome-extension://${EXTENSION}/popup.html?tab=0`);
  return until("state", () => page.run(`chrome.storage?.session.get().then(s=>JSON.stringify(s,null,1))`));
}

const withoutHelper = {
  async "missing helper is explained"() {
    const page = await Page.open(`${BASE}/hls`);
    const view = await popup(`${BASE}/hls`);
    await until("setup steps", () => view.run(`!document.getElementById("setup").hidden && document.getElementById("save").disabled`));
    await view.shot("setup");
    await page.press("Save");
    await page.press("720p");
    await page.sees("needs the helper");
    await page.shot("setup-page");
  },
  "plain files still download": tests["plain file downloads in the browser"],
};

let failed = 0;
const chosen = Object.entries(NO_HELPER ? withoutHelper : tests).filter(([name]) => !only || name.includes(only));
await Promise.all(chosen.map(async ([name, test]) => {
  const start = Date.now();
  try {
    await test();
    console.log(`ok    ${name} (${((Date.now() - start) / 1000).toFixed(1)}s)`);
  } catch (error) {
    failed++;
    console.log(`FAIL  ${name}: ${error.message}${only ? `\n${await state()}` : ""}`);
  }
}));

// On its own: it slows the server down for everyone.
if (!NO_HELPER && (!only || "cancel".includes(only))) {
  try {
    slow = true;
    const page = await Page.open(`${BASE}/hls?cancel`);
    await page.press("Save");
    await page.press("720p");
    await page.press("Saving…").catch(() => page.press("0%"));
    await page.sees("Save", 5000);
    await sleep(2500);
    const left = execFileSync("sh", ["-c", "pgrep -f 'yt_dlp.*hls' || true"]).toString().trim();
    assert(!left, `yt-dlp still running: ${left}`);
    console.log("ok    cancel stops the download");
  } catch (error) {
    failed++;
    console.log(`FAIL  cancel: ${error.message}\n${await state()}`);
  }
}
console.log(readdirSync(OUT).join("\n"));
await cdp("Browser.close").catch(() => {});
await Promise.race([new Promise((resolve) => chrome.once("exit", resolve)), sleep(3000)]);
server.close();
process.exit(failed ? 1 : 0);
