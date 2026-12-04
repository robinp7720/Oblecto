import { QueryTypes, type Sequelize } from 'sequelize';

type StorageKind = 'movies' | 'series' | 'episodes';
type Category = 'movies' | 'episodes' | 'shared' | 'unmatched';

interface Usage {
    files: number;
    bytes: number;
    missingSize: number;
}

const localFile = "(f.host IS NULL OR f.host IN ('', 'local'))";
const usage = 'COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes, COUNT(*) - COUNT(size) AS missingSize';

// MySQL and MariaDB can return BIGINT and aggregate values as strings.
function numericUsage(row: Usage): Usage {
    return {
        files: Number(row.files),
        bytes: Number(row.bytes),
        missingSize: Number(row.missingSize)
    };
}

export async function storageOverview(db: Sequelize): Promise<(Usage & { category: Category })[]> {
    const rows = await db.query<Usage & { category: Category }>(`
        SELECT category, ${usage} FROM (
            SELECT f.size, CASE
                WHEN m.FileId IS NOT NULL AND e.FileId IS NOT NULL THEN 'shared'
                WHEN m.FileId IS NOT NULL THEN 'movies'
                WHEN e.FileId IS NOT NULL THEN 'episodes'
                ELSE 'unmatched' END AS category
            FROM Files f
            LEFT JOIN (SELECT DISTINCT FileId FROM MovieFiles) m ON m.FileId = f.id
            LEFT JOIN (SELECT DISTINCT FileId FROM EpisodeFiles) e ON e.FileId = f.id
            WHERE ${localFile}
        ) inventory GROUP BY category`, { type: QueryTypes.SELECT });
    return rows.map(row => ({ category: row.category, ...numericUsage(row) }));
}

interface StorageTitle extends Usage {
    id: number;
    title: string | null;
    seriesName?: string | null;
    season?: string;
    episode?: string;
}

const rankings = {
    movies: {
        columns: 'm.id, m.movieName AS title',
        joins: 'MovieFiles link JOIN Movies m ON m.id = link.MovieId',
        group: 'm.id, m.movieName',
        search: ['m.movieName']
    },
    series: {
        columns: 's.id, s.seriesName AS title',
        // A multi-episode file contributes its full size only once to this series.
        joins: `(SELECT DISTINCT e.SeriesId, ef.FileId FROM Episodes e
            JOIN EpisodeFiles ef ON ef.EpisodeId = e.id) link JOIN Series s ON s.id = link.SeriesId`,
        group: 's.id, s.seriesName',
        search: ['s.seriesName']
    },
    episodes: {
        columns: 'e.id, e.episodeName AS title, s.seriesName, e.airedSeason AS season, e.airedEpisodeNumber AS episode',
        joins: 'EpisodeFiles link JOIN Episodes e ON e.id = link.EpisodeId LEFT JOIN Series s ON s.id = e.SeriesId',
        group: 'e.id, e.episodeName, s.seriesName, e.airedSeason, e.airedEpisodeNumber',
        search: ['e.episodeName', 's.seriesName']
    }
};

export async function storageTitles(db: Sequelize, kind: StorageKind, offset: number, query: string, seriesId?: number): Promise<{ items: StorageTitle[]; nextOffset: number | null }> {
    const { columns, joins, group, search } = rankings[kind];
    const limit = 20;
    const matches = search.map(column => `INSTR(LOWER(${column}), LOWER(:query)) > 0`).join(' OR ');
    const rows = await db.query<StorageTitle>(`
        SELECT ${columns}, ${usage}
        FROM ${joins} JOIN Files f ON f.id = link.FileId
        WHERE ${localFile} ${query ? `AND (${matches})` : ''}
        ${seriesId === undefined ? '' : 'AND e.SeriesId = :seriesId'}
        GROUP BY ${group} ORDER BY bytes DESC, 1 ASC LIMIT :limit OFFSET :offset`,
    {
        type: QueryTypes.SELECT,
        replacements: {
            query, seriesId, limit: limit + 1, offset
        }
    });
    return {
        items: rows.slice(0, limit).map(row => ({ ...row, ...numericUsage(row) })),
        nextOffset: rows.length > limit ? offset + limit : null
    };
}
