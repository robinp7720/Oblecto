import { SegmentEncoder } from '../../src/lib/playback/SegmentEncoder.js';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import express from 'express';
import type { Server } from 'node:http';
import { PlaybackService } from '../../src/lib/playback/PlaybackService.js';
import { run, Scheduler } from '../../src/lib/playback/process.js';
import { SegmentCache } from '../../src/lib/playback/cache.js';
import { planPlayback, renditionBandwidth } from '../../src/lib/playback/planner.js';
import { embyPlayback } from '../../src/lib/embyEmulation/ServerAPI/playback.js';
import type EmbyEmulation from '../../src/lib/embyEmulation/index.js';
import { byteRange } from '../../src/lib/playback/http.js';
import { validateOptions, PlaybackError } from '../../src/lib/playback/types.js';
import type { Media } from '../../src/lib/playback/types.js';
import type Oblecto from '../../src/lib/oblecto/index.js';
import type { File } from '../../src/models/file.js';

const media: Media = { path: '/fixture.mp4', container: 'mp4', duration: 12, size: 1000000, streams: [
    { index: 0, codec_type: 'video', codec_name: 'h264', profile: 'High', level: 31, width: 1280, height: 720, pix_fmt: 'yuv420p' },
    { index: 1, codec_type: 'audio', codec_name: 'aac', channels: 2, tags: { language: 'eng' }, disposition: { default: 1 } },
    { index: 2, codec_type: 'audio', codec_name: 'ac3', channels: 6, tags: { language: 'jpn' } },
    { index: 3, codec_type: 'subtitle', codec_name: 'subrip', tags: { language: 'eng' }, disposition: { forced: 1 } },
    { index: 4, codec_type: 'subtitle', codec_name: 'ass' }
] };
describe('Playback planner and validation', () => {
    it('checks codecs and selected audio rather than container alone', () => {
        assert.equal(planPlayback(media, {}).method, 'direct');
        assert.equal(planPlayback(media, { audioStreamIndex: 2 }).method, 'remux');
        assert.equal(planPlayback(media, { audioStreamIndex: 2 }).audioOperation, 'encode');
        assert.equal(planPlayback(media, { audioStreamIndex: 2 }).videoOperation, 'copy');
        assert.equal(planPlayback({ ...media, container: 'mkv' }, {}).method, 'remux');
        assert.equal(planPlayback({ ...media, streams: [{ ...media.streams[0], codec_name: 'hevc' }] }, {}).method, 'transcode');
    });
    it('uses forced subtitles, disables them explicitly, and burns ASS', () => {
        assert.equal(planPlayback(media, {}).subtitle?.index, 3);
        assert.equal(planPlayback(media, { subtitleMode: 'off' }).subtitle, null);
        assert.equal(planPlayback(media, { subtitleStreamIndex: 4 }).burnSubtitles, true);
        assert.throws(() => planPlayback(media, { audioStreamIndex: 90 }), /Track/);
    });
    it('delivers the original file explicitly regardless of browser capabilities or embedded subtitles', () => {
        const source: Media = { ...media, container: 'mkv', streams: [
            { ...media.streams[0], codec_name: 'hevc', pix_fmt: 'yuv420p10le', color_transfer: 'smpte2084' },
            { ...media.streams[2], disposition: { default: 1 } },
            { ...media.streams[4], disposition: { forced: 1 } }
        ] };
        assert.equal(planPlayback(source, {}).method, 'transcode');
        const plan = planPlayback(source, { forceDirect: true, capabilities: { containers: [], videoCodecs: [], audioCodecs: [], hls: false } });
        assert.equal(plan.method, 'direct');
        assert.equal(plan.video?.codec_name, 'hevc');
        assert.equal(plan.audio?.codec_name, 'ac3');
        assert.equal(plan.hdr, true);
        assert.equal(plan.subtitle, null);
        assert.equal(plan.burnSubtitles, false);
    });
    it('rejects malformed direct delivery flags and conflicting transformations', () => {
        assert.equal(validateOptions({ forceDirect: true }).forceDirect, true);
        for (const options of [
            { forceDirect: 'yes' },
            ...[{ forceHls: true }, { quality: 'auto' }, { quality: 720 }, { maxBitrate: 1000000 }, { audioStreamIndex: 1 }, { subtitleStreamIndex: null }, { subtitleMode: 'forced' }].map(extra => ({ forceDirect: true, ...extra }))
        ]) assert.throws(() => validateOptions(options as never), PlaybackError);
    });
    it('limits adaptive renditions to source resolution and bitrate', () => {
        assert.deepEqual(planPlayback(media, { quality: 'auto' }).renditions.map(r => r.height), [240, 360, 480, 720]);
        assert.deepEqual(planPlayback(media, { quality: 'auto', maxBitrate: 1800000 }).renditions.map(r => r.height), [240, 360, 480]);
        assert.equal(planPlayback(media, { quality: 1080 }).renditions[0].height, 720);
    });
    it('uses Auto direct delivery only for compatible originals within the client budget', () => {
        const options = { quality: 'auto', capabilities: { directPlayBitrate: 700000 } } as const;
        assert.equal(planPlayback(media, options).method, 'direct');
        const constrained = [
            { forceHls: true }, { maxBitrate: 500000 }, { audioStreamIndex: 2 },
            { subtitleStreamIndex: 4 }, { capabilities: { directPlayBitrate: 600000 } }
        ];
        for (const extra of constrained) assert.equal(planPlayback(media, { ...options, ...extra }).method, 'transcode');
        assert.equal(planPlayback({ ...media, container: 'mkv' }, options).method, 'transcode');
        assert.equal(planPlayback(media, { ...options, quality: 360 }).method, 'transcode');
        for (const directPlayBitrate of [-1, 0, '1000000', Infinity]) {
            assert.throws(() => validateOptions({ capabilities: { directPlayBitrate } } as never), PlaybackError);
        }
    });
    it('budgets Auto video copy including AAC conversion and honors client constraints', () => {
        const options = { quality: 'auto', capabilities: { directPlayBitrate: 1000000 }, audioStreamIndex: 2 } as const;
        const copy = planPlayback(media, options, 'eng', true);
        assert.equal(copy.method, 'remux');
        assert.equal(copy.audioOperation, 'encode');
        assert.equal(copy.videoOperation, 'copy');
        assert.match(copy.reason, /Audio conversion/);
        const peak = renditionBandwidth(copy, copy.renditions[0].bitrate).peak;
        assert.ok(peak > 800000);
        for (const extra of [
            { maxBitrate: peak - 1 }, { forceHls: true }, { subtitleStreamIndex: 4 },
            { capabilities: { directPlayBitrate: peak - 1 } },
            { capabilities: { directPlayBitrate: 1000000, maxHeight: 480 } },
            { capabilities: { directPlayBitrate: 1000000, videoCodecs: [] } }
        ]) assert.equal(planPlayback(media, { ...options, ...extra }, 'eng', true).method, 'transcode');
        assert.equal(planPlayback(media, { ...options, quality: 360 }, 'eng', true).method, 'transcode');
    });
    it('bounds the peak TS rate including overhead even below the lowest rendition', () => {
        for (const maxBitrate of [200000, 300000, 500000, 570801, 1800000]) {
            const plan = planPlayback(media, { quality: 'auto', maxBitrate });
            for (const r of plan.renditions) {
                assert.ok(r.bitrate > 0);
                assert.ok(renditionBandwidth(plan, r.bitrate).peak <= maxBitrate);
            }
        }
        const adaptive = planPlayback(media, { quality: 'auto' });
        assert.ok(renditionBandwidth(adaptive, 300000).peak >= 568000);
    });
    it('uses bitrate ceilings without forcing conversion and advertises transport overhead', () => {
        const plan = planPlayback(media, { maxBitrate: 1000000 });
        assert.equal(plan.method, 'direct');
        assert.equal(planPlayback(media, { maxBitrate: 300000 }).videoOperation, 'encode');
        assert.equal(planPlayback(media, { quality: 240 }).renditions[0].height, 240);
        assert.equal(validateOptions({ quality: 240 }).quality, 240);
    });
    it('handles absent audio and requires HDR capability', () => {
        assert.equal(planPlayback({ ...media, streams: [media.streams[0]] }, {}).audio, null);
        assert.equal(planPlayback({ ...media, streams: [{ ...media.streams[0], color_transfer: 'smpte2084' }] }, {}).method, 'transcode');
    });
    it('rejects malformed options before allocating playback work', () => {
        for (const options of [{ position: -1 }, { position: Infinity }, { quality: 'bad' }, { audioStreamIndex: 1.5 }, { maxBitrate: 1 }, { capabilities: { hls: 'yes' } }]) assert.throws(() => validateOptions(options as never), PlaybackError);
    });
    it('supports normal/open/suffix ranges and rejects invalid or multiple ranges', () => {
        assert.deepEqual(byteRange('bytes=5-99', 10), { start: 5, end: 9 });
        assert.deepEqual(byteRange('bytes=-3', 10), { start: 7, end: 9 });
        assert.deepEqual(byteRange('bytes=5-', 10), { start: 5, end: 9 });
        for (const range of ['bytes=10-', 'bytes=4-2', 'bytes=-0', 'bytes=0-1,3-4', 'wat', 'bytes=-']) assert.throws(() => byteRange(range, 10), /range/);
    });
});

describe('Playback scheduling and cache', () => {
    it('releases capacity when a task throws before returning a promise', async () => {
        const scheduler = new Scheduler(1);
        const signal = new AbortController().signal;
        const error = new Error('Task failed synchronously');
        const failed = scheduler.submit('a', signal, () => { throw error; });

        await assert.rejects(failed, error);
        await scheduler.settled();
        assert.equal(scheduler.active, 0);
        assert.equal(await scheduler.submit('b', signal, async () => 'recovered'), 'recovered');
        await scheduler.settled();
    });
    it('waits for queued work when settling the scheduler', async () => {
        const scheduler = new Scheduler(1);
        const signal = new AbortController().signal;
        const firstGate = Promise.withResolvers<void>();
        const secondGate = Promise.withResolvers<void>();
        const first = scheduler.submit('a', signal, () => firstGate.promise);
        const second = scheduler.submit('b', signal, () => secondGate.promise);
        let settled = false;
        const completion = scheduler.settled().then(() => { settled = true; });

        try {
            firstGate.resolve();
            await first;
            await setImmediate();
            assert.equal(settled, false);
            assert.equal(scheduler.active, 1);
        } finally {
            secondGate.resolve();
            await Promise.all([first, second, completion]);
        }
        assert.equal(scheduler.active, 0);
        assert.equal(scheduler.queued, 0);
    });
    it('bounds the queue and cancels queued jobs', async () => {
        const scheduler = new Scheduler(1, 1); const signal = new AbortController();
        let release!: () => void;
        const first = scheduler.submit('a', signal.signal, () => new Promise<void>(resolve => { release = resolve; }));
        const waiting = new AbortController();
        const second = scheduler.submit('b', waiting.signal, async () => 'never');
        await assert.rejects(scheduler.submit('c', signal.signal, async () => 'full'), /busy/);
        waiting.abort(); await assert.rejects(second, /cancelled/); release(); await first;
        assert.equal(scheduler.queued, 0);
    });
    it('deduplicates generation, pins active files, and evicts released data', async () => {
        const cache = new SegmentCache(6); let calls = 0;
        const generate = async (output: string) => { calls++; await fs.writeFile(output, '123456'); };
        try {
            const [a, b] = await Promise.all([cache.acquire('a', generate), cache.acquire('a', generate)]);
            assert.equal(calls, 1); assert.equal(a.path, b.path);
            await assert.rejects(cache.acquire('b', generate), /full/);
            a.release(); b.release();
            const c = await cache.acquire('c', generate); c.release();
            await assert.rejects(fs.stat(a.path)); assert.equal(cache.bytes, 6);
        } finally { await cache.close(); }
    });
    it('terminates and awaits an aborted media process', async () => {
        const abort = new AbortController();
        const child = run(process.execPath, ['-e', 'setInterval(() => {}, 100)'], abort.signal);
        abort.abort(); await assert.rejects(child, /cancelled/);
    });
});

describe('Real FFmpeg playback delivery', function () {
    this.timeout(60000);
    let root: string; let service: PlaybackService; let file: File; let server: Server; let base: string;
    before(async () => {
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'oblecto-fixture-'));
        await fs.writeFile(path.join(root, 'subs.srt'), '1\n00:00:05,000 --> 00:00:07,000\nSubtitle after seek\n');
        await run('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x480:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-i', path.join(root, 'subs.srt'), '-t', '12', '-map', '0:v', '-map', '1:a', '-map', '2:s', '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '2', '-g', '120', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-c:s', 'mov_text', path.join(root, 'fixture.mp4')]);
        service = new PlaybackService({ config: { ffmpeg: {}, streaming: { encoderMode: 'adaptive', cacheDirectory: path.join(root, 'cache') }, transcoding: {} } } as unknown as Oblecto);
        file = { id: 1, path: path.join(root, 'fixture.mp4'), host: 'local', extension: 'mp4' } as File;
        const app = express();
        app.get('/:id/:revision/:asset', async (req, res) => {
            const session = service.get(req.params.id);
            await service.serve(session, Number(req.params.revision), req.params.asset, req, res);
        });
        app.use((error: PlaybackError, _req: express.Request, res: express.Response, _next: express.NextFunction) => { if (!res.headersSent) res.status(error.statusCode ?? 500).json({ code: error.code, message: error.message }); });
        server = app.listen(0); await new Promise<void>(resolve => server.once('listening', resolve));
        base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    });
    after(async () => { await service?.close(); await new Promise<void>(resolve => server?.close(() => resolve())); await fs.rm(root, { force: true, recursive: true }); });
    it('serves concurrent original ranges and HEAD without replacing destinations', async () => {
        const session = await service.create(file, 'alice', null, { subtitleMode: 'off' });
        assert.equal(session.plan.method, 'direct');
        const url = `${base}/${session.sessionId}/1/original`;
        const responses = await Promise.all([fetch(url, { headers: { Range: 'bytes=0-99' } }), fetch(url, { headers: { Range: 'bytes=-100' } })]);
        for (const response of responses) { assert.equal(response.status, 206); assert.equal((await response.arrayBuffer()).byteLength, 100); }
        const head = await fetch(url, { method: 'HEAD' }); assert.equal(head.status, 200); assert.equal((await head.text()).length, 0);
        const invalid = await fetch(url, { headers: { Range: 'bytes=999999999-' } }); assert.equal(invalid.status, 416);
        assert.throws(() => service.get(session.sessionId, 'bob'), /unavailable/);
    });
    it('returns a path-free error when an original disappears after negotiation', async () => {
        const missing = path.join(root, 'removed.mp4');
        await fs.copyFile(file.path!, missing);
        const session = await service.create({ ...file, path: missing } as File, 'alice', null, {});
        await fs.unlink(missing);
        const response = await fetch(`${base}/${session.sessionId}/1/original`);
        assert.equal(response.status, 404);
        const body = await response.text();
        assert.match(body, /MEDIA_NOT_FOUND/);
        assert.ok(!body.includes(root));
        await service.stop(session);
    });
    it('renegotiates Emby bitrate without losing position and replaces expired leases', async () => {
        const emby = { sessions: { token: { Id: 1 } }, oblecto: { playback: service } } as unknown as EmbyEmulation;
        const request = (body: object = {}) => ({ headers: { 'x-emby-token': 'token' }, params: { mediaid: '1' }, query: {}, body }) as unknown as express.Request;
        const initial = request({ DeviceProfile: { DirectPlayProfiles: [{ Container: 'mp4', VideoCodec: 'h264', AudioCodec: 'aac' }] }, SubtitleStreamIndex: -1 });
        const [first, duplicate] = await Promise.all([embyPlayback(emby, initial, file, 'play'), embyPlayback(emby, request(), file, 'play')]);
        assert.equal(first.sessionId, duplicate.sessionId);
        assert.equal(first.plan.method, 'direct');
        first.position = 7;
        const updated = await embyPlayback(emby, request({ MaxStreamingBitrate: 1000000 }), file, 'play');
        assert.equal(updated.sessionId, first.sessionId);
        assert.equal(updated.position, 7);
        assert.equal(updated.plan.method, 'transcode');
        assert.equal(updated.revision, 2);
        assert.deepEqual(updated.plan.renditions.map(r => r.height), [240]);
        const reset = await embyPlayback(emby, request({ StartTimeTicks: 0 }), file, 'play');
        assert.equal(reset.position, 0);
        reset.updatedAt = 0;
        const replacement = await embyPlayback(emby, initial, file, 'play');
        assert.notEqual(replacement.sessionId, first.sessionId);
        assert.equal(service.sessions.has(first.sessionId), false);
        await service.stop(replacement);
    });
    for (const transfer of ['smpte2084', 'arib-std-b67']) it(`downscales ten-bit ${transfer} input to tagged eight-bit SDR output`, async () => {
        const source = path.join(root, `${transfer}.mkv`);
        await run('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30', '-t', '1', '-vf', `format=yuv420p10le,setparams=color_primaries=bt2020:color_trc=${transfer}:colorspace=bt2020nc`, '-c:v', 'ffv1', '-threads', '2', source]);
        const session = await service.create({ ...file, path: source, extension: 'mkv' } as File, 'alice', null, { quality: 'auto' });
        assert.equal(session.plan.method, 'transcode');
        assert.equal(session.plan.hdr, true);
        const rendition = session.plan.renditions[0];
        const response = await fetch(`${base}/${session.sessionId}/1/${rendition.id}-0.ts`);
        assert.equal(response.status, 200, await response.clone().text());
        const output = path.join(root, 'sdr.ts');
        await fs.writeFile(output, new Uint8Array(await response.arrayBuffer()));
        const metadata = JSON.parse(await run('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', output]));
        assert.equal(metadata.streams[0].height, 240);
        assert.equal(metadata.streams[0].pix_fmt, 'yuv420p');
        assert.equal(metadata.streams[0].color_transfer, 'bt709');
        assert.equal(metadata.streams[0].color_primaries, 'bt709');
        await service.stop(session);
    });
    it('keeps widescreen HLS inside Level 4.0 and in presentation order after a seek', async () => {
        const source = path.join(root, 'widescreen.mkv');
        await run('ffmpeg', [
            '-v', 'error', '-f', 'lavfi', '-i', 'color=size=2592x1080:rate=24000/1001',
            '-t', '4.5', '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '2', source
        ]);
        const session = await service.create({ ...file, path: source, extension: 'mkv' } as File, 'alice', null, { quality: 'auto' });
        try {
            const prefix = `${base}/${session.sessionId}/1`;
            const master = await (await fetch(`${prefix}/master.m3u8`)).text();
            assert.match(master, /RESOLUTION=1920x800\n1080\.m3u8/);
            const response = await fetch(`${prefix}/1080-1.ts`);
            assert.equal(response.status, 200);
            const output = path.join(root, 'widescreen.ts');
            await fs.writeFile(output, new Uint8Array(await response.arrayBuffer()));
            const [video] = JSON.parse(await run('ffprobe', [
                '-v', 'error', '-count_frames', '-show_streams', '-of', 'json', output
            ])).streams;
            assert.equal(video.width, 1920);
            assert.equal(video.height, 800);
            assert.equal(video.level, 40);
            assert.equal(video.has_b_frames, 0);
            assert.equal(Number(video.nb_read_frames), 60);
            assert.ok(Math.abs(Number(video.start_time) - 2 - 2 / 30) < 0.001);
        } finally { await service.stop(session); }
    });
    it('generates seekable adaptive renditions and continuous segment timestamps', async () => {
        const session = await service.create(file, 'alice', null, { quality: 'auto', subtitleStreamIndex: 2 });
        const prefix = `${base}/${session.sessionId}/1`;
        const master = await (await fetch(`${prefix}/master.m3u8`)).text();
        assert.match(master, /360.m3u8/); assert.match(master, /480.m3u8/);
        assert.match(master, /CODECS="avc1.4d4028,mp4a.40.2"/);
        const bandwidth = /BANDWIDTH=(\d+),AVERAGE-BANDWIDTH=(\d+)/.exec(master)!;
        assert.equal(Number(bandwidth[2]), 428000, 'the lowest rendition includes AAC audio');
        assert.ok(Number(bandwidth[1]) > Number(bandwidth[2]), 'transport overhead is advertised');
        const playlist = await (await fetch(`${prefix}/360.m3u8`)).text();
        assert.match(playlist, /PLAYLIST-TYPE:VOD/); assert.match(playlist, /360-2.ts/); assert.match(playlist, /ENDLIST/);
        let firstStart = 0;
        for (const [variant, segment] of [['360', 0], ['480', 1], ['360', 2]] as const) {
            const response = await fetch(`${prefix}/${variant}-${segment}.ts`);
            assert.equal(response.status, 200, await response.clone().text());
            const output = path.join(root, `${variant}-${segment}.ts`);
            await fs.writeFile(output, new Uint8Array(await response.arrayBuffer()));
            const metadata = JSON.parse(await run('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', output]));
            const video = metadata.streams.find((stream: any) => stream.codec_type === 'video');
            const audio = metadata.streams.find((stream: any) => stream.codec_type === 'audio');
            assert.equal(video.height, Number(variant));
            if (segment === 0) firstStart = Number(video.start_time);
            assert.ok(Math.abs(Number(video.start_time) - firstStart - segment * 2) < 0.001, `video timestamp ${video.start_time}`);
            assert.ok(Math.abs(Number(video.start_time) - Number(audio.start_time)) < 0.15, 'A/V drift');
        }
        const subtitles = await (await fetch(`${prefix}/subtitle.vtt`)).text();
        assert.match(subtitles, /00:05.000/); assert.match(subtitles, /Subtitle after seek/);
        await service.update(session, { subtitleMode: 'off', position: 6 }, 1);
        assert.equal(session.revision, 2); assert.equal(session.position, 6);
        assert.equal((await fetch(`${prefix}/360-0.ts`)).status, 409);
        await assert.rejects(service.report(session, { revision: 1, position: 5 }), /changed/);
        await service.stop(session); assert.throws(() => service.get(session.sessionId), /unavailable/);
    });
    it('burns styled subtitles at the correct absolute position after seeking', async () => {
        const source = path.join(root, 'styled.mkv');
        await run('ffmpeg', ['-v', 'error', '-y', '-i', file.path!, '-map', '0', '-c:v', 'copy', '-c:a', 'copy', '-c:s', 'ass', source]);
        const styled = { ...file, id: 2, path: source, extension: 'mkv' } as File;
        const withSub = await service.create(styled, 'alice', null, { quality: 360, subtitleStreamIndex: 2 });
        const without = await service.create(styled, 'alice', null, { quality: 360, subtitleMode: 'off' });
        const hashes: string[] = [];
        for (const session of [withSub, without]) {
            const response = await fetch(`${base}/${session.sessionId}/1/360-2.ts`);
            assert.equal(response.status, 200, await response.clone().text());
            const output = path.join(root, `${session.sessionId}.ts`);
            await fs.writeFile(output, new Uint8Array(await response.arrayBuffer()));
            hashes.push(await run('ffmpeg', ['-v', 'error', '-i', output, '-ss', '1.5', '-frames:v', '1', '-f', 'md5', '-']));
            await service.stop(session);
        }
        assert.notEqual(hashes[0], hashes[1], 'Subtitle must be visible after the seek');
    });
    for (const hardwareAccelerator of ['vaapi', 'cuda'] as const) it(`uses ${hardwareAccelerator} decode and recovers from an unsupported GPU filter`, async () => {
        const calls: string[][] = [];
        const codec = hardwareAccelerator === 'cuda' ? 'h264_nvenc' : 'h264_vaapi';
        const encoder = new SegmentEncoder({
            cache: service.cache,
            ffmpeg: () => service.ffmpeg,
            transcoding: () => ({ hardwareAcceleration: true, hardwareAccelerator }),
            vaapiDevice: () => '/dev/dri/renderD129',
            run: (_binary, args) => {
                if (args.includes('-frames:v')) return Promise.resolve(codec);
                if (args.includes('-filters')) return Promise.resolve('');
                calls.push(args);
                if (calls.length === 2) return Promise.reject(new PlaybackError('ENCODING_FAILED', 'unsupported GPU filter', 503));
                return Promise.resolve('');
            }
        });
        const session = await service.create(file, 'alice', null, { quality: 240, subtitleMode: 'off' });
        try {
            await encoder.segment(session, '240', 0, 'unused');
            assert.equal(session.videoEncoder, `${hardwareAccelerator} + ${codec}`);
            const first = calls[0];
            assert.ok(first.indexOf('-hwaccel') >= 0 && first.indexOf('-hwaccel') < first.indexOf('-i'));
            assert.ok(first[first.indexOf('-vf') + 1].includes(`scale_${hardwareAccelerator}`));
            if (hardwareAccelerator === 'vaapi') assert.ok(first.includes('/dev/dri/renderD129'));
            const hdr = { ...session.plan.video!, codec_name: 'hevc', color_transfer: 'smpte2084', pix_fmt: 'yuv420p10le' };
            session.plan = { ...session.plan, video: hdr, hdr: true };
            await encoder.segment(session, '240', 1, 'unused');
            await encoder.segment(session, '240', 2, 'unused');
            assert.equal(calls.length, 4);
            const filter = (n: number) => calls[n][calls[n].indexOf('-vf') + 1];
            assert.match(filter(1), hardwareAccelerator === 'vaapi' ? /tonemap_vaapi/ : /hwdownload.*tonemap=/);
            assert.match(filter(2), /zscale=t=linear.*min\(240,ih\).*tonemap=/);
            assert.ok(!filter(2).includes(',scale='));
            assert.equal(filter(2), filter(3));
            assert.ok(calls.slice(2).every(args => !args.includes('-hwaccel') && args.includes(codec)));
            assert.equal(session.videoEncoder, codec);
        } finally { await service.stop(session); }
    });
    it('shares a failed device smoke test and skips opening media with an unavailable GPU', async () => {
        let probes = 0;
        const selected: string[] = [];
        const encoder = new SegmentEncoder({
            cache: service.cache, ffmpeg: () => 'ffmpeg', vaapiDevice: () => '/dev/dri/renderD129',
            transcoding: () => ({ hardwareAcceleration: true, hardwareAccelerator: 'vaapi' }),
            run: async (_binary, args) => {
                if (args.includes('-frames:v')) {
                    probes++;
                    assert.ok(args.includes('/dev/dri/renderD129'));
                    assert.ok(args.includes('h264_vaapi'));
                    throw new PlaybackError('ENCODING_FAILED', 'no device');
                }
                selected.push(args[args.indexOf('-c:v') + 1]);
                return '';
            }
        });
        const session = await service.create(file, 'alice', null, { quality: 240, subtitleMode: 'off' });
        try {
            await Promise.all([0, 1].map(n => encoder.segment(session, '240', n, 'unused')));
            assert.equal(probes, 1);
            assert.deepEqual(selected, ['libx264', 'libx264']);
        } finally { await service.stop(session); }
    });
    it('tries GPU HDR filters in order and keeps CUDA decoding after filter failures', async () => {
        const filters: string[] = [];
        let probes = 0;
        let failure = false;
        const encoder = new SegmentEncoder({
            cache: service.cache, ffmpeg: () => 'ffmpeg', vaapiDevice: () => undefined,
            transcoding: () => ({ hardwareAcceleration: true, hardwareAccelerator: 'cuda' }),
            run: async (_binary, args) => {
                if (args.includes('-frames:v')) return 'h264_nvenc';
                if (args.includes('-filters')) { probes++; return 'tonemap_cuda tonemap_opencl'; }
                const graph = args[args.indexOf('-vf') + 1];
                filters.push(graph);
                assert.ok(args.includes('-hwaccel') && args.includes('h264_nvenc'));
                if (graph.includes('tonemap_opencl')) assert.ok(args.includes('opencl=ocl:,device_type=gpu'));
                if (failure && graph.includes('tonemap_')) throw new PlaybackError('ENCODING_FAILED', 'unsupported');
                return '';
            }
        });
        const session = await service.create(file, 'alice', null, { quality: 240, subtitleMode: 'off' });
        try {
            session.plan.hdr = true;
            session.plan.video = { ...session.plan.video!, codec_name: 'hevc', color_transfer: 'smpte2084', pix_fmt: 'yuv420p10le' };
            await encoder.segment(session, '240', 0, 'unused');
            assert.match(filters[0], /scale_cuda=.*tonemap_cuda=/);
            assert.ok(!filters[0].includes('hwdownload'));
            assert.match(session.videoEncoder!, /tonemap_cuda/);
            failure = true;
            await encoder.segment(session, '240', 1, 'unused');
            await encoder.segment(session, '240', 2, 'unused');
            assert.equal(probes, 1);
            assert.equal(filters.length, 5);
            assert.match(filters[2], /scale_cuda=.*hwdownload.*hwupload,tonemap_opencl=.*hwdownload/);
            assert.match(filters[3], /hwdownload.*zscale.*tonemap=/);
            assert.equal(filters[4], filters[3]);
            assert.equal(session.videoEncoder, 'cuda + software tone map + h264_nvenc');
        } finally { await service.stop(session); }
    });
    it('falls back to software after GPU decode and encode fail and remembers the failure', async () => {
        const selected: string[] = [];
        const encoder = new SegmentEncoder({
            cache: service.cache,
            ffmpeg: () => service.ffmpeg,
            transcoding: () => ({ hardwareAcceleration: true, hardwareAccelerator: 'cuda' }),
            vaapiDevice: () => undefined,
            run: (binary, args, signal, timeout) => {
                if (args.includes('-frames:v')) return Promise.resolve('h264_nvenc');
                const codec = args[args.indexOf('-c:v') + 1];
                selected.push(codec);
                return run(binary, args.map(arg => arg === 'h264_nvenc' ? 'oblecto_missing_encoder' : arg), signal, timeout);
            }
        });
        const session = await service.create(file, 'alice', null, { quality: 360, subtitleMode: 'off' });
        try {
            const first = path.join(root, 'fallback-first.ts');
            const second = path.join(root, 'fallback-second.ts');
            await encoder.segment(session, '360', 0, first);
            await encoder.segment(session, '360', 1, second);
            assert.deepEqual(selected, ['h264_nvenc', 'h264_nvenc', 'libx264', 'libx264']);
            assert.equal(session.videoEncoder, 'libx264');
            assert.ok((await fs.stat(first)).size > 0);
            assert.ok((await fs.stat(second)).size > 0);
        } finally { await service.stop(session); }
    });
    it('regenerates evicted segments and serializes competing revisions', async () => {
        const session = await service.create(file, 'alice', null, { quality: 360, subtitleMode: 'off' });
        const url = `${base}/${session.sessionId}/1/360-0.ts`;
        const first = new Uint8Array(await (await fetch(url)).arrayBuffer());
        await Promise.allSettled(session.operations);
        await service.cache.remove(`${session.sessionId}/`);
        const next = new Uint8Array(await (await fetch(url)).arrayBuffer());
        const metadata = [];
        for (const [index, bytes] of [first, next].entries()) {
            const output = path.join(root, `regenerated-${index}.ts`);
            await fs.writeFile(output, bytes);
            metadata.push(JSON.parse(await run('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames,start_time,width,height', '-of', 'json', output])));
        }
        assert.deepEqual(metadata[0], metadata[1], 'Regenerated segments preserve frame count, timestamps and dimensions');
        const results = await Promise.allSettled([service.update(session, { position: 3 }, 1), service.update(session, { position: 5 }, 1)]);
        assert.deepEqual(results.map(result => result.status), ['fulfilled', 'rejected']);
        session.updatedAt = Date.now() - 31 * 60 * 1000;
        assert.throws(() => service.get(session.sessionId), /unavailable/);
        await service.stop(session);
    });
    it('copies compatible video while converting surround audio to AAC', async () => {
        const source = path.join(root, 'surround.mkv');
        await run('ffmpeg', ['-v', 'error', '-y', '-i', file.path!, '-map', '0:v', '-map', '0:a', '-c:v', 'copy', '-c:a', 'ac3', '-ac', '6', source]);
        const surround = { ...file, id: 9, path: source, extension: 'mkv', async update(changes: object) { Object.assign(this, changes); return this; } } as File;
        await service.analyseFile(surround);
        const session = await service.create(surround, 'alice', null, {
            quality: 'auto', capabilities: { directPlayBitrate: 50000000 }, subtitleMode: 'off'
        });
        try {
            assert.equal(session.plan.videoOperation, 'copy');
            assert.equal(session.plan.audioOperation, 'encode');
            const response = await fetch(`${base}/${session.sessionId}/1/source-1.ts`);
            assert.equal(response.status, 200);
            const output = path.join(root, 'audio-converted.ts');
            await fs.writeFile(output, new Uint8Array(await response.arrayBuffer()));
            const metadata = JSON.parse(await run('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', output]));
            assert.equal(metadata.streams.find((track: any) => track.codec_type === 'audio').codec_name, 'aac');
            assert.equal(metadata.streams.find((track: any) => track.codec_type === 'audio').channels, 2);
            const diagnostics = service.diagnostics().find(item => item.sessionId === session.sessionId)!;
            assert.equal((diagnostics.output as any).audioCodec, 'aac');
            const videoHash = (source: string) => run('ffmpeg', ['-v', 'error', '-i', source, '-map', '0:v', '-c', 'copy', '-f', 'hash', '-hash', 'sha256', '-']);
            const reference = path.join(root, 'reference.ts');
            await run('ffmpeg', ['-v', 'error', '-y', '-ss', '4', '-i', source, '-t', '4', '-map', '0:v', '-c', 'copy', reference]);
            assert.equal(await videoHash(output), await videoHash(reference));
        } finally { await service.stop(session); }
    });
    it('cancels stale segment prefetch on a quality change without cancelling the session', async () => {
        const streaming = service.oblecto.config.streaming;
        const before = streaming.encoderMode;
        streaming.encoderMode = 'segment';
        const session = await service.create(file, 'alice', null, { quality: 'auto', subtitleMode: 'off' });
        const submit = service.scheduler.submit.bind(service.scheduler);
        const speculative: AbortSignal[] = [];
        service.scheduler.submit = (owner, signal, task, priority, key) => {
            if (owner === session.sessionId && priority === 1 && key?.includes('/240/')) {
                speculative.push(signal);
                return submit(owner, signal, () => new Promise((_resolve, reject) => {
                    signal.addEventListener('abort', () => reject(new PlaybackError('CANCELLED', 'cancelled', 499)), { once: true });
                }), priority, key);
            }
            return submit(owner, signal, task, priority, key);
        };
        try {
            for (const asset of ['240-0', '360-1']) {
                const response = await fetch(`${base}/${session.sessionId}/1/${asset}.ts`);
                assert.equal(response.status, 200);
                await response.arrayBuffer();
            }
            assert.equal(speculative.length, 2);
            assert.ok(speculative.every(signal => signal.aborted));
            assert.equal(session.signal.signal.aborted, false);
            assert.equal(session.failure, null);
        } finally {
            service.scheduler.submit = submit;
            streaming.encoderMode = before;
            await service.stop(session);
        }
    });
    it('starts adaptive playback with one segment and batches consecutive demand until switching or seeking', async () => {
        const session = await service.create(file, 'alice', null, { quality: 'auto', subtitleMode: 'off' });
        const submit = service.scheduler.submit.bind(service.scheduler);
        let jobs = 0;
        service.scheduler.submit = (owner, ...args) => {
            if (owner === session.sessionId) jobs++;
            return submit(owner, ...args);
        };
        const get = async (asset: string) => {
            const response = await fetch(`${base}/${session.sessionId}/1/${asset}.ts`);
            assert.equal(response.status, 200);
            assert.ok((await response.arrayBuffer()).byteLength > 0);
        };
        try {
            await get('240-0');
            await Promise.allSettled(session.operations);
            assert.equal(jobs, 1);
            await Promise.all([get('240-1'), get('240-1')]);
            await get('240-2');
            assert.equal(jobs, 2);
            await get('360-3');
            await Promise.allSettled(session.operations);
            assert.equal(jobs, 3);
            await get('360-0');
            await Promise.allSettled(session.operations);
            assert.equal(jobs, 4);
            await get('360-1');
            await get('360-2');
            assert.equal(jobs, 5);
        } finally {
            service.scheduler.submit = submit;
            await service.stop(session);
        }
    });
    it('publishes sequential two-second segments with one bounded encoding job', async () => {
        const sequential = new PlaybackService({ config: { ffmpeg: {}, streaming: { encoderMode: 'window', cacheDirectory: path.join(root, 'window-cache') }, transcoding: {} } } as unknown as Oblecto);
        const session = await sequential.create(file, 'alice', null, { quality: 360, subtitleMode: 'off' });
        let jobs = 0;
        const submit = sequential.scheduler.submit.bind(sequential.scheduler);
        sequential.scheduler.submit = (owner, signal, task, priority) => { jobs++; return submit(owner, signal, task, priority); };
        const app = express();
        app.get('/:asset', (req, res) => sequential.serve(session, session.revision, req.params.asset, req, res));
        const server = app.listen(0); await new Promise<void>(resolve => server.once('listening', resolve));
        const url = `http://127.0.0.1:${(server.address() as any).port}`;
        try {
            for (let n = 0; n < 6; n++) {
                const response = await fetch(`${url}/360-${n}.ts`);
                assert.equal(response.status, 200);
                const output = path.join(root, `sequential-${n}.ts`);
                await fs.writeFile(output, new Uint8Array(await response.arrayBuffer()));
                const data = JSON.parse(await run('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', output]));
                const video = data.streams.find((track: any) => track.codec_type === 'video');
                const audio = data.streams.find((track: any) => track.codec_type === 'audio');
                assert.equal(video.height, 360);
                assert.ok(Math.abs(Number(video.start_time) - n * 2) < 0.15, video.start_time);
                assert.ok(Math.abs(Number(audio.start_time) - Number(video.start_time)) < 0.15);
            }
            assert.equal(jobs, 1, 'six segments share one FFmpeg process');
            await sequential.update(session, { position: 8, quality: 240 }, 1);
            const response = await fetch(`${url}/240-4.ts`);
            assert.equal(response.status, 200); await response.arrayBuffer();
            await sequential.stop(session);
            assert.equal(sequential.scheduler.active, 0);
            assert.equal((await fs.readdir(await sequential.cache.root)).filter(name => name.startsWith('window-')).length, 0);
        } finally { await sequential.close(); await new Promise<void>(resolve => server.close(() => resolve())); }
    });
    it('promotes shared background preparation when a viewer requests playback', async () => {
        const startup = new PlaybackService({ config: { ffmpeg: {}, streaming: { encodingConcurrency: 1, cacheDirectory: path.join(root, 'priority-cache') }, transcoding: {} } } as unknown as Oblecto);
        const signal = new AbortController().signal; const gate = Promise.withResolvers<void>();
        const queued = Promise.withResolvers<void>(); const promoted = Promise.withResolvers<void>(); const order: string[] = [];
        const submit = startup.scheduler.submit.bind(startup.scheduler); const promote = startup.scheduler.promote.bind(startup.scheduler);
        startup.scheduler.submit = (owner, signal, task, priority, key) => {
            const result = submit(owner, signal, async () => { if (owner === 'probe') order.push('probe'); return task(); }, priority, key);
            if (owner === 'probe') queued.resolve();
            return result;
        };
        startup.scheduler.promote = (owner, key) => { promote(owner, key); if (owner === 'probe') promoted.resolve(); };
        const blocked = submit('blocker', signal, () => gate.promise);
        const speculative = submit('other viewer', signal, async () => { order.push('prefetch'); }, 1);
        const background = startup.probe(file, 1);
        try {
            await queued.promise;
            const requested = startup.probe(file);
            await promoted.promise; gate.resolve();
            assert.equal(await requested, await background);
            await Promise.all([blocked, speculative]);
            assert.deepEqual(order, ['probe', 'prefetch']);
        } finally { gate.resolve(); await startup.close(); }
    });
    it('reuses persisted preparation after restart and invalidates changed sources', async () => {
        const source = path.join(root, 'prepared.mp4'); await fs.copyFile(file.path!, source);
        const prepared = { ...file, path: source, async update(changes: object) { Object.assign(this, changes); return this; } } as File;
        await service.analyseFile(prepared);
        assert.ok(prepared.playbackMetadata?.keyframes?.times.length);
        const restarted = new PlaybackService({ config: { ffmpeg: {}, streaming: { cacheDirectory: path.join(root, 'restart-cache') }, transcoding: {} } } as unknown as Oblecto);
        let probes = 0;
        const submit = restarted.scheduler.submit.bind(restarted.scheduler);
        restarted.scheduler.submit = (owner, signal, task, priority) => { probes++; return submit(owner, signal, task, priority); };
        try {
            const session = await restarted.create(prepared, 'alice', null, {
                quality: 'auto', capabilities: { directPlayBitrate: 50000000, containers: [] }, subtitleMode: 'off'
            });
            assert.equal(session.plan.method, 'remux'); assert.equal(probes, 0);
            await restarted.stop(session);
            await fs.utimes(source, new Date(), new Date(Date.now() + 5000));
            await restarted.create(prepared, 'alice', null, { forceHls: true, subtitleMode: 'off' });
            assert.equal(probes, 2, 'both probe and timeline must be refreshed');
        } finally { await restarted.close(); }
    });
    it('remuxes from verified keyframe boundaries', async () => {
        const session = await service.create(file, 'alice', null, { forceHls: true, subtitleMode: 'off' });
        assert.equal(session.plan.method, 'remux');
        const response = await fetch(`${base}/${session.sessionId}/1/source-1.ts`);
        assert.equal(response.status, 200); assert.ok((await response.arrayBuffer()).byteLength > 0);
    });
    it('shares keyframe scans between sessions and revisions, and rescans changed files', async () => {
        const source = path.join(root, 'timeline-cache.mp4');
        await fs.copyFile(file.path!, source);
        const fresh = { ...file, path: source } as File;
        const submit = service.scheduler.submit.bind(service.scheduler);
        let scans = 0;
        service.scheduler.submit = (owner, signal, task) => {
            if (owner === 'keyframes') scans++;
            return submit(owner, signal, task);
        };
        const sessions = [];
        try {
            sessions.push(...await Promise.all([1, 2].map(() => service.create(fresh, 'alice', null, { forceHls: true, subtitleMode: 'off' }))));
            assert.ok(sessions.every(session => session.plan.method === 'remux'));
            assert.equal(scans, 1);
            await service.update(sessions[0], { position: 5 }, 1);
            assert.equal(scans, 1);
            const modified = new Date(Date.now() + 5000);
            await fs.utimes(source, modified, modified);
            sessions.push(await service.create(fresh, 'alice', null, { forceHls: true, subtitleMode: 'off' }));
            assert.equal(scans, 2);
        } finally {
            service.scheduler.submit = submit;
            await Promise.all(sessions.map(session => service.stop(session)));
        }
    });
});
