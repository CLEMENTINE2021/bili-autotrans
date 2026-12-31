# Bili AutoTrans

[English](./README.md) | 简体中文

## 为什么做这个软件

不懂中文的人用 B 站国际版会遇到几个问题：

- **大多数视频只有中文字幕**，很多视频一条字幕都没有。
- **封面上全是中文**，没打开视频之前根本看不出讲什么。
- **网站很臃肿**，加载内容多，在很多网络和旧电脑上都很慢。

Bili AutoTrans 是跑在你自己电脑上的一个小型播放器，解决这三件事：

- **字幕变成你的语言。** 用本地运行的小型 AI 翻译模型，把中文字幕翻译成你使用的语言。视频没有字幕时，它会用语音识别把声音转成文字，再翻译。
- **封面看得懂。** 自动识别封面上的中文并把翻译叠在封面上。可以选择翻译所有封面，或只翻译鼠标放上去的那一张。
- **页面轻量、快。** 前端是纯 HTML 和 JavaScript，不用前端框架，首页、搜索和播放器打开都很快。

标题、简介、评论和弹幕使用 B 站官方提供的对应语言译文，不需要额外处理。

翻译、语音识别和封面识别都在**你自己的电脑上**完成。默认情况下，你看的内容不会发送给任何翻译服务。

> **非官方项目**，与哔哩哔哩（Bilibili）及 PipePipe 项目均无隶属关系。见[免责声明](#免责声明)。

## 获得最佳效果

第一次启动后，建议先做这两件事：

1. **登录 B 站账号**（扫码，或从浏览器导入登录状态）。B 站只向已登录账号提供原生字幕（含 AI 字幕）。有了原生字幕就不需要语音识别，字幕更准确，出现得也更快。语音转文字只是兜底，用于仍然没有字幕的视频。
2. **安装所有模型。** 打开「模型」，点「全部安装」。这样字幕翻译、语音转文字和封面识别都可用，不管视频提供什么，总有办法得到翻译。不点的话不会下载任何东西，之后也可以随时卸载。

## 功能

- **字幕翻译**：把中文字幕翻译成 23 种界面语言之一，支持双语显示、点击跳转到对应时间和 `.vtt` 导出。使用本地模型 [Index-Translate-2B](https://huggingface.co/IndexTeam/Index-Translate-2B-GGUF)，翻译结果缓存在磁盘上，重复内容立即显示。
- **没有字幕的视频**：本地语音转文字（`sherpa-onnx` 运行 SenseVoice + Silero VAD），结果和其他字幕一样会被翻译。
- **封面翻译**：服务端用 PaddleOCR 读出封面文字，再由同一个本地模型翻译。见[封面文字翻译](#封面文字翻译)。
- **标题、简介、评论、弹幕**：通过 B 站官方的多语言接口显示成你的语言。
- **播放器**：基于 `dash.js` 的 DASH 播放，免登录最高 1080p，首页推荐、自定义首页标签（可选分区排行或关键词搜索，并设置过滤规则）、排行榜、相关视频和搜索。
- **弹幕**：叠加在视频上，随播放、倍速和拖动进度同步。
- **评论**：支持楼中楼、排序和图片预览。
- **B 站登录**：扫码，或从浏览器（Firefox 和 Chromium 系）导入登录状态，登录后可获得更高画质和 AI 字幕。
- **模型按需安装**：在「模型」里安装、卸载，或一键全部安装。你不点就不会下载任何大文件。

## 下载

在 [Releases](../../releases) 页面下载对应系统的安装包。

| 系统 | 文件 |
| --- | --- |
| Windows 64 位 | `BiliAutoTrans-<版本>-win-x64-setup.exe` |
| macOS 13.5+（Apple 芯片） | `BiliAutoTrans-<版本>-macos-arm64.dmg` |
| Linux x64（Debian / Ubuntu） | `BiliAutoTrans-<版本>-linux-x64.deb` |
| Linux x64（其他发行版） | `BiliAutoTrans-<版本>-linux-x64.tar.gz` |

暂时没有 Intel Mac、Windows ARM 和 Linux ARM 的版本。

### 第一次启动

安装包**没有代码签名**，系统第一次会提示风险：

- **Windows**：SmartScreen 显示「Windows 已保护你的电脑」，点**更多信息 → 仍要运行**。
- **macOS**：在「应用程序」里右键 **Bili AutoTrans**，选**打开**并确认。如果提示应用已损坏，运行一次 `xattr -dr com.apple.quarantine /Applications/BiliAutoTrans.app`。
- **Linux**：`sudo apt install ./BiliAutoTrans-<版本>-linux-x64.deb`，然后运行 `bili-autotrans`。tar.gz 解压后运行 `BiliAutoTrans/run.sh`。

软件会打开一个终端窗口，并在浏览器里打开 <http://127.0.0.1:3100>（端口被占用时用下一个空闲端口）。**关闭终端窗口即退出。** 服务只监听 `127.0.0.1`，其他电脑访问不到。

**在局域网里共享：** 改为启动 **BiliAutoTrans-Server**（Windows 为 `BiliAutoTrans-Server.cmd`，macOS 为应用 `Contents/Resources` 里的 `BiliAutoTrans-Server.command`，Linux 为 `run-server.sh`，命令行也可以加 `--server`）。它会监听所有网卡，并打印局域网地址。每个浏览器有各自的 B 站登录。其他电脑上的访客可以看视频和翻译，但只有运行本软件的电脑能安装或删除模型、重置游客会话和导入浏览器登录；访客的翻译、语音转文字和封面请求有频率限制。服务器模式没有密码，只在你信任的网络里使用。

### 下载的内容和存放位置

所有内容按用户保存，第一次用到对应功能时才下载（也可以在「模型」里一次装完）：

| 内容 | 大小 | 用途 |
| --- | --- | --- |
| Index-Translate-2B (Q4_K_M) | 约 1.3 GB | 翻译 |
| SenseVoice (int8) + Silero VAD | 约 230 MB | 语音转文字 |
| PaddleOCR PP-OCRv5 mobile | 约 21 MB | 封面和暂停画面的文字识别 |

模型来自 Hugging Face（其中一个文件来自 GitHub）。如果访问 Hugging Face 很慢或被屏蔽，可以把 `HF_ENDPOINT` 设成镜像地址。

| 系统 | 数据目录 |
| --- | --- |
| Windows | `%APPDATA%\BiliAutoTrans` |
| macOS | `~/Library/Application Support/BiliAutoTrans` |
| Linux | `~/.local/share/BiliAutoTrans` |

目录里有模型、翻译和语音识别缓存，以及保存的 B 站登录信息（`auth-sessions/`，每个浏览器一个文件）。删除它会让软件回到初始状态，卸载软件不会删除它。

**从 v0.1.0 升级**（当时叫「PipePipe BiliWeb Player」）：第一次启动时数据会自动移到新目录，不需要重新下载模型。

翻译默认用 CPU 运行，Apple 芯片上通过 Metal 用 GPU。Windows 和 Linux（x64）可以之后再加 GPU 加速：打开「模型」，安装「GPU 加速」（Vulkan，支持 NVIDIA、AMD 和 Intel 显卡，约 73 MB）。它从 npm 下载，用 `package-lock.json` 里的校验值检查，存在数据目录里，所以安装包保持很小。安装或卸载后翻译模型会自动重新加载，不用重启。如果 npm 很慢或被屏蔽，把 `BILI_AUTOTRANS_NPM_REGISTRY` 设成镜像地址。

### 暂停时翻译画面

暂停视频后，播放器会把画面中的文字翻译成当前目标语言，译文显示在原文附近。暂停时拖动进度条可以翻译新的画面，继续播放后译文消失。开关位于「其他设置 → 暂停时翻译画面」，默认开启，与字幕和封面翻译开关相互独立。

这个功能复用「封面文字识别」和「文本翻译」模型。浏览器只把暂停的视频帧发送给本软件的后端，不包含播放器控件、外挂字幕或弹幕。在局域网模式下，处理画面的是运行本软件的那台电脑。软件不保存截图，译文沿用现有的翻译缓存。

### 封面文字翻译

很多封面把关键信息写在图片上。打开「模型」安装「封面文字识别」（PaddleOCR PP-OCRv5 mobile，约 21 MB，从 PaddleOCR 模型站下载并用固定的 SHA-256 校验）。文字由本软件在你的电脑上读出（ONNX Runtime，几个后台线程，只用 CPU），用本地翻译模型翻译，再画在封面上。「其他设置」（在「模型」左边）→「封面设置」选择工作方式：**悬停翻译**在鼠标停在封面上时才识别和翻译，只在鼠标停留时显示译文；**翻译所有封面**会在封面滚入视野时翻译，译文一直显示，鼠标放上去时隐藏，方便对照原文。播放器旁边的相关视频同样处理。网站语言为简体中文时会跳过封面翻译。如果模型站很慢，把 `BILI_AUTOTRANS_OCR_BASE_URL` 设成提供同名压缩包的镜像地址。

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

运行测试：`npm test`。为当前平台构建应用包：`npm run build:bundle`。推送 `v*` 标签时，`.github/workflows/release.yml` 里的 GitHub Actions 会构建 Windows、macOS 和 Linux 的发布包。

## 实现原理（复刻自 PipePipe）

1. **匿名游客指纹与 Ticket**（[deviceForger.js](./src/bilibili/deviceForger.js)、[cookies.js](./src/bilibili/cookies.js)）：
   - 模拟桌面端 Chrome 环境与 WebGL/ANGLE 显卡指纹。
   - 自动请求 `/x/frontend/finger/spi`（`buvid3`、`buvid4`）与 `GenWebTicket`（`bili_ticket`）并缓存。
2. **WBI 签名与 `try_look=1` 免登录高清**（[wbi.js](./src/bilibili/wbi.js)、[extractor.js](./src/bilibili/extractor.js)）：
   - 每天缓存 `/x/web-interface/nav` 密钥并计算 `w_rid` / `wts` 签名。
   - 在未登录时自动为 `x/player/wbi/playurl` 附加 `try_look=1`，提取最高 1080P 高清流（含 AVC / HEVC / AV1 与独立 M4A 音轨）。
   - 自动过滤 `mcdn.bilivideo` / `mountaintoys` 等不稳定 M-CDN/PCDN 节点。
3. **推荐流与相关推荐**（[feed.js](./src/bilibili/feed.js)）：
   - 复刻 `BilibiliFeedExtractor`：首页通过 `x/web-interface/index/top/rcmd?fresh_type=3` 拉取推荐视频，并支持切换 `x/web-interface/ranking/v2`（全站热门 Top 100）。
   - 复刻 `BillibiliStreamExtractor` 相关推荐：播放视频时并发请求 `x/web-interface/archive/related?bvid=...` 渲染右侧关联推荐栏。
   - **视频搜索**（[search.js](./src/bilibili/search.js)）：复刻 `BilibiliSearchExtractor` / `BilibiliSearchQueryHandlerFactory`，请求 `x/web-interface/search/type?search_type=video`，支持排序（综合 / 播放 / 最新 / 弹幕 / 收藏）、时长筛选与分页加载。顶栏输入框中，BV / av 号与视频链接直接播放，其余内容按关键词搜索。
4. **弹幕解析与同步渲染**（[danmaku.js](./src/bilibili/danmaku.js)、[danmakuRenderer.js](./public/danmakuRenderer.js)）：
   - 复刻 `BilibiliBulletCommentsExtractor`：请求 `x/v1/dm/list.so?oid=<cid>`，支持原始 deflate 解压与 XML 解析（含滚动、顶部、底部弹幕、颜色与字体大小）。
   - 前端叠加与播放进度、倍速、暂停、Seek、网页全屏同步的弹幕渲染层。
5. **评论区与楼中楼**（[comments.js](./src/bilibili/comments.js)）：
   - 复刻 `BilibiliCommentExtractor`：WBI 签名请求 `x/v2/reply/wbi/main`（支持「按热度」`mode=3` 与「按时间」`mode=2` 切换、置顶评论与游标翻页；且遵循 PipePipe 不在主评论请求发送游客 Cookie 以免被限制为 3 条）。
   - 支持 `x/v2/reply/reply` 楼中楼子回复展开与分页加载，以及评论图片预览。
6. **全站统一语言设置：标题、简介、评论、弹幕采用 B 站官方译文，字幕由本地模型翻译**（[langDetect.js](./public/langDetect.js)、[translator.js](./src/bilibili/translator.js)、[subtitles.js](./src/bilibili/subtitles.js)）：
   - 顶栏提供单一全局语言下拉框（共 23 种语言）。对 B 站支持服务端直译的语言，向 `wbi/view`、`archive/related`、`ranking/v2`、`wbi/index/top/feed/rcmd`、搜索、`x/v2/reply/wbi/main`、`x/v2/reply/reply` 及 Protobuf 弹幕接口 `x/v2/dm/wbi/web/seg.so` 注入 `x-bili-locale-json`，直接显示官方译文（标题、分 P、简介、相关推荐、评论、弹幕）。**这些内容不再用本地模型翻译。**
   - **字幕**由内置 **`IndexTeam/Index-Translate-2B-GGUF`（`Index-Translate-2B.Q4_K_M.gguf`）** 翻译为目标语言，支持外挂 CC / AI 字幕（`x/player/wbi/v2`，需登录）、双语实时渲染、时间轴跳播与 `.vtt` 导出。针对**日语**使用基于 JIS X 0208 差集的简体字集筛出残余中文，不误伤合法日语汉字。
   - **本地语音转文字（ASR）兜底**（[asr.js](./src/bilibili/asr.js)）：视频没有可用字幕时，按需触发本地 `sherpa-onnx-node` + `SenseVoiceSmall (int8)` + `Silero VAD` 流水线，由 `ffmpeg` 解码 16 kHz PCM 音频，经 `/api/asr/start`、`/api/asr/status`、`POST /api/asr/cancel` 把识别结果实时推送到字幕时间轴，再交给 `Index-Translate-2B` 翻译。
   - **封面文字翻译**（[coverTranslate.js](./public/coverTranslate.js)、[ocrWorker.js](./src/bilibili/ocrWorker.js)、[ocr.js](./src/bilibili/ocr.js)）：PaddleOCR PP-OCRv5 mobile（ONNX）在服务端的 worker 线程里运行（onnxruntime-web 的 WASM 后端，图片用 ffmpeg 解码），识别封面上的文字，再由本地翻译模型翻译并叠加到封面上。封面图经 `/api/cover` 同源代理读取。
7. **动态 DASH MPD 与 Range 代理**（[mpd.js](./src/bilibili/mpd.js)、[streamProxy.js](./src/web/streamProxy.js)、[video.js](./src/web/routes/video.js)）：
   - 服务端将选定的视频轨与音频轨动态合成为 `isoff-on-demand:2011` DASH MPD XML。
   - `/api/stream` 代理向上游 B 站 CDN 注入 `Referer: https://www.bilibili.com/` 与伪装 `User-Agent`，完整转发 HTTP `Range` 请求以支持前端 `dash.js` 无缝音画同步与拖拽 Seek。

## 免责声明

- 这是供个人使用的**非官方**工具，与哔哩哔哩（Bilibili）和 PipePipe 均无隶属关系。「Bilibili」是其所有者的商标。
- 它依赖 B 站**非官方、未公开的网页接口**，这些接口随时可能变化或失效。B 站的服务条款可能不允许自动化访问。请自行承担风险，控制请求量，并慎重考虑是否用重要账号登录。
- 翻译由 AI 模型生成，可能有错误。

## 许可证

GPL-3.0-or-later，见 [LICENSE](./LICENSE)。发布包里带有 [FFmpeg](https://ffmpeg.org) 的静态构建（通过 `ffmpeg-static` 包），它以 GPL 发布，许可文本放在二进制旁边的 `ffmpeg` 目录里。Bili AutoTrans 建立在 [PipePipe](https://github.com/InfinityLoop1308/PipePipe) 项目的工作之上。
