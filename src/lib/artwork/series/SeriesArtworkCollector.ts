import { Episode } from '../../../models/episode.js';
import { Series } from '../../../models/series.js';
import { collectArtwork } from '../storage.js';

import type { Dependencies } from '../../contracts.js';

type ServiceDependencies = Dependencies<'artworkUtils' | 'queue', 'artwork'>;

export default class SeriesArtworkCollector {
    constructor(private oblecto: ServiceDependencies) {}

    async collectArtworkEpisodeBanner(episode: Episode): Promise<void> {
        if (!await collectArtwork(this.oblecto, 'banner', size => this.oblecto.artworkUtils.episodeBannerPath(episode, size))) return;

        this.oblecto.queue.queueJob('downloadEpisodeBanner', episode);
    }

    async collectArtworkSeriesPoster(series: Series): Promise<void> {
        if (!await collectArtwork(this.oblecto, 'poster', size => this.oblecto.artworkUtils.seriesPosterPath(series, size))) return;

        this.oblecto.queue.queueJob('downloadSeriesPoster', series);
    }

    async collectAllEpisodeBanners(): Promise<void> {
        const episodes = await Episode.findAll({ attributes: ['id', 'tvdbid', 'SeriesId', 'episodeName', 'airedSeason', 'airedEpisodeNumber'] });

        for (const episode of episodes) {
            await this.collectArtworkEpisodeBanner(episode);
        }
    }

    async collectArtworkSeriesFanart(series: Series): Promise<void> {
        if (!await collectArtwork(this.oblecto, 'fanart', size => this.oblecto.artworkUtils.seriesFanartPath(series, size))) return;
        this.oblecto.queue.queueJob('downloadSeriesFanart', series);
    }

    async collectAllSeriesPosters(): Promise<void> {
        const allSeries = await Series.findAll({ attributes: ['id', 'tmdbid', 'tvdbid'] });

        for (const series of allSeries) {
            await this.collectArtworkSeriesPoster(series);
            await this.collectArtworkSeriesFanart(series);
        }
    }

    async collectAll(): Promise<void> {
        await this.collectAllSeriesPosters();
        await this.collectAllEpisodeBanners();
    }
}
