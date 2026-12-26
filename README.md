# RC-WebGallery｜多平台媒体采集与个人内容归档

RC-WebGallery 是一个面向个人收藏与自托管场景的多平台媒体采集、归档和 Web 图库管理项目。项目从 B 站动态相簿演进而来，但不再局限于 B 站：目前支持 B 站动态与 Live Photo、小红书本人点赞笔记，以及通过 RSS、Sitemap 或 HTML 列表页配置的通用站点来源。各来源汇入统一的任务队列、SQLite 索引和图库界面，可在 Docker Compose 环境中部署到个人服务器或 AMD64 NAS。

> **来源范围说明**：B 站支持 UP 主动态媒体；小红书功能仅面向本人账号的点赞列表归档，不是任意用户抓取器；通用站点源取决于页面结构和可访问内容。平台页面结构、登录验证与资源地址可能变化，因此应将采集视为个人备份工具，而非官方 API 的稳定替代。

## 功能特性

- **动态与媒体采集**：支持 B 站九图动态和 Live Photo 拉取，保留动态正文、发布时间及来源信息；根目录的 <code>bili_9pics_downloader.py</code> 与 <code>LivePhoto/</code> 目录保留对应的采集脚本。
- **相簿浏览**：按动态或图片视图浏览图库，支持按时间、年份、月份、来源类型和订阅筛选；可按标题、正文或订阅源搜索，并将动态加入收藏。
- **触屏浏览**：图片和视频支持上下滑动切换、短距离快速甩动与取消回位；图片支持围绕双指中心缩放，放大后单指平移。Live Photo 单击仍立即播放／暂停。交互约定与验证范围见 [移动端触屏审查](docs/mobile-touch-review.md)。
- **连续浏览时**，图库按屏幕大小挂载附近卡片，最近更新折叠时只渲染首行。打开图片可复用已显示的缩略图或接管预加载请求。浏览器实测与适用范围见[图库交互性能对照](docs/gallery-interaction-performance.md)和[此前的前端响应审查](docs/frontend-responsiveness-review.md)。
- **最近更新**：把近期新增内容按动态聚合，直接查看本次同步带来的文件、图片和 Live Photo 变化。
- **重复检测**：对图库图片进行相似内容检测，支持查看重复组、忽略重复组、选择保留项，以及将不需要的动态放入垃圾桶。
- **审核与过滤**：对命中过滤规则的动态进入待审核列表，并保留过滤日志；审核项可以查看原始动态、放行下载或永久忽略。关键词和长图等规则可在设置中调整。
- **任务队列**：拉取、审核下载、校验、页面索引、缩略图重建、重复内容处理、垃圾清理和站点同步等工作统一进入任务中心，可查看进度和日志，支持暂停、继续、取消与重试。
- **订阅与站点源**：管理 B 站 UP 主订阅和外部站点订阅；站点源支持 RSS、Sitemap 或 HTML 列表页，并可配置定时同步、筛选规则和网络代理。
- **小红书个人点赞**：内置浏览器扫码与持久化登录，支持本人点赞笔记扫描、图文/视频/Live Photo 媒体解析与归档、失败重试和手工清单导入；首次拉取条数默认 100，可设 1–10000 或不限，锚点数默认 3、可设 1–20。固定直连，刷新周期独立设置，每轮随机前后抖动 1–22 分钟；图库提供独立的小红书来源筛选入口。首次使用需完成本人账号、分页与访问规则确认。
- **登录与运行控制**：支持 B 站二维码登录、Cookie 状态检查和退出登录；可以配置定时拉取间隔、站点同步间隔及过滤关键词。
- **缩略图与性能调度**：为原图生成统一 thumb 缩略图（默认短边 368px、WebP 质量 50，沿用 small 存储路径），配合页面按需加载和本地索引；前台浏览拥有更高优先级，后台拉取、清理、索引和重复检测会主动让行。

## 效果展示

图库首页用本地模拟数据和示例插画，在项目页面中截取。其余截图使用 <code>docker_app/scripts/seed_review_data.py</code> 生成的隔离数据。截图不包含真实账号、二维码或个人媒体。

![图库浏览与筛选](docs/images/gallery.png)

图库首页展示动态卡片、Live Photo 标记、收藏入口、来源筛选和智能相簿导航。

![媒体查看器](docs/images/viewer.png)

查看器支持上一张、下一张、删除和关闭等操作；图中媒体为占位图片。

![待审核页面](docs/images/review.png)

待审核页面展示命中过滤规则的示例动态，可选择查看原始动态、放行下载或永久忽略。

![任务队列页面](docs/images/tasks.png)

任务队列集中显示当前状态、后台任务、时间和日志详情入口。

## 部署指导（Docker Compose）

> **提示**：如果你不熟悉 Docker 或不想处理部署细节，可以将本项目地址发送给你的 Agent，请它协助完成部署。

### 源码构建启动

需要 Docker Engine 和 Docker Compose v2。命令从仓库根目录执行：

~~~bash
mkdir -p storage/config storage/data
docker compose -f docker_app/docker-compose.example.yml up -d --build
~~~

应用启动后访问 <http://localhost:7860>。源码 Compose 文件会把仓库挂载到容器 <code>/workspace</code>，运行时数据保存在仓库的 <code>storage/</code> 下。

常用运维命令：

~~~bash
# 查看容器状态
docker compose -f docker_app/docker-compose.example.yml ps

# 查看最近 200 行日志并持续跟踪
docker compose -f docker_app/docker-compose.example.yml logs -f --tail=200

# 升级源码并重新构建
git pull
docker compose -f docker_app/docker-compose.example.yml up -d --build

# 停止并移除容器（不会删除 storage/）
docker compose -f docker_app/docker-compose.example.yml down
~~~

Compose 中的关键环境变量如下：

| 变量 | 默认示例 | 作用 |
| --- | --- | --- |
| <code>APP_REPO_ROOT</code> | <code>/workspace</code> | 容器内仓库根目录，供采集脚本和旧数据导入使用 |
| <code>APP_STORAGE_ROOT</code> | <code>/workspace/storage</code> | 应用运行时数据根目录 |
| <code>APP_THUMBNAIL_WORKERS</code> | <code>1</code> | 缩略图后台处理并发数，NAS 可按资源情况调整 |
| <code>APP_SECRET_KEY</code> | 未设置时使用内置开发默认值 | 可选的应用密钥；长期部署或对外开放时请设置自定义值 |
| <code>TZ</code> | <code>Asia/Shanghai</code> | 容器时区，影响任务时间和动态显示时间 |

### AMD64 NAS 构建与导入镜像

v12.45 在贴文详情里为每张实况照片显示 Live Photo 角标，方便在混合贴文中辨认。

v12.44 将整帖和单张删除持久化到服务器，任务队列显示进度，支持刷新、关页和服务重启后续办。Immich 整帖图片按目录批量核对，保留原件身份和回收站状态检查。详见[删除队列与性能对照](docs/gallery-interaction-performance.md#后台删除与-immich-核对)。

v12.43 优化图库首屏滚动、大图预览与相邻图片切换，统一卡片封面和多步确认按钮的位置，更新抓取图标。v12.42 修复小红书视频被通用二进制响应类型误拦的问题，分开统计新增下载与历史重试。v12.41 兼容小红书「赞过」和「点赞」页签，等待首屏数据后再翻页。Chromium 启动和退出时自动检查失效锁，保留登录数据。v12.40 退订 UP 主时同时删除相关内容。联动时，已归档贴文移入 Immich 回收站，待审贴文在本地清理。v12.39 修复退订后重启和定时拉取自动补回默认订阅的问题。v12.38 修正最近更新中的视频图标和数量，补齐视频卡片与手机播放器的整帖删除、确认和取消按钮。v12.37 将定时、手动和升级数据库备份统一限制为最新两份有效快照，修复图库硬链接缺少 Immich 映射时无法移入回收站的问题。v12.36 支持按更新组一键归档，所有组迁移结束后合并通知 Immich 扫描。任务队列新增状态筛选、历史搜索与移动端紧凑布局。v12.35 新帖先进入待审区，在「最近更新」点击「已阅」后后台归档。启用 Immich 缩略图时停用图库查重。站点同步跳过已删除素材和 MJK 推荐小图。v12.34 优先使用文章发布日期，重启后延续站点同步计划，复用实况原封面并清理旧倒放与空目录。v12.33 精简离线镜像，修复联动删除后返回贴文列表时的闪烁与跳位。v12.32 修复 Immich 联动删除时预览映射与原件不一致的问题。v12.31 修正 Live Photo 播放时机。缩略图保持静止，打开或切换大图时沿用已选播放模式。v12.30 新增 Rust 缩略图头部检查和订阅新增后自动请求 Immich 扫描，改进实况自动播放、瀑布流滚动、连续删除与预览图重试。v12.29 精简手机顶栏和右滑菜单，增加贴文进出时的标题栏过渡。v12.28 修复详情背景、缩略图清晰度切换和上下翻图时的闪烁。手机顶栏贴合安全区，可从图库中部右滑打开侧栏。主进程新增 Rust 内存管理。v12.27 为 Immich 自动堆叠加入 Rust 流式处理。v12.26 新增 Immich 连接设置、缩略图缓存和回收站同步，支持本地回退。此前版本将小红书短视频封面放在视频目录的 `.covers` 中，保留图文和实况照片，修正多种实况标识冲突。首次启动会备份数据库，核对并合并旧副本，详情见下方「小红书个人点赞」。图库引用变化时自动重新核对待清理文件，查重操作按分组校验，并包含移动端导航和查看器触控修复，以及连续浏览与资源加载的响应优化。验证范围见[移动端触控审查](docs/mobile-touch-review.md)与[前端响应审查](docs/frontend-responsiveness-review.md)。使用以下命令构建 Linux amd64 镜像及 tar：

~~~bash
docker build --platform linux/amd64 -f docker_app/Dockerfile -t zzs-bili-gallery:runtime-amd64 .
mkdir -p dist
docker buildx build --platform linux/amd64 --provenance=false -f docker_app/Dockerfile.patch --build-arg PATCH_BASE_IMAGE=zzs-bili-gallery:runtime-amd64 -t zzs-bili-gallery:12.45-amd64 --output type=docker,dest=dist/zzs-bili-gallery_v12.45_amd64.tar,compression=zstd,compression-level=20,force-compression=true .
docker load -i dist/zzs-bili-gallery_v12.45_amd64.tar
~~~

精简步骤使用 Docker Buildx 的本机 Docker 驱动。仅更新应用代码时，可跳过第一步，把 `PATCH_BASE_IMAGE` 指定为本机已有的兼容镜像（本版使用 `zzs-bili-gallery:12.44-amd64`）。更改依赖、原生组件或浏览器后要重新构建基础镜像。第二步合并旧层，重新复制应用和内置浏览器服务，去除调试信息、字节码和重复的 FFmpeg 二进制。视频处理和小红书媒体检查共用系统 FFmpeg，保留 ffprobe。导出的标准 Docker tar 内部使用 Zstandard 压缩层，目标引擎需支持这种格式。旧引擎可将导出参数中的 `compression=zstd,compression-level=20` 换成 `compression=gzip,compression-level=9`。

镜像 tar 不纳入 Git 工作树，不自动创建 Release。取得同版本镜像包后复制到 NAS，同时使用当前仓库的 Compose 和浏览器沙箱配置，保留 `docker_app/docker-compose.nas-amd64.yml` 与 `docker_app/xhs_worker/seccomp_profile.json` 的相对位置。在镜像包所在目录执行：

~~~bash
docker load -i zzs-bili-gallery_v12.45_amd64.tar
docker image inspect zzs-bili-gallery:12.45-amd64 --format '{{.Os}}/{{.Architecture}}'
~~~

启动前必须编辑 <code>docker_app/docker-compose.nas-amd64.yml</code> 的 <code>volumes</code>。文件中的示例宿主机路径是占位配置，请改成 NAS 上真实、可写的目录，并保留容器目标路径：

~~~yaml
volumes:
  - /your/nas/path/rc-webgallery/config:/storage/config
  - /your/nas/path/rc-webgallery/data:/storage/data
~~~

<code>/storage/config</code> 至少保存 <code>app.db</code>，<code>/storage/data</code> 保存图片、Live Photo、缩略图和其他运行时媒体。升级镜像时不要删除这两个宿主机目录。

确认路径后，从仓库根目录启动：

~~~bash
docker compose -f docker_app/docker-compose.nas-amd64.yml up -d
docker compose -f docker_app/docker-compose.nas-amd64.yml ps
docker compose -f docker_app/docker-compose.nas-amd64.yml logs -f --tail=200
~~~

NAS Compose 已将容器端口 <code>7860</code> 映射到宿主机 <code>7860</code>，访问地址为 <code>http://NAS地址:7860</code>。之后的停止、重启和升级命令：

~~~bash
# 停止并移除容器，保留宿主机数据卷
docker compose -f docker_app/docker-compose.nas-amd64.yml down

# 载入新 tar 后重建容器
docker load -i zzs-bili-gallery_v12.45_amd64.tar
docker compose -f docker_app/docker-compose.nas-amd64.yml up -d
~~~

NAS Compose 使用 <code>APP_REPO_ROOT=/workspace</code>、<code>APP_STORAGE_ROOT=/storage</code>、<code>APP_THUMBNAIL_WORKERS=1</code> 和 <code>TZ=Asia/Shanghai</code>。如果改动了环境变量或宿主机路径，重新执行 <code>up -d</code> 即可让 Compose 重建容器。

## 开发信息

### 目录与架构

~~~text
.
├── bili_9pics_downloader.py        # B 站九图动态采集
├── LivePhoto/                      # Live Photo 采集脚本与记录
├── docker_app/
│   ├── app/                        # FastAPI、SQLite、采集/同步/图库服务
│   ├── app/templates/              # Jinja2 页面模板
│   ├── app/static/                 # Alpine.js、原生 JavaScript 与 CSS
│   ├── rust/                       # indexer 与 media-worker Rust sidecar
│   ├── scripts/                    # 启动、占位数据和页面截图脚本
│   ├── tests/                      # Python 测试
│   ├── Dockerfile
│   └── docker-compose*.yml
└── storage/                        # 本地运行时数据，不纳入版本控制
~~~

应用后端使用 Python 3.12、FastAPI、Uvicorn、Jinja2、SQLite、APScheduler、Pillow、Requests、BeautifulSoup/lxml 和 qrcode；前端使用 Jinja2 模板、原生 JavaScript、CSS 及仓库内置的 Alpine.js；媒体探测、索引和部分后台工作由 <code>docker_app/rust/</code> 中的 Rust sidecar 辅助。

运行时目录约定为：

- <code>storage/config/app.db</code>：媒体、任务、审核、过滤日志与来源记录；升级后设置和订阅位于 <code>control.db</code>，浏览索引位于 <code>browse.db</code>。备份和恢复时保留整个配置目录。
- <code>storage/data/images/</code>：普通图片及其缩略图。
- <code>storage/data/livephoto/</code>：Live Photo 视频、封面和缩略图。
- <code>storage/data/</code> 下的其他目录：头像、缓存和应用维护数据。

大图库升级入口位于“设置 → 维护 → 数据检查”。数据库模块、媒体目录迁移、独占进度页、备份与中断恢复说明见 [数据结构升级](docs/data-layout-upgrade.md)。旧库不会自动移动媒体；升级前请保留同一时点的配置与媒体备份。

### 本地开发与测试

~~~bash
cd docker_app
python3 -m venv .venv
. .venv/bin/activate
pip install -r requirements-dev.txt
PYTHONPATH=. APP_REPO_ROOT=.. APP_STORAGE_ROOT=../storage \
  uvicorn app.main:app --host 127.0.0.1 --port 7860
~~~

<code>requirements-dev.txt</code> 在运行时依赖之外加装 <code>pytest</code> 与 <code>httpx</code>；生产镜像只安装 <code>requirements.txt</code>。

在另一个终端运行测试：

~~~bash
cd docker_app
PYTHONPATH=. .venv/bin/pytest -q
~~~

页面审查截图使用隔离占位数据。<code>review_capture.sh</code> 当前针对 macOS 的 Lima Docker 流程：需要本机已有可运行的 <code>limactl</code>、Lima 的 <code>lima-docker</code> context、Docker、Playwright 浏览器和审查镜像；脚本会在 <code>docker_app/review/&lt;时间戳&gt;/</code> 下生成临时运行目录与截图：

~~~bash
bash docker_app/scripts/review_capture.sh zzs-bili-gallery:12.45-amd64
~~~

脚本内部调用 <code>seed_review_data.py</code>，不会读取真实 <code>storage/</code>。如果只需要生成占位数据库和媒体，可单独执行：

~~~bash
docker_app/.venv/bin/python docker_app/scripts/seed_review_data.py \
  --storage-root /tmp/rc-webgallery-review
~~~

当前应用版本由 <code>docker_app/app/version.py</code> 中的 <code>APP_VERSION = "12.45"</code> 定义；对应 NAS 镜像标签为 <code>zzs-bili-gallery:12.45-amd64</code>，镜像包文件名为 <code>zzs-bili-gallery_v12.45_amd64.tar</code>。

## 普通站点与 Immich

v12.24 起，普通站点的原图保存在 `data/sites`。ZZS 用硬链接在 `data/images` 保留原来的图库路径，两个文件名共享同一份数据。请勿通过任一路径原地修改图片。文件系统不支持硬链接或跨挂载时，新同步回退到复制，已有文件保留。

首次启动按来源、帖子和文件名查找旧副本，早期无索引的 `bilibili-unknown` 目录可按同来源查找。只有逐字节相同的副本才会原子替换为硬链接。检查 `config/site-mirrors-v1.json` 的合并和跳过数量，发生文件错误时另写 `.retry.json` 并在下次启动重试。

Immich 按路径收录文件。保留 `/zzs/sites`、`/zzs/images` 和实况目录，核实站点原图可用后，给对应外部库增加以下图库副本排除规则并重新扫描。若有跳过项，先核对原图和相册引用。不要清空整个站点目录。

- `**/images/site_*_*/**`
- `**/images/bilibili-site-*/*/site_*_*/**`
- `**/images/bilibili-unknown/*/site_*_*/**`

### 引用 Immich 缓存

在 **设置 → 界面 → 引用 Immich 缓存** 中启用，默认关闭。把 `data/images`、`data/sites`、`data/livephoto` 接入 Immich 外部库。若已导入整个 `data`，请在外部库中排除 `**/Waiting/**`，避免 Immich 自行扫描待审内容。ZZS 容器需要能访问 Immich，两个服务应看到同一批原文件。

1. 展开 **连接设置**，填写 ZZS 可访问的服务器地址（例如 `http://immich-server:2283`，可省略 `/api`）和外部库所有者的 API 密钥。缓存引用需要 `asset.read`、`asset.view`。
2. 点击 **自动识别并保存**。ZZS 会从图库和站点原文件中抽样，通过 [Immich 的媒体搜索接口](https://github.com/immich-app/immich/blob/main/server/src/controllers/search.controller.ts) 核对相对路径、媒体类型和可用的文件大小，自动确定外部库及挂载路径。只有一个匹配位置时直接保存，有多个时点选对应位置。无需修改 Compose 或重启。
3. 勾选“我确认项目图库已接入 Immich”，点击“检测并启用”。ZZS 会核对库、路径和媒体类型，识别普通站点硬链接、实况配对和小红书视频封面。至少匹配一项且试读成功才切换。查看匹配数和总数，未覆盖的图片暂时显示原图，视频可使用已有封面。首次全量匹配，之后约每 5 分钟按 Immich 的更新时间增量同步。拉取本身不会通知 Immich。点击更新组顶部操作栏的「已阅」后，ZZS 在所有排队组迁移和清理结束、且至少有一条归档成功时，统一请求[扫描已绑定的外部库](https://github.com/immich-app/immich/blob/main/server/src/controllers/library.controller.ts)。这一步需要管理员密钥具备 `library.update` 权限。扫描由 Immich 异步执行。ZZS 在提交后约 15、60、180 秒补查增量，随后沿用常规同步。未启用缓存或没有新增时不请求扫描。手动“重新检测”和卸载缩略图前仍会核对全库，设置页匹配数和可清理量以最近一次全量检测为准。
4. 需要释放空间时，核对文件数和估算大小，点击“卸载本地缩略图”并再次确认。后台重新比对两边的索引，逐个下载并解码对应的 Immich 缩略图，只删除仍匹配、未变化的 ZZS `.thumbs` WebP 文件。无法读取、未匹配或受保护的文件保留。任务中断前已删除的文件不会自动恢复，可重新检测后继续。原图、视频、封面、实况配对、订阅图标和 Immich 资产均保留。

如果识别失败，先确认 ZZS 有原文件且 Immich 已扫描这些文件，然后重试。也可在 **高级设置 → 手动指定图库** 中填写外部库 UUID 和挂载路径（Immich 容器中对应 ZZS `data` 的绝对路径）。手动列出外部库才需要[管理员的 `library.read` 权限](https://github.com/immich-app/immich/blob/main/server/src/controllers/library.controller.ts)。没有唯一匹配时，ZZS 会保留原配置。

连接设置单独保存到服务端的 `config/immich-connection.json`。文件内含明文密钥，请限制配置目录和备份的访问权限，通过可信网络或 HTTPS 打开设置。页面只显示密钥是否已配置。留空保留原密钥，换地址需重新输入。缓存启用时可更新密钥，更换服务器、外部库或路径前请先关闭联动和缓存。

页面保存的配置优先于原有部署配置。点击 **移除配置** 并确认后，恢复读取 `ZZS_IMMICH_API`（须包含 `/api`）、`ZZS_IMMICH_LIBRARY`、`ZZS_IMMICH_ROOT` 和 `config/immich-cache.key`、`config/immich-trash.key`。自动堆叠仍使用独立部署配置及 `config/immich-stacks.key`。

启用后可在同一卡片选择 **图片画质**。设置仅保存在当前浏览器。

| 模式 | 图库和详情 | 全屏查看 |
| --- | --- | --- |
| 智能自适应（默认） | 图库先用小图，滚动停稳约 200 毫秒后，按实际显示尺寸、屏幕像素密度和小图分辨率给可见卡片升级。详情使用高清预览。浏览器报告节流时优先小图 | 优先预览，放大或点“原图”再加载原文件 |
| 节省流量 | 优先小图 | 优先小图，仍可手动看原图 |
| 高清优先 | 可见卡片和详情优先高清预览 | 优先预览，按需加载原图 |
| 原图优先 | 与高清优先相同 | 打开当前图片就加载原文件 |

Immich 提供 [ThumbHash](https://github.com/evanw/thumbhash) 时，可见图片在加载前显示低分辨率占位。旧索引可通过“重新检测”补齐。ZZS 会合并同一图片同一档位的并发请求，每个服务进程最多同时读取 6 个预览资源，其中高清预览最多 2 个。普通浏览检查编码格式、尺寸和部分文件结构，避免在服务端展开整幅像素。启用和卸载本地缩略图前仍进行完整解码。某一档缺失时尝试另一档，20 秒内跳过缺失档位。两档都不可用、匹配失效或 Immich 连接失败时，可能直接读取本地原图或已有视频封面，节省流量模式也可能产生原图流量。

启用期间，图库和详情通过 ZZS 后端读取 Immich 缩略图，不在 ZZS 保存图片副本，也不生成本地图库缩略图。私有文件 `config/immich-cache.sqlite3` 保存开关、路径映射、占位图编码、检测结果和清理清单。原图查看、视频播放及配对仍使用项目原文件。点击“关闭并补建”后，ZZS 复用现有缩略图并补齐缺失项，完成后切回本地。请先预留磁盘空间。

### 双向回收站

引用 Immich 缓存后，在同一设置卡片勾选“我确认两端同步删除和恢复”，点击“开启联动”。默认关闭。默认复用主密钥，此时还需 `asset.delete` 权限。也可在 **高级设置** 中勾选 **为回收站单独配置密钥**，填写该外部库所有者具有 `asset.read` 和 `asset.delete` 权限的密钥，再点击 **保存连接**。

- ZZS 删除已归档贴文或其中一组媒体时，会先核对 Immich 外部库、原件路径、文件及配对，再请求移入回收站。若本地缺少映射，会按精确路径查询 Immich。站点贴文还会核对同一篇文章下的原件和图库硬链接。核对期间不触发全库扫描。无法唯一确认、文件已变化或服务不可用时，取消本次贴文操作。
- 批量任务按贴文执行，出错前已完成的项目可逐组恢复。仅在 ZZS 图库主动删除小红书整帖时会尝试取消原帖点赞。单组删除、查重清理、Immich 侧操作和恢复均不改变点赞。
- 在订阅管理中选择“退订并删除内容”，确认后将后台清理该 UP 主的全部贴文，包括收藏。已联动时，已归档内容移入 Immich 回收站，待审内容在本地永久删除。未联动时，全部内容在本地永久删除。中途失败会保留订阅记录，解决错误后可再次退订。只想停止拉取并保留内容时选择“暂停订阅”。
- 开启后，侧栏会出现 **Immich 回收站**。约每分钟拉取媒体变更和指定库的回收站列表，也可点击“立即同步”。任一端恢复后，ZZS 会重新显示对应图片组。旧“内容垃圾桶”继续用于原有采集拦截记录。清空内容、清空站点和屏蔽站点贴文会直接清理文件，联动时暂停这些操作。关闭联动前，请先恢复或在 Immich 中处理完回收站内的项目，并等待同步完成。
- 保留天数读取自 Immich，过期和清空由 Immich 执行。列表时间为 ZZS 首次记录时间。ZZS 不会再次删除原文件，已确认清空的项目保留隐藏记录。Immich 对可写外部库的清空操作可能删除共享原文件，只读挂载或剩余硬链接可能导致文件仍在磁盘上，甚至被再次收录。请核对 [Immich 外部库说明](https://docs.immich.app/FAQ/) 和挂载权限。

### v12.25 可选的跨帖自动堆叠

如果 Immich 将 ZZS 的 `data` 挂载为 `/zzs`，可给 ZZS 配置 `ZZS_IMMICH_API`（包含 `/api` 的可信内网地址）和 `ZZS_IMMICH_LIBRARY`（外部库 UUID）。将仅有 `duplicate.read`、`stack.read`、`stack.create` 权限的独立密钥放入私有文件 `config/immich-stacks.key`，不要将密钥写进 Compose 或提交到仓库。默认关闭。移除配置并重启即可停用，已建堆叠仍保留。

启动后及每 6 小时读取 Immich 查重组和已有堆叠。只在指定库、同一来源类别内逐字节核对普通站点图片、B 站图片、小红书图片及小红书独立短视频。相同文件通过硬链接共享空间，未堆叠的相同条目自动堆叠。保留各自的文件名、来源、标签和相册关系，不删除资产。跳过实况配对、已编辑、已归档和离线条目。不会拆开或改组已有堆叠。如需手动取消自动堆叠并长期分开显示，先关闭自动处理。

最近一次检查结果保存在 `config/immich-stacks.json`。任务依赖 Immich 完成扫描和查重，未被 Immich 分组的跨帖图片不会自动处理。不同编码、裁剪或分辨率的相似图不自动合并。请避免通过任一路径原地修改共享文件。

在 Docker 镜像中，`immich-stream` 使用 Rust 逐组读取两个未分页接口，剔除与匹配无关的 EXIF 等字段。只有两份响应都完整解析后才开始比对。临时文件仅保存必要字段，任务结束后关闭并删除。已堆叠 ID 与站点硬链接清单使用临时 SQLite 数据库。请给容器临时目录预留空间。源码环境未安装该程序时自动使用 Python 逐组读取。

## 服务端内存

Linux 镜像使用 Rust 管理主进程的空闲堆页和 Immich 下载缓冲区。每 10 秒采样一次。连续浏览时，匿名内存达到 160 MiB 可尝试归还空闲堆页，至少间隔 20 秒，后续需从低点增加 16 MiB。空闲 20 秒且匿名内存达到 80 MiB 时，可清理 Python 循环引用并归还空闲页，至少间隔 30 秒，重复回收需从低点增加 8 MiB。浏览器和小红书工作进程各自管理内存。

Immich 下载按单个缩略图最多 8 MiB、预览图最多 16 MiB 预留缓冲区。合计预算通常为 48 MiB，主进程匿名内存达到 160 MiB 时收紧至 24 MiB，低于 128 MiB 后恢复。正在下载的图片可以继续完成。预算仅覆盖下载中的压缩图片，进程和容器的总占用还包括其他数据。

`/api/health` 的 `main_memory` 报告后端、主进程常驻内存、匿名内存、历史峰值、下载预算、最近回收方式和回收前后读数，容量单位为 KiB。可读取容器 cgroup 时还会分别报告容器总量、匿名内存和文件缓存。缺少原生库的本地开发环境沿用 Python 空闲回收。

## 浏览性能

浏览常规 JPEG、WebP 缩略图时，Rust 直接检查压缩数据的格式、尺寸和边界。其他格式和不支持的头部使用 Pillow。检测启用和清理前仍需完整解码。前端优先加载屏内图片，临时降级的预览图会在服务端冷却期结束后尝试恢复。打开贴文时缩略图保持静止。点开大图或上下切换到实况照片时按播放模式自动播放，选择“不播放”后保持静止。鼠标悬停预览可在设置中单独关闭。

## 手机浏览

在图库空白处或图片上向右滑动，或点左上角菜单，即可打开侧栏。按钮、输入框和横向滚动区域保留各自的操作。手机竖屏顶部可直接切换内容来源。点“筛选”后，可按月份和来源缩小范围。在设置顶部下拉菜单切换分组，右侧按钮保存当前设置。Immich 的连接配置仍在“界面与媒体”内单独保存。

## 小红书个人点赞

### v12.25 单份归档与 Immich

短视频的同序号封面（含本地截取的封面）存放在视频目录下的 `.covers/`。ZZS 仍能显示封面，Immich 排除 `**/.covers/**` 后只收录视频和其他独立图片。首次启动自动备份数据库并迁移已确认的封面。迁移使用同一文件系统的硬链接切换路径，提交数据库引用后移除旧路径，不保留第二份。目标文件冲突、无硬链接支持或归属不明确时保留原件，迁移结果见 `config/xhs-video-covers.json`。请勿按文件名排除所有首图。

Live Photo 的静态图是主图，保留在 `images`，伴随视频存入 `livephoto`。新配对会同步已有的 Apple MediaGroupUUID 和内嵌 ContentIdentifier。[历史实况兼容修复](docs/livephoto-pairing.md#外部图库兼容修复)需单独触发。

小红书下载先写入 `data/temp/xhs/*.part`，校验后原子移动至 `data/images`（图片）或 `data/livephoto`（实况和普通视频）。下载记录和图库指向同一文件。中断时保留已完成的媒体，启动时清理未完成的临时文件。同篇普通图文中完全相同的静态图只收录一次。不同笔记保留各自的内容关系，文件系统支持时用硬链接共享相同普通图片的数据。实况保留各自的配对标识。

首次启动先备份数据库，再按来源、笔记、序号、媒体类型和校验值核对历史副本。切换引用成功后只清理已验证的旧副本，结果见 `config/xhs-single-copy.json`。已删除、未完成、无归档或校验异常的唯一下载文件保留待处理。请勿手动清空 `sites`，其他站点可能直接引用它。

Immich 外部库已有 `/zzs/images`、`/zzs/sites` 时，增加 `/zzs/livephoto/xhs-<来源编号>` 并排除 `**/sites/xhs-*/**`、`**/temp/**`、`**/.thumbs/**`、`**/.covers/**`、`**/.source_covers/**`、`**/.reverse/**` 和 `**/.livephoto-*/**`，然后重新扫描该库。实况视频和图片需属于同一用户。

小红书浏览器内置于主应用，首次在真实页面手动扫码，后续复用私有浏览器配置目录。主应用不读取或导出 Cookie。此功能只归档本人点赞，不支持他人点赞、发布或自动点赞；登录失效、验证码、平台限制和网页结构异常会停止任务，等待人工处理。页面适配尚需使用者在自己的账号环境验证，不能将合成测试当作真实账号验收。

“启动扫码登录”默认在订阅卡片内显示二维码，过期会自动刷新；扫码确认后应用检测到登录即自动完成收尾。检测到验证码时自动展开同一 Chromium 会话的验证画面，优先截取验证码区域，无法定位时显示完整页面；也可随时点击“打开验证画面”或在画面中切换“显示完整页面”。支持人工点选、拖动、文字输入、退格与回车，拖动轨迹在松开后按操作时序回传。验证画面通过普通 HTTP 请求更新，不依赖 noVNC 脚本、WebSocket 或额外登录端口；跨域验证码仍留在原浏览器中运行，不复制第三方验证模块。操作说明收纳在“？”中，失败和过期会直接显示提示。小红书返回 IP 风险等安全限制时会展示实际页面和限制提示，这类限制需要按平台提示处理，显示画面不能代替平台放行。

### 开箱使用

主镜像内置浏览器。按前文使用默认 NAS Compose 启动即可，整个应用只有一个容器和网页端口 `7860`；不需要另外部署浏览器服务、创建密钥、映射登录端口或设置 SSH 转发。源码部署也使用默认的 `docker-compose.example.yml`。

升级时导入新镜像，使用本版本部署包中的 `docker_app/docker-compose.nas-amd64.yml`，保留原来的两条配置、数据挂载路径，然后正常重建主容器。部署包中的 `docker_app/xhs_worker/seccomp_profile.json` 与 Compose 保持相对位置；默认配置会自动使用它启用 Chromium 沙箱。

首次启动自动在持久化配置目录下初始化 `xhs-private/`，保存浏览器 Profile、账号摘要盐和内部通信密钥。此目录及其密钥保持私有权限，整个配置目录不对 HTTP 静态文件接口开放。升级和重建时保留原配置挂载，登录状态会继续复用；备份时备份整个配置目录，恢复浏览器数据前先停止容器。浏览器进程以非 root 身份运行；主服务负责自动启动、异常重启和退出清理，浏览器及内部通信端口仅监听容器回环地址。Chromium 沙箱依赖 NAS 内核支持，出现异常时页面显示错误，不会自动关闭沙箱继续运行。沙箱配置基于 [Playwright 官方 Docker 指引](https://playwright.dev/python/docs/docker)。

浏览器异常关闭时，Playwright 会通知服务检查残留锁。容器重建后和每次启动 Chromium 前也会检查。空闲时不轮询，扫码登录和同步会话按各自的超时时间回收。

服务取得配置目录的独占锁后，只清理失效的 `SingletonLock`、`SingletonSocket` 和 `SingletonCookie` 符号链接。登录 Cookie 数据库、账号绑定和浏览器配置会保留。若仍有进程使用该目录，或无法确认锁的归属，服务会提示 `PROFILE_BUSY`。请检查是否有其他容器共用配置目录，无需清空浏览器数据。

### 旧容器升级后的浏览器启动检查

仅替换镜像会保留旧容器的安全限制。若启动扫码时报“容器配置阻止了浏览器沙箱”，在部署包目录保留原有配置、数据挂载路径，使用随包默认配置重建一次主容器：

```bash
docker compose -f docker_app/docker-compose.nas-amd64.yml up -d --force-recreate
```

随包的 `docker_app/xhs_worker/seccomp_profile.json` 与 Compose 保持相对位置即可，无需单独启动服务。二维码取自内置 Chromium 打开的官方登录页，完整登录窗口显示的也是容器内画面，不需要本机另装浏览器。启动失败时，小红书 tab 会显示脱敏原因与处理建议；不会自动关闭 Chromium 沙箱。

### 媒体归档与视频播放

本人点赞的笔记默认全部允许归档，不使用 B 站或普通站点的关键词、白名单和自动审核规则。旧版被这类规则拦截的笔记会重新排队；用户主动删除、屏蔽或移入垃圾桶的内容继续保留该操作。

笔记媒体从官方页面的完整详情数据读取，不采集正文中的表情、头像或列表占位图。无法确认完整图片清单或视频地址时保留为待解析，不标记为已归档。升级后，旧版浏览器来源已归档的笔记会重新进入待修复队列；点击该来源的“重试媒体”，可重新读取并替换旧的错误归档。

每个小红书订阅提供“完全重置抓取”按钮，连续三次确认后清除此来源的媒体、收藏、扫描与任务历史，保留登录与来源设置，恢复首次拉取状态并重新开始；有执行中或排队任务时须先停止。

小红书贴文的删除操作先清理本地内容，并在后台尝试取消原帖点赞；取消失败不会恢复本地内容，结果写入任务记录。其他来源的垃圾桶操作不变。

“查看最近 50 条笔记”的标题打开应用内归档；尚未归档时会提示重试媒体。小红书视频笔记使用独立播放浮窗，打开即尝试静音播放，可使用原生播放控件开启声音；关闭浮窗会停止播放。未知发布日期显示未知，不使用 1970 年占位日期。

### 首次登录和订阅

1. 打开“订阅管理 → 小红书 → 我的点赞”，点击“启动手动登录”。
2. 页面会直接显示登录二维码，用小红书 App 扫码并在手机上确认；二维码过期自动刷新，检测到登录成功后自动完成收尾，也可随时点“完成扫码”。拿不到二维码或需要过验证码时，点“打开完整登录窗口”人工操作，弹窗被拦截时可用“在当前页面打开”。无需输入远程桌面密码；登录会话十分钟后自动关闭。完整登录窗口的画面使用镜像内打包的单个脚本，不依赖外部 CDN；出现组件加载错误时会显示请求状态，HTTP 503 表示镜像缺少组件，需要更新完整镜像。
3. 登录后账号标识自动填入创建表单；填写首次拉取条数、锚点数和独立刷新周期，创建来源。
4. 在该来源中确认本人账号、点赞页可翻页及访问规则。只有实际确认排序稳定时才勾选“启用锚点早停”；未确认时使用保守完整扫描。点击“验证本人点赞源”后可立即同步，也可单独开启自动刷新。

小红书不继承站点代理、系统环境代理或 B 站刷新周期。基础周期至少 23 分钟，每次任务完成后重新抽取提前或延后 1–22 分钟的偏移。首次拉取条数始终可修改；变更后下次同步按新上限重新扫描，跳过旧锚点并复用已下载文件。首次读取达到条数上限时记为部分扫描；页面完整性可靠时会保存本轮前部笔记为锚点，已确认排序稳定的来源下轮即可使用锚点早停，不要求先读完整个点赞列表。定期完整核对从首次限量基线或最近一次完整扫描起算，普通增量命中不会推迟核对。旧版已标记首次完成但没有检查点的来源，会在下次同步按首次条数重建锚点。首次限量扫描和正常锚点早停均不据此判断旧点赞已取消。增量扫描翻过 2 倍首次拉取条数（设为“不限”时按 1000 条计）仍未命中任何锚点时按止损结束，本轮前部笔记提交为新锚点，下一轮即可恢复早停；止损轮不算完整快照，同样不取消旧点赞。扑空轮在读过的笔记中发现与锚点同作者且标题吻合的笔记（疑似作者删旧发新、更换了笔记 ID）时视同触底：超过首次拉取条数后即提前结束并按本轮前部刷新锚点；标题比对仅作止损信号，不参与锚点 ID 命中判定。仅可信自然末页会更新取消点赞状态，保留本地归档和收藏。还可使用“忽略锚点完整扫描”进行核对。

当前版本优先尝试小红书提供的原始视频 Key 与可用的 screencast 资源，再选择其他视频流，并将疑似带水印的流降为回退选项。原始流只做短时探测，失败或超时后自动回退到可播放流，单个媒体项受总时长预算约束，不会拖住整次同步；媒体失败会保留具体原因（如来源不可用、类型不符、超时或解码失败），不再统一显示为浏览器服务错误。是否能取得无水印版本取决于笔记实际提供的资源，仍需使用真实笔记样本验证。未知资源先保留解析待办；可用“重试媒体”重新解析过期地址，已下载成功的文件不重复下载。“检查本地归档”离线核对正式归档与下载时记录的校验值，实况采用配对后的校验值，将缺失或损坏项保留为待重试，不访问小红书。图文、视频封面与明确存在的 Live Photo 分别归档；普通视频不计为 Live Photo。实况视频按小红书网页端的真实结构探测：优先读取图片条目自带的 `stream`（各编码的 `masterUrl` 与 `backupUrls`），兼容把视频放在 `live_photo` 子对象里的旧形态，并与视频笔记共用同一套无水印排序、原始流短探测与备用地址回退预算。SSR 快照里看不到实况流时会再多等几次 `/v1/feed` 响应，避免实况被静默丢掉；实况取不到只记该条失败并保留静态图，不会连带整篇笔记归档失败，解析诊断会区分“载荷里确实有实况线索”与“本来就没有实况”。本人点赞笔记不经过普通站点的关键词过滤；手动排除仍生效。

Live Photo 以同序号的静态图和 MP4 视频分别保存，并在图库中配对播放。载荷声明实况但缺少视频地址，或视频下载失败时，静态图仍可归档，笔记显示“静态图已归档，实况待重试”，不会误记为全部完成；“重试媒体”会重新解析并补齐实况，复用已经下载成功的文件。升级后，旧版浏览器来源中已完成的图文笔记会一次性重新检查实况，保留本地文件，无须完全重置抓取。格式与验证说明见 [小红书 Live Photo](docs/xhs-livephoto.md)。

任务统一进入任务中心，支持暂停、继续、取消、重试并遵循前台优先级。主应用重启会将未结束的小红书任务标记为可重试，清理孤立 `.part` 文件；已提交笔记、待办与读取锚点保留。注销登录态需要确认，只清除私有浏览器 Profile 并停用对应来源，既有图库文件不删除。

也可直接导入净化的 [Manifest v1 示例](docs/examples/xhs-manifest.example.json)。清单最多 4 MiB，不能包含 Cookie、认证头、签名 URL 或 `xsec_token`；手工清单不会改变扫描锚点或推断取消点赞。

## 内网自动跳转

在“设置 → 网络”中可分别配置“采集代理”和“内网访问”。取消“共用代理 IP”时，“代理 IP”和“内网 IP”是两个独立输入框，各自保存；勾选后内网使用代理 IP，原先的独立内网 IP 仍会保留。内网访问支持开关自动跳转及设置服务端口和协议，点击“保存”后写入同一份 `config.json`。默认关闭。也支持直接编辑配置文件；设置页重新打开后读取文件最新值。

当前网页通过 RFC1918 IPv4 或 IPv6 ULA 地址访问时，页面四周显示彩虹边缘；该提示与自动跳转开关独立，不代表代理状态。域名访问和回环地址不显示。边缘使用静态渐变，不增加持续动画开销。

应用启动时会在持久化配置目录创建 `config.json`。源码部署路径为 `storage/config/config.json`；NAS Compose 中为容器内的 `/storage/config/config.json`（对应你挂载的宿主机配置目录）。可参考 [配置示例](docker_app/config.example.json)：

```json
{
  "intranet_auto_redirect_enabled": false,
  "intranet_use_proxy_host": false,
  "intranet_redirect_host": "192.168.31.221",
  "intranet_redirect_port": 7777,
  "intranet_redirect_protocol": "http",
  "https_auto_http_enabled": false,
  "https_redirect_http_port": 80
}
```

- `intranet_auto_redirect_enabled`：改为 `true` 开启，改回 `false` 关闭。配置文件在每次打开或刷新页面时重新读取，不需要重启；已经打开的页面不会被强制跳转。
- `intranet_use_proxy_host`：为 `true` 时共用设置页“代理 IP”的值，忽略 `intranet_redirect_host`。只共用 IP；仍使用 `intranet_redirect_port`，不会使用代理端口，也不要求启用站点采集代理。
- `intranet_redirect_host`：独立设置目标 NAS 的内网 IP；支持 RFC1918 IPv4 和 IPv6 ULA。不能填写带协议、路径或端口的 URL，不能填写容器回环地址 `127.0.0.1`。
- `intranet_redirect_port` 与 `intranet_redirect_protocol`：填写内网访问时实际使用的服务端口和 `http` / `https`。

内网连接参考 VRB 的实现。浏览器并行请求 JSON 健康接口和 1×1 GIF 探测接口。JSON 核对服务标识，GIF 确认专用地址的小图片可加载，兼容部分跨域 fetch 失败的内置浏览器；GIF 不提供服务身份认证。任一路成功后保留路径、查询参数和锚点切换地址；两路失败或超过 1.5 秒继续当前地址。仅这两个探测接口允许跨域，不扩大业务 API 的跨域权限。

每个窗口对同一目标只自动尝试一次，成功、失败和超时都会记录；刷新、切回页面不重复探测，也不再缓存成功结果后盲目跳转。新窗口可重新探测。设置页的“连接内网”始终可以按当前填写的目标直接在本窗口切换，不受自动开关或首次探测记录限制；连接失败可用浏览器返回键。已在目标地址时不自动跳转。

“设置 → 网络 → 访问协议跳转”新增独立的“HTTPS 自动转 HTTP”开关（`https_auto_http_enabled`，默认 `false`）与 HTTP 服务端口（`https_redirect_http_port`，默认 `80`）。开启后先从 HTTPS 切换到同一主机的指定 HTTP 端口，再执行内网检测，保留 URL 中的页面位置。请填写外网入口实际可用的 HTTP 端口；它与内网端口独立。HTTP 传输不加密，若入口没有 HTTP 服务会连接失败，可用原 HTTPS 地址加 `?_gallery_skip_intranet=1` 临时跳过。反向代理、HSTS 或浏览器将地址升级回 HTTPS 时，URL 标记与短期会话记录防止循环降级；应用不能解除这些策略。

浏览器可能限制从 HTTPS 页面探测 HTTP 内网或要求本地网络权限；被阻止时会继续使用原地址，不绕过浏览器保护。该功能不会修改系统代理、Clash 规则或 NAS 采集代理。不同访问地址的浏览器本地偏好独立保存，当前搜索、视图等未编码进 URL 的状态不会跨地址迁移。

## 页面体验修正

- 顶部明确区分动态总数与 Live Photo；搜索命中数独立于当前图库，结果页改用紧凑布局，并提供“最近入库”排序和未来来源日期提示，保留原始日期。
- 图库与图片入口可使用键盘操作，详情和查看器提供对话框语义、焦点约束及返回焦点；查看器移除顶部标题条，序号和图标翻页集中到右下角的半透明工具栏，删除与其他按钮保持同高对齐。
- 任务徽标表示运行及等待任务，历史列表使用中文状态和可读时间；垃圾桶明确说明文件清理、解除拦截与重新拉取的关系，并支持搜索记录。
- 设置按用途分组，显示未保存状态、保存反馈与字段校验；改善辅助信息对比度、完整标题提示、订阅日期名称和网格列数说明。
- 搜索、垃圾桶、订阅及设置中的文本、日期、数字和选择控件共用 `ui-field` 样式，统一边框、圆角、聚焦和禁用状态；桌面侧栏宽度缩为 236px，折叠为 72px，手机抽屉上限为 280px。桌面按钮默认 36px、分段选项 30px，取消固定按钮宽度；说明收纳到悬停提示，支持键盘聚焦、Escape 关闭及触屏点击。设置分组与保存区合并，任务、空状态和订阅卡片使用紧凑间距。

前端回归可运行 `node --test docker_app/checks/*.test.cjs`，覆盖图片交接、视频上下切换、层级来源定位、动画中断及删除确认等逻辑。真实模板的慢加载、图片交接与虚拟滚动回归可运行 `python docker_app/checks/image_handoff_browser.py`，需要 Python Playwright、Pillow、Jinja2、Edge 和 FFmpeg；样例服务与截图使用隔离目录，不读取真实图库。Python 回归在 `docker_app` 目录运行 `python3 -m pytest -q`。

图片更新会在目标图像解码完成后交接显示，手势翻页也会等目标就绪再执行离场动画；元数据刷新不重播整页淡入，虚拟列表回滚不重播卡片首次出现动画。Live Photo 首次播放以静态图垫底，重播或往返换源时保留当前视频帧，待新帧就绪后平滑显示；无可用封面的纯视频会先准备首帧预览，加载失败或取消切换时保留当前内容。

层级动效遵循来源关系：动态详情和视频弹层从对应卡片展开，图片查看器从对应缩略图展开；关闭时重新定位当前内容的来源，来源已删除、被虚拟列表回收或移出可见区域时原地淡出。任务详情和原帖预览从触发控件展开，无可定位控件时使用淡入。视频下一条从下方进入、当前条向上离开，上一条反向；新视频就绪后才交接，触屏拖动不足阈值时回弹。低性能模式使用短淡入淡出，系统减少动画偏好取消大幅位移；关闭、重开及迟到事件均受独立动画代次保护。

弹层挂载、媒体退场、虚拟列表、卡片重排和界面微动效的稳定性修复、回归范围及实机验收项目见[动效稳定性排查记录](docs/motion-stability-review.md)。

界面层级、顶栏与内容对齐、卡片操作占位、设置控件、浮层边界及全屏切换的修正依据见 [GUI 布局规范检查记录](docs/gui-layout-review.md)。记录区分源码和自动回归已经验证的约束，以及仍需真实设备画面验收的视觉项目。

界面与内网检测页通过 `docker_app/app/static/ui-tokens.css` 设置基础圆角。图库的照片卡片使用独立的外框和封面圆角，桌面为 18px 和 13px，手机为 15px 和 11px。

图库与动态详情共用单档 thumb 缩略图，默认短边 368px、WebP 质量 50；存储及配置兼容字段沿用 `.thumbs/small`、`small_thumb_edge` 和 `small_thumb_quality`。查看器再加载原图。升级自动迁移原有默认值，保留自定义参数，并通过页面索引版本更新补齐缩略图。旧 thumb 与 tiny 媒体派生图纳入垃圾文件统计和清理；头像、原图和仍作为有效封面的文件保留。

“设置 → 界面”支持宽屏切换单张简易封面，默认仍为多图聚合；单张封面的随机选图默认开启，两项均保存在服务端。随机候选从整组媒体抽取并随索引保存，避免缓存刷新时封面跳动。动态详情下滑后保留紧凑顶部栏，提供标题、上一篇、下一篇和关闭入口。

图片按视口加载。缩略图和预览的调度队列最多同时运行 6 个任务，其中后台任务最多占 5 个。打开查看器时优先复用已解码的封面，提前准备相邻两张预览。当前查看器可缓存最多两张已浏览的原图，关闭即释放。Immich 继续遵循用户选择的加载模式。

图库布局与图片加载的回归检查可运行 `node --test docker_app/checks/gallery_performance.test.cjs docker_app/checks/layout_stability.test.cjs docker_app/checks/image_resources.test.cjs`。

图库卡片显示内容作者：小红书使用笔记作者用户名，B 站使用 UP 主名称，站点使用站点名。贴文详情的时间后显示“ - 作者名”，作者文字可直接打开对应主页；订阅分组仍使用原订阅名。历史小红书记录未保存用户名时先显示作者 ID，后续扫描或重试媒体会补齐用户名。

图库以统一的 4∶5 封面和固定两行文字展示动态。横竖图按比例裁切封面，原图比例不变。缺少封面时保留等高占位。图库、最近更新和重复内容统一使用细边框，Live Photo 和视频通过带图标的角标区分。指针悬停时边缘高光只扫过一次，低功耗及系统减少动态效果模式会关闭该动效。

排序通过“随机 / 按序”药丸切换；按序依次提供“最近入库、最新发布、最早发布”，切回按序时保留本次选择。设置中的“默认随机”开关决定打开或重新进入全部项目时是否使用随机排序，关闭时初始使用最近入库。

随机排序使用连续瀑布流，与其他排序一样支持自动或手动加载。浏览器缓存本轮随机种子，普通刷新、重新打开页面和切换排序均沿用原种子；只有窄屏或方屏在顶部通过触摸或触控板下拉刷新，或桌面端（方屏或宽屏）点击药丸旁的“手气不错”，才生成新一轮随机顺序，新入库内容随新一轮参与排序。随机顺序缓存在 SQLite 中，读取后续页面无需重新抽取或遍历深分页；最多保留 16 轮，过期后页面提供“重新开始浏览”。窄屏到方屏的图库按内容可用宽度自动适配每行 2～4 张卡片，宽屏保留密度设置。

图片查看器支持上下滑动切换图片，右滑返回、左滑展开右侧居中的竖向工具栏；鼠标靠近右侧时滑出，离开触发区域 1 秒后收回。工具栏按删除、留空、上一张、张数/总数、下一张、留空、关闭排列。方向键上/下切图、方向键右返回、方向键左展开工具栏；双击或双指捏合缩放，放大后拖动或触控板滚动平移。窄屏和方屏支持触控板手势：横向右滑返回或打开菜单、上下切换视频、随机列表顶部下拉刷新。每次触控板手势只触发一次操作，惯性滚动不会连续穿透多层页面。
