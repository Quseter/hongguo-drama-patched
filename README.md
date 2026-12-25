# Hongguo Full（统一版）

> **来源声明**：本仓库（`hongguo-drama-patched`）基于 [jackotom/hongguo-drama](https://github.com/jackotom/hongguo-drama) 修改而来，沿用 GNU General Public License v3.0 授权；详细的上游来源与修改说明见 [`NOTICE`](NOTICE)。

一个核心，两个壳：把原 `hongguo-drama` 的桌面业务核心与 `server/` 的容器化后端合成一个项目。

```
hongguo-full/
  core/native/         ← 原 src/native 全部 86 个业务模块（2.2 MB），新增通道直接复用
  web/                 ← 原 React 渲染层（App.jsx、components、i18n…），未改组件
    src/web-bridge.js  ← 生成物：浏览器里模拟 window.electronAPI
    src/native/        ← 渲染层引用的 2 个浏览器安全模块（ui-language.mjs、quality-options.json）
  bridge/preload.js    ← 原桌面 IPC 契约（232 个方法），gen-bridge 的输入
  server/
    index.cjs          ← HTTP：静态前端 + POST /api/rpc/:channel + GET /api/events(SSE) + GET /api/files/:id + GET /api/stream/:id + /health
    handlers.cjs       ← 通道实现：每个 channel 对应原 main.js 的一个 ipcMain.handle
    queue.cjs          ← 下载/合并队列：认领 SQLite 任务、心跳租约、桌面同形视图、SSE 事件（download-* / merge-*）
    stream.cjs         ← 在线播放会话：直连片源 Range 代理；加密/ByteVC2/HLS 先本地准备并缓存，再按 Range 输出
    history.cjs        ← 播放进度（DATA_DIR/playback.json，续播、观看记录与剧名）
    account.cjs        ← 红果账号控制器（无 Electron）：AES-256-GCM 会话存储、扫码/短信登录、云端历史/收藏/点赞/预约/消息、进度同步、站内导航
    settings.cjs       ← 无头设置存储（DATA_DIR/settings.json，与桌面版同名键）
    storage.cjs/media.cjs/search.cjs ← 沿用原 server/ 的 SQLite 任务库、下载合并管线、搜索管线
  desktop/main.cjs     ← Electron 桌面壳：进程内启动 server/index.cjs（随机 127.0.0.1 端口 + 本地令牌），BrowserWindow 加载同一份 dist-react
  scripts/
    gen-bridge.cjs     ← 从 bridge/preload.js 生成 web/src/web-bridge.js（无需手写映射）
    smoke-web.cjs      ← 无头 Edge/Chrome CDP 冒烟：抓控制台异常、页面文本、截图
    prepare-desktop-media.cjs ← 桌面打包前把 ffmpeg/ffprobe/librempeg staged 到 build/ffmpeg/<platform>-<arch>/
    build-image-tar.cjs ← 无 Docker 引擎也能产出 `docker load` 可用的镜像 tar.gz（拉取基础镜像层 + 组装应用层），并把离线部署包（docker-compose.yml / Caddyfile，默认值全内联）写到 dist/
  build/               ← 打包资源：icon.png、ffmpeg/linux-x64（随仓库）+ ffmpeg/win32-x64（Windows 安装包用）+ 许可证
  Dockerfile / compose.yaml / deploy/Caddyfile ← 容器化：api / worker / caddy(https) 三角色；compose 单文件自带全部默认值，不需要 .env
  deploy/compose.offline.yaml ← 离线部署版 compose 模板（只认本地镜像、无 build、pull_policy: never），由 image:tar 渲染成 dist/docker-compose.yml
  docs/                ← docker.md（Compose 部署）、desktop.md（桌面开发与打包）
  data/                ← 运行时（settings.json、tasks.db、playback.json、stream-cache/ 播放缓存；登录后多出 account.key + account-session.bin + danmaku-client.json）
  downloads/           ← 下载与合并产物（<剧名>_<seriesId>/第NNN集_<taskId>.mp4、合并_<taskId>.mp4）
  dist-react/          ← npm run build:web 产物
  dist/                ← 交付产物（已 gitignore）：hongguo-full-<版本>-linux-amd64.tar.gz（docker load 镜像包）、.sha256、docker-compose.yml、Caddyfile
```

## 工作原理

原渲染层只通过 `window.electronAPI` 访问主进程（`preload.js` 用 `contextBridge` 暴露 232 个方法：197 个 `invoke`、34 个事件订阅、1 个 `send`），组件里没有一处 `require('electron')`。

因此 Web 壳做两件事：

1. `scripts/gen-bridge.cjs` 解析 `bridge/preload.js`，生成同名同参的 `window.electronAPI`：`invoke` → `POST /api/rpc/<channel>`，`onXxx` → `GET /api/events`（SSE），`platform` → `'web'`。
2. 服务端 `handlers.cjs` 按 channel 名注册处理函数，内部调用 `core/native/*`。未实现的 channel 返回 `{success:true, result:null, handled:false}`，页面不会因桌面专属通道崩掉。

鉴权沿用原 server 的 Bearer 令牌模型：32–256 字符 `HONGGUO_TOKEN`，写请求同源校验。首次打开页面会弹出令牌输入框；也支持 `http://host:port/?token=...` 一次写入后自动从地址栏移除。

## 运行（P4：桌面壳 + Docker Compose 打包）

### 浏览器 / Web 壳

```sh
npm install
npm run gen:bridge      # preload 契约变化后重跑
npm run build:web
HONGGUO_TOKEN=<至少32字符> PORT=3000 DATA_DIR=./data DOWNLOAD_DIR=./downloads npm start
# 浏览器打开 http://127.0.0.1:3000
```

### 桌面版（Electron 壳）

```sh
npm run desktop            # = build:web && electron .；进程内启动同一 server，窗口加载 http://127.0.0.1:<随机端口>/?token=<本地令牌>
npm run pack:desktop       # electron-builder --dir，快速验证解包目录 dist/win-unpacked
npm run dist:desktop:win   # Windows：NSIS 安装包 + 便携版 → dist/
npm run dist:desktop:linux # Linux：AppImage（需在 Linux 构建）
```

数据在 `userData/data`（默认 `%APPDATA%\hongguo-full\data`），下载默认到系统「下载」下 `HongguoFull`，令牌持久化在 `<userData>/desktop-token`（0600）；窗口 `contextIsolation + sandbox + 无 nodeIntegration`，弹窗交给系统浏览器、`will-navigate` 仅同源、权限白名单仅全屏与剪贴板。详见 [`docs/desktop.md`](docs/desktop.md)。

### Docker（镜像 tar.gz / Compose）

**离线部署包（`dist/`，不依赖源码）**：`docker-compose.yml` 单文件自带全部默认值（令牌占位、端口、目录、运行用户、缓存上限、域名…，带中文注释，不需要 `.env` / `.env.example`，也没有 `${VAR}` 插值），由 `deploy/compose.offline.yaml` 渲染，只认本地镜像（`pull_policy: never`），与根 `compose.yaml` 的服务/默认配置/卷/加固一致，仅去掉 `build`。

```sh
cd dist
sha256sum -c hongguo-full-0.1.18-linux-amd64.tar.gz.sha256
docker load -i hongguo-full-0.1.18-linux-amd64.tar.gz        # Loaded image: hongguo-full:0.1.18
mkdir -p downloads && sudo chown -R 1000:1000 downloads      # 默认下载目录需 node(1000) 可写
# 编辑 docker-compose.yml：把 x-hongguo-env.HONGGUO_TOKEN 的 CHANGE-ME-… 换成 $(openssl rand -hex 32)
docker compose up -d                                         # 不需要 --build
docker compose --profile worker up -d --scale hongguo-worker=2   # 可选：下载/合并 worker 横向扩展
docker compose --profile https up -d                         # 可选：caddy TLS 反代（依赖同目录 Caddyfile）
```

也可以回到仓库根目录用 `compose.yaml` 起（同样是自含默认值的单文件；镜像标签相同，会直接命中刚导入的本地镜像，无需 `--build`），或从源码构建 `docker compose up -d --build`。

镜像包在无 Docker 引擎的机器上重新生成：`npm run image:tar`（`build:web` + `scripts/build-image-tar.cjs`，默认经 `dockerproxy.net` 拉取 `node:22-bookworm-slim` 的 amd64 各层，本地组装成标准 `docker save` 归档并 gzip；同时重写 `dist/docker-compose.yml`、`dist/Caddyfile`）。

镜像 `linux/amd64`，内含 `/usr/local/bin/{ffmpeg,ffprobe,librempeg}`（官方 v10.2.4 Linux 发行版二进制）；`/data`（SQLite WAL，必须本地卷，默认命名卷 `hongguo-data`，自动 1000:1000）与 `/downloads`（默认 `./downloads`）两个卷；只读根文件系统 + `tmpfs /tmp` + `HOME=/tmp`。详见 [`docs/docker.md`](docs/docker.md)。

下载/合并/在线播放的本地准备都依赖媒体工具（`ffmpeg` / `ffprobe` / `librempeg`，默认找 `/usr/local/bin/*`，可用 `FFMPEG_PATH` / `FFPROBE_PATH` / `LIBREMPEG_PATH` 覆盖）。Windows 开发机没有这套 Linux 二进制，需要本地准备的片源会以“媒体工具执行失败（ENOENT）”失败；Linux / Docker 下指向 `hongguo-drama/build/ffmpeg/linux-x64/`（或镜像内 `/usr/local/bin`）即可完整跑通。

在线播放缓存：`STREAM_DIR`（默认 `DATA_DIR/stream-cache`，服务启动时清空）、`HONGGUO_STREAM_CACHE_MB`（默认 1024，最小 32，按 LRU 淘汰且跳过正在播放的条目）。

账号（P3）：登录态只存在服务端 `DATA_DIR`。`account.key`（32 字节，0600）首次登录时生成，`account-session.bin` 用 AES-256-GCM 加密（格式 `HG1` + iv + tag + 密文），**备份/迁移账号请把这两个文件一起带走**；轮换密钥时删掉两者重新扫码即可。扫码登录（`start-account-login` → 轮询 `poll-account-login`）与手机号短信登录都在浏览器里直接可用；桌面版“使用官网登录”内嵌窗口在 Web 壳不可用（`open-account-web-login` 返回明确提示）。`api` 角色持有账号服务，`worker` 不加载账号。

进程角色（多进程共享同一个 `DATA_DIR` SQLite WAL 任务库，租约防重复认领）：

| `HONGGUO_ROLE` | 行为 |
| --- | --- |
| `all`（默认） | 单进程：HTTP + 下载/合并 worker |
| `api` | 只提供 HTTP/RPC/SSE 与写任务，不执行下载（`autoStart:false`） |
| `worker` | 不监听端口，每 3s 轮询认领任务；日志 `Hongguo worker started` |

无头冒烟（需要本机 Edge/Chrome）：

```sh
node scripts/smoke-web.cjs "http://127.0.0.1:3000/?token=<token>" smoke.png 8000
SMOKE_SEARCH=总裁 node scripts/smoke-web.cjs "http://127.0.0.1:3000/?token=<token>" search.png 8000
SMOKE_NAV=下载管理 node scripts/smoke-web.cjs "http://127.0.0.1:3000/?token=<token>" downloads.png 8000
SMOKE_NAV=红果账号 node scripts/smoke-web.cjs "http://127.0.0.1:3000/?token=<token>" account.png 8000
```

测试：

```sh
npm test        # node --test server/*.test.cjs desktop/*.test.cjs：account（5）+ queue（7）+ rpc（1）+ stream（4）+ desktop（4）= 21 通过
```

## 已实现通道（P3）

| 域 | 通道 | 说明 |
| --- | --- | --- |
| 检索 | `search-series` / `search-series-more` / `search-resolve` / `get-series-episodes` | 红果走 `server/search.cjs`；西饭/河马调各自 native；`get-series-episodes` 现会附带每集的本地下载状态与 `fileUrl` |
| 浏览 | `browse-categories` / `browse-list` | 红果 App 目录 / 官网目录 |
| 解析/入队 | `hongguo-resolve` / `hongguo-download-batch` / `download-single-episode` / `download-following-episodes` | 入队按 `seriesId+vid+quality` 去重；同集不同画质若在队列中会拒绝；已完成但文件丢失的会自动隔离并重排 |
| 下载队列 | `get-download-tasks` / `get-queue-status` / `stop-download` / `retry-task` / `retry-tasks` / `pause-all` / `resume-all` | 任务视图与桌面 `downloadTaskView` 同形（`hongguoInfo`、`pending/downloading/completed/failed/stopped`）；并发取 `settings.max_concurrent`（1–8） |
| 清理/用量 | `delete-task(s)`（支持 `{deleteFiles}`）/ `delete-series-files` / `delete-episode-file` / `delete-all-downloaded` / `get-storage-usage` | 文件删除只作用于任务登记路径（`第NNN集_<taskId>.mp4` / `合并_<taskId>.mp4`），无在途任务才执行 |
| 剧库 | `get-series-list`（`{downloadedOnly}`）/ `remove-series` / `forget-series` / `forget-all-series` / `purge-empty-series` / `rescan-downloads` | 剧库由任务库派生（`series_id`、`series_title`、`cover`、`episodes[].status/taskId`、`completed`） |
| 合并 | `get-ffmpeg-status` / `merge-series`（`compatible`/`require1080`/`deleteSources`）/ `cancel-merge` / `get-merge-tasks` / `delete-merge-task` | 合并任务同存任务库（`type:'merge'`），单次只跑一个；`deleteSources` 在输出落盘并校验完成后才删分集 |
| 文件 | `GET /api/files/:taskId?sig=…`（+ `Range`） | 签名 URL 由 `get-series-episodes` 下发；支持 206 分段，供浏览器 `<video>` 本地播放 |
| 在线播放 | `prepare-online-play` / `promote-online-play` / `release-online-play` / `online-cache-status` / `clear-online-cache` / `get-playback-source-order` / `set-playback-source-order` | 返回 `{url:'/api/stream/<streamId>?sig=…', streaming, codec, playSource, extension, cached, size}`；直连片源走 Range 透传代理，加密 / ByteVC2 / HLS 先在服务端准备成 H.264 MP4 并缓存；`release` 按 `streamId` 或 `requestId` 释放会话并中止在途准备 |
| 播放进度 | `get-playback-position` / `save-playback-position` / `get-series-progress` / `warm-series-progress` / `set-progress-sync` / `get-watch-history` / `remove-watch-history` | `DATA_DIR/playback.json`；`syncOnly` 云同步写入不改本地进度；带 `metadata.syncId`（开启云同步后播放器自动附带）时后台调用 `reportProgress` 上传云端进度并推 `account-progress`；`get-watch-history` 返回 `{success, results:[{series_id, series_title, vid_index, currentTime, updatedAt, …}]}`（剧名取本地记录或任务库） |
| 账号登录 | `get-account-status` / `start-account-login` / `poll-account-login` / `cancel-account-login` / `get-account-login-regions` / `send-account-sms-code` / `login-account-sms` / `verify-account-sms-mfa` / `cancel-account-sms-login` / `logout-account` | 扫码走官网 `/passport/web/*`（纯 Node 请求，返回二维码 data URL）；短信走 App Passport 协议（`phone-login`）；登录成功/过期/退出经 SSE `account-updated` 广播，进度事件 `account-progress`；会话 AES-256-GCM 落盘；`open-account-web-login` 在 Web 壳明确提示不可用 |
| 账号历史 | `get-account-history`（`{refresh}`）/ `delete-account-history`（核对删除结果）/ `upload-local-history`（本机记录转云端条目，需账号 id）/ `play-account-history` | 云端观看记录读写与官方 App 同步；`play-account-history` 用云端分集/时间写入本地进度并发送 `navigate`（`resume:true`） |
| 收藏/点赞/预约 | `get-account-favorites` / `get-account-folder-favorites` / `set-account-favorite` / `move-account-favorite` / `create-account-folder` / `rename-account-folder` / `delete-account-folders` / `get-account-likes` / `set-series-like` / `get-account-reservations` / `set-series-reservation` / `delete-account-reservations` / `play-account-favorite` | 官方云端书架 + 收藏夹增删改；点赞与「我的点赞」；新剧预约与已上线预约；`play-account-favorite` 解析分集后发送 `navigate`（第 1 集） |
| 互动/消息/创作者 | `publish-account-interaction`（评论/弹幕/回复）/ `like-account-interaction` / `delete-account-interaction` / `get-account-message-unread` / `get-account-messages` / `get-creator-profile` / `get-creator-works` / `set-follow-creator` | 发布/点赞/删除本人互动；未读数与消息列表；创作者主页、作品与关注/取关 |
| 弹幕/评论/导航 | `get-episode-comments` / `get-episode-danmaku` / `play-series` | 评论取官网匿名剧评预览；弹幕走官方分时弹幕接口（本机匿名设备标识存 `DATA_DIR/danmaku-client.json`，失败返回人话说明不抛错）；`play-series` 发 `navigate` 事件，浏览器点播/换季/续作统一走这条 |
| 流端点 | `GET /api/stream/:streamId?sig=…`（+ `Range` / `HEAD`） | 签名 URL（HMAC，无需 Authorization，供 `<video src>` 直接使用）；失效/越权 401、会话已释放 404、未就绪 409 |
| 设置/来源/系统 | 同 P0 | — |
| 占位 | 公告、文本导出（`export-danmaku-only` 等）、观看记录追更检查（`refresh-watch-history` / `check-watch-history-item` / `acknowledge-watch-updates`）、投屏、更新、兼容转码（`transcode-for-playback`/`check-compat-cache` 等） | 返回空结构或 `null`，等后续 |

事件经 SSE（`/api/events`）推送：`download-progress`、`download-task-added`、`download-completed`、`download-failed`、`download-stopped`、`download-queue-changed`、`merge-task-added`、`merge-progress`、`merge-completed`、`merge-failed`、`online-play-progress`（`{vid, seriesId, vidIndex, requestId, phase, percent, received, total}`，`phase`：`preparing/downloading/decrypting/transcoding/remuxing/queued/ready`）、`account-progress`（`{syncId, pending, uploading, lastUpload}`）、`account-updated`（`{signedIn}`）、`navigate`（`{page:'player', payload:{seriesId, vidIndex, resume}}`）。

## 已验证（2026-12-23）

- P0：`node --test server/rpc.test.cjs` 1 通过；`vite build` 成功；无头 Edge 首页/搜索三来源（红果/西饭/河马）正常、控制台异常 0。
- P1：`node --test server/queue.test.cjs server/rpc.test.cjs` 8 通过——入队去重与完成事件、失败/重试/停止/全暂停/全恢复、存储用量与删除、合并（含 `require1080` 拒绝、`deleteSources` 清理分集）、API+worker 双实例共享任务库不重复下载、HTTP 全链路（批量下载 RPC → 任务列表 → 签名文件 URL 200/206/401 → 合并 RPC）。
- P2：`node --test server/stream.test.cjs` 4 通过——直连片源代理（签名 URL 200/206/HEAD/401/404、Range、SSE `ready`、缓存命中、按 `requestId` 释放）；本地准备（进度阶段 `downloading/transcoding/ready`、磁盘 Range 与 416、缓存复用与按画质分键、清空后目录为空）；释放中止在途准备、缺片源软失败、非法画质拒绝、加密片源缺工具时报“媒体工具执行失败”；播放进度保存/重启保留/`syncOnly` 不改本地。
- P2 真机冒烟（Windows 开发机）：西饭真实片源 `xifan:fengmang:2366:167518` 经 `prepare-online-play` → `streaming:true`，无头 Edge 内 `<video>` 成功加载（时长 136.362s，可 seek 到 5s），直接请求返回 18.9 MB `video/mp4`（200 / Range 206 / 错签 401 / 释放后 404），页面异常 0；红果真实片源 `7690411695105133592` 需本地准备，已走到解密/转码步骤并在本机缺 `ffmpeg` 处报“媒体工具执行失败（ENOENT）”（预期）。
- P3：`node --test server/account.test.cjs` 5 通过（用注入的假 `webRequest`/`accountRequest`/`seriesDetail` 跑全链路，无外网）——会话存储 AES-256-GCM 往返/篡改拒绝/跨目录不可解；未登录状态与登录区号回退、官网登录提示、未登录时收藏/消息/历史/点赞的降级形状、短信参数校验；扫码登录 `get_qrcode → pending → confirmed → profile`、加密会话文件不含明文、云历史拉取、`set-progress-sync`（错误账号拒绝）、`syncOnly` 进度上报（POST `read_progress/upload` + `read_history/update`，SSE `account-progress.lastUpload`，不写本地）、本地进度与 `get-watch-history` 投影、`upload-local-history` 上传 1 条、`delete-account-history` 写 `is_delete:true` 并核对 `deletedIds`、退出清理文件并广播；`play-account-favorite` / `play-account-history`（写回本地续播位置）/ `play-series` 的 `navigate` 事件与非法编号拒绝、`remove-watch-history`；重启后凭 `account.key` 解密恢复登录态并后台复核。`npm test` 共 17 通过。
- P3 真机冒烟（Windows 开发机）：无头 Edge 打开「红果账号」页零异常零控制台错误，未登录提示“请先登录红果账号查看 APP 观看记录。”；对真实官网调用 `start-account-login` 成功拿到二维码（data URL 约 29 KB，`expiresIn` 60）。未验证：真实账号扫码确认/短信登录后的云端接口读写（无可用测试账号，协议层与既有单元测试 `account-session.test.cjs` 一致）。
- P1 真机冒烟（Windows 开发机）：真实解析 `7690406030894713881`（109 集）→ 批量入队 2 集 → 队列 `active:2` → 进度推进到 74/39 → 因本机无 `/usr/local/bin/ffprobe` 以“媒体工具执行失败（ENOENT）”失败（预期，Linux 有工具即可完成）；无头 Edge 打开「下载管理」渲染 3 条已完成 + 2 条失败任务、剧库合并下拉、空异常；`HONGGUO_ROLE=worker` 常驻不监听端口，`HONGGUO_ROLE=api` 正常监听并返回 `/health`。
- P4（桌面壳 + 打包）：`node --test desktop/desktop.test.cjs` 4 通过（注入假 Electron、真实启动内嵌服务）：令牌持久化与损坏重建、媒体工具目录解析（打包 `resources/bin`、开发 `build/ffmpeg/<platform>-<arch>`、无则 null）、`launch()` 加载 `http://127.0.0.1:<端口>/?token=<令牌>`、`/health` 与 `get-app-info` RPC、弹窗外链交给系统浏览器且非 http(s) 丢弃、同源导航放行/跨源拦截、权限白名单（全屏/剪贴板通过，摄像头/定位拒绝）、窗口状态落盘、关闭后端口拒绝连接、第二实例直接退出。`npm test` 共 21 通过。`npm run build:web` 成功；`npm run dist:desktop:win` 产出 `dist/hongguo-full-0.1.0-win-x64.exe`（NSIS 安装包 150 MB）、`hongguo-full-0.1.0-win-x64-便携版.exe`（150 MB）与 `dist/win-unpacked`（515 MB，`resources/bin/{ffmpeg.exe,ffprobe.exe}`、`app.asar` 8.5 MB）。
- P4 真机（Windows 开发机，`ELECTRON_RUN_AS_NODE` 需取消才以 GUI 启动）：开发态 `electron .` 启动日志 `Hongguo Full desktop shell: http://127.0.0.1:55456`，CDP 检查标题“红果短剧”、`window.electronAPI` 234 个方法、首页真实片单渲染、控制台错误/异常 0、截图正常；打包态运行 `dist/win-unpacked/红果短剧统一版.exe` 同样零异常，`get-ffmpeg-status` 解析到 `resources/bin/ffmpeg.exe` 与 `ffprobe.exe`（`available:true`），经 RPC 入队真实剧 `7690406030894713881` 第 1 集 → 下载 9.7 MB MP4 完成（ffprobe 校验 + ffmpeg 解码检查），`merge-series` 以“统一视频编码”完成并产出 `合并_<id>.mp4` 17.2 MB。Windows 媒体工具来源：`@ffmpeg-installer/win32-x64@4.1.0`（ffmpeg N-92722）+ `@ffprobe-installer/win32-x64@5.1.0`；缺可选 `librempeg.exe`（仅 ByteVC2 转码）。未验证：NSIS 安装向导未实际点击安装；本机无 Docker 引擎，`Dockerfile` 未实际构建；Linux AppImage 与 macOS 目标未构建。
- Docker 离线镜像包（`docker load` 用，无需 Docker 引擎组装）：`dist/hongguo-full-0.1.0-linux-amd64.tar.gz`（104.1 MB，sha256 `fe14f2bcfb7033db838a51854d1b55c2b33a7921547632607d9075699f110840`，镜像 ID `sha256:e4fff40a33ee3cd512c82d379ea83280c264863f26455237d299d62fc4a3b7be`，标签 `hongguo-full:0.1.0`）。`scripts/build-image-tar.cjs` 经 `dockerproxy.net` 拉取 `node:22-bookworm-slim@sha256:3f85f6ebae3420802287ac84c5d8f12390b5b594d1348c23940151ea59a2e3e6`（linux/amd64，Node 22.24.0）的 5 个基础层，再本地组装标准 `docker save` 归档：6 层 `diff_id` 逐一与 config 核对通过、config 文件摘要匹配、`manifest.json`/`repositories` 完整；应用层 653 个条目（535 文件：`dist-react`、`server/`、`core/native/`、`axios` 生产依赖 27 包、`ffmpeg/ffprobe/librempeg` 均为 ELF x86-64 且 0755、许可证；`/data` 与 `/downloads` 属主 1000:1000）。把应用层解包后直接 `node server/index.cjs` 冒烟：`/health` 返回 `{status:"ok",version:"0.1.0",role:"all"}`、首页与 `/assets/*.js` 200、`get-app-info` 正常、HEALTHCHECK 命令退出码 0。未验证：开发机没有 Docker 引擎，`docker load -i` 与容器实际启动未在 Docker 上执行（归档格式按 docker save v1.2 规范逐项校验）。
- Docker 离线部署包：`dist/docker-compose.yml`（单文件自带全部默认值、无 `${VAR}` 插值与 `{{VERSION}}` 残留、无 `build`、`pull_policy: never`、`image: hongguo-full:0.1.0`）与 `compose.yaml`（保留 `build`）一起通过 YAML 解析与结构断言：三服务与锚点 `x-hongguo` / `x-hongguo-env` 正确展开，api 与 worker 共用同一 `HONGGUO_TOKEN`（42 字符占位值满足服务端 32–256/无空白校验）与 `HOME=/tmp`，worker 不暴露端口、不带缓存变量；两侧镜像标签/端口 `127.0.0.1:3000:3000`/卷 `hongguo-data:/data` + `./downloads:/downloads`/安全加固一致；`.env` 与 `.env.example` 已移除（并入 compose 默认值）。未在真实 Docker 上跑 `docker compose config` / `up`。

## 路线图

- ~~**P1 下载/合并**~~：已完成。
- ~~**P2 在线播放**~~：已完成（直连代理 + 加密/ByteVC2/HLS 本地准备 + 缓存 + 进度事件 + 播放进度续播）。未做：兼容转码（`transcode-for-playback`/`check-compat-cache` 仍回退 `null`）、HLS 分片代理（HLS 源改为 `remuxHls` 落盘后再播放，未在真机验证）。
- ~~**P3 账号与互动**~~：已完成（扫码/短信登录、AES-256-GCM 会话、云历史/收藏/点赞/预约/互动/消息/创作者、进度同步、本机历史上传、弹幕/评论、`play-series` 导航）。未做：Web 内嵌官网登录窗口（用扫码/短信替代）、观看记录追更检查（`refresh-watch-history` 等，属 `history-service` 的定时检查与续作检索）、弹幕文本导出文件。
- ~~**P4 桌面壳与打包**~~：已完成（`desktop/main.cjs` 复用同一 `web/` + `core/` + `server/`，Windows NSIS 安装包/便携版实测可下载与合并；`Dockerfile` + `compose.yaml` 的 api / worker / caddy(https) 角色 + `deploy/Caddyfile` + `docs/docker.md`、`docs/desktop.md`（compose 单文件自带全部默认值，已合并 `.env.example`）；`scripts/build-image-tar.cjs` 产出 `docker load` 可用的 `dist/hongguo-full-0.1.0-linux-amd64.tar.gz`）。未做：在真实 Docker 引擎上 `docker load` + 容器启动验证（开发机无 Docker；Dockerfile 源码构建同样未跑）、Linux AppImage / macOS 构建、Docker 内的 Linux SDK helper 打包（容器默认回退）、Windows `librempeg.exe`。

## 与上游的关系

代码来自 `hongguo-drama` 10.2.4（GPL-3.0），本目录独立演进；上游更新需手工比对 `core/native` 与 `web/src`。
