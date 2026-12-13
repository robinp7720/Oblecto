import type { IConfig } from '../../interfaces/config.js';

export type ArtworkPolicy = Pick<IConfig['artwork'], 'languages' | 'allowOtherLanguages'>;

// ICU maps both ISO 639-2 codes ("eng", "ger") and regional tags to the
// language codes used by the image providers, without a second language table.
export function artworkLanguage(value: unknown): string | null {
    if (typeof value !== 'string' || !/^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(value) || value.length > 35) return null;
    try {
        const locale = new Intl.Locale(value);
        return locale.language && locale.language !== 'zxx' ? locale.baseName : null;
    } catch { return null; }
}

export function policyFor(config: ArtworkPolicy): ArtworkPolicy {
    return {
        languages: (config.languages ?? ['en']).map(artworkLanguage).filter((tag): tag is string => tag !== null),
        allowOtherLanguages: config.allowOtherLanguages === true
    };
}

export function languageRank(language: string | null, policy: ArtworkPolicy): number {
    const neutral = policy.languages.length * 2;
    if (language === null) return neutral;
    const exact = policy.languages.indexOf(language);
    if (exact >= 0) return exact * 2;
    const related = policy.languages.findIndex(tag => tag.split('-')[0] === language.split('-')[0]);
    if (related >= 0) return related * 2 + 1;
    return policy.allowOtherLanguages ? neutral + 1 : Infinity;
}
