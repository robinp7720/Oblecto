import type { IConfig } from '../../interfaces/config.js';
import type { PlaybackSession } from './PlaybackService.js';
import type { SegmentCache } from './cache.js';
import { run } from './process.js';
import { renditionResolution, trackOperations } from './planner.js';
import { PlaybackError } from './types.js';

export interface EncoderDependencies {
    cache: Pick<SegmentCache, 'acquire'>;
    ffmpeg(): string;
    transcoding(): Pick<IConfig['transcoding'], 'hardwareAcceleration' | 'hardwareAccelerator'>;
    vaapiDevice(): string | undefined;
    run?: typeof run;
    lifetime?: AbortSignal;
}

/** Generates segments and owns hardware detection/fallback; session lifetime stays with the caller. */
export class SegmentEncoder {
    private hardware?: Promise<string | null>;
    private filters?: Promise<string>;
    private readonly unsupportedToneMap = new Set<string>();
    private readonly unsupportedDecode = new Set<string>();
    private readonly run: typeof run;
    constructor(private readonly dependencies: EncoderDependencies) {
        this.run = dependencies.run ?? run;
    }
    private get ffmpeg(): string { return this.dependencies.ffmpeg(); }
    private async encoder(): Promise<string | null> {
        this.hardware ??= (async () => {
            if (!this.dependencies.transcoding()?.hardwareAcceleration)
                return null;
            const type = this.dependencies.transcoding().hardwareAccelerator;
            const candidate =
                type === 'cuda'
                    ? 'h264_nvenc'
                    : type === 'vaapi'
                      ? 'h264_vaapi'
                      : null;
            if (!candidate) return null;
            // FFmpeg can advertise NVENC/VAAPI even when the device is absent
            // from the container. Probe once without opening a viewer's file.
            const vaapi = type === 'vaapi';
            const device = this.dependencies.vaapiDevice() ?? '/dev/dri/renderD128';
            try {
                await this.run(this.ffmpeg, [
                    '-v', 'error', '-nostdin',
                    ...(vaapi ? ['-vaapi_device', device] : []),
                    '-f', 'lavfi', '-i', 'color=size=256x256:rate=1',
                    '-frames:v', '1',
                    ...(vaapi ? ['-vf', 'format=nv12,hwupload'] : []),
                    '-c:v', candidate, '-f', 'null', '-'
                ], this.dependencies.lifetime, 5000);
                return candidate;
            } catch { return null; }
        })();
        return this.hardware;
    }
    async segment(
        s: PlaybackSession,
        rendition: string,
        index: number,
        output: string,
        endIndex = index + 1,
        signal = s.signal.signal,
        window = false
    ): Promise<void> {
        const plan = s.plan;
        const start = plan.boundaries[index];
        const end = plan.boundaries[endIndex];
        const length = end - start;
        const operations = trackOperations(plan);
        const copyingVideo = operations.video === 'copy';
        const outputArgs = window
            ? ['-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', '-hls_flags', 'temp_file', '-start_number', String(index), '-hls_segment_filename', `${output}/%d.ts`, `${output}/index.m3u8`]
            : ['-f', 'mpegts', output];
        const target = plan.renditions.find((r) => r.id === rendition)!;
        const size = renditionResolution(plan, target.height);
        const height = size?.height ?? target.height;
        const dimensions = `w=${size?.width ?? -2}:h='min(${height},ih)'`;
        const quality = { bitrate: target.bitrate, dimensions };
        const args = [
            '-hide_banner',
            '-loglevel',
            'error',
            '-nostdin',
            '-y',
            ...(copyingVideo ? ['-copyts'] : []),
            '-ss',
            String(start),
            '-i',
            s.media.path,
            '-t',
            String(copyingVideo ? end : length)
        ];
        if (plan.video) args.push('-map', `0:${plan.video.index}`);
        else args.push('-vn');
        if (plan.audio) args.push('-map', `0:${plan.audio.index}`);
        else args.push('-an');
        args.push('-sn');
        // Preserve the original subtitle canvas. Otherwise shrink HDR frames
        // before the expensive floating point color conversion and tone map.
        const earlyResize = plan.hdr && !plan.burnSubtitles && (plan.video?.height ?? 0) > height;
        const encode = async (hardware: string | null, device?: 'cuda' | 'vaapi', toneMap?: 'cuda' | 'opencl'): Promise<void> => {
            const command = [...args];
            if (operations.video !== 'encode') {
                if (plan.video) command.push('-c:v', 'copy');
                if (plan.audio) command.push('-c:a', operations.audio === 'copy' ? 'copy' : 'aac');
                if (operations.audio === 'encode') command.push('-b:a', String(plan.audioBitrate ?? 128000), '-ac', '2', '-ar', '48000');
                if (copyingVideo) {
                    // A demuxer may seek to the previous GOP, and B-frame DTS
                    // can admit the next keyframe before -t. Keep original PTS
                    // and drop packets outside [start, end) without re-encoding.
                    // Allow microsecond rounding in FFprobe's keyframe times.
                    const trim = `noise=amount=0:drop='lt(pts*tb,${start}-0.000001)+gte(pts*tb,${end}-0.000001)'`;
                    command.push('-bsf:v', trim, '-avoid_negative_ts', 'disabled');
                    if (plan.audio) command.push('-bsf:a', trim);
                    if (operations.audio === 'encode') command.push('-af', `atrim=start=${start}:end=${end}`);
                }
            }
            else {
                if (plan.video) {
                    const filters: string[] = [];
                    if (device) {
                        command.unshift('-hwaccel', device, '-hwaccel_output_format', device);
                        if (device === 'vaapi')
                            command.unshift('-hwaccel_device', this.dependencies.vaapiDevice() ?? '/dev/dri/renderD128');
                        if (plan.hdr && device === 'vaapi') {
                            filters.push(
                                `scale_vaapi=${dimensions}:format=p010le`,
                                'tonemap_vaapi=format=nv12:p=bt709:t=bt709:m=bt709'
                            );
                        } else if (toneMap === 'cuda') {
                            filters.push(
                                `scale_cuda=${dimensions}:format=p010le`,
                                'tonemap_cuda=format=yuv420p:p=bt709:t=bt709:m=bt709:tonemap=hable:desat=0'
                            );
                        } else if (toneMap === 'opencl') {
                            // Stock FFmpeg can use an OpenCL GPU. Resize before the
                            // transfer and explicitly exclude CPU OpenCL devices.
                            command.unshift('-init_hw_device', 'opencl=ocl:,device_type=gpu', '-filter_hw_device', 'ocl');
                            filters.push(
                                `scale_cuda=${dimensions}:format=p010le`,
                                'hwdownload', 'format=p010le', 'hwupload',
                                'tonemap_opencl=format=nv12:p=bt709:t=bt709:m=bt709:tonemap=hable:desat=0',
                                'hwdownload', 'format=nv12'
                            );
                        } else if (plan.hdr) {
                            filters.push('hwdownload', 'format=p010le', 'format=yuv420p10le');
                        } else {
                            filters.push(`scale_${device}=${dimensions}:format=nv12`);
                        }
                    }
                    const deviceFrames = device !== undefined && (!plan.hdr || device === 'vaapi' || toneMap === 'cuda');
                    if (plan.hdr && !deviceFrames && !toneMap)
                        filters.push(
                            earlyResize ? `zscale=t=linear:npl=100:${dimensions}:f=bicubic` : 'zscale=t=linear:npl=100',
                            'format=gbrpf32le',
                            'zscale=p=bt709',
                            'tonemap=tonemap=hable:desat=0',
                            'zscale=t=bt709:m=bt709:r=tv'
                        );
                    if (plan.burnSubtitles && plan.subtitle) {
                        if (
                            ['ass', 'ssa'].includes(
                                plan.subtitle.codec_name ?? ''
                            )
                        ) {
                            // Use a safe generated filename rather than interpolating source paths into filter expressions.
                            const lease = await this.dependencies.cache.acquire(
                                `${s.sessionId}/${s.revision}/ass`,
                                async (file) => {
                                    await this.run(
                                        this.ffmpeg,
                                        [
                                            '-v',
                                            'error',
                                            '-y',
                                            '-i',
                                            s.media.path,
                                            '-map',
                                            `0:${plan.subtitle!.index}`,
                                            '-c:s',
                                            'ass',
                                            '-f',
                                            'ass',
                                            file
                                        ],
                                        signal
                                    );
                                }
                            );
                            try {
                                filters.push(
                                    `setpts=PTS+${start}/TB`,
                                    `ass=filename='${lease.path}'`,
                                    `setpts=PTS-STARTPTS`
                                );
                                await this.encodeVideo(
                                    s,
                                    command,
                                    filters,
                                    quality,
                                    hardware,
                                    'source',
                                    start,
                                    outputArgs,
                                    signal
                                );
                            } finally {
                                lease.release();
                            }
                            return;
                        }
                        // Bitmap subtitles are decoded alongside video and composited before scaling.
                        command.splice(
                            command.indexOf('-t'),
                            0,
                            '-i',
                            s.media.path
                        );
                        command.push(
                            '-filter_complex',
                            `[0:${plan.video.index}]setpts=PTS+${start}/TB[base];[1:${plan.subtitle.index}]scale=${plan.video.width}:${plan.video.height}[sub];[base][sub]overlay=eof_action=pass,setpts=PTS-STARTPTS[vsub]`,
                            '-map',
                            '-0:v',
                            '-map',
                            '[vsub]'
                        );
                    }
                    await this.encodeVideo(
                        s,
                        command,
                        filters,
                        quality,
                        hardware,
                        deviceFrames ? 'device' : earlyResize || toneMap ? 'resized' : 'source',
                        start,
                        outputArgs,
                        signal
                    );
                    return;
                }
                if (plan.audio)
                    command.push(
                        '-c:a',
                        'aac',
                        '-b:a',
                        '128k',
                        '-ac',
                        '2',
                        '-ar',
                        '48000'
                    );
            }
            command.push(
                '-output_ts_offset',
                String(copyingVideo ? 0 : start),
                '-muxdelay',
                '0',
                '-muxpreload',
                '0',
                ...outputArgs
            );
            await this.run(this.ffmpeg, command, signal, 60000);
        };
        const begun = Date.now();
        const hardware =
            trackOperations(s.plan).video === 'encode' ? await this.encoder() : null;
        try {
            const codec = plan.video?.codec_name ?? '';
            const device = hardware === 'h264_vaapi' ? 'vaapi' : 'cuda';
            const key = `${device}/${codec}/${plan.video?.pix_fmt}/${plan.video?.color_transfer}`;
            const canDecode = hardware !== null && !plan.burnSubtitles &&
                ['h264', 'hevc', 'vp9', 'av1'].includes(codec) &&
                (!plan.hdr || (plan.video?.color_transfer === 'smpte2084' && plan.video.pix_fmt === 'yuv420p10le')) &&
                !this.unsupportedDecode.has(key);
            if (canDecode) {
                try {
                    let mapper: string | undefined;
                    if (device === 'cuda' && plan.hdr) {
                        this.filters ??= this.run(this.ffmpeg, ['-hide_banner', '-filters'], this.dependencies.lifetime, 5000).catch(() => '');
                        const available = await this.filters;
                        for (const candidate of ['cuda', 'opencl'] as const) {
                            const name = `tonemap_${candidate}`;
                            if (!available.includes(name) || this.unsupportedToneMap.has(name)) continue;
                            try {
                                await encode(hardware, device, candidate);
                                mapper = name;
                                break;
                            } catch (error) {
                                if (signal.aborted || !(error instanceof PlaybackError) || error.code !== 'ENCODING_FAILED') throw error;
                                this.unsupportedToneMap.add(name);
                            }
                        }
                    }
                    if (mapper === undefined) await encode(hardware, device);
                    const filter = plan.hdr ? ` + ${mapper ?? (device === 'vaapi' ? 'tonemap_vaapi' : 'software tone map')}` : '';
                    s.videoEncoder = `${device}${filter} + ${hardware}`;
                } catch (error) {
                    if (signal.aborted || (error instanceof PlaybackError && error.code !== 'ENCODING_FAILED')) throw error;
                    // Some devices can encode H.264 but lack a source decoder
                    // or VPP filter. Retain their encoder on subsequent jobs.
                    this.unsupportedDecode.add(key);
                    await encode(hardware);
                    s.videoEncoder = hardware;
                }
            } else {
                await encode(hardware);
                if (trackOperations(plan).video === 'encode') s.videoEncoder = hardware ?? 'libx264';
            }
        } catch (error) {
            if (hardware === null || signal.aborted || (error instanceof PlaybackError && error.code !== 'ENCODING_FAILED')) throw error;
            this.hardware = Promise.resolve(null);
            await encode(null);
            s.videoEncoder = 'libx264';
        }
        s.delivery.generationMs = Date.now() - begun;
        s.encodingSpeed = length / Math.max(0.001, (Date.now() - begun) / 1000);
    }
    private async encodeVideo(
        s: PlaybackSession,
        command: string[],
        filters: string[],
        quality: { bitrate: number; dimensions: string },
        hardware: string | null,
        frames: 'device' | 'resized' | 'source',
        start: number,
        outputArgs: string[],
        signal: AbortSignal
    ): Promise<void> {
        const deviceFrames = frames === 'device';
        if (frames === 'source') filters.push(`scale=${quality.dimensions}`);
        // Fractional frame rates can leave the first post-seek frame one tick late.
        filters.push('fps=30:start_time=0');
        if (!deviceFrames) filters.push('format=yuv420p');
        if (hardware === 'h264_vaapi' && !deviceFrames) {
            command.unshift(
                '-vaapi_device',
                this.dependencies.vaapiDevice() ??
                    '/dev/dri/renderD128'
            );
            filters.push('format=nv12', 'hwupload');
        }
        if (command.includes('-filter_complex')) {
            const i = command.indexOf('-filter_complex');
            command[i + 1] = command[i + 1].replace(
                '[vsub]',
                `[overlay];[overlay]${filters.join(',')}[vsub]`
            );
        } else command.push('-vf', filters.join(','));
        if (s.plan.hdr) command.push('-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709');
        command.push('-c:v', hardware ?? 'libx264');
        if (hardware === null)
            command.push(
                '-preset',
                'veryfast',
                '-threads',
                '2',
                '-sc_threshold',
                '0'
            );
        command.push(
            // WebKit can reject reordered frames when resuming inside an HLS segment.
            // Keep decode and presentation order identical across rendition switches.
            '-bf', '0',
            '-profile:v', 'main', '-level:v', '4.0',
            '-b:v',
            String(quality.bitrate),
            '-maxrate',
            String(quality.bitrate),
            '-bufsize',
            String(quality.bitrate * 2),
            '-g',
            '60',
            '-keyint_min',
            '60',
            '-force_key_frames',
            'expr:gte(t,n_forced*2)',
            '-pix_fmt',
            hardware === 'h264_vaapi' ? 'vaapi' : deviceFrames ? 'cuda' : 'yuv420p'
        );
        if (s.plan.audio)
            command.push(
                '-c:a',
                'aac',
                '-b:a',
                String(s.plan.audioBitrate ?? 128000),
                '-ac',
                '2',
                '-ar',
                '48000'
            );
        // Standalone TS defaults to PAT/PMT every 100 ms. At very low
        // bitrates those repetitions alone can consume 30 kbps.
        if (quality.bitrate < 300000 && outputArgs.includes('mpegts')) command.push('-pat_period', '0.5');
        command.push(
            // Keep the existing timeline offset across renditions. AAC priming
            // would otherwise cause the muxer to shift only the first segment.
            '-output_ts_offset',
            String(start + 2 / 30),
            '-muxdelay',
            '0',
            '-muxpreload',
            '0',
            ...outputArgs
        );
        await this.run(this.ffmpeg, command, signal, 60000);
    }
}
