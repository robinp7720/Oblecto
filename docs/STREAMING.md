# Streaming operation and migration

The shared playback engine serves Oblecto Web, Emby/Jellyfin and federated media. Requires FFmpeg/ffprobe on the configured executable paths (or PATH). The software baseline uses libx264, AAC, libass, zscale and tonemap. H.264 copy uses FFmpeg’s `noise` bitstream filter in drop-only mode to trim packets by presentation timestamp. Source probing and keyframe analysis use bounded memory caches and versioned per-file preparation metadata; streaming caches are disposable. Migration `0010-playback-markers` adds per-file chapter, segment and thumbnail metadata.

In Oblecto Web, **Available files → Copy stream URL** requests direct original-file delivery (`forceDirect: true`) for external players. The copied HTTP URL serves the unchanged file with byte-range support, including MKV, HEVC and surround audio, without conversion. The external player selects embedded audio/subtitle tracks and must decode the source formats. The link expires after the configured idle timeout (30 minutes by default), or when its session is stopped or the server restarts; media requests and continuing original-file transfers refresh the idle timeout. Regular web playback still negotiates compatible delivery.

## Preparation and startup latency

The web player allows 90 seconds for creation and reconfiguration. Switching sources aborts obsolete setup. A lost PATCH response triggers one descriptor lookup to check for a committed revision. Browser autoplay refusal waits for a user gesture. Forced-only subtitle preferences select a matching forced track or leave the choice to the server.

Closing playback captures the current position before clearing the video. At end of playback, the player sends final progress and allows 30 seconds for replay without heartbeats. Later replay opens a new session. Terminal failures release their sessions immediately. Failures before metadata loads preserve the previous resume point.

If session creation fails, **Retry** in Oblecto Web requests the selected file again with its original start position and track settings. This also applies when switching versions. For an interrupted active session, retry resumes from the current playback position.

`src/lib/playback/MediaPreparation.ts` owns probing, cached/persisted metadata reuse, keyframe scans and plan preparation. It receives the scheduler, service shutdown signal, tool/language settings and metadata load/save/analysis callbacks explicitly; it has no session, HTTP or database-model dependencies. `PlaybackService` supplies those adapters and owns sessions, revision validation, active-request tracking and shutdown. `SegmentEncoder` owns segment commands, hardware detection and software fallback; `AssetDelivery` owns manifests, subtitles, original/remote file delivery and segment/window scheduling. Both receive explicit dependencies and use the same service-owned cache, schedulers and cancellation signals. Hardware failure disables that encoder for subsequent segments in the service lifetime. Viewer cancellation stops only that viewer's wait; the service lifetime owns shared preparation jobs and the service drains the scheduler before closing its cache.

Unset account quality preferences use **Auto**. The web player offers direct playback for compatible originals whose average bitrate fits within 60% of the browser's estimated downlink. The margin allows for bitrate peaks and other traffic. If the estimate is missing or data saving is enabled, Auto stays adaptive. A failed or stalled direct stream falls back to HLS at the current position. Explicit Original and fixed-height preferences are preserved.

If the container, selected track or audio prevents direct play, Auto can copy compatible eight-bit SDR H.264 into HLS. It requires a completed keyframe timeline for the current file, no segment longer than 12 seconds, and enough bandwidth for the source plus 10% transport overhead and any AAC conversion. The calculation adds 128 kbps before overhead for converted audio. Cold or pending analysis leaves Auto on the adaptive ladder. Existing libraries can run **Analyse playback** to populate timelines. Auto never starts a full-file scan in the foreground.

On a copied Auto stream, the web player switches to adaptive encoding at the current position on a fatal error or 12 seconds without progress. With hls.js it also switches after two consecutive fragments load slower than playback and fewer than two fragment durations remain buffered. Recovery requests `forceHls: true` to avoid retrying the same copy. Explicit Original and fixed-height choices retain their existing behavior.

On iPad and iPhone, the web player prefers native HLS when available, including when iPad Safari requests the desktop site. The playlist URL includes a start time when resuming. If a native transcode fails or stops advancing for 12 seconds, the player retries once at the current position. Auto recovery requests a single rendition up to 480p to avoid quality switches. Manually selected qualities stay in effect. Recovery uses hls.js when supported and gives the stream up to six seconds to buffer three seconds of video before resuming. The account preference stays unchanged.

Adaptive playback with hls.js starts at the lowest rendition. After the first `playing` event, hls.js can switch up when the buffer covers at least three seconds of playback and 1.5 times the most recent segment request duration, including time to first byte. The player accounts for playback speed and measured segment sizes. Downshifts remain available. The browser targets 30 seconds ahead, caps forward buffering at 60 seconds and keeps 30 seconds behind.

Migration `0017-playback-preparation` adds nullable preparation metadata on Files. Background playback analysis stores probes and keyframe timelines together with the source path, device/inode, size, modification time and configured probe executable. Playback verifies that identity before reuse, including after restart. Preparation data is excluded from ordinary library queries and loaded only when needed by playback. Changed or missing metadata uses the safe live preparation path and queues background refresh. Existing libraries can populate metadata through **Analyse playback**. Full-file keyframe scans remain necessary for uncached remux sources; transcoded adaptive playback does not require them.

Media probes and remux keyframe timelines are cached by file version. Timeline keys include the file path, device/inode, size, modification time, duration and video stream. Concurrent sessions share scans, track/position updates reuse them, and changed files are scanned again. The timeline cache retains at most 128 entries and retries failed scans. Cancelling one session stops its wait without cancelling a scan shared with another session; server shutdown cancels outstanding scans.

Session descriptors and Settings → Server status expose `timings`: file lookup/authentication, statistics initialization, media probing, playback planning, total preparation, first media delivery and reported browser startup, in milliseconds. Preparation phases include scheduler/shared-work waiting. `startupMs` now includes preparation and ends at the first successful original-file or segment byte, excluding HEAD, manifests and failed requests. Browser startup runs from the play action through the first `playing` event, including title metadata and deferred player loading, and is sent as optional `firstPlaybackMs` progress telemetry. These diagnostics last for the session; they are not stored in viewing history. Browser timing is client-reported and may include autoplay delays.

## Configuration

Under `streaming` in the existing configuration:

| Setting | Default | Meaning |
| --- | --- | --- |
| `encoderMode` | `segment` | Choose `segment`, `adaptive` or `window` and restart after changing configuration |
| `encodingConcurrency` | 2 | Maximum concurrent preparation jobs |
| `maxQueue` | 64 | Maximum waiting jobs; requests beyond this receive 503 |
| `cacheBytes` | 10737418240 | Generated-media cache budget, 10 GiB |
| `cacheDirectory` | OS temp directory + `oblecto-playback` | Parent of isolated per-process caches |
| `idleTimeoutMs` | 1800000 | Thirty-minute idle session lease |
| `vaapiDevice` | `/dev/dri/renderD128` | Device used when VAAPI encoding is configured |
| `defaultTargetLanguageCode` | `eng` | Default audio/subtitle language preference |

Limit values must be positive safe integers. The old `hlsMaxSegmentLead` setting is obsolete. In segment mode, prefetch is bounded to two segments and begins before delivery completes. A seek or quality switch cancels obsolete queued and running prefetch. A requested prefetch becomes demand. Demand runs before prefetch, and background work leaves a slot available when concurrency exceeds one. A playing viewer reporting buffering or at most two seconds buffered at playback speed gets priority for up to two turns before other waiting demand gets a turn. Pausing, updating tracks or recovering the buffer clears the preference. Disconnecting the last reader cancels abandoned segment work and speculative requests. A duplicate reader can continue using the same producer. Active jobs finish or are cancelled before their slot is reused; active readers pin cache files. Expired/stopped sessions release assets and cancelled encoders are awaited. On startup the cache removes run directories whose recorded process no longer exists, and leaves other running servers' directories alone.

Hardware acceleration is off by default. When `transcoding.hardwareAcceleration` is enabled, set `transcoding.hardwareAccelerator` to `cuda` or `vaapi`. Check the device and driver from the server's runtime environment. For example, run `ffmpeg -v error -init_hw_device cuda=gpu -f lavfi -i nullsrc=s=32x32 -frames:v 1 -f null -` or replace `cuda=gpu` with `vaapi=gpu:/dev/dri/renderD128` using the configured render node. On the first transcode, Oblecto attempts a single H.264 frame from an FFmpeg color source to check the encoder and driver. This five-second probe is shared across viewers. A missing or unusable device selects libx264.

For H.264, HEVC, VP9 and AV1, eligible transcodes attempt hardware decoding and SDR scaling. For ten-bit PQ input, VAAPI also attempts hardware scaling and tone mapping. For CUDA, the server checks FFmpeg filters and tries `tonemap_cuda` first. Where available, it can also resize on CUDA and use `tonemap_opencl` on an OpenCL GPU. The OpenCL route transfers resized frames through system memory. Unsupported tone mappers are skipped on subsequent requests. Software tone mapping can still use hardware decoding and NVENC. HLG and burned subtitles use software filters with the configured hardware encoder. If the accelerated path fails, the server remembers the device, codec, pixel format and transfer function and tries software decoding with hardware encoding. A failed hardware encoder falls back to libx264 for the process lifetime. Check **Video encoder** in Settings → Server status after a segment completes. Validate quality and sustained speed on the target hardware.

Adaptive output is H.264/AAC MPEG-TS at 240p/300 kbps, 360p/800 kbps, 480p/1.4 Mbps, 720p/2.8 Mbps and 1080p/5 Mbps, plus 128 kbps stereo audio. Resolutions above the source are omitted; smaller sources get a native-height low rendition. Video transcoding fits the source within 1920×1080 at 30 fps to stay within the advertised H.264 Main Level 4.0 limits. For example, the 1080p option for a 3840×1604 movie produces 1920×802 video. The playlist lists the encoded dimensions. Transcodes use no B-frames so WebKit can decode in presentation order after a seek or a quality switch. The frame clock starts at each requested boundary, with the same two-frame timestamp offset across segments and renditions to accommodate AAC priming. Original delivery preserves source frame rate/resolution/HDR. Video-copy delivery follows actual keyframe boundaries. Each segment includes packets from its start up to, but excluding, the next boundary. When possible the planner uses the primary video duration to exclude trailing subtitle cues and merges tails shorter than an output frame. Empty outputs cannot enter the cache. Compatible H.264 video is copied when only audio needs AAC conversion, avoiding video encoding and preserving its source frame rate. A bitrate ceiling alone does not force conversion when the source fits. HLS peak estimates include audio and a 10% allowance. Encoded video reserves 100 kbps with audio or 32 kbps without audio, including below the lowest ladder rung. On video transcodes, bitrate ceilings below 500 kbps reduce AAC to 96 kbps and those below 350 kbps reduce it to 48 kbps. Remux decisions include any AAC conversion before applying the ceiling, including for Original. The ceiling guides rendition selection. Actual segment sizes vary with content and muxing. Software HDR conversion resizes during the first zscale operation before tone mapping to SDR, except when burning subtitles to preserve the original subtitle canvas. Text subtitles use WebVTT; ASS/SSA and bitmap subtitles are burned in. Changing selected tracks creates a new revision and resumes at the absolute position.

With `encoderMode: "adaptive"`, the first request, a seek or a quality switch gets a single two-second transcode. The next consecutive request for the same rendition starts a window. This setting controls server work independently of the player's quality selection. It works for fixed-quality video transcodes too.

With `encoderMode: "window"`, each requested transcoded rendition produces at most six two-second segments per FFmpeg run. Completed files are published to the shared cache while the producer continues. Renditions are generated on demand. Cache readers pin published files; complete-cache admission is serialized, and temporary staging is bounded to one 12-second window per active viewer producer. Moving outside a window or changing rendition cancels the old producer before its replacement starts. Revision changes, stop and shutdown await subprocess exit, cache publication and temporary-directory cleanup. Remux/audio-only delivery continues using verified source boundaries and the segment producer.

The shipped default remains `segment` until comparative performance acceptance passes. Set `encoderMode` back to `segment` and restart to roll back sequential production. All three modes use the same URLs and session lifecycle.

The queue schedules waiting sessions fairly. This is on-demand encoding, so slow CPUs can still buffer; diagnostics expose startup time, encoding speed, queue depth and buffering reports. Session diagnostics add `operations` (video/audio copy, encode or none) and `delivery`: latest queue wait and generation time in milliseconds, reported buffered seconds, and cumulative reported rebuffer duration in milliseconds. Rebuffer duration excludes initial startup, seeking and intentional pause. Missing client telemetry starts at zero; these counters are transient and are not persisted as viewing history. A 60-second preparation deadline produces an actionable error instead of an indefinite wait. The browser bounds network retries and decoder recovery, and falls back once to HLS when direct playback fails or stalls without advancing.

## Diagnosing slow streams

Start with your session in Settings → Server status or `GET /api/v1/status/sessions` for the fields below. Compare several samples while the problem is happening. Queue and generation times describe the latest work, which can include prefetch.

| Symptom | What to check | First action |
| --- | --- | --- |
| Slow before the first byte | Compare `timings.probeMs` and `planMs` with `preparationMs`. Remux may scan the entire file for keyframes. | Run **Analyse playback** off-peak if preparation metadata is missing. |
| Playback repeatedly drains the buffer | Compare `delivery.generationMs` with the duration generated. A single worker taking over 2 s per 2 s segment falls behind. In window mode use `encodingSpeed` for the whole run. | Check `operations.video`. Try Original on a compatible client with enough bandwidth. Check whether it actually selects direct play or video copy. |
| High `queueWaitMs` with busy workers | Check concurrent viewers, analysis jobs, CPU and memory. | Measure a single viewer before raising concurrency. Extra encoders compete for CPU and memory. |
| Fast generation but rising `rebufferDurationMs` | Compare request start, first byte and completion against the remaining buffer, especially after quality changes. | Check actual segment bytes and transfer times. Try a lower fixed quality to isolate switching or bandwidth issues. |

## Fixed-quality transcoding

Use `npm run benchmark:transcode` to separate transcoding cost from browser startup and bandwidth. It generates 24 seconds of synthetic 1080p24 H.264 video with AAC in a temporary directory. It requests 720p H.264/AAC output through the production planner, software encoder and cache. Segment mode starts 12 FFmpeg processes in sequence. Window mode starts two, publishing each completed segment through `SegmentWindows`. The adaptive trial uses one standalone segment followed by two windows. One producer runs at a time. No server, config, library files or GPU are needed for software trials.

| Argument after `--` | Effect |
| --- | --- |
| `--hdr` | Generate 4K HEVC Main 10 with BT.2020/PQ tags. Requires libx265, zscale and tonemap. CPU intensive. |
| `--gop 2` | Request source keyframes every two seconds instead of ten. Accepts 1–24 seconds. |
| `--hardware cuda` | Request CUDA or use `--hardware vaapi` with optional `--device /dev/dri/renderD129`. Inspect `encoders` for fallback. Hardware trials omit CPU timings and cannot use `--threads`. |
| `--height 1080` | Set a fixed output height from the HLS ladder. |
| `--threads 4` | Override the libx264 thread count for this experiment only. Omit for production settings, currently two threads. Zero selects automatic threading. |
| `--runs 5` | Repeat each mode five times. Default three, range 1–30. |

JSON lines include per-trial measurements and medians. `readyMs` lists cumulative time to each published file. `firstMs` measures availability of the first two seconds. `elapsedMs` ends at the last publication. Divide 24 seconds by elapsed seconds to get `speed`, where 1× just keeps pace with playback. `cpuSeconds` sums FFmpeg user and system time across threads. The harness rotates mode order and waits for each producer to exit so its CPU report is complete. It checks every segment with ffprobe for H.264/AAC, resolution, pixel format, 60 decoded video frames, timestamp alignment, A/V start skew and, for HDR input, BT.709 transfer. Fixture creation and verification are outside the timed interval.

These are encoder and cache measurements. The harness excludes concurrent encoders, prefetch scheduling, HTTP, bandwidth adaptation and player buffering. Use the [browser benchmark](#performance-acceptance) to measure time to first playback and stalls. Matching the bitrate settings does not guarantee identical sizes or visual quality.

### Why sequential requests matter

[Jellyfin's HLS controller](https://github.com/jellyfin/jellyfin/blob/v10.11.5/Jellyfin.Api/Controllers/DynamicHlsController.cs#L1400-L1550) can keep the current transcode running for nearby requests and start a replacement for a distant seek. Oblecto's default `segment` mode opens the input and seeks for every two seconds of video. With [FFmpeg input seeking](https://ffmpeg.org/ffmpeg.html#Main-options), the decoder may need to start at an earlier keyframe and discard frames up to the requested position. This can repeat much of the same decoding on successive requests. Window mode spreads process startup and seeking across six segments and limits how much work continues after a pause.

### Software measurements (22 December 2026)

Medians from three runs per mode on a shared Ryzen 5 3600X, FFmpeg 9.1-3, backend `3ace447`, `nice -n 10`, 720p output. Each row shows segment → window. The comparison uses two Oblecto modes. Jellyfin served as a design reference.

| Source | Keyframe interval | Encoder threads | First segment (ms) | All 24 s (s) | Speed | FFmpeg CPU (s) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1080p H.264 | 2 s | 2 | 471 → 490 | 5.65 → 3.67 | 4.25× → 6.54× | 13.52 → 11.87 |
| 1080p H.264 | 10 s | 2 | 463 → 493 | 6.28 → 3.75 | 3.82× → 6.40× | 17.25 → 12.17 |
| 1080p H.264 | 10 s | 4 | 468 → 495 | 6.06 → 3.75 | 3.96× → 6.40× | 18.00 → 12.87 |
| 4K HEVC PQ | 10 s | 2 | 1328 → 1472 | 22.82 → 10.73 | 1.05× → 2.24× | 114.55 → 48.38 |

On the 1080p fixture, increasing the keyframe interval from two to ten seconds raised segment-mode CPU cost by 28%. Window-mode CPU cost rose by only 3%. The difference is consistent with repeated decoding between keyframes.

On the HDR fixture, windows cut CPU time by 58% and roughly doubled sustained throughput. The first segment took 144 ms longer. Across the three HDR trials, 15 of 33 gaps between successive publications exceeded two seconds in segment mode, with a maximum of 2.49 seconds. All 33 gaps in window mode stayed below two seconds, with a maximum of 1.82 seconds. An existing playback buffer can absorb an occasional slow segment.

Increasing libx264 from two threads to four with the ten-second H.264 keyframe interval barely changed first-segment time. Total elapsed time fell 3.5% in segment mode and stayed within 1% in window mode. CPU time rose in both modes. Keep the two-thread setting pending tests at higher resolutions and with multiple viewers.

### Adaptive producer check (22 December 2026)

One follow-up trial with the same 4K HDR fixture and 720p output used the new adaptive producer. All segments passed frame count, timestamp, audio and color checks.

| Mode | FFmpeg jobs | First segment | All 24 s | Speed | FFmpeg CPU |
| --- | ---: | ---: | ---: | ---: | ---: |
| Segment | 12 | 1.37 s | 22.73 s | 1.06× | 114.0 s |
| Window | 2 | 1.49 s | 10.69 s | 2.24× | 48.2 s |
| Adaptive | 3 | 1.33 s | 11.69 s | 2.05× | 52.7 s |

Adaptive retained most of the sustained improvement while producing the first segment independently. Its second publication came 1.67 seconds after the first. This sample cannot establish a startup improvement. Chromium playback checks covered 0.75, 1.5, 3 and 10 Mbps with 100 ms latency and a bandwidth drop. Confirm sustained speed with multiple viewers and real GPU drivers before general rollout.

## Concurrent playback

Run `npm run benchmark:playback -- --baseline-ref 1287d8f --concurrent --runs 3` on a host with Chromium, FFmpeg and ffprobe. The benchmark compares the archived revision in segment mode with current segment and adaptive production. Modes rotate across trials. Both players share the same two-slot scheduler. The second player starts when the first player's second encoding job begins, which exercises a running batch in adaptive mode. Both start in Auto at 3 Mbps and 100 ms latency. The first seeks to 27 seconds and requests 360p. The second drops to 0.75 Mbps. Both must advance after the changes.

JSON Lines include each viewer's startup, first time reaching at least 360p, rebuffer time, encoder queue waits and completed segment bytes. Unused bytes count completed outputs without a finished HTTP 200 response during the trial, including work ahead of the stop point. This does not measure partial encodes or whether downloaded frames were watched. On Linux, child CPU time measures reaped child processes during each pair, primarily FFmpeg and ffprobe. Summaries give p95 startup and queue delay, mean rebuffer time, unused bytes, CPU and failure counts. With three trials the startup p95 is the slowest of six viewers. Single-viewer acceptance still requires the separate tests below.

### Measurements on 29 December 2026

All nine two-viewer trials completed on a shared Ryzen 5 3600X with FFmpeg 9.1-3 and Chromium. Each viewer reached at least 360p. The baseline uses backend `1287d8f` and web `3dce70f`. The two candidate rows use the streaming changes in the working tree. Browser regression tests ran on the same host.

| Mode | Startup p95 | Queue p95 | First 360p p95 | Mean stall per viewer | Mean unused MB per viewer | Child CPU per pair |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Baseline segment | 960 ms | 536 ms | 6.99 s | 169 ms | 1.88 | 28.44 s |
| Updated segment | 937 ms | 555 ms | 6.98 s | 166 ms | 1.93 | 29.41 s |
| Updated adaptive | 1,062 ms | 0 ms | 5.74 s | 1,211 ms | 1.32 | 24.03 s |

Keep segment mode as the default. Adaptive used 18% less child CPU than updated segment mode, but the viewer whose bandwidth dropped stalled for 1.84–2.10 seconds in each adaptive trial. That viewer had no measured stalls in either segment run. The small startup and CPU differences between the two segment versions warrant more samples before drawing performance conclusions.

The separate packet probe used H.264 with B-frames and four-second keyframes at 30 fps. For the 4–8 second MKV segment, the packet count fell from 242 to 120 and the transfer fell from 514,368 to 252,860 bytes. The eight-second source with 21 ms of padding yielded four playable two-second segments in each mode. The regression suite checks decoded frame identity and AAC timing across seeks, and measures transport bytes on constrained streams.

At a 200 kbps ceiling, a 12-second 640×480 H.264/AAC test pattern produced six two-second segments per mode. Measured rates include the entire TS file. All 18 baseline segments exceeded the ceiling. All 18 updated segments stayed below it. The encoder reduces AAC to 48 kbps at this limit, which trades audio fidelity for a lower stream rate. Other content can yield different peaks.

| Mode | Baseline range | Updated range |
| --- | ---: | ---: |
| Segment | 265–279 kbps | 159–171 kbps |
| Adaptive | 228–265 kbps | 138–162 kbps |
| Window | 229–254 kbps | 140–156 kbps |

For the [fixed-quality benchmark](#fixed-quality-transcoding), each cell below is the median of three software encodes of 24 seconds of synthetic 1080p24 video to 720p30, with ten seconds between source keyframes. All outputs passed frame count, timestamp and A/V checks. The archived baseline was run again after the candidate to estimate host variability.

| Mode | Baseline elapsed | Updated elapsed | Baseline repeat elapsed | Updated first segment | Updated CPU |
| --- | ---: | ---: | ---: | ---: | ---: |
| Segment | 6.382 s | 7.468 s | 8.855 s | 551 ms | 19.05 s |
| Adaptive | 4.101 s | 4.806 s | 5.402 s | 543 ms | 14.08 s |
| Window | 3.875 s | 4.491 s | 5.288 s | 554 ms | 13.74 s |

The candidate fell between the two baseline runs for all three modes. These timings do not establish an encoder speedup or slowdown. Repeat on an idle host before sizing capacity.

## Performance acceptance

Run `npm run benchmark:playback -- --baseline-ref <commit> --runs 5 --play-seconds 8` from the repository root. The harness archives the specified backend and matching frontend submodule revision into a temporary directory, then compares that baseline, current segment, adaptive and window modes using synthetic 720p H.264/AAC media. The Auto trials force HLS to exercise the rendition ladder even when the browser reports a fast connection. The harness uses Chromium network emulation at 0.75, 1.5, 3 and 10 Mbps with 100 ms latency; Original is compared at 10 Mbps. JSON lines report first playback, cumulative rebuffering, selected height, failures and p95/mean summaries. Browser code is loaded before throttling, so this measures the media pipeline rather than deferred application download. One initial cold preparation is followed by warm preparation; OS file caches are not flushed. Use an idle machine and more runs for release acceptance.

Add `--trace` to include video events and media requests in each trial. Event `ms` and request `startMs`, `firstByteMs` and `endMs` share the page's time origin. Subtract the start time for latency. Requests include the asset name and encoded body bytes, omitting session URLs and tokens. A cancelled request can report zero bytes or a zero first-byte timestamp. Requests still downloading when the trial ends can be absent.

Before changing the default to window mode, require at least 20% lower p95 adaptive startup and 50% less rebuffer duration than the recorded baseline in constrained-network cases with measurable buffering; direct startup must stay within 10%, with no new playback failures. Also verify concurrent viewers, mid-playback bandwidth drops, cache pressure and actual Safari/iOS, Jellyfin clients, subtitles/HDR and configured GPUs. A short synthetic benchmark alone does not satisfy that release gate.

### Initial measurements

An exploratory run on 23 October 2026 compared baseline `9dbf52f60d0bd42e1b7ff788c2c1c1301e4e9b25` and its pinned web client with the candidate, using three trials per mode, 100 ms latency and the first eight seconds of playback. At this sample size, p95 is the largest sample:

| Connection / metric | Baseline | Segment mode | Window mode |
| --- | ---: | ---: | ---: |
| 0.75 Mbps Auto startup p95 | 6.57 s | 2.15 s | 2.03 s |
| 0.75 Mbps mean rebuffer time | 3.83 s | 0 s | 0 s |
| 1.5 Mbps Auto startup p95 | 3.65 s | 1.35 s | 1.28 s |
| 1.5 Mbps mean rebuffer time | 0 s | 0.011 s | 0 s |
| 10 Mbps Original startup p95 | 0.665 s | 0.666 s | 0.663 s |

There were no playback failures. Auto used the new 240p rendition on the 0.75 Mbps link versus the baseline's 360p minimum, so these results include the intended startup-quality tradeoff. They do not establish a fixed-quality encoding speedup or satisfy the broader release gate. Automated regression checks also cover both modes at 3 and 10 Mbps, a bandwidth drop, and basic playback/seek/retry on Chromium, Firefox and WebKit; bandwidth emulation itself is Chromium-only.

### Browser regression limitation (7 November 2026)

The backend-refactor validation passed 26 browser cases and skipped the 18 Chromium-only bandwidth cases on Firefox/WebKit. WebKit's `media failures stop retrying and expose an actionable error` case intermittently timed out waiting for playback to advance after retry: two of three isolated reruns passed. The same failure reproduced against pre-refactor backend `83876c3` with the same frontend and browser runtime. Media requests returned 200 after retry but the first segment was repeatedly requested. This remains a pre-existing playback recovery issue to investigate; the backend extraction does not establish that this acceptance case is reliable.

### Browser measurements (18 December 2026)

On backend `8d2d3c4` and web `1ccb4ea`, three Chromium trials per mode used the 720p fixture, 100 ms latency and eight seconds of Auto playback. Original measured startup only. The archived baseline was the same commit in segment mode, providing a repeatability check. The host was shared and some trials overlapped other CPU work. These are exploratory measurements.

| Connection | Final height | Segment median startup | Window median startup | Segment mean stall time | Window mean stall time |
| --- | ---: | ---: | ---: | ---: | ---: |
| Auto, 0.75 Mbps | 240p | 2.26 s | 2.25 s | 0 s | 0 s |
| Auto, 3 Mbps | 480p | 1.15 s | 1.11 s | 0.55 s | 0.21 s |
| Auto, 10 Mbps | 720p | 0.86 s | 0.85 s | 0 s | 0.10 s |
| Original, 10 Mbps | 720p | 0.69 s | 0.69 s | — | — |

All 36 trials started. Window mode missed the startup target. At 3 Mbps its worst startup was 1.45 s versus 1.63 s for segment mode and 1.46 s for the archived repeat. Mean stall time for that repeat was 0.92 s, illustrating the variability. Keep window mode opt-in and repeat with more trials on an idle host before drawing rollout conclusions.

A separate 3 Mbps segment-mode trace showed a 314 ms stall near the eight-second mark as playback switched from 240p to 480p. The two-second segment `480-4.ts` took 2.48 s to load, with 1.29 s before the first byte and 1.19 s for the body. The browser also fetched both resolutions for segment indices 1 and 2. This motivated the buffer requirement for switching up. Track duplicate bytes, stalls and time to reach 480p together to expose the quality tradeoff.

The same trace's first 240p segment was 141,940 bytes, about 568 kbps over two seconds. The manifest advertised 471 kbps peak. The revised peak estimate for that rendition is 571 kbps. Compare peak and average transport rates over longer samples when tuning `renditionBandwidth`.

In one follow-up ten-second Chromium trial per speed against `c957cac`, segment mode reached 480p at 3 Mbps and 720p at 10 Mbps with no repeated segment indices or measured stalls. Window mode repeated one index at each speed. This small sample does not establish a general speedup. The full Chromium suite also covered a bandwidth drop.

On this headless Linux host, WebKit timed out during original playback, an adaptive seek and window startup. The first two failures also reproduced on `c957cac`. GStreamer logged H.264 decoder errors. With OpenH264 and OpenAL's null audio backend, `GST_PLUGIN_FEATURE_RANK='openh264dec:MAX,avdec_h264:NONE' ALSOFT_DRIVERS=null npx playwright test --project=webkit` passed all eight applicable cases. This diagnostic workaround applies only to the test process.

### Testing HDR downscaling

Run `npm run benchmark:hdr -- --runs 3` on an idle host with FFmpeg, ffprobe, libx265, libx264, zscale, tonemap and SSIM support. Add `--seek` to encode the second segment starting between keyframes. This CPU-intensive test generates a temporary four-second 3840×2160 24 fps HEVC Main 10 test pattern tagged BT.2020/PQ with AAC audio. It uses no library files or server configuration.

The script asks `SegmentEncoder` to generate two seconds of video at 240p and 720p. It compares the production `early` resize with the `legacy` full-resolution tone map reconstructed only in the benchmark. It alternates which version runs first. Both versions use the same software encoder and bitrate settings.

Each JSON pair reports generation time in milliseconds, output bytes and, when available, FFmpeg CPU seconds and peak resident memory in KiB. Generation excludes fixture creation, verification, HTTP and queue time. The script checks resolution, codecs, 60 decoded video frames, A/V start times and BT.709 tags. SSIM measures similarity to the legacy decoded output. A score of 1 means identical samples. The test pattern cannot establish how real highlights, skin tones or fine detail will look.

On 18 December 2026, three paired runs per height used FFmpeg 9.1-3 on a shared Ryzen 5 3600X host. The benchmark ran at reduced priority (`nice -n 10`) alongside an active transcode. Medians below describe the first two seconds of media. CPU and memory columns show legacy → early resize.

| Output | Legacy elapsed | Early resize elapsed | CPU seconds | Peak memory | SSIM |
| --- | ---: | ---: | ---: | ---: | ---: |
| 240p | 24.08 s | 2.87 s | 17.90 → 3.29 | 1111 → 723 MiB | 0.950 |
| 720p | 26.84 s | 6.11 s | 19.37 → 5.65 | 1179 → 832 MiB | 0.980 |

Early resizing saved 82% of CPU time at 240p and 71% at 720p. Both medians still exceeded the two-second playback budget under load. A separate single seek trial also passed output checks at both heights. Use representative PQ and HLG sources to check highlights, color, motion and subtitle rendering on the target display. Also check sustained speed with multiple viewers.

## Federation

Federation setup, mutual pairing and metadata protocol v2 are documented in [Federation](FEDERATION.md). Upgrade both metadata peers together. The existing TLS media port and configured trust/key material are retained. Media protocol v1 uses a random RSA challenge inside the verified TLS connection. Each frame has a four-byte big-endian body length, a four-byte JSON-header length, a JSON header, and optional raw media bytes. Frames are limited to 1 MiB; headers to 64 KiB; media chunks to 32 KiB.

Operations are `hello`/`authenticate`, `create`, `update`, `heartbeat`, `serve`, `stop`, and `cancel`. Request IDs associate results and streaming frames. The owning server validates that requested files are local and generates output. Segment boundaries remain at the origin. Creation returns media and plan details, updates return just the revised plan and identifiers, and heartbeat and stop return acknowledgements. Older clients can ignore the smaller payloads. Upgrade the origin for long timelines. Stop cancels active transfers and waits up to two seconds for peer acknowledgement before closing the connection. The receiving server proxies bytes and rewrites playlist tokens to its own scoped lease; it never transcodes the resulting stream again. Backpressure, request cancellation, idle request deadlines, and disconnect cleanup are propagated. Peer authentication has a ten-second deadline. Media requests have a sixty-second inactivity deadline.

Oblecto control/session APIs are breaking changes; see [API.md](API.md). Emby/Jellyfin public endpoint shapes remain compatible, while the implementation delegates negotiation and delivery to the same engine. Returned URLs stay on the Emby server and do not expose source paths.

## Verification

- `npm run test:mocha` runs the unit tests, including the playback planner, lifecycle, HTTP and real FFmpeg tests. Tests that call the real metadata services are separate, in `npm run test:network`.
- `npx mocha --extension ts --require tsx tests/mocha/playbackEngine.spec.ts tests/mocha/playbackDelivery.spec.ts tests/mocha/segmentReliability.spec.ts tests/mocha/sessionReliability.spec.ts tests/mocha/playbackFederation.spec.ts tests/mocha/streamingSessionCreate.spec.ts tests/mocha/embyItems.spec.ts tests/mocha/embySessionsPlayingProgress.spec.ts tests/mocha/realtimePlaybackLifecycle.spec.ts` runs the focused backend suite. Federation tests also require OpenSSL.
- `npx playwright install --with-deps chromium firefox webkit`, then `npm run test:playback:browser`, runs real generated media through the production browser playback controller and server. Fixtures, keys and cache data use temporary directories; test servers do not use a live library/database.
- `npm run test:startup` checks the built server’s SIGINT/SIGTERM shutdown and the TUI lifecycle using temporary configuration and databases.
- `npm --prefix Oblecto-Web run build` checks the web bundle. `npm run build` also installs frontend dependencies as defined by the repository's release command.

Before release, manually check actual Safari/iOS and Jellyfin web/Media Player: original playback, resume, forward/backward seeks, bandwidth-constrained adaptive playback, audio and text/ASS/bitmap subtitle changes, pause across idle periods, concurrent viewers and stop cleanup. Test configured GPUs and representative HDR material on deployment hardware. WebKit automation is not a substitute for actual iOS device acceptance. Deployment is not performed by these tests.

## Chapters, seek thumbnails and skip controls

New local movie and episode files receive low-priority analysis after identification. For existing files, use Settings → Maintenance → Analyse playback, or `POST /api/v1/system/maintenance` with `{ "action": "analyse", "target": "all" }`. Analysis fills missing data and preserves manually set segments. Playback works while analysis is pending; reopening a session picks up completed analysis.

FFprobe reads chapter times and titles. Recognised chapter titles identify intros, credits, recaps and previews. For episodes of at least five minutes, FFmpeg's chromaprint muxer compares audio with nearby episodes in the same season to find shared intros and credits. A lone episode waits for another episode; unavailable chromaprint falls back to chapter titles. Detection is approximate and depends on shared audio; use the file segment API to correct ranges. Movies use chapter titles, without fingerprint comparison.

`streaming.trickplay` and `streaming.detectSegments` default to true. `streaming.trickplayInterval` defaults to 10 seconds and accepts integers from 1 to 60. Thumbnails are 320 pixels wide, preserve display aspect ratio, and are packed into 10×10 JPEG sheets under `assets.trickplayLocation` (default `/etc/oblecto/assets/trickplay/`). Generation uses keyframes and fills the tail with the last available frame; HDR is tone mapped when supported. Thumbnail sheets are removed when their file record is cleaned up. Analysis processes are cancelled and awaited during shutdown.

Oblecto Web provides separate Audio and Subtitles menus on the player. Playback settings opens a compact list of Quality, Speed, Source (when multiple files exist), and Chapters (when available). Each category opens its own page; Back returns to the list. Track codecs, channel layouts, accessibility labels, and source filenames remain available inside their menus. The captions button opens Subtitles; the C key still toggles captions. Desktop menus open beside their buttons and phones use bottom sheets.

Oblecto Web shows chapter boundaries and chapter names on the seek bar, chapter navigation under Playback settings → Chapters, and thumbnail previews while hovering or dragging. Skip buttons seek to the end of intro, credit, recap or preview ranges. Episode autoplay uses terminal detected credits as its countdown start; a credits sequence followed by another scene can be skipped without jumping over that scene. With no credit markers it retains the 30-second countdown lead; with known credits followed by another scene, autoplay waits until playback ends. Missing thumbnails fall back to time-only previews. Federated playback currently supplies no markers or thumbnails.

Jellyfin item details expose `Chapters`, `Trickplay`, and media source `HasSegments`. Authenticated image-sheet and image-playlist routes serve thumbnails; `/MediaSegments/{itemId}` returns segments with seconds converted to ticks, and accepts file media source IDs used by jellyfin-web. The client's own segment preferences determine prompting or automatic skipping.

## Viewing telemetry

`POST /playback/sessions/:id/progress` continues to accept `revision`, `position`, `paused` and
`buffering`. The native player also sends optional `sequence` (increasing nonnegative integer),
`activeSeconds` (cumulative active wall-clock seconds), `playedRanges` (cumulative `[start,end]`
media-second pairs, at most 1024), and `playbackRate`. These counters continue across revisions of
one managed session. `failed: true` records a terminal client playback error as `CLIENT_FAILED`.
Older clients can omit the additions; their viewing is estimated from successive progress reports.

A client can omit position with `failed: true` if it never obtained a playable position. The server records only the failure in that case.

The native player samples monotonic elapsed time on player events, accumulates the browser's played
ranges, and reports transitions plus the existing 10-second heartbeat. Server checks bound elapsed
credit, sequence ordering, media ranges, and revision changes. Ranges merge for distinct coverage;
a seek changes resume position without claiming the skipped part. Statistics remain client-reported
estimates, not proof that a person watched. Stop/timeout/shutdown add no unreported time; sessions
unfinished at startup are marked interrupted. Resume state and manual watched changes remain independent.
See [API statistics](API.md#statistics) for metric definitions and retention.
