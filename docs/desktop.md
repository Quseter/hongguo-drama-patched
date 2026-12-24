# 桌面版（Electron 壳，hongguo-full）

桌面版复用同一套 `server/` + `core/native/` + `dist-react/`，只是把浏览器换成 Electron 窗口；**没有第二套 IPC 实现**：

```
desktop/main.cjs
  ├─ 单实例锁 → 生成/读取本地令牌（<userData>/desktop-token，64 位十六进制，0600）
  ├─ 在进程内 createApp({ token, dataRoot, downloadRoot, role:'all' })  （server/index.cjs）
  ├─ 监听 127.0.0.1 的随机空闲端口
  └─ BrowserWindow 加载 http://127.0.0.1:<port>/?token=<令牌>
        （contextIsolation + sandbox + 无 nodeIntegration + 无 preload）
```

页面里的 `window.electronAPI` 仍由 `web/src/web-bridge.js` 提供（RPC → `/api/rpc/*`，事件 → SSE `/api/events`），和浏览器版完全相同；`get-app-info.platform` 返回 `'web'`。

## 运行（开发）

```sh
npm install              # 会下载 Electron 44.11.5 运行时（约 110 MB，首次较慢）
npm run desktop          # = npm run build:web && electron .
npm run desktop:dev      # 跳过前端构建，直接 electron .
```

- 数据目录：`DATA_DIR`（默认 `<userData>/data`；Windows 通常是 `%APPDATA%\hongguo-full\data`，macOS `~/Library/Application Support/hongguo-full/data`，Linux `~/.config/hongguo-full/data`）。其中 `tasks.db`、`settings.json`、`playback.json`、`account.key`、`account-session.bin`、`stream-cache/` 与 Web 版一致。
- 下载目录：`HONGGUO_DOWNLOAD_DIR`（默认系统「下载」目录下的 `HongguoFull`）。
- 访问令牌：`HONGGUO_TOKEN` 环境变量（32–256 字符）可覆盖；否则自动生成/复用 `<userData>/desktop-token`。窗口加载 URL 带一次 `?token=`，web-bridge 读取后写入 localStorage 并从地址栏移除。
- 媒体工具（`ffmpeg` / `ffprobe` / `librempeg`）解析顺序：`FFMPEG_PATH` 等环境变量 → 打包后 `<resources>/bin` → 开发态 `build/ffmpeg/<platform>-<arch>` → `build/ffmpeg`。大体积二进制不随源码仓库分发，开发/打包前先在本地准备 `build/ffmpeg/<platform>-<arch>/`（许可证文本已在仓库内）：
  ```sh
  # 复用上游 hongguo-drama 的 build/ffmpeg/ffmpeg.exe、ffprobe.exe、librempeg.exe：
  HONGGUO_MEDIA_DIR=/path/to/hongguo-drama/build/ffmpeg npm run prepare:desktop
  # 或直接把三个 exe 放进 build/ffmpeg/win32-x64/
  ```
  `prepare-desktop-media.cjs` 把二进制与许可证 staged 到 `build/ffmpeg/<platform>-<arch>/`；缺 `librempeg` 只会让 ByteVC2 片源的解码转换失败。
  Linux 可复用官方 v10.2.4 Linux AppImage 里的 `ffmpeg` / `ffprobe` / `librempeg` 放到 `build/ffmpeg/linux-x64/`；Docker 镜像构建时会自动装入 `/usr/local/bin`。Windows 可用 npm `@ffmpeg-installer/win32-x64@4.1.0` 与 `@ffprobe-installer/win32-x64@5.1.0` 的 exe，网络可达 GitHub 时建议换成上游固定的 ffmpeg 7.1（`hongguo-drama/scripts/setup-ffmpeg.js` 下载）并把自编的 `librempeg.exe` 放进来。

## 打包

```sh
npm run pack:desktop         # electron-builder --dir：只生成解包目录 dist/win-unpacked 等，最快，用于验证
npm run dist:desktop:win     # Windows：NSIS 安装包 + 便携版（x64）
npm run dist:desktop:linux   # Linux：AppImage（x64）
npm run dist:desktop         # 当前平台全部目标（build.target）
```

- `electron-builder` 配置在 `package.json` 的 `build` 字段：`asar: true`，只打进运行时需要的 `desktop/main.cjs`、`server/`（去掉 `*.test.cjs`）、`core/native/`（去掉测试与 fixtures）、`dist-react/`、`package.json`；`react`/`@libmedia/avplayer`/`anime4k-webgpu` 已由 Vite 打进 `dist-react/`，所以它们是 `devDependencies`，运行时依赖只剩 `axios`。
- 媒体工具经 `extraResources` 放到 `<resources>/bin`（Windows 取 `build/ffmpeg/win32-${arch}`，Linux `build/ffmpeg/linux-${arch}`，macOS `build/ffmpeg/darwin-${arch}`），许可证一并放入，许可证文本也在 `resources` 根（`LICENSE.txt`、`NOTICE.txt`、`THIRD-PARTY-NOTICES.md`）。
- 产物输出到 `dist/`：
  - `hongguo-full-0.1.0-win-x64.exe`（安装包）、`hongguo-full-0.1.0-win-x64-便携版.exe`
  - `hongguo-full-0.1.0-linux-x64.AppImage`（executableName `hongguo-full`）
  - `hongguo-full-0.1.0-mac-<arch>.dmg/.zip`（仅配置，未验证）
- 打包前置由 `npm run build:web` 与 `prepare-desktop-media.cjs` 自动完成。`electron-builder` 首次运行会从 GitHub 下载 `winCodeSign`/`nsis` 等工具到本机缓存，需要网络；Linux 上打 Windows 包还需要 wine。若代码签名/下载受阻，可加 `--dir` 先验证解包目录。国内网络可临时换镜像：
  ```sh
  ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ ELECTRON_CUSTOM_DIR='{{ version }}' \
  ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/ \
  npm run dist:desktop:win
  ```
  同样，`npm install` 卡在 Electron 二进制下载时，可用 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ ELECTRON_CUSTOM_DIR='{{ version }}' npm install`，或事后单独执行 `node node_modules/electron/install.js`（带同样环境变量）。
- 产物里 `app.asar` 内的 `server/` 会被 `fs.createReadStream` 读取（Electron 对 asar 透明），写入只发生在 `userData` 与下载目录；ffmpeg 在 asar 外（`<resources>/bin`），由子进程直接执行。

## 安全边界

- `BrowserWindow`：`contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`、`webSecurity: true`、无 preload；页面只能通过本地 HTTP 令牌接口访问服务。
- 服务只监听 `127.0.0.1`，端口每次启动随机分配。
- 弹窗一律拦截：`http(s)` 链交给系统浏览器（`shell.openExternal`），其他协议丢弃；`will-navigate` 只允许同源导航。
- 权限白名单仅 `fullscreen`、`clipboard-sanitized-write`、`clipboard-write`，其余（摄像头、定位、通知、麦克风等）全部拒绝。
- 窗口大小/位置写入 `<userData>/window-state.json`；退出时 `before-quit` 先 `serverApp.close()`（等待队列收尾、关闭 SSE、关闭 SQLite）。

## 与 Web 壳/桌面原版的差异

- 「使用官网登录」内嵌窗口（`open-account-web-login`）在统一壳里不可用，返回提示；用扫码登录或手机号短信登录替代。
- 自动更新未接入（`get-app-update-state` 恒为 `idle`）。
- 桌面原版的 `main.js` 141 个 `ipcMain` 通道不再使用；所有功能走 `server/handlers.cjs` 的 HTTP 通道表（Web 壳与桌面壳共用）。
- 测试：`desktop/desktop.test.cjs` 用注入的假 Electron 跑真实 `launch()`（真实启动嵌入服务、校验 `/health`、`/api/rpc/get-app-info`、URL 令牌、弹窗/导航/权限策略、窗口状态落盘、关闭后端口拒绝连接、第二实例直接退出），无需安装 Electron 二进制即可在 CI 运行。

## 已验证（2026-12-23，Windows 11 开发机）

- `node --test desktop/desktop.test.cjs` 4 通过（见上）。
- `npm run dist:desktop:win`：产出 `dist/win-unpacked`（515 MB）、`hongguo-full-0.1.0-win-x64.exe`（NSIS，150 MB）、`hongguo-full-0.1.0-win-x64-便携版.exe`（150 MB）。国内网络用上面两行镜像环境变量可在约 1 分钟内完成（NSIS 与 7zip 工具从 npmmirror 下载）。
- 开发态 `electron .`：`Hongguo Full desktop shell: http://127.0.0.1:55456`；CDP 检查页面标题“红果短剧”、`window.electronAPI` 234 个方法、首页真实片单渲染、控制台错误 0、页面异常 0。
- 打包态运行 `dist/win-unpacked/红果短剧统一版.exe`：页面零异常；`getFfmpegStatus()` 返回 `resources/bin/ffmpeg.exe` 与 `resources/bin/ffprobe.exe`（`available:true`）；经 RPC 入队真实剧集 `7690406030894713881` 第 1 集，下载 9.7 MB MP4 完成（ffprobe 校验 + ffmpeg 解码检查）；`merge-series` 以“统一视频编码”完成，产出 17.2 MB `合并_<id>.mp4`。
- 注意：若在 IDE/终端里环境变量带了 `ELECTRON_RUN_AS_NODE=1`，Electron 会退化成纯 Node 运行（只打印一行提示）；用 `env -u ELECTRON_RUN_AS_NODE` 或取消该变量后再启动。`desktop/main.cjs` 以此判断并给出中文提示，不会静默失败。

## 未验证项

- NSIS 安装向导、开始菜单/桌面快捷方式、卸载流程未实际点击安装（解包目录运行已验证）。
- macOS 目标（dmg/zip、`darwin-${arch}` 媒体工具）仅配置，未在 macOS 上构建。
- Linux AppImage 需在 Linux 或带 FUSE 的环境构建/运行；未在 Linux 上实测。
- 实际安装包的代码签名、NSIS 多语言文案未定制；未配置自动更新。
- Windows `librempeg.exe` 缺失（ByteVC2 片源解码转换不可用），Windows 的 ffmpeg 为 2018 快照、ffprobe 为 2023 essentials（来自 npm 安装包，见上）；建议有网络时替换为上游固定版本。
