# Docker Compose 部署（hongguo-full）

一个镜像三种角色，Web 界面、RPC、SSE、在线播放、账号会话与下载/合并队列全部包含在内，无需任何 Electron。

| 服务 | 角色 | 端口 | 说明 |
| --- | --- | --- | --- |
| `hongguo` | `HONGGUO_ROLE=api` | `127.0.0.1:3000` | 静态前端 + `/api/rpc` + `/api/events`(SSE) + `/api/stream` + `/api/files`；持有账号会话与在线播放缓存；同时也会消费下载/合并队列 |
| `hongguo-worker`（profile `worker`） | `HONGGUO_ROLE=worker` | 无 | 下载/合并消费者，不加载账号、不监听端口；可 `--scale` 水平扩展 |
| `caddy`（profile `https`） | — | `80/443` | TLS 反代；对 SSE 关闭压缩并 `flush_interval -1` |

**配置只有一个入口：`docker-compose.yml` 本身。** 默认值（令牌占位、端口、目录、运行用户、缓存上限、域名…）全部内联在文件里并带中文注释，不需要 `.env` / `.env.example`，也不依赖任何 `${VAR}` 变量插值；要改什么直接改对应那一行再 `docker compose up -d`。

## 前置

- Docker Engine 24+ 与 Compose v2；镜像平台固定 **linux/amd64**（内置的 `ffmpeg/ffprobe/librempeg` 为 x86_64 官方发行版二进制，来源与校验见 `hongguo-drama/docs/docker.md`）。
- 下载目录建议放 NAS/大盘；数据目录 **必须在本地文件系统**（`tasks.db` 是 SQLite WAL，NFS/SMB 上租约与锁不可靠）。

## 方式 A：离线镜像包（推荐，无需本机构建）

`dist/` 下是一套可直接拷走部署的离线包（`linux/amd64`，约 104 MB）：

```text
dist/hongguo-full-0.1.29-linux-amd64.tar.gz          ← docker load 用的镜像包
dist/hongguo-full-0.1.29-linux-amd64.tar.gz.sha256   ← 校验文件
dist/docker-compose.yml                             ← 单文件 Compose：默认值全内联，只认本地镜像，无需源码/Dockerfile/.env
dist/Caddyfile                                      ← 仅 https profile 需要
```

`dist/docker-compose.yml` 由 `deploy/compose.offline.yaml` 渲染（`npm run image:tar` 时自动生成，版本号与镜像标签同步），与根目录 `compose.yaml` 的区别只有两点：**没有 `build`（不依赖源码上下文）**、**`pull_policy: never`（镜像没导入时直接报错，不会联网拉取）**；服务、配置默认值、卷、权限加固完全一致。

最省事的用法是直接在 `dist/` 里起（下载目录与 compose 文件同目录）：

```sh
cd dist
sha256sum -c hongguo-full-0.1.29-linux-amd64.tar.gz.sha256   # 确认传输无损
docker load -i hongguo-full-0.1.29-linux-amd64.tar.gz        # Loaded image: hongguo-full:0.1.29
docker images hongguo-full

mkdir -p downloads && sudo chown -R 1000:1000 downloads      # 默认下载目录（Linux 上必须可写）

# 编辑 docker-compose.yml 顶部：把 HONGGUO_TOKEN 的占位值换成自己的随机串
#   HONGGUO_TOKEN: "$(openssl rand -hex 32)"
docker compose up -d                                         # 只用本地镜像，不需要 --build
docker compose ps                                            # 等 hongguo 变为 healthy
# 浏览器打开 http://127.0.0.1:3000/?token=<HONGGUO_TOKEN>
```

> **令牌**：默认内联值是占位串 `CHANGE-ME-…`（42 字符，能通过服务端长度校验，仅配合默认的 `127.0.0.1` 监听勉强可用）。改成 `openssl rand -hex 32` 再起；以后要把端口改成 `0.0.0.0:3000:3000` 对外，务必先改令牌。
>
> 想用根目录的 `compose.yaml` 也可以：镜像标签相同（`hongguo-full:0.1.29`），`docker compose up -d` 会直接命中刚导入的本地镜像而不重新构建；只是要按下面「快速开始」在根目录准备下载目录与令牌。

- 归档是标准 `docker save` 布局（`manifest.json` + `repositories` + 6 个 `layer.tar`）：5 层来自 `node:22-bookworm-slim`（`linux/amd64`，digest `sha256:3f85f6ebae3420802287ac84c5d8f12390b5b594d1348c23940151ea59a2e3e6`）+ 1 个应用层（`dist-react`、`server/`、`core/native/`、`axios` 生产依赖、`/usr/local/bin/{ffmpeg,ffprobe,librempeg}`、许可证、`/data` 与 `/downloads`）。
- 镜像配置与 `Dockerfile` 一致：`USER node`、`WORKDIR /app`、`EXPOSE 3000`、`CMD ["node","server/index.cjs"]`（保留基础镜像 `docker-entrypoint.sh` 入口点）、`HEALTHCHECK` 按 `HONGGUO_ROLE` 判定、环境变量 `NODE_ENV=production / PORT=3000 / HOST=0.0.0.0 / DATA_DIR=/data / DOWNLOAD_DIR=/downloads / NODE_OPTIONS=--disable-warning=ExperimentalWarning`。
- 无 Docker 引擎的机器上重新生成：`npm run image:tar`（= `build:web` + `scripts/build-image-tar.cjs`；默认从 `dockerproxy.net` 镜像站拉取基础镜像各层到 `.cache/img-build` 后本地组装，可用 `--mirror`、`--tag`、`--out`、`--platform` 调整；`dist/` 下的 `docker-compose.yml`、`Caddyfile` 会一并重写）。
- 只支持 `linux/amd64`；ARM 主机需要 `--platform linux/amd64` 模拟或自行改 `--platform linux/arm64` 并补齐 arm64 媒体工具。

## 方式 B：从源码构建（Dockerfile）

构建上下文需要 `build/ffmpeg/linux-x64/`（本仓库已包含，约 58 MB）。若目录为空：

```sh
# 在 hongguo-drama 仓库里重新取回（固定官方 v10.2.4 Linux AppImage + sha256）
python3 scripts/prepare-linux-media.py
cp -r build/ffmpeg/linux-x64 ../hongguo-full/build/ffmpeg/
```

## 快速开始（源码目录 / 根 compose.yaml）

```sh
mkdir -p downloads && sudo chown -R 1000:1000 downloads     # 默认下载目录需容器内 node(1000) 可写
# 编辑 compose.yaml：把 HONGGUO_TOKEN 的占位值换成 $(openssl rand -hex 32)

docker compose up -d            # 已有本地镜像则直接用；没有则按 Dockerfile 构建
# 或强制从源码构建：docker compose up -d --build
docker compose logs -f hongguo
# 浏览器打开 http://127.0.0.1:3000/?token=<HONGGUO_TOKEN>
```

`docker compose up` 默认只起 `hongguo`（api 角色同时消费队列，等价于旧版的 `all`）。想让下载/合并横向扩展时加 worker（两个服务通过 YAML 锚点 `x-hongguo-env` 共用同一个令牌，改一处即可）：

```sh
docker compose --profile worker up -d --scale hongguo-worker=2
```

worker 与 api 共享同一个 `/data`，通过 SQLite 任务库的 `owner` + 60s 租约原子认领任务，不会重复下载；api 进程崩溃后未完成的租约到期会被 worker 重新认领。worker 不监听端口，浏览器只连 api：SSE 秒级进度事件只在单进程 `all` 模式下直接推送；`api` + `worker` 拆分时，worker 每秒把进度写回任务库，前端“下载管理”页按 15 秒轮询任务列表刷新，完成/失败/合并结果同样从任务库读取。

## HTTPS（Caddy profile）

```sh
# 编辑 compose.yaml 的 caddy.environment.HONGGUO_DOMAIN：
#   真实域名（如 video.example.com）自动申请 Let's Encrypt 证书；localhost 走内部自签证书
docker compose --profile https up -d
```

- `deploy/Caddyfile`（离线包里是 `dist/Caddyfile`）对 `/api/events`、`/api/stream/*`、`/api/files/*`、`/api/rpc/*` 关闭 `encode`，避免 SSE 被压缩缓冲；`reverse_proxy` 设 `flush_interval -1`，`read_timeout 1h` 适配长连接与 Range 传输。若改了域名，同时把 `caddy.environment` 和外部访问端口对齐即可。
- 若 caddy 前面还有 NAS 反代/隧道（nginx、Cloudflare 等）：关闭对 `/api/events` 的缓冲（`proxy_buffering off` / `X-Accel-Buffering: no` 已由服务端返回），并放行 `Range` 请求头与大文件响应。

## 可调项（都在 compose 文件里）

| 配置 | 默认（compose 内联） | 位置 | 说明 |
| --- | --- | --- | --- |
| 访问令牌 | `CHANGE-ME-0123456789abcdef0123456789abcdef` | `x-hongguo-env.HONGGUO_TOKEN` | 可选：32–256 字符、不含空白；**留空 / 删除该变量或设置 `HONGGUO_NO_AUTH=1` 即关闭令牌门禁**（仅建议可信局域网）。api 与 worker 通过锚点共用；RPC 用 `Authorization: Bearer`，播放/文件用 HMAC 签名 URL（改令牌后旧签名 URL 失效，重新打开页面即可） |
| 角色 | `api` / `worker` | `services.*.environment.HONGGUO_ROLE` | `all` / `api` / `worker`；worker 不加载账号与在线播放 |
| 数据目录 | 命名卷 `hongguo-data` → `/data` | `x-hongguo.volumes[0]` | 默认命名卷首次创建时自动继承镜像里的 `1000:1000`。改成宿主机目录（如 `/srv/hongguo/data:/data`）时需先 `mkdir` 并 `chown 1000:1000`，且必须在本地文件系统 |
| 下载目录 | `./downloads` → `/downloads` | `x-hongguo.volumes[1]` | 相对 compose 文件所在目录；Linux 上改成宿主机路径时同样需 `mkdir` + `chown 1000:1000` |
| 监听地址与端口 | `127.0.0.1:3000:3000` | `services.hongguo.ports` | 容器内固定 3000；对外暴露前先改令牌 |
| 运行用户 | `"1000:1000"` | `x-hongguo.user` | 容器进程 uid/gid，需对宿主机挂载目录可写 |
| 镜像标签 | `hongguo-full:0.1.29` | `x-hongguo.image` | 升级时改这里 |
| 播放缓存上限 | `1024` MB | `services.hongguo.environment.HONGGUO_STREAM_CACHE_MB` | 在线播放本地准备缓存，最小 32，按 LRU 淘汰，跳过正在播放 |
| Caddy 域名 / 端口 | `localhost` / `80, 443` | `services.caddy.environment` / `ports` | 仅 `https` profile |

服务端本身仍只认环境变量 `HONGGUO_TOKEN`、`HONGGUO_NO_AUTH`、`HONGGUO_ROLE`、`PORT`、`HOST`、`DATA_DIR`、`DOWNLOAD_DIR`、`HONGGUO_STREAM_CACHE_MB`、`FFMPEG_PATH` / `FFPROBE_PATH` / `LIBREMPEG_PATH`，由 compose 注入。镜像内固定值（`Dockerfile`）：`NODE_ENV=production`、`PORT=3000`、`HOST=0.0.0.0`、`DATA_DIR=/data`、`DOWNLOAD_DIR=/downloads`、`NODE_OPTIONS=--disable-warning=ExperimentalWarning`；媒体工具在 `/usr/local/bin/{ffmpeg,ffprobe,librempeg}`。compose 额外设置 `HOME=/tmp`：根文件系统只读时，`/tmp` 是 tmpfs，子进程（ffmpeg）与 Node 缓存都有处可写。

## 卷、权限与只读加固

- 容器以 `read_only: true` + `tmpfs /tmp` + `cap_drop: ALL` + `no-new-privileges` 运行；只有 `/data`、`/downloads` 可写。
- `/data` 默认用命名卷（实际名为 `hongguo-full_hongguo-data`），首次创建自动 `1000:1000` 可写；若把 `volumes` 里的 `/data` 或 `/downloads` 改成宿主机目录，首次启动前必须 `mkdir -p` 并把属主调整到 `user`（默认 `1000:1000`），否则写 `tasks.db`/下载文件会 `EACCES`。
- `/data` 内容：`tasks.db`（SQLite 任务/合并队列）、`settings.json`、`playback.json`、`account.key`、`account-session.bin`、`danmaku-client.json`、`stream-cache/`（启动时清空，不必备份）。
- `/downloads` 内容：`<剧名>_<seriesId>/第NNN集_<taskId>.mp4`、`合并_<taskId>.mp4`。

## 备份 / 迁移 / 换令牌

```sh
# 停机后整体备份 /data（含账号加密会话与密钥，务必妥善保管）
docker compose down
# 默认命名卷：
docker run --rm -v hongguo-full_hongguo-data:/data -v "$PWD:/backup" alpine \
  tar czf /backup/hongguo-data-$(date +%F).tar.gz -C /data .
# 若 /data 已改成宿主机目录（如 ./docker-data）则直接打包该目录：
# tar czf hongguo-data-$(date +%F).tar.gz docker-data
```

恢复时把归档解回同一个卷/目录（`docker run --rm -v hongguo-full_hongguo-data:/data -v "$PWD:/backup" alpine tar xzf /backup/hongguo-data-<日期>.tar.gz -C /data`），再 `docker compose up -d`。

- **账号迁移**：`account.key` 与 `account-session.bin` 必须成对带走；缺一个会解密失败并回到未登录。换密钥：删除这两个文件后重新扫码。
- **换访问令牌**：改 `x-hongguo-env.HONGGUO_TOKEN` 后 `docker compose up -d`；已登录的红果账号会话不受影响（api 与 worker 同时生效）。
- **升级**：拿到新版本离线包时把 `docker-compose.yml` 更新为同版本渲染的文件（或手动改 `x-hongguo.image` 的标签），`docker load -i hongguo-full-<新版本>-linux-amd64.tar.gz` 后 `docker compose up -d`；**用新文件覆盖前记得把自己的 `HONGGUO_TOKEN` 与改过的端口/目录带上**。从源码构建则 `git pull`（或替换代码）→ `docker compose build --pull && docker compose up -d`。`/data` 与 `/downloads` 原样保留。

## 健康检查与排障

- 镜像内置 `HEALTHCHECK`：api 角色请求 `http://127.0.0.1:3000/health`（返回 `{status:"ok", role}`），worker 角色直接通过。`docker inspect --format '{{.State.Health.Status}}' <容器>`。
- `exec format error`：构建/运行在主机的原生架构上但镜像是 amd64；在 x86_64 机器构建，或用 `docker buildx build --platform linux/amd64` 后推送镜像再拉取（compose 已固定 `platform: linux/amd64`）。
- `No such image: hongguo-full:0.1.29`（离线版 `pull_policy: never` 直接报错）：还没导入镜像，先 `docker load -i hongguo-full-0.1.29-linux-amd64.tar.gz`，再 `docker images hongguo-full` 确认标签；或把 `x-hongguo.image` 改成实际标签。
- 页面一直要求输入令牌 / 403：compose 里的 `HONGGUO_TOKEN` 与你地址栏 `?token=` 不一致；改完后 `docker compose up -d` 重建容器。
- `database is locked` / 租约异常：`/data` 放到了网络卷，换回本地卷。
- 页面能开但下载一直 `pending`：确认 `hongguo-worker`（或 api 角色同时消费）在跑，`docker compose ps` 看 worker 是否 `Up`。
- 下载失败提示“媒体工具执行失败”：确认镜像内 `/usr/local/bin/ffmpeg` 等可执行（`docker compose exec hongguo ffmpeg -version`）；自编译镜像漏拷 `build/ffmpeg/linux-x64` 会这样。
- 在线播放/下载失败但日志提示权限：检查 `x-hongguo.user` 与挂载目录属主，按上节 `chown 1000:1000`。
- SSE 不更新（页面进度不动）：中间反代缓冲了 `/api/events`，按上文关闭缓冲或直接用 `caddy` profile。

## 极空间（ZOS / x86 NAS）部署

极空间 Docker 网页端没有 Compose CLI，只能「导入镜像 + 新建项目粘贴 yaml」，且有几处硬性限制，因此单独提供 `deploy/zspace/docker-compose.yml`（说明见 `deploy/zspace/README.md`）：

1. 把 `dist/hongguo-full-0.1.29-linux-amd64.tar.gz` 放到 NAS 的 `个人空间/docker compose/`（与已有镜像包同目录）；在 **Docker → 镜像 → 导入** 选中它，镜像列表出现 `hongguo-full` / `0.1.29`。
2. 在 **Docker → 项目 → 新建** 粘贴 `deploy/zspace/docker-compose.yml` 全文（项目名 `hongguo-full`），部署。
3. 打开 `http://<NAS-IP>:3003/`（极空间版默认不启用访问令牌；如需令牌，取消 compose 中 `HONGGUO_TOKEN` 注释后重新部署，并用 `?token=<HONGGUO_TOKEN>` 首次进入）。
4. 日志持续写入 `./data/logs/app.log`（5 MB 轮转，保留 4 份），在极空间文件管理或 Docker → 项目 → 日志查看。

与通用版的差异及原因：

| 项 | 通用版 | 极空间版 | 原因 |
| --- | --- | --- | --- |
| 端口 | `127.0.0.1:3000` | `3003:3000` | 极空间局域网访问；3000/8000/3002 已被本机其他项目占用 |
| `/data` | 命名卷 `hongguo-data` | `./data`（项目目录内） | 极空间网页编排不支持命名卷，保存时会被改写成相对目录 |
| `user` | `1000:1000` | `0:0` | 极空间新建目录属主是 root，`1000:1000` 写 `./data` 会 `EACCES`（同 hongguo-web 的做法） |
| Caddy | `https` profile | 无 | 极空间 80/443 由系统占用 |
| yaml 写法 | 锚点 + 行内列表 | 全展开 + 块列表 | 极空间网页粘贴会破坏行内 `[...]` 和锚点 |
| `/downloads` | `./downloads` | 媒体库里的 `📡 红果短剧` | 宿主机路径 `/tmp/zfsv3/sata13/13914465863/data/🏛️ 媒体库/📡 红果短剧`，容器名 `2_hongguo-drama-full`，极影视可自动刮削 |

安全项保持一致：`read_only` 根文件系统、`/tmp` tmpfs 256 MB、`cap_drop: ALL`、`no-new-privileges`、`init`、`stop_grace_period: 45s`。

## 验证状态

- 2027-01-01（0.1.29）：修复上游限流期间队列仍持续重试导致整批失败。队列新增全局取源熔断：连续 3 个不同分集的 App 来源全部为空响应时整队暂停取源 2 分钟，冷却后只放行 1 个探测任务，仍为空响应则冷却翻倍（2/4/8/16/32/60 分钟上限），任一成功即解除；启动恢复范围扩至 `sourceAutoReviveGen=2`（含旧版尺寸/重定向失败，快照实测可恢复 1205 条）；画面尺寸校验改为比例差 ≤8% 即按实际继续；重定向 CDN 报错带目标域名；新增熔断回归测试，`npm test` 55 项通过。
- 2026-12-31（0.1.28）：修复上游取源抖动时提示笼统、重试窗口过短导致整批分集失败。取源失败提示保留 App 多节点竞速 / App / 旧接口的真实失败原因（空响应、匿名播放设备注册失败 HTTP 400 等），公开片源限制单独列出；临时取源 / 注册拒绝重试从 6 轮（约 18 分钟）延长到 15 轮（15s/30s/60s/120s/300s 后每 10 分钟，约 1 小时 45 分钟）；匿名播放设备注册 HTTP 400 纳入可重试分类；下载失败把来源失败码写入 `data/logs/app.log`；启动时自动恢复一次因上游取源抖动耗尽重试的失败任务（每条任务最多一次，清晰度不满足/安全校验等永久错误不恢复）。新增回归测试（提示文案、HTTP 400 重试、耗尽后重启恢复一次）；`npm test` 54 项通过。
- 2026-12-31（0.1.27）：三阶段重构。阶段 1：tasks.db 只保留未完成任务，队列上限由设置 max_queue_tasks 控制（默认 10000，可设 100~50000，设置页「未完成任务上限」可调）；下载完成即从下载任务移除。阶段 2：新增 server/library.cjs（data/library.db）作为已下载书库，完成 / 改名写穿，启动与「扫描下载目录」按文件夹增量核对（只 readdir，不逐文件 stat）；get-series-list、get-library、get-storage-usage、get-series-episodes、/api/files/:id、合并（task.sources）、NFO 回退均改读书库；「已下载分集」按剧集 + 季号分组（可展开、搜索、合并所选、删除）。阶段 3：合并成功后书库标记 merged，已下载默认隐藏并可切换「显示已合并」。启动迁移把 18341 条已完成记录迁入书库（副本实测 2.2 秒），已完成合并任务的来源自动标记归档。新增 server/library.test.cjs；npm test 50 项通过；UI 回归改为新的已下载分组 / 搜索 / 归档切换 / 队列移除用例。
- 2026-12-31（0.1.26）：修复下载提交报「任务已达上限，请备份后维护任务库」。原因：队列上限 10000 条把全部未归档记录都算进去，任务库里 9886 集已完成下载 + 97 条合并记录把名额占满（总记录 18438）。修复：队列上限只统计未完成记录（queued/running/failed/cancelled/interrupted），已完成分集属于书库、只受总记录上限约束（`MAX_RECORDS` 50000 → 60000）；`taskCounts()` 增加 `pending`；`taskView` 去掉重复的 `videoInfo.title/aweme_id` 并把 `ep_title` 截断到 60 字；`sendJson` 在客户端支持时对 ≥2 KB 的 JSON 启用 gzip（实测 18341 条任务 22.7 MB → 1.3 MB）；「维护任务库」toast 显示总记录 / 未完成 / 备份大小。新增回归测试（已完成 9995 条仍可入队、未完成 10000 条拒绝入队、gzip 仅在客户端接受时启用）；`npm test` 48 项通过。
- 2026-12-30（0.1.25）：合集版合并输出命名从 `S01Exx` 改为 `S00Exx`（`server/storage.cjs`、`web/src/titleMeta.mjs`），启动迁移会把旧的 `S01Exx.mp4` 自动重命名为 `S00Exx.mp4` 并更新任务记录 `output`/`outputName`；`合集版/<剧名>/season.nfo` 改为参照第一季 `分集版/<剧名>/<剧名> 第01季/season.nfo`（plot/premiered/year/thumb）与 `分集版/<剧名>/tvshow.nfo`（status/genre/uniqueid）生成，缺失时才回退在线元数据；`server/artifacts.cjs` 新增 NFO 读取与合成，完整合集目录再次调度或第一季 NFO 更新时同步刷新 `season.nfo`；新增测试，`npm test` 46 项通过。
- 2026-12-28（0.1.24）：修复已下载分集搜索框放大镜图标与文字重叠。原因：全局 `.input-field` 的 `padding: 9px 12px` 在打包 CSS 中排在组件样式之后，覆盖了 `.dm-files-search-input` 的左右内边距；改为 `.dm-files-search-box .dm-files-search-input { height: 36px; padding: 0 34px; }` 提升优先级。`npm test` 45 项通过。
- 2026-12-28（0.1.23）：「已下载分集」页签新增搜索框：按剧名 / 季号 / 集号（第N集、补零、SxxExx）/ 文件名实时过滤，多关键词空格分隔需全部命中；显示「匹配 x / y 集」，无结果支持一键清空搜索；分页与「全选本页 / 合并所选 / 删除所选」基于筛选结果；新增 UI 回归测试，`npm test` 45 项通过。
- 2026-12-28（0.1.22）：修复改了剧名/季号后无法重新下载、提示「已成功将 0 集提交至下载队列」。原因：`enqueue` 复用已完成记录时只按剧集 + 分集 + 清晰度匹配，不比较本次确认的剧名/季号/偏移量（改名不生效）；坏文件/缺失文件重新下载时未清除 `archived` 归档标记（重新下完仍隐藏）；半角 `:` 被替换成 `_` 导致同一部剧的某一季单独成目录。修复：`safeSeriesName` 将 `:` 规范为 `：`；`enqueue` 改名时直接移动并重命名已完成文件、更新元数据与指纹并清理旧空目录，文件缺失则按新名称重新下载并清除归档标记，运行中任务改名提示先停止；返回值增加 `reused`/`renamed`，前端提示区分已提交 / 已重命名 / 已下载无需重复下载；新增回归测试，`npm test` 45 项通过。
- 2026-12-28（0.1.21）：放大「合并整部剧（多选）」弹窗：宽度 `880px → 1040px`（`min(1040px, calc(100vw - 32px))`）、高度 `min(86vh, 840px)` 并加 `max-width: none`，采用 flex 纵向布局让标题与底部按钮固定、左右两栏内部各自滚动；手机窄屏上下堆叠、面板 `max-height: 32vh`、弹窗 `max-height: calc(100vh - 20px)`；解决内容看不全的问题。
- 2026-12-27（0.1.20）：「合并整部剧（多选）」弹窗对已经成功合并过的剧集显示「已合并」标记（按剧集 ID + 季号匹配最近一次 `status=completed` 的合并任务）：左栏选择列表与右栏合并队列均显示，鼠标悬停提示合并输出文件名与完成时间；失败/取消/进行中的合并不标记；打开弹窗与合并完成后自动刷新标记；新增 UI 回归测试，`npm test` 44 项通过。
- 2026-12-27（0.1.19）：修复「任务已达上限，请备份后维护任务库」。原因：任务库上限按全部记录计算，从下载任务列表移除（归档、保留给已下载分集与合并使用）的 8,455 条记录占满了 10,000 条名额（当时共 9,973 条：未归档 1,518 条、已归档 8,455 条）。修复：`MAX_TASKS = 10000` 只统计未归档任务，另设总记录 50,000 条绝对上限 `MAX_RECORDS`；新增任务库维护（RPC `maintain-tasks` 与下载管理「更多操作 → 维护任务库」按钮）：先用 `VACUUM INTO` 备份并校验到 `data/backups/`（保留最近 5 份），再 WAL checkpoint + VACUUM 压缩，不删记录、不动文件；启动时若总记录 ≥ 8,000 会自动做每日备份与整理；新增回归测试，`npm test` 44 项通过。
- 2026-12-25（0.1.18）：修复下载遇临时取源失败（App 播放接口空响应 + 官网公开源不提供本集）后任务直接保持失败、不像桌面版自动重试的问题。`server/queue.cjs` 新增 `planRetry()`、`promoteDueRetries()`、`armRetryTimer()` 与失败分类：空响应/注册拒绝/临时源拒绝（含 `PUBLIC_ACCESS_LIMITED` 且 App 失败为空响应/网络错误）最多 6 轮等待 15/30/60/120/300/600 秒；来源暂不可用最多 3 轮等待 3/8/15 分钟；普通网络/超时/传输不完整最多 3 轮等待 10/30/60 秒；权限/磁盘/目录变化等不重试。`taskView` 暴露 `retryAt/sourceRetries/sourceRetryLimit`，`download-failed` 事件带 `retryAt`；`stop` 支持停止等待重试的任务，`pauseAll` 一并取消等待重试，`requeueMany/requeueAll`、`completeOwned` 清理重试状态；`server/storage.cjs` 持久化 `promoteDueRetries/nextRetryAt` 并在重启后继续轮询。实测 BOSS 第二季 253~263 集取源恢复正常；新增队列自动重试回归测试；`npm test` 43 项通过。
- 2026-12-25（0.1.17）：修正「合并整部剧（多选）」的剧集列表：不再过滤掉正在下载/排队的剧；`DownloadManager` 的 `loadSeriesList()` 改为读取完整下载任务剧集库（不再传 `downloadedOnly`），`mergePoolList` 包含所有有下载记录的剧并按剧名/季号排序，每行统一展示「剧名 第NN季 + N 集」（N=登记分集总数）；合并队列中未下完剧显示「已下载 x / y 集」。下载任务页签仍按剧集分组展示全部状态（已完成/下载中/等待中）；新增 UI 回归测试覆盖下载中与排队剧集在任务页签和合并弹窗中的展示；`npm test` 42 项通过。
- 2026-12-25（0.1.16）：优化「合并整部剧（多选）」弹窗。界面改为左右双栏：左侧「选择剧集（N）」滚动勾选列表（显示剧名 第NN季 + 已下载集数，带全选/清空），右侧「合并队列（按此顺序）」支持上移/下移/移除；底部保留三种合并方式按钮（说明改为按钮 title 提示）与删除已合并分集开关。左侧列表新增过滤：只展示已登记分集全部下载完成（`completed >= total`、无排队/下载中/失败残留）的剧集，正在下载或排队的剧不再出现；部分合并仍走「已下载分集 → 合并所选」。新增 `check-ui-state` 弹窗 UI 回归测试（过滤 + 全选/清空）；`npm test` 42 项通过。
- 2026-12-25（0.1.15）：下载管理「下载任务」页移除记录改为只归档隐藏：`Queue.archiveTasks()` 给任务记录打 `archived` 标记（不删库、不动文件），`listTasks()` 返回的视图带 `archived` 标记供前端在「下载任务」页签过滤；`seriesList()`、`seriesEpisodes()`、`storageUsage()` 与合并流程仍包含被移除的分集，「已下载分集」页签照常显示。整部剧移除、清空已完成、移除已选、单集移除都走 `archive-tasks` 通道；进行中/等待中的任务需先暂停再移除；重新下载同一集自动取消归档；`resumeAll` 跳过已归档任务。`bridge/preload.js` 与 `web/src/web-bridge.js` 暴露 `archiveTasks`；新增服务端与 UI 回归测试（移除后文件不变、分集库与合并可用、归档任务不出现在任务页签但保留在已下载分集）；`npm test` 42 项通过。
- 2026-12-25（0.1.14）：修复播放选固定清晰度（1080p/720p）报「本集取源失败：App 多节点竞速：播放接口返回空响应…；网页：未选择允许降级到官网公开片源」。原因：上游 App 播放接口启用新版 V5 签名校验，旧 Medusa 信封（field21=377、缺设备 Token/计数器等字段）被 HTTP 200 空响应拒绝。修复：`core/native/playback-v5.js` 同步新版 V5 签名（默认 field21=369，新增 `DEVICE_TOKEN`、额外设备/环境字段与计数器），`core/native/app-source.js` 的 preload / videoDetail / buildRaceRequest 不再强制 `field21: 312`；实测 1080p App 取源约 0.8s 返回 HEVC 1080p，竞速约 0.5s；`npm test` 40 项通过。
- 2026-12-25（0.1.13）：下载管理「下载任务」页改为按剧集合集展示：每部剧一行（剧名、已下载 N / M 集、汇总状态与进度条、重试失败、移除），点击行展开查看分集状态/进度及单集停止、重试、打开文件夹、删除；整部剧可勾选（含半选态），每页 50 部剧；渲染行数从按集数降为按剧数，减少 DOM 与进度刷新的重绘开销。新增 `check-ui-state` 合集展开/整组勾选回归用例；`npm test` 40 项通过。
- 2026-12-25（0.1.12）：修复打开下载管理加载下载任务很慢。原因：下载管理打开即并发请求 `get-series-list`，服务端 `seriesList()` 对每集已完成分集同步 `fs.lstatSync`（极空间 NAS 挂载上数百上千个文件 stat 很慢）阻塞 Node 事件循环，导致 `get-download-tasks` 等 RPC 一起排队；同时下载管理挂载时预请求剧集库。修复：`seriesList()` / `storageUsage()` 改为异步并发 8 的 `fs.promises.lstat` + 15 秒缓存（key=task.id+updatedAt，不阻塞事件循环）；DownloadManager 打开时不再预请求 `get-series-list`，仅「合并整部剧（多选）」弹窗时加载；新增慢存储回归测试（stat 挂起时 `listTasks()` 立即返回）；`npm test` 40 项通过。
- 2026-12-24（0.1.11）：播放器控制栏新增「旋转横屏」按钮（`PlayerControls.jsx` 在 `mobile`/触屏设备或已横屏时显示），`Player.jsx` 的 `toggleRotate()` 会请求舞台全屏并优先 `screen.orientation.lock('landscape')`；iOS Safari 等不支持锁定或全屏的浏览器回退为 `fixed` 覆盖层 + `rotate(90deg)` CSS 旋转（横竖屏切换时自动调整，避免双重旋转）。再点一次退出全屏并恢复竖屏；退出全屏/切换页面自动复位；en 与 zh-TW 文案同步；`check-ui-state` 新增旋转按钮回归用例，`npm test` 39 项通过。
- 2026-12-24（0.1.10）：修复搜索「从欺骗神明开始」Web/极空间只显示 1 部、桌面版显示十几部分季的问题。原因：桌面版优先走官网搜索（依赖 Electron 隐藏窗口由站点 SDK 生成 msToken/a_bogus，能返回每一季作为独立短剧）；Web/Docker 无浏览器环境，`server/search.cjs` 只能走红果 App 搜索，而 App 搜索把同一部多季剧收在「系列剧」卡片（`show_type: 612` 的 `lynx_data.cell_data`）里，旧解析器只取普通 `video_data`，所以只得到 1 部主剧 + 其他不相关结果。修复：`core/native/hongguo-app-search.js` 解析「系列剧 / 其他版本」卡片并带出评分/热度/简介；`server/search.cjs` 新增 `probeSeasons()`，对已识别出的多季剧从已有最大季号继续并发探测后续季（并发 4、最多 40 季、允许短缺口、连续 3 季未命中停止、受搜索 deadline 约束），结果并入第一页。实测「从欺骗神明开始」返回第 1~13 季共 13 部标题匹配 + 「欺骗神明！」等 2 部其他版本，首搜约 6.3s、第二页 0.5s。新增 `server/search.test.cjs`（卡片解析、分季探测、单季剧不发额外请求）；`npm test` 39 项通过。
- 2026-12-23（0.1.9）：修复「合并后的视频画质比原视频差」。原因：`server/media.cjs` 合并时把 `compatible: true` 写死并固定用 `libx264`，导致即使选择「快速合并 / 智能快速合并」，同编码的 HEVC 分集也会被强制重编码为 H.264；重编码又用 `veryfast + 估计码率（上限 20 Mbps）`，且有音轨被统一重编为 AAC 96k，画质明显下降。修复：合并按任务保存的 `compatible` 执行——`快速 / 智能快速 / 高质量分辨率合并` 对同编码分集走无损 copy（HEVC 仅在封装参数不一致时 remux 成 mpegts），仅 `兼容合并（H.264）` 才转码；转码质量提升为 `CRF 18`（软件编码，去掉固定码率上限）、目标码率估算上调（HEVC 1.8→2.4、H.264 1.25→1.5 倍，上限 40 Mbps）、音频 96k→128k；视频重编码时若音轨本身兼容 AAC 则直接 copy，不再二次转码；兼容合并对话框补充画质说明；新增 `merge-plan`/`merge-runner` 回归测试。`npm test` 37 项通过（新增 HEVC 快速合并 copy、兼容合并转码与音频 copy、码率上调、libx264 CRF 18 参数断言）。
- 2026-12-23（0.1.8）：修复批量提交下载报「提交下载异常: 请求过大」。原因：`POST /api/rpc/*` 的 JSON 请求体上限 256 KB，而长剧（几十到上百集）一次提交会把完整分集对象（标题/封面/状态/播放地址）都放进 `episodes`，超过上限被 413 拒绝。修复：RPC 请求体上限提高到 16 MB（超限仍返回 413，并排空请求体避免 keep-alive 连接卡住）；前端 `Browse.jsx` / `HongguoDownload.jsx` 提交时只传 `{vid, vid_index, title, cover}` 精简分集；服务端 `hongguo-download-batch` 同步裁剪旧前端发来的完整对象。`npm test` 37 项通过（新增 300 集完整字段批量提交不再 413、17 MB 请求仍 413 的回归测试）。
- 2026-12-23（0.1.7）：**合并完成时**在 `合集版/<剧名>/` 生成 `poster.jpg + season.nfo`：海报用第 1 季海报，`season.nfo` 为 `<season>` 结构（`title` 为不带季号的剧名、`plot`/`status`/`premiered`/`year`/`genre`×N/`thumb`/`uniqueid type="hongguo"`）；合并前会确保第 1 季的分集海报与 `season.nfo` 已生成，第 1 季海报晚到时会自动替换 `合集版` 里的海报与 `thumb`；0.1.6 及更早完成的合并任务在启动时后台补生成；`HONGGUO_NFO=0` 同样关闭。`npm test` 36 项通过（新增合并海报/season.nfo 生成、第 1 季海报替换、合并完成调度与启动补生成）。
- 2026-12-23（0.1.6）：下载时自动生成 `分集版/<剧名>/poster.jpg + tvshow.nfo` 与 `分集版/<剧名>/<剧名> 第NN季/poster.jpg + season.nfo`；根目录海报优先第 1 季海报（先下第 2 季则临时用当季海报，第 1 季生成后替换），NFO 含 title/plot/status/premiered/year/genre×N/thumb/uniqueid(hongguo)/season=-1/episode=-1 与 season 的 plot/title/premiered/releasedate/year/seasonnumber/thumb；老下载启动时后台补生成，`HONGGUO_NFO=0` 可关闭；新命名保留全角标点（如 `nova：新星`），并兼容 0.1.5 归一化路径迁移。`npm test` 34 项通过（含真实公开详情实测生成示例剧的 poster/tvshow.nfo/season.nfo）。
- 2026-12-23（0.1.5）：新增下载确认页（剧集名称不带季号 / 季号默认解析或第 1 季 / 偏移量默认 0 + 路径预览）；文件名本地化（`分集版/剧名/剧名 第NN季/剧名SNNENN.mp4`、`合集版/剧名/剧名S00ENN.mp4`，不含任务/剧集 ID，旧布局启动自动迁移）；在线播放修复 `video.currentSrc` 绝对/相对 URL 比较导致的暂停无响应。`npm test` 30 项通过（含季号解析、E 位补零、旧文件迁移、顺序合并）。
- 2026-12-23（0.1.4）：修复手机等经 NAS 反向代理/远程访问时 POST 请求被 “只允许同源请求” 拒绝的问题：`sameOriginRequest()` 兼容 `X-Forwarded-Host` / `X-Original-Host` 与代理转发头，并忽略端口/协议差异；被拒来源会写入 `logs/app.log`。`npm test` 27 项通过。
- 2026-12-23（0.1.3）：下载管理拆分「下载任务 / 已下载分集 / 合并任务」三个窗格；新增「合并整部剧（多选）」并支持 ↑/↓ 调整顺序后按队列依次合并（`merge-series-batch` + `Queue.startMergeMany()`，每部剧输出一个 mp4；`mergeView` 现在正确区分 `queued` 等待状态）。`npm test` 26 项通过；无头浏览器验证三窗格、多选/排序对话框与已下载分集列表无异常。
- 2026-12-23（0.1.2）：修复合并报“第 N 集文件不可用，请重新下载”。原因：极空间媒体索引会在下载完成后更新文件的 `ctime`（NAS 文件信息里 `change_time` 晚于 `modify_time`），而产物指纹校验比较 `dev:ino:size:mtimeMs:ctimeMs` 全字段，导致已完成的剧集被误判。0.1.2 起 `Storage.artifact()` 只校验存在性、普通文件（非符号链接）与字节大小一致；已下载剧集无需重下即可合并。`npm test` 25 项通过。
- 2026-12-23（0.1.1）：修复 `HONGGUO_ROLE=api` 不消费下载队列导致任务停在 0%（单容器模式现在会自动下载/合并，进度事件带已下载/总字节数）；`HONGGUO_TOKEN` 可留空关闭访问令牌（新增公开探针 `GET /api/auth`，前端据此跳过令牌输入框）；补齐/降级全部 85 个桌面端专用 RPC 通道（未知通道返回 `{success:false, unsupported:true}` 而非 `null`），`save-settings` 返回 `{success:true,...}`，`set-window-layout` / `save-taste-preferences` 等恢复可用；控制台日志与 RPC 失败信息写入 `DATA_DIR/logs/app.log`（5 MB × 4 轮转）。`npm test` 24 项通过；无令牌模式本地启动并验证 `/api/auth`、RPC、SSE、日志落盘；无头浏览器冒烟进入首页与设置页无异常。
- 2026-12-23：**离线镜像包** `dist/hongguo-full-0.1.0-linux-amd64.tar.gz` 已生成并通过结构校验：104.1 MB（109,193,990 字节），sha256 `fe14f2bcfb7033db838a51854d1b55c2b33a7921547632607d9075699f110840`，镜像 ID `sha256:e4fff40a33ee3cd512c82d379ea83280c264863f26455237d299d62fc4a3b7be`，标签 `hongguo-full:0.1.0`；基础 5 层 + 应用 1 层的 `diff_id` 与 config 逐一核对通过，`manifest.json` / `repositories` / config 摘要均匹配；应用层共 653 条目（535 文件），媒体工具为 ELF x86-64 且 0755，`/data`、`/downloads` 属主 1000:1000。把应用层解包后以本地 Node 22 直接运行 `node server/index.cjs` 冒烟：`/health` 返回 ok、首页与静态 JS 200、`get-app-info` RPC 正常、`HEALTHCHECK` 命令退出码 0。**未验证**：开发机没有 Docker 引擎，`docker load -i` 与容器实际启动尚未在真实 Docker 上跑过。
- 2026-12-23：`dist/docker-compose.yml`（离线包版）与 `compose.yaml`（源码构建版）均通过 YAML 解析与结构断言：单文件内联全部默认值、无 `${VAR}` 插值与 `{{VERSION}}` 残留、不再有 `.env` / `.env.example`；三服务（`hongguo` / `hongguo-worker`[profile worker] / `caddy`[profile https]）、锚点 `x-hongguo` / `x-hongguo-env` 正确展开（api 与 worker 得到同一 `HONGGUO_TOKEN` 与 `HOME=/tmp`，worker 不暴露端口、不带播放缓存变量）、默认令牌 42 字符且满足服务端 32–256 / 无空白校验、`pull_policy: never` 只在离线版、离线版无 `build`、根版保留 `build`、两侧镜像标签 `hongguo-full:0.1.0` / 端口 `127.0.0.1:3000:3000` / 卷 `hongguo-data:/data` + `./downloads:/downloads` / 安全加固完全一致。**未在真实 Docker 上执行 `docker compose config` / `up`**（开发机无引擎）。
- 镜像里的 `/usr/local/bin/{ffmpeg,ffprobe,librempeg}` 与桌面版使用的 Linux 二进制同源（官方 v10.2.4 发行版），`server/media.cjs` 读取 `FFMPEG_PATH`/`FFPROBE_PATH`/`LIBREMPEG_PATH` 的逻辑与桌面壳一致。

## 资源建议

- 最低 1 vCPU / 1 GB 内存；合并与 H.264 本地准备转码吃 CPU，worker 可多副本分摊。
- 在线播放本地准备（加密/ByteVC2/HLS → H.264 MP4）在 **api 进程** 内执行，缓存目录 `stream-cache` 在 `/data` 下，注意数据卷容量（`HONGGUO_STREAM_CACHE_MB` 默认 1 GB）。
