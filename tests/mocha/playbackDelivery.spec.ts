import assert from 'node:assert/strict';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import { Writable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import os from 'node:os';
import path from 'node:path';
import type { Request, Response } from 'express';
import { AssetDelivery } from '../../src/lib/playback/AssetDelivery.js';
import { SegmentCache } from '../../src/lib/playback/cache.js';
import { SegmentWindows } from '../../src/lib/playback/windows.js';
import { Scheduler } from '../../src/lib/playback/process.js';
import { PlaybackService, PlaybackSession } from '../../src/lib/playback/PlaybackService.js';
import { PlaybackError } from '../../src/lib/playback/types.js';
import { planPlayback } from '../../src/lib/playback/planner.js';
import { embyPlayback } from '../../src/lib/embyEmulation/ServerAPI/playback.js';
import type EmbyEmulation from '../../src/lib/embyEmulation/index.js';
import type Oblecto from '../../src/lib/oblecto/index.js';
import type { File } from '../../src/models/file.js';

const media = {
    container: 'mp4', duration: 60, path: 'fixture.mp4', size: 6000000,
    streams: [
        { index: 0, codec_type: 'video', codec_name: 'h264', height: 480 },
        { index: 1, codec_type: 'audio', codec_name: 'aac', channels: 2 }
    ]
};
const file = { id: 1, extension: 'mp4', videoCodec: 'h264', audioCodec: 'aac' } as File;

class Sink extends Writable {
    bytes = 0;
    setHeader() {}
    status() { return this; }
    _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void) {
        this.bytes += chunk.length;
        done();
    }
}

describe('Playback demand lifetime', () => {
    let dir: string;
    let cache: SegmentCache;
    beforeEach(async () => {
        dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oblecto-delivery-'));
        cache = new SegmentCache(1024, dir);
        await cache.root;
    });
    afterEach(async () => {
        await cache.close();
        await fs.rm(dir, { recursive: true, force: true });
    });
    it('does not publish an empty segment or poison its retry', async () => {
        await assert.rejects(cache.acquire('empty', output => fs.writeFile(output, '')), /empty asset/);
        const retry = await cache.acquire('empty', output => fs.writeFile(output, 'bytes'));
        retry.release();
        assert.equal(cache.bytes, 5);
    });
    it('cancels a promoted, running prefetch when its last consumer disconnects', async () => {
        const session = new PlaybackSession('viewer', null, file, {}, media, planPlayback(media, { quality: 240 }));
        const scheduler = new Scheduler(1);
        const running = Promise.withResolvers<void>();
        const calls: number[] = [];
        const delivery = new AssetDelivery({
            scheduler, cache, windows: new SegmentWindows(cache), encoderMode: () => 'segment',
            encoder: { async segment(_session, _quality, index, output, _end, signal) {
                calls.push(index);
                if (index === 0) return fs.writeFile(output, 'first');
                running.resolve();
                await once(signal!, 'abort');
                throw new PlaybackError('CANCELLED', 'Cancelled', 499);
            } },
            ffmpeg: () => 'ffmpeg', trickplaySheet: () => null
        });
        const serve = (res: Sink, n: number) => delivery.serve(session, '240-' + n + '.ts',
            { method: 'GET', headers: {} } as Request, res as unknown as Response);
        try {
            await serve(new Sink(), 0);
            await running.promise;
            const reader = new Sink();
            const demand = serve(reader, 1);
            reader.destroy();
            await demand;
            await Promise.allSettled(session.operations);
            assert.deepEqual(calls, [0, 1]);
            assert.equal(cache.bytes, 5);
            assert.equal(scheduler.queued, 0);
            assert.equal(session.signal.signal.aborted, false);
        } finally {
            session.signal.abort();
            await scheduler.settled();
        }
    });
    for (const mode of ['segment', 'adaptive', 'window'] as const) {
        for (const duplicate of [false, true]) {
            it(mode + (duplicate ? ' keeps shared demand until its last reader leaves' : ' cancels abandoned queued work'), async () => {
                const scheduler = new Scheduler(1);
                const session = new PlaybackSession('viewer', null, file, {}, media, planPlayback(media, { quality: 240 }));
                const gate = Promise.withResolvers<void>();
                const blocker = scheduler.submit('other', session.signal.signal, () => gate.promise);
                const calls: number[] = [];
                const delivery = new AssetDelivery({
                    scheduler, cache, windows: new SegmentWindows(cache), encoderMode: () => mode,
                    encoder: { async segment(_session, _quality, index, output, end = index + 1, _signal, window) {
                        calls.push(index);
                        if (!window) return fs.writeFile(output, 'bytes');
                        for (let n = index; n < end; n++) await fs.writeFile(path.join(output, n + '.ts'), 'bytes');
                    } },
                    ffmpeg: () => 'ffmpeg', trickplaySheet: () => null
                });
                const first = new Sink();
                const second = new Sink();
                const serve = (res: Sink) => delivery.serve(session, '240-0.ts',
                    { method: 'GET', headers: {} } as Request, res as unknown as Response);
                const tasks = [serve(first)];
                if (duplicate) tasks.push(serve(second));
                try {
                    const deadline = Date.now() + 2000;
                    while (!scheduler.queued && Date.now() < deadline) await setImmediate();
                    assert.equal(scheduler.queued, 1);
                    const closed = once(first, 'close');
                    first.destroy();
                    await closed;
                    gate.resolve();
                    await Promise.all(tasks);
                    await Promise.allSettled(session.operations);
                    assert.equal(calls.filter(n => n === 0).length, duplicate ? 1 : 0);
                    if (duplicate) assert.equal(second.bytes, 5);
                    else {
                        assert.deepEqual(calls, []);
                        assert.equal(cache.bytes, 0);
                    }
                } finally {
                    session.signal.abort();
                    gate.resolve();
                    await blocker;
                    await Promise.allSettled([...tasks, ...session.operations]);
                }
            });
        }
    }
});

describe('Jellyfin decoder retry negotiation', () => {
    it('honors body and query restrictions during creation, retry and re-enabling copy', async () => {
        const service = new PlaybackService({ config: { streaming: {}, ffmpeg: {}, transcoding: {} } } as unknown as Oblecto);
        const emby = { sessions: { token: { Id: 1 } }, oblecto: { playback: service } } as unknown as EmbyEmulation;
        service.probe = async () => media;
        const request = (body: object, query = {}) => {
            const req = { headers: { 'x-emby-token': 'token' }, params: { mediaid: '1' }, body };
            return Object.defineProperty(req, 'query', { value: query }) as unknown as Request;
        };
        const DeviceProfile = { DirectPlayProfiles: [{ Container: 'mp4', VideoCodec: 'h264', AudioCodec: 'aac' }] };
        const retry = { EnableDirectPlay: false, EnableDirectStream: false, AllowVideoStreamCopy: false, AllowAudioStreamCopy: false };
        try {
            const initial = await embyPlayback(emby, request({ DeviceProfile }), file, 'playing');
            assert.equal(initial.plan.method, 'direct');
            initial.position = 17;
            const updated = await embyPlayback(emby, request(retry), file, 'playing');
            assert.equal(updated.sessionId, initial.sessionId);
            assert.equal(updated.position, 17);
            assert.equal(updated.revision, 2);
            assert.equal(updated.plan.videoOperation, 'encode');
            assert.equal(updated.plan.audioOperation, 'encode');
            const resumed = await embyPlayback(emby, request({}, {
                enableDirectPlay: 'true', enableDirectStream: 'true', allowVideoStreamCopy: 'true', allowAudioStreamCopy: 'true'
            }), file, 'playing');
            assert.equal(resumed.plan.method, 'direct');
            const fresh = await embyPlayback(emby, request({ DeviceProfile, ...retry, StartTimeTicks: 15000000 }), file, 'fresh');
            assert.equal(fresh.plan.method, 'transcode');
            assert.equal(fresh.position, 1.5);
            await assert.rejects(embyPlayback(emby, request({}, { allowVideoStreamCopy: 'invalid' }), file, 'bad'), /Invalid AllowVideoStreamCopy/);
        } finally { await service.close(); }
    });
});
