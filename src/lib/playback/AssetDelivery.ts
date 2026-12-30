import { promises as fs } from 'node:fs';
import mime from 'mime-types';
import type { Request, Response } from 'express';
import type { File } from '../../models/file.js';
import type { PlaybackSession } from './PlaybackService.js';
import type { SegmentCache } from './cache.js';
import type { SegmentWindows } from './windows.js';
import type { SegmentEncoder } from './SegmentEncoder.js';
import { run, type Scheduler } from './process.js';
import { PlaybackError } from './types.js';
import { renditionBandwidth, renditionCodecs, renditionResolution, trackOperations } from './planner.js';
import { sendFile } from './http.js';

export interface DeliveryDependencies {
    cache: SegmentCache;
    scheduler: Scheduler;
    windows: SegmentWindows;
    encoder: Pick<SegmentEncoder, 'segment'>;
    ffmpeg(): string;
    encoderMode(): 'adaptive' | 'segment' | 'window' | undefined;
    trickplaySheet(file: File, index: number): string | null | undefined;
}

/** Asset formatting and delivery. The service validates revisions and tracks active requests. */
export class AssetDelivery {
    // Both duplicate requests and promoted prefetch share one producer.
    private readonly demand = new Map<string, { controller: AbortController; readers: number }>();
    private readonly requests = new WeakMap<PlaybackSession, {
        scope: string;
        index: number;
        prefetch: Map<number, AbortController>;
        sequence: { controller: AbortController; readers: number };
    }>();
    constructor(private readonly dependencies: DeliveryDependencies) {}
    private get ffmpeg(): string { return this.dependencies.ffmpeg(); }
    async serveTrickplay(
        s: PlaybackSession,
        index: number,
        req: Request,
        res: Response
    ): Promise<void> {
        const sheet = s.remote ? null : this.dependencies.trickplaySheet(s.file, index);
        if (!sheet)
            throw new PlaybackError('MEDIA_NOT_FOUND', 'No such thumbnail sheet', 404);
        res.setHeader('Cache-Control', 'private, max-age=86400');
        res.setHeader('Referrer-Policy', 'no-referrer');
        await sendFile(req, res, sheet, 'image/jpeg', s.signal.signal);
    }
    async serve(
        s: PlaybackSession,
        asset: string,
        req: Request,
        res: Response
    ): Promise<void> {
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        const firstByte = (): void => {
            if (s.timings.firstMediaMs !== null || req.method !== 'GET') return;
            s.startupMs = s.timings.firstMediaMs = Math.round(performance.now() - s.startedMonotonic);
        };
        if (s.remote) {
            const media = asset === 'original' || /^[a-z0-9]+-\d+\.ts$/.test(asset);
            await s.remote.client.serve(s.remote.id, asset, req, res, media ? firstByte : undefined,
                s.signal.signal, asset === 'original' ? s.transferActivity : undefined);
            return;
        }
        const plan = s.plan;
        const link = (name: string) => `${name}?token=${s.token}`;
        if (asset === 'original') {
            if (plan.method !== 'direct')
                throw new PlaybackError(
                    'INVALID_SELECTION',
                    'Original playback was not negotiated'
                );
            await sendFile(
                req,
                res,
                s.media.path,
                mime.lookup(s.media.path) || 'application/octet-stream',
                s.signal.signal,
                firstByte,
                s.transferActivity
            );
            return;
        }
        if (s.options.forceDirect === true)
            throw new PlaybackError(
                'MEDIA_NOT_FOUND',
                'Playback asset does not exist',
                404
            );
        if (asset === 'master.m3u8') {
            const tracks =
                plan.subtitle && !plan.burnSubtitles
                    ? [`#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Subtitles",DEFAULT=YES,AUTOSELECT=YES,URI="${link('subtitles.m3u8')}"`]
                    : [];
            const variants = plan.renditions.flatMap((r) => {
                const { peak, average } = renditionBandwidth(plan, r.bitrate);
                const size = renditionResolution(plan, r.height);
                const resolution = size ? `,RESOLUTION=${size.width}x${size.height}` : '';
                return [
                    `#EXT-X-STREAM-INF:BANDWIDTH=${peak},AVERAGE-BANDWIDTH=${average},CODECS="${renditionCodecs(plan)}"${resolution}${tracks.length ? ',SUBTITLES="subs"' : ''}`,
                    link(`${r.id}.m3u8`)
                ];
            });
            res.type('application/vnd.apple.mpegurl').send(
                [
                    '#EXTM3U',
                    '#EXT-X-VERSION:3',
                    ...tracks,
                    ...variants,
                    ''
                ].join('\n')
            );
            return;
        }
        if (
            asset === 'subtitles.m3u8' &&
            plan.subtitle &&
            !plan.burnSubtitles
        ) {
            res.type('application/vnd.apple.mpegurl').send(
                `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:${Math.ceil(s.media.duration)}\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:${s.media.duration.toFixed(6)},\n${link('subtitle.vtt')}\n#EXT-X-ENDLIST\n`
            );
            return;
        }
        const variant = /^([a-z0-9]+)\.m3u8$/.exec(asset);
        if (variant && plan.renditions.some((r) => r.id === variant[1])) {
            const durations = plan.boundaries
                .slice(0, -1)
                .map((t, i) => plan.boundaries[i + 1] - t);
            res.type('application/vnd.apple.mpegurl').send(
                [
                    '#EXTM3U',
                    '#EXT-X-VERSION:3',
                    `#EXT-X-TARGETDURATION:${Math.ceil(durations.reduce((max, duration) => Math.max(max, duration), 0))}`,
                    '#EXT-X-MEDIA-SEQUENCE:0',
                    '#EXT-X-PLAYLIST-TYPE:VOD',
                    ...durations.flatMap((d, i) => [
                        `#EXTINF:${d.toFixed(6)},`,
                        link(`${variant[1]}-${i}.ts`)
                    ]),
                    '#EXT-X-ENDLIST',
                    ''
                ].join('\n')
            );
            return;
        }
        if (asset === 'subtitle.vtt' || /^subtitle-\d+\.vtt$/.test(asset)) {
            const subtitle = asset === 'subtitle.vtt' ? plan.subtitle : s.media.streams.find(track => track.codec_type === 'subtitle' && track.index === Number(asset.slice(9, -4)));
            if (!subtitle || !['subrip', 'webvtt', 'mov_text', 'text'].includes(subtitle.codec_name ?? '')) throw new PlaybackError('UNSUPPORTED_MEDIA', 'Subtitle requires video rendering', 422);
            const lease = await this.dependencies.cache.acquire(
                `${s.sessionId}/${s.revision}/vtt/${subtitle.index}`,
                (file) =>
                    this.dependencies.scheduler.submit(
                        s.sessionId,
                        s.signal.signal,
                        async () => {
                            await run(
                                this.ffmpeg,
                                [
                                    '-v',
                                    'error',
                                    '-y',
                                    '-i',
                                    s.media.path,
                                    '-map',
                                    `0:${subtitle.index}`,
                                    '-f',
                                    'webvtt',
                                    file
                                ],
                                s.signal.signal
                            );
                            if ((await fs.stat(file)).size > 16 * 1024 ** 2)
                                throw new PlaybackError(
                                    'UNSUPPORTED_MEDIA',
                                    'Subtitle track exceeds supported size',
                                    422
                                );
                            const contents = await fs.readFile(file, 'utf8');
                            await fs.writeFile(
                                file,
                                contents.replace(
                                    'WEBVTT',
                                    'WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:0'
                                )
                            );
                        }
                    )
            );
            try {
                await sendFile(
                    req,
                    res,
                    lease.path,
                    'text/vtt',
                    s.signal.signal
                );
            } finally {
                lease.release();
            }
            return;
        }
        const segment = /^([a-z0-9]+)-(\d+)\.ts$/.exec(asset);
        if (
            !segment ||
            !plan.renditions.some((r) => r.id === segment[1]) ||
            Number(segment[2]) >= plan.boundaries.length - 1
        )
            throw new PlaybackError(
                'MEDIA_NOT_FOUND',
                'Playback asset does not exist',
                404
            );
        const index = Number(segment[2]);
        if (res.destroyed) return;
        const owner = s.sessionId;
        const scope = `${owner}/${s.revision}/${segment[1]}`;
        const lifetime = s.signal.signal;
        const mode = this.dependencies.encoderMode() ?? 'segment';
        const video = trackOperations(plan).video === 'encode';
        const previous = this.requests.get(s);
        const same = previous?.scope === scope && !previous.sequence.controller.signal.aborted;
        const consecutive = same && previous.index + 1 === index;
        const restart = !same || (!consecutive && previous.index !== index);
        // Once requested, a prefetched segment belongs to the viewer. A later
        // change of rendition must not cancel a shared in-flight demand job.
        const promoted = same ? previous.prefetch.get(index) : undefined;
        if (same) previous.prefetch.delete(index);
        if (restart) {
            for (const controller of previous?.prefetch.values() ?? []) controller.abort();
            this.dependencies.windows.cancel(owner);
        }
        const state = {
            scope,
            index,
            prefetch: restart ? new Map<number, AbortController>() : previous.prefetch,
            sequence: restart ? { controller: new AbortController(), readers: 0 } : previous.sequence
        };
        this.requests.set(s, state);
        const key = `${scope}/${index}`;
        const demand = this.demand.get(key) ?? { controller: promoted ?? new AbortController(), readers: 0 };
        this.demand.set(key, demand);
        demand.readers++;
        state.sequence.readers++;
        this.dependencies.scheduler.promote(owner, key);
        let released = false;
        const release = (): void => {
            if (released) return;
            released = true;
            res.off('close', release);
            const disconnected = res.destroyed && !res.writableFinished;
            if (--demand.readers === 0) {
                this.demand.delete(key);
                if (disconnected) demand.controller.abort();
            }
            if (--state.sequence.readers === 0 && disconnected) {
                state.sequence.controller.abort();
                for (const controller of state.prefetch.values()) controller.abort();
            }
        };
        res.once('close', release);
        const track = (operation: Promise<void>): void => {
            s.operations.add(operation);
            void operation.finally(() => s.operations.delete(operation)).catch(() => {});
        };
        const single = (n: number, controller?: AbortController): ReturnType<SegmentCache['acquire']> => {
            const queuedAt = performance.now();
            const signal = AbortSignal.any([lifetime, (controller ?? demand.controller).signal]);
            return this.dependencies.cache.acquire(`${scope}/${n}`, file =>
                this.dependencies.scheduler.submit(owner, signal, () => {
                    s.delivery.queueWaitMs = performance.now() - queuedAt;
                    return this.dependencies.encoder.segment(s, segment[1], n, file, n + 1, signal);
                }, controller && state.prefetch.has(n) ? 1 : 0, `${scope}/${n}`));
        };
        const acquire = (): ReturnType<SegmentCache['acquire']> => {
            if (!video || mode === 'segment' || (mode === 'adaptive' && !consecutive))
                return single(index);
            const queuedAt = performance.now();
            const active = AbortSignal.any([lifetime, state.sequence.controller.signal]);
            return this.dependencies.windows.acquire(owner, scope, index, plan.boundaries.length - 1, active,
                (directory, first, end, signal) =>
                    this.dependencies.scheduler.submit(owner, signal, () => {
                        s.delivery.queueWaitMs = performance.now() - queuedAt;
                        return this.dependencies.encoder.segment(s, segment[1], first, directory, end, signal, true);
                    }), track);
        };
        let lease: Awaited<ReturnType<typeof acquire>> | undefined;
        try {
            lease = await acquire().catch((error: unknown) => {
                // A rapid switch back can still see a cancelled cache reservation.
                if (error instanceof PlaybackError && error.code === 'CANCELLED' && !lifetime.aborted && !res.destroyed)
                    return single(index);
                throw error;
            });
            if (res.destroyed) return;
            // The adaptive producer waits for evidence of sequential playback.
            // Remux and explicit segment mode can still encode ahead during transfer.
            if ((!video || mode === 'segment') && this.requests.get(s) === state) {
                for (let ahead = 1; ahead <= 2; ahead++) {
                    const n = index + ahead;
                    if (n >= plan.boundaries.length - 1 || this.dependencies.scheduler.queued > 0 || lifetime.aborted) break;
                    if (state.prefetch.has(n)) continue;
                    const controller = new AbortController();
                    state.prefetch.set(n, controller);
                    track(single(n, controller).then(l => l.release()).catch(() => {}).finally(() => state.prefetch.delete(n)));
                }
            }
            await sendFile(req, res, lease.path, 'video/mp2t', lifetime, firstByte);
        } catch (error) {
            if (!res.destroyed) throw error;
        } finally {
            lease?.release();
            release();
        }
    }
}
