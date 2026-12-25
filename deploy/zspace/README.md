# 极空间（ZOS / x86 NAS）部署说明 —— 红果短剧统一版 hongguo-full 0.1.14

## 目录约定

| 用途 | NAS 路径（文件管理里看到的位置） | 说明 |
| --- | --- | --- |
| 镜像包 | `/nvme17/my/data/docker compose/hongguo-full-0.1.14-linux-amd64.tar.gz` | 与已有的 moviepilot、hongguo-web 镜像包放一起 |
| 项目文件 | `/nvme17/my/data/appData/hongguo-full/docker-compose.yml` | 极空间「Docker → 项目」以项目名建目录 |
| 数据 | 项目目录下 `./data`（`/nvme17/my/data/appData/hongguo-full/data`） | tasks.db、settings.json、playback.json、account.key、播放缓存 |
| 日志 | 项目目录下 `./data/logs/app.log`（`/nvme17/my/data/appData/hongguo-full/data/logs`） | 0.1.1 起持续落盘，单文件 5 MB，保留 `app.log.1`~`app.log.4` |
| 下载/成片 | `📡 红果短剧`（宿主机 `/tmp/zfsv3/sata13/13914465863/data/🏛️ 媒体库/📡 红果短剧`，容器内 `/downloads`） | 极影视自动扫描 |
| 截图 | 下载目录下 `screenshots/` | 播放器「高清截图」保存位置 |

## 部署步骤（极空间客户端 / 网页端）

1. **导入镜像**：Docker → 镜像 → 导入（本地镜像文件）→ 选 `docker compose/hongguo-full-0.1.14-linux-amd64.tar.gz` → 等待解析完成。
   导入后镜像列表应出现 `hongguo-full`，标签 `0.1.14`（大小约 250 MB）。
2. **新建项目**：Docker → 项目 → 新建 → 项目名 `hongguo-full` → 把 `deploy/zspace/docker-compose.yml` 的全部内容粘进去 → 部署。
   - 若界面支持「选择目录 / 导入 compose 文件」，直接选 `/nvme17/my/data/appData/hongguo-full`。
   - 若此前已建过 `hongguo-full` 项目：把 compose 里的 `image:` 改成 `hongguo-full:0.1.14`，删掉 `HONGGUO_TOKEN` 那一行（或按注释重新填），重新部署。
3. **访问**：`http://<NAS-IP>:3003/`
   - 本机 NAS IP 为 `192.168.31.207`（可在 系统设置 → 网络 查看）。
   - 0.1.1 起默认不启用访问令牌，打开即可使用。**任何能访问 3003 端口的设备都能操作**，仅建议在可信局域网使用；需要门禁时在 compose 里取消 `HONGGUO_TOKEN` 注释并填 32~256 位随机串（`openssl rand -hex 32`），然后重新部署，访问时用 `?token=<该令牌>` 首次进入。
4. **验证**：浏览器打开后能出 Web 界面即成功；或 `curl http://192.168.31.207:3003/health`。
5. **查看日志**：极空间文件管理打开 `docker compose/../appData/hongguo-full/data/logs/app.log`，或 Docker → 项目 → 日志。
6. **升级**：导入新版本 tar.gz → 改 compose 里的 `image:` 标签与镜像包文件名 → 重新部署即可，`./data`（含日志）与下载目录保留。

## 端口

- 容器内 `3000`，宿主机 `3003`。3000 被 MoviePilot 占用、8000 被 hongguo-web 占用、3002 被 hongguo-drama 占用，所以取 3003；如冲突改 `ports` 左侧数字。
- 不开 HTTPS / 不加 Caddy：极空间 80/443 被系统占用，局域网内用 HTTP 即可。

## 与通用离线 compose 的差异（都是为极空间改的）

| 项 | 通用版 `dist/docker-compose.yml` | 极空间版 `deploy/zspace/docker-compose.yml` |
| --- | --- | --- |
| 入口 | 仅 `127.0.0.1:3000` | `3003:3000`（0.0.0.0） |
| `/data` | 命名卷 `hongguo-data` | 相对目录 `./data`（极空间网页编排不支持命名卷） |
| 运行用户 | `1000:1000` | `0:0`（极空间新建目录属主 root，否则 `./data` 不可写） |
| 访问令牌 | 必填 `HONGGUO_TOKEN` | 默认留空（关闭令牌），可按注释启用 |
| Caddy | profile `https` 可选 | 无 |
| YAML 写法 | 锚点 + 行内列表 | 全部展开、块列表，避免网页粘贴被改写 |

其余安全项保持一致：`read_only` 根文件系统、`/tmp` tmpfs、`cap_drop: [ALL]`、`no-new-privileges`、`init`、`stop_grace_period: 45s`。

## 0.1.14 修复（播放选 1080p 报「本集取源失败 / App 播放接口返回空响应」）

- 原因：上游 App 播放接口升级了 V5 签名校验，旧版 `playback-v5.js` 的 Medusa 信封（默认 field21=377、缺少设备 Token/计数器/新字段）被接口以 HTTP 200 空响应拒绝，导致 App 与 App 多节点竞速两条来源都拿不到片源；固定清晰度（1080p/720p 等）又不允许降级到官网公开片源，于是报取源失败。
- 修复：同步上游 V5 签名（默认 field21=369，新增设备 Token、浮点字段、计数器与环境字段；`app-source.js` 的 preload / detail / race 请求不再强制 field21=312），保留显式 field21 覆盖能力；`playback-v5.test.cjs` 同步断言。
- 实测：1080p 走 App 约 0.8s 返回 HEVC 1080p，竞速取源约 0.5s；`npm test` 40 项通过。

## 0.1.13 新增（下载任务按剧集合集展示）

- 下载管理「下载任务」页改为按剧集（合集）展示：每部剧一行，显示剧名、已下载 N / M 集、汇总状态与进度条；点击行或右侧箭头可展开查看每一集的状态、进度与停止/重试/打开文件夹/删除操作。
- 合集行支持整部剧勾选（半选状态提示）、「重试失败」与「移除」（确认时可选择同时删除本地文件）；分页改为每页 50 部剧，顶部显示「共 N 部 · 共 M 集 · 当前 a-b 部」。
- 渲染行数从每集一行降为每剧一行（进度刷新时不再重绘上千行），打开更快；新增 UI 回归用例；`npm test` 40 项通过。

## 0.1.12 修复（打开下载管理加载下载任务很慢）

- 原因：下载管理打开时会同时请求红果剧集库（`get-series-list`）；服务端 `seriesList()` 对每一集已完成分集在请求线程里用 `fs.lstatSync` 逐个检查文件（极空间 NAS/FUSE 挂载上大量小文件 stat 很慢），把 Node 事件循环卡住，连同 `get-download-tasks` 等 RPC 一起排队，页面要等很久才跳出任务。
- 修复：`seriesList()` 与 `storageUsage()` 改为异步、并发 8 的 `fs.promises.lstat`，并加 15 秒文件状态缓存（按任务 id + updatedAt），不再阻塞事件循环；下载管理打开时不再预请求剧集库，只有点「合并整部剧（多选）」时才加载。
- 新增慢存储回归测试（文件 stat 被挂起时 `listTasks()` 仍立即返回）；`npm test` 40 项通过。

## 0.1.11 新增（播放器旋转横屏）

- 播放器控制栏新增「旋转横屏」按钮（手机/触屏设备显示）：点击后自动进入全屏并锁定横屏（Screen Orientation API），iPhone Safari 等不支持锁定的浏览器回退为全屏覆盖层 + CSS 旋转 90°；再点一次退出并恢复竖屏。
- 支持自动旋转的手机：横屏观看时随物理方向自动取消旋转、保持画面正向；退出全屏（返回键）也会自动退出横屏。i18n（en / zh-TW）与 UI 回归测试同步更新。

## 0.1.10 修复（搜索只显示 1 部，桌面版却有十几部）

- 原因：Web/极空间没有 Electron 浏览器窗口，无法走桌面版依赖签名页面（msToken/a_bogus）的官网搜索接口，只能走红果 App 搜索；App 搜索把同一部剧的多季放在「系列剧」卡片里（不再作为独立结果返回），而此前服务端只解析了普通视频卡片，所以搜「从欺骗神明开始」只显示 1 部主剧，桌面版官网搜索则会返回第 1~13 季共 12 部。
- 修复：`hongguo-app-search.js` 现在会解析 App 搜索返回的「系列剧 / 其他版本」卡片（分季条目、评分、热度、简介）；`server/search.cjs` 对多季剧按季号继续探测缺失的后续季（并发 4，允许短缺口，连续 3 季未命中即停止），结果并入同一列表。实测搜「从欺骗神明开始」返回 13 部标题匹配（第 1~13 季）+ 2 部其他版本，约 6 秒。
- 新增 `server/search.test.cjs` 覆盖卡片解析与分季探测；`npm test` 39 项通过。

## 0.1.9 修复（合并后画质变差）

- 合并时不再忽略所选模式：`快速合并 / 智能快速合并 / 高质量分辨率合并` 现在按「无损拼接」处理同编码分集（HEVC 片源也不会被强制重编码成 H.264），只有 `兼容合并（H.264）` 才转码。
- 需要转码时画质明显提高：软件编码从 `veryfast + 固定码率` 改为 `CRF 18` 质量模式，码率估算上调（H.264 目标码率提升，音频 96k → 128k）；纯 H.264/AAC 分集即使经过兼容合并也基本无损。
- 如果分集本身是 ByteVC2 片源，它在下载阶段就已被转为 H.264（有损），合并不再二次压缩也回不到官方原画，需重新下载或改用原片源。

## 0.1.8 修复（批量提交下载报「请求过大」）

- 批量提交下载不再报「提交下载异常: 请求过大」：RPC 请求体上限由 256 KB 提高到 16 MB（超限仍拒绝并返回 413），前端提交时只带队列需要的分集字段，长剧几十上百集也能一次提交。

## 0.1.7 新增（合并时生成合集版海报 + season.nfo）

- 合并完成时在 `合集版/<剧名>/` 生成 `poster.jpg` 与 `season.nfo`（与合并后的 mp4 同目录）。
- 海报使用**第 1 季海报**；`season.nfo` 为 `<season>` 结构：`title` 是剧名（不带第 N 季）、`plot`、`status`、`premiered`、`year`、`genre`×N、`thumb`、`uniqueid type="hongguo"`。
- 第 1 季海报还没生成时会先补生成第 1 季的分集海报/season.nfo 再写合集；之后第 1 季海报变化会自动同步到 `合集版` 的 `poster.jpg` 与 `season.nfo` 的 `thumb`。
- 0.1.6 及更早版本已合并的剧集，升级后首次启动会后台补生成 `合集版/<剧名>/poster.jpg + season.nfo`；`HONGGUO_NFO=0` 可关闭。

## 0.1.6 新增（海报 + tvshow.nfo / season.nfo）

- 下载时在 `分集版/<剧名>/` 生成 `poster.jpg` 与 `tvshow.nfo`，在 `分集版/<剧名>/<剧名> 第NN季/` 生成 `poster.jpg` 与 `season.nfo`。
- 剧名目录海报优先使用**第 1 季**的海报：先下载第 2 季时先用当季海报占位，等第 1 季生成后自动替换为第 1 季海报；每季目录海报用当季封面。
- NFO 数据取自官网公开详情（剧情简介、标签→genre、上线日期→premiered/releasedate/year、完结状态、封面）；官网取不到时仍用标题/封面/简介兜底生成。
- 老版本已下载的剧集首次启动会后台补生成海报与 NFO（`HONGGUO_NFO=0` 可关闭）。

## 0.1.5 新增（下载确认 + 本地化命名 + 在线播放修复）

- **下载确认页**：点击下载（浏览页、搜索页、沉浸页、播放器的下载/下载后续/下载缺失）先弹出确认页，可编辑「剧集名称（不带季号）」「剧集季号」「剧集偏移量」；默认从识别到的标题解析季号（支持 `第N季`/中文数字/`Season N`），无季号默认第 1 季，偏移量默认 0；实时预览保存路径。
- **保存路径不再含任何任务/剧集 ID**：
  - 分集：`分集版/<剧名>/<剧名> 第NN季/<剧名>SNNENN.mp4`，E 序号按「最大集号」位数前补 0（至少 2 位）；
  - 合并：`合集版/<剧名>/<剧名>S01ENN.mp4`（ENN = 该合并任务的季号）。
  - 旧 0.1.x 布局（`<剧名>_<剧集id>/第001集_<任务id>.mp4`、`合并_<id>.mp4`）会在首次启动自动迁移到新路径，无需重新下载。
- 合并输出为固定命名，重新合并会先成功生成新文件再替换旧合并文件，失败自动恢复旧文件。
- **在线播放修复**：`video.currentSrc`（绝对 URL）与相对 `src` 比较永远不相等，导致 `loadedmetadata` 提前返回、播放事件把视频立刻暂停（画面停在首帧、点播放无反应）；改为 URL 归一化比较后恢复正常。

## 0.1.4 修复（手机等经反向代理访问报“只允许同源请求”）

- POST 的同源校验改为兼容 NAS 反向代理 / 远程访问：同时比对 `Host`、`X-Forwarded-Host`、`X-Original-Host`，并忽略代理改写造成的端口/协议差异；经 `X-Forwarded-For` / `X-Real-IP` / `Via` 转发的请求放行。恶意跨站来源仍会 403，并在 `./data/logs/app.log` 记录 `[origin] rejected Origin=… Host=…`，便于排查。

## 0.1.3 新增（下载 / 合并分窗格 + 多选顺序合并）

- 下载管理拆成三个窗格：**下载任务**（原任务列表与批量操作）、**已下载分集**（可勾选/删除，支持「合并所选」按剧集分组顺序合并）、**合并任务**（排队与进度）。
- 工具栏新增「合并整部剧（多选）」：弹窗中勾选多部已下载短剧，用 ↑ / ↓ 调整顺序后按队列依次合并，每部剧输出一个 mp4；排队的合并任务会显示“等待合并”，支持移出队列/取消。
- 后端新增 `merge-series-batch` RPC 与 `Queue.startMergeMany()`：一次提交多部剧（或指定分集子集），严格按提交顺序串行合并。

## 0.1.2 修复（合并报“第 N 集文件不可用”）

- 极空间的媒体索引会在文件写完后更新其 `ctime`（文件变更时间），旧校验把 `ctime/dev/ino` 也算进指纹，导致刚下载完的剧集在点击合并时被判为“文件不可用”。0.1.2 起只校验文件存在、为普通文件且**字节大小与下载完成时一致**，不再因 NAS 索引改 `ctime` 误报；已下载的剧集无需重新下载，升级镜像后直接合并即可。

## 0.1.1 修复与变化

- **下载进度**：`HONGGUO_ROLE=api` 现在会自行消费下载/合并队列（此前任务会一直停在“等待中”0%）；进度事件同时上报已下载/总字节数，界面上会显示 `已下载 / 总大小` 与百分比。
- **取消访问令牌**：`HONGGUO_TOKEN` 留空即关闭令牌校验，前端不再弹令牌输入框。
- **按钮不再报 `Cannot read properties of null`**：桌面端 85 个此前未实现的 RPC 通道全部补齐或安全降级，未知通道也会返回结构化错误而不是 `null`；`save-settings` / `save-taste-preferences` / `set-window-layout` 等返回值对齐前端期望，竖屏版切换、口味偏好保存、设置项开关可用。
- **日志持久化**：`console.log/warn/error` 与 RPC 失败信息写入 `./data/logs/app.log`（5 MB 轮转，保留 4 份）。

## 极空间注意事项

- 极空间的项目目录在 `/nvme17/my/data/appData/<项目名>`；`./data`、`./downloads` 这类相对路径都以它为基准。
- 极空间会把容器名加上项目序号前缀（例如 `2_hongguo-web`），属正常现象。
- 挂载用的宿主机绝对路径形如 `/tmp/zfsv3/sata13/<uid>/data/...`，与 `hongguo-web` 的 compose 完全一致；文件管理里对应的逻辑路径是 `/sata13/my/data/...`。
- 浏览器里打不开时先看 `./data/logs/app.log` 或 Docker → 项目 → 日志：`Hongguo Full web shell listening on http://0.0.0.0:3000 (role: api, auth: disabled)` 表示启动成功。
- 首次启动会在 `./data` 生成 `tasks.db`、`settings.json` 等；`account.key` 在第一次登录红果账号时生成，备份 `./data` 即可保留登录态与观看进度。
