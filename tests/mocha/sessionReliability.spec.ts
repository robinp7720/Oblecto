import assert from 'node:assert/strict';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import type { Request, Response } from 'express';
import type Oblecto from '../../src/lib/oblecto/index.js';
import { PlaybackService } from '../../src/lib/playback/PlaybackService.js';
import type { File } from '../../src/models/file.js';
import { Movie } from '../../src/models/movie.js';
import { TrackMovie } from '../../src/models/trackMovie.js';

describe('Playback session lifetime and progress', () => {
    let directory: string;
    let service: PlaybackService;
    let file: File;
    const failures: string[] = [];
    beforeEach(async () => {
        directory = await fs.mkdtemp(path.join(os.tmpdir(), 'oblecto-lifetime-'));
        const source = path.join(directory, 'source.mp4');
        file = { id: 1, path: source, host: 'local', extension: 'mp4' } as File;
        failures.length = 0;
        service = new PlaybackService({
            config: { ffmpeg: {}, streaming: { cacheDirectory: directory }, transcoding: {} },
            statistics: {
                begin: async () => {}, end: async () => {}, revise: async () => {}, report: async () => {},
                failure: async (_id: string, reason: string) => { failures.push(reason); }
            }
        } as unknown as Oblecto);
        service.probe = async () => ({
            path: source, duration: 300, size: 400000, container: 'mp4',
            streams: [{ index: 0, codec_type: 'video', codec_name: 'h264' }]
        });
    });
    afterEach(async () => {
        await service.close();
        await fs.rm(directory, { recursive: true, force: true });
    });

    it('renews a single active original GET beyond idle expiry, then expires a stalled transfer', async () => {
        await fs.writeFile(file.path!, Buffer.alloc(400000));
        const s = await service.create(file, 'viewer', null, { forceDirect: true });
        const now = Date.now;
        let time = now();
        const tenMinutes = 10 * 60000;
        const stalled = Promise.withResolvers<void>();
        let chunks = 0;
        const writer = Object.assign(new Writable({
            highWaterMark: 1,
            write(_bytes, _encoding, done) {
                chunks++;
                if (chunks === 5) { stalled.resolve(); return; }
                time += tenMinutes;
                done();
            }
        }), { setHeader() {}, status() {} });
        try {
            Date.now = () => time;
            const serving = service.serve(s, 1, 'original', { method: 'GET', headers: {} } as Request, writer as unknown as Response);
            await stalled.promise;
            assert.equal(service.get(s.sessionId), s);
            time += 4 * tenMinutes;
            assert.throws(() => service.get(s.sessionId), /unavailable/);
            await service.stop(s, 'timeout');
            await serving;
            assert.equal(writer.destroyed, true);
        } finally { Date.now = now; }
    });

    it('keeps current progress when reconfiguring without a position, including progress during preparation', async () => {
        const s = await service.create(file, 'viewer', null, { position: 30 });
        await service.report(s, { revision: 1, position: 120 });
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const prepare = service.prepare.bind(service);
        service.prepare = async (...args) => {
            entered.resolve();
            await release.promise;
            return prepare(...args);
        };
        const update = service.update(s, { subtitleMode: 'off' }, 1);
        await entered.promise;
        try { await service.report(s, { revision: 1, position: 123 }); }
        finally { release.resolve(); }
        await update;
        assert.equal(s.position, 123);
        assert.equal(s.options.position, 123);
        await service.update(s, { position: 0 }, 2);
        assert.equal(s.position, 0);
    });

    it('never restores a stopped session while draining a revision', async () => {
        const s = await service.create(file, 'viewer', null);
        const drained = Promise.withResolvers<void>();
        s.operations.add(drained.promise);
        const aborted = once(s.signal.signal, 'abort');
        const update = service.update(s, { position: 90 }, 1);
        await aborted;
        const stop = service.stop(s);
        drained.resolve();
        await assert.rejects(update, /session has ended/);
        await stop;
        assert.equal(s.state, 'ended');
        assert.equal(s.revision, 1);
        assert.ok(s.signal.signal.aborted);
        assert.equal(service.sessions.size, 0);
    });

    it('records pre-metadata failures without saving a synthetic resume position', async () => {
        const s = await service.create(file, 'viewer', 1, { position: 36 });
        await assert.rejects(service.report(s, { revision: 2, failed: true }), /changed/);
        await assert.rejects(service.report(s, { revision: 1 } as never), /position/);
        await service.report(s, { revision: 1, failed: true });
        assert.deepEqual(failures, ['CLIENT_FAILED']);
        assert.equal(s.position, 36);
        assert.equal(s.progressTarget, undefined);
    });

    it('saves local progress and stops promptly if a remote heartbeat is unavailable', async () => {
        const s = await service.create(file, 'viewer', null);
        const operations: string[] = [];
        s.remote = {
            id: 'peer',
            client: {
                async request(operation) {
                    operations.push(operation);
                    throw new Error('Offline');
                },
                async serve() {},
                close() { operations.push('close'); }
            }
        };
        service.oblecto.statistics!.report = async (_id, report) => { operations.push('save ' + report.position); };
        await service.report(s, { revision: 1, position: 240 });
        await service.stop(s);
        assert.deepEqual(operations, ['heartbeat', 'save 240', 'stop', 'close']);
        assert.equal(s.failure, 'REMOTE_UNAVAILABLE');
    });

    it('orders resume writes before the first delayed item lookup and permits a later backward seek', async () => {
        const findMovie = Movie.findOne;
        const findTrack = TrackMovie.findOrCreate;
        const lookup = Promise.withResolvers<void>();
        const writes: number[] = [];
        let lookups = 0;
        const s = await service.create(file, 'viewer', 1);
        Movie.findOne = (async () => {
            if (++lookups === 1) await lookup.promise;
            return { id: 123 } as Movie;
        }) as typeof Movie.findOne;
        TrackMovie.findOrCreate = (async () => [{
            updatedAt: new Date(),
            update: async (values: { time: number }) => { writes.push(values.time); }
        }, false]) as unknown as typeof TrackMovie.findOrCreate;
        try {
            const first = service.report(s, { revision: 1, position: 60 });
            const second = service.report(s, { revision: 1, position: 120 });
            await setImmediate();
            lookup.resolve();
            await Promise.all([first, second]);
            await service.report(s, { revision: 1, position: 15 });
            assert.deepEqual(writes, [60, 120, 15]);
            assert.equal(lookups, 1);
            assert.equal(s.position, 15);
        } finally {
            lookup.resolve();
            Movie.findOne = findMovie;
            TrackMovie.findOrCreate = findTrack;
        }
    });
});
