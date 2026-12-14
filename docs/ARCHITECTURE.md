# 架构说明

## 一句话

歌曲入库时被切成不可变的 4 秒切片，服务端用一条绝对时间轴决定"此刻该放哪一片"，m3u8 是这条时间轴的视图。

```
            上传 (flac/mp3/…)                       播放 (hls.js / VLC)
                    │                                        ▲
                    ▼                                        │
        ┌───────────────────────┐                 ┌───────────────────────┐
        │  ffmpeg 预切片         │                 │  GET /hls/main/       │
        │  → seg00000.ts …      │                 │      aac_hifi.m3u8    │
        │  → durations[]        │                 └───────────┬───────────┘
        └───────────┬───────────┘                             │
                    ▼                                         ▼
        ┌───────────────────────┐                 ┌───────────────────────┐
        │  曲库 (data/db.json)   │◀───────────────▶│  时间线解析            │
        │  tracks / schedule    │                 │  now → (排期, 片号)    │
        └───────────────────────┘                 └───────────┬───────────┘
                                                              ▼
                                                   ┌───────────────────────┐
                                                   │ 窗口 6 片 → m3u8 文本  │
                                                   └───────────────────────┘
```

## 数据模型

```js
// data/db.json
{
  settings: { station, hls, encoding, playback, publicBaseUrl },
  tracks: [{
    id, origName, ext, file, size, createdAt, enabled, deletedAt,
    title, artist, album, genre, lyrics, metaEdited,
    status: 'pending' | 'encoding' | 'ready' | 'error',
    encodeProgress, error,
    probe:   { duration, codec, sampleRate, channels, bitrateKbps },
    encoded: { durations: [4.0, 3.98, …], seconds, segmentSeconds, bitrateKbps }
  }],
  schedule: [{ id, shId, trackId, startMs, seconds, segCount, startSeq, discontinuity, idle }],
  nextSeq,   // 全局切片序号游标（只增不减）
  nextShId   // 播放实例编号，用于 now_playing.sh_id
}
```

`encoded.durations` 是时间线的唯一真源：排期时长 = 切片时长之和，因此"墙上时钟"和"听众听到的位置"永远一致。

## 三条不变量

1. **首尾相接**：`schedule[i+1].startMs === schedule[i].startMs + schedule[i].seconds * 1000`。
   切歌不吞时间，也不会出现空档。
2. **序号单调**：`nextSeq` 只增不减，即使「重建排期」丢掉了未来的排期，新排期也从当前 `nextSeq` 继续。
   HLS 的 `EXT-X-MEDIA-SEQUENCE` 因此永远向前，播放器不会误判。
3. **切片不可变**：切片地址 `seg/<trackId>/<n>.ts` 由歌曲内容决定，同一地址永远返回同一字节，
   所以可以 `immutable, max-age=31536000`。序列号可以被跳过，地址不会被复用。

## 一次 m3u8 请求发生了什么

1. `prune()`：丢掉 10 分钟之前、且不在最近 40 条内的排期（`startSeq` 已写死在条目里，删头不影响序号）。
2. `locate(now)`：从尾部往前找最后一条 `startMs <= now` 的排期。
3. 在该排期内按切片时长累加，得到"现在播放到第几片"。
4. 往回收集切片，跨排期继续收集，直到凑够 `windowSegments`（默认 6）片。
5. 渲染：

```
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-TARGETDURATION:4          ← max(ceil(窗口内每片时长))
#EXT-X-MEDIA-SEQUENCE:1042       ← 窗口第一片的绝对序号
#EXTINF:4.000,
#EXT-X-PROGRAM-DATE-TIME:2026-02-11T20:14:03.123Z
seg/a1b2c3d4/00012.ts
…
```

切歌处插入 `#EXT-X-DISCONTINUITY` 并跟一条新的 `EXT-X-PROGRAM-DATE-TIME`：
每首歌都是独立编码的，时间戳基会重算，这是给播放器的正确信号。
判定规则是"跨排期（`segment.first`）"或"序号出现空洞"，因此同一首歌被连续排两次、
以及删歌/重建排期留下的断号，也都会正确打点。

> 关于 `#EXT-X-DISCONTINUITY-SEQUENCE`：本项目不发送该标签（缺省视为 0）。
> 由于窗口只滑动、且每个断点都在窗口滚出后不再影响后续切片的连续计数，
> 主流播放器（hls.js / Safari / VLC）按切片序号对齐，不会因此错位；
> 若将来要接 LL-HLS 或做多码率，再补一套累计断点计数。

## 排期是怎么长出来的

`ensureHorizon()` 每 5 秒跑一次，幂等：

```
tail = 最后一条排期的结束时刻（没有排期则 = now）
if 排期为空 或 tail < now - 1.5s:   # 冷启动 / 服务停过
    tail = now; 打不连续点
while tail < now + horizonMinutes:
    track = pickNext(最近 60 条排期里的 trackId)
    append({track, startMs: tail}); tail += 时长
```

- `pickNext` 在 `shuffle=true` 时随机挑，并回避最近 `avoidRecent` 首；顺序模式则按入库时间循环。
- 曲库为空时使用 30 秒静音占位音轨，保证 m3u8 永远合法；一旦出现可播歌曲，`dropPendingIdle()` 会立刻丢弃尚未播出的占位排期（`nextSeq` 只增不减，所以丢未来条目是安全的），第一首歌最多等当前这条占位音轨播完。
- 「重建排期」= 丢掉所有未播排期 + 打不连续点 + 立即补齐。为了序号单调，`nextSeq` 不回退。

## 编码流水线

```
addTrackFromFile → 文件落到 media/library，入库为 pending
                → 编码队列（串行）
                    ffprobe  读时长/编码/标签/有无封面
                    ffmpeg   抽封面 → media/art/<id>.jpg
                    ffmpeg   -c:a aac -b:a 192k -f hls -hls_time 4
                             → media/encoded/<id>/seg%05d.ts + track.m3u8
                    解析 EXTINF → encoded.durations
                → ready，广播 track-ready → 排期立即补位
```

失败会落在 `error` 状态并带上 ffmpeg 的错误尾行，管理台可一键重试。

## 故障与恢复

| 场景 | 行为 |
| --- | --- |
| 进程重启 | 排期时间轴是绝对时间，重启后 `tail < now`，自动从 `now` 续播并打不连续点；听众重新连接即可 |
| 曲库全空 | 占位静音音轨顶上，接口 200，页面提示"等待开播" |
| 编码失败 | 该歌曲不参与排期，其余歌曲照常轮播；管理台可重试 |
| 删除正在播的歌 | 软删除，等排期结束再清文件，避免听众 404 |
| 磁盘写满 | 编码失败 + 日志报错；直播继续使用已有切片 |
| 管理端口被扫 | 来源白名单 403 + 登录限速；不影响公开站点 |

## 为什么不用实时转码

实时方案（liquidsoap → icecast → HLS）需要持续解码/混合/切段，CPU 与延迟抖动都更大，且任一进程挂掉全站静音。
预切片方案把"编码"前移成一次性成本，播放路径只做字符串拼接与静态文件读取，
在树莓派级别的机器上也能稳定跑几十个听众。
