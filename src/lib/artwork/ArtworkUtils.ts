import { join } from 'node:path';
import type { Dependencies } from '../contracts.js';
import type { Person } from '../../models/person.js';
import type { ArtworkTarget } from './providers.js';

type ServiceDependencies = Dependencies<never, 'assets'>;
type Item = { id: number };

export default class ArtworkUtils {
    constructor(public oblecto: ServiceDependencies) {}

    private path(folder: string, item: Item, size?: string): string {
        const variant = size !== undefined && ['small', 'medium', 'large'].includes(size) ? size : 'original';
        return join(folder, variant, `${item.id}.jpg`);
    }

    episodeBannerPath(episode: Item, size?: string): string {
        return this.path(this.oblecto.config.assets.episodeBannerLocation, episode, size);
    }

    seriesPosterPath(series: Item, size?: string): string {
        return this.path(this.oblecto.config.assets.showPosterLocation, series, size);
    }

    seriesFanartPath(series: Item, size?: string): string {
        return this.path(this.oblecto.config.assets.showFanartLocation, series, size);
    }

    moviePosterPath(movie: Item, size?: string): string {
        return this.path(this.oblecto.config.assets.moviePosterLocation, movie, size);
    }

    movieFanartPath(movie: Item, size?: string): string {
        return this.path(this.oblecto.config.assets.movieFanartLocation, movie, size);
    }

    personProfilePath(person: Person, size = 'medium'): string {
        return `${this.oblecto.config.assets.personProfileLocation}/${size}-${person.id}.jpg`;
    }
}

export function artworkPath(utils: Dependencies<'artworkUtils'>['artworkUtils'], target: ArtworkTarget): (size?: string) => string {
    const { type, kind, item } = target;
    if (type === 'episode') return (size?: string) => utils.episodeBannerPath(item, size);
    if (type === 'movie') return (size?: string) => kind === 'poster' ? utils.moviePosterPath(item, size) : utils.movieFanartPath(item, size);
    return (size?: string) => kind === 'poster' ? utils.seriesPosterPath(item, size) : utils.seriesFanartPath(item, size);
}
