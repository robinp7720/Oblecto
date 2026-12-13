import fs from 'fs/promises';
import { publishArtwork } from './storage.js';
import sharp from 'sharp';
import type { UploadedFile } from 'express-fileupload';
import type { Dependencies } from '../contracts.js';

type ServiceDependencies = Dependencies<'queue', 'artwork'>;

export type ArtworkKind = 'poster' | 'fanart' | 'banner';

// Accepted height / width, so a poster is not stretched into a backdrop slot or the other way round.
type Shape = { min: number; max: number; expected: string };

const PORTRAIT: Shape = {
    min: 1,
    max: 2,
    expected: 'portrait, like 2:3'
};

const LANDSCAPE: Shape = {
    min: 0.4,
    max: 0.8,
    expected: 'landscape, like 16:9'
};

const SHAPES: Record<ArtworkKind, Shape> = {
    poster: PORTRAIT,
    fanart: LANDSCAPE,
    banner: LANDSCAPE
};

export class ArtworkUploadError extends Error {
    // Picked up by the REST error handler
    constructor(message: string, public statusCode: number) {
        super(message);
        this.name = 'ArtworkUploadError';
    }
}

export async function encodeArtwork(source: string | Buffer, kind: ArtworkKind): Promise<Buffer> {
    try {
        const image = sharp(source, { limitInputPixels: 60_000_000 });
        const meta = await image.metadata();
        const rotated = (meta.orientation ?? 1) >= 5;
        const ratio = rotated ? meta.width / meta.height : meta.height / meta.width;
        const shape = SHAPES[kind];
        if (ratio < shape.min || ratio > shape.max)
            throw new ArtworkUploadError(`The image should be ${shape.expected}`, 422);
        return await image.rotate().jpeg({ quality: 90 }).toBuffer();
    } catch (error) {
        if (error instanceof ArtworkUploadError) throw error;
        throw new ArtworkUploadError('File is not an image', 422);
    }
}

export async function saveArtwork(
    oblecto: ServiceDependencies,
    upload: UploadedFile | undefined,
    kind: ArtworkKind,
    pathFor: (size?: string) => string
): Promise<void> {
    if (!upload) throw new ArtworkUploadError('Image file is missing', 400);

    try {
        const jpeg = await encodeArtwork(upload.tempFilePath || upload.data, kind);
        await publishArtwork(oblecto, kind, pathFor, jpeg, { mode: 'upload' });
    } finally {
        if (upload.tempFilePath) await fs.rm(upload.tempFilePath, { force: true });
    }
}
