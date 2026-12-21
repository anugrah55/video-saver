// Tracks which streams each tab has loaded, and runs downloads: plain files
// through chrome.downloads, everything else through the native helper.

const HOST = "com.videosaver.helper";
const MAX_MANIFESTS = 12;
const MAX_JOBS = 20;

// ---------------------------------------------------------------- state
// The service worker can be shut down at any time, so the maps are mirrored
// in session storage and reloaded before use.

const streams = new Map(); // tabId -> { page, list: [{ url, frameId, time }] }
const jobs = new Map(); // jobId -> job
const ports = new Map(); // jobId -> native port (only while downloading)

const ready = chrome.storage.session.get(["streams", "jobs"]).then((saved) => {
  for (const [tabId, entry] of saved.streams ?? []) if (!streams.has(tabId)) streams.set(tabId, entry);
  for (const job of saved.jobs ?? []) {
    // A helper download can't outlive the worker that held its port.
    if (job.state === "working" && !job.downloadId) Object.assign(job, { state: "error", message: "The download was interrupted." });
    if (!jobs.has(job.id)) jobs.set(job.id, job);
  }
});

const saveStreams = () => chrome.storage.session.set({ streams: [...streams] });

function updateJob(job, changes) {
  Object.assign(job, changes);
  jobs.set(job.id, job);
  const finished = [...jobs.values()].filter((j) => j.state !== "working");
  for (const old of finished.slice(0, Math.max(0, jobs.size - MAX_JOBS))) jobs.delete(old.id);
  chrome.storage.session.set({ jobs: [...jobs.values()] });
  chrome.tabs.sendMessage(job.tabId, { type: "job", job }, { frameId: job.frameId }).catch(() => {});
  updateBadge();
}

function updateBadge() {
  const active = [...jobs.values()].filter((j) => j.state === "working");
  chrome.action.setBadgeBackgroundColor({ color: "#C8401A" });
  chrome.action.setBadgeTextColor({ color: "#FFFFFF" });
  chrome.action.setBadgeText({ text: active.length ? String(active.length) : "" });
}

// ------------------------------------------------------- stream sniffing

const withoutHash = (url) => (url ?? "").split("#")[0];

chrome.webRequest.onHeadersReceived.addListener(
  async ({ tabId, frameId, url, statusCode, responseHeaders }) => {
    if (tabId < 0 || statusCode < 200 || statusCode > 299) return;
    const type = responseHeaders?.find((h) => h.name.toLowerCase() === "content-type")?.value ?? "";
    if (!/\.(m3u8|mpd)$/i.test(new URL(url).pathname) && !/mpegurl|dash\+xml/i.test(type)) return;
    await ready;
    const entry = streams.get(tabId) ?? { page: "", list: [] };
    entry.list = [{ url, frameId, time: Date.now() }, ...entry.list.filter((s) => s.url !== url)].slice(0, MAX_MANIFESTS);
    streams.set(tabId, entry);
    saveStreams();
  },
  { urls: ["http://*/*", "https://*/*"], types: ["xmlhttprequest", "media", "other"] },
  ["responseHeaders"],
);

chrome.tabs.onUpdated.addListener(async (tabId, { url }) => {
  if (!url) return;
  await ready;
  const entry = streams.get(tabId);
  if (!entry || withoutHash(entry.page) === withoutHash(url)) return;
  // Single-page sites may request the next video just before changing the URL.
  entry.page = url;
  entry.list = entry.list.filter((s) => s.time > Date.now() - 3000);
  saveStreams();
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ready;
  if (streams.delete(tabId)) saveStreams();
});

// ------------------------------------------------------------- downloads

const isManifest = (url) => /\.(m3u8|mpd)$/i.test(new URL(url).pathname);

function fileName(video) {
  const extension = new URL(video.src).pathname.match(/\.(mp4|webm|mov|m4v|mkv|ogv)$/i)?.[1].toLowerCase() ?? "mp4";
  const title = video.title.replace(/[/\\:*?"<>|~\x00-\x1f\u200b-\u200f\u202a-\u202e]+/g, " ").replace(/\s+/g, " ").trim();
  return `${title.slice(0, 100).replace(/^[. ]+|[. ]+$/g, "") || "video"}.${extension}`;
}

async function start({ tabId, frameId, video, quality }) {
  await ready;
  const tab = await chrome.tabs.get(tabId);
  const title = (frameId === 0 && video.title) || tab.title || "video";
  const job = {
    id: crypto.randomUUID(), tabId, frameId, quality, key: video.key,
    title: title.replace(/^\(\d+\)\s*/, ""), state: "working", stage: "finding", percent: null, time: Date.now(),
  };
  updateJob(job, {});
  const details = { ...video, title: job.title, top: tab.url };
  if (video.src && !isManifest(video.src) && quality !== "audio") await startFile(job, details);
  else startHelper(job, details);
  return job;
}

const pendingFiles = new Map(); // downloadId -> details, for falling back to the helper

async function startFile(job, details) {
  try {
    const downloadId = await chrome.downloads.download({ url: details.src, filename: fileName(details) });
    pendingFiles.set(downloadId, details);
    updateJob(job, { stage: "browser", downloadId });
    // It may have finished before we recorded the id.
    const [item] = await chrome.downloads.search({ id: downloadId });
    if (item && item.state !== "in_progress") finishFile(item);
  } catch {
    startHelper(job, details);
  }
}

async function finishFile(item) {
  await ready;
  const job = [...jobs.values()].find((j) => j.downloadId === item.id && j.state === "working");
  if (!job) return;
  const details = pendingFiles.get(item.id);
  pendingFiles.delete(item.id);
  const isPage = /^text\/|json/.test(item.mime ?? "");
  if (item.state === "complete" && !isPage) {
    updateJob(job, { state: "done", percent: 100, path: item.filename, size: item.fileSize });
  } else if (item.error === "USER_CANCELED") {
    updateJob(job, { state: "cancelled" });
  } else {
    // Refused, or we were handed an error page: the helper can send a referrer.
    if (item.state === "complete") await chrome.downloads.removeFile(item.id).catch(() => {});
    if (details) startHelper(updateAndReturn(job, { downloadId: null }), details);
    else updateJob(job, { state: "error", message: "The site refused the download." });
  }
}

const updateAndReturn = (job, changes) => (updateJob(job, changes), job);

chrome.downloads.onChanged.addListener(async ({ id, state }) => {
  if (!state || state.current === "in_progress") return;
  const [item] = await chrome.downloads.search({ id });
  if (item) finishFile(item);
});

function startHelper(job, details) {
  updateJob(job, { stage: "finding" });
  const port = chrome.runtime.connectNative(HOST);
  ports.set(job.id, port);

  port.onMessage.addListener((message) => {
    if (job.state !== "working") return;
    if (message.type === "stage") updateJob(job, { stage: message.stage });
    else if (message.type === "meta") updateJob(job, { title: message.title || job.title, height: message.height, stage: "saving" });
    else if (message.type === "progress") updateJob(job, { stage: "saving", percent: message.percent, eta: message.eta });
    else if (message.type === "done") updateJob(job, { state: "done", percent: 100, path: message.path, size: message.size });
    else if (message.type === "error") updateJob(job, { state: "error", message: message.message });
    if (job.state !== "working") {
      ports.delete(job.id);
      port.disconnect();
    }
  });

  port.onDisconnect.addListener(() => {
    const reason = chrome.runtime.lastError?.message ?? "";
    ports.delete(job.id);
    if (job.state !== "working") return;
    const missing = /not found|forbidden/i.test(reason);
    updateJob(job, {
      state: "error", needsHelper: missing,
      message: missing ? "Streamed video needs the helper. Open the toolbar popup to set it up." : "The helper stopped unexpectedly.",
    });
  });

  const entry = streams.get(job.tabId);
  const sniffed = [...(entry?.list ?? [])].sort((a, b) => (b.frameId === job.frameId) - (a.frameId === job.frameId));
  const manifests = sniffed.map((s) => s.url);
  if (details.src && isManifest(details.src)) manifests.unshift(details.src);
  port.postMessage({
    cmd: "download", quality: job.quality, page: details.page, top: details.top, title: details.title,
    duration: details.duration, direct: details.src && !isManifest(details.src) ? details.src : null,
    manifests: [...new Set(manifests)], userAgent: navigator.userAgent,
  });
}

async function cancel(jobId) {
  await ready;
  const job = jobs.get(jobId);
  if (job?.state !== "working") return;
  updateJob(job, { state: "cancelled" });
  if (job.downloadId) chrome.downloads.cancel(job.downloadId).catch(() => {});
  ports.get(jobId)?.disconnect();
  ports.delete(jobId);
}

function askHelper(message) {
  return chrome.runtime.sendNativeMessage(HOST, message).catch(() => null);
}

async function show(jobId) {
  await ready;
  const job = jobs.get(jobId);
  if (job?.downloadId) chrome.downloads.show(job.downloadId);
  else if (job?.path) return askHelper({ cmd: "reveal", path: job.path });
}

// -------------------------------------------------------------- messages

async function findVideo(tabId) {
  // Harmless where it already runs; needed while a page is still loading.
  await chrome.scripting
    .executeScript({ target: { tabId, allFrames: true }, files: ["content.js"], injectImmediately: true })
    .catch(() => {});
  const frames = await chrome.scripting
    .executeScript({ target: { tabId, allFrames: true }, func: () => globalThis.videoSaver?.best() ?? null, injectImmediately: true })
    .catch(() => []);
  return frames
    .filter((frame) => frame.result)
    .map((frame) => ({ frameId: frame.frameId, video: frame.result }))
    .sort((a, b) => b.video.score - a.video.score)[0] ?? null;
}

const handlers = {
  // Only our own popup may name another tab; a page's script speaks for itself.
  start: (message, sender) =>
    start(sender.origin === location.origin ? message : { ...message, tabId: sender.tab.id, frameId: sender.frameId }),
  cancel: (message) => cancel(message.jobId),
  show: (message) => show(message.jobId),
  find: (message) => findVideo(message.tabId),
  ping: () => askHelper({ cmd: "ping" }),
};

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  const handler = handlers[message.type];
  if (!handler) return;
  Promise.resolve(handler(message, sender)).then(
    (result) => respond(result ?? null),
    (error) => respond({ error: String(error?.message ?? error) }),
  );
  return true;
});

// Make already-open tabs work without a reload.
chrome.runtime.onInstalled.addListener(async () => {
  updateBadge();
  for (const tab of await chrome.tabs.query({ url: ["http://*/*", "https://*/*"] })) {
    if (tab.discarded) continue;
    chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ["content.js"] }).catch(() => {});
  }
});
