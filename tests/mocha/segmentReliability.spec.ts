import assert from 'node:assert/strict';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type Oblecto from '../../src/lib/oblecto/index.js';
import { PlaybackService, type PlaybackSession } from '../../src/lib/playback/PlaybackService.js';
import { planPlayback, renditionBandwidth } from '../../src/lib/playback/planner.js';
import { run } from '../../src/lib/playback/process.js';
import { validateOptions, type Media } from '../../src/lib/playback/types.js';
import type { File } from '../../src/models/file.js';

describe('HLS planning constraints', () => {
    const media: Media = {
        path: '/test.mp4', container: 'mp4', duration: 60, size: 6000000,
        streams: [
            { index: 0, codec_type: 'video', codec_name: 'h264', height: 480 },
            { index: 1, codec_type: 'audio', codec_name: 'aac', channels: 2 }
        ]
    };

    it('honors explicit copy restrictions and rejects contradictions', () => {
        for (const field of ['allowVideoStreamCopy', 'allowAudioStreamCopy']) {
            assert.throws(() => validateOptions({ [field]: 'false' }), /Invalid/);
            assert.throws(() => validateOptions({ forceDirect: true, [field]: false }), /Direct file/);
        }
        assert.equal(planPlayback(media, { allowVideoStreamCopy: false }).videoOperation, 'encode');
        const audio = planPlayback(media, { allowAudioStreamCopy: false });
        assert.equal(audio.method, 'remux');
        assert.equal(audio.videoOperation, 'copy');
        assert.equal(audio.audioOperation, 'encode');
    });

    it('budgets AAC conversion when Original or a Jellyfin client requests a bitrate limit', () => {
        const input = {
            ...media, container: 'mkv',
            streams: [media.streams[0], { ...media.streams[1], codec_name: 'ac3', channels: 6 }]
        };
        const maxBitrate = 900000;
        for (const quality of [undefined, 'original', 'auto'] as const) {
            const plan = planPlayback(input, { quality, maxBitrate, capabilities: { directPlayBitrate: 5000000 } }, 'eng', true);
            assert.equal(plan.method, 'transcode');
            assert.ok(plan.renditions.every(r => renditionBandwidth(plan, r.bitrate).peak <= maxBitrate));
        }
        assert.equal(planPlayback(input, { maxBitrate: 1100000 }).method, 'remux');
    });

    it('merges sub-frame tails when the primary track duration is missing', () => {
        const plan = planPlayback({ ...media, duration: 8.021 }, { quality: 240 });
        assert.deepEqual(plan.boundaries, [0, 2, 4, 6, 8.021]);
    });
});

describe('HLS packet continuity and transport rate', function () {
    this.timeout(60000);
    let root: string;
    let service: PlaybackService;
    let server: Server;
    let base: string;
    const sources = ['mp4', 'mkv'].flatMap(ext => [
        { name: 'source.' + ext, bFrames: 3 },
        { name: 'baseline.' + ext, bFrames: 0 }
    ]);

    const fixture = (name: string): File => ({
        id: 1, path: path.join(root, name), extension: name.split('.').at(-1), host: 'local'
    } as File);
    const get = async (s: PlaybackSession, asset: string): Promise<Response> => {
        const response = await fetch(`${base}/${s.sessionId}/${asset}`);
        assert.equal(response.status, 200, asset);
        return response;
    };
    const download = async (s: PlaybackSession, name: string): Promise<string> => {
        const file = path.join(root, name.split('?')[0]);
        await fs.writeFile(file, new Uint8Array(await (await get(s, name)).arrayBuffer()));
        return file;
    };

    before(async () => {
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'oblecto-packets-'));
        const settings = { ffmpeg: {}, streaming: { cacheDirectory: path.join(root, 'cache') }, transcoding: {} };
        service = new PlaybackService({ config: settings } as unknown as Oblecto);
        const app = express();
        app.get('/:id/:asset', async (req, res) => {
            await service.serve(service.get(req.params.id), 1, req.params.asset, req, res);
        });
        server = app.listen(0, '127.0.0.1');
        await once(server, 'listening');
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        for (const { name, bFrames } of sources) {
            await run('ffmpeg', [
                '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=30',
                '-f', 'lavfi', '-i', 'sine=sample_rate=48000', '-t', '8',
                '-c:v', 'libx264', '-threads', '2', '-g', '120', '-bf', String(bFrames), '-sc_threshold', '0',
                '-c:a', 'aac', path.join(root, name)
            ]);
        }
        const subs = path.join(root, 'late.srt');
        await fs.writeFile(subs, '1\n00:00:10,000 --> 00:00:12,000\nLate cue\n');
        await run('ffmpeg', [
            '-v', 'error', '-i', path.join(root, 'source.mkv'), '-i', subs,
            '-map', '0', '-map', '1', '-c', 'copy', path.join(root, 'subtitles.mkv')
        ]);
    });

    after(async () => {
        server.close();
        await service.close();
        await fs.rm(root, { recursive: true, force: true });
    });

    for (const { name, bFrames } of sources) {
        it(`remuxes each frame in ${name} (bf=${bFrames}) once, including after a seek`, async () => {
            const file = fixture(name);
            const s = await service.create(file, 'viewer', null, { forceHls: true });
            const frames = async (source: string): Promise<string[]> => {
                const rows = await run('ffmpeg', ['-v', 'error', '-i', source, '-map', '0:v', '-f', 'framemd5', '-']);
                return rows.split('\n').filter(row => row.startsWith('0,')).map(row => row.split(',').at(-1)!);
            };
            try {
                assert.equal(s.plan.method, 'remux');
                const reference = await frames(file.path!);
                assert.equal(reference.length, 240);
                const audio: number[][] = [];
                for (const index of [1, 0]) {
                    const segment = await download(s, `source-${index}.ts`);
                    assert.deepEqual(await frames(segment), reference.slice(index * 120, (index + 1) * 120));
                    const raw = await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=start_time:packet=stream_index,pts_time', '-of', 'json', segment]);
                    const { streams, packets } = JSON.parse(raw) as {
                        streams: { start_time: string }[];
                        packets: { stream_index: number; pts_time: string }[];
                    };
                    audio[index] = packets.filter(p => p.stream_index === 1).map(p => Number(p.pts_time));
                    assert.equal(streams.length, 2);
                    for (const stream of streams) assert.ok(Math.abs(Number(stream.start_time) - index * 4) < 0.03);
                }
                // Compare AAC packet timestamps across the splice, allowing
                // for the millisecond rounding used by Matroska.
                const delta = audio[1][0] - audio[0].at(-1)!;
                assert.ok(Math.abs(delta - 1024 / 48000) < 0.0011, `AAC gap of ${delta}s`);
            } finally { await service.stop(s); }
        });
    }

    it('keeps converted AAC aligned with copied video after a seek', async () => {
        const s = await service.create(fixture('source.mkv'), 'viewer', null, { allowAudioStreamCopy: false });
        try {
            assert.equal(s.plan.videoOperation, 'copy');
            assert.equal(s.plan.audioOperation, 'encode');
            const segment = await download(s, 'source-1.ts');
            const raw = await run('ffprobe', [
                '-v', 'error', '-show_entries', 'stream=codec_name,start_time,duration', '-of', 'json', segment
            ]);
            const { streams } = JSON.parse(raw) as { streams: { codec_name: string; start_time: string; duration: string }[] };
            assert.deepEqual(streams.map(track => track.codec_name), ['h264', 'aac']);
            for (const stream of streams) {
                assert.ok(Math.abs(Number(stream.start_time) - 4) < 0.03);
                assert.ok(Math.abs(Number(stream.duration) - 4) < 0.05);
            }
        } finally { await service.stop(s); }
    });

    for (const mode of ['segment', 'adaptive', 'window'] as const) {
        it(`${mode} serves every advertised segment through EOF within a constrained budget`, async () => {
            service.oblecto.config.streaming.encoderMode = mode;
            const maxBitrate = mode === 'adaptive' ? 400000 : 200000;
            const s = await service.create(fixture('subtitles.mkv'), 'viewer', null, {
                quality: 240, subtitleMode: 'off', maxBitrate
            });
            try {
                assert.equal(s.plan.audioBitrate, maxBitrate === 400000 ? 96000 : 48000);
                const playlist = await (await get(s, 'low.m3u8')).text();
                const names = playlist.split('\n').filter(row => row.includes('.ts?'));
                assert.equal(names.length, 4, 'No extra segment for AAC padding or the disabled subtitle');
                for (const name of names) {
                    const segment = await download(s, name);
                    const bps = (await fs.stat(segment)).size * 8 / 2;
                    assert.ok(bps <= maxBitrate, `${mode} produced ${bps} bps`);
                    const raw = await run('ffprobe', [
                        '-v', 'error', '-select_streams', 'v', '-count_frames',
                        '-show_entries', 'stream=nb_read_frames', '-of', 'json', segment
                    ]);
                    const { streams } = JSON.parse(raw) as { streams: { nb_read_frames: string }[] };
                    assert.equal(Number(streams[0]?.nb_read_frames), 60);
                }
            } finally { await service.stop(s); }
        });
    }
});
