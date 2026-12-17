import path from 'path';
import type { InferCreationAttributes } from 'sequelize';

import { File } from '../../../models/file.js';
import { Stream } from '../../../models/stream.js';
import FileExistsError from '../../errors/FileExistsError.js';

import type { FfprobeData } from 'fluent-ffmpeg';
import type { Dependencies } from '../../contracts.js';

type ServiceDependencies = Dependencies<'fileUpdateCollector'>;

type StreamMetadata = Record<string, unknown> & {
    disposition?: Record<string, number | null | undefined>;
    tags?: {
        language?: string;
        title?: string;
    };
    id?: string | number;
    index?: number | null;
    codec_name?: string | null;
};

type StreamRecord = Record<string, unknown> & {
    FileId: number;
    stream_id?: string | number | null;
    index?: number | null;
    codec_name?: string | null;
    tags_language?: string;
    tags_title?: string;
};

export default class FileIndexer {
    constructor(public oblecto: ServiceDependencies) {}

    async indexVideoFile(videoPath: string): Promise<File> {
        const parsedPath = path.parse(videoPath);

        const [file, fileInserted] = await File.findOrCreate({
            where: { path: videoPath },
            defaults: {
                host: 'local',
                name: parsedPath.name,
                directory: parsedPath.dir,
                extension: parsedPath.ext.replace('.', '')
            }
        });

        if (!fileInserted) {
            throw new FileExistsError(`${videoPath} is already in the file database`);
        }

        await this.oblecto.fileUpdateCollector.collectFile(file);

        return file;
    }
}

/** Persist the streams from the same probe that supplied the file metadata. */
export async function indexVideoFileStreams(file: File, metadata: FfprobeData): Promise<void> {
    for (const streamBaseRaw of metadata.streams) {
        const streamBase = streamBaseRaw as StreamMetadata;

        for (const key of Object.keys(streamBase)) {
            if (streamBase[key] === 'N/A' || streamBase[key] === 'unknown') {
                streamBase[key] = null;
            }
        }

        const disposition = streamBase.disposition ?? {};

        const stream: StreamRecord = {
            FileId: file.id,
            stream_id: streamBase.id ?? null,
            disposition_default: disposition.default ?? null,
            disposition_dub: disposition.dub ?? null,
            disposition_original: disposition.original ?? null,
            disposition_comment: disposition.comment ?? null,
            disposition_lyrics: disposition.lyrics ?? null,
            disposition_karaoke: disposition.karaoke ?? null,
            disposition_forced: disposition.forced ?? null,
            disposition_hearing_impaired: disposition.hearing_impaired ?? null,
            disposition_clean_effects: disposition.clean_effects ?? null,
            disposition_attached_pic: disposition.attached_pic ?? null,
            disposition_timed_thumbnails: disposition.timed_thumbnails ?? null,
            ...streamBase
        };

        if (streamBase.tags) {
            stream.tags_language = streamBase.tags.language;
            stream.tags_title = streamBase.tags.title;

            delete stream.tags;
        }

        delete stream.id;
        delete stream.disposition;

        delete stream.codec_long_name;
        delete stream.codec_tag;

        await Stream.findOrCreate({
            where: {
                FileId: stream.FileId,
                stream_id: stream.stream_id,
                index: stream.index,
                codec_name: stream.codec_name,
            },
            defaults: stream as unknown as InferCreationAttributes<Stream>
        });
    }
}
