import assert from 'node:assert/strict';
import { MovieDb } from 'moviedb-promise';
import { tmdbImages } from '../../src/lib/artwork/providers.js';
import { TMDB_KEY } from './keys.js';

describe('Tmdb Movie Artwork Retriever', () => {
    const tmdb = new MovieDb(TMDB_KEY);
    for (const kind of ['backdrops', 'posters'] as const) {
        it(`retrieves movie ${kind}`, async () => {
            const images = await tmdb.movieImages({ id: 299534 });
            assert.ok(tmdbImages(images[kind]).length > 1);
        });
    }
});
