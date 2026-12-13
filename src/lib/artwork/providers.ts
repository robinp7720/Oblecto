import { isAxiosError } from 'axios';
import { createHash } from 'node:crypto';
import type { Movie } from '../../models/movie.js';
import type { Series } from '../../models/series.js';
import type { Episode } from '../../models/episode.js';
import axiosTimeout from '../../submodules/axiosTimeout.js';
import promiseTimeout from '../../submodules/promiseTimeout.js';
import type { Dependencies } from '../contracts.js';
import { artworkLanguage, languageRank, type ArtworkPolicy } from './languages.js';

export type ArtworkTarget =
    | { type: 'movie'; item: Movie; kind: 'poster' | 'fanart' }
    | { type: 'series'; item: Series; kind: 'poster' | 'fanart' }
    | { type: 'episode'; item: Episode; kind: 'banner' };

type Provider = 'TMDb' | 'fanart.tv' | 'TVDB';
export interface Candidate {
    id: string;
    provider: Provider;
    url: string;
    preview: string;
    language: string | null;
    width?: number;
    height?: number;
}
export type Discovery = { candidates: Array<Candidate & { eligible: boolean }>; failed: Provider[] };
type Services = Dependencies<'tmdb' | 'tvdb', 'fanart.tv'>;
type TmdbImage = { file_path?: string; iso_639_1?: string | null; width?: number; height?: number };

function candidate(provider: Provider, url: string, lang?: unknown, preview = url): Candidate {
    return {
        id: createHash('sha256').update(url).digest('hex'),
        provider,
        url,
        preview,
        language: artworkLanguage(typeof lang === 'string' ? lang.trim().replaceAll('_', '-') : lang)
    };
}

export function tmdbImages(images: TmdbImage[] = [], previewSize = 'w300'): Candidate[] {
    return images.flatMap(image => {
        if (typeof image?.file_path !== 'string' || !/^\/[\w.-]+$/.test(image.file_path)) return [];
        const base = 'https://image.tmdb.org/t/p/';
        const item = candidate('TMDb', base + 'original' + image.file_path, image.iso_639_1, base + previewSize + image.file_path);
        if (Number.isSafeInteger(image.width)) item.width = image.width;
        if (Number.isSafeInteger(image.height)) item.height = image.height;
        return [item];
    });
}

async function tmdbLookup({ tmdb }: Services, target: ArtworkTarget): Promise<Candidate[]> {
    if (target.type === 'episode') {
        const { item } = target;
        if (!/^\d+$/.test(item.airedEpisodeNumber) || !/^\d+$/.test(item.airedSeason)) return [];
        const series = await item.getSeries();
        if (series?.tmdbid == null) return [];
        const { stills } = await tmdb.episodeImages({
            id: series.tmdbid, episode_number: Number(item.airedEpisodeNumber), season_number: Number(item.airedSeason)
        });
        return tmdbImages(stills);
    }
    const id = target.item.tmdbid;
    if (id == null) return [];
    const images = target.type === 'movie' ? await tmdb.movieImages({ id }) : await tmdb.tvImages({ id });
    return target.kind === 'poster' ? tmdbImages(images.posters, 'w342') : tmdbImages(images.backdrops);
}

type FanartImage = { url?: string; lang?: string };
export function fanartImages(images: FanartImage[] = []): Candidate[] {
    return images.flatMap(image => {
        if (typeof image?.url !== 'string' || !URL.canParse(image.url)) return [];
        const url = new URL(image.url);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port ||
            !/^(?:[a-z0-9-]+\.)*fanart\.tv$/.test(url.hostname)) return [];
        url.protocol = 'https:';
        url.search = '';
        url.hash = '';
        return [candidate('fanart.tv', url.href, image.lang, url.href.replace('/fanart/', '/preview/'))];
    });
}

export async function fanartLookup(key: string, type: 'movie' | 'series', id: string | number, kind: 'poster' | 'fanart'): Promise<Candidate[]> {
    const { data } = await axiosTimeout<Record<string, FanartImage[]>>({
        url: `https://webservice.fanart.tv/v3/${type === 'movie' ? 'movies' : 'tv'}/${encodeURIComponent(id)}`,
        params: { api_key: key },
        maxContentLength: 5 * 1024 * 1024,
        maxRedirects: 0
    });
    const field = type === 'movie' ? (kind === 'poster' ? 'movieposter' : 'moviebackground')
        : (kind === 'poster' ? 'tvposter' : 'showbackground');
    return fanartImages(data[field]);
}

async function tvdbLookup({ tvdb }: Services, target: ArtworkTarget, policy: ArtworkPolicy): Promise<Candidate[]> {
    if (target.type === 'movie' || target.item.tvdbid == null) return [];
    const id = target.item.tvdbid;
    const base = 'https://artworks.thetvdb.com/banners/';
    if (target.type === 'episode') {
        const { filename } = await tvdb.getEpisodeById(id);
        return filename != null && filename !== '' ? [candidate('TVDB', base + filename)] : [];
    }
    const images = await tvdb.getSeriesPosters(id, { lang: policy.languages[0].split('-')[0] });
    return images.flatMap(image => image.fileName ? [candidate('TVDB', base + image.fileName, image.language)] : []);
}

// A language match on a later provider beats the first provider's fallback.
// Stable sorting preserves provider preference and each provider's own ordering within a tier.
export async function discoverArtwork(services: Services, target: ArtworkTarget, policy: ArtworkPolicy): Promise<Discovery> {
    const sources: Array<[Provider, () => Promise<Candidate[]>]> = [];
    const key = services.config['fanart.tv'].key;
    if (target.type === 'movie') {
        const id = target.item.tmdbid ?? target.item.imdbid;
        if (key && id != null && id !== '') sources.push(['fanart.tv', () => fanartLookup(key, 'movie', id, target.kind)]);
    }
    if (target.type === 'episode' || target.item.tmdbid != null) sources.push(['TMDb', () => tmdbLookup(services, target)]);
    if (target.type === 'series' && target.item.tvdbid != null && key) {
        const id = target.item.tvdbid;
        sources.push(['fanart.tv', () => fanartLookup(key, 'series', id, target.kind)]);
    }
    if (target.type !== 'movie' && target.item.tvdbid != null && target.kind !== 'fanart')
        sources.push(['TVDB', () => tvdbLookup(services, target, policy)]);

    const results = await Promise.allSettled(sources.map(([, lookup]) => promiseTimeout(lookup())));
    const failed: Provider[] = [];
    const seen = new Set<string>();
    const candidates = results.flatMap((result, index) => {
        if (result.status === 'fulfilled') return result.value;
        // Some providers use HTTP 404 for an empty catalogue entry.
        if (!isAxiosError(result.reason) || result.reason.response?.status !== 404) failed.push(sources[index][0]);
        return [];
    }).map(image => ({ ...image, rank: languageRank(image.language, policy) }))
        .sort((a, b) => a.rank - b.rank)
        .filter(image => {
            if (seen.has(image.id)) return false;
            seen.add(image.id);
            return true;
        })
        .map(({ rank, ...image }) => ({ ...image, eligible: Number.isFinite(rank) }));
    return { candidates, failed };
}
