import artwork from './artwork.js';
import statistics from './v1/statistics.js';
import federation from './v1/federation.js';
import auth from './auth.js';
import episodes from './episodes.js';
import streaming from './streaming.js';
import movies from './movies.js';
import tvshows from './tvshows.js';
import users from './users.js';
import web from './web.js';
import sets from './sets.js';
import files from './files.js';
import people from './people.js';

// V1 Routes
import v1Settings from './v1/settings.js';
import v1Libraries from './v1/libraries.js';
import v1System from './v1/system.js';
import v1Status from './v1/status.js';
import v1Groups from './v1/groups.js';
import v1Account from './v1/account.js';

import { Express } from 'express';
import Oblecto from '../../../lib/oblecto/index.js';

export default (server: Express, oblecto: Oblecto): void => {
    if (oblecto.config.web.enabled) {
        web(server);
    }

    auth(server, oblecto);
    artwork(server, oblecto);
    episodes(server, oblecto);
    streaming(server, oblecto);
    files(server, oblecto);
    movies(server, oblecto);
    tvshows(server, oblecto);
    people(server, oblecto);
    users(server, oblecto);
    sets(server, oblecto);

    // Initialize V1 Routes
    v1Settings(server, oblecto);
    federation(server, oblecto);
    v1Libraries(server, oblecto);
    v1System(server, oblecto);
    v1Status(server, oblecto);
    statistics(server, oblecto);
    v1Groups(server, oblecto);
    v1Account(server, oblecto);
};
