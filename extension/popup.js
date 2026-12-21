const $ = (id) => document.getElementById(id);
const send = (message) => chrome.runtime.sendMessage(message);

const STREAM_CHOICES = [["best", "Best"], ["1080", "1080p"], ["720", "720p"], ["480", "480p"], ["audio", "Audio"]];
const FILE_CHOICES = [["best", "Original file"], ["audio", "Audio only"]];

const isManifest = (url) => /\.(m3u8|mpd)$/i.test(new URL(url).pathname);

function clock(seconds) {
  const total = Math.round(seconds);
  const parts = [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60];
  if (!parts[0]) parts.shift();
  return parts.map((part, index) => (index ? String(part).padStart(2, "0") : part)).join(":");
}

const megabytes = (bytes) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(0.1, bytes / 1e6).toFixed(1)} MB`);

// ------------------------------------------------------- current video

const params = new URLSearchParams(location.search); // ?tab= lets tests open the popup as a page
const tab = params.has("tab")
  ? await chrome.tabs.get(Number(params.get("tab")))
  : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];

async function showVideo() {
  let found;
  while (!(found = await send({ type: "find", tabId: tab.id }))?.video) {
    $("title").textContent = "No video on this page";
    $("detail").textContent = "Start playing one and it will show up here.";
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  const { video, frameId } = found;
  $("title").textContent = ((frameId === 0 && video.title) || tab.title).replace(/^\(\d+\)\s*/, "");
  $("detail").textContent = [new URL(tab.url).hostname.replace(/^www\./, ""), video.duration && clock(video.duration)].filter(Boolean).join(", ");
  if (video.protected) {
    $("detail").textContent = "This video is DRM-protected, so it can't be saved.";
    return;
  }

  const isFile = video.src && !isManifest(video.src);
  const choices = isFile ? FILE_CHOICES : STREAM_CHOICES;
  const { quality } = await chrome.storage.local.get({ quality: "1080" });
  const chosen = choices.some(([value]) => value === quality) ? quality : "best";
  for (const [value, name] of choices) {
    const label = document.createElement("label");
    const input = Object.assign(document.createElement("input"), { type: "radio", name: "quality", value, checked: value === chosen });
    label.append(input, Object.assign(document.createElement("span"), { textContent: name }));
    $("qualities").append(label);
  }
  $("form").hidden = false;
  $("form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const picked = new FormData($("form")).get("quality");
    if (!isFile) chrome.storage.local.set({ quality: picked });
    $("save").disabled = true;
    await send({ type: "start", tabId: tab.id, frameId, video, quality: picked });
    setTimeout(() => ($("save").disabled = false), 800);
  });

  const helper = await send({ type: "ping" });
  if (!helper) {
    $("setup").hidden = false;
    if (!isFile) $("save").disabled = true;
  }
}

// ----------------------------------------------------------- downloads

function statusOf(job) {
  if (job.state === "done") return `Saved${job.size ? `, ${megabytes(job.size)}` : ""}`;
  if (job.state === "error") return job.message;
  if (job.state === "cancelled") return "Cancelled";
  if (job.stage === "finding") return "Finding video…";
  if (job.stage === "finishing") return "Finishing…";
  if (job.stage === "browser") return "Downloading in the browser…";
  const left = job.eta > 0 ? `, ${clock(job.eta)} left` : "";
  return job.percent == null ? "Saving…" : `${Math.floor(job.percent)}%${left}`;
}

const rows = new Map(); // jobId -> elements, updated in place so buttons stay clickable

function createRow(jobId) {
  const make = (tag, props) => Object.assign(document.createElement(tag), props);
  const row = { item: make("li"), name: make("span", { className: "name" }), status: make("span"), button: make("button", { type: "button" }), bar: make("progress", { max: 100 }) };
  row.button.addEventListener("click", () => send({ type: row.action, jobId }));
  row.item.append(row.name, row.status, row.button, row.bar);
  return row;
}

function showJobs(jobs = []) {
  for (const [id, row] of rows) {
    if (jobs.some((job) => job.id === id)) continue;
    row.item.remove();
    rows.delete(id);
  }
  for (const job of [...jobs].sort((a, b) => a.time - b.time)) {
    let row = rows.get(job.id);
    if (!row) {
      rows.set(job.id, (row = createRow(job.id)));
      $("jobs").prepend(row.item);
    }
    row.name.textContent = row.name.title = job.title;
    row.status.textContent = statusOf(job);
    row.status.className = job.state === "error" ? "status failed" : "status";
    row.action = { working: "cancel", done: "show" }[job.state];
    row.button.hidden = !row.action;
    row.button.textContent = row.action === "show" ? "Show" : "Cancel";
    row.button.setAttribute("aria-label", `${row.button.textContent} ${job.title}`);
    row.bar.hidden = job.state !== "working" || job.percent == null;
    row.bar.value = job.percent ?? 0;
  }
}

chrome.storage.session.onChanged.addListener(({ jobs }) => jobs && showJobs(jobs.newValue));
chrome.storage.session.get("jobs").then(({ jobs }) => showJobs(jobs));

// ------------------------------------------------------------- setting

chrome.storage.local.get({ showButton: true }).then(({ showButton }) => ($("showButton").checked = showButton));
$("showButton").addEventListener("change", (event) => chrome.storage.local.set({ showButton: event.target.checked }));

showVideo();
