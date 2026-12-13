import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import type { UploadedFile } from 'express-fileupload';
import { TvdbAdapter } from '../../src/lib/common/TvdbAdapter.js';
import ArtworkService from '../../src/lib/artwork/ArtworkService.js';
import ArtworkUtils from '../../src/lib/artwork/ArtworkUtils.js';
import ImageScaler from '../../src/lib/artwork/ArtworkScaler.js';
import { collectArtwork, currentArtwork } from '../../src/lib/artwork/storage.js';
import { fanartImages, discoverArtwork, type ArtworkTarget } from '../../src/lib/artwork/providers.js';
import { languageRank, policyFor } from '../../src/lib/artwork/languages.js';
import { validateSettings } from '../../src/lib/settings/validation.js';
import type { BackendJobs } from '../../src/lib/queue/jobs.js';
import type { Series } from '../../src/models/series.js';
import type { Episode } from '../../src/models/episode.js';
import type { Movie } from '../../src/models/movie.js';
import config from '../../src/config.js';

const policy = policyFor({ languages: ['PT-br', 'deu'], allowOtherLanguages: false });

describe('Artwork languages', () => {
    it('validates ordered preferences and normalizes ISO aliases before checking duplicates', () => {
        assert.deepEqual(policy.languages, ['pt-BR', 'de']);
        assert.deepEqual(validateSettings({ artwork: policy }), {});
        for (const languages of [[], ['en', 'eng'], ['DE', 'de'], [null], ['bad tag'], ['und'], ['en_'], ['english'], 'es']) {
            assert.ok(validateSettings({ artwork: { languages } })['artwork.languages']);
        }
        assert.ok(validateSettings({ artwork: { allowOtherLanguages: 'no' } })['artwork.allowOtherLanguages']);
        assert.deepEqual(['pt-BR', 'pt', 'pt-PT', 'de', null, 'es'].map(lang => languageRank(lang, policy)), [0, 1, 1, 2, 4, Infinity]);
        assert.equal(languageRank('es', { ...policy, allowOtherLanguages: true }), 5);
    });

    it('normalizes fanart.tv tags and keeps only provider image URLs', () => {
        const images = fanartImages([
            { url: 'http://assets.fanart.tv/fanart/a.jpg?key=secret', lang: 'PT_br' },
            { url: 'https://assets.fanart.tv/fanart/b.jpg', lang: '00' },
            { url: 'https://example.test/x.jpg' }, {}, { url: 'invalid' }
        ]);
        assert.deepEqual(images.map(image => image.language), ['pt-BR', null]);
        assert.equal(images[0].url, 'https://assets.fanart.tv/fanart/a.jpg');
        assert.equal(images[0].preview, 'https://assets.fanart.tv/preview/a.jpg');
    });

    it('matches across providers and resolves TVDB language IDs once, without assuming the request language', async () => {
        let lookups = 0;
        const tvdb = new TvdbAdapter({
            getLanguages: async () => { lookups++; return [{ id: 8, abbreviation: 'pt' }]; },
            getSeriesPosters: async (_, options) => {
                assert.equal(options?.lang, 'pt');
                return [{ fileName: 'a.jpg', languageId: 8 }, { fileName: 'b.jpg', language: 'en' }];
            },
            getEpisodeById: async () => null, getEpisodesBySeriesId: async () => [],
            getSeriesById: async () => null, getSeriesByName: async () => []
        });
        const target: ArtworkTarget = { type: 'series', kind: 'poster', item: { id: 1, tmdbid: 2, tvdbid: 3 } as Series };
        const providers = {
            config: { 'fanart.tv': { key: '' } }, tvdb,
            tmdb: { tvImages: async () => ({ posters: [
                { file_path: '/neutral.jpg', iso_639_1: null },
                { file_path: '/german.jpg', iso_639_1: 'ger' },
                { file_path: '/neutral.jpg' }, {}
            ] }) }
        };
        const lookup = () => discoverArtwork(providers as unknown as Parameters<typeof discoverArtwork>[0], target, policy);
        const { candidates } = await lookup();
        assert.deepEqual(candidates.map(image => [image.provider, image.language, image.eligible]), [
            ['TVDB', 'pt', true], ['TMDb', 'de', true], ['TMDb', null, true], ['TVDB', 'en', false]
        ]);
        providers.tmdb.tvImages = async () => { throw new Error('unavailable'); };
        const fallback = await lookup();
        assert.deepEqual(fallback.failed, ['TMDb']);
        assert.equal(fallback.candidates[0].provider, 'TVDB');
        assert.equal(lookups, 1);
    });

    it('uses the parent TMDb ID for episode stills including specials', async () => {
        const item = { airedSeason: '0', airedEpisodeNumber: '3', getSeries: async () => ({ tmdbid: 7 }) } as unknown as Episode;
        const services = {
            config: { 'fanart.tv': { key: '' } },
            tmdb: { episodeImages: async (request: unknown) => {
                assert.deepEqual(request, { id: 7, episode_number: 3, season_number: 0 });
                return { stills: [{ file_path: '/still.jpg', iso_639_1: 'de' }] };
            } }
        } as unknown as Parameters<typeof discoverArtwork>[0];
        const result = await discoverArtwork(services, { type: 'episode', item, kind: 'banner' }, policy);
        assert.equal(result.candidates[0].language, 'de');
    });
});

describe('Artwork retrieval and maintenance', () => {
    const target: ArtworkTarget = { type: 'movie', kind: 'poster', item: { id: 19, tmdbid: 12 } as Movie };
    const jpeg = () => sharp({ create: { width: 100, height: 150, channels: 3, background: 'blue' } }).jpeg().toBuffer();
    let folder: string;
    beforeEach(async () => { folder = await mkdtemp(join(tmpdir(), 'oblecto-selection-')); });
    afterEach(() => rm(folder, { recursive: true, force: true }));

    function setup(download: (url: string) => Promise<Buffer>) {
        const settings = structuredClone(config);
        settings.assets.moviePosterLocation = folder;
        settings['fanart.tv'].key = '';
        settings.artwork.languages = ['de'];
        settings.artwork.poster = { small: 30, medium: 60, large: 90 };
        const jobs: BackendJobs['rescaleImage'][] = [];
        const events: unknown[] = [];
        const artworkUtils = new ArtworkUtils({ config: settings });
        const services = {
            artworkUtils, config: settings,
            tmdb: { movieImages: async () => ({ posters: [
                { file_path: '/es.jpg', iso_639_1: 'es' },
                { file_path: '/plain.jpg', iso_639_1: null },
                { file_path: '/de.jpg', iso_639_1: 'de' }
            ] }) },
            realTimeController: { broadcast: (_: string, event: unknown) => events.push(event) },
            queue: { registerJob: () => {}, pushJob: (_: string, job: BackendJobs['rescaleImage']) => jobs.push(job) }
        } as unknown as ConstructorParameters<typeof ArtworkService>[0];
        const pathFor = (size?: string) => artworkUtils.moviePosterPath(target.item, size);
        return { service: new ArtworkService(services, download), services, jobs, events, pathFor, settings };
    }

    it('skips bad downloads, repairs variants locally, applies new language settings and protects manual choices', async () => {
        const downloads: string[] = [];
        const { service, services, jobs, events, pathFor, settings } = setup(async url => {
            downloads.push(url.split('/').pop()!);
            return url.endsWith('de.jpg') ? Buffer.from('broken') : jpeg();
        });
        await service.collect(target);
        assert.deepEqual(downloads, ['de.jpg', 'plain.jpg']);
        assert.deepEqual(events, [{ event: 'artwork', type: 'movie', id: 19 }]);
        for (const job of jobs.splice(0)) await ImageScaler.rescaleImage(job.from, job.to, job);
        settings.artwork.poster.small = 42;
        await rm(pathFor('medium'));
        assert.equal(await collectArtwork(services, 'poster', pathFor), false);
        assert.deepEqual(jobs.splice(0).map(job => job.width), [42, 60]);
        settings.artwork.languages = ['es'];
        assert.equal(await collectArtwork(services, 'poster', pathFor), true);
        await service.collect(target);
        assert.equal(downloads.at(-1), 'es.jpg');
        await assert.rejects(access(pathFor('large')));
        const candidate = (await service.list(target)).candidates[0];
        assert.equal(await service.select(target, candidate.id), 'saved');
        settings.artwork.languages = ['fr'];
        await service.collect(target);
        assert.equal(downloads.length, 4);
        assert.equal((await currentArtwork(pathFor()))?.mode, 'selected');
        await service.remove(target);
        for (const job of jobs) await ImageScaler.rescaleImage(job.from, job.to, job);
        assert.equal(await currentArtwork(pathFor()), null);
        await assert.rejects(access(pathFor('small')));
    });

    it('does not publish an automatic choice made before a language change', async () => {
        const { service, settings, events, pathFor } = setup(async () => {
            settings.artwork.languages = ['es'];
            return jpeg();
        });
        await service.collect(target);
        assert.equal(await currentArtwork(pathFor()), null);
        assert.equal(events.length, 0);
        await service.collect(target);
        const current = await currentArtwork(pathFor());
        assert.ok(current?.mode === 'automatic' && current.language === 'es');
    });

    it('only tries unrelated languages when enabled, after untagged images', async () => {
        const downloads: string[] = [];
        const { service, settings, events } = setup(async url => {
            downloads.push(url.split('/').pop()!);
            return url.endsWith('es.jpg') ? jpeg() : Buffer.from('broken');
        });
        settings.artwork.languages = ['fr'];
        assert.equal(await service.select(target, 'automatic'), 'failed');
        assert.deepEqual(downloads, ['plain.jpg']);
        assert.equal(events.length, 0);
        settings.artwork.allowOtherLanguages = true;
        await service.collect(target);
        assert.deepEqual(downloads, ['plain.jpg', 'plain.jpg', 'es.jpg']);
    });

    it('keeps old artwork and avoids broadcasts on failed replacement', async () => {
        const { service, pathFor, events } = setup(async () => { throw new Error('unavailable'); });
        await service.upload(target, { data: await jpeg() } as UploadedFile);
        const original = await readFile(pathFor());
        assert.equal(await service.select(target, 'automatic'), 'failed');
        assert.deepEqual(await readFile(pathFor()), original);
        assert.equal((await currentArtwork(pathFor()))?.mode, 'upload');
        await writeFile(pathFor() + '.json', 'malformed');
        await service.collect(target);
        assert.equal((await currentArtwork(pathFor()))?.mode, 'legacy');
        assert.equal(events.length, 1);
    });

    it('never overwrites a concurrent manual upload with a background result', async () => {
        const { service, pathFor, events } = setup(async () => {
            await service.upload(target, { data: await jpeg() } as UploadedFile);
            return jpeg();
        });
        await service.collect(target);
        assert.equal((await currentArtwork(pathFor()))?.mode, 'upload');
        assert.equal(events.length, 1);
    });
});
