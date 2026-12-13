import assert from 'node:assert/strict';
import { fanartLookup } from '../../src/lib/artwork/providers.js';
import { FANART_KEY } from './keys.js';

describe('FanartTV Movie Artwork Retriever', () => {
    for (const id of [299534, 'tt4154796']) {
        for (const kind of ['poster', 'fanart'] as const) {
            it(`retrieves ${kind} for ${id}`, async () => {
                const images = await fanartLookup(FANART_KEY, 'movie', id, kind);
                assert.ok(images.length > 1);
            });
        }
    }
});
