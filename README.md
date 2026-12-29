[![npmjs](https://img.shields.io/npm/dw/oblecto.svg)](https://www.npmjs.com/package/oblecto)
[![CI](https://github.com/robinp7720/Oblecto/actions/workflows/ci.yml/badge.svg)](https://github.com/robinp7720/Oblecto/actions/workflows/ci.yml)
[![DeepSource](https://app.deepsource.com/gh/robinp7720/Oblecto.svg/?label=code+coverage&show_trend=true&token=HzJA1q_cYjpl2IVSVTB4Tgz6)](https://app.deepsource.com/gh/robinp7720/Oblecto/)
[![DeepSource](https://app.deepsource.com/gh/robinp7720/Oblecto.svg/?label=active+issues&show_trend=true&token=HzJA1q_cYjpl2IVSVTB4Tgz6)](https://app.deepsource.com/gh/robinp7720/Oblecto/)

![Oblecto logo](https://github.com/robinp7720/Oblecto/blob/master/images/logotype.png?raw=true)

# Oblecto

Oblecto is a self-hosted media server for the movies and TV shows you already own. It indexes your folders, fetches metadata and artwork, and streams to its own web app and to Jellyfin apps.

## Features

- Movie and TV libraries, identified and kept up to date in the background.
- Metadata and artwork from TMDb, TVDB and fanart.tv, with cast and crew, person pages and related titles. Oblecto ships with the project's API keys; you can use your own.
- Playback has separate Audio and Subtitles buttons. The settings gear opens Quality, Speed, Source, and Chapters one category at a time; technical track and file details remain inside their menus. Press C to toggle subtitles.
- Movie pages include trailers, regional age certifications, full crew, IMDb/TMDB links, viewing progress and estimated finish times. Expand Available files → Audio and subtitles for each version's languages, commentary and accessibility labels.
- Use the copy button under Available files to get a direct HTTP link to the original file for an external player. Embedded tracks and codecs are preserved; links expire after 30 minutes of inactivity by default.
- Series and episode banners use the same focused layout. Shows offer trailers, favourites and a private watchlist; saved-show filters are in TV Shows. Below the banner, viewing progress counts playable library episodes. Library managers can open **More series actions → Library tools** for episode matching, separate from the viewing page. This workspace matches TMDB episode IDs across different season orders, flags uncertain entries for review, and separates specials and future releases from absent regular episodes. Season menus can play the first unwatched episode or update your watch history after confirming the scope.
- Episode pages show remaining and estimated finish time, nearby episodes and a next-unwatched shortcut. Expand Chapters to play from a timestamp when chapter metadata exists. Full crew, regional series content ratings and external provider links sit below the banners.
- In Account → Language & playback, choose Episode spoilers to hide unwatched artwork and synopsis, optionally titles too. Reveal individual episodes temporarily when needed; watched episodes remain visible.
- Movie banners keep playback, trailers and the watchlist bookmark together. Open More (⋯) to start over, change watched state or save a favourite; genres and provider links are under About this movie, and technical badges are under Available files. Use the Movies library's Watchlist and Favourites filters to find saved titles. Movie favourites are shared with Jellyfin apps; watchlists stay separate from watched state.
- Movie and series genre filters match whole genre names in both native and Jellyfin libraries: selecting Comedy does not also select Dark Comedy.
- Home opens with your most recently played unfinished title, followed by next episodes and recent additions. Swipe the artwork or use the controls to browse up to five featured titles. Resume movies and episodes directly from the rows below.
- A web app with browsing, search, continue watching, a full player and remote control of other devices. Progress and library changes show up as they happen. Next-episode previews use the show-page card artwork and episode details, with a borderless credits indicator, a subtle countdown strip and small text actions. They appear at terminal credits or, when markers are unavailable, in the final 30 seconds; the end screen also offers the next episode. By default, after 90 minutes without interaction, the current episode finishes and “Are you still watching?” must be confirmed before autoplay continues. Mouse movement, touch, keyboard input and remote playback commands count as interaction; automatic episode changes do not. Disable this safeguard under Account → Preferences → “Ask if I’m still watching”.
- Direct play, and on-the-fly conversion to HLS with FFmpeg when a device needs it.
- A Jellyfin-compatible API on port 8096, so Jellyfin apps on phones, TVs and desktops can sign in, browse, keep favourites and play.
- Accounts with groups and permissions, per-user preferences and avatars, and an optional profile picker on the local network.
- Library managers can open **Settings → Storage usage** to compare indexed local storage by media type, find the largest movies and series, and select a series to inspect individual episodes.
- Personal viewing statistics and full session history, plus administrator library and playback-health dashboards. Per-folder title counts, indexed files, known storage and problem counts appear in Settings → Statistics and beside folders in Settings → Libraries; overlapping folders include the same files. Open Statistics from the account menu, or Settings → Statistics with `statistics.view`. Tracking begins after upgrade; see [metric definitions and retention](docs/API.md#statistics).
- A problem files page for anything that could not be identified or read, with retry.
- Optional [federation between Oblecto servers](docs/FEDERATION.md), with mutual pairing, library synchronization and remote playback, plus seedbox import.

Trailers and age certifications load from TMDB when a movie page opens and are cached for seven days. Failed refreshes keep the last successful data. Trailer players load only when opened. The certification region initially follows your browser's locale when it includes a country; choose another region under About this movie. The country is shown beside the classification, and a missing regional certification is shown as unavailable.

Planned for later releases: editing metadata by hand, subtitle files beside the video, automatic library scans, and music. See [PLAN.md](PLAN.md).

## Install

Oblecto needs Node.js 24 or newer, FFmpeg, and guessit (`python3-guessit` on Debian and Ubuntu, or `pip install guessit`).

### With npm

```sh
npm install -g oblecto
oblecto init            # writes /etc/oblecto/config.json with a random secret
oblecto adduser USERNAME - "Your Name" you@example.com Administrators
oblecto start
```

`oblecto adduser` asks for the password when you pass `-`. Then open `http://localhost:8080` and sign in. Add your library folders under Settings.

The sign-in form shows the current server below **Sign in**. To switch servers, choose **Change**, enter the full server URL and select **Save**. Switching servers clears the password field.

With SQLite, Oblecto uses the native `sqlite3` module when its binary is installed, and Node's built-in `node:sqlite` otherwise. The native module keeps the server responsive during long queries, which matters for large libraries. npm 12 skips the step that installs its binary, so to get it, allow that step:

```sh
npm install -g --allow-scripts=sqlite3 oblecto
```

The startup log says which one is in use. Installs from a checkout and the Docker image get the native module on their own.

To keep your data somewhere else, run `oblecto init --config-dir DIR` and set `OBLECTO_CONFIG_PATH=DIR/config.json` for every later command.

### As a service

`contrib/oblecto.service` runs Oblecto as its own user under systemd. The install steps are at the top of that file.

### With Docker

```sh
docker run -d --name oblecto \
  -p 8080:8080 -p 8096:8096 \
  -v oblecto-data:/etc/oblecto \
  -v /path/to/movies:/movies:ro \
  -v /path/to/shows:/shows:ro \
  ghcr.io/robinp7720/oblecto
docker exec -it oblecto oblecto adduser USERNAME - "Your Name" you@example.com Administrators
```

The first start writes a config into the `/etc/oblecto` volume. Everything Oblecto keeps lives there: config, SQLite database, artwork and logs.

Library browsing uses indexed queries and database-aggregated facets. Facets are cached per viewer and filter set for up to 30 seconds, with invalidation after relevant writes. Migration 0015 adds the supporting indexes; SQLite refreshes planner statistics after migration and runs bounded optimization at startup and hourly. The web app loads pages and playback on demand. Auto plays compatible originals directly when the browser reports enough bandwidth. When only the container or audio is incompatible, Auto can reuse prepared H.264 video in HLS. Otherwise playback starts at a low rendition and builds a buffer before switching up. Saved Original and fixed-quality choices are preserved. Compatible H.264 video can be copied while unsupported audio is converted to AAC. The web player allows up to 90 seconds for cold playback setup, cancels superseded requests and saves progress when you close it. External players using a copied URL keep the session active while the original file transfers. See [streaming diagnostics](docs/STREAMING.md#preparation-and-startup-latency) for preparation and startup measurements.

## Configuration

Oblecto reads `OBLECTO_CONFIG_PATH`, or `/etc/oblecto/config.json`. Anything the file leaves out takes its default from [`res/config.json`](res/config.json). Most settings can be changed in the web app under Settings.

| Setting | What it does |
|---|---|
| `server.port` | Web app and API port (8080) |
| `jellyfin.enabled`, `jellyfin.port`, `jellyfin.host` | The Jellyfin-compatible API (on, 8096, all interfaces) |
| `jellyfin.serverName`, `jellyfin.loginDisclaimer`, `jellyfin.customCss` | What Jellyfin apps call the server (Oblecto), text under their sign-in form, and extra CSS for the Jellyfin web client. Settings → Jellyfin apps in the web app edits these and the three above; administrators can also change the first three from a Jellyfin app's dashboard |
| `database` | `sqlite` with `storage` for the file, or `mariadb`/`mysql` with `host`, `username`, `password` and `database` |
| `database.migrateOnStart` | Update the database schema when Oblecto starts (on) |
| `movies.directories`, `tvshows.directories` | Library folders |
| `movies.movieIdentifiers`, `movies.movieUpdaters` | Ordered lists supporting `tmdb` |
| `tvshows.seriesIdentifiers`, `tvshows.episodeIdentifiers`, `tvshows.seriesUpdaters`, `tvshows.episodeUpdaters` | Ordered lists supporting `tmdb` and `tvdb`. Settings and startup checks reject unsupported provider names. |
| `themoviedb.key`, `tvdb.key`, `fanart.tv.key` | Metadata and artwork API keys (the project's, unless you set your own) |
| `authentication.secret` | Signs sign-ins; `oblecto init` generates it |
| `authentication.tokenLifetimeDays` | How long a web sign-in lasts (30) |
| `authentication.profilePicker`, `localPasswordlessLogin`, `allowPasswordlessLogin` | Sign-in without typing a username or password on the local network (all off) |
| `authentication.localSubnets`, `trustProxy` | What counts as the local network, and whether to trust `X-Forwarded-For` |
| `server.corsOrigins` | Other web origins allowed to call the APIs from a browser (none) |
| `logging` | Log `directory` (beside the config file), `level`, `maxSizeMB`, `maxFiles` |
| `indexer.runAtBoot`, `cleaner.runAtBoot` | Scan the libraries, or clean up missing files, at every start (off). Cleanup keeps catalog entries on permission and I/O errors. |
| `queue.concurrency` | How many background jobs (identifying, metadata, artwork) run at once (1) |
| `files.doHash`, `fileExtensions.video` | Hash files to find duplicates (on), and which extensions count as video |
| `ffmpeg.pathFFmpeg`, `ffmpeg.pathFFprobe` | FFmpeg and ffprobe to use, if not the ones on `PATH` |
| `streaming.trickplay`, `streaming.trickplayInterval`, `streaming.detectSegments` | Generate seek thumbnails (on), every 10 seconds (1–60); detect intro/credit segments (on). Existing libraries: Settings → Maintenance → Analyse playback |
| `streaming.encoderMode` | `segment` (default), `adaptive` for individual startup and seek segments followed by 12-second runs, or `window` for immediate sequential HLS. See [streaming](docs/STREAMING.md) |
| `streaming`, `transcoding` | Playback cache, encoder limits, GPU decoding, scaling, tone mapping and encoding; see [docs/STREAMING.md](docs/STREAMING.md) |
| `artwork.languages` | Ordered language codes for shared library images, default `["en"]` |
| `artwork.allowOtherLanguages` | Allow other languages after preferred and untagged images, default `false` |
| `assets`, `artwork` | Where artwork, avatars and seek thumbnails (`assets.trickplayLocation`) are stored, and the sizes artwork is scaled to |
| `federation`, `seedboxes` | Federation with other Oblecto servers ([docs/FEDERATION.md](docs/FEDERATION.md)) and seedbox imports |
| `web.enabled` | Serve the web app (on) |

Scans skip seedbox files already queued or downloading and avoid concurrent writes to the same destination. Failed transfers can be retried on the next scan.

If a seedbox import is missing, open **Settings → Seedboxes** and refresh **Import Status**. It shows the last 20 failures since server startup, including which seedbox and operation failed. To check the configured username and password, edit the seedbox and choose **Test connection**. Saving an enabled seedbox also checks the login and keeps the dialog open if it fails. Restart Oblecto after saving to apply the new credentials to imports.

Oblecto refuses to start without a config file or a signing secret, and says why. Startup awaits database migration, group initialization and playback cache preparation before opening the APIs. If required startup fails, acquired services and the database are closed.

On SIGINT or SIGTERM, Oblecto stops accepting requests and polling seedboxes, drains accepted background jobs (including their follow-up work), ends playback, and closes the database last. Cleanup continues if a service fails, and failures produce a nonzero exit. The shutdown deadline is 15 seconds; work still running at that deadline is interrupted. Requests arriving on existing HTTP connections during shutdown receive HTTP 503.

## Choosing artwork

In **Settings → Artwork**, enter preferred language codes in order. For example, `fr-CA, en` tries Canadian French, other French images, English, then untagged artwork. Oblecto compares language tags across providers. An untagged image may still contain text. The web app and Jellyfin share these images across accounts.

After changing languages or widths, run **Settings → Maintenance → Artwork** for movies or TV. This fills gaps, repairs resized copies and reconsiders automatic choices when the language settings change. If a replacement cannot be downloaded, the current image stays in place. Oblecto keeps a small `.jpg.json` file beside each new original to remember its source and selection mode. Include these files in backups.

For an individual title, open **More actions → Manage artwork** with library management permission. Choose a poster, backdrop or episode banner, filter by language, upload a file or remove the current image. Reveal hidden episode details first if you use spoiler protection. Choose **Use automatic selection** and apply it to replace a manual choice or an older image. Maintenance preserves uploads, manual choices and original files with no selection record.

## Groups and permissions

The first start creates two groups. **Administrators** may change settings, manage users and libraries, and run maintenance. **Users** may watch. Put people in groups on the Users settings page, or from the command line:

```sh
oblecto usergroup USERNAME Administrators
```

Oblecto will not delete or demote the last administrator.

## Command line

```
oblecto start | start-tui            Run the server, or with a terminal dashboard
oblecto init [--config-dir DIR]      Write a config, artwork folders and federation keys
oblecto init database | assets       Create just the database, or just the artwork folders
oblecto migrate [--status]           Update the database (also runs at start)
oblecto adduser USERNAME - NAME EMAIL [GROUP]
oblecto changepassword USERNAME
oblecto removepassword USERNAME
oblecto usergroup USERNAME GROUP
oblecto deluser USERNAME
```

## Upgrading

Back up your database, install the new version and start it. See [docs/UPGRADING.md](docs/UPGRADING.md) for what changes and what to check.

## Development

```sh
git clone --recurse-submodules https://github.com/robinp7720/Oblecto.git
cd Oblecto
npm ci
npm run build:web
OBLECTO_CONFIG_PATH=/path/to/dev-config.json npm run dev
npm run verify           # source lint, backend + test typecheck, and unit/integration tests
```

`npm run build` builds both web apps and the server into `dist/`. `npm run test:network` runs the tests that call the real metadata services. The Playwright suites run with `npm run test:player:ui` and `npm run test:playback:browser`.

Run `npm run benchmark:transcode` to [compare software transcoding modes](docs/STREAMING.md#fixed-quality-transcoding) with synthetic video. Add `-- --hdr` for a CPU-intensive 4K HDR source.

To run the web app from Vite's dev server against a local Oblecto, add its origin to `server.corsOrigins`.

Building a desktop client or handing implementation to another agent? Start with the [desktop client guide](docs/DESKTOP_CLIENTS.md), then use the [complete endpoint index](docs/API_ENDPOINTS.md) and [response models](docs/API_MODELS.md). They cover authentication, browsing, playback lifecycle, progress, remote control, examples and an acceptance checklist.

API references: [REST](docs/API.md), [realtime](docs/REALTIME_API.md), [streaming](docs/STREAMING.md), [federation](docs/FEDERATION.md), and [Jellyfin compatibility](docs/JELLYFIN.md).

## Security

See [SECURITY.md](SECURITY.md) for what Oblecto protects, what it leaves public on purpose, and how to report a problem.

## License

AGPL-3.0-or-later. The bundled Jellyfin web client is GPL-2.0, from [jellyfin-web](https://github.com/jellyfin/jellyfin-web).

## Powered by

<img src="https://www.themoviedb.org/assets/2/v4/logos/v2/blue_square_2-d537fb228cf3ded904ef09b136fe3fec72548ebc1fea3fbbd1ad9e36364db38b.svg" height="150" title="TMDb API">&emsp;
<img src="https://www.thetvdb.com/images/attribution/logo2.png" height="150" title="tvdb API">
