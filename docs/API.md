# MusicRadio — API & 文件契约

> 本文件是前后端唯一契约。任何实现都必须与这里一致。
> 约定：`<base>` = 站点根（如 `http://192.168.1.10:8080`），`<sc>` = 频道 shortcode（默认 `main`），
> `<mount>` = HLS 挂载名（默认 `aac_hifi`）。**最终交付链接形如 `<base>/hls/main/aac_hifi.m3u8`。**

## 0. 端口

| 端口 | 环境变量 | 用途 | 对外 |
| --- | --- | --- | --- |
| 8080 | `PUBLIC_PORT` | 播放器页 / HLS / 公开 API | 公网可开 |
| 8081 | `ADMIN_PORT` | 管理员控制台 / 管理 API | 绑 `0.0.0.0`，由 `ADMIN_ALLOW` 限定只有内网来源可进 |

## 1. 目录结构（写文件时的分工边界）

```
server/       后端（Node.js, CommonJS, express 4）
web/public/   公开播放器（index.html / styles.css / app.js，无构建步骤）
web/admin/    管理员控制台（index.html / admin.css / admin.js，无构建步骤）
docs/         文档
scripts/      运维脚本
data/         运行时数据（git 忽略）
```

## 2. 公开路由（8080）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/` | 播放器页（等同 `/public/<sc>`） |
| GET | `/public/:sc` | 播放器页 |
| GET | `/hls/:sc/:mount.m3u8` | **直播 HLS 主播放列表**（`aac_hifi.m3u8`），`Content-Type: application/vnd.apple.mpegurl` |
| GET | `/hls/:sc/live.m3u8` | 兼容别名，内容同上 |
| GET | `/hls/:sc/seg/:trackId/:index.ts` | MPEG-TS 切片，`video/mp2t`，`immutable` 长缓存 |
| GET | `/api/nowplaying` | 数组，元素为 3.1 的对象 |
| GET | `/api/nowplaying/:sc` | 单个 3.1 对象 |
| GET | `/api/station/:sc/now_playing` | 单个 3.1 对象 |
| GET | `/api/station/:sc/history` | `{ items: [song], total }` |
| GET | `/api/station/:sc/art/:trackId.jpg` | 封面（无封面返回 SVG 占位） |
| GET | `/api/status` | `{ ok, version, uptimeSec, tracks:{ready,pending,error}, listeners, shortcode, mount }` |
| GET | `/api/debug/timeline` | 排期诊断：当前排期条目、窗口序号、`nextSeq`（见 2.2，无敏感信息） |
| GET | `/healthz` | `ok` 纯文本 200 |
| GET | `/vendor/hls.min.js` | hls.js（来自 node_modules，离线可用） |

`/api/*` 与 `/hls/*` 均返回 `Access-Control-Allow-Origin: *`。
m3u8 必须 `Cache-Control: no-store`；切片 `public, max-age=31536000, immutable`。

### 2.1 m3u8 形态（与 AzuraCast 等价）

```
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-TARGETDURATION:4
#EXT-X-MEDIA-SEQUENCE:1042
#EXTINF:4.000,
#EXT-X-PROGRAM-DATE-TIME:2026-02-11T20:14:03.123Z
seg/a1b2c3d4/00012.ts
...
```

- 切片 URI 为相对路径，从 `/hls/<sc>/<mount>.m3u8` 解析，因此整个播放列表可被任意外部播放器直接消费。
- 窗口 = 最近 `windowSegments` 个切片（默认 6，约 24s）；`EXT-X-TARGETDURATION` = `ceil(窗口内最大 EXTINF)`。
- 无可用歌曲且占位音频未就绪 → `503` + `Retry-After: 3`。
- 管理端「重建排期」后会在首个新切片前插入 `#EXT-X-DISCONTINUITY`。

## 3. 数据结构
### 3.1 频道对象（`/api/nowplaying/:sc` 返回值）

```json
{
  "station": {
    "id": 1,
    "name": "Neuro 21 Station",
    "shortcode": "main",
    "description": "24/7 live radio",
    "frontend": "internal",
    "backend": "internal",
    "timezone": "UTC",
    "listen_url": "<base>/hls/main/aac_hifi.m3u8",
    "url": "<base>/",
    "public_player_url": "<base>/public/main",
    "is_public": true,
    "requests_enabled": false,
    "mounts": [{
      "id": 1, "name": "HLS 192kbps AAC",
      "url": "<base>/hls/main/aac_hifi.m3u8",
      "bitrate": 192, "format": "aac",
      "listeners": { "total": 3, "unique": 3, "current": 3 },
      "path": "/hls/main/aac_hifi.m3u8", "is_default": true
    }],
    "remotes": [],
    "hls_enabled": true,
    "hls_is_default": true,
    "hls_url": "<base>/hls/main/aac_hifi.m3u8",
    "hls_listeners": 3
  },
  "listeners": { "total": 3, "unique": 3, "current": 3 },
  "live": { "is_live": false, "streamer_name": "", "broadcast_start": null, "art": null },
  "now_playing": {
    "sh_id": 212339,
    "played_at": 1797215264,
    "duration": 253,
    "playlist": "Main Rotation",
    "streamer": "",
    "is_request": false,
    "song": {
      "id": "a1b2c3d4",
      "art": "<base>/api/station/main/art/a1b2c3d4.jpg",
      "text": "AC/DC - Back In Black",
      "artist": "AC/DC",
      "title": "Back In Black",
      "album": "",
      "genre": "",
      "isrc": "",
      "lyrics": "[00:26.76]Back in black...",
      "custom_fields": { "codec": "flac", "bitrate": 192 }
    },
    "elapsed": 46,
    "remaining": 207
  },
  "playing_next": { "cued_at": 0, "played_at": 0, "duration": 232.5, "playlist": "Main Rotation", "is_request": false, "song": { "...": "同上" } },
  "song_history": [ { "sh_id": 212337, "played_at": 1797214992, "duration": 275, "playlist": "Main Rotation", "streamer": "", "is_request": false, "song": { "...": "同上" } } ],
  "is_online": true,
  "stream": { "m3u8": "<base>/hls/main/aac_hifi.m3u8", "segmentSeconds": 4, "windowSegments": 6 }
}
```

`played_at` / `cued_at` = Unix 秒。`duration`/`elapsed`/`remaining` = 秒（可为小数）。
`lyrics` 为 LRC 文本，可为空字符串。`song.art` 必定可访问（无封面时返回占位 SVG）。

## 4. 管理 API（8081，前缀 `/api/admin`）

除 `POST /login`、`GET /session` 外全部需要登录。登录后使用 HttpOnly + SameSite=Strict Cookie `mr_session`。
所有写操作必须是 `fetch` 且带 `X-Requested-With: fetch` 头，否则 403（CSRF 防护）。

| 方法 | 路径 | 请求 | 响应 |
| --- | --- | --- | --- |
| POST | `/api/admin/login` | `{password}` | `200 {ok:true}` / `401 {error}` / `429 {error, retryAfter}` |
| POST | `/api/admin/logout` | — | `{ok:true}` |
| GET | `/api/admin/session` | — | `{authenticated:bool, station:{name,shortcode}, m3u8:string}` |
| GET | `/api/admin/overview` | — | 见 4.1 |
| GET | `/api/admin/tracks` | `?q=&status=&offset=&limit=` | `{items:[Track], total, counts:{ready,pending,error,disabled}}` |
| PATCH | `/api/admin/tracks/:id` | `{title?,artist?,album?,genre?,lyrics?,enabled?}` | `{ok:true, track:Track}` |
| DELETE | `/api/admin/tracks/:id` | — | `{ok:true, deferred:bool}` |
| POST | `/api/admin/tracks/:id/retry` | — | `{ok:true}` |
| POST | `/api/admin/upload` | multipart，字段 `files`（可多个） | `{added:[Track], failed:[{name,error}]}` |
| POST | `/api/admin/import-folder` | `{path?}` | `{queued, skipped, files:[string], errors:[string]}` |
| GET | `/api/admin/settings` | — | `Settings` |
| PUT | `/api/admin/settings` | 部分 Settings | `{ok:true, settings:Settings}` |
| GET | `/api/admin/schedule` | `?limit=20` | `{current:Entry|null, upcoming:[Entry]}` |
| POST | `/api/admin/schedule/restart` | — | `{ok:true}`（重建排期，可能让听众短暂重连） |
| GET | `/api/admin/logs` | `?limit=200` | `{items:[{ts,level,msg}]}` |
| GET | `/api/admin/health` | — | `{ok, uptimeSec, disk:{freeBytes,usedBytes}, ffmpeg:bool, encoder:{busy,queue}}` |

### 4.1 `/api/admin/overview`

```json
{
  "station": { "name": "...", "shortcode": "main", "description": "...", "m3u8": "<base>/hls/main/aac_hifi.m3u8" },
  "playing": { "title": "", "artist": "", "duration": 0, "elapsed": 0, "art": "", "trackId": "" },
  "next": { "title": "", "artist": "", "duration": 0 },
  "library": { "ready": 0, "pending": 0, "error": 0, "disabled": 0, "totalDurationSec": 0, "bytes": 0 },
  "encoder": { "busy": false, "queue": 0, "current": { "id": "", "title": "", "progress": 0.42 } },
  "listeners": { "current": 0, "unique": 0 },
  "uptimeSec": 0,
  "ffmpeg": true
}
```

### 4.2 Track

```json
{
  "id": "a1b2c3d4", "title": "", "artist": "", "album": "", "genre": "",
  "duration": 253.4, "codec": "flac", "bitrateKbps": 320, "sampleRate": 44100,
  "size": 38272911, "status": "ready", "error": null, "enabled": true,
  "createdAt": 1760000000000, "artUrl": "/api/station/main/art/a1b2c3d4.jpg",
  "encodeProgress": 1, "segmentCount": 64, "lyrics": ""
}
```
`status` ∈ `ready | pending | encoding | error`。`bitrateKbps` 是**编码后**码率。

### 4.3 Settings

```json
{
  "station": { "name": "Neuro 21 Station", "shortcode": "main", "description": "24/7 live radio", "genre": "", "url": "" },
  "hls": { "mountName": "aac_hifi" },
  "encoding": { "bitrateKbps": 192, "sampleRate": 44100, "channels": 2, "hlsSegmentSeconds": 4 },
  "playback": { "shuffle": true, "avoidRecent": 20, "horizonMinutes": 90, "windowSegments": 6 },
  "publicBaseUrl": ""
}
```
校验：`bitrateKbps` 32–320；`hlsSegmentSeconds` 2–15；`windowSegments` 3–12；`avoidRecent` 0–500；`horizonMinutes` 15–360。
`station.shortcode` 与 `hls.mountName` 只允许 `[a-z0-9_]{1,24}`。
修改 `encoding.hlsSegmentSeconds` **只影响之后入库的歌曲**（已编码歌曲保持原切片时长）。
修改 `hls.mountName` 会改变对外 m3u8 地址。

### 4.4 排期条目 Entry

`GET /api/admin/schedule` 的 `current` 与 `upcoming[]` 同构：

```json
{
  "id": "9f2c",
  "trackId": "a1b2c3d4",
  "title": "Back In Black",
  "artist": "AC/DC",
  "artUrl": "/api/station/main/art/a1b2c3d4.jpg",
  "startMs": 1797215264000,
  "seconds": 253.4,
  "current": false
}
```

`startMs` = 绝对 Unix 毫秒；`seconds` = 听感时长（等于切片时长之和）；
`current` 表示这一条是否正在播出。占位音轨的 `title` 为「（占位音轨）」。

## 5. 前端实现约束

- 无构建步骤、无框架、无 CDN：只用 `fetch` / `XHR` / 原生 DOM。
- 播放：`<audio>` + `hls.js`（`/vendor/hls.min.js`）；Safari 原生 HLS 回退（`canPlayType('application/vnd.apple.mpegurl')`）。
- 轮询 `/api/nowplaying/<sc>`，间隔 5s；进度条本地插值，间隔 < 1s 重新对齐。
- 所有动态文本用 `textContent`，不用 `innerHTML` 拼接后端字符串。
- 支持 `prefers-reduced-motion`。
