import TmdbMovieIdentifier from '../indexers/movies/identifiers/TmdbMovieidentifier.js';
import TmdbSeriesIdentifier from '../indexers/series/identifiers/TmdbSeriesIdentifier.js';
import TmdbEpisodeIdentifier from '../indexers/series/identifiers/TmdbEpisodeIdentifier.js';
import TvdbSeriesIdentifier from '../indexers/series/identifiers/TvdbSeriesIdentifier.js';
import TvdbEpisodeIdentifier from '../indexers/series/identifiers/TvdbEpisodeIdentifier.js';
import TmdbMovieRetriever from '../updaters/movies/informationRetrievers/TmdbMovieRetriever.js';
import TmdbSeriesRetriever from '../updaters/series/informationRetrievers/TmdbSeriesRetriever.js';
import TmdbEpisodeRetriever from '../updaters/series/informationRetrievers/TmdbEpisodeRetriever.js';
import TvdbEpisodeRetriever from '../updaters/series/informationRetrievers/TvdbEpisodeRetriever.js';
import TvdbSeriesRetriever from '../updaters/series/informationRetrievers/TvdbSeriesRetriever.js';

/** The same constructors drive startup, the capabilities endpoint and settings validation. */
export const libraryProviders = {
    movieIdentifiers: { tmdb: TmdbMovieIdentifier },
    movieUpdaters: { tmdb: TmdbMovieRetriever },
    seriesIdentifiers: { tmdb: TmdbSeriesIdentifier, tvdb: TvdbSeriesIdentifier },
    episodeIdentifiers: { tmdb: TmdbEpisodeIdentifier, tvdb: TvdbEpisodeIdentifier },
    seriesUpdaters: { tmdb: TmdbSeriesRetriever, tvdb: TvdbSeriesRetriever },
    episodeUpdaters: { tmdb: TmdbEpisodeRetriever, tvdb: TvdbEpisodeRetriever }
};
