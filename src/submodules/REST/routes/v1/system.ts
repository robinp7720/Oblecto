/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/strict-boolean-expressions, @typescript-eslint/prefer-nullish-coalescing */
import { Express, Request, Response, NextFunction } from 'express';
import authMiddleWare from '../../middleware/auth.js';
import errors from '../../errors.js';
import type Oblecto from '../../../../lib/oblecto/index.js';
import { maintenanceWork } from '../../../../lib/maintenance/dispatch.js';

export default (server: Express, oblecto: any) => {

    server.get('/api/v1/system/maintenance/jobs', authMiddleWare.requiresPermission('system.manage'), (req: Request, res: Response) => {
        res.send(oblecto.queue.maintenance.list());
    });
    server.post('/api/v1/system/maintenance', authMiddleWare.requiresPermission('system.manage'), (req: Request, res: Response) => {
        const { action, target } = (req.body ?? {}) as { action?: unknown; target?: unknown };
        if (typeof action !== 'string' || typeof target !== 'string') return res.status(400).send({ error: 'Action and target are required' });
        const work = maintenanceWork(oblecto as Oblecto, action, target);
        if (!work) return res.status(400).send({ error: 'Invalid maintenance action or target' });
        const canonicalTarget = target === 'tvshows' && ['scan', 'update_artwork', 'analyse'].includes(action) ? 'series' : target;
        const job = oblecto.queue.maintenance.start(action, canonicalTarget, work);
        res.send({
            success: true,
            message: 'Maintenance job accepted',
            job
        });
    });

    // POST /api/v1/system/imports
    server.post('/api/v1/system/imports', authMiddleWare.requiresPermission('system.manage'), (req: Request, res: Response, next: NextFunction) => {
        const { source, type } = (req.body ?? {}) as { source?: string | number; type?: unknown };

        if (!type) return next(new errors.BadRequestError('Type is required (movies|tvshows)'));
        
        const device = source === '' ? 'all' : source ?? 'all'; // Default to all
        if (type !== 'movies' && type !== 'tvshows') return next(new errors.BadRequestError('Invalid type'));
        const app = oblecto as Oblecto;
        const controller = app.seedboxController;
        if (device === 'all') {
            if (controller.seedBoxes.length === 0 && app.config.seedboxes.some(box => box.enabled))
                return next(new errors.ServiceUnavailableError('No seedboxes are loaded. Check Import Status for setup errors.'));
            void controller.discover(type);
        } else {
            const byIndex = /^(0|[1-9]\d*)$/.test(String(device)) ? controller.seedBoxes[Number(device)] : undefined;
            const seedbox = byIndex ?? controller.seedBoxes.find(box => box.name === device);
            if (!seedbox) {
                if (app.config.seedboxes.some(box => box.enabled && box.name === device)) {
                    const reason = controller.setupErrors.get(String(device)) ?? 'Check Import Status for setup errors.';
                    return next(new errors.ServiceUnavailableError(`Seedbox '${device}' is not loaded. ${reason}`));
                }
                return next(new errors.NotFoundError(`Seedbox '${device}' not found`));
            }
            void controller.discover(type, [seedbox]);
        }

        res.send({ success: true, message: `Import triggered for '${type}' from '${device}'` });
    });

    // GET /api/v1/system/info
    server.get('/api/v1/system/info', authMiddleWare.requiresAuth, (req: Request, res: Response) => {
        const info = {
            version: oblecto.version,
            platform: process.platform,
            arch: process.arch,
            uptime: process.uptime(),
            nodeVersion: process.version,
            memory: process.memoryUsage()
        };

        res.send(info);
    });

    // GET /api/v1/system/capabilities
    server.get('/api/v1/system/capabilities', authMiddleWare.requiresAuth, (req: Request, res: Response) => {
        res.send({
            // External programs found at startup; without them identification or playback is limited
            tools: oblecto.tools,
            movies: {
                identifiers: oblecto.movieIndexer.availableIdentifiers,
                updaters: oblecto.movieUpdater.availableUpdaters
            },
            tvshows: {
                seriesIdentifiers: oblecto.seriesIndexer.availableSeriesIdentifiers,
                episodeIdentifiers: oblecto.seriesIndexer.availableEpisodeIdentifiers,
                seriesUpdaters: oblecto.seriesUpdater.availableSeriesUpdaters,
                episodeUpdaters: oblecto.seriesUpdater.availableEpisodeUpdaters
            }
        });
    });
};
