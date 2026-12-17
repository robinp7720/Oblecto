import IdentificationError from '../../../errors/IdentificationError.js';
import EpisodeIdentifier, { EpisodeGuessitIdentification, EpisodeIdentification } from '../EpisodeIdentifier.js';
import promiseTimeout from '../../../../submodules/promiseTimeout.js';

import type { Dependencies } from '../../../contracts.js';
import type { SeriesIdentification } from '../SeriesIdentifer.js';
import type { TvdbEpisode } from '../../../common/tvdbTypes.js';

type ServiceDependencies = Dependencies<'tvdb', never>;

const CACHE_LIFETIME = 15 * 60 * 1000;
const MAX_SERIES = 128;

export default class TvdbEpisodeIdentifier extends EpisodeIdentifier<ServiceDependencies> {
    private readonly cache = new Map<number, { episodes: TvdbEpisode[]; expiresAt: number }>();
    private readonly loading = new Map<number, Promise<TvdbEpisode[]>>();

    constructor(oblecto: ServiceDependencies, private readonly now = Date.now) {
        super(oblecto);
    }

    private refresh(tvdbId: number): Promise<TvdbEpisode[]> {
        const pending = this.loading.get(tvdbId);
        if (pending) return pending;

        const request = promiseTimeout(this.oblecto.tvdb.getEpisodesBySeriesId(tvdbId)).then(episodes => {
            this.cache.delete(tvdbId);
            if (this.cache.size >= MAX_SERIES) this.cache.delete(this.cache.keys().next().value!);
            this.cache.set(tvdbId, { episodes, expiresAt: this.now() + CACHE_LIFETIME });
            return episodes;
        }).finally(() => this.loading.delete(tvdbId));
        this.loading.set(tvdbId, request);
        return request;
    }

    /**
     * Match an episode to given guessit identification
     * @param series - series to a match a guessit identification to
     * @param guessitIdentification - Guessit identification of a file
     * @returns - Match an episode to a guessit Identification
     */
    async retrieveEpisode(series: SeriesIdentification, guessitIdentification: EpisodeGuessitIdentification): Promise<TvdbEpisode> {
        if (!series.tvdbid) throw new IdentificationError('tvdbid was not supplied');
        const { episode_name: name, season, episode: number } = guessitIdentification;
        const matches = (episode: TvdbEpisode): boolean =>
            (typeof name === 'string' && !!name.trim() && episode.episodeName === name)
            || (season !== undefined && number !== undefined && episode.airedSeason === season && episode.airedEpisodeNumber === number);

        // A newly aired episode can be missing even from a recent listing.
        const cached = this.cache.get(series.tvdbid);
        if (cached && cached.expiresAt > this.now()) {
            const match = cached.episodes.find(matches);
            if (match) return match;
        }
        const match = (await this.refresh(series.tvdbid)).find(matches);
        if (match) return match;

        throw new IdentificationError(
            `No matching episode found for series "${series.seriesName || series.tvdbid}". ` +
            `Looking for: ${guessitIdentification.episode_name ? `episode name "${guessitIdentification.episode_name}"` : ''} ` +
            `${guessitIdentification.season ? `S${guessitIdentification.season}` : ''}` +
            `${guessitIdentification.episode ? `E${guessitIdentification.episode}` : ''}`
        );
    }

    /**
     *  Identify an episode using TVDB
     * @param path - Path to the episode to be identified
     * @param guessitIdentification - Guessit identification object
     * @param series - Series to which the episode should belong
     * @returns - Returns a metadata object for an episode
     */
    async identify(path: string, guessitIdentification: EpisodeGuessitIdentification, series: SeriesIdentification): Promise<EpisodeIdentification> {
        const episode = await this.retrieveEpisode(series, guessitIdentification);

        return {
            tvdbid: episode.id,
            imdbid: episode.imdbId,

            episodeName: episode.episodeName,

            airedEpisodeNumber: episode.airedEpisodeNumber,
            airedSeason: episode.airedSeason,
            dvdEpisodeNumber: episode.dvdEpisodeNumber,
            dvdSeason: episode.dvdSeason,

            absoluteNumber: episode.absoluteNumber,

            overview: episode.overview,
            firstAired: episode.firstAired
        };
    }
}
