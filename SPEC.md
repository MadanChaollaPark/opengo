# GoBan Studio — SGF editor with KataGo analysis

Production-quality Go (baduk/weiqi) game editor, feature-parity with KGS CGoban's SGF editor,
plus OGS-style AI review. Runs locally on Windows (also must work on macOS/Linux).

## Environment facts (target machine)
- Windows 10/11, PowerShell. Node v22 exists at `C:\Users\ANS\AppData\Local\Kiro-Cli\node.exe`
  but **no npm, no git, no Python**. Therefore: **zero third-party dependencies**.
  Backend = Node.js stdlib only. Frontend = vanilla ES modules + CSS, no build step, no CDN.
- GPU: GTX 1050 Ti 4 GB (driver 560) → KataGo **OpenCL** build. CPU i5-7400, 16 GB RAM.
- Network works. Latest KataGo release: v1.18.2 (github lightvector/KataGo).
  `tar.exe` (bsdtar, can extract .zip) and `curl.exe` are available.

## Layout
```
app/
  server/            Node backend (owner: BACKEND delegate)
    server.js        http server: static files + REST + SSE; `node app/server/server.js`
    katago.js        KataGo analysis-engine process manager (JSON protocol)
    setup.js         downloads KataGo + network into app/engine/ (idempotent)
    config.js        settings persisted to app/data/settings.json
  engine/            (gitignored) katago binary, model, analysis.cfg
  web/               Frontend (owner: FRONTEND delegate)
    index.html, css/, js/
  test/              node --test unit tests (both)
start.cmd / start.sh   one-click: run setup if needed, start server, open browser
README.md
```

## Backend ⇄ Frontend contract (both sides MUST follow exactly)
Server listens on `127.0.0.1:7171` (env `PORT` overrides). All JSON.

- `GET /api/status` → `{ engine: "missing"|"starting"|"ready"|"error", message, katagoVersion, model, backend:"opencl"|"cuda"|"cpu"|"eigen"|"metal", setup: {running:bool, progress:0..1, stage:string} }`
- `POST /api/setup` → starts download/setup in background. Pass `?repair=1` to run repair even when KataGo is ready. Progress via status / SSE.
- `GET /api/settings`, `PUT /api/settings` → `{ maxVisits, maxTime, numThreads, model, katagoPath, configPath, rules default, ... }`
- `POST /api/analyze` body:
  ```json
  { "id": "client-chosen-string",
    "boardXSize": 19, "boardYSize": 19, "rules": "japanese"|"chinese"|"korean"|"aga"|"tromp-taylor"|"new-zealand",
    "komi": 6.5,
    "initialStones": [["B","Q16"],["W","D4"]],
    "initialPlayer": "B",
    "moves": [["B","Q16"],["W","pass"]],
    "analyzeTurns": [0,1,2],          // optional; default = [moves.length]
    "maxVisits": 500,                  // optional
    "includeOwnership": true,
    "reportDuringSearchEvery": 0.3,    // optional: streaming partial results
    "priority": 0 }
  ```
  Coordinates use KataGo/GTP letters (A..T skipping I), row 1 at the bottom. Returns `{ok:true}`.
  Results stream over SSE (below). A new analyze with the same `id` supersedes (terminates) the old one.
- `POST /api/terminate` `{ id }` (or `{all:true}`) → stops queries.
- `GET /api/events` (SSE). Events:
  - `event: analysis` data = `{ id, turnNumber, isDuringSearch, rootInfo:{winrate, scoreLead, visits, currentPlayer}, moveInfos:[{move, visits, winrate, scoreLead, prior, order, pv:[...], lcb}], ownership:[...] }`
    **Winrate/score in payload are always from BLACK's perspective** (server normalizes; set
    `reportAnalysisWinratesAs = BLACK` in analysis.cfg).
  - `event: status` data = same as GET /api/status
  - `event: analysisError` data = `{ id, message, turnNumber? }`. A transport loss is handled separately by EventSource. The frontend refreshes status, resumes live analysis, and resubmits unfinished review turns after reconnecting.
- `GET /api/files?dir=` + `GET /api/file?path=` + `PUT /api/file?path=` (optional) for open/save
  SGF on local disk inside the user's home; frontend must also support browser file
  picker / download / drag-and-drop / paste so this is optional.
  Opening returns `{path, pathKey, name, base64, etag, mtime}` with the original file bytes. The frontend decodes those bytes through the file picker's SGF charset handling. Saving sends `{sgf}` as UTF-8 with `CA[UTF-8]` and uses `If-Match` for an update or `If-None-Match: *` for a new file. On conflict, the API returns HTTP 409 and the current file version.
- `GET /api/fetch?url=` imports a public HTTP or HTTPS SGF and returns `{name, base64}`. The server validates every redirect and pins each connection to a checked public IP. Private, loopback, link-local and other non-public addresses are blocked. Downloads are limited to 5 MiB, four redirects and ten seconds including DNS.

## Feature checklist (CGoban/KGS editor parity + extras)
Board & rules
- [ ] Board sizes 2–25 (square + rectangular per SGF `SZ[w:h]`), handicap placement (fixed/free)
- [ ] Legal-move engine: captures, suicide (forbidden except where rules allow), simple ko, positional superko option
- [ ] Captures count, move numbers toggle (all / last N / none), last-move marker, coordinates toggle
- [ ] Stone placement sound, wood board look, hi-DPI canvas, responsive layout, dark/light theme
SGF
- [ ] Full SGF FF[4] parser/serializer (all properties preserved, unknown props round-trip, escaping, compressed point lists, multiple games in collection, charset UTF-8 + CA handling, GB2312/EUC-KR/Shift_JIS decoding via TextDecoder)
- [ ] Open via file picker, drag & drop, paste SGF text, URL; Save / Save As (download + server path), copy SGF to clipboard
- [ ] Import from OGS/KGS-style files fine (handicap AB, setup in mid-game, PL)
Editing (CGoban edit tools)
- [ ] Play mode (alternate colors), add black / add white / erase setup stones (AB/AW/AE)
- [ ] Markup: triangle, square, circle, cross(MA), label letters (auto A,B,C), numbers (auto 1,2,3), selected (SL), dim (DD), arrows/lines (AR/LN), territory marks TB/TW
- [ ] Comments per node (C), node name (N), good/bad move annotations (BM, TE, DO, IT, GB/GW/DM/UC/HO)
- [ ] Pass move, resign result entry, set "player to move"
- [ ] Variations: create by playing a different move, show variation markers on board (letters/ghost stones, ST property), switch variation, move variation up/down, promote to main line, delete node/branch, cut/copy/paste branch
- [ ] Game tree view (graphical, scrollable, click to jump, current path highlighted, comment/annotation icons)
- [ ] Navigation: first/prev/next/last, ±10, prev/next variation, to next comment, to branch point, mouse-wheel, keyboard shortcuts, move number jump
- [ ] Game info editor: PB PW BR WR KM HA RE DT EV RO PC RU TM OT GN SO AN US CP GC
- [ ] Score mode: mark dead stones (group toggle), territory counting Japanese & Chinese, show result, write RE
- [ ] Undo/redo of edits
- [ ] Export board as PNG/SVG image; print
- [ ] Multiple open games (tabs); autosave/restore session (localStorage)
AI (OGS-style)
- [ ] Win-rate (and score-lead toggle) graph along the bottom over the whole main line / current path, click to jump, hover tooltips, current move cursor
- [ ] Live analysis of current position: top-N candidate moves drawn on board as colored circles (best = blue/green, color by loss), winrate & visits & score text, hover a candidate → show PV as numbered ghost stones
- [ ] Ownership/territory heatmap toggle, score-lead estimate display, winrate bar
- [ ] "Full game review": analyze every move (batch), fill the graph, then list **the 3 moves with the biggest win-percentage swing** (move number, color, played move vs AI best, % lost), click to jump; mark them on the graph
- [ ] Per-move loss coloring in the tree / graph (blunder/mistake/inaccuracy thresholds)
- [ ] Engine status, start/stop analysis, visits setting, one-click KataGo setup with progress

## Backend notes

- KataGo v1.18.2 published CUDA-only binaries. Managed OpenCL and Eigen setup uses the official v1.18.1 large-board releases on Windows and Linux x64.
- If KataGo's OpenCL tuner chooses a convolution work group that fails to launch, setup retries with a smaller work group before selecting Eigen.
- On macOS, setup uses the Homebrew build with a 19×19 neural-network buffer. For analysis above 19×19, configure a compatible large-board binary and analysis config. The editor can still edit larger boards.
