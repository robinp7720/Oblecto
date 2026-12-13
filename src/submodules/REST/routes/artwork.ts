import type { Express, Response } from 'express';
import { resolve } from 'node:path';
import type Oblecto from '../../../lib/oblecto/index.js';
import type { ArtworkTarget } from '../../../lib/artwork/providers.js';
import { artworkPath } from '../../../lib/artwork/ArtworkUtils.js';
import { firstUpload } from '../../../lib/users/avatars.js';
import { Movie } from '../../../models/movie.js';
import { Series } from '../../../models/series.js';
import { Episode } from '../../../models/episode.js';
import { fileExists } from '../../utils.js';
import type { OblectoRequest } from '../index.js';
import errors from '../errors.js';
import auth from '../middleware/auth.js';
import upload from '../middleware/upload.js';
import { positiveId } from './helpers/input.js';

export default (server: Express, oblecto: Oblecto): void => {
    const manage = auth.requiresPermission('libraries.manage');
    function register(path: string, lookup: (id: number) => Promise<ArtworkTarget | null>): void {
        const target = async (req: OblectoRequest): Promise<ArtworkTarget> => {
            const result = await lookup(positiveId(req.params.id));
            if (!result) throw new errors.NotFoundError('Library item not found');
            return result;
        };

        // Plain image tags need public reads. Provider requests always require library management.
        server.get(path, async (req: OblectoRequest, res: Response) => {
            const item = await target(req);
            const pathFor = artworkPath(oblecto.artworkUtils, item);
            const size = req.query.size ?? (item.kind === 'fanart' ? 'large' : 'medium');
            const variant = pathFor(typeof size === 'string' ? size : undefined);
            if (await fileExists(variant)) return res.sendFile(resolve(variant));
            if (variant !== pathFor() && await fileExists(pathFor())) return res.sendFile(resolve(pathFor()));
            throw new errors.NotFoundError('Artwork not found');
        });

        server.put(path, manage, async (req: OblectoRequest, res, next) => {
            res.locals.target = await target(req);
            next();
        }, upload, async (req: OblectoRequest, res: Response) => {
            await oblecto.artwork.upload(res.locals.target as ArtworkTarget, firstUpload(req.files));
            res.send(['success']);
        });

        server.get(path + '/candidates', manage, async (req: OblectoRequest, res: Response) => {
            res.send(await oblecto.artwork.list(await target(req)));
        });

        server.post(path + '/select', manage, async (req: OblectoRequest, res: Response) => {
            const choice = req.body?.id;
            if (typeof choice !== 'string' || (choice !== 'automatic' && !/^[a-f0-9]{64}$/.test(choice)))
                throw new errors.BadRequestError('Choose a candidate ID or automatic');
            const result = await oblecto.artwork.select(await target(req), choice);
            if (result === 'missing') throw new errors.NotFoundError('No matching artwork is available');
            if (result === 'failed') throw new errors.BadGatewayError('Could not retrieve a usable image from the providers');
            res.send(['success']);
        });

        server.delete(path, manage, async (req: OblectoRequest, res: Response) => {
            await oblecto.artwork.remove(await target(req));
            res.send(['success']);
        });
    }

    for (const kind of ['poster', 'fanart'] as const) {
        register('/movie/:id/' + kind, async id => {
            const item = await Movie.findByPk(id);
            return item && {
                type: 'movie', item, kind
            };
        });
        register('/series/:id/' + kind, async id => {
            const item = await Series.findByPk(id);
            return item && {
                type: 'series', item, kind
            };
        });
    }
    register('/episode/:id/banner', async id => {
        const item = await Episode.findByPk(id);
        return item && {
            type: 'episode', item, kind: 'banner'
        };
    });
};
