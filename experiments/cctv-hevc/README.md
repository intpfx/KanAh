# 央视原页面 → HEVC → KanAh！推流实验

状态：**历史实验**。Mac 上的短时端到端验证是在 Web 版仍有直播和 IPTV 播单入口时完成的。
当前 Web 版已移除这些入口，下文的 KanAh！接收端步骤仅用于说明当时的验证条件。
提供两种回传方式：`pipeline.ts` 用 `evaluate` 轮询，`pipeline-stream.ts` 用 `Bun.WebView` 的
`console` 回调实时推送（无轮询）。这是独立实验，不修改 KanAh！正式播放路径，也不进入 Android 电视端。

- 页面：<https://tv.cctv.com/live/cctv13/>（CCTV-13，网页内为 H.264 1280×720 25fps + AAC-LC 48kHz 立体声）
- 转码：页面内 `VideoFrame(video)` → WebCodecs `VideoEncoder` 硬件 HEVC（按源分辨率，720p 约 3 Mbps / 1080p 约 5 Mbps）
- 音频：从 MSE `SourceBuffer.appendBuffer` 截取 AAC 分片，按原始媒体时间重封装，不重新编码
- 封装/分发：`mp4-muxer` 生成 fMP4 → `ffmpeg -c copy` 生成 fMP4 HLS（1 秒切片、保留 8 段）
- 接收端：KanAh！Web 的直播页通过已有的 `/api/media` 中继读取本地 HLS，Safari/WebKit 原生 HLS 播放 HEVC

![KanAh！播放实验流](evidence/kanah-channel.jpg)

## 验证环境

| 项目 | 值 |
| --- | --- |
| Bun | 1.4.4 |
| macOS | 27.2.1（Apple M4） |
| WebView | `Bun.WebView({ backend: "webkit" })` |
| 硬件编码 | `VideoEncoder` 报告 `hvc1.1.6.L93.B0` / `hvc1.2.4.L120.B0` 均 `supported: true` |
| 输出 | HEVC Main 1280×720 或 1920×1080 + AAC-LC 48kHz 立体声 |

## 运行

先启动 KanAh！Web（仓库的 `web/`）：

```sh
cd web
bun install --frozen-lockfile
bun start
```

另开终端启动推流实验（默认 5427 端口，一直运行到 Ctrl+C；`--duration 秒` 可限时）：

```sh
cd experiments/cctv-hevc
bun install
bun src/pipeline.ts --channel cctv13 --port 5432
# 或使用 console 推送版（无轮询）
bun src/pipeline-stream.ts --channel cctv13 --port 5435
# 1080p 源
bun src/pipeline.ts --channel cctv16 --port 5434 --duration 60
```

输出地址：

- HLS：`http://127.0.0.1:5432/live/index.m3u8`
- 状态：`http://127.0.0.1:5432/status`
- 自测页：`http://127.0.0.1:5432/`（带 controls 的 `<video>`）

再运行 KanAh！导入/起播自测（会写入一个临时 IPTV 频道，打开直播页并截图）：

```sh
cd experiments/cctv-hevc
bun src/kanah-test.ts --hls http://127.0.0.1:5432/live/index.m3u8
```

手动导入也可以在 KanAh！的「设置 → IPTV 播单」里粘贴：

```m3u
#EXTM3U
#EXTINF:-1,CCTV-13 HEVC
http://127.0.0.1:5432/live/index.m3u8
```

> `kanah-test.ts` 用 `localStorage` 注入频道。`channel` 的值必须是 JSON 字符串
> （`"iptv-hevc-test"`，带引号），因为 KanAh！的 `readLocal` 会 `JSON.parse`；写成裸值会
> 被当成解析失败并回退到 CCTV-13。

## 已实测结果

- 央视页面在 `Bun.WebView` 中正常播放：`video.readyState = 4`，1280×720，`currentTime` 正常前进。
- `new VideoFrame(video)` 可直接取到 NV12 帧；`canvas.drawImage(video)` 也可用，但更慢。
- 连续编码：720p 约 12–15 fps，1080p 约 4–6 fps；编码队列超过 4 帧时主动丢帧以控制直播延迟。
- HLS 流在 76 秒处的音视频起始时间：视频 `76.040000`，音频 `76.053333`，偏差约 **13 ms**。
- 输出音频非静音：`volumedetect` 测得 `mean_volume ≈ -18.2 dB`，`max_volume ≈ -6.1 dB`。
- KanAh！选中「CCTV-13 HEVC」后，`video.readyState = 4`、`videoWidth = 1280`、`videoHeight = 720`，
  `currentTime` 连续前进 26 秒；期间推流的 `videoChunks` / `audioSamples` 持续增长。
- 稳定性边界：纯页面播放 130 秒无错误；只挂 `appendBuffer` 音频截取 120 秒无错误；
  **完整转码负载下约 78–112 秒**页面抛出 `MediaError.code = 3`（`MEDIA_ERR_DECODE`），推流自动停止。
  一种可能是 WebView 主线程同时承担 MSE 播放、`VideoFrame` 抓取、HEVC 编码和
  `evaluate` 桥接时发生资源竞争。根因尚未隔离。
- 在源页面存活期间，KanAh！连续播放 24 秒（`currentTime` 从 10.89 前进到 33.02，`readyState = 4`，无错误）。

### 证据

| 画面 | 文件 |
| --- | --- |
| 央视原页面（解码源） | [cctv13-source.jpg](evidence/cctv13-source.jpg) |
| 独立播放生成的 HEVC HLS | [hls-playback.jpg](evidence/hls-playback.jpg) |
| KanAh！中选中实验频道并播放 | [kanah-channel.jpg](evidence/kanah-channel.jpg) |
| KanAh！直播播放 10 秒后（控件已自动收起） | [kanah-live.jpg](evidence/kanah-live.jpg) |
| 直播连续播放约 12 秒时的截图 | [kanah-live-run.jpg](evidence/kanah-live-run.jpg) |

## 分辨率上限

央视网页每个频道给的可选档位不同，不是统一 720p：

| 频道 | 网页可选最高档 | 本实验能否抓取/编码 |
| --- | --- | --- |
| CCTV-13 / CCTV-1 | 1280×720 H.264 | 已跑通，720p HEVC |
| CCTV-6 | 854×480（测试时） | 未做长时验证 |
| CCTV-16 | **1920×1080 AV1**（`CODECS="av01.0.08M.08,mp4a.40.2"`） | 已抓取 1080p 并编码为 1920×1080 HEVC + AAC |
| 4K 专区 | `https://tv.cctv.com/4K/index.shtml` 是点播目录，未找到可直放的 4K 直播 | 未验证 |

- CCTV-16 实测：`video.videoWidth = 1920`、`videoHeight = 1080`，`new VideoFrame(video)` 返回 1920×1080 NV12；
  输出 HLS 经 `ffprobe` 确认为 **HEVC Main 1920×1080 + AAC-LC 48kHz stereo**，音频 `mean_volume ≈ -23.1 dB`。
- 这台 M4 的 `VideoEncoder` 对 1280×720、1920×1080、3840×2160 的 HEVC 配置都返回 `supported: true`，
  所以编码器本身不是 720p 上限；上限由网页给哪个分辨率决定。
- 1080p 的代价是帧率明显下降（AV1 1080p 解码 + HEVC 1080p 编码约 4–6 fps），720p 约 12–15 fps。
- 4K 专区是点播，不是直播；没有找到可直放的 4K 直播流，因此没有 4K 实测。

## 回传方式：轮询 vs 推送

- 央视页面是 `https://`，`ws://127.0.0.1`、`ws://localhost`、`ws://[::1]` 和 `http://127.0.0.1`
  都被 WKWebView 的混合内容策略拦截（已实测全部 `onerror` / `TypeError: Load failed`）。
- `pipeline.ts` 因此用 `view.evaluate()` 每 200 ms 取一次编码块；解码/编码本身仍是逐帧流式的，
  只有“页面 → Bun”这一段是批量拉取。
- `pipeline-stream.ts` 改用 `Bun.WebView({ console: (type, ...args) => ... })` 的 console 回调作为推送通道：
  页面在编码输出回调里 `console.log('KANAHV|...')`，Bun 立即收到。实测 30 条 200 KB 消息按序到达、
  总计 6 MB 无丢失，延迟约 1–2 ms。这一版没有 200 ms 轮询，音频也由页面 30 ms 定时器推送。
- 也考虑过 WSS + 受信任证书/公网隧道、WebRTC DataChannel；console 回调是改动最小的本地推送方案。
- 推送版实测：720p 输出约 15 fps，HLS 音视频起点差约 **8 ms**，音频 `mean_volume ≈ -19.8 dB`。
  但完整负载下页面仍会在约 78–110 秒报 `MEDIA_ERR_DECODE`，说明**回传方式不是稳定性瓶颈**；
  瓶颈更可能在页面主线程同时解码 + 编码的负载。

## 关键实现与踩坑

1. **不能把编码数据直接 WebSocket/fetch 到本机**
   央视页面是 `https://`，`ws://127.0.0.1`、`ws://localhost`、`ws://[::1]` 和 `http://127.0.0.1`
   都被混合内容策略拦截。`pipeline.ts` 在页面里累积编码数据，由 Bun 每 200 ms 用
   `view.evaluate()` 取一次；`pipeline-stream.ts` 则用 `Bun.WebView` 的 console 回调做实时推送。

2. **不能在播放器初始化前替换 MSE API**
   一旦在页面加载时包装 `MediaSource.prototype.addSourceBuffer` 或在播放前包装
   `SourceBuffer.prototype.appendBuffer`，CCTV 播放器会进入 `MEDIA_ERR_DECODE`，视频无帧。
   必须等 `readyState >= 2` 且已能构造 `VideoFrame` 后，再包装 `SourceBuffer.prototype.appendBuffer`；
   实测这样不会打断播放。

3. **音视频时钟对齐**
   CCTV 播放器会把音频 MSE 缓冲提前约 8 秒。推流端先等视频时间追上第一个捕获到的音频时间，
   再同时启动视频编码；音频样本时间 = `tfdt / 48000 + SourceBuffer.timestampOffset`。
   `mp4-muxer` 用 `firstTimestampBehavior: "offset"`，两条轨各自从 0 开始，
   首帧时间差小于一个 AAC 帧（约 21 ms）。

4. **音频轨要“先播种”**
   `mp4-muxer` 在第一个视频 fragment 落盘时写 `moov`。如果此时还没有任何音频样本，
   音频轨会被整个省略。必须在加入第一块视频之前先加入一个 AAC 样本。

5. **音视频片段交错**
   音频比视频超前 4–8 秒时一次性加入会导致 ffmpeg 报 `Non-monotonic DTS`。
   实现里用 `pending` 按相对时间排队，只把 `视频当前时间 + 1.5 秒` 以内的音频交给 muxer。

6. **编码性能**
   直接 `new VideoFrame(video)` 比 canvas 快；`requestVideoFrameCallback` 在无头 WebView 里
   只有约 10 fps，改用 40 ms 定时器抓帧。即便如此，720p 实际输出约 12–15 fps；
   CCTV-16 的 1080p AV1 解码 + HEVC 编码只有约 4–6 fps。这是本实验最明显的质量限制。

## 限制

- 只在 macOS + `Bun.WebView`（WKWebView）+ 支持 HEVC 硬件编码的机器上验证。
- 只验证了 **无 DRM 的清晰 H.264 / AV1 HLS**；央视返回 `hls_cdrm` 的频道没有验证，预计不可用。
- 输出是 fMP4 HLS，依赖播放端支持 HEVC。Safari/WebKit 原生 HLS 已验证；
  在 Chromium 里用 hls.js + MSE 播放 HEVC 是否可用取决于浏览器/系统解码器，本实验未验证。
- KanAh！播放端拿到的是 `http://127.0.0.1:5432` 的本机地址，只能在这台 Mac 上测试；
  未做局域网分发。
- 启动延迟约 16 秒（等页面稳定 + 等视频追上音频缓冲）。
- 完整负载下页面约 78–112 秒后出现 `MEDIA_ERR_DECODE`（轮询/推送都会）；没有实现自动恢复。
  下一步可以把 `VideoEncoder` 放进 Web Worker 以减轻页面主线程负载，或在错误时自动重载页面并重建 HLS。
- 仅供本地链路验证，不用于重新分发央视内容。

## 文件

- `src/pipeline.ts`：轮询版；打开央视页面、抓帧/编码、截音频、mux、ffmpeg 出 HLS、本地 HTTP 服务。
- `src/pipeline-stream.ts`：console 推送版，页面编码块实时推给 Bun，不做 200 ms 轮询。
- `src/mp4-audio.ts`：最小 fMP4 音频解析器（`moof/traf/tfhd/tfdt/trun` → AAC 样本 + 时间戳）。
- `src/kanah-test.ts`：把实验流注入 KanAh！Web 并验证起播、截图。
- `evidence/`：实测截图。
- `.out/`：运行时的 HLS 输出（已忽略，不提交）。
