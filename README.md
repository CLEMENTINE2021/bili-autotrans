# Bili AutoTrans

[English](./README.md) | [简体中文](./README.zh-CN.md)

## Why this exists

the best way to learn about China is bilibili, it has a great deal of large budget videos and less copyright restriction.

but most of bilibili contents only have Chinese subtitles, that is literally unapproachable for the most of people.
so i made this desktop application.
it uses translation model to translate Chinese subtitles into your language. even if a video doesn't have any subtitles, it can still output translation subtitles from voice to text model.
besides it translate video covers into your language using OCR model !!

i made it with claude. but i know about product design and did a lot of efficiency optimization, so don't worry about the usability.(it actually way more fluent than the original)
along with bilibili's official titles, danmu, comments translation, you can enjoy the whole bilibili contents without any barriers!
all services run on your pc locally. this means i can't profit from it. but meanwhile you may need a modern pc to use it.(it runs fluently on my 2020 bought laptop)

once you install it, double click the shortcut icon on your desktop or startup menu, your default browser will pop up and run this app.
> **Unofficial project.** Not affiliated with, endorsed by, or connected to Bilibili or the PipePipe project. See [Disclaimer](#disclaimer).

## Get the best results

Two things are worth doing right after the first launch:

1. **Sign in to Bilibili** (scan the QR code, or import the login from your browser). Bilibili only hands out its own subtitles, including AI subtitles, to signed-in accounts. With those, the app doesn't need speech recognition at all, and the subtitles are more accurate and appear sooner. Speech-to-text is the fallback for videos that still have nothing.
2. **Install all the models.** Open **Models** and press **Install all**. That gives you subtitle translation, speech-to-text and cover reading, so there is always a way to get a translation, whatever the video offers. Nothing is downloaded until you do this, and you can remove any model later.

## Features
<img width="1850" height="986" alt="Screenshot_2026-12-02_13-36-41" src="https://github.com/user-attachments/assets/636e4796-1fdd-4d62-867e-fb06a50773eb" />

<img width="1682" height="955" alt="Screenshot_2026-12-01_14-02-57" src="https://github.com/user-attachments/assets/fa1b6572-b0d8-4d70-8110-1d332013990a" />


<img width="1809" height="536" alt="Screenshot_2026-12-01_14-03-05" src="https://github.com/user-attachments/assets/dc847b4e-7c21-43a0-9c47-44d055613f85" />


- **Subtitle translation** from Chinese into any of 23 interface languages, with bilingual display, jump-to-time and `.vtt` export. It uses the local model [Index-Translate-2B](https://huggingface.co/IndexTeam/Index-Translate-2B-GGUF), and translated results are cached on disk so repeats are instant.
- **Speech-to-text for videos without subtitles**, running locally (SenseVoice + Silero VAD through `sherpa-onnx`). The result is translated like any other subtitle.

<img width="459" height="433" alt="Screenshot_2026-12-01_23-57-50" src="https://github.com/user-attachments/assets/cc5ff657-0f99-4eff-bcc7-5c225e2274ee" /> <img width="433" height="455" alt="Screenshot_2026-12-01_23-57-48" src="https://github.com/user-attachments/assets/c4564d51-d203-48d1-9abe-ba085aab6fe2" />

- **Cover translation.** PaddleOCR reads the lettering on the server and the same local model translates it. See [Translating the text on covers](#translating-the-text-on-covers).
- **Titles, descriptions, comments and danmaku** shown in your language through Bilibili's own localized responses.
- **Player** with DASH playback (`dash.js`), up to 1080p without logging in, home recommendations, custom home tabs (a ranking or a keyword search, with your own filters), rankings, related videos and search.
- **Danmaku** rendered over the video and kept in sync with playback, speed changes and seeking.
- **Comments** with replies, sorting and image previews.
- **Bilibili login** by QR code, or by importing the login from your browser (Firefox and Chromium-based browsers), which unlocks higher quality and AI subtitles.
- **Models on demand.** Open **Models** to install, remove, or install everything at once. Nothing large is downloaded until you ask for it.

## Download

Get the installer for your system from the [Releases](../../releases) page.

| System | File |
| --- | --- |
| Windows 64-bit | `BiliAutoTrans-<version>-win-x64-setup.exe` |
| macOS 13.5+ (Apple silicon) | `BiliAutoTrans-<version>-macos-arm64.dmg` |
| Linux x64 (Debian/Ubuntu) | `BiliAutoTrans-<version>-linux-x64.deb` |
| Linux x64 (any distribution) | `BiliAutoTrans-<version>-linux-x64.tar.gz` |

There is no Intel Mac, Windows ARM or Linux ARM build yet.

### First launch

The installers are **not code-signed**, so your system will warn you the first time:

- **Windows:** SmartScreen shows "Windows protected your PC". Click **More info → Run anyway**.
- **macOS:** right-click **Bili AutoTrans** in Applications and choose **Open**, then confirm. If macOS says the app is damaged, run `xattr -dr com.apple.quarantine /Applications/BiliAutoTrans.app` once.
- **Linux:** `sudo apt install ./BiliAutoTrans-<version>-linux-x64.deb`, then run `bili-autotrans`. For the tarball, extract it and run `BiliAutoTrans/run.sh`.

The app opens a terminal window and your browser at <http://127.0.0.1:3100> (the next free port if that one is busy). **Close the terminal window to quit.** The server only listens on `127.0.0.1`, so it is not reachable from other computers.

**Sharing on your local network:** start **BiliAutoTrans-Server** instead (Windows `BiliAutoTrans-Server.cmd`, macOS `BiliAutoTrans-Server.command` inside the app's `Contents/Resources`, Linux `run-server.sh`, or `--server` on the command line). It listens on all network interfaces and prints the LAN addresses. Each browser gets its own Bilibili login. Visitors from other computers can watch and translate, but only the computer running the app can install or remove models, reset the visitor session or import browser logins, and their translation, speech-to-text and cover requests are rate limited. There is no password, so only use it on a network you trust.

### What gets downloaded and where

Everything is stored per user and downloaded the first time you use the feature:

| What | Size | Used for |
| --- | --- | --- |
| Index-Translate-2B (Q4_K_M) | about 1.3 GB | translation |
| SenseVoice (int8) + Silero VAD | about 230 MB | speech-to-text |
| PaddleOCR PP-OCRv5 mobile | about 21 MB | reading covers and paused video frames |

Models come from Hugging Face (and one file from GitHub). If Hugging Face is slow or blocked for you, set `HF_ENDPOINT` to a mirror.

| System | Data directory |
| --- | --- |
| Windows | `%APPDATA%\BiliAutoTrans` |
| macOS | `~/Library/Application Support/BiliAutoTrans` |
| Linux | `~/.local/share/BiliAutoTrans` |

It holds the models, the translation and speech-to-text caches, and your saved Bilibili logins (`auth-sessions/`, one file per browser). Deleting it resets the app. Uninstalling does not remove it.

**Upgrading from v0.1.0** (published as "PipePipe BiliWeb Player"): your data is moved to the new directory automatically on first launch, so the models are not downloaded again.

Translation runs on the CPU by default, and on the GPU through Metal on Apple silicon. On Windows and Linux (x64) you can add GPU acceleration afterwards: open **Models** and install **GPU acceleration** (Vulkan, works with NVIDIA, AMD and Intel graphics, about 73 MB). It is downloaded from the npm registry, checked against the checksum in `package-lock.json`, and stored in the data directory, so the installer stays small. Installing or removing it reloads the translation model; no restart is needed. If the npm registry is slow or blocked for you, set `BILI_AUTOTRANS_NPM_REGISTRY` to a mirror.

### Translating a paused video

Pause a video to translate text in the picture into the selected language. Seek while paused to read a different frame. The translations disappear when playback resumes. **Other settings → Translate text on pause** is on by default and works independently of subtitles and cover translation.

This uses the same **Cover text recognition** and **Text translation** models. The browser sends only the paused video frame to the app server, without the player controls, subtitle overlay or danmaku. In server mode this is the computer hosting the app. The app does not save the image. Translated text uses the usual translation cache.

### Translating the text on covers

Many covers carry their key information as lettering. Open **Models** and install **Cover text recognition** (PaddleOCR PP-OCRv5 mobile, about 21 MB, downloaded from the PaddleOCR model host and checked against pinned SHA-256 values). The text is read on your computer by the app (ONNX Runtime in a few background threads, CPU only), translated by the local translation model, and drawn over the cover. **Other settings** (left of **Models**) → **Cover settings** chooses how it works: **Translate on hover** reads and translates a cover when the pointer rests on it and shows the translation only while the pointer stays there; **Translate all covers** translates every cover as it scrolls into view, shows the translations all the time, and hides them while the pointer is on a cover so the original lettering can be seen. Related videos next to the player work the same way. Cover translation is skipped when the site language is Simplified Chinese. If the model host is slow for you, set `BILI_AUTOTRANS_OCR_BASE_URL` to a mirror that serves the same archive names.

## Run from source

Requires Node.js 24 or newer (the persistent cache uses the built-in `node:sqlite`) and, for speech-to-text, `ffmpeg` on your `PATH`.

```bash
npm install
npm start
```

Then open <http://127.0.0.1:3100>. When run from source, data is kept in `./.cache`.

| Variable | Purpose |
| --- | --- |
| `PORT`, `HOST` | listen address (default `127.0.0.1:3100`) |
| `BILI_AUTOTRANS_DATA_DIR` | where models, caches and the saved login are stored |
| `FFMPEG_BIN` | path to the ffmpeg binary to use |
| `BILI_AUTOTRANS_NPM_REGISTRY` | npm mirror used to download the optional GPU component |
| `BILI_AUTOTRANS_OCR_BASE_URL` | mirror for the cover text recognition model archives |
| `HF_ENDPOINT` | Hugging Face mirror used for model downloads |
| `BILIBILI_COOKIE` | optional Bilibili cookie (`SESSDATA`) for subtitles |
| `BILI_AUTOTRANS_OCR_THREADS` | number of cover text recognition threads (1–8, default half the CPU cores, at most 4) |
| `BILI_AUTOTRANS_NO_BROWSER=1` | do not open the browser on launch |
| `LLAMA_MODEL_PATH` | use this Index-Translate GGUF file instead of the downloaded one |
| `TRANSLATOR_DEVICE` | `auto` (default), `gpu` or `cpu` for the built-in translation model |
| `TRANSLATOR_ENGINE` | `auto` (default), `openai` or `llama-server` |
| `TRANSLATOR_BASE_URL`, `TRANSLATOR_API_KEY`, `TRANSLATOR_API_MODEL` | translate through an OpenAI-compatible server instead of the built-in model |
| `LLAMA_SERVER_BIN` | translate through this `llama-server` binary (with `LLAMA_MODEL_PATH`) |
| `SHERPA_VAD_URL` | alternative download URL for the Silero VAD model |

Run the tests with `npm test`. Build the app bundle for your own platform with `npm run build:bundle`; releases are built for Windows, macOS and Linux by the GitHub Actions workflow in `.github/workflows/release.yml` when a `v*` tag is pushed.

## How it works

A small Node.js server resolves Bilibili videos and proxies the media streams, and a plain web front end plays them. The extraction mechanism (device fingerprint and ticket, WBI request signing, DASH manifest generation, recommendation, search, danmaku and comment parsing) is reimplemented from [PipePipe](https://github.com/InfinityLoop1308/PipePipe). See the [Chinese README](./README.zh-CN.md) for a detailed walkthrough of each part.

## Disclaimer

- This is an **unofficial** tool for personal use. It is not affiliated with Bilibili (哔哩哔哩) or PipePipe. "Bilibili" is a trademark of its owner.
- It relies on Bilibili's **unofficial, undocumented web interfaces**, which can change or stop working at any time. Automated access may not be permitted by Bilibili's terms of service. Use it at your own risk, keep request volume low, and think twice before logging in with an account you cannot afford to lose.
- Translations are produced by an AI model and can be wrong.

## License

GPL-3.0-or-later, see [LICENSE](./LICENSE). The release packages bundle a static build of [FFmpeg](https://ffmpeg.org) (via the `ffmpeg-static` package), which is distributed under the GPL; its license text is included next to the binary in the `ffmpeg` folder. Bili AutoTrans builds on the work of the [PipePipe](https://github.com/InfinityLoop1308/PipePipe) project.
