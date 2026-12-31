# Setup and configuration

[Back to Bili AutoTrans](../README.md) · [简体中文](./setup.zh-CN.md)

## Installation

| System | File |
| --- | --- |
| Windows 64-bit | `BiliAutoTrans-<version>-win-x64-setup.exe` |
| macOS 13.5+ (Apple silicon) | `BiliAutoTrans-<version>-macos-arm64.dmg` |
| Linux x64 (Debian/Ubuntu) | `BiliAutoTrans-<version>-linux-x64.deb` |
| Linux x64 (any distribution) | `BiliAutoTrans-<version>-linux-x64.tar.gz` |

On Linux, install the `.deb` and run `bili-autotrans`, or extract the `.tar.gz` and run `BiliAutoTrans/run.sh`. Windows and macOS may show a warning on first launch because the installers are unsigned.

The app opens your browser at <http://127.0.0.1:3100> or the next free port. Close the terminal window to quit.

## Models

Open **Models** to install or remove individual models. To enable all features at once, choose **Install all**.

| What | Size | Used for |
| --- | --- | --- |
| Index-Translate-2B (Q4_K_M) | about 1.3 GB | translation |
| SenseVoice (int8) + Silero VAD | about 230 MB | speech-to-text |
| PaddleOCR PP-OCRv5 mobile | about 21 MB | reading covers and paused video frames |

Translation works on a CPU. Apple silicon uses Metal automatically. On Windows and Linux x64, you can install **GPU acceleration** in **Models**.

## Local data

| System | Data directory |
| --- | --- |
| Windows | `%APPDATA%\BiliAutoTrans` |
| macOS | `~/Library/Application Support/BiliAutoTrans` |
| Linux | `~/.local/share/BiliAutoTrans` |

It holds the models, the translation and speech-to-text caches, and your saved Bilibili logins (`auth-sessions/`, one file per browser). Deleting it resets the app. Uninstalling does not remove it.

## Sharing on your network

The app normally runs on your computer only. To share it, start **BiliAutoTrans-Server** or use `--server` and open the address printed in the terminal. Each browser has its own Bilibili login. Only the host computer can manage models. This mode has no password, so use it only on a trusted network.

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

Run the tests with `npm test`. Build the app bundle for your own platform with `npm run build:bundle`. Releases are built for Windows, macOS and Linux by the GitHub Actions workflow in `.github/workflows/release.yml` when a `v*` tag is pushed.
