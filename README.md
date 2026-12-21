# Video Saver

A Chrome and Brave extension that saves the video you are watching. Hover a video and press **Save**, or use the toolbar popup.

## Install (macOS)

1. `brew install ffmpeg`, plus Node 22+ or `brew install deno` (YouTube needs one of them).
2. `./install.sh` sets up the helper and registers it with your browsers.
3. Open `chrome://extensions`, turn on **Developer mode**, press **Load unpacked** and choose the `extension` folder.

If you move this folder, run `./install.sh` again. `./install.sh --uninstall` removes the helper.

## How it works

- **Plain video files** are downloaded by the browser itself. No helper needed.
- **Streamed video** (YouTube, X, Reddit, most players) goes to a helper on your computer that runs [yt-dlp](https://github.com/yt-dlp/yt-dlp) and ffmpeg. It tries the page's own extractor first, then the streams the player loaded. Files land in `~/Downloads`.

Up to 1080p, files prefer H.264 so they open anywhere. **Best** can go to 4K, which is often AV1 or VP9; if QuickTime won't open one, use VLC.

## What it can't save

- DRM-protected video (Netflix, Prime Video, Spotify and similar).
- Live streams that are still running.
- Videos only signed-in viewers can see, when they are streamed. The helper never reads your cookies.

If YouTube stops working, run `./install.sh` again: it updates yt-dlp, which changes often to keep up.

Only save videos you have the right to keep. Many sites, YouTube included, restrict downloading in their terms, and the Chrome Web Store doesn't accept extensions that download from YouTube.

## Tests

```sh
VIDEO_SAVER_PROFILE=$PWD/test/.profile ./install.sh   # once
node test/browser.mjs                                 # real Chrome, throwaway profile, muted
NO_HELPER=1 node test/browser.mjs                     # behaviour without the helper
```
