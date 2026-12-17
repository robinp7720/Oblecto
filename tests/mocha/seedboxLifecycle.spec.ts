import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import SeedboxController from '../../src/lib/seedbox/SeedboxController.js';
import { mock } from 'node:test';
import { Client as FtpClient } from 'basic-ftp';
import SftpClient from 'ssh2-sftp-client';
import Seedbox from '../../src/lib/seedbox/Seedbox.js';
import type Oblecto from '../../src/lib/oblecto/index.js';

import systemRoutes from '../../src/submodules/REST/routes/v1/system.js';
import statusRoutes from '../../src/submodules/REST/routes/v1/status.js';
import { makeRes, makeServer } from '../helpers/routes.js';

const controller = (): SeedboxController => new SeedboxController({
    config: { seedboxImport: { concurrency: 1 }, seedboxes: [] }
} as unknown as Oblecto);

describe('Seedbox lifecycle', () => {
    for (const kind of ['movies', 'tvshows'] as const) {
        it(`deduplicates concurrent, active and waiting ${kind} imports and releases failed transfers`, async () => {
            const boxes = new SeedboxController({
                config: {
                    seedboxImport: { concurrency: 1 }, fileExtensions: { video: ['mkv'] },
                    [kind]: { directories: [{ path: '/library' }] }
                },
                movieIndexer: { matchFile: async () => ({ movieName: 'Movie' }) },
                movieUpdater: { aggregateMovieUpdateRetriever: { retrieveInformation: async () => ({}) } },
                seriesIndexer: { identify: async () => ({ series: { seriesName: 'Series' } }) }
            } as unknown as Oblecto);
            const first = Promise.withResolvers<void>();
            const release = Promise.withResolvers<void>();
            const second = Promise.withResolvers<void>();
            const seen: string[] = [];
            const source = { name: 'box', findAll: async () => ['a.mkv', 'b.mkv'] } as unknown as Seedbox;
            boxes.fileAlreadyImported = async () => false;
            boxes.importMovie = boxes.importEpisode = async (_box, origin) => {
                seen.push(origin);
                if (seen.length === 1) {
                    first.resolve();
                    await release.promise;
                    throw new Error('transfer interrupted');
                }
                second.resolve();
            };
            const discover = () => boxes.discover(kind, [source]);
            try {
                await Promise.all([discover(), discover()]);
                await first.promise;
                await discover();
                assert.equal(boxes.importQueue.getStats().length, 1);
                release.resolve();
                await second.promise;
                source.findAll = async () => ['a.mkv'];
                await discover();
            } finally {
                release.resolve();
                await boxes.close();
            }
            assert.deepEqual(seen, ['a.mkv', 'b.mkv', 'a.mkv']);
        });
    }

    it('waits for startup discovery and accepted imports before closing driver connections', async () => {
        const seedboxes = controller();
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const events: string[] = [];
        seedboxes.importMovie = async () => { events.push('import'); };
        seedboxes.importEpisodes = async () => {
            entered.resolve();
            await release.promise;
            seedboxes.importQueue.queueJob('importMovie', { seedbox: seedboxes.seedBoxes[0], origin: 'fixture', destination: 'fixture' });
        };
        seedboxes.importMovies = async () => {};
        seedboxes.seedBoxes.push({ storageDriver: { close: async () => { events.push('driver'); } } } as unknown as Seedbox);
        const starting = seedboxes.loadAllSeedboxes();
        await entered.promise;
        let closed = false;
        const closing = seedboxes.close();
        assert.equal(seedboxes.close(), closing);
        void closing.then(() => { closed = true; });
        await setImmediate();
        assert.equal(closed, false);
        release.resolve();
        await Promise.all([starting, closing]);
        assert.deepEqual(events, ['import', 'driver']);
        assert.ok(seedboxes.importQueue.getStats().idle);
        await assert.rejects(seedboxes.loadAllSeedboxes(), /shutting down/);
    });

    for (const method of ['importMovie', 'importEpisode'] as const) {
        it(`indexes a successful retry after ${method} fails`, async () => {
            const directory = await mkdtemp(join(tmpdir(), 'seedbox-retry-'));
            const destination = join(directory, 'library', 'video.mkv');
            const events: string[] = [];
            const collected: string[] = [];
            const collector = { collectFile: (file: string) => collected.push(file) };
            const seedboxes = new SeedboxController({
                config: { seedboxImport: { concurrency: 1 } },
                movieCollector: collector, seriesCollector: collector,
                realTimeController: { broadcast: (_channel: string, message: { event: string }) => events.push(message.event) }
            } as unknown as Oblecto);
            const driver = { copy: async (_origin: string, _temporary: string) => { throw new Error('transfer interrupted'); } };
            const seedbox = { name: 'fixture', storageDriver: driver } as unknown as Seedbox;
            try {
                await assert.rejects(seedboxes[method](seedbox, 'video.mkv', destination), /transfer interrupted/);
                assert.deepEqual(events, ['import_start', 'import_error']);
                assert.deepEqual(collected, []);
                assert.match(seedboxes.recentErrors[0].message, /Could not download video\.mkv .*transfer interrupted/);

                seedbox.storageDriver.copy = async (_origin, temporary) => { await writeFile(temporary, 'complete'); };
                await seedboxes[method](seedbox, 'video.mkv', destination);
                assert.equal(await readFile(destination, 'utf8'), 'complete');
                assert.deepEqual(events.slice(2), ['import_start', 'import_success']);
                assert.deepEqual(collected, [destination]);
            } finally {
                await seedboxes.close();
                await rm(directory, { recursive: true, force: true });
            }
        });
    }

    it('records setup failures, closes failed clients and scans the remaining seedbox', async () => {
        const config = {
            name: 'archive', storageDriver: 'sftp', enabled: true,
            storageDriverOptions: { host: 'archive.test', username: 'test', password: 'secret123' },
            mediaImport: { movieDirectory: '/movies', seriesDirectory: '/series' }
        };
        const seedboxes = new SeedboxController({
            config: {
                seedboxImport: { concurrency: 1 }, fileExtensions: { video: ['mkv'] },
                seedboxes: [config, { ...config, name: 'invalid', storageDriver: 'other' },
                    { ...config, name: 'working', storageDriver: 'ftp' }]
            }
        } as unknown as Oblecto);

        mock.method(SftpClient.prototype, 'connect', async () => { throw new Error('Rejected secret123'); });
        const end = mock.method(SftpClient.prototype, 'end', async () => {});
        mock.method(FtpClient.prototype, 'access', async () => ({}));
        const list = mock.method(FtpClient.prototype, 'list', async () => []);
        try {
            await seedboxes.loadAllSeedboxes();
            assert.deepEqual(seedboxes.seedBoxes.map(box => box.name), ['working']);
            assert.equal(end.mock.callCount(), 1);
            assert.deepEqual(list.mock.calls.map(call => call.arguments[0]), ['/series', '/movies']);
            assert.deepEqual(seedboxes.recentErrors.map(failure => failure.seedbox), ['invalid', 'archive']);
            assert.match(seedboxes.recentErrors[0].message, /Unsupported seedbox driver 'other'/);
            assert.match(seedboxes.recentErrors[1].message, /Rejected \[redacted\]/);
        } finally {
            await seedboxes.close();
            mock.restoreAll();
        }
    });

    it('exposes setup failures in status and distinguishes unavailable import sources from unknown ones', async () => {
        const app = {
            config: {
                seedboxImport: { concurrency: 1 },
                seedboxes: [{
                    name: 'archive', enabled: true, storageDriver: 'invalid',
                    mediaImport: { movieDirectory: '/movies', seriesDirectory: '/shows' }
                }]
            }
        } as unknown as Oblecto;
        const seedboxes = app.seedboxController = new SeedboxController(app);
        const server = makeServer();
        statusRoutes(server, app);
        systemRoutes(server, app);
        try {
            await seedboxes.loadAllSeedboxes();
            const status = makeRes<{ recentErrors: typeof seedboxes.recentErrors; setupErrors: Record<string, string>; seedboxes: unknown[] }>();
            await server.handlers.get('GET /api/v1/status/seedbox')({}, status);
            assert.deepEqual(status.body.seedboxes, []);
            assert.equal(status.body.recentErrors[0].seedbox, 'archive');
            assert.equal(status.body.setupErrors.archive, status.body.recentErrors[0].message);
            assert.match(status.body.recentErrors[0].message, /Unsupported seedbox driver/);
            const trigger = server.handlers.get('POST /api/v1/system/imports');
            for (const source of ['all', 'archive']) {
                await assert.rejects(trigger({ body: { type: 'movies', source } }, makeRes()), { statusCode: 503 });
            }
            await assert.rejects(trigger({ body: { type: 'movies', source: 'unknown' } }, makeRes()), { statusCode: 404 });
        } finally {
            await seedboxes.close();
        }
    });

    it('records unreadable directories and still identifies files in readable ones', async () => {
        const seedbox = new Seedbox({
            name: 'shows', storageDriver: 'ftp', mediaImport: { movieDirectory: '/movies', seriesDirectory: '/tv' },
            storageDriverOptions: { host: 'test', username: 'test', password: '' }
        });
        seedbox.storageDriver.list = async directory => {
            if (directory === '/tv') return [{ name: 'show.mkv', type: 0 }, { name: 'private', type: 1 }];
            throw new Error('Permission denied');
        };
        const seedboxes = new SeedboxController({
            config: { seedboxImport: { concurrency: 1 }, fileExtensions: { video: ['mkv'] } },
            seriesIndexer: { identify: async () => { throw new Error('Provider unavailable'); } }
        } as unknown as Oblecto);
        try {
            await seedboxes.discover('tvshows', [seedbox]);
            assert.deepEqual(seedboxes.recentErrors.map(failure => failure.message), [
                'Could not identify episode /tv/show.mkv: Provider unavailable',
                'Could not list /tv/private: Permission denied'
            ]);
            assert.equal(seedboxes.recentErrors[0].seedbox, 'shows');
            assert.ok(Number.isFinite(Date.parse(seedboxes.recentErrors[0].at)));
        } finally {
            await seedboxes.close();
            await seedbox.storageDriver.close();
        }
    });

    it('closes every driver after one fails', async () => {
        const seedboxes = controller();
        const failed = new Error('Driver failed');
        let secondClosed = false;
        seedboxes.seedBoxes.push(
            { storageDriver: { close: () => { throw failed; } } } as unknown as Seedbox,
            { storageDriver: { close: async () => { secondClosed = true; } } } as unknown as Seedbox
        );
        await assert.rejects(seedboxes.close(), (error: unknown) => {
            assert.ok(error instanceof AggregateError);
            assert.deepEqual(error.errors, [failed]);
            return true;
        });
        assert.equal(secondClosed, true);
    });
});
