import assert from 'node:assert/strict';
import TvdbEpisodeIdentifier from '../../src/lib/indexers/series/identifiers/TvdbEpisodeIdentifier.js';
import IdentificationError from '../../src/lib/errors/IdentificationError.js';
import type { TvdbEpisode } from '../../src/lib/common/tvdbTypes.js';
import type Oblecto from '../../src/lib/oblecto/index.js';

describe('TvdbEpisodeIdentifier', function () {
    const series = { tvdbid: 42, seriesName: 'Example' };
    const guess = { title: 'Example', type: 'episode' };

    function identifierWith(episodes: TvdbEpisode[]): TvdbEpisodeIdentifier {
        return new TvdbEpisodeIdentifier({
            tvdb: { getEpisodesBySeriesId: async () => episodes }
        } as unknown as Oblecto);
    }

    it('refreshes cached misses, shares concurrent requests and expires old matches', async () => {
        let now = 0;
        let calls = 0;
        const first = { id: 1, airedSeason: 1, airedEpisodeNumber: 1 };
        const second = { id: 2, airedSeason: 1, airedEpisodeNumber: 2 };
        let listing = [first];
        const identifier = new TvdbEpisodeIdentifier({
            tvdb: { getEpisodesBySeriesId: async () => { calls++; return listing; } }
        } as unknown as Oblecto, () => now);
        const lookup = (episode: number) => identifier.retrieveEpisode(series, { ...guess, season: 1, episode });
        assert.equal(await lookup(1), first);
        listing = [first, second];
        assert.equal(await lookup(1), first);
        assert.equal(calls, 1);
        assert.deepEqual(await Promise.all([lookup(2), lookup(2)]), [second, second]);
        assert.equal(calls, 2);
        now += 16 * 60 * 1000;
        listing = [{ ...second, id: 3 }];
        assert.equal((await lookup(2)).id, 3);
        assert.equal(calls, 3);
    });

    it('retries a failed lookup without caching the rejection', async () => {
        let calls = 0;
        const identifier = new TvdbEpisodeIdentifier({
            tvdb: { getEpisodesBySeriesId: async () => {
                if (++calls === 1) throw new Error('TVDB unavailable');
                return [{ id: 1, episodeName: 'Pilot' }];
            } }
        } as unknown as Oblecto);
        const lookup = () => identifier.retrieveEpisode(series, { ...guess, episode_name: 'Pilot' });
        await assert.rejects(lookup(), /TVDB unavailable/);
        assert.equal((await lookup()).id, 1);
    });

    it('matches season and episode numbers even when an earlier episode has no name', async function () {
        const episodes = [
            { id: 1, airedSeason: 1, airedEpisodeNumber: 1 },
            { id: 2, airedSeason: 1, airedEpisodeNumber: 2 }
        ];

        assert.equal(await identifierWith(episodes).retrieveEpisode(series, {
            ...guess, season: 1, episode: 2
        }), episodes[1]);
    });

    it('does not match absent or blank names or incomplete numbering', async function () {
        const episodes = [
            { id: 1 },
            { id: 2, episodeName: '' },
            { id: 3, episodeName: '  ' },
            { id: 4, episodeName: 'Pilot', airedSeason: 1 },
            { id: 5, episodeName: 'Finale', airedEpisodeNumber: 2 }
        ];

        for (const fields of [{}, { episode_name: '' }, { episode_name: '  ' }, { season: 1 }, { episode: 2 }]) {
            await assert.rejects(
                identifierWith(episodes).retrieveEpisode(series, { ...guess, ...fields }),
                IdentificationError
            );
        }
    });

    it('matches a supplied episode name without season and episode numbers', async function () {
        const episodes = [{ id: 1, episodeName: 'Pilot' }, { id: 2, episodeName: 'Finale' }];

        assert.equal(await identifierWith(episodes).retrieveEpisode(series, {
            ...guess, episode_name: 'Finale'
        }), episodes[1]);
    });

    it('accepts zero-valued season and episode numbers', async function () {
        const episodes = [{ id: 1, airedSeason: 0, airedEpisodeNumber: 0 }];

        assert.equal(await identifierWith(episodes).retrieveEpisode(series, {
            ...guess, season: 0, episode: 0
        }), episodes[0]);
    });
});
