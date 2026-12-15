# MusicRadio · 自建 24/7 HLS 音乐电台

一个可以自己部署的 24 小时音乐电台：网页播放器 + 实时 HLS 直播流 + 局域网管理后台。
最终对外提供的就是一条标准 HLS 地址，形态与你参考的 AzuraCast 站点一致：

```
http://<你的主机>:8080/hls/main/aac_hifi.m3u8
```

这条地址可以直接粘进 VLC / mpv / ffplay / Safari，也可以被 hls.js、TiviMate 等任何 HLS 客户端消费。

```
公开站点  :8080   播放器 + /hls/<频道>/<挂载>.m3u8 + 公开 API
管理后台  :8081   登录、上传、曲库、排期、日志（默认只绑 127.0.0.1，仅本机/局域网）
```

---

## 1. 启动

```bash
cp .env.example .env          # 至少改掉 ADMIN_PASSWORD
docker compose up -d --build
```

- 播放器：<http://localhost:8080>
- 管理后台：<http://localhost:8081>
- 健康检查：<http://localhost:8080/healthz>

首次启动时会自动生成一条 30 秒的静音占位音轨，所以**在还没有上传任何歌曲之前，m3u8 就是合法可播的**（只是没有声音），不会出现 404。上传第一首歌后，尚未播出的占位排期会被立刻丢弃，最多等当前这条占位音轨播完（≤30 秒）就会切到你的歌。

## 2. 上传歌曲

1. 打开管理后台 `http://<服务器内网IP>:8081`，输入 `.env` 里的 `ADMIN_PASSWORD` 登录。
   - 两个端口默认都监听 `0.0.0.0`，局域网内任意设备都能打开；
   - 管理端只有内网来源能进：`ADMIN_ALLOW=loopback,private` 会把公网 IP 直接 403；
   - 只希望本机使用管理台时，把 `.env` 里的 `ADMIN_BIND` 改成 `127.0.0.1`。
2. 「上传」页拖入 `.flac` / `.mp3` / `.m4a` / `.wav` / `.ogg` / `.opus` 等文件，或把整个音乐目录放进 `./data/inbox` 后点「扫描导入目录」。
3. 每首歌会立刻进入编码队列：ffprobe 读元数据与内嵌封面 → ffmpeg 统一转成 192k AAC 并切成 4 秒一片。
4. 第一首歌编码完成后，排期会自动开始滚动，直播流即刻可听（编码进度在「总览」里能看见）。

支持格式：`flac, mp3, m4a, mp4, aac, ogg, oga, opus, wav, aif, aiff, wma, ape, alac, mka`。

## 3. 拿到直播地址

管理后台顶栏和播放器「直播地址」面板都会显示完整 m3u8，点「复制」即可。

```
http://<主机>:8080/hls/<shortcode>/<mountName>.m3u8
```

`shortcode` 与 `mountName` 都可以在「设置」里改（默认 `main` / `aac_hifi`）。
`/hls/<shortcode>/live.m3u8` 是兼容别名，内容完全一致。

命令行验证：

```bash
# 先跑本机自检：会临时起服务、真编码一首测试音频、并校验 m3u8 的 MEDIA-SEQUENCE 在推进
npm install
npm run verify          # 等价于 node scripts/verify-local.js

# 服务已经跑起来后，再对线上地址做一次快速体检
node scripts/smoke.js http://192.168.1.10:8080

# 或手工
curl -s http://192.168.1.10:8080/hls/main/aac_hifi.m3u8
ffprobe -v error -show_format -show_streams http://192.168.1.10:8080/hls/main/aac_hifi.m3u8
vlc http://192.168.1.10:8080/hls/main/aac_hifi.m3u8
```

`scripts/smoke.js` 会额外隔 6 秒抓两次播放列表，确认 `MEDIA-SEQUENCE` 在前进——这是"真直播"和"静态列表"的区别。

## 4. 目录与数据

```
data/
├── db.json              # 曲库元数据 + 排期时间线（备份它就等于备份了"电台状态"）
├── .session-secret      # 会话签名密钥（自动生成）
├── media/
│   ├── library/         # 原始音频（保留，便于重新编码）
│   ├── encoded/<id>/    # 每首歌的 HLS 切片（seg00000.ts … + track.m3u8）
│   └── art/             # 从音频内嵌封面提取的 jpg
├── inbox/               # 「扫描导入目录」的来源目录
└── tmp/                 # 上传临时文件
```

整站备份 = 备份 `data/` 目录。删除 `data/media/encoded/` 也不会丢歌：重启后会自动重新编码。

## 5. 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `ADMIN_PASSWORD` | 无（必填） | 管理后台口令；未设置时启动日志里会打印一次性随机口令 |
| `SESSION_SECRET` | 自动生成 | 会话签名密钥，多实例部署时应固定 |
| `PUBLIC_PORT` / `ADMIN_PORT` | 8080 / 8081 | 两个端口 |
| `PUBLIC_BIND` | `0.0.0.0` | 公开站点（播放地址）的宿主机绑定地址 |
| `ADMIN_BIND` | `0.0.0.0` | 管理端口的宿主机绑定地址；只想本机访问就设 `127.0.0.1` |
| `ADMIN_ALLOW` | `loopback,private` | 管理端来源白名单，支持 `loopback`、`private`、CIDR、具体 IP |
| `PUBLIC_BASE_URL` | 空 | 对外地址，反代/公网访问时建议显式设置（例如 `https://radio.example.com`） |
| `DATA_DIR` | `/data`（镜像内） | 数据根目录 |
| `IMPORT_DIR` | `$DATA_DIR/inbox` | 「扫描导入目录」的根，只允许导入它下面的文件 |
| `MAX_UPLOAD_MB` | 512 | 单文件上传上限 |
| `TZ` | Asia/Shanghai（compose） | 时区，影响 `now_playing.played_at` 的展示 |
| `LOG_LEVEL` | info | debug / info / warn / error |

## 6. 安全

- **端口默认开放**：公开站点与管理端都监听 `0.0.0.0`，局域网内直接可用。
- **来源白名单**：`ADMIN_ALLOW=loopback,private` 只放行内网来源，公网 IP 直接 403；口令、HMAC 签名会话、登录失败限速是第二层。注意 Docker Desktop 这类 NAT 环境可能把客户端 IP 改写成网关地址，所以**不要**在路由器或防火墙上把 8081 映射到公网；想更严格就把 `ADMIN_BIND` 设为 `127.0.0.1`（仅本机）或某块网卡的内网 IP。
- **会话**：HttpOnly + SameSite=Strict 的 HMAC 签名 Cookie；写操作额外要求 `X-Requested-With: fetch`（CSRF 防护）；登录失败按 IP 限速（15 分钟 10 次）。
- **上传**：扩展名白名单 + 落盘大小上限 + ffprobe 实际校验有没有音频流。
- **公开侧**：只读，没有任何写接口；HLS 与 API 都开了 CORS，方便第三方播放器。

## 7. 它是怎么"直播"的

不做实时转码，而是"预切片 + 虚拟时间线"：

1. 入库时把每首歌切成固定 4 秒的 MPEG-TS（AAC），记录每片的真实时长；
2. 服务端维护一条绝对时间轴，每条排期记录 `{歌曲, 开始时刻, 时长, 起始序号}`，相邻排期首尾严格相接；
3. 任何一次 m3u8 请求，都用当前墙钟定位"现在播到第几片"，往回取 6 片拼成播放列表，切片按 `trackId` 寻址，天然不可变，可长缓存。

好处：CPU 几乎为零、秒开、切片缓存友好、切歌不会因为转码抖动而断流。
代价：切歌处会插入 `#EXT-X-DISCONTINUITY`（每首歌独立编码，PTS 会重算），这是标准做法，播放器会无缝衔接。

细节见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)，接口契约见 [docs/API.md](docs/API.md)。

## 8. 反向代理（可选）

```nginx
server {
  listen 443 ssl http2;
  server_name radio.example.com;

  location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  }

  # 播放列表必须实时，禁止缓存
  location ~* \.m3u8$ {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    add_header Cache-Control "no-store";
  }

  # 切片不可变，可以放心长缓存
  location ~* /seg/.*\.ts$ {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $host;
    expires 30d;
    add_header Cache-Control "public, immutable";
  }
}
```

配好反代后，把 `PUBLIC_BASE_URL=https://radio.example.com` 写进 `.env`，API 返回的地址就会是公网地址。
管理后台不要放进这个 server 块里。

## 9. 本地开发（不用 Docker）

```bash
npm install
cp .env.example .env
ADMIN_PASSWORD=dev node server/index.js
# 或者： npm run dev   （node --watch）
```

需要本机装了 `ffmpeg` / `ffprobe`（Windows 可用 `winget install Gyan.FFmpeg`）。
没有 ffmpeg 时服务仍能启动，但上传的歌会停在错误状态，界面上会明确提示。

不想装系统级 ffmpeg 时，可以临时用 npm 的静态二进制跑自检（不写进 `package.json`）：

```bash
npm install --no-save ffmpeg-static ffprobe-static
# 国内网络拉 GitHub Releases 很慢时，用镜像加速：
#   FFMPEG_BINARIES_URL=https://registry.npmmirror.com/-/binary/ffmpeg-static

# Windows PowerShell
$env:FFMPEG_PATH = (node -e "console.log(require('ffmpeg-static'))")
$env:FFPROBE_PATH = (node -e "console.log(require('ffprobe-static').path)")
node scripts/verify-local.js

# macOS / Linux
FFMPEG_PATH="$(node -e "console.log(require('ffmpeg-static'))")" \
FFPROBE_PATH="$(node -e "console.log(require('ffprobe-static').path)")" \
node scripts/verify-local.js
```

服务端本身也认这两个环境变量（`FFMPEG_PATH` / `FFPROBE_PATH`），所以也能直接用它跑起来。

## 10. 常见问题

**Q：为什么不用 liquidsoap / icecast？**
A：那套方案需要实时混流，CPU 占用与断流风险都更高。这个项目的目标是"稳定地提供一条 m3u8"，预切片方案在单机、单频道场景下更简单可靠。

**Q：改切片时长会影响已有歌曲吗？**
A：不会。切片时长是编码参数，只作用于之后入库的歌曲；已就绪歌曲保留原切片。要统一，删除该歌的 `data/media/encoded/<id>/` 再点「重试编码」。

**Q：删除歌曲为什么要等？**
A：如果这首歌还在排期里（正在播或即将播），直接删文件会让听众的播放器 404。所以先软删除、停止再被排到，等它的排期结束后自动清理。

**Q：播放器为什么不是一进页面就响？**
A：浏览器禁止无交互自动播放。点击播放键（或按空格）即可，之后一直播下去。

**Q：`/hls/main/live.m3u8` 也能用吗？**
A：能，它是兼容别名。你参考的站点用的是 `aac_hifi.m3u8` 这种挂载名，本项目的默认值就是它，可以在设置里改。

**Q：网页上的读秒和实际听到的不一致，或者一直往上涨？**
A：读秒来自 `/api/nowplaying`，再用浏览器本地时间做插值；一旦轮询断了，播放器会冻结进度并每 5 秒自动重连（底部状态栏会写"与服务器失去联系"）。定位问题直接看：

```bash
curl http://<主机>:8080/api/debug/timeline
```

它返回当前排期条目、`elapsed`/`seconds`、窗口序号，把这段 JSON 贴出来就能判断是数据问题还是前端问题。

**Q：点播放没声音、一直缓冲？**
A：按顺序排查：

1. `vlc http://<主机>:8080/hls/main/aac_hifi.m3u8` —— 先确认流本身有声；
2. `curl -s http://<主机>:8080/api/status` 看 `tracks.ready`，为 `0` 时只有静音占位音轨；
3. `docker logs musicradio --tail 100` 看有没有 ffmpeg / 端口占用报错；
4. 浏览器必须能直接访问 `8080`（HLS 与 API 同源），别只开了 8081。

**Q：比参考站听起来有十几秒延迟？**
A：HLS 天然有缓冲延迟，本项目默认预留 3 个切片（约 12 秒）。想更贴直播边缘，把设置里的 `windowSegments` 调小、或在 `web/public/app.js` 里把 hls.js 的 `liveSyncDurationCount` 降为 2，代价是更容易卡顿。

**Q：切歌时会有极短的停顿？**
A：每首歌都是独立编码的文件，切歌处会插入 `#EXT-X-DISCONTINUITY`，播放器重算时间戳时可能出现一瞬缓冲。参考站用的是连续转码流，所以没有这个停顿；要完全消除得改成常驻实时混流，CPU 与运维成本都更高。

**Q：容器起来就退出，日志是 `EACCES: permission denied, open '/app/server/index.js'`？**
A：容器用非 root 的 `node`（uid 1000）跑，但镜像里 `/app` 的文件权限被构建环境（Windows 上构建尤其常见）收得太紧。最新 Dockerfile 已用 `COPY --chown=node:node` + `chmod -R a+rX /app /data` 修掉，拉到新代码后重建：

```bash
docker compose build --no-cache
docker compose up -d
```

如果是用 CI 发布的镜像，把这次修复推到 `main`，等 Actions 重新发布后再 `docker pull`。

**Q：日志提示 `/data` 不可写 / `EACCES` 指向数据目录？**
A：Linux 宿主机用 bind mount 时，`./data` 往往归 root 所有，而容器内进程是 uid 1000。两种解法：

```bash
sudo chown -R 1000:1000 ./data        # 推荐：改宿主机目录属主
# 或者改成命名卷，属主由镜像初始化
# volumes:  - musicradio-data:/data
```

现在服务启动时会先探测写权限，不可写会直接打印上面这条提示并退出，不再留一堆看不懂的报错。

**Q：容器启动时报错退出，怎么看原因？**
A：`docker compose logs --tail=50 musicradio`。启动阶段的三类硬失败都有明确中文提示：端口被占用、数据目录不可写/不可创建、ffmpeg 缺失（缺失不会退出，只会让编码失败）。

## 11. GitHub Actions 自动构建与发布

仓库自带 [`.github/workflows/docker-publish.yml`](.github/workflows/docker-publish.yml)，推送即自动跑三段流水线：

| 阶段 | 做什么 |
| --- | --- |
| `verify` | `npm ci` + `npm run verify`：语法检查、起服务、上传测试音频、真编码、切片、`ffmpeg` 真解码 |
| `smoke` | 构建镜像并**真的跑起来**：`/healthz`、`/api/status`、m3u8 的 `#EXT-X-MEDIA-SEQUENCE` / `#EXT-X-TARGETDURATION`、下载一个切片校验体积、管理端 401/200 |
| `publish` | 多架构（`linux/amd64` + `linux/arm64`）构建，推送到 `ghcr.io/<owner>/<repo>` |

触发条件：推送到 `main`、打 `v*` 标签、手动 `workflow_dispatch`。PR 只验证、不推送。

### 拉取与使用

```bash
# 公开包：直接拉
docker pull ghcr.io/<owner>/<repo>:latest

# 私有包：先用带 read:packages 的 PAT 登录
echo "$CR_PAT" | docker login ghcr.io -u <你的用户名> --password-stdin
docker pull ghcr.io/<owner>/<repo>:latest
```

用发布的镜像替代本地构建（compose 已支持 `IMAGE` 变量）：

```bash
IMAGE=ghcr.io/<owner>/<repo>:latest docker compose pull
IMAGE=ghcr.io/<owner>/<repo>:latest docker compose up -d --no-build
```

打标签出正式版本：

```bash
git tag v1.0.0
git push origin v1.0.0
# => ghcr.io/<owner>/<repo>:1.0.0 / :1.0 / :latest / :sha-xxxxxxx
```

注意事项：

- 仓库名含大写字母时，工作流会自动转成小写（Docker 标签不允许大写）。
- 首次发布后包默认私有；想匿名拉取就在 `GitHub → Packages → 该包 → Change visibility` 改成 public。
- 工作流已显式声明 `packages: write`；若组织策略拦了 `GITHUB_TOKEN`，改用 PAT 存到 `secrets.GHCR_TOKEN` 并把 `login-action` 的 `password` 指过去。

## 12. 许可

MIT
