import Seedbox, { type SeedboxConfig } from './Seedbox.js';
import { loginRejected, rejectedLoginMessage } from './connectionTest.js';
import logger from '../../submodules/logger/index.js';
import { File } from '../../models/file.js';
import Queue from '../queue/index.js';
import type { ImportJobs } from '../queue/jobs.js';
import { basename, parse, dirname } from 'path';
import path from 'path';
import { mkdir, rename } from 'fs/promises';

import type Oblecto from '../oblecto/index.js';

export default class SeedboxController {
    public oblecto: Oblecto;
    public seedBoxes: Seedbox[];
    public importQueue: Queue<ImportJobs>;
    public readonly setupErrors = new Map<string, string>();
    public readonly recentErrors: { at: string; seedbox: string; message: string }[] = [];
    private poller?: NodeJS.Timeout;
    private starting?: Promise<void>;
    private polling?: Promise<void>;
    private closing?: Promise<void>;
    private stopping = false;

    /**
     *
     * @param oblecto
     */
    constructor(oblecto: Oblecto) {
        logger.debug( 'Starting seedbox subsystem');
        this.oblecto = oblecto;
        this.seedBoxes = [];

        this.importQueue = new Queue<ImportJobs>(oblecto.config.seedboxImport.concurrency);

        this.importQueue.registerJob('importMovie', async (job: { seedbox: Seedbox; origin: string; destination: string }) => await this.importMovie(job.seedbox, job.origin, job.destination));
        this.importQueue.registerJob('importEpisode', async (job: { seedbox: Seedbox; origin: string; destination: string }) => await this.importEpisode(job.seedbox, job.origin, job.destination));
    }

    loadAllSeedboxes(): Promise<void> {
        if (this.stopping) return Promise.reject(new Error('Seedboxes are shutting down'));
        this.starting ??= this.load();
        return this.starting;
    }

    private async load(): Promise<void> {
        logger.debug( 'Loading all Seedboxes');
        for (const seedbox of this.oblecto.config.seedboxes) {
            if (!seedbox.enabled) continue;

            await this.addSeedbox(seedbox);
        }

        await this.poll();

        if (this.stopping) return;
        this.poller = setInterval(() => {
            void this.poll().catch((error: unknown) => logger.error('Seedbox polling failed', error));
        },
        30 * 60 * 1000
        );
    }

    private poll(): Promise<void> {
        this.polling ??= (async () => {
            await this.discover('tvshows');
            await this.discover('movies');
        })().finally(() => { this.polling = undefined; });
        return this.polling;
    }

    close(): Promise<void> {
        this.stopping = true;
        clearInterval(this.poller);
        this.closing ??= (async () => {
            await this.starting?.catch(() => {});
            await this.polling?.catch(() => {});
            const failures: unknown[] = [];
            try { await this.importQueue.close(); } catch (error) { failures.push(error); }
            const results = await Promise.allSettled(this.seedBoxes.map(seedbox => Promise.resolve().then(() => seedbox.storageDriver.close())));
            for (const result of results) if (result.status === 'rejected') failures.push(result.reason);
            if (failures.length) throw new AggregateError(failures, 'Could not close seedbox imports');
        })();
        return this.closing;
    }

    private reportError(seedbox: Seedbox | SeedboxConfig, operation: string, error: unknown): string {
        const options = seedbox instanceof Seedbox ? seedbox.storageDriver.config : seedbox.storageDriverOptions;
        const reason = typeof error === 'object' && error !== null && 'message' in error ? error.message : error;
        const detail = `${operation}: ${typeof reason === 'string' && reason.trim() ? reason : 'Unknown error'}`;
        const message = options?.password ? detail.replaceAll(options.password, '[redacted]') : detail;
        const name = seedbox.name || options?.host || 'Unnamed seedbox';
        this.recentErrors.unshift({
            at: new Date().toISOString(), seedbox: name, message
        });
        if (this.recentErrors.length > 20) this.recentErrors.pop();
        logger.error(`Seedbox '${name}': ${message}`);
        return message;
    }

    async addSeedbox(config: SeedboxConfig): Promise<void> {
        let seedbox: Seedbox | undefined;
        try {
            seedbox = new Seedbox(config);
            await seedbox.setupDriver();
            this.seedBoxes.push(seedbox);
            this.setupErrors.delete(config.name);
            logger.debug(`Loaded seedbox ${config.name}`);
        } catch (error) {
            const reason = loginRejected(error) ? rejectedLoginMessage : error;
            const message = this.reportError(config, `Could not initialize ${config.storageDriver} seedbox`, reason);
            this.setupErrors.set(config.name, message);
            try {
                await seedbox?.storageDriver.close();
            } catch (closeError) {
                this.reportError(config, 'Could not close connection after setup failed', closeError);
            }
        }
    }

    /**
     *
     * @param seedbox
     * @param origin
     * @param destination
     */
    async importFile(seedbox: Seedbox, origin: string, destination: string): Promise<void> {
        logger.info( `Downloading file from ${seedbox.name}: ${origin}. Saving to ${destination}`);

        this.oblecto.realTimeController.broadcast('seedbox', {
            event: 'import_start',
            seedbox: seedbox.name,
            origin,
            destination
        });

        let lastUpdate = 0;
        const progressCallback = (transferred: number, total: number) => {
            const now = Date.now();
            if (now - lastUpdate > 1000) {
                this.oblecto.realTimeController.broadcast('seedbox', {
                    event: 'import_progress',
                    seedbox: seedbox.name,
                    origin,
                    destination,
                    transferred,
                    total,
                    progress: total > 0 ? transferred / total : 0
                });
                lastUpdate = now;
            }
        };

        const directory = dirname(destination);
        let operation = `Could not create destination directory ${directory}`;
        try {
            await mkdir(directory, { recursive: true });
            // Add a suffix to the file while downloading to prevent potential errors while running an import
            // and also to know if a file was successfully downloaded or not
            operation = `Could not download ${origin} to ${destination}`;
            await seedbox.storageDriver.copy(origin, destination + '.oblectoimport', progressCallback);
            operation = `Could not move completed download to ${destination}`;
            await rename(destination + '.oblectoimport', destination);

            logger.info( `${origin} successfully downloaded`);

            this.oblecto.realTimeController.broadcast('seedbox', {
                event: 'import_success',
                seedbox: seedbox.name,
                origin,
                destination
            });
        } catch (e) {
            const message = this.reportError(seedbox, operation, e);

            this.oblecto.realTimeController.broadcast('seedbox', {
                event: 'import_error',
                seedbox: seedbox.name,
                origin,
                destination,
                error: message
            });
            throw new Error(message, { cause: e });
        }
    }

    async importMovie(seedbox: Seedbox, origin: string, destination: string): Promise<void> {
        await this.importFile(seedbox, origin, destination);
        this.oblecto.movieCollector.collectFile(destination);
    }

    async importEpisode(seedbox: Seedbox, origin: string, destination: string): Promise<void> {
        await this.importFile(seedbox, origin, destination);
        this.oblecto.seriesCollector.collectFile(destination);
    }

    alreadyImportingFile(filePath: string): boolean {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
        const tasks = (this.importQueue as any).queue._tasks as Array<{ attr: { origin: string } }>;

        for (const task of tasks) {
            if (task.attr.origin === filePath) {
                return true;
            }
        }

        return false;
    }

    async fileAlreadyImported(filePath: string): Promise<boolean> {
        const file = await File.findOne({ where: { name: parse(filePath).name } });

        return file !== null;
    }

    /** Whether a file on the seedbox still needs importing. Matching by file name catches re-downloads under the same name. */
    async shouldImport(filePath: string): Promise<boolean> {
        return !await this.fileAlreadyImported(filePath);
    }

    private findVideos(seedbox: Seedbox, directory: string): Promise<string[]> {
        return seedbox.findAll(directory, this.oblecto.config.fileExtensions.video, (path, error) => {
            this.reportError(seedbox, `Could not list ${path}`, error);
        });
    }

    async importMovies(seedbox: Seedbox): Promise<void> {
        const files = await this.findVideos(seedbox, seedbox.moviePath);

        for (const file of files) {
            // Many packs include sample files.
            // We don't want to import these
            if (file.toLowerCase().includes('sample')) continue;

            if (this.alreadyImportingFile(file)) continue;
            if (await this.fileAlreadyImported(file)) continue;

            let movie_match: Awaited<ReturnType<Oblecto['movieIndexer']['matchFile']>> | null = null;

            try {
                movie_match = await this.oblecto.movieIndexer.matchFile(file);
            } catch (e) {
                this.reportError(seedbox, `Could not identify movie ${file}`, e);
                continue;
            }

            if (!movie_match) continue;

            if (!await this.shouldImport(file)) {
                logger.info( `Not importing ${movie_match.movieName}`);
                continue;
            }

            logger.info( `Found new movie on ${seedbox.name}: ${basename(file)}`);

            const movie_data = await this.oblecto.movieUpdater.aggregateMovieUpdateRetriever.retrieveInformation(movie_match) as { releaseDate?: string };

            const releaseYear = movie_data.releaseDate ? movie_data.releaseDate.substr(0, 4) : '0000';

            const library = this.oblecto.config.movies.directories[0];

            if (!library) {
                this.reportError(seedbox, `Could not import ${file}`, 'No movie library is configured');
                return;
            }

            const destination = path.join(
                library.path,
                `${movie_match.movieName} (${releaseYear})`,
                basename(file)
            );

            // Download the file to the first movie directory path
            // TODO: Add config for where imported files should be stored
            this.importQueue.pushJob('importMovie', {
                seedbox,
                origin: file,
                destination
            });
        }
    }

    /**
     *
     * @param seedbox
     */
    async importEpisodes(seedbox: Seedbox): Promise<void> {
        const files = await this.findVideos(seedbox, seedbox.seriesPath);

        for (const file of files) {
            // Many packs include sample files.
            // We don't want to import these
            if (file.toLowerCase().includes('sample')) continue;

            if (this.alreadyImportingFile(file)) continue;

            let identification: Awaited<ReturnType<Oblecto['seriesIndexer']['identify']>> | undefined;

            try {
                identification = await this.oblecto.seriesIndexer.identify(file);
            } catch (e) {
                this.reportError(seedbox, `Could not identify episode ${file}`, e);
                continue;
            }

            if (!identification) continue;

            if (!await this.shouldImport(file)) continue;

            logger.info( `Found new episode on ${seedbox.name}: ${basename(file)}`);

            const library = this.oblecto.config.tvshows.directories[0];

            if (!library || !identification.series.seriesName) {
                this.reportError(seedbox, `Could not import ${file}`, library ? 'The series has no name' : 'No TV library is configured');
                continue;
            }

            const destination = path.join(
                library.path,
                identification.series.seriesName,
                basename(file)
            );

            // Download the file to the first movie directory path
            // TODO: Add config for where imported files should be stored
            this.importQueue.pushJob('importEpisode', {
                seedbox,
                origin: file,
                destination
            });
        }
    }

    async discover(type: 'movies' | 'tvshows', sources = this.seedBoxes): Promise<void> {
        for (const seedbox of sources) {
            try {
                if (type === 'movies') await this.importMovies(seedbox);
                else await this.importEpisodes(seedbox);
            } catch (error) {
                this.reportError(seedbox, `Could not scan ${type}`, error);
            }
        }
    }
}
