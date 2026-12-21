"""Native messaging host for the Video Saver extension.

The browser starts one of these per download and talks to it over stdin/stdout
(4-byte length + JSON). Closing the port cancels the download.
"""

import json
import os
import re
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from importlib.metadata import version
from pathlib import Path
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
DOWNLOADS = Path(os.environ.get("VIDEO_SAVER_DIR") or Path.home() / "Downloads")
WORK = Path.home() / "Library" / "Caches" / "VideoSaver"

HEIGHTS = {"1080": 1080, "720": 720, "480": 480}
QUALITIES = {"best", "audio", *HEIGHTS}

_out_lock = threading.Lock()


def send(message):
    data = json.dumps(message).encode()
    with _out_lock:
        sys.stdout.buffer.write(struct.pack("=I", len(data)) + data)
        sys.stdout.buffer.flush()


def receive():
    header = sys.stdin.buffer.read(4)
    if len(header) < 4:
        return None
    (length,) = struct.unpack("=I", header)
    body = sys.stdin.buffer.read(length)
    return json.loads(body) if len(body) == length else None


def load_config():
    try:
        return json.loads((HERE / "config.json").read_text())
    except (OSError, ValueError):
        return {}


# ---------------------------------------------------------------- inputs


def web_url(value):
    """Return value if it is a plain http(s) URL, otherwise None."""
    if not isinstance(value, str) or len(value) > 8192 or re.search(r"[\s\x00-\x1f]", value):
        return None
    parts = urlsplit(value)
    return value if parts.scheme in ("http", "https") and parts.hostname else None


def header_value(value):
    return re.sub(r"[\r\n\x00]", "", value)[:1000] if isinstance(value, str) else ""


def safe_title(value):
    title = re.sub(r'[/\\:*?"<>|\x00-\x1f]+', " ", value if isinstance(value, str) else "")
    title = re.sub(r"\s+", " ", title).strip(" .")
    while len(title.encode()) > 120:
        title = title[:-1]
    return title.strip(" .") or "video"


def origin_of(url):
    parts = urlsplit(url)
    return f"{parts.scheme}://{parts.netloc}/"


# ------------------------------------------------------------ candidates


def rank_manifests(urls, referer, user_agent):
    """Put playlists that list every quality ahead of single-quality ones."""
    import requests

    headers = {"User-Agent": user_agent, "Referer": referer}

    def rank(url):
        if ".mpd" in urlsplit(url).path:
            return 0
        try:
            with requests.get(url, headers=headers, timeout=6, stream=True) as response:
                response.raise_for_status()
                head = next(response.iter_content(65536), b"")
        except requests.RequestException:
            return 2
        return 0 if b"#EXT-X-STREAM-INF" in head or b"<MPD" in head else 1

    with ThreadPoolExecutor(6) as pool:
        ranks = list(pool.map(rank, urls))
    return [url for _, url in sorted(zip(ranks, urls), key=lambda pair: pair[0])]


def candidates(request):
    """Yield (url, kind) in the order worth trying.

    site    - yt-dlp has a dedicated extractor for this page
    stream  - a playlist or file the player itself loaded
    generic - let yt-dlp look through the page's HTML
    """
    page, top = web_url(request.get("page")), web_url(request.get("top"))
    pages = list(dict.fromkeys(url for url in (page, top) if url))
    for url in pages:
        yield url, "site"

    manifests = [url for url in map(web_url, request.get("manifests") or []) if url][:8]
    if manifests:
        referer = origin_of(page or top or manifests[0])
        for url in rank_manifests(manifests, referer, header_value(request.get("userAgent"))):
            yield url, "stream"

    direct = web_url(request.get("direct"))
    if direct:
        yield direct, "stream"
    for url in pages:
        yield url, "generic"


# --------------------------------------------------------------- yt-dlp


def build_command(url, kind, request, workdir, config):
    quality = request["quality"]
    command = [
        sys.executable, "-I", "-m", "yt_dlp",
        "--ignore-config", "--no-quiet", "--no-simulate", "--newline", "--progress",
        "--no-playlist", "--playlist-items", "1:10", "--max-downloads", "1",
        "--socket-timeout", "20", "--retries", "5", "--concurrent-fragments", "4",
        "--no-mtime", "--progress-delta", "0.25",
        "--paths", str(workdir),
        "--print", "pre_process:VS_LIVE %(is_live)j",
        "--print", "before_dl:VS_META %(.{title,height,format_id,filesize,filesize_approx})j",
        "--print", "before_dl:VS_PARTS %(requested_formats.:.{format_id,filesize,filesize_approx,tbr})j",
        "--print", "after_move:VS_DONE %(filepath)j",
        "--progress-template",
        "download:VS_PROG %(progress.{status,downloaded_bytes,total_bytes,total_bytes_estimate,"
        "fragment_index,fragment_count,speed,eta})j %(info.format_id)s",
        "--progress-template", "postprocess:VS_POST %(progress.postprocessor)s",
    ]
    if config.get("ffmpeg"):
        command += ["--ffmpeg-location", config["ffmpeg"]]
    if config.get("jsRuntime"):
        command += ["--js-runtimes", config["jsRuntime"]]

    # Live streams never finish. Inside a multi-video page (or a sniffed stream)
    # only accept the video whose length matches the one on screen.
    length = ""
    duration = request.get("duration")
    if isinstance(duration, (int, float)) and 0 < duration < 1e6:
        slack = max(3, duration * 0.03)
        length = f" & duration>=?{max(0, int(duration - slack))} & duration<=?{int(duration + slack) + 1}"
    if kind != "stream":
        command += ["--match-filters", "!is_live & !playlist_index"]
    command += ["--match-filters", "!is_live" + length]

    if kind == "site":
        command += ["--use-extractors", "all,-generic"]

    height = "" if quality == "audio" else "%(height& [{}p]|)s"
    title = "%(title).120B"
    if kind == "stream":
        title = safe_title(request.get("title")).replace("%", "%%")
        referer = origin_of(web_url(request.get("page")) or url)
        command += ["--add-headers", f"Referer:{referer}"]
        agent = header_value(request.get("userAgent"))
        if agent:
            command += ["--user-agent", agent]
    command += ["--output", f"{title}{height}.%(ext)s"]

    if quality == "audio":
        command += ["--format", "ba[acodec^=mp4a]/ba/b", "--extract-audio", "--audio-format", "m4a"]
    else:
        # Up to 1080p prefer H.264 + AAC, which every player opens. Higher
        # resolutions usually only exist as AV1 or VP9.
        sort = "res,fps,hdr:12,vcodec,acodec:aac"
        if quality in HEIGHTS:
            sort = f"res:{HEIGHTS[quality]},vcodec:h264,acodec:aac"
        command += ["--format-sort", sort, "--merge-output-format", "mp4", "--remux-video", "mp4"]
    return [*command, "--", url]


def explain(error):
    """Turn a yt-dlp error into one sentence for the person watching."""
    text = re.sub(r"^ERROR:\s*", "", error or "").strip()
    text = re.sub(r"^\[[^\]]+\]\s*(?:[\w-]+:\s*)?", "", text)
    low = text.lower()
    if "drm" in low:
        return "This video is DRM-protected, so it can't be saved."
    if low == "live":
        return "This is a live stream. It can be saved once it has ended."
    if low == "length mismatch":
        return "A video was found, but not the one on screen. Let any ad finish, then try again."
    if "audio codec" in low:
        return "This video has no sound, so there is no audio to save."
    if any(word in low for word in ("sign in", "log in", "login", "cookies", "private video", "members-only")):
        return "The site only gives this video to signed-in viewers, so the helper can't fetch it."
    if "no space left" in low:
        return "Your disk is full."
    if not text or "unsupported url" in low or "no video" in low:
        return "No downloadable video was found on this page."
    if "http error 403" in low:
        return "The site refused the download (403). Reload the page and try again."
    if any(word in low for word in ("timed out", "resolve", "connection")):
        return "The connection to the site failed. Check your network and try again."
    text = re.split(r"(?:;| \(caused by|\. ?please report)", text, flags=re.I)[0]
    return text[:240]


class Meter:
    """Merge separate video and audio downloads into one percentage."""

    def __init__(self):
        self.parts, self.finished, self.best = {}, set(), 0.0

    def set_parts(self, formats):
        sizes = [f.get("filesize") or f.get("filesize_approx") or f.get("tbr") for f in formats]
        if not all(sizes):
            sizes = [1] * len(formats)
        total = sum(sizes) or 1
        self.parts = {f["format_id"]: size / total for f, size in zip(formats, sizes)}

    def update(self, format_id, progress):
        if progress.get("status") == "finished":
            fraction = 1.0
            self.finished.add(format_id)
        elif progress.get("fragment_count"):
            fraction = (progress.get("fragment_index") or 0) / progress["fragment_count"]
        else:
            total = progress.get("total_bytes") or progress.get("total_bytes_estimate")
            if not total:
                return None
            fraction = (progress.get("downloaded_bytes") or 0) / total
        done = sum(self.parts.get(f, 0) for f in self.finished if f != format_id)
        self.best = max(self.best, min(1.0, done + fraction * self.parts.get(format_id, 1.0)))
        return round(self.best * 100, 1)


def move_to_downloads(source):
    DOWNLOADS.mkdir(parents=True, exist_ok=True)
    target, number = DOWNLOADS / source.name, 2
    while target.exists():
        target = DOWNLOADS / f"{source.stem} {number}{source.suffix}"
        number += 1
    shutil.move(source, target)
    return target


class Download:
    def __init__(self, request):
        self.request = request
        self.config = load_config()
        self.process = None
        self.cancelled = threading.Event()
        WORK.mkdir(parents=True, exist_ok=True)
        for old in WORK.iterdir():
            if old.is_dir() and time.time() - old.stat().st_mtime > 86400:
                shutil.rmtree(old, ignore_errors=True)
        self.workdir = Path(tempfile.mkdtemp(dir=WORK))

    def cancel(self):
        self.cancelled.set()
        process = self.process
        if process and process.poll() is None:
            for sig in (signal.SIGTERM, signal.SIGKILL):
                try:
                    os.killpg(process.pid, sig)
                    process.wait(2)
                    break
                except subprocess.TimeoutExpired:
                    continue
                except ProcessLookupError:
                    break
        shutil.rmtree(self.workdir, ignore_errors=True)

    def run(self):
        errors = []
        try:
            for url, kind in candidates(self.request):
                if self.cancelled.is_set():
                    return
                send({"type": "stage", "stage": "finding"})
                saved, error = self.attempt(url, kind)
                if self.cancelled.is_set():
                    return
                if saved:
                    path = move_to_downloads(Path(saved))
                    send({"type": "done", "path": str(path), "size": path.stat().st_size})
                    return
                errors.append(error)
            # The first specific complaint is the useful one; later attempts
            # mostly fail with "unsupported URL".
            vague = explain("")
            messages = [explain(error) for error in errors]
            send({"type": "error", "message": next((m for m in messages if m != vague), vague)})
        except Exception as error:  # the browser only sees what we send
            if not self.cancelled.is_set():
                send({"type": "error", "message": explain(str(error))})
        finally:
            shutil.rmtree(self.workdir, ignore_errors=True)

    def attempt(self, url, kind):
        command = build_command(url, kind, self.request, self.workdir, self.config)
        env = {**os.environ, "PYTHONUNBUFFERED": "1", "PYTHONIOENCODING": "utf-8"}
        self.process = subprocess.Popen(
            command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            encoding="utf-8", errors="replace", env=env, start_new_session=True,
        )
        meter, saved, error, live = Meter(), None, "", False
        for line in self.process.stdout:
            tag, _, rest = line.rstrip("\n").partition(" ")
            if tag == "VS_LIVE":
                live = live or rest == "true"
            elif tag == "VS_META":
                meta = json.loads(rest)
                send({"type": "meta", "title": meta.get("title") if kind != "stream" else None,
                      "height": meta.get("height")})
            elif tag == "VS_PARTS" and rest.startswith("["):
                meter.set_parts(json.loads(rest))
            elif tag == "VS_PROG":
                body, _, format_id = rest.rpartition(" ")
                progress = json.loads(body)
                send({"type": "progress", "percent": meter.update(format_id, progress),
                      "speed": progress.get("speed"), "eta": progress.get("eta")})
            elif tag == "VS_POST" and rest in ("Merger", "VideoRemuxer", "ExtractAudio"):
                send({"type": "stage", "stage": "finishing"})
            elif tag == "VS_DONE":
                saved = json.loads(rest)
            elif line.startswith("ERROR:") and not error:
                error = line
            elif "does not pass filter" in line and not error:
                error = "live" if live else "length mismatch"
        self.process.wait()
        return saved, error


# ----------------------------------------------------------------- main


def reveal(path):
    target = Path(path).resolve()
    if target.is_file() and DOWNLOADS.resolve() in target.parents:
        subprocess.run(["/usr/bin/open", "-R", str(target)], check=False)
        return True
    return False


def main():
    download = None

    def stop(*_):
        if download:
            download.cancel()
        os._exit(0)

    signal.signal(signal.SIGTERM, stop)

    while (message := receive()) is not None:
        command = message.get("cmd")
        if command == "ping":
            config = load_config()
            send({"type": "pong", "ytdlp": version("yt-dlp"),
                  "ffmpeg": bool(config.get("ffmpeg")), "jsRuntime": bool(config.get("jsRuntime"))})
        elif command == "reveal":
            send({"type": "revealed", "ok": reveal(message.get("path", ""))})
        elif command == "download" and download is None:
            if message.get("quality") not in QUALITIES:
                send({"type": "error", "message": "Unknown quality."})
                continue
            download = Download(message)
            threading.Thread(target=download.run, daemon=True).start()
    stop()


if __name__ == "__main__":
    main()
