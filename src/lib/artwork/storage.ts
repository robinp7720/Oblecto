import fs from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import type { Dependencies } from '../contracts.js';
import type { Candidate } from './providers.js';
import { policyFor, type ArtworkPolicy } from './languages.js';
import type { ArtworkKind } from './ArtworkUpload.js';

type Services = Dependencies<'queue', 'artwork'>;
type PathFor = (size?: string) => string;
export type Selection = { mode: 'legacy' | 'upload' } | (Pick<Candidate, 'id' | 'language' | 'provider'> & {
    mode: 'automatic' | 'selected';
    policy: ArtworkPolicy;
});

const writes = new Map<string, Promise<void>>();

// Serialise publication, removal and resizing for the same original only.
export async function withArtworkLock<T>(original: string, work: () => Promise<T>): Promise<T> {
    const previous = writes.get(original);
    const operation = Promise.resolve(previous).then(work);
    const tail = operation.then(() => {}, () => {});
    writes.set(original, tail);
    try { return await operation; }
    finally { if (writes.get(original) === tail) writes.delete(original); }
}

export async function currentArtwork(original: string): Promise<Selection | null> {
    const file = await fs.stat(original).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
    });
    if (!file) return null;
    try {
        const record = JSON.parse(await fs.readFile(original + '.json', 'utf8')) as Selection & { modified: number };
        // A replaced file or unrecognised sidecar must never authorise an automatic overwrite.
        if (record?.modified === file.mtimeMs) {
            if (record.mode === 'upload') return { mode: 'upload' };
            if ((record.mode === 'selected' || record.mode === 'automatic') && typeof record.id === 'string'
                && typeof record.provider === 'string' && Array.isArray(record.policy?.languages)) {
                const { mode, id, provider, language, policy } = record;
                return {
                    mode, id, provider, language, policy
                };
            }
        }
    } catch (error) {
        if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return { mode: 'legacy' };
}

export function needsDownload(current: Selection | null, policy: ArtworkPolicy): boolean {
    return !current || (current.mode === 'automatic' && JSON.stringify(current.policy) !== JSON.stringify(policy));
}

function variants(services: Services, kind: ArtworkKind, pathFor: PathFor): Array<{ from: string; to: string; width: number }> {
    return Object.entries(services.config.artwork[kind]).map(([size, width]) => ({
        from: pathFor(), to: pathFor(size), width
    }));
}

export async function collectArtwork(services: Services, kind: ArtworkKind, pathFor: PathFor): Promise<boolean> {
    const current = await currentArtwork(pathFor());
    if (!current) return true;
    for (const job of variants(services, kind, pathFor)) {
        const width = await sharp(job.to).metadata().then(meta => meta.width, () => undefined);
        if (width !== job.width) services.queue.pushJob('rescaleImage', job);
    }
    return needsDownload(current, policyFor(services.config.artwork));
}

export async function removeArtwork(services: Services, kind: ArtworkKind, pathFor: PathFor): Promise<void> {
    await withArtworkLock(pathFor(), async () => {
        for (const job of variants(services, kind, pathFor)) await fs.rm(job.to, { force: true });
        await fs.rm(pathFor(), { force: true });
        await fs.rm(pathFor() + '.json', { force: true });
    });
}

export async function publishArtwork(services: Services, kind: ArtworkKind, pathFor: PathFor, jpeg: Buffer, selection: Selection, background = false): Promise<boolean> {
    const original = pathFor();
    return withArtworkLock(original, async () => {
        // A manager may have uploaded or chosen an image while providers were responding.
        if (background) {
            const active = policyFor(services.config.artwork);
            if (needsDownload(selection, active) || !needsDownload(await currentArtwork(original), active)) return false;
        }
        const jobs = variants(services, kind, pathFor);
        const temporary = original + '.' + randomUUID();
        try {
            await fs.mkdir(dirname(original), { recursive: true });
            await fs.writeFile(temporary, jpeg);
            const { mtimeMs } = await fs.stat(temporary);
            await fs.writeFile(temporary + '.json', JSON.stringify({ ...selection, modified: mtimeMs }));
            for (const job of jobs) {
                await fs.mkdir(dirname(job.to), { recursive: true });
                await fs.rm(job.to, { force: true });
            }
            await fs.rename(temporary + '.json', original + '.json');
            await fs.rename(temporary, original);
            for (const job of jobs) services.queue.pushJob('rescaleImage', job);
            return true;
        } finally {
            await fs.rm(temporary, { force: true });
            await fs.rm(temporary + '.json', { force: true });
        }
    });
}
