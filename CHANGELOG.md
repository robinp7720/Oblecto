# Changelog

## Unreleased

### Web Home

- Panorama brings full-width artwork and manual navigation for up to five featured library titles. Swipe or choose a dot to switch titles. On desktop, arrows are available as well.
- Movie and episode cards show playback controls, progress and remaining time when known. Two landscape cards fit side by side on phones. Search opens from the magnifying glass on small screens.

### Streaming reliability

- iPad and iPhone playback now prefers native HLS. If a transcoded Auto stream fails or stalls, the player retries once from the same position at up to 480p.
- Fixed a playback error in Safari when resuming transcoded video near a segment boundary. Widescreen transcodes now fit within 1920×1080 and the HLS playlist reports their actual dimensions.
- Copied H.264 streams trim packets at keyframe boundaries. HLS avoids extra segments for audio padding or late subtitles and budgets for AAC and transport overhead on slow links.
- Playback setup tolerates cold probes. Changing sources cancels obsolete requests. Forced-only subtitles respect the selected language and a browser blocking autoplay no longer triggers a conversion.
- Closing the player saves the last position. Ended playback releases its session after a short replay period. Progress writes follow receipt order and changing tracks without a position keeps the latest reported time.
- Single long downloads keep their sessions active. Abandoned segment requests release encoder capacity. Federated playback cancels blocked transfers and keeps long timelines on the origin.
- Jellyfin clients can disable stream copy during decoder recovery. A new [two-viewer benchmark](docs/STREAMING.md#concurrent-playback) measures playback through a seek, quality switch and bandwidth drop.

### Sign-in

- The web sign-in page now has larger fields, a show-password button and a coral **Sign in** button with a progress indicator. The current server appears below the form. Choose **Change** to edit the address.

### Artwork

- Set shared language preferences in Settings → Artwork. Automatic selection checks preferred languages across providers, then untagged images. Other languages are opt-in.
- Library managers can preview, filter, choose, upload and remove posters, backdrops and episode banners from the title’s More actions menu. Series backdrops now support uploads.
- Artwork maintenance respects manual choices and older originals, refreshes automatic choices after language changes and repairs resized copies. The original remains available while new copies are generated.

### Library cleanup, browsing and imports

- The web app uses original-resolution artwork for Home, movie, series and episode backdrops so they stay sharper on large displays.
- Settings → Storage usage charts indexed local file sizes and ranks series, episodes and movies. Select a series to see which episodes use the most space.

- Cleanup keeps catalog entries when a file check fails because of permissions or a storage error.
- Movie and series browse pages count each matching title once and include titles with missing sort values in both directions.
- The seedbox settings dialog checks the login before saving an enabled seedbox. A rejected username or password appears in the dialog and can be corrected there. **Test connection** checks existing credentials on demand. Startup login failures are also visible beside the configured seedbox.
- Settings → Seedboxes shows the 20 most recent import errors, including connection failures and unreadable remote directories. Refresh Import Status to see failures that occurred while the page was closed.
- Seedbox imports queue indexing after the transfer finishes and the file reaches its destination. Failed transfers remain eligible for retry.
- Web search preserves punctuation in movie, series and episode titles, including slashes, question marks and number signs.

### Backend contracts and service boundaries

- Queue job names and payloads are checked together for handlers and producers, including seedbox imports. Duplicate registrations and unknown jobs fail immediately; accepted-job draining and maintenance tracking are preserved.
- Playback now separates preparation, segment encoding/hardware fallback, and asset delivery from session management. Indexers, updaters, collectors, cleaners, artwork and analysis accept the service/configuration ports they use instead of the application container.
- TVDB responses pass through a typed adapter that validates entity IDs and lists, normalizes numeric strings and ignores malformed optional fields. FFprobe primary-stream selection compares numeric-string durations numerically.
- Native request bodies must be objects. Browse mode rejects malformed numeric and string filters and malformed cursor payloads; movie/series set membership requires a positive integer `setId`. Missing episodes return an empty file list. Valid response formats and legacy pagination remain compatible.
- `npm run typecheck` now covers backend, unit, network, startup and browser test TypeScript. Shared typed route fixtures replace duplicate mocks; regression coverage includes invalid provider/API inputs, library settings permissions and persistence, queue contracts and software fallback after hardware failure.

### Playback preparation refactor

- Extracted probing, metadata reuse, keyframe scans and plan preparation from `PlaybackService` into `MediaPreparation`, with explicit scheduling, cancellation, configuration and persistence dependencies. Playback APIs, stored metadata format and delivery behavior are preserved.
- Added isolated preparation tests for probe sharing/retry, viewer cancellation during shared scans, remux fallback/retry, shutdown cancellation of active and queued analysis, and source changes during analysis. Existing real FFmpeg coverage checks delivery, persisted reuse and queue priority through the service adapter.

### Shared library queries

- Movie and series browse queries, facet caching, typed credits and related-title ranking live in `src/lib/library/`. REST routes handle request/response conversion, and Jellyfin uses shared watch predicates, credits and related titles without importing REST helpers.
- Native genre filters now match whole names in JSON and legacy comma-separated metadata, consistently with Jellyfin. Regression coverage checks literal wildcard characters, filtered facets and pagination, viewer isolation, completion thresholds and grouped credit roles. Native any-episode and Jellyfin whole-series watched semantics are preserved.

### Backend lifecycle

- Server startup is awaited, including database preparation, group seeding and playback cache preparation; required startup failures release acquired services. HTTP listener errors reject startup instead of throwing from a callback. Optional Jellyfin, federation and seedbox startup errors remain logged without preventing the native API from starting.
- Shutdown stops request intake and seedbox polling, drains accepted jobs and their descendants, and closes playback and connections before persistence and the database. Cleanup failures are collected while remaining services still close. Concurrent shutdown calls share one cleanup operation. The existing 15-second process shutdown deadline still applies.
- Seedbox shutdown waits for discovery and transfers and closes FTP/SFTP listing connections. Regression checks cover occupied ports, partial startup, concurrent startup/shutdown, cleanup failures, and job draining; the TUI smoke test now requires natural process exit.

Upgrading from 1.0? The database updates itself at start (migrations 0006 to 0017). If you use federation, upgrade both servers together: synchronization now needs metadata protocol 2 on each end. See [docs/UPGRADING.md](docs/UPGRADING.md).

### New

- Playback controls now have separate Audio and Subtitles menus. The settings gear shows a compact list of Quality, Speed, Source, and Chapters, opening one category at a time while keeping technical details inside each menu.

- The series name beneath an episode title links to its series page with the episode's season selected.
- Per-library folder statistics in Settings → Statistics and Settings → Libraries: distinct title counts, indexed local files, known storage, missing sizes and problem files. Library managers can read folder inventory without viewing-history access. Nested folders include descendants; overlapping totals are not additive.

- Desktop-client API documentation with a complete native endpoint index, response models, HTTP examples, playback lifecycle, realtime integration and an implementation checklist.
- Series and episode pages now use focused banners. Series add private favourites/watchlists with TV-library filters, trailers, regional ratings, library viewing progress and season watch actions. Episode matching lives in a separate Library tools workspace restricted to library managers; exact TMDB IDs handle anime season-order differences, with uncertain matches, specials and future releases separated from absent episodes.
- Episode pages add favourites, remaining/finish time, a nearby-season navigator, and chapter playback when file chapters exist. Both page types expose full crew and IMDb/TMDB/TVDB links.
- Account preferences can hide unwatched artwork and synopsis, optionally titles too, with temporary per-episode reveals. The preference also protects episode cards, adjacent previews, catalogue titles and chapter names.
- Movie pages have favourites and private watchlists, with matching library filters. Movie favourites share their existing storage with Jellyfin apps; migration 0013 adds watchlists.
- On-demand trailers and regional age certifications from TMDB, cached for seven days and preserved when refreshes fail. Movie pages also include full crew by department, IMDb/TMDB links, viewing progress, estimated finish times, and expanded audio/subtitle details for each file version.
- Next-episode offers use episode-card artwork and details with a borderless credits indicator, small text actions and a subtle countdown strip. Cards appear at terminal credits, or the final 30 seconds without markers, replacing the legacy 90% threshold. A default-on account preference asks “Are you still watching?” before autoplay continues after 90 minutes without interaction.
- Personal viewing statistics and a permission-controlled server dashboard with full session history, active watch time, distinct-coverage completions, repeat plays, library totals and playback-health charts. Native and Jellyfin clients share collection; migration 0012 stores history and operational summaries. The statistics page groups key metrics and tables into responsive panels, with chart scales, playback-method bars and expandable measurement notes.

- Chapters in Playback settings and on the seek bar, thumbnail previews while scrubbing, and skip buttons for intros, credits, recaps and previews. Local files are analysed after indexing; existing libraries can use Settings → Maintenance → Analyse playback. Chapter titles provide segments, and FFmpeg with chromaprint also detects shared episode intros and credits. Jellyfin apps receive chapters, thumbnails and segment ranges too.
- Per-file manual segment correction through the API. `streaming.trickplay`, `streaming.trickplayInterval`, `streaming.detectSegments` and `assets.trickplayLocation` configure analysis; migration 0010 stores its results.

- Cast and crew for movies, series and episodes, from TMDb. People have their own page with biography and photo, and libraries can be filtered by person and role.
- Movie and series pages suggest related titles from your library; episode pages show the previous and next episode and where they sit in the season. Series have fanart.
- Audience scores say which service they came from.
- The web app updates on its own when titles are added or their metadata or artwork changes, and when progress is saved on another device or in a Jellyfin app.
- The web app’s Home page leads with what you were watching and now includes the Popular Movies and Top Rated Series rows from Discover. Existing Discover bookmarks open Home. The player plays the next episode with a countdown, and settings save the same way throughout.
- Jellyfin apps browse with correct paging, sorting and filters, and see real metadata: genres, provider links, taglines, cast and crew, and season and episode counts. Collections, person and genre pages, similar titles and recommendations work.
- Favourites in Jellyfin apps, kept per user, for movies, series, seasons, episodes, people and collections.
- Jellyfin apps save their audio and subtitle preferences as your Oblecto preferences, and keep their display settings per user and app.
- A Jellyfin app's dashboard shows and saves the server name, hardware encoder, sign-in text and custom CSS (new `jellyfin.serverName`, `jellyfin.loginDisclaimer` and `jellyfin.customCss`); so does the new Settings → Jellyfin apps page.
- Watched state, progress and favourites are pushed to open Jellyfin apps, and their sockets stay connected. Oblecto reports Jellyfin API version 12.1.0.
- Federation pairs servers with a one-time invitation, synchronizes catalogs as consistent snapshots every fifteen minutes (`federation.syncIntervalMs`), and has an administration page and API. See [docs/FEDERATION.md](docs/FEDERATION.md).

### Performance

- Set `streaming.encoderMode` to `adaptive` to encode the first segment independently and batch consecutive requests. Quality switches and seeks cancel stale work. The queue prioritizes viewers running low on buffered video.
- Auto can copy compatible H.264 into HLS using prepared keyframes when only the container or audio needs changing. The web player switches to adaptive encoding on failures or sustained slow downloads.
- The server checks hardware encoding with a test frame. CUDA transcodes can use CUDA or OpenCL GPU tone mapping for ten-bit PQ video, with software fallback.

- The [fixed-quality transcoding benchmark](docs/STREAMING.md#fixed-quality-transcoding) measures first-segment latency, sustained speed and FFmpeg CPU time in segment and window modes. It uses synthetic SDR or HDR video and leaves server settings unchanged.
- Auto can play compatible originals directly when the browser reports enough bandwidth. Adaptive playback waits for a buffer before switching up. More conservative peak estimates and aligned segment timestamps reduce stalls and duplicate requests during quality changes.
- HDR downscaling now happens before software tone mapping when subtitles do not need burning. Configured NVIDIA and VAAPI devices can decode and scale video. VAAPI can also tone-map ten-bit PQ input. Server status shows the encoder used after fallback.
- The playback benchmark accepts `--trace` to correlate stalls with media requests. A new [HDR benchmark](docs/STREAMING.md#testing-hdr-downscaling) compares two resize orders on synthetic 4K video. Window mode remains opt-in.
- Playback defaults to Auto for unset preferences, starts at a low rendition, adds 240p, bounds browser buffering and overlaps encoding ahead with downloads. Compatible video is copied while unsupported audio converts to AAC; bitrate ceilings no longer force unnecessary video encoding.
- Opt-in `streaming.encoderMode: "window"` produces sequential two-second HLS segments in bounded 12-second runs. Completed segments are served during production; producers and staging are cancelled and awaited on seeks/revisions/stop. Concurrent cache admission respects its budget.
- Migration 0017 persists versioned probe/keyframe preparation for reuse after restart. Diagnostics add track operations, queue/generation time, buffered seconds and rebuffer duration. A temporary-fixture Chromium benchmark compares an archived baseline and both encoder modes under controlled network limits; window mode remains opt-in pending release performance acceptance.

- Migration 0015 adds browse-order, episode-series, tracking and reverse file-link indexes without changing existing rows. SQLite refreshes planner statistics after migration and uses bounded optimization at startup and hourly.
- Library facets aggregate distinct genre/year pairs in SQL and share a bounded cache scoped to database, viewer and filters, with catalogue/user-state invalidation after writes and transaction commits.
- Remux sessions share cached keyframe timelines across sessions and revisions; changed files are rescanned and one cancelled viewer does not interrupt another's scan.
- Web pages and the player load on demand. Remote play remains available before the player is loaded, and idle devices keep reporting their state.
- Playback diagnostics include preparation stages, first media delivery and browser time to first playback. Startup timing now includes preparation and ignores HEAD and failed media requests.

### Fixed

- **Retry** now starts the requested file after a failed first playback attempt or source change and keeps the requested position.
- File indexing and retries use one FFprobe result for metadata and streams. A partial failure stays visible in Problem files.
- Overlapping seedbox scans skip queued and active transfers. Failed transfers become eligible again.
- TVDB episode matching refreshes a cached list when an episode is missing. Listings expire after 15 minutes and the cache holds up to 128 series.
- Settings and startup checks reject unknown movie, series and episode providers before loading the indexers or updaters.

- The player's next-episode action and autoplay now follow numeric season and episode order, fixing jumps from episode 1 to 10, skipped episodes after 9, and incorrect season transitions.
- Moving the mouse over the player reveals the progress bar and controls, and keeps them visible until the cursor is idle.

- Legacy MySQL/MariaDB upgrades recover from the 64-index limit caused by older Sequelize alter-syncs. Migration 0016 removes only numbered exact copies of provider-ID indexes, retaining the original unique constraints and every row.

- Copy stream URL now returns a direct HTTP link to the original file, including MKV/HEVC and surround audio, instead of negotiating HLS using browser defaults. Session creation accepts `forceDirect: true` for external players.

- Media identification preserves useful metadata when later providers return missing or invalid values. TVDB episode matching no longer treats absent names or incomplete numbering as a match.
- FTP seedbox imports honor the configured port and close transfer connections after success or failure.

- Playback scheduling releases capacity when a task throws before returning a promise, and waits for queued work to finish when settling. Background job names no longer collide with inherited object properties, and workers no longer allocate unused timeout timers.

- Navigating between Home, TV Shows, Movies and detail pages preserves the outgoing page's spacing during its fade, avoiding sudden shifts and resizes.

- Movie banners use a focused layout with playback, trailers, a watchlist bookmark and a More menu. Progress appears once beneath the actions; genres, audience ratings and provider links are in About this movie, and technical badges are with Available files.

- The mobile account menu opens as a wide panel just below its avatar, with scrolling constrained to the available viewport.

- Shelf navigation uses centered SVG arrows; shared play icons use explicit alignment without text-baseline spacing.

- Search people results scroll horizontally with shelf navigation. Movie and episode cards share a subdued play control that appears on hover or keyboard focus, with a small corner control on touch screens.

- Mobile playback controls are centered on the video in portrait and landscape, independently of the header and seek bar heights.

- Native movie and series set lists, details and title memberships now hide private sets that are not shared with the signed-in user. Creation keeps new sets accessible to their creator, and no longer reveals an existing unshared private set with the same name. Migration 0011 adds series-set user sharing.
- Invalid set creation requests return HTTP 400 instead of hanging; names and optional descriptions are validated too.

- Every page of a Jellyfin listing after the first came back wrong.
- jellyfin-web and other apps built on the Jellyfin SDK could not open the socket, and opening a series in them failed.
- A metadata refresh no longer blanks values the provider left out, and a failed cast or crew lookup no longer throws away the rest of the update.
- Federation keeps the previous catalog when a synchronization is interrupted, and removes files the other server no longer shares.
- Next Up (`GET /episodes/next`) works on SQLite; it answered 501 there. On MariaDB and MySQL it no longer skips past episode 99 of a season or season 99 of a series, and it lists the series you watched most recently first.

## 1.0.1

### Fixed

- A global npm install could not open its SQLite database, because npm 12 skips the install step of the native sqlite3 package. Oblecto now falls back to Node's built-in `node:sqlite` when sqlite3's binary is missing; `npm install -g --allow-scripts=sqlite3 oblecto` keeps the native module.
- `oblecto adduser` straight after `oblecto init` failed with "no such table: Groups". User commands now update the database first.
- A busy port crashed the server. The Jellyfin API now logs it and Oblecto keeps running; for the main port Oblecto stops and says which port is taken.

## 1.0.0

Upgrading from 0.3? Read [docs/UPGRADING.md](docs/UPGRADING.md) first: everyone signs in again, you promote an administrator, and a few defaults changed.

### New

- Accounts with groups and permissions, and self-service profile, password, avatar and playback preferences.
- A profile picker and password-less sign-in on the local network, both off by default.
- Library browsing with filters, sorting and paging; a rebuilt player with track selection, speed, hotkeys and remote control.
- A problem files page that says why a file could not be identified or read, and retries the step that failed.
- Database migrations. The schema updates itself at start, or with `oblecto migrate`.
- The Jellyfin API keeps played state, continue watching and password changes, and its tokens survive restarts.
- `oblecto init --config-dir`, prompted passwords in the CLI, and a systemd unit in `contrib/`.
- A Docker image that runs as an unprivileged user with its data in a volume.
- Rotating log files beside the config file, configured under `logging`.

### Security

- The Jellyfin API on port 8096 required no sign-in for anything but streams, listed every user with their administrator flag, and answered as user 1 to every client. It now requires a session and only shows the signed-in user's data.
- Oblecto no longer reads `res/config.json` from the working directory, which made Docker and source installs run with the sample's placeholder signing secret. It refuses to start without a real one.
- Sign-in tokens expire and end with a password change or account deletion.
- Failed sign-ins are throttled.
- Other websites can no longer call the APIs from a user's browser.
- Uploads are limited to 25 MB and accepted only after the permission check.
- Access tokens are no longer written to the log.
- `config.json` and the federation key are created owner-only.

### Fixed

- Artwork uploads failed for every poster, fanart and episode image.
- A TVDB metadata refresh could write one episode's data into an unrelated episode.
- `oblecto init database` failed on a new database with "duplicate column name".
- The web app returned 404 when Oblecto was started from any directory but the checkout.
- Searches treated `%` and `_` as wildcards, and on SQLite matched nothing when they contained them.
- SSH seedboxes connected without the configured username.
- Latest items hung for most library views, and the latest and resume rows of Jellyfin apps pointed at the wrong route.
- The file clean-up removed a whole library when its network share had not mounted yet.
- `oblecto start` skipped the graceful shutdown on SIGTERM; a missing guessit, federation key or busy Jellyfin port stopped the server.
- Settings that nothing read are gone, and the at-boot scan and clean-up settings now work.

### For developers

- CI runs lint, a typecheck, the unit and browser suites, the startup smoke tests and a package check on every push, and publishes to npm from version tags.
- Tests that call live metadata services moved to `npm run test:network`.
