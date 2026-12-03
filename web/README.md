# KanAh！Web

使用 Bun 运行的电视版界面。流媒体与音乐共用全屏画布。选集在左侧居中，
标题在右下角。播放时闲置 4 秒收起流媒体控件。音乐页用封面铺满画面，
左侧随进度显示歌词。

## 启动

需要 Bun 1.4.4 或更新版本。在仓库根目录执行以下命令。

```sh
cd web
bun install --frozen-lockfile
bun start
```

打开 [本机播放器](http://127.0.0.1:5217/)。
Bun 监听本机回环地址。开发时可运行 `bun run dev`，使用 `KANAH_PORT` 指定端口。

## 操作

| 按键或操作 | 用途 |
| --- | --- |
| `M`、`⌘K`、`Ctrl+K` 或右键 | 打开电视菜单，切换设置、流媒体、音乐。流媒体和音乐页可在菜单内搜索。 |
| `↑`、`↓` | 呼出选集，移动焦点。音乐页可浏览歌词。 |
| `Enter` | 确认选集。当前选集可播放或暂停。音乐页可跳到已选歌词。 |
| 空格、点击画面 | 播放或暂停。 |
| `←`、`→` | 流媒体和音乐快退或快进 10 秒。 |
| `Esc` | 收起菜单或控件。 |
| `L` | 在流媒体页打开「播放线路与来源」。 |
| 长按确认或 `C` | 缓存所选剧集或正在播放的歌曲。 |

## 内置来源

- **流媒体**内置 Android TV 使用的[西瓜资源站](https://xgzy8.tv/api.php/provide/vod/from/xiguam3u8/at/json/)。首次进入直接加载片库并准备可用剧集的首帧。搜索、继续观看、选集和连播都在电视式界面中处理。设置仍可添加 MacCMS、TVBox type 1、HLS 或 MP4 来源。
- **音乐**默认使用 Android TV 的 GD 音乐台接口，搜索网易云目录并读取播放地址、封面、歌词与翻译。Bun 在 macOS 上通过系统 WebKit 读取默认接口，音频由页面播放器播放。浏览器需要一次交互时，点「播放音乐」或按空格。需要使用指定的 GD 兼容入口时，可在启动前设置 `KANAH_MUSIC_API`。服务用量及可用性由上游决定。[GD 音乐台开发者说明](https://www.bilibili.com/opus/998560809508405289)

## 续播与缓存

浏览器保存来源、当前页面、播放进度和最近的暂停视频帧。缓存媒体由 Bun 写入
`web/.media-cache/`，可通过 `KANAH_CACHE_DIR` 修改。设置中的「缓存管理」可播放
或删除已保存项目。单项最多 2 GiB。有限 HLS 点播缓存一个画质版本及关联资源。

## 验证

在 `web/` 内运行 `bun run check`、`bun test` 和 `bun run build`。
用 `bun start` 运行包含来源接口和播放器的完整应用。

## HTTPS 托管

反向代理需透传原始 Host。设置 `KANAH_PUBLIC_ORIGIN=https://kanah.niuberber.com` 后，
服务监听容器网络接口，API 校验配置的域名及 HTTPS 来源，媒体请求及跳转仅可访问公网地址。
通过 `KANAH_PORT` 指定容器端口。公网模式关闭服务器共享媒体缓存，浏览器仍保存自身设置和播放进度。

### 影视客户端直连

目录和选集通过看啊 API 加载。无需自定义请求头的 HTTPS 视频默认由浏览器直接请求。
HTTP 来源和需要自定义请求头的来源仍走服务端中继。

### 容器音乐请求

Debian 托管镜像安装 `python3-gi gir1.2-webkit2-4.1 xvfb xauth dbus-x11` 后，
设置 `KANAH_GD_WEBKITGTK=1`，默认 GD 查询走容器内的 WebKitGTK。
自定义 `KANAH_MUSIC_API` 仍按该来源配置请求。
