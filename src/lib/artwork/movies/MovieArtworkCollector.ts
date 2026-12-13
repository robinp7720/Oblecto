import { Movie } from '../../../models/movie.js';
import { collectArtwork } from '../storage.js';

import type { Dependencies } from '../../contracts.js';

type ServiceDependencies = Dependencies<'artworkUtils' | 'queue', 'artwork'>;

export default class MovieArtworkCollector {
    constructor(private oblecto: ServiceDependencies) {}

    async collectArtworkMovieFanart(movie: Movie): Promise<void> {
        if (!await collectArtwork(this.oblecto, 'fanart', size => this.oblecto.artworkUtils.movieFanartPath(movie, size))) return;

        this.oblecto.queue.queueJob('downloadMovieFanart', movie);
    }

    async collectArtworkMoviePoster(movie: Movie): Promise<void> {
        if (!await collectArtwork(this.oblecto, 'poster', size => this.oblecto.artworkUtils.moviePosterPath(movie, size))) return;

        this.oblecto.queue.queueJob('downloadMoviePoster', movie);
    }

    async collectAll(): Promise<void> {
        for (const movie of await Movie.findAll({ attributes: ['id', 'tmdbid', 'imdbid'] })) {
            await this.collectArtworkMoviePoster(movie);
            await this.collectArtworkMovieFanart(movie);
        }
    }
}
