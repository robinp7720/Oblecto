# Jellyfin compatibility

Oblecto answers the Jellyfin API on port 8096 (`jellyfin.port`), so Jellyfin apps can sign in, browse and play. This page lists what each part of that API does.

For a new native Oblecto desktop client, start with [DESKTOP_CLIENTS.md](DESKTOP_CLIENTS.md) and the [native API](API.md) on port 8080. This compatibility surface uses its own token format, ID scheme, DTOs and tick-based playback times. Its reported Jellyfin version is not a promise that every Jellyfin feature is implemented; the coverage tables below distinguish working routes from stubs.

## Service lifecycle

The compatibility listener starts explicitly after shared services are initialized. A Jellyfin port conflict is logged and leaves the native API available. During shutdown, new requests on existing HTTP connections receive 503 with `{ "code": 503, "message": "Server is shutting down" }`; sockets are disconnected and pending authentication cannot admit new sessions. Playback and active responses finish or are cancelled before the database closes, within the process's 15-second shutdown deadline.

## Client connection contract

An existing Jellyfin client can discover public server information with `GET /System/Info/Public`, then sign in with `POST /Users/AuthenticateByName` and JSON `{ "Username": "alice", "Pw": "password" }`. Identify the app/device in the header:

```http
X-Emby-Authorization: MediaBrowser Client="My Desktop", Device="Laptop", DeviceId="persistent-device-id", Version="1.0"
```

The response contains `User`, `SessionInfo`, `AccessToken`, and `ServerId`. Subsequent calls can use `X-Emby-Token: <AccessToken>` or the MediaBrowser header's `Token="..."` attribute. Media integrations may also use `api_key`/`ApiKey` query tokens. A native Oblecto login JWT cannot substitute for this token. Paths are lowercased by the compatibility server; query values retain their case. Authentication errors may be plain text, so do not assume all failures are JSON.

Use IDs returned by the server. Ordinary item IDs are 32 hex characters with a type prefix: `1` movie, `2` series, `3` episode, `4` season, `5` person, `6` movie collection, `7` genre, `f` user. Library views use `movies`, `shows`, `collections`. These are not native numeric IDs. Playback/stream source IDs have their own roles; carry returned `MediaSourceId` and `PlaySessionId` through playback requests/reports rather than guessing them. Playback timestamps use ticks (10,000,000 per second).

Browse through `/Items` or `/Users/:userid/Items`, negotiate through `/Items/:mediaid/PlaybackInfo`, and use returned media URLs. Report start, progress and stop through `/Sessions/Playing`, `/Sessions/Playing/Progress`, and `/Sessions/Playing/Stopped`. The compatibility server delegates delivery to Oblecto's playback engine and keeps URLs on its own server. The shared engine can copy compatible H.264 video while converting audio to AAC, applies bitrate ceilings without unnecessary video encoding, and offers opt-in sequential HLS production through `streaming.encoderMode` (`adaptive` starts with a single segment and `window` starts with a batch). Existing API endpoint shapes and media tokens are unchanged. See [streaming](STREAMING.md) for configuration and acceptance. Its `/socket` uses the Jellyfin/Primus protocol, not the native Socket.IO events. See the [compatibility route implementations](../src/lib/embyEmulation/ServerAPI/routes) for the implemented subset when integrating an existing Jellyfin SDK.

For decoder recovery, send `EnableDirectPlay: false`, `EnableDirectStream: false` and `AllowVideoStreamCopy: false` in PlaybackInfo. These flags apply on first negotiation and when reusing a `PlaySessionId`. Set `AllowAudioStreamCopy: false` to require AAC conversion for a selected audio track. Omitting `StartTimeTicks` on an existing session retains its latest position. Fully encoded HLS URLs carry both copy flags set to false so the bundled web client can stop retrying. Keep the URL query intact.

Item metadata refresh uses the shared typed queue, dispatching movie, series and episode updates with their corresponding model payloads. Item DTO image tags are explicitly typed; response fields, refresh permissions and the 204 response remain unchanged.

Library watch predicates, credits and related-title ranking are shared with the native API through `src/lib/library/`; Jellyfin keeps its own request parsing, item IDs and response formatting. Genre filters match whole names in JSON arrays and legacy comma-separated storage, with `%` and `_` treated literally. Movie and episode completion uses progress of at least 0.9. A played series requires at least one episode and every episode finished; an unplayed series has at least one unfinished episode. Empty series match neither. Resumable means at least one episode has progress strictly between 0 and 0.9. The native series browse filter retains its different meaning: `watched` requires any finished episode, and `unwatched` means no episode has positive progress.

## Signing in and access

- Every endpoint needs a signed-in session except discovery (`/System/Info/Public`, `/System/Ping`), sign-in (`/Users/AuthenticateByName`, `/Users/Public`), branding, localisation, the web client and item images.
- A session only ever sees its own user: user ids in paths, `UserId` parameters and bodies are replaced with the signed-in user's.
- Access tokens survive restarts and stop working when the user's password changes or the account is deleted. Signing out revokes the token until the next restart; changing the password revokes all of them.
- Failed sign-ins are throttled, as on the web app.
- Oblecto reports Jellyfin API version 12.1.0 and a server id derived from its signing secret.

**Status Legend:**
- ✅ **Implemented**: Contains logic (database access, processing) and likely works.
- ⚠️ **Mocked**: Returns hardcoded static data to satisfy clients.
- 🚧 **Stubbed**: Returns empty lists, default objects, or success codes (204) to prevent client errors, but has no logic.
- ❌ **Not Implemented**: Explicit 501 Not Implemented or completely missing.

## Summary

The core playback and browsing functionality is largely **Implemented**. Clients can log in, browse libraries (Movies, Shows, Episodes), and stream media (Direct & Transcoded).
Peripheral features like LiveTV, Music, Channels, and Plugin management are mostly **Stubbed** or **Mocked** to ensure the UI loads without errors.

---

## Detailed Breakdown

### System & Configuration
| Endpoint | Status | Notes |
|----------|--------|-------|
| `GET /system/info/public` | ✅ Implemented | This server's id, name, version and the address the client used |
| `GET /system/info` | ✅ Implemented | As above, with operating system and architecture |
| `GET /system/info/storage` | ⚠️ Mocked | Returns static storage paths |
| `GET /system/endpoint` | ⚠️ Mocked | Returns generic endpoint info |
| `GET`/`POST /system/configuration` | ✅ Implemented | Server name from `jellyfin.serverName`; resume thresholds match Oblecto's. Saving needs the settings permission; only the server name is kept |
| `GET`/`POST /system/configuration/encoding` | ✅ Implemented | Hardware encoder from `transcoding.*` (NVENC or VAAPI). Saving needs the settings permission |
| `GET`/`POST /system/configuration/branding`, `GET /branding/configuration`, `/branding/css` | ✅ Implemented | Sign-in disclaimer and custom CSS from `jellyfin.loginDisclaimer` and `jellyfin.customCss` |
| `GET /system/configuration/metadata` | ⚠️ Mocked | |
| `GET /system/configuration/xbmcmetadata` | ⚠️ Mocked | |
| `GET /localization/options` | ⚠️ Mocked | English only |
| `GET /localization/cultures` | ⚠️ Mocked | en-US only |
| `GET /localization/countries` | ⚠️ Mocked | US only |
| `GET /web/configurationpages` | ⚠️ Mocked | |
| `GET /config.json` | ⚠️ Mocked | |

### Users & Auth
| Endpoint | Status | Notes |
|----------|--------|-------|
| `GET /users` | ✅ Implemented | Signed-in users only |
| `POST /users/authenticatebyname` | ✅ Implemented | Password, or password-less on the local network where allowed; 401 on failure, 429 when throttled |
| `GET /users/:userid`, `/users/me` | ✅ Implemented | Always the signed-in user |
| `GET /users/:userid/views` | ✅ Implemented | Same views as `/userviews` |
| `GET /users/:userid/policy` | ✅ Implemented | Administrator when the user's group may change settings |
| `POST /users/:userid/password` | ✅ Implemented | Changing your own password; resetting one is 501 |
| `POST /users/configuration`, `/users/:userid/configuration` | ✅ Implemented | Audio and subtitle languages, subtitle mode and next-episode autoplay, saved as the user's Oblecto preferences |
| `GET`/`POST /displaypreferences/:id` | ✅ Implemented | Home sections, sort orders, views and skip lengths, kept per user and app |
| `POST /sessions/logout` | ✅ Implemented | Revokes the token |
| `POST /users/new`, `DELETE /users/:id` | ❌ Not Implemented | Manage users in the web app |
| `GET /auth/providers` | 🚧 Stubbed | Returns empty list |
| `GET /auth/passwordresetproviders` | 🚧 Stubbed | Returns empty list |
| `GET /quickconnect/enabled` | ⚠️ Mocked | Returns false |
| `POST /quickconnect/enabled` | ⚠️ Mocked | Returns false |
| `GET /quickconnect/*` | ❌ Not Implemented | 501s |

### Items & Library (Browsing)
| Endpoint | Status | Notes |
|----------|--------|-------|
| `GET /items`, `/users/:userid/items` | ✅ Implemented | The browsing endpoint: types, parents (library views, series, seasons, collections), search, sort orders, watched, resumable and favourite filters, genres, people, years, ids, paging. Items carry the user's watch state and favourites |
| `GET /items/:mediaid`, `/users/:userid/items/:mediaid` | ✅ Implemented | Movies, series, seasons, episodes, collections, people and genres, with genres, provider ids, tagline, rating, cast and crew, and season and episode counts |
| `GET /items/:mediaid/similar`, `/movies/:id/similar`, `/shows/:id/similar` | ✅ Implemented | Ranked by shared collections, people and genres |
| `GET /movies/recommendations` | ✅ Implemented | Titles like the ones the user watched last |
| `GET /items/:mediaid/ancestors`, `/items/:mediaid/collections` | ✅ Implemented | |
| `GET /items/counts`, `/items/filters`, `/items/filters2` | ✅ Implemented | |
| `GET /persons`, `/persons/:name` | ✅ Implemented | Everyone credited in the library, with biography, dates and photo |
| `GET /genres`, `/genres/:name` | ✅ Implemented | The genres Oblecto stores for movies and series |
| `GET /users/:userid/items/latest` | ✅ Implemented | Recently added, for any library view |
| `GET /users/:userid/items/resume` | ✅ Implemented | Started, unfinished movies and episodes |
| `POST`/`DELETE /userplayeditems/:itemid` | ✅ Implemented | Marks a movie, episode, season or whole series watched or unwatched |
| `POST`/`DELETE /userfavoriteitems/:itemid` | ✅ Implemented | Favourite movies, series, seasons, episodes, people and collections, per user |
| `GET /useritems/:itemid/userdata` | ✅ Implemented | The user's progress and whether it is a favourite |
| `POST /useritems/:itemid/rating` | ❌ Not Implemented | 501: Oblecto has no ratings |
| `POST /items/:itemid/refresh` | ✅ Implemented | Queues a metadata update; needs the libraries permission |
| `POST /library/refresh` | ✅ Implemented | Starts a library scan; needs the libraries permission |
| `GET /shows/nextup` | ✅ Implemented | Logic for tracking progress |
| `GET /shows/:seriesid/seasons` | ✅ Implemented | |
| `GET /shows/:seriesid/episodes` | ✅ Implemented | |
| `GET /items/:mediaid/images`, `/items/:mediaid/images/:type` | ✅ Implemented | Posters, fanart, episode stills, person photos and collection artwork |
| `GET /search/hints` | ✅ Implemented | Search logic implemented |
| `GET /userviews` | ✅ Implemented | Movies, Shows and Collections (the movie sets the user may see) |

### Media Playback & Streaming
| Endpoint | Status | Notes |
|----------|--------|-------|
| `POST /items/:mediaid/playbackinfo` | ✅ Implemented | Resolves file/stream info |
| `GET /videos/:itemid/stream` | ✅ Implemented | Direct/Transcode stream logic |
| `GET /videos/:itemid/master.m3u8` | ✅ Implemented | HLS logic |
| `GET /hls/:sessionid/segment/:id` | ✅ Implemented | HLS segment serving |
| `Chapters`, `Trickplay`, media source `HasSegments` | ✅ Implemented | Derived from local-file playback analysis |
| `GET /videos/:itemid/trickplay/:width/:index.jpg` | ✅ Implemented | Authenticated JPEG sheet; honors `MediaSourceId` |
| `GET /videos/:itemid/trickplay/:width/tiles.m3u8` | ✅ Implemented | HLS image playlist of thumbnail sheets |
| `GET /mediasegments/:itemid` | ✅ Implemented | Intro/Outro/Recap/Preview ranges in ticks; accepts media source IDs and `includeSegmentTypes` |
| `POST /sessions/playing` | ✅ Implemented | Updates session state |
| `POST /sessions/playing/progress` | ✅ Implemented | Updates watch history/progress |
| `POST /sessions/playing/stopped` | ✅ Implemented | Cleans up session |
| `POST /sessions/capabilities/full` | 🚧 Stubbed | 204 |
| `/socket` | ✅ Implemented | Keep-alive, and watch state, progress and favourite changes pushed to the user's apps (`UserDataChanged`) |

### Live TV & Channels
| Endpoint | Status | Notes |
|----------|--------|-------|
| `GET /channels` | 🚧 Stubbed | Returns empty list |
| `GET /livetv/*` | 🚧 Stubbed | Most return empty lists/objects or 404 |
| `GET /livetv/programs` | 🚧 Stubbed | Empty list |

### Music & Artists
| Endpoint | Status | Notes |
|----------|--------|-------|
| `GET /artists` | 🚧 Stubbed | Empty list |
| `GET /musicgenres` | 🚧 Stubbed | Empty list |
| `GET /albums/*` | 🚧 Stubbed | Empty list |
| `GET /songs/*` | 🚧 Stubbed | Empty list |

### Plugins & Packages
| Endpoint | Status | Notes |
|----------|--------|-------|
| `GET /plugins` | 🚧 Stubbed | Empty list |
| `GET /packages` | 🚧 Stubbed | Empty list |
| `GET /repositories` | 🚧 Stubbed | Empty list |

### Other Stubbed Areas
- **Activity log**: empty; Oblecto keeps none
- **Music**: not supported; audio streams answer 404
- **Devices**: `/devices` (Empty)
- **ScheduledTasks**: Most return 404 or empty.
- **Environment**: Directory browsers return empty.
- **SyncPlay**: All endpoints stubbed with 204/404.
- **Trailers**: Empty lists.
- **Playlists**: Empty lists.

## Missing Critical Features
- **User Management**: Creating and deleting users (501); use the web app or the command line.
- **Ratings**: 501 until Oblecto supports them.
- **Library Management**: Adding/Removing paths (partially stubbed, no logic).
- **Transcoding Options**: Only the hardware encoder is configurable from a Jellyfin dashboard.
- **Remote Access**: Not implemented.
- **Dashboard**: The server name, hardware encoder and branding pages work; most other pages show defaults.

Collection visibility uses the same public-or-shared rule as the native REST API. New movie sets created through the native API are shared with their creator, so private sets remain visible to that user in Jellyfin apps.

## Viewing statistics

Jellyfin start/progress/stop reports feed Oblecto's viewing history, including clients that report
outside a managed stream. A client-scoped `PlaySessionId` associates both paths with one viewing;
stream lease identifiers remain separate. Reports without it use an in-memory per-item fallback.
Jellyfin viewing time and coverage are conservative estimates from position and pause state; unavailable
buffering telemetry remains unknown. `Failed` on a stop report records a client failure. Statistics
appear in the Oblecto web app, not in a new Jellyfin endpoint; Jellyfin's existing watched-state and
`PlayCount` compatibility fields retain their existing meaning.
