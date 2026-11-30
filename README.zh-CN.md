# Bili AutoTrans

[English](./README.md) | 简体中文

> 非官方项目，与哔哩哔哩（Bilibili）及 PipePipe 项目均无隶属关系。安装包见 [Releases](../../releases)。下文保留原有的技术实现说明。

将 [PipePipe](https://github.com/InfinityLoop1308/PipePipe) 的 B 站视频提取与 DASH 播放机制抽离出来，改写为 **Node.js 本地解析代理 + 原生 Web 前端（`dash.js`）** 的独立 B 站播放器。

## 核心机制（复刻自 PipePipe）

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
6. **全站统一语言设置：优先 B 站官方多语言接口 + 本地模型智能补漏**（[langDetect.js](./public/langDetect.js)、[translator.js](./src/bilibili/translator.js)、[subtitles.js](./src/bilibili/subtitles.js)、[danmakuRenderer.js](./public/danmakuRenderer.js)）：
   - 顶栏提供单一全局语言下拉框（共 23 种语言）。对 `en`、`ja`、`es`、`pt`、`id`、`th`、`ar`、`vi` 等 B 站支持服务端直译的语言，自动向 `wbi/view`、`archive/related`、`ranking/v2`、`wbi/index/top/feed/rcmd`、`x/v2/reply/wbi/main`、`x/v2/reply/reply` 及新版 Protobuf 弹幕接口 `x/v2/dm/wbi/web/seg.so` 注入 `x-bili-locale-json`，**零延迟优先采用 B 站官方译文**（含英文/外文标题、分 P、简介、相关推荐、评论及弹幕）。
   - 对于官翻漏掉或半中半外的条目（如 B 站未翻到的标题、漏翻评论/弹幕，以及韩/法/德等 B 站未直出的语言），由内置 **`IndexTeam/Index-Translate-2B-GGUF`（`Index-Translate-2B.Q4_K_M.gguf`）** 自动补翻；针对**日语（`ja`）**结合了基于 JIS X 0208 差集的 1,385 个非日语简体字集与中文语法/原文比对判别，准确筛出残余简体中文漏翻而不误伤合法日语汉字。
   - 同步支持外挂 CC / AI 字幕通过 `x/player/wbi/v2` 抓取（可在顶栏「字幕Cookie」或环境变量 `BILIBILI_COOKIE` 可选配置本地 `SESSDATA`）与播放器内双语实时渲染、时间轴跳播及 `.vtt` 导出。
   - **本地语音转文字（ASR）兜底**（[asr.js](./src/bilibili/asr.js)）：当视频无可用外挂字幕时，可点击「语音转文字」按需触发本地 `sherpa-onnx-node` + `SenseVoiceSmall (int8)` + `Silero VAD` 流水线（首次使用自动下载模型到 `.cache/models/asr/`），由 `ffmpeg` 流式解码 16 kHz PCM 音频并通过 `/api/asr/start`、`/api/asr/status`、`POST /api/asr/cancel` 将识别结果实时增量推送到字幕时间轴，并可联动 `Index-Translate-2B` 翻译为目标语言。
7. **动态 DASH MPD 与 Range 代理**（[mpd.js](./src/bilibili/mpd.js)、[server.js](./src/server.js)）：
   - 服务端将选定的视频轨与音频轨动态合成为 `isoff-on-demand:2011` DASH MPD XML。
   - `/api/stream` 代理向上游 B 站 CDN 注入 `Referer: https://www.bilibili.com/` 与伪装 `User-Agent`，完整转发 HTTP `Range` 请求以支持前端 `dash.js` 无缝音画同步与拖拽 Seek。

## 运行方式

```bash
npm install
npm start
```

启动后访问：<http://127.0.0.1:3100>

## 运行测试

```bash
npm test
```
