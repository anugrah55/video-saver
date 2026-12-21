// Finds the video being watched and shows a Save button on top of it.
// Runs in every frame, so embedded players work too.

(() => {
  const alive = () => {
    try {
      return Boolean(chrome.runtime?.id);
    } catch {
      return false;
    }
  };
  if (globalThis.videoSaver?.alive()) return;
  // Left behind by an earlier version of the extension in this page.
  for (const old of document.querySelectorAll("video-saver-button")) old.remove();

  const MIN_WIDTH = 220;
  const MIN_HEIGHT = 120;
  const IDLE_MS = 2500;

  // -------------------------------------------------------- finding videos

  // On feeds the address bar shows the feed, not the post. Walk up from the
  // video to the first link that points at a single post.
  const POSTS = [
    [/(^|\.)(x|twitter)\.com$/, /^\/[^/]+\/status\/\d+/],
    [/(^|\.)reddit\.com$/, /^\/(r|user)\/[^/]+\/comments\/\w+/],
    [/(^|\.)instagram\.com$/, /^\/([^/]+\/)?(p|reel|tv)\/[\w-]+/],
    [/(^|\.)tiktok\.com$/, /^\/@[^/]+\/video\/\d+/],
    [/(^|\.)facebook\.com$/, /^\/(reel\/\d+|watch\/?\?v=\d+|[^/]+\/videos\/)/],
    [/(^|\.)youtube\.com$/, /^\/(watch\?v=|shorts\/|live\/|embed\/)[\w-]+/],
  ];

  function pageFor(video) {
    if (!/^https?:$/.test(location.protocol)) return null;
    const post = POSTS.find(([host]) => host.test(location.hostname))?.[1];
    if (!post || post.test(location.pathname + location.search)) return location.href;
    let node = video;
    for (let depth = 0; node && depth < 40; depth++) {
      if (node.nodeType === Node.ELEMENT_NODE || node instanceof ShadowRoot) {
        const permalink = node.getAttribute?.("permalink");
        const links = permalink ? [permalink] : [...node.querySelectorAll("a[href]")].slice(0, 60).map((a) => a.getAttribute("href"));
        for (const link of links) {
          let url;
          try {
            url = new URL(link, location.href);
          } catch {
            continue;
          }
          if (url.hostname === location.hostname && post.test(url.pathname + url.search)) return url.href;
        }
      }
      node = node.parentNode ?? node.host;
    }
    return location.href;
  }

  const shadowOf = (element) => {
    try {
      return chrome.dom.openOrClosedShadowRoot(element);
    } catch {
      return null;
    }
  };

  function collect(root, found) {
    for (const element of root.querySelectorAll("*")) {
      if (element instanceof HTMLVideoElement) found.push(element);
      const shadow = element instanceof HTMLElement ? shadowOf(element) : null;
      if (shadow) collect(shadow, found);
    }
    return found;
  }

  let cache = { time: 0, videos: [] };
  function videos() {
    if (performance.now() - cache.time > 1000) cache = { time: performance.now(), videos: collect(document, []) };
    return cache.videos;
  }

  function visibleRect(video) {
    const rect = video.getBoundingClientRect();
    const left = Math.max(0, rect.left);
    const top = Math.max(0, rect.top);
    const right = Math.min(innerWidth, rect.right);
    const bottom = Math.min(innerHeight, rect.bottom);
    return { left, top, right, bottom, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
  }

  const isUsable = (video) => {
    const rect = visibleRect(video);
    return video.readyState > 0 && rect.width >= MIN_WIDTH && rect.height >= MIN_HEIGHT;
  };

  function describe(video) {
    const source = video.currentSrc || video.src;
    const src = /^https?:/.test(source) ? source : null;
    const page = pageFor(video);
    const rect = visibleRect(video);
    const playing = !video.paused && !video.ended;
    return {
      page, src,
      key: `${page}|${src ?? ""}`,
      title: document.title,
      duration: Number.isFinite(video.duration) ? video.duration : null,
      protected: Boolean(video.mediaKeys),
      // Playing beats paused, audible beats muted, then size decides.
      score: rect.width * rect.height * (playing ? 100 : 1) * (video.muted || video.volume === 0 ? 1 : 4),
    };
  }

  function best() {
    cache.time = 0;
    const list = videos().filter((video) => video.readyState > 0).map(describe);
    return list.sort((a, b) => b.score - a.score)[0] ?? null;
  }

  // ---------------------------------------------------------------- button

  const SVG = "http://www.w3.org/2000/svg";
  const ICONS = {
    save: "M12 4v11m0 0 4.5-4.5M12 15l-4.5-4.5M5 20h14",
    done: "m5 12.5 4.5 4.5L19 7.5",
    stop: "M7 7l10 10M17 7 7 17",
  };

  const CSS = `
    :host { color-scheme: dark; }
    * { box-sizing: border-box; margin: 0; }
    .wrap { display: flex; flex-direction: column; align-items: flex-end; gap: 6px;
      font: 500 13px/1.3 system-ui, -apple-system, sans-serif; color: #fff; }
    button { font: inherit; color: inherit; border: 0; background: none; cursor: pointer; }
    button:focus-visible { outline: 2px solid #fff; outline-offset: 2px; }
    .main { position: relative; overflow: hidden; display: flex; align-items: center; gap: 7px; height: 34px;
      padding: 0 13px 0 10px; border-radius: 9px; background: rgb(18 18 20 / .86);
      box-shadow: 0 0 0 1px rgb(255 255 255 / .14), 0 2px 10px rgb(0 0 0 / .35); font-variant-numeric: tabular-nums; }
    .main:hover { background: rgb(38 38 42 / .94); }
    .main svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 2;
      stroke-linecap: round; stroke-linejoin: round; }
    .bar { position: absolute; left: 0; bottom: 0; height: 3px; width: 100%; background: #ff7a4d;
      transform-origin: left; transform: scaleX(0); transition: transform .25s linear; }
    .panel { min-width: 168px; max-width: 260px; padding: 5px; border-radius: 11px; background: rgb(24 24 27 / .97);
      box-shadow: 0 0 0 1px rgb(255 255 255 / .14), 0 8px 28px rgb(0 0 0 / .45); }
    .panel button { display: block; width: 100%; padding: 8px 10px; border-radius: 7px; text-align: left; }
    .panel button:hover { background: rgb(255 255 255 / .12); }
    .panel p { padding: 8px 10px; font-weight: 400; }
    [hidden] { display: none !important; }
    @media (prefers-reduced-motion: reduce) { .bar { transition: none; } }
  `;

  const host = document.createElement("video-saver-button");
  const root = host.attachShadow({ mode: "closed" });
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(CSS);
  root.adoptedStyleSheets = [sheet];
  host.style.cssText = "all:initial;position:fixed;inset:auto;margin:0;padding:0;border:0;background:none;overflow:visible;width:max-content;transform:translateX(-100%);z-index:2147483647;display:none";
  host.popover = "manual"; // top layer, so players can't cover it

  function element(tag, props = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  }
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG, "path");
  svg.append(path);
  const label = element("span");
  const bar = element("span", { className: "bar" });
  const main = element("button", { className: "main", type: "button" }, svg, label, bar);
  const panel = element("div", { className: "panel", hidden: true });
  root.append(element("div", { className: "wrap" }, main, panel));

  let target = null; // the video the button currently belongs to
  let shownAt = "";
  let hideTimer = 0;
  let enabled = true;
  const jobFor = new Map(); // video key -> latest job

  const currentJob = () => (target ? jobFor.get(describe(target).key) : null);

  function render() {
    const job = currentJob();
    const working = job?.state === "working";
    const percent = working && job.stage === "saving" ? job.percent : null;
    let text = "Save";
    let icon = "save";
    if (working) {
      icon = "stop";
      text = { finding: "Finding video…", finishing: "Finishing…", browser: "Downloading…" }[job.stage]
        ?? (percent == null ? "Saving…" : `${Math.floor(percent)}%`);
    } else if (job?.state === "done") {
      icon = "done";
      text = "Saved";
    }
    label.textContent = text;
    path.setAttribute("d", ICONS[icon]);
    main.title = working ? "Cancel" : job?.state === "done" ? "Show in folder" : "Save this video";
    main.setAttribute("aria-label", working ? `${text} Cancel` : main.title);
    bar.style.transform = `scaleX(${(percent ?? 0) / 100})`;
  }

  function place() {
    if (!target) return;
    const rect = visibleRect(target);
    if (!target.isConnected || rect.width < MIN_WIDTH || rect.height < MIN_HEIGHT) return hide();
    const position = `${Math.round(rect.right - 12)}|${Math.round(rect.top + 12)}`;
    if (position === shownAt) return;
    shownAt = position;
    const [left, top] = position.split("|");
    host.style.left = `${left}px`; // its right edge: the button is shifted by its own width
    host.style.top = `${top}px`;
  }

  function show(video) {
    if (video !== target) {
      target = video;
      panel.hidden = true;
      shownAt = "";
    }
    if (!host.isConnected) document.documentElement.append(host);
    if (!host.matches(":popover-open")) {
      host.style.display = "block";
      host.showPopover();
    }
    render();
    place();
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (panel.hidden && !host.matches(":hover")) hide();
    }, IDLE_MS);
  }

  function hide() {
    clearTimeout(hideTimer);
    panel.hidden = true;
    if (host.isConnected && host.matches(":popover-open")) host.hidePopover();
    host.style.display = "none";
    target = null;
  }

  function openPanel(...children) {
    panel.replaceChildren(...children);
    panel.hidden = false;
  }

  function openMenu() {
    const video = describe(target);
    if (video.protected) {
      openPanel(element("p", { textContent: "This video is DRM-protected, so it can't be saved." }));
      return;
    }
    const isFile = video.src && !/\.(m3u8|mpd)$/i.test(new URL(video.src).pathname);
    const choices = isFile
      ? [["best", "Original file"], ["audio", "Audio only"]]
      : [["best", "Best available"], ["1080", "1080p"], ["720", "720p"], ["480", "480p"], ["audio", "Audio only"]];
    openPanel(...choices.map(([quality, name]) => {
      const button = element("button", { type: "button", textContent: name });
      button.addEventListener("click", (event) => event.isTrusted && startSave(video, quality));
      return button;
    }));
  }

  async function startSave(video, quality) {
    panel.hidden = true;
    const job = await chrome.runtime.sendMessage({ type: "start", video, quality }).catch(() => null);
    if (job?.id && !jobFor.has(video.key)) jobFor.set(video.key, job);
    render();
  }

  main.addEventListener("click", (event) => {
    if (!event.isTrusted || !target) return;
    if (!alive()) return destroy();
    const job = currentJob();
    if (job?.state === "working") chrome.runtime.sendMessage({ type: "cancel", jobId: job.id });
    else if (job?.state === "done") chrome.runtime.sendMessage({ type: "show", jobId: job.id });
    else if (panel.hidden) openMenu();
    else panel.hidden = true;
  });

  // Keep clicks on the button from also pausing or closing the player.
  for (const type of ["click", "dblclick", "mousedown", "mouseup", "pointerdown", "pointerup", "touchstart", "touchend"]) {
    host.addEventListener(type, (event) => event.stopPropagation());
  }

  // ---------------------------------------------------------------- events

  const events = new AbortController();
  const listen = (on, type, handler) => on.addEventListener(type, handler, { capture: true, passive: true, signal: events.signal });

  let lastMove = 0;
  listen(document, "pointermove", (event) => {
    if (!enabled || event.timeStamp - lastMove < 100) return;
    lastMove = event.timeStamp;
    if (!alive()) return destroy();
    if (event.composedPath().includes(host)) return;
    const { clientX: x, clientY: y } = event;
    const under = videos().filter((video) => {
      const rect = visibleRect(video);
      return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom && isUsable(video);
    });
    // With stacked videos the one that is actually playing wins.
    const video = under.find((v) => !v.paused) ?? under[0];
    if (video) show(video);
    else if (panel.hidden) hide();
  });
  listen(document, "pointerdown", (event) => {
    if (!event.composedPath().includes(host)) panel.hidden = true;
  });
  listen(document, "keydown", (event) => {
    if (event.key === "Escape") panel.hidden = true;
  });
  listen(document, "scroll", place);
  listen(window, "resize", place);
  // Entering fullscreen puts the player above us in the top layer.
  listen(document, "fullscreenchange", hide);

  const onMessage = (message) => {
    if (message.type !== "job") return;
    const { job } = message;
    if (job.state === "cancelled") jobFor.delete(job.key);
    else jobFor.set(job.key, job);
    if (!target || describe(target).key !== job.key) return;
    render();
    if (job.state === "error") openPanel(element("p", { textContent: job.message }));
  };
  const onSetting = (changes) => {
    if (!changes.showButton) return;
    enabled = changes.showButton.newValue !== false;
    if (!enabled) hide();
  };
  chrome.runtime.onMessage.addListener(onMessage);
  chrome.storage.local.onChanged.addListener(onSetting);
  chrome.storage.local.get("showButton").then(({ showButton }) => (enabled = showButton !== false));

  function destroy() {
    events.abort();
    clearTimeout(hideTimer);
    host.remove();
  }

  globalThis.videoSaver = { alive, best };
})();
