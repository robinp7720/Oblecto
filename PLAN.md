# Oblecto roadmap

Status of the feature tracks this file used to plan in detail, as of 13 December 2026 (after 1.0.1). Pick open work from "Next".

## Done

| Track | Where it lives |
|---|---|
| Shared artwork languages, provider selection, uploads and maintenance | `src/lib/artwork/`, [artwork management](docs/API.md#artwork-management) |
| Typed job names/payloads and runtime registration guards, including seedbox imports | `src/lib/queue/jobs.ts`, queue runtime/type contract tests |
| Playback encoding/hardware fallback and asset delivery separated from session management | `src/lib/playback/SegmentEncoder.ts`, `AssetDelivery.ts` |
| Narrow service/configuration dependencies and validated TVDB responses | `src/lib/contracts.ts`, `src/lib/common/TvdbAdapter.ts` |
| Typed native request boundaries and full backend/test typechecking; library settings HTTP contracts | `src/submodules/REST/`, `tests/mocha/backendBoundaries.spec.ts`, `librarySettings.spec.ts`, `tsconfig.json` |
| Playback preparation separated from session management, with explicit scheduler/lifetime/storage dependencies | `src/lib/playback/MediaPreparation.ts`, `tests/mocha/mediaPreparation.spec.ts` |
| Shared library queries, typed credits, related titles and watch predicates; whole-genre filtering across native and Jellyfin APIs | `src/lib/library/`, `src/lib/common/genres.ts`, library contract tests |
| Awaited startup, partial-startup rollback, ordered shutdown and background job draining | `src/lib/oblecto/ServiceLifecycle.ts`, `src/lib/queue/`, startup smoke tests |
| Adaptive playback defaults/240p, audio-only conversion, delivery overlap, bounded sequential HLS (opt-in), persistent preparation and constrained-network benchmark | `src/lib/playback/`, migration 0017, [streaming](docs/STREAMING.md) |
| Browse indexes and facet aggregation/cache, shared playback preparation and complete startup diagnostics, deferred web routes/player | `src/lib/library/facets.ts`, `src/lib/playback/`, migration 0015 |
| Indexed local storage charts and per-title rankings with series drilldown | `src/lib/statistics/storage.ts`, [API](docs/API.md#storage-usage) |
| Viewing history, personal/admin statistics, server and per-folder library totals in statistics/library settings, and playback-health charts | `src/lib/statistics/`, `Oblecto-Web/src/views/StatisticsView.vue`, [API](docs/API.md#statistics) |
| Library browsing: filters, sorting, cursor pagination, URL state | `src/submodules/REST/routes/helpers/browse.ts`, `Oblecto-Web/src/views/LibraryView.vue` |
| Focused TV detail pages: manager-only episode matching workspace, scoped season actions, library viewing progress, spoilers, chapters, crew and provider links | `src/lib/series/SeriesExtras.ts`, `Oblecto-Web/src/components/details/` |
| Movie/series favourites and private watchlists, episode favourites, and saved-list library filters | `src/lib/users/`, `src/submodules/REST/routes/movies.ts`, `Oblecto-Web/src/components/details/MovieSaveButtons.vue` |
| Movie trailers, regional certifications, full crew, provider links, progress/finish time and per-version track details | `src/lib/movies/MovieExtras.ts`, `Oblecto-Web/src/components/pages/MovieInfo.vue` |
| Focused movie banners with compact actions, a More menu and secondary information below the hero | `Oblecto-Web/src/components/details/MediaDetailHero.vue`, `Oblecto-Web/src/components/details/MovieActionsMenu.vue` |
| Playback analysis: chapters, seek thumbnails, intro/credit detection and skip controls | `src/lib/analysis/`, `Oblecto-Web/src/components/player/` |
| Player: volume, audio and subtitle tracks, speed, hotkeys, seek bar, next-episode cards and inactivity confirmation | `Oblecto-Web/src/components/player/`, `Oblecto-Web/src/playback/` |
| Panorama Home with manual featured-title navigation and responsive resume rows | `Oblecto-Web/src/views/HomeView.vue`, `Oblecto-Web/src/components/media/` |
| Continue watching | `/movies/watching`, `/episodes/watching`, Jellyfin `/Items/Resume` |
| Sets: private visibility on every native read, validated creation, creator access | `src/lib/sets/visibility.ts`, `src/submodules/REST/routes/sets.ts`, `tests/mocha/sets.spec.ts` |
| Accounts: profile, password, avatar, preferences; groups and permissions | `src/submodules/REST/routes/v1/account.ts`, `src/lib/auth/permissions.ts` |
| Problem files: why a file failed, retry, ignore | `src/lib/indexers/files/problems.ts`, `/files/problematic` |
| Cast, crew and person pages; related titles; episode context | `src/lib/updaters/common/CreditSync.ts`, `src/submodules/REST/routes/people.ts`, `routes/helpers/` |
| Live library and progress updates in the web app | `indexer` and `media:progress` events, `src/lib/realtime/` |
| Loading, empty and error states with retry | `Oblecto-Web/src/components/media/HomeLoadState.vue`, `Oblecto-Web/src/views/LibraryView.vue` |
| Web app state in Pinia (Vuex is gone) | `Oblecto-Web/src/stores/` |
| CI: lint, typecheck, tests, build, browser suites | `.github/workflows/ci.yml`, `npm run verify` |
| Jellyfin API: browsing, real metadata, collections, people, genres, favourites, settings, branding, sessions, played state, resume | `src/lib/embyEmulation/`, [docs/JELLYFIN.md](docs/JELLYFIN.md) |
| Federation: mutual pairing, catalog snapshots, administration | `src/lib/federation/`, [docs/FEDERATION.md](docs/FEDERATION.md) |

## Next

- **HDR transcoding.** Validate [early resizing](docs/STREAMING.md#testing-hdr-downscaling) and GPU paths on representative HDR displays and drivers. Check highlights, motion, subtitle rendering and sustained speed during simultaneous playback.
- **Sequential playback rollout.** [Fixed-quality trials](docs/STREAMING.md#fixed-quality-transcoding) show the largest benefit for long intervals between keyframes on 4K HDR input. Validate the new `adaptive` mode on representative media and clients. Measure startup, stalls, wasted work after switches and queue delays for other viewers. Keep sequential modes opt-in until [performance acceptance](docs/STREAMING.md#performance-acceptance) passes.

- **Favourites for other media in the native app.** Movie, series and episode favourites and movie/series watchlists are available. Seasons, people and collections still need native favourite controls.
- **Editing metadata by hand, and bulk actions.** Only artwork can be replaced today.
- **Subtitle files beside the video.** Indexing only picks up video extensions (`fileExtensions.video`), so `.srt`, `.ass` and `.vtt` sidecars are ignored and only embedded subtitles play. No subtitle search or download.
- **Keeping libraries current on their own.** There is no file watcher or scheduled scan; scans run on demand or at boot (`indexer.runAtBoot`).
- **Per-library access and parental controls.** Groups grant actions, not visibility of libraries or ratings.
- **Playlists and downloads.** Not implemented.
- **Music.** Undecided. The Jellyfin audio routes answer 404 and the artist routes return empty lists.
- **Tests.** Extend behavior coverage for user, group and system operations beyond existing permission checks. Live provider tests remain opt-in and depend on current upstream metadata; they are typechecked by default. Investigate intermittent WebKit playback recovery after aborted segment requests, reproduced on backend `83876c3` as well as the refactor (see [streaming validation](docs/STREAMING.md#browser-regression-limitation-7-november-2026)).
- **Web UI.** Only six of 74 components use i18n, and English is the only locale.
- **Jellyfin.** QuickConnect, device and session lists, remote control of Jellyfin apps, creating and deleting users, library folder management, and creating collections and playlists. See `src/lib/embyEmulation/PLAN.md` for the full list.

## Change log

- 2026-12-29 Corrected HLS packet boundaries, final segments and low-rate budgets. Updated session cancellation, progress, federation, Jellyfin retry negotiation and web playback recovery. Added regression tests and a [two-viewer comparison](docs/STREAMING.md#concurrent-playback). Sequential production remains opt-in.

- 2026-12-22 Added adaptive HLS production, prepared Auto video copy with player recovery, GPU tone mapping and device checks, cancellation of stale prefetch and priority for low buffers.

- 2026-12-22 Compared software transcoding modes at fixed resolution and added a reproducible [transcoding benchmark](docs/STREAMING.md#fixed-quality-transcoding).

- 2026-12-18 Improved Auto direct playback and adaptive switching, aligned segment timestamps, moved HDR resizing earlier and added GPU decoding, scaling and VAAPI tone mapping with fallback diagnostics.

- 2026-12-13 Added language-aware artwork retrieval and management for movies, series and episodes.

- 2026-11-07: Completed typed queues, playback encoding/delivery extraction, narrowed domain dependencies, validated provider/request boundaries, and typechecking across backend tests. Added library-settings HTTP and malformed-input regression coverage.

- 2026-11-07: Added current per-folder local inventory to Statistics and Library settings, with distinct title counts, known storage, missing sizes and problem counts.

- 2026-10-23: Improved adaptive quality, audio-only conversion, encoding/delivery overlap and cache fairness; added opt-in sequential HLS windows, persistent playback preparation, diagnostics and constrained-network acceptance tooling.
