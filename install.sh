#!/bin/bash
# Sets up the local helper that saves streamed video (YouTube, X, Reddit, HLS players...).
# Run it again any time to update yt-dlp.   ./install.sh --uninstall   removes it.
set -euo pipefail

EXTENSION_ID="jlegdiiikngefpliknohgkdloaieggei"
HOST="com.videosaver.helper"
HELPER="$(cd "$(dirname "$0")" && pwd)/helper"
SUPPORT="$HOME/Library/Application Support"
PROFILES=(
  "$SUPPORT/Google/Chrome"
  "$SUPPORT/BraveSoftware/Brave-Browser"
  "$SUPPORT/Microsoft Edge"
  "$SUPPORT/Chromium"
)
# Tests point this at a throwaway profile instead of the real browsers.
if [[ -n "${VIDEO_SAVER_PROFILE:-}" ]]; then PROFILES=("$VIDEO_SAVER_PROFILE"); fi

if [[ "${1:-}" == "--uninstall" ]]; then
  for profile in "${PROFILES[@]}"; do rm -f "$profile/NativeMessagingHosts/$HOST.json"; done
  rm -rf "$HELPER/.venv" "$HELPER/run" "$HELPER/config.json" "$HOME/Library/Caches/VideoSaver"
  echo "Helper removed. Remove the extension itself from chrome://extensions."
  exit 0
fi

FFMPEG="$(command -v ffmpeg || true)"
if [[ -z "$FFMPEG" ]]; then
  echo "ffmpeg is needed to join video and audio. Install it with:  brew install ffmpeg" >&2
  exit 1
fi

echo "Installing yt-dlp into helper/.venv ..."
if command -v uv >/dev/null; then
  [[ -x "$HELPER/.venv/bin/python" ]] || uv venv -q --python ">=3.10" "$HELPER/.venv"
  uv pip install -q --upgrade --python "$HELPER/.venv/bin/python" "yt-dlp[default]"
else
  [[ -x "$HELPER/.venv/bin/python" ]] || python3 -m venv "$HELPER/.venv"
  "$HELPER/.venv/bin/python" -m pip install -q --upgrade pip "yt-dlp[default]"
fi

# YouTube needs a JavaScript runtime: deno, or Node 22+.
JS_RUNTIME=""
if DENO="$(command -v deno)"; then
  JS_RUNTIME="deno:$DENO"
elif NODE="$(command -v node)" && [[ "$("$NODE" -p 'process.versions.node.split(".")[0]')" -ge 22 ]]; then
  JS_RUNTIME="node:$NODE"
else
  echo "Note: YouTube needs deno or Node 22+.  brew install deno  then run this again." >&2
fi

"$HELPER/.venv/bin/python" - "$HELPER" "$FFMPEG" "$JS_RUNTIME" "$HOST" "$EXTENSION_ID" "${PROFILES[@]}" <<'PY'
import json, os, shlex, sys
from pathlib import Path

helper, ffmpeg, js_runtime, host, extension_id, *profiles = sys.argv[1:]
helper = Path(helper)
(helper / "config.json").write_text(json.dumps({"ffmpeg": ffmpeg, "jsRuntime": js_runtime}, indent=2) + "\n")

run = helper / "run"
run.write_text(f"#!/bin/sh\nexec {shlex.quote(str(helper / '.venv/bin/python'))} -I {shlex.quote(str(helper / 'host.py'))}\n")
run.chmod(0o755)

manifest = json.dumps({
    "name": host,
    "description": "Video Saver helper",
    "path": str(run),
    "type": "stdio",
    "allowed_origins": [f"chrome-extension://{extension_id}/"],
}, indent=2) + "\n"
for profile in map(Path, profiles):
    if profile.is_dir():
        folder = profile / "NativeMessagingHosts"
        folder.mkdir(exist_ok=True)
        (folder / f"{host}.json").write_text(manifest)
        print("Registered with", profile.name)
PY
echo "Done. Load the extension folder from chrome://extensions (Developer mode > Load unpacked)."
