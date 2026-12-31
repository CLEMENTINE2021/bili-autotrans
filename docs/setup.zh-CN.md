# 安装与配置

[返回 Bili AutoTrans](../README.zh-CN.md) · [English](./setup.md)

## 安装

| 系统 | 文件 |
| --- | --- |
| Windows 64 位 | `BiliAutoTrans-<版本>-win-x64-setup.exe` |
| macOS 13.5+（Apple 芯片） | `BiliAutoTrans-<版本>-macos-arm64.dmg` |
| Linux x64（Debian / Ubuntu） | `BiliAutoTrans-<版本>-linux-x64.deb` |
| Linux x64（其他发行版） | `BiliAutoTrans-<版本>-linux-x64.tar.gz` |

Linux 用户可以安装 `.deb` 后运行 `bili-autotrans`，也可以解压 `.tar.gz` 后运行 `BiliAutoTrans/run.sh`。Windows 和 macOS 安装包没有代码签名，首次打开时系统可能会提示。

启动后，浏览器会打开 <http://127.0.0.1:3100>。如果端口已被占用，程序会自动换一个。关闭终端窗口即可退出。

## 模型

在「模型」里可以单独安装或卸载，也可以点「全部安装」一次装好。

| 内容 | 大小 | 用途 |
| --- | --- | --- |
| Index-Translate-2B (Q4_K_M) | 约 1.3 GB | 翻译 |
| SenseVoice (int8) + Silero VAD | 约 230 MB | 语音转文字 |
| PaddleOCR PP-OCRv5 mobile | 约 21 MB | 封面和暂停画面的文字识别 |

翻译可以直接用 CPU 运行。Apple 芯片会自动启用 Metal 加速。Windows 和 Linux x64 用户可以在「模型」里安装「GPU 加速」。

## 本地数据

| 系统 | 数据目录 |
| --- | --- |
| Windows | `%APPDATA%\BiliAutoTrans` |
| macOS | `~/Library/Application Support/BiliAutoTrans` |
| Linux | `~/.local/share/BiliAutoTrans` |

目录里有模型、翻译和语音识别缓存，以及保存的 B 站登录信息（`auth-sessions/`，每个浏览器一个文件）。删除它会让软件回到初始状态，卸载软件不会删除它。

## 局域网共享

默认只有本机可以使用。要在其他设备上观看，请启动 **BiliAutoTrans-Server**，或在启动时加上 `--server`，然后在其他设备上打开终端显示的地址。每个浏览器可以单独登录 B 站，只有主机能管理模型。共享模式没有密码，请只在可信的网络中使用。

## 从源码运行

需要 Node.js 24 或更新版本（持久化缓存用到内置的 `node:sqlite`），语音转文字还需要 `PATH` 里有 `ffmpeg`。

```bash
npm install
npm start
```

然后打开 <http://127.0.0.1:3100>。从源码运行时，数据保存在 `./.cache`。

| 变量 | 作用 |
| --- | --- |
| `PORT`, `HOST` | 监听地址（默认 `127.0.0.1:3100`） |
| `BILI_AUTOTRANS_DATA_DIR` | 模型、缓存和登录信息的存放目录 |
| `FFMPEG_BIN` | 指定使用的 ffmpeg 可执行文件 |
| `BILI_AUTOTRANS_NPM_REGISTRY` | 下载可选 GPU 组件时用的 npm 镜像 |
| `BILI_AUTOTRANS_OCR_BASE_URL` | 封面文字识别模型压缩包的镜像地址 |
| `HF_ENDPOINT` | 下载模型时用的 Hugging Face 镜像 |
| `BILIBILI_COOKIE` | 可选的 B 站 Cookie（`SESSDATA`），用于获取字幕 |
| `BILI_AUTOTRANS_OCR_THREADS` | 封面文字识别的线程数（1–8，默认取 CPU 核数的一半，最多 4） |
| `BILI_AUTOTRANS_NO_BROWSER=1` | 启动时不打开浏览器 |
| `LLAMA_MODEL_PATH` | 使用指定的 Index-Translate GGUF 文件，不用下载的那个 |
| `TRANSLATOR_DEVICE` | 内置翻译模型用 `auto`（默认）、`gpu` 或 `cpu` |
| `TRANSLATOR_ENGINE` | `auto`（默认）、`openai` 或 `llama-server` |
| `TRANSLATOR_BASE_URL`、`TRANSLATOR_API_KEY`、`TRANSLATOR_API_MODEL` | 改用 OpenAI 兼容的服务器翻译，不用内置模型 |
| `LLAMA_SERVER_BIN` | 改用指定的 `llama-server` 程序翻译（配合 `LLAMA_MODEL_PATH`） |
| `SHERPA_VAD_URL` | Silero VAD 模型的备用下载地址 |

用 `npm test` 运行测试，用 `npm run build:bundle` 构建当前平台的应用包。推送 `v*` 标签时，`.github/workflows/release.yml` 里的 GitHub Actions 会构建 Windows、macOS 和 Linux 的发布包。
