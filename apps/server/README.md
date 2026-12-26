# Sim server (phase 5)

An authoritative Node WebSocket server. Each room runs one `SimCore` (`src/host.js`, the same code as the in-browser hosts) at 30 Hz. The browser connects to it with `RemoteHost` (`src/remote-host.js`), which implements the same SimHost interface as `LocalHost` and `WorkerHost`.

## Run locally

```sh
npm ci
npm run server                      # builds dist-server/server.mjs and listens on ws://localhost:8787
npm start                           # vite dev server in another terminal
# open http://localhost:5173/fields/?host=remote&server=ws://localhost:8787
```

Options: `node dist-server/server.mjs --port 8787 --field-hz 30 --lockstep --verbose`. `PORT` in the environment also sets the port.

- `--lockstep`: each tick is driven by a client `tick` message instead of the server clock. Runs are reproducible; `test/server.test.mjs` uses it from Node (`RemoteHost.tick`). It is test-only: the browser page is frame-driven in remote mode and never sends `tick`, so a page against a lockstep server stays on the restart frame.
- `--field-hz N`: `0` disables field encoding entirely (tests). Any other value is ignored — cadence is the room setting **fieldSkip** (admin panel; 0 = every tick, N = every N+1 ticks). Default CLI value stays 30 so encoding is on.
- `--field-tol N`: kept for CLI compatibility; keyframes ignore it (encoded lossless).
- `--grace-s N`: how long a disconnected client's boats, and an empty room, are kept for it to come back (default 10; 0 = remove at once). See Reconnect.
- `GET http://localhost:8787/`: JSON status (rooms, clients, ticks, last tick ms).

Rooms: `?room=name` on the server URL (`server=ws://localhost:8787/?room=race1`). The first client's map size, simRes and scenario (its `?scenario_selector`) create the room. Later clients join the same Sim as it is: joining or reloading never restarts the room or sends settings (see Room state). The room is dropped when its last client leaves.

## Landing page and the persistent room (sailzone.app)

One Node process serves everything on one port (`PORT`):

    npm run serve:app   # build:app + build:server, then node dist-server/server.mjs --static dist-app

| URL | What |
| --- | --- |
| `/` | landing page (`apps/landing/index.html`): SailZone logo, the room list from `/api/rooms` (refreshed every 5 s), a **Join room** button, a per-room frame-time graph from `/api/perf` (last ~180 s), and the current room TOML config under each graph (editable with Commit / Reset after Login when `ADMIN_SECRET` is set; **editable by anyone, no Login, when it is unset**) |
| `/play/?room=europe-1` | the game. `npm run build:app` builds it with `VITE_SIM_HOST=remote VITE_SIM_SERVER_URL=same-origin`, so it connects to `ws(s)://<same host>/ws?room=…` (wss on https) with no `?host=`/`?server=` params |
| `/api/rooms` | `[{ "id": "europe-1", "players": N, "config": "<toml>", "admin": true, "adminOpen": false }]`, CORS `*` — `config` is the current room admin TOML (`src/room-config.js`); null before the sim exists; `admin` is true when writes are possible; `adminOpen` is true when `ADMIN_SECRET` is unset (open editing: anyone may write, no token). A page on another origin (e.g. GitHub Pages) can read it; the landing page takes `?api=https://sailzone.app` |
| `PUT`/`POST` `/api/rooms/:id/config` | apply room TOML (same as in-game Commit). Requires `Authorization: Bearer <ADMIN_SECRET>` when that env is set; **no auth when it is unset (open editing)**. Body: raw TOML (`text/plain`) or JSON `{ "toml": "…" }`. Broadcasts `{ type: "event", ev: { type: "room", room } }` to connected clients |
| `/api/replays` | the last three finished races in this server process (RAM only, all rooms, newest first): `[{ "id", "room", "startedAt", "endedAt", "durationS", "ticks", "players": [names], "buildVersion", "endReason", "seed", "bytes" (record JSON size) }]` (`apps/server/replays.js`, docs/replay-determinism.md) |
| `/api/replays/:id` | one recorded race: SimCore start options, tick-stamped command log, held-input changes, state hash every 30 ticks, final hash, room TOML, seed and finish results; 404 when it has dropped out of the last three |
| WS `{ type: "auth", id, secret }` | in-game admin login (also `init.adminSecret`). Room-wide commands (`ROOM_COMMANDS`: `config`, `restart`, wind, sim settings, gusts, …) are refused with `admin login required` until the client logs in with `ADMIN_SECRET`. **When it is unset, editing is open: every client may send them** (`admin.open: true`; the Room settings panel shows Apply / Reset without Login / Logout). Boat, chat, field/flow/perf and plot messages are not gated. `welcome.admin` / the auth result carry `{ gate, enabled, authed, open }`; with a secret the game's Room settings panel is read-only until login and has Login / Logout (secret shared with the landing page in localStorage `sailzone.adminSecret`). `startServer({ adminGate: false })` turns the gate off (tests) |
| `/api/perf` | `{ rooms: [{ id, players, sampleHz, windowS, endAt, times, latestMs }] }` — last ~180 s of per-tick `frameMs` (physics + field encode) per room; full buffer each response; CORS `*`. Persistent rooms keep appending while empty; non-persistent rooms that pause while empty keep history but append nothing. |
| `/api/status` | the old status JSON (rooms, clients, tick cost; also `frameMs`) |
| `/api/version` | `{ "commit", "sha"?, "url"? }` from `dist-app/version.json` (baked by `build:app`; `url` is the GitHub commit page) |
| `/healthz` | `{ "ok": true }` |
| WebSocket | any path, `?room=` picks the room |

- **Fixed rooms:** `--rooms europe-1` (default; `ROOMS` env, comma-separated) are created at startup with their sim and never dropped. The clock runs from startup and keeps running when the last client leaves, so physics and `/api/perf` stay live; the next join finds the already-running world. Other room names are refused (close 1008); a connection without `?room=` joins the first fixed room. `--open-rooms` restores on-demand rooms (dropped `--grace-s` after they empty). `startServer()` defaults to open rooms, as the tests expect.
- **`players`** counts connected WebSocket clients, spectators included. Boats parked for a reconnect grace period do not count.
- **`--static <dir>`** (`STATIC_DIR` env; defaults to `./dist-app` when it exists) serves files with traversal protection; `/play` redirects to `/play/`. Without it, `/` answers the status JSON as before.
- The GitHub Pages build (`npm run build` → `dist/`) is unchanged: worker by default, `?host=remote&server=` still works.

## Choosing the host in the client (`src/host-choice.js`)

| | |
|---|---|
| default build | WorkerHost (LocalHost fallback) |
| `?host=remote&server=ws://…` | RemoteHost |
| `?host=local` / `?worker=0` | LocalHost |
| `VITE_SIM_HOST=remote VITE_SIM_SERVER_URL=wss://… npm run build` | remote by default (`?host=local` still works) |

Params equal to the build default are removed from the URL. If the server can't be reached before its first message, the page falls back to LocalHost and logs a warning.

## Protocol

`src/host-protocol.js` is shared with the worker. It uses JSON text messages: `init` → `welcome`, `command`/`query` → `result` (`{ error }` when the server refuses a command), `event`, `frame`, `statics`, `input` (held keys only, sent when they change), `tick` in lockstep, `chat` (`{ type: 'chat', id, text }` → `result` `{ ok, seq }` or `{ error }`; see Chat below), and the per-client subscriptions `field` (`{ on, plotType, contrastExp }`: whether this client shows the field and which plot), `flow` (`{ on }`: flow tracer grids) and `perf` (`{ on }`: perf counters). Field data is a `{ type: 'field', ... }` JSON text message, always a keyframe (`base: 0`; format in `src/field-codec.js`; the grids are those of `encodeFieldGrids` in `src/fieldPainter.js`). Every server message is text; flow grids and perf counters arrive as `{ type: 'flow', flow }` / `{ type: 'perf', perf }` just before the frame they belong to, to subscribers only.

## Field streaming

Slow clients: WebSocket clients get end-to-end flow control by default
(`send=ack`, `apps/server/transport.js`, `docs/transport-experiments.md`):
the client acks the hot-path bytes it received and the server keeps ~120 ms
of data in flight, skipping ticks that don't fit. `?send=legacy` (on the
page or WS URL) restores the old rule: skip frame/field while
`bufferedAmount` exceeds `SEND_BUF_MAX` (256 KiB). A client that never acks
(an old cached page) stays on the legacy rule; lockstep rooms never skip. The client also coalesces
field messages in `src/remote-host.js` (stash latest keyframe, paint in
`_deliver`), so a slow paint cannot grow a multi-second receive backlog.

- **Grids, not an image.** Each field message holds the root grid and every refinement domain (`bm.domains`, recursively `domain.domains`) as its own grid: origin and cell size `dx` in root cells, width, height. The order is depth first, so painting in order layers them like local `FieldPainter.paint`. A domain sends its interior nodes. Nodes outside its disk are marked hidden, so the parent shows there (the staircase), as in local mode.
- **One byte per cell.** The value is the selected plot's palette index (the one local mode would use, clamped to the palette) quantized to 0–253. 254 = barrier, 255 = hidden. The header carries plotType and `scale`/`offset`/`base`, so `value = base + (byte/253 − offset)/scale` gives rho, ux, uy, speed or curl back (`decodeFieldValue`).
- **Painted on the client.** `RemoteHost` decodes it and `FieldPainter.paintGrids` paints it into the page's texture with the local palette, texture size and layering. Against a local paint of the same lattice the difference is at most one palette step (`test/field-grids.test.mjs` / `test/field-delta.test.mjs`).
- **Only to clients that show it.** The page sends `field` when its **Show field (server)** box (server mode only) or dev mode changes, and the plot with the `plot` command. Plot options are per client. When a field message is due, the room encodes the lattice once per distinct plot among the clients showing the field and sends it to those clients only. If nobody shows it, or dev mode is on, nothing is encoded. New clients start with the field off until they ask.
- **Keyframes only, cadence = fieldSkip** (`src/field-codec.js`). Every message is a keyframe (`base: 0`): JSON grid headers plus, per grid, cells as a base64url string (left-neighbour prediction + zero-run RLE into 6-bit symbols — compression on the keyframe itself, no inter-frame deltas). Room admin setting **Field skip** (`fieldSkip`, clamp 0–29; the server room TOML preset `field_skip` — fixed rooms at startup and Reset — is `1`, i.e. 15 Hz; on-demand `--open-rooms` rooms created by a client's opts start at the registry default `0`): send a keyframe every `(fieldSkip + 1)` ticks (0 = 30 Hz, 1 = every 2nd, 2 = every 3rd, …). It is room-wide (all field subscribers), persisted in `roomState`, and broadcast like other room settings. `--field-hz` no longer sets the rate (only `0` disables encoding for tests).
- **Size** (scenario 0, 100 × 200 m, 4f, one boat): a compressed keyframe is roughly several KB; at `fieldSkip` 0 / 1 / 2 the send rate is 30 / 15 / 10 Hz, so bandwidth scales roughly with `30/(N+1)`. See numbers printed by `test/field-delta.test.mjs` (`BANDWIDTH_KB_S`). Encoding takes ~1–2 ms per keyframe.

## Frame clock and broadcast

- The room ticks on a fixed 30 Hz clock (`Room._start`). Each tick is computed at the start of its 33.3 ms slot and broadcast at the slot's end, so a cheap tick waits for its slot: the server never sends faster than 30 Hz and never runs ahead of real time. A tick slower than 33 ms is broadcast as soon as it finishes, and the next slot starts then: no catch-up burst, the room just runs slower than real time.
- Every frame goes to every client in the room (a due field message is sent first, to the clients showing the field, then the `frame` JSON with its `tick` number). The server doesn't wait for clients; `ws` buffers per socket.
- The page is event-driven in remote mode (`src/main.js`, `remoteDriven`): no `requestAnimationFrame` loop (renderer `setAnimationLoop` off, perf overlay updated per frame), no local tick loop, no interpolation or prediction. Each arriving frame updates the camera, HUD, readout, guides, cursor wind readout, perf overlay and field texture, then renders once (`renderNow`). Keys and touch send `input` when they change. The camera is not sent (nothing on the server uses it).
- Slow client: `RemoteHost` parks each binary frame/field message raw on arrival (newest wins, older ones dropped undecoded and counted in `framesDropped` / `fieldsDropped`) and decodes only the newest once per animation frame, so a slow phone renders the latest state instead of a backlog. JSON control messages are all processed in order. Pass `coalesce: false` to deliver every frame (the lockstep tests do).
- `test/remote-frames.test.mjs` checks this: two clients receive every frame with consecutive matching ticks and identical content, cheap ticks on a 20 × 20 m grid broadcast at ≤ 30 Hz without bursts, 60 ms ticks go out every ~61 ms and return to 30 Hz without a burst, and a client that falls behind renders only the newest frame.

## Decisions

- **Field streaming:** see above (per-level 1-byte grids, coloured on the client, only to clients showing the field). It replaced a flattened RGBA texture (80 KB per message at 1 m/texel).
- **Authority:** the server's clock is authoritative. Each client steers only its own boat; scenario boats are the scenario's. Room-wide settings can be changed by any client (no owner or admin role yet), are validated by the server and broadcast to every client. A page loads its URL's scenario only when it creates the room.
- **No npm workspaces:** the server sources live in `apps/server` (with a tiny `package.json` that only sets `"type": "module"`). `ws` and `esbuild` are root dependencies, and `npm run build:server` bundles everything, including planck, into one file. Splitting into `packages/sim-core`, `apps/web` and `apps/server` would move every `src/` import, the Vite config and the test paths, for no runtime gain yet. Revisit when the server gets its own deploy (Docker).
- **CPU:** one 4f room with a single boat costs ~30 ms per tick on the dev box, which is right at the 33 ms budget. Heavier scenarios (two-boat rule scenarios) drop below 30 Hz. A slow tick is broadcast when done and the room simply runs slower than real time (no catch-up). This answers plan Q2 for now: a room per core, or a coarser server grid.

## Player boats

In a remote room, the instrument panel has a **Player menu** tab. While the page has no boat (spectating) it is selected and shows a name field and **Join with my boat**; after joining the panel switches to Readout and the tab keeps **Leave**, **Add second player** / **Remove player 2** and the status line. The settings panel (the ☰ menu on phones) keeps only the saved name. The server spawns a boat for that connection (`spawnBoat` → `{ id, index, x, y, name }`). It goes below the start line when there is one, otherwise around boat 0, at least 9 m from every boat and mark, and starts on autopilot. That connection owns the boat:
- its keys, touch buttons and boat commands drive only its own boat (`{ boat: 0 }` is remapped to `{ boatId }`);
- the camera follows it;
- it has a name badge and a hull colour picked from the name.

**Leave** (`removeBoat`, own boats only) removes the boat; closing the page removes it after the grace period (see Reconnect). Up to two boats per client (`MAX_BOATS_PER_CLIENT`; the second is the page's second player, boat index 1 in its key binding), at most 8 player boats per room (`MAX_PLAYER_BOATS`); a refused spawn answers `{ error }`.

A client without a boat is **spectating**: the server drops its boat commands and held keys (never applied to scenario boats or other players' boats), it has no key binding (the server sends each client `bindControls` with its own boat count, not the scenario's), and the player panel and the touch panel say "Spectating: join with your boat to sail". After **Leave** it is a spectator again. Each boat has one owner, so keys from several clients never combine on one boat. (A `--lockstep` room, tests only, still lets a client without a boat drive scenario boats 0/1, so lockstep runs match LocalHost.)

A room-wide restart (or a simRes / refinement layout change, which restarts) keeps player boats: after the new scenario's first tick, each is spawned again with the same name and colour and owned by the same client (new id; `ownBoats` and `bindControls` are sent again).

The readout, start panel and course progress show your own boat (`state.hud.own`, per player boat: telemetry, start status, course progress; `hudFromState(hud, ownId)`). A spectator, like the local and worker pages, sees the scenario's (the last boat's telemetry, boat 0's start and course).

## Reconnect

- **Token.** The page keeps a random client token per server URL (the room is in the URL) in `localStorage` (`fields.clientToken:<server>`) and sends it in `init` (`{ type: 'init', opts, token }`).
- **Grace period.** When a client with a token disconnects, the room keeps its boats for `--grace-s` seconds (default 10, `GRACE_MS`): they stay in the race (on autopilot if they were) and nobody can steer them. Meanwhile every client sees a countdown (whole seconds left: 10, 9 … 1) above each such boat: the frame state carries `aw`, seconds left per boat or `null` (`src/scene-state.js`), and `scene-build.js` draws it above the name badge. It goes away when the owner is back. An `init` with the same token within that time gets them back: the same boat ids, ownership and key binding, in the welcome snapshot. That covers a dropped connection and a page reload. A different token cannot take them. After the grace period they are removed. A room-wide restart in the meantime spawns them again for the absent owner. A client without a token loses its boats at once, as before.
- **Empty rooms** are kept for the same grace period with the clock paused, so a reload or a short drop of the last client finds the room as it was; then the room is dropped.
- **Auto-reconnect.** `RemoteHost` (`reconnect: true` from the page) retries a dropped connection with backoff (0.5, 1, 2, 4, then 8 s). Commands in flight resolve `{ error: 'disconnected' }`. On success the new welcome is applied like events (room, ownBoats, bindControls) and the subscriptions (field, flow, perf) and held keys are sent again. The page shows a banner (`#conn_banner`): "Disconnected from the sim server · reconnecting in N s (attempt k)", then "Reconnected" for 1.5 s.
- A server restart loses every room (state is in memory): the page reconnects to a new room, without its boat.

## Room state and settings panels

Every setting is listed once in the settings registry, `src/settings-registry.js`: its id, scope (room or player), type, default, range or allowed values, panel, and for room settings the room command and field that carry it (for player settings: a per-client subscription or command, if any). The client (panel defaults, saved preferences, the room commands it sends, the remote room panel) and this server (`ROOM_COMMANDS`, `validateRoomCommand`) read it; `test/settings-registry.test.mjs` checks the panel in `index.html`, the preference keys stripped from old links and the server validation against it. The settings panel has three tabs. **Player** (`#player_panel`): this page only (join / leave, boat trails, ghost, right-of-way outlines, camera follow and moves, zoom, touch, vibrate; the autopilot holdoff `autopilot_holdoff_ms` is a Dev TOML key, sent to this client's boats with the autopilot gains). **Dev** (`#dev_panel`): this page's field and debug preferences (flow tracers and their inputs, forces, refinement border, perf overlay, plot and contrast), saved with the other player preferences; the tab is always shown and does not use dev view. **Room settings** (`#admin_panel`): a single TOML textarea (`#room_config`) with **Apply** / **Revert** / **Reset** (`src/room-config.js`). Commit parses and validates the whole document, then applies it as one atomic `config` room command (or expands to the existing per-field commands on the server). Reset fills the textarea with the default TOML preset (`ROOM_CONFIG_DEFAULTS`, keeping the room's current map size). The preset matches live europe-1: `scenario = "custom"` with the race course `[custom]` table (start line, windward mark, leeward gate; `DEFAULT_CUSTOM_COURSE`) on the 100×200 m map; on any other map size Reset gives the same settings on scenario 0, since the course does not fit. Fixed rooms start on this preset; local solo seeds from `ROOM_CONFIG_BASE` (scenario 0, no course). Reset is local only and does not push to the server. Old per-control room URL params (`?simRes`, `?amr`, `?cellBudget`, …) are gone. **Gust rate spawner** (on by default in the Reset preset): `gusts = true`, `gust_rate_per_min = 10`, and mean[, optional sd] knobs `gust_force_gain`, `gust_along_sigma_m`, `gust_cross_sigma_m`, `gust_life_s`, `gust_dir_deg` (e.g. `gust_force_gain = [0.003, 0.0005]`), plus fixed `gust_ramp_s`. Poisson arrivals over the map; each column samples once then advects/injects like scenario 22 (`src/gusts.js`). **Base-wind schedule** (on by default in fixed rooms, the Reset preset and single player, `src/wind-schedule.js`; a bare Sim without a room config stays off): `wind_schedule = true` oscillates the boundary wind around its base. `wind_schedule_seed = [mean, sd]` (default `[1, 100]`; a plain integer means `[n, 0]`) draws this game's room seed from N(mean, sd²) with `Math.random` as `Math.abs(Math.round(draw))` (absolute value, not a clamp at 0, so `[1, 100]` spreads over 0..~300 without piling up at 0), each time a room config is validated (room start, Reset, Apply, the config after a resize; not a scenario restart alone). That integer drives the wind-schedule streams and the gust PRNG (and any other SD draws), so the same seed replays the whole race; gusts are no longer seeded from the room name. The server draws again on its own validation and ignores a client's seed. `[42, 0]` replays seed 42. The drawn seed is in `/api/rooms` (`windSeed: { enabled, seed, spec }`), the room settings (`windSchedule.seed`, `seedSpec`), the server log, and a system chat line on each config apply and on restart (`Room seed N`; the server log keeps the full spec); the TOML keeps `[mean, sd]`. Two tables, `[wind_dir]` and `[wind_speed]`, each with keys `term0`, `term1`, … (up to 12, taken in index order, gaps allowed); every term is `[amp, amp_sd, freq, freq_sd]`. `amp` is degrees in `[wind_dir]` and % of the base speed in `[wind_speed]` (relative, so the oscillation scales with the base and the speed limits below are relative too); `freq` is in cycles per hour (`WIND_FREQ_PER_S`, the only place the unit is set). Each mean/sd pair is drawn once per drawn seed from N(mean, sd²) as gusts sample their columns: amplitude clamped at 0, frequency clamped to 0.1..360 cph (10 h..10 s periods), so a term with a mean above 0 never becomes constant or negative; clamping keeps a fixed number of draws per term, so it never shifts a later term's draw. `freq = 0` means no change: a constant term (its `freq_sd` must be 0). Constant terms set the base and add up: degrees in `[wind_dir]` (same convention as `wind_angle_deg`), m/s in `[wind_speed]`; their `amp_sd` draws a random base per seed, which moves the starting wind itself. Validation rewrites `wind_angle_deg` / `wind_speed_mps` to that sampled base, so the room settings, the `wind` command and the TOML carry one base; a table without a constant term keeps `wind_angle_deg` / `wind_speed_mps`. With `wind_schedule = false` both tables are ignored, constant terms included. Phases are uniform from the seed (no phase slot; the earlier `phase_deg` is gone). Example: `[wind_dir]` `term0 = [90, 0, 0, 0]  # base 90°` `term1 = [4, 2, 2, 0.5]  # 4±2° at 2±0.5 cph`. Comments are TOML `#`; `//` is a parse error. Defaults (no constant terms): direction `term0 = [6, 1.8, 10, 2]`, `term1 = [3, 0.9, 6.316, 1.263]`, `term2 = [2, 0.6, 4.286, 0.857]`, `term3 = [10, 3, 1, 0.2]` (trend); speed `term0 = [7, 2.1, 8.571, 1.714]`, `term1 = [4, 1.2, 5.217, 1.043]`, `term2 = [4, 1.2, 1.333, 0.267]` (trend); spreads 30 % of the amplitude and 20 % of the frequency. Each direction term is A·(sin(2πf t + φ) − sin φ), so at t = 0 the direction is exactly the base for every seed; a term then spans up to 2A to one side. Speed terms are plain B·sin(2πf t + φ) around the base, so the start speed is base·(1 + Σ B sin φ) and varies with the seed (the 40 % amplitude cap keeps it above 0). When the schedule clock starts at 0 (room start, Reset, Apply with a new seed or terms) the Sim sets the applied wind straight to that start and refills every fluid cell of the root and the refinement levels at it (`Boltzmann.refillUniform`; barriers kept, wakes and gust flow wiped); a re-apply with the same seed and terms keeps the clock and the field. Means that turn faster than 0.5°/s (Σ 2πA·f) or change speed faster than 0.5 %/s, or whose oscillating speed amplitudes sum over 40 %, are refused (the error names the largest term and its line); a random draw over a limit has all amplitudes of that table scaled onto it (frequencies and phases kept). Constant terms use their own random stream, so adding one never changes the oscillation. The applied wind slews toward the target at 0.5°/s and 0.1 m/s per s; `wind_ramp = true` applies that slew to manual wind changes too. The room settings and TOML keep the base wind (`settings.wind`); `info.wind` and frames carry the applied wind. **Race lifecycle** (`src/race-lifecycle.js`, Sim `raceLifecycle` command, off in a bare Sim): `race_time_limit_s` (default 600, 0..14400, 0 = no limit) counts race time from the gun (or from the scenario start without a start sequence) while at least one player boat (`spawnId`) is on the water (single player, `soloBoat` SimCore, with no spawned boat: every boat counts); `finish_countdown_s` (default 30, 0..600) starts when every player boat has finished. When either runs out the Sim emits `{ type: 'raceLifecycle', phase: 'restart', reason: 'timeLimit' | 'finished' }` (and `phase: 'countdown', s` when the countdown starts); the Room posts a system chat line and after the tick calls `Room.newRace()`, which re-applies `tomlConfig()`: a new room seed from `wind_schedule_seed` (sd 0 keeps it), the scenario restarted with player boats kept, `Room seed N` posted. `state.hud.lc = { tl, cd }` feeds the race timer (`Time left` / `New race in`). **Vote to restart**: `{ type: 'vote', id, on }` (any client, not admin-gated; answered `{ ok, cast, total }` or `{ error }`, rate-limited with chat). Voters are connected clients with a player boat (owned, or waiting to respawn after a restart); spectators, scenario boats, race bots and owners away in their grace period do not count. When every voter has voted the room calls `newRace()` (one voter: at once). Votes can be revoked, clear on every restart (`_restart`), and `_voteTick` recomputes the total every tick, so a leave or a removed boat can pass the vote. Each client gets `{ type: 'event', ev: { type: 'restartVote', cast, total, you, can } }` when its view changes (remote-host `vote`; the race timer button, hud.js `restartVoteHtmlOf`).

In a server room:
- The reply to `init` is one **welcome** snapshot: `{ info, room: { scenario: { index, title, description }, settings, lattice }, own, bindings }` (`SimCore.roomState()`). The page starts from it: the room panel shows the room's values, the field plane and texture take the room's lattice and map size (`host.info`), and nothing is sent back. URL values for room settings are not applied (`installUrlSettings(…, { ids: urlSettingIds({ remote: true }) })`: every setting but the room-scope ones); the map size select is hidden.
- Any client may change room settings (no owner yet). The preferred path is `{ type: 'config', config }` (the TOML Commit): the server validates the whole document (`validateRoomConfig`) and a new `map_width_m`/`map_height_m` rebuilds the room core at the new size (`Room._resize`): clients stay connected, get `{ type: 'info', info }` with the new `mapW`/`mapH` (RemoteHost emits `mapSize`; the page rebuilds texture, field plane and camera limits; statics are resent), and player boats respawn as on any restart. Per-field room commands still work and are validated against the registry (`validateRoomCommand` → `validateRoomSettingCommand`). Refused commands answer `{ error }` (shown under the TOML box). After each change every client gets `{ type: 'event', ev: { type: 'room', room } }` and refreshes the textarea unless it has unsaved edits; the scenario card, wind banner and field plane size follow the room state.
- Player settings stay per client: field plot (`field`, `plot`), flow tracers (`flow`: the server samples the wind grid only while some client shows them, and sends it only to those), perf counters (`perf`), camera, forces, touch.

Local and worker pages show both panels and work as before (the page loads its scenario and pushes its settings, URL values included).

## Frames: compact state

A `frame` carries a compact scene `state` (`src/scene-state.js`): per boat position, body angle, hull angle, AWA, true wind direction, autopilot, rudder, drawn boom angles, sail flap, forces; mark positions; start / course / finish / boundary state (sequence clock and flags, next mark, rounded marks, finish labels); rule overlays as rule data (mark and boundary room badges as boat ids, contacts, mark touches, penalties with incident codes, and the two-boat encounter overlays as `rules.js` `pairStateFor`: kind, the two boat ids, rule codes, Rule 15 progress, the boats with a stern mark, label stack; the format is documented in `src/host-protocol.js`, "Rule data"); the readout / HUD values (`state.hud`, `src/hud.js`: telemetry, start sequence clock and signal id, course progress, leaderboard rows, per-boat rules status); the refinement domains (rectangle, disk, mask as base-36 run lengths); and the transforms of moving bodies. Every client builds its guides, body outlines and the readout / start HUD / leaderboard panels from it with `src/scene-build.js` `buildScene(state, statics, view, ownId)`, the same code the local and worker pages use.

Statics (boat hull/rudder/sail numbers and names, body shapes, mark anchors, course, start and finish layout, boundary, lattice size) are not in frames. The room sends `{ type: 'statics', sv, statics }` to a client before the first frame it needs them for: on join, and to everyone again when they change (restart, a spawned or removed boat). `state.sv` names the version a frame was built against. Numbers in server JSON are rounded to 1e-4 (multiples of 1/4096 such as cell sizes are kept exact); the built scene stays within 1e-3 m of the local one (`test/scene-state.test.mjs`).

Nothing is sent as ready-made geometry, HTML or rule text: incidents, penalties and room bases travel as codes (`['31', 'g2']`, `'Bd'`, `'e'`) and the client writes "Rule 31 · touched gate 2" itself (`src/rule-text.js`); strings left in the state are ids (signal, start status, leg kind) and rule names that have no short code. The HUD values, penalty badges and finish labels are exempt from the 1e-4 rounding (`host-protocol.js` `markExact`), so their text reads the same in every mode.

Measured (scenario 0, 100 × 200 m, 4f, field off, text bytes one RemoteHost receives from an in-process server, 8 s windows):

| | before | after |
|---|---|---|
| 1 boat, bytes per frame | 40 889 | 1 771 |
| 1 boat, B/s (24–26 frames/s) | 984 523 | 45 964 |
| 3 boats, bytes per frame | 104 306 | 5 010 |
| 3 boats, B/s (7.5–8.4 frames/s) | 780 139 | 41 928 |

Statics: 700 B (1 boat), 1 202 B (3 boats), once per change. The biggest scenario frames are now ~8 KB (scenario 18, four boats; was ~138 KB).

Client-built HUD and pair overlays (frame bytes per tick, lockstep room, ticks 30–180, scenario 18 ticks 30–450, 4f; before = the HUD as HTML strings and pair overlays as guide records):

| | before | after | HUD part | pair part (frames with encounters) |
|---|---|---|---|---|
| scenario 0, 1 boat | 1 864 | 1 778 | 277 → 191 | – |
| scenario 0, 3 boats | 5 850 | 5 165 | 329 → 244 | 855 → 256 |
| scenario 18, four boats | 8 309 | 6 813 | 345 → 251 | 2 012 → 610 |

Telemetry values the readout floors travel floored (whole units or tenths, as integers); everything else in `state.hud` is exact.

## Chat

- **Send:** `{ type: 'chat', id, text }` (`RemoteHost.sendChat(text)`). The server trims it, turns control characters into spaces, cuts it to 200 characters (`CHAT_MAX_LEN`) and refuses an empty one. Each client may send at most 5 messages per 10 s (`CHAT_RATE_N`, `CHAT_RATE_MS`); beyond that it gets `{ error: 'slow down: ...' }`.
- **Broadcast:** to everyone in the room as `{ type: 'event', ev: { type: 'chat', msg } }`, `msg = { seq, tick, at, text, from: { name, boatId, n, color } }`: the sender's first own boat (its name, id, boat number = race index as on the HUD, colour), or `spectator` with no boat. System lines (`sys: true`, no `from`) say when a boat joins, leaves, disconnects (kept for the grace period) or is removed after it.
- **History:** the room keeps the last 50 (`CHAT_HISTORY`) and sends them in every `welcome` (`chat`), so a joiner or a reconnecting client sees recent messages.
- **Client:** `src/chat-panel.js`, a collapsible box at the bottom left (above the touch helm on phones) with an unread count. Text is set with `textContent` only. Typing in it never steers (focused inputs are ignored by the helm keys, and its pointer/touch/key events stay in the panel). Local and worker modes have no chat panel.

## Room telemetry (Mixpanel, EU)

`apps/server/telemetry.js` sends server-side room telemetry to Mixpanel's EU ingestion API (`POST https://api-eu.mixpanel.com/import?strict=1`, project token as the basic-auth user with an empty password). It is **off unless `MIXPANEL_TOKEN` is set**; then `telemetryFromEnv()` returns a no-op and the tick loop does no extra work beyond one boolean check per slot.

| Variable | Default | Meaning |
| --- | --- | --- |
| `MIXPANEL_TOKEN` | _(unset = off)_ | project token of the Mixpanel project (sailzone, EU). Runtime-only secret; never commit it |
| `MIXPANEL_API_HOST` | `https://api-eu.mixpanel.com` | ingestion host (EU data residency) |
| `MIXPANEL_PERF_INTERVAL_S` | `60` | one `room_perf` event per room per this many seconds (5–3600) |
| `MIXPANEL_FLUSH_S` | `30` | how often queued events are sent |
| `MIXPANEL_ENV` | `NODE_ENV` or `production` | `env` property on every event (use `dev-test` for tests) |

Every event carries `env`, `server_id`, `build` (when known) and `sim_backend`: the sim backend the server runs (`SIM_BACKEND`, `js` by default; `wasm`, `wasm-fused`, `wasm-ref`, `native`, `native-fused`, `native-ref`). This lets `room_restart` (each race start) and `room_perf` be split by backend in Mixpanel.

Events (all `distinct_id` = `room:<room name>`, except `server_start` / `server_stop` = `server`):

- `room_perf`, one per room per interval: `window_s`, `ticks`, `tick_hz`, `sim_time_ratio` (sim seconds per wall second; < 1 = behind real time), `tick_ms_*` (physics + field encode: min, mean, p50, p95, p99, max), `physics_ms_*`, `publish_ms_*` (encode + send to clients), `interval_ms_*` (broadcast to broadcast), `timer_lag_ms_*` (slot timer fired late), `overrun_count` / `overrun_pct` (tick work > 33.3 ms), `busy_pct`, `clients`, `clients_max`, `boats`, `boats_max`, `field_subscribers`, `field_ticks`, `out_bytes`, `out_frame_bytes`, `out_field_bytes`, `out_bytes_per_s`, `out_messages`, `out_messages_per_s`, `send_skips`, `loop_lag_*_ms` (process event-loop delay), `telemetry_queue`, `telemetry_dropped`.
- `server_start`, `server_stop` (reason = signal), `room_created` (fixed), `room_closed` (reason `empty`).
- `room_join` (WebSocket connected), `room_disconnect` (`session_s`, `close_code`, `reason` normal / going_away / abnormal / policy / other, `initialized`, `reconnect`, `boats_parked`).
- `boat_join` (reason `spawn`), `boat_leave` (reason `remove`, `disconnect`, `grace_expired`).
- `room_restart` (`reason`: `restart` (scenario restart command), `config`, `resize`, `vote`, `finished`, `timeLimit`, `join`; `kind`: `new_core` or `scenario`). One event per restart operation.
- `config_commit` (`source`: `admin_api` or `client`; `reset` = the applied TOML is the Reset preset; `changed`; `restarted`). The startup preset and a new race re-applying the room's own TOML are not commits.

No PII: `ip: "0"` (no Mixpanel geolocation), no names, no chat. A client gets a random `client_id` per WebSocket connection from the server; the client's reconnect token is never sent.

Sending never blocks the tick loop: events queue in memory (at most 5000, newest dropped when full) and go out in batches of up to 2000. Network errors, 429 and 5xx are retried with exponential backoff and jitter (same `$insert_id`, so Mixpanel deduplicates); other 4xx drop the batch. On SIGTERM / SIGINT the server closes, then sends what is queued (up to 3 s) plus the partial `room_perf` window and `server_stop`.
