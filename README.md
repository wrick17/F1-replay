# F1 Replay

F1 Replay is a React and Rsbuild app for browsing Formula 1 seasons and replaying archived timing, position, event, and optional car telemetry data.

Production replay data is a static schema v2 archive at `https://f1-archive.wrick17worker.workers.dev/catalog.json`. The read-only `workers/f1-archive` Worker serves it from the `f1-archive` R2 bucket. The browser does not build or upload archives.

GitHub Actions handles scheduled publishing. The legacy Cloudflare warmer's cron triggers are disabled; its read-only data remains available for rollback.

## Routes

- `/` shows one round of a season over its circuit. `/?year=2026&round=17` selects the round.
- `/:year/:round/:session` shows a session's results, tyres and lap times.
- `/:year/:round/:session/replay` opens the replay.
- `/replay` keeps old links working and resolves the latest archived replay.
- `/ops/cache` is the archive status page: catalog update time, the sessions of each season, missing replays, and a link to the authenticated GitHub publishing workflow.

Supported replay choices are `Qualifying`, `Sprint`, and `Race`. The publisher uses the exact OpenF1 `session_name`: a Sprint also has the generic `session_type` of Race. Sprint Qualifying is outside these three choices. Empty cancelled sessions and invalid legacy payloads are quarantined during import.

## Home and session pages

The home page shows one round at a time over the circuit's 2D map, with a strip of the season's rounds below. Without parameters it selects the latest replay. **Watch race** starts it, and each archived round in the strip has its own play button. Winners and standings are shown by default. **Hide results**, which the browser remembers, hides winners, qualifying times and standings on the home page, and results, tyres and lap times on the session page.

## Season and circuit data

The catalog says which sessions have replays. Schedules, podiums, standings and classifications are stored in `public/results/`, and the browser asks Jolpica only for what is missing there. Tyres and lap times come from the archive.

| Command | Writes | Run it |
|---|---|---|
| `bun run generate:results` | `public/results/` | after a season ends |
| `bun run generate:circuit-outlines` | `src/modules/home/data/circuitOutlines.json` | when a new circuit joins |
| `bun run generate:circuit-maps` | `public/circuits/maps/` | when a new circuit joins, after the outlines |
| `bun run generate:circuit-corners` | `src/modules/replay/data/circuitCorners.json` | when a circuit joins or changes; positions come from MultiViewer, names from the list in the script |

- The results command reads the years and circuits from `public/archive/catalog.json` and pauses about 3 seconds between Jolpica requests. Set `JOLPICA_DIR` to resume an interrupted run; use a fresh directory to refresh a running season.
- The outline command reads the public production archive, so a new circuit needs an archived race first.
- A map needs the circuit's surroundings bundle (`public/circuits/<key>.json`, see below), so build that before the outlines. Kuala Lumpur and Madring have no bundle and so no map.
- After adding a circuit, run the results command too, so upcoming rounds there find it.

The maps are drawn from OpenStreetMap data (ODbL); see `public/circuits/maps/LICENSE.md`. The pages use the self-hosted Saira font (OFL, `public/fonts/`).

## Development

```sh
bun install
bun run dev
```

The development server listens on `http://localhost:3001`.

Run the checks before a release:

```sh
bun run typecheck
bun run lint
bun run test
bash test/keep-schedules-active.sh
bun run build
```

`bun run test:visual` runs the optional Playwright visual checks. `bun run preview` serves the built `dist` directory locally.

Set `RSBUILD_ARCHIVE_URL` to use another archive root. Production defaults to `https://f1-archive.wrick17worker.workers.dev`.

## 3D replay

Replays remember the last selected 2D or 3D view, defaulting to 2D on a first visit. The button at the top right switches views without resetting playback; its label names the view it opens. Phones, tablets and small windows get the 2D view only, because 3D asks too much of their graphics chips; there the map stays at the top, with drivers and events in two tabs below it. In 3D, drag to orbit, right-drag to pan, scroll to zoom, and click a car or timing row to follow a driver from behind the car; a parked car is watched from in front of its garage. **Follow driver** in the playback bar does the same, and **Stop following** above the timing rows ends it. **Tour** flies along the lap and puts a sign at each corner with its number and, where it has a well-known one, its name; moving the camera ends it. Sepang and Madrid have no corner data, so their tours have no signs. Reset fits the circuit between the panels. Both views show each circuit the right way round, in the official map's orientation. Manual camera changes survive view switches. Telemetry and events are in the panel on the right. The 3D scene is freed after 30 seconds in 2D and returns with the same view. After a graphics failure, **Try 3D again** restarts it.

The world follows the recorded weather and race-local time at the replay cursor, including backward seeks. The sun and sky are oriented to true north, night races are floodlit, and rain wets the track and raises spray. Kerbs follow detected corners, with kerb colours and verges set per venue. Mapped surroundings use current OpenStreetMap features for every replay year, and mapped grandstands become seated stands with crowds. Ground, vegetation and buildings follow each venue's setting; missing building heights, façades, trees, parked cars and boats are estimated. Bridges have decks, while tunnels, ferry routes and planned roads are left out.

Every circuit uses the same renderer. Terrain is cut below intersecting road surfaces and meets the road edges and the pit garage platform.

Circuit elevation profiles are derived from archived location data and matched against the replay's ordered track layout. The terrain and pit lane follow the road height. Relief is drawn at true scale, without exaggeration; Suzuka has an open underpass with its recorded 6 m between the two roads. Source provenance and coverage are recorded in `src/modules/replay/data/circuitElevations.json`.

Both views share circuit map bundles served from `public/circuits/`. Building footprints, roads, parking, water, and vegetation areas are aligned to the archived circuit with a measured similarity fit. The loader validates coordinates and ordered track anchors before displaying a bundle. Cars interpolate recorded GPS using telemetry-informed motion. When GPS is missing, bounded estimates follow recorded lap timing and are clearly labelled; unsupported gaps retain the last known position. The position feed puts every car on one shared line and does not record where on the road it was, so 3D places cars on a computed racing line; their progress along the lap is as recorded. Cars are drawn apart so that they do not overlap; recorded positions, gaps and order in the panels are unchanged. Attribution and data licences accompany the bundles.

The 2D map uses SVG vectors; the 3D map uses terrain-conforming vector geometry, with detailed buildings nearby and simple blocks farther away. Camera limits keep exploration near the circuit, and fog softens the outer coverage boundary. No map provider requests occur during playback.

Surrounding terrain uses packaged Copernicus DEM GLO-30 samples. This is a surface model, so trees and buildings can affect its heights; city ground is corrected for buildings. Terrain is calibrated to the replay's elevation profile, with road clearance preserved. See `public/circuits/TERRAIN-LICENSE.txt` for source credit and terms.

Run `bun run generate:elevations` to rebuild profiles from the archive. It verifies source object hashes, caches downloads under `/tmp/f1-elevation-profiles`, and records any unsupported layouts as gaps instead of inventing elevations.

Run `bun run generate:surroundings --all` to rebuild the curated circuit bundles, or `bun run generate:surroundings --circuit 46` for Suzuka. This requires Python 3 and the `tiffcrop` command from libtiff. OSM and DEM downloads are cached under `/tmp/f1-circuit-surroundings`; generation depends on the public Overpass service being available. The bundles record alignment evidence and source attribution; mapped surroundings describe today's venue, not its historical layout.

Pit lanes have a speed-limit zone, team garages, pit boxes and pit stops with crews. Box positions come from `src/modules/replay/data/pitBoxes.json`, measured from recorded race stops; where measurements are missing, placement is procedural. Rebuild the file with `bun scripts/archive/build-pit-boxes.ts <directory>`, where the directory holds full race exports as JSON. Car headings ease through turns and snap correctly when seeking.

Cars use `public/models/f1-car.glb`, loaded only in 3D, with three levels of detail of about 25,000, 8,000 and 1,600 triangles. They are real size (5.6 m) close up and enlarged in the overview. Model and texture credits are in `public/models/CREDITS.md` and `public/textures/CREDITS.md`.

The renderer uses WebGPU when available and falls back to WebGL2. Plain HTTP LAN addresses use WebGL2; archive integrity checks also work there without the secure-context Web Crypto API. The 3D engine runs in a web worker, or on the page where the browser cannot draw from a worker. It starts loading when the 3D button is hovered, focused or pressed, while the 2D map and playback keep running, then fades from a matching top view. With reduced motion enabled, the switch is a plain fade. It stops drawing when idle or in 2D. The drawing buffer is capped at 5 million pixels, so 4K and 5K screens show an enlarged picture. When frames average below about 56 per second, resolution and then contact shading are reduced, and they return once there is room. On faster screens a smaller reduction keeps frames at the screen's own rate. Overlapping mapped buildings are drawn 0.4 m apart so their walls do not flicker.

## Archive format

The mutable `catalog.json` contains its schema version, publisher-owned `updatedAt`, and the available sessions. Every session points to an immutable manifest in `objects/<sha256>.json`.

The manifest points to immutable core data, position chunks, and optional car telemetry chunks. Object URLs contain the SHA-256 of the uncompressed JSON. R2 stores the bodies with gzip content encoding and long-lived immutable cache headers. The publisher reads each upload back and verifies it before publishing the manifest and catalog.

The first telemetry window is 60 seconds. Later windows are four minutes. Location chunks carry the nearest sample on either side for each driver so interpolation works at chunk boundaries. Car telemetry is optional; the catalog marks it `unavailable` when a valid car archive could not be built.

The catalog `updatedAt` records when the publisher formed a catalog for publication. It is not a timestamp from OpenF1 and does not claim that every optional dataset changed.

## Publishing

Use a dry run for local inspection:

```sh
bun run archive:publish -- --dry-run --out /tmp/f1-archive
```

The default run discovers ended sessions in the current UTC year. Pass `--years 2025,2026` to request explicit years.

Production publishing uses:

```sh
bun run archive:publish
```

It requires these environment variables:

- `S3_ACCESS_KEY_ID`
- `S3_SECRET_ACCESS_KEY`
- `S3_ENDPOINT`
- `S3_REGION`, optional and defaults to `auto`

The bucket name is fixed as `f1-archive`. Keep values in GitHub Actions secrets or local environment storage. Do not commit them. Publishing reads the canonical catalog through authenticated R2 access. It then reads the public catalog and stops before discovery if the public domain cannot serve it, because activation requires a verified public catalog read. A `--catalog` bootstrap skips that public check. Dry runs read the public catalog without credentials. An unavailable or invalid canonical catalog stops publishing; the checked-in snapshot is never an automatic fallback.

The workflow at `.github/workflows/archive.yml` checks the Jolpica calendar at 7 and 37 minutes past each hour. Qualifying and Sprint become eligible 90 minutes after their scheduled start; Race becomes eligible after 150 minutes. The workflow retries a missing exact `year/round/type` identity for 48 hours. It ignores Sprint Qualifying and Sprint Shootout, and the publisher still requires OpenF1 to report an actual `date_end` before it fetches a session.

The half-hour gate fails closed when the calendar or a required time is missing or malformed. A missing or malformed checked-in catalog snapshot triggers a publishing attempt for an eligible session, but does not count as a health result. These fast race-window runs attempt at most two current-year sessions.

A daily 03:17 UTC run bypasses the gate and attempts up to ten sessions across every year from 2023 through the current UTC year. Authenticated manual dispatch accepts a 1–10 attempt limit or a 100-session bulk run, plus an optional comma-separated year list; a blank year input selects every available year from 2023 onward. The explicit bulk option has a six-hour job limit; regular jobs retain a two-hour limit. Repeated bounded runs fill remaining history. The workflow commits `public/archive/catalog.json` only when the snapshot changes. GitHub schedules are best effort and may run late; these times are not an availability guarantee.

A separate daily 02:47 UTC check makes one empty `[CF-Pages-Skip]` commit after 30 days without a repository commit. This keeps GitHub's scheduled workflow enabled through the winter without running the publisher, writing to R2, or starting a Pages build.

The publisher uploads content-addressed core and chunk objects first, then the manifest, then `catalog.json`. Every object, including one already in R2, must pass two separate checks: authenticated R2 readback proves the stored bytes, and a public-domain read shows that the domain serves them to the publisher. Neither check substitutes for the other, and a catalog cannot point to an object that has not passed both. If the public catalog is unreadable or does not match after upload, the publisher restores the previous catalog and does not write the snapshot. Public reads retry HTTP 404, 429, and server errors but not 401 or 403. Their errors include the status and the `cf-ray`, `cf-mitigated`, `cf-cache-status`, `server`, and `content-type` headers for follow-up, never the response body. Bounded retries cover transient network, HTTP 429, and server errors, and OpenF1 calls are paced to at most 30 per minute.

On 2026-09-06, during a live F1 session, the unauthenticated OpenF1 request `GET /v1/sessions?year=2025` returned HTTP 401 with a temporary restriction on global and past-session access. That observation does not establish the same behavior for every year or endpoint. If OpenF1 returns 401 before a run adds anything, the publisher preserves the exact last good catalog and snapshot. Verified legacy backups remain the path for historical gaps.

## Migration and rollback

Legacy replay and car telemetry data must be inventoried and backed up before any in-place gzip rewrite:

```sh
bun scripts/archive/migrate-legacy.ts inventory --root /tmp/f1-archive-backup
bun scripts/archive/migrate-legacy.ts backup --root /tmp/f1-archive-backup
```

The backup records raw and gzip hashes and verifies gzip round trips. The guarded `apply` command refuses to run until the backup is complete, the remote inventory still matches, and the legacy Workers return read-only responses. It rewrites known objects with gzip metadata and verifies decoded remote hashes. It does not delete source data.

Import legacy backups into a dry-run archive before production:

```sh
bun run archive:publish -- --dry-run --out /tmp/f1-archive-import \
  --import-dir /tmp/f1-archive-backup --import-only
```

The import reads raw backup files first, accepts verified gzip fallbacks, skips existing `year/round/type` identities, and never modifies the backup directory. Unsupported session names, empty cancelled payloads, and invalid objects are skipped into an explicit quarantine report.

Keep the legacy replay and car telemetry Workers read-only during acceptance. A Pages rollback can restore the previous frontend, and that build can still read entries already present behind the legacy Workers. Its old upload attempts receive HTTP 405, so it cannot backfill a legacy cache miss. Archive rollback republishes the last good catalog snapshot; immutable content-addressed objects remain available. Do not delete the legacy D1 databases, R2 objects, or backups until both paths have passed production checks and the retention decision is explicit.

## Cost model

Normal replay reads go to static R2 data through the read-only `f1-archive` Worker. Each archive request is one Worker request and one R2 read. They do not execute the old warmer Worker or issue its repeated D1 probes. The publisher uploads only newly discovered immutable objects plus the small mutable catalog.

This design reduces Worker and D1 activity, but it does not promise zero cost or permanent free-tier operation. Worker requests, R2 storage, reads, writes, GitHub Actions time, and any retained legacy services still count against their current provider limits.

## Data sources

- [OpenF1](https://openf1.org/) supplies replay and car telemetry data.
- [Jolpica](https://api.jolpi.ca/ergast/f1/) supplies official rounds, schedules, results, and standings.
- [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors supply the circuit surroundings and maps (ODbL).
- Validated [MultiViewer circuit data](https://api.multiviewer.app/) supplies canonical geometry when the meeting provides the exact expected circuit URL. The publisher falls back to geometry derived from replay locations.
