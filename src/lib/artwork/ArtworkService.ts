import type { UploadedFile } from 'express-fileupload';
import axiosTimeout from '../../submodules/axiosTimeout.js';
import logger from '../../submodules/logger/index.js';
import type { Dependencies } from '../contracts.js';
import { artworkPath } from './ArtworkUtils.js';
import { encodeArtwork, saveArtwork } from './ArtworkUpload.js';
import { policyFor, type ArtworkPolicy } from './languages.js';
import { discoverArtwork, type ArtworkTarget, type Discovery } from './providers.js';
import { currentArtwork, needsDownload, publishArtwork, removeArtwork, type Selection } from './storage.js';

type Services = Dependencies<'queue' | 'artworkUtils' | 'realTimeController' | 'tmdb' | 'tvdb', 'artwork' | 'fanart.tv'>;

async function downloadImage(url: string): Promise<Buffer> {
    const { data } = await axiosTimeout<Buffer>({
        url, responseType: 'arraybuffer', maxContentLength: 25 * 1024 * 1024, maxRedirects: 0
    });
    return data;
}

export default class ArtworkService {
    constructor(private services: Services, private download = downloadImage) {
        const queue = services.queue;
        queue.registerJob('downloadMoviePoster', item => this.collect({
            type: 'movie', kind: 'poster', item
        }));
        queue.registerJob('downloadMovieFanart', item => this.collect({
            type: 'movie', kind: 'fanart', item
        }));
        queue.registerJob('downloadSeriesPoster', item => this.collect({
            type: 'series', kind: 'poster', item
        }));
        queue.registerJob('downloadSeriesFanart', item => this.collect({
            type: 'series', kind: 'fanart', item
        }));
        queue.registerJob('downloadEpisodeBanner', item => this.collect({
            type: 'episode', kind: 'banner', item
        }));
    }

    private notify({ type, item }: ArtworkTarget): void {
        this.services.realTimeController?.broadcast('indexer', {
            event: 'artwork', type, id: item.id
        });
    }

    async upload(target: ArtworkTarget, file: UploadedFile | undefined): Promise<void> {
        await saveArtwork(this.services, file, target.kind, artworkPath(this.services.artworkUtils, target));
        this.notify(target);
    }

    async remove(target: ArtworkTarget): Promise<void> {
        await removeArtwork(this.services, target.kind, artworkPath(this.services.artworkUtils, target));
        this.notify(target);
    }

    async list(target: ArtworkTarget): Promise<Discovery & { current: Selection | null; policy: ArtworkPolicy }> {
        const policy = policyFor(this.services.config.artwork);
        const [current, result] = await Promise.all([
            currentArtwork(artworkPath(this.services.artworkUtils, target)()),
            discoverArtwork(this.services, target, policy)
        ]);
        return {
            current, policy, ...result
        };
    }

    async collect(target: ArtworkTarget): Promise<void> {
        const original = artworkPath(this.services.artworkUtils, target)();
        if (!needsDownload(await currentArtwork(original), policyFor(this.services.config.artwork))) return;
        const result = await this.select(target);
        if (result === 'failed') throw new Error(`Could not retrieve ${target.kind} for ${target.type} ${target.item.id}`);
    }

    /** Only an explicit manager request may replace a manual choice. Never accept an image URL from a client. */
    async select(target: ArtworkTarget, choice?: string): Promise<'saved' | 'missing' | 'failed'> {
        const policy = policyFor(this.services.config.artwork);
        const { candidates, failed } = await discoverArtwork(this.services, target, policy);
        if (failed.length) logger.debug(`Artwork lookup failed for ${target.type} ${target.item.id} on ${failed.join(', ')}`);
        const manual = choice !== undefined && choice !== 'automatic';
        const matches = candidates.filter(image => manual ? image.id === choice : image.eligible);
        if (!matches.length) return failed.length ? 'failed' : 'missing';

        // Limit retries on a broken CDN without starving the remaining providers.
        const attempts = new Map<string, number>();
        for (const { id, url, provider, language } of matches) {
            const count = attempts.get(provider) ?? 0;
            if (count >= 3) continue;
            attempts.set(provider, count + 1);
            let jpeg: Buffer;
            try {
                jpeg = await encodeArtwork(await this.download(url), target.kind);
            } catch {
                logger.debug(`Skipping unavailable or invalid ${provider} ${target.kind} for ${target.type} ${target.item.id}`);
                continue;
            }
            const saved = await publishArtwork(this.services, target.kind, artworkPath(this.services.artworkUtils, target), jpeg, {
                mode: manual ? 'selected' : 'automatic', id, provider, language, policy
            }, choice === undefined);
            if (saved) this.notify(target);
            return 'saved';
        }
        return 'failed';
    }
}
