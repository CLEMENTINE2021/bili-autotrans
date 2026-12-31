# Bili AutoTrans

[English](./README.md) · 简体中文

**轻量的 B 站翻译播放器。视频没字幕，也能识别语音，生成双语字幕。**

- **封面翻译** — 鼠标悬停就能看懂封面上的字，也可以自动翻译所有封面。
- **弹幕和评论翻译** — 优先显示 B 站提供的译文。漏翻的中文弹幕由电脑上的「文本翻译」模型补译。
- **视频帧翻译** — 暂停就能翻译画面里的路牌、课件等文字，继续播放时译文自动消失。
- **字幕翻译与语音识别** — 有字幕时直接翻译。没字幕时，在电脑上识别语音，再把原文和译文一起显示出来。

**Windows 安装包约 60 MB**，用现有浏览器就能播放。翻译和识别模型按需下载，没有独立显卡也能用。

## 开始使用

1. [下载 Windows、macOS 或 Linux 版](../../releases/latest)。要用**暂停画面翻译**，请登录 GitHub，打开[开发版列表](https://github.com/CLEMENTINE2021/bili-autotrans/actions/workflows/release.yml?query=branch%3Amain+is%3Asuccess)，选择最近一次成功的构建，在 **Artifacts** 下载。
2. 打开应用，在顶部选择目标语言。
3. 在「模型」里按需安装，或点「全部安装」。在「其他设置」里可以选择封面翻译方式，也可以开关「暂停时翻译画面」。

<details>
<summary>界面截图</summary>

<img src="https://github.com/user-attachments/assets/636e4796-1fdd-4d62-867e-fb06a50773eb" alt="界面截图 1" width="100%" />
<img src="https://github.com/user-attachments/assets/fa1b6572-b0d8-4d70-8110-1d332013990a" alt="界面截图 2" width="100%" />
<img src="https://github.com/user-attachments/assets/dc847b4e-7c21-43a0-9c47-44d055613f85" alt="界面截图 3" width="100%" />
<img src="https://github.com/user-attachments/assets/cc5ff657-0f99-4eff-bcc7-5c225e2274ee" alt="界面截图 4" width="48%" />
<img src="https://github.com/user-attachments/assets/c4564d51-d203-48d1-9abe-ba085aab6fe2" alt="界面截图 5" width="48%" />

</details>

[安装与配置](./docs/setup.zh-CN.md) · [GPL-3.0-or-later](./LICENSE)

本项目为非官方工具，参考了 [PipePipe](https://github.com/InfinityLoop1308/PipePipe)，安装包内含 [FFmpeg](https://ffmpeg.org)。自动翻译可能有误。
