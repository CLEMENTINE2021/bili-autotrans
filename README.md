# Bili AutoTrans

English · [简体中文](./README.zh-CN.md)

**A lightweight Bilibili player that translates videos into your language, even when they have no subtitles.**

- **Thumbnails** — Hover over a thumbnail to translate the text on it, or translate all thumbnails as you scroll.
- **Danmaku and comments** — Read translated comments and replies from Bilibili. The local translation model fills in missing translations for scrolling comments.
- **Video frames** — Pause to translate text on screen, like a sign or a slide. Press play and the translation disappears.
- **Subtitles and speech recognition** — Read bilingual subtitles. If none are available, the app transcribes the audio on your computer and translates it.

The **Windows installer is about 60 MB**. The player opens in your browser. You can download just the models you need and run them without a dedicated graphics card.

## Get started

1. [Download for Windows, macOS or Linux](../../releases/latest). For **translation on pause**, sign in to GitHub and open [development builds](https://github.com/CLEMENTINE2021/bili-autotrans/actions/workflows/release.yml?query=branch%3Amain+is%3Asuccess). Choose the latest successful run and download your package under **Artifacts**.
2. Open the app and choose your language in the top bar.
3. Open **Models** and select **Install all**, or choose individual models. Under **Other settings**, you can adjust thumbnail translation and turn translation on pause on or off.

<details>
<summary>Screenshots</summary>

<img src="https://github.com/user-attachments/assets/636e4796-1fdd-4d62-867e-fb06a50773eb" alt="Screenshots 1" width="100%" />
<img src="https://github.com/user-attachments/assets/fa1b6572-b0d8-4d70-8110-1d332013990a" alt="Screenshots 2" width="100%" />
<img src="https://github.com/user-attachments/assets/dc847b4e-7c21-43a0-9c47-44d055613f85" alt="Screenshots 3" width="100%" />
<img src="https://github.com/user-attachments/assets/cc5ff657-0f99-4eff-bcc7-5c225e2274ee" alt="Screenshots 4" width="48%" />
<img src="https://github.com/user-attachments/assets/c4564d51-d203-48d1-9abe-ba085aab6fe2" alt="Screenshots 5" width="48%" />

</details>

[Setup and configuration](./docs/setup.md) · [GPL-3.0-or-later](./LICENSE)

Unofficial project inspired by [PipePipe](https://github.com/InfinityLoop1308/PipePipe). Includes [FFmpeg](https://ffmpeg.org). Translations may contain errors.
