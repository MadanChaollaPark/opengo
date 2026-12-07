# GoBan Studio

GoBan Studio is a local SGF editor for Go, with KataGo analysis for live positions and game reviews. The editor runs in your browser and the server listens on your own computer.

## Launch

1. On Windows, double-click **start.cmd**. It finds Node.js on PATH or in the Kiro CLI installation.
2. On macOS or Linux, run **sh start.sh** from the project directory. Use Node.js 22 or newer. macOS setup uses Homebrew for the KataGo binary. Linux x64 setup extracts the release archive with `unzip` or `bsdtar`.
3. Open **http://127.0.0.1:7171** if your browser does not open automatically. Set the `PORT` environment variable before launching to use a different port.

The launcher opens the editor while setup runs. First-time setup downloads a 98 MB network and tests KataGo. OpenCL tuning on the first launch can take several minutes. Setup progress appears directly below the top toolbar.

From the project directory, use the first command to start the server manually or the second to install KataGo separately.

```sh
node app/server/server.js
node app/server/setup.js
```

The manual server starts an installed engine automatically. If the engine is missing, click the setup button in the editor.

## Edit and review

- Open an SGF with the file picker or drag it onto the editor. Use the game tree to navigate, create variations, edit comments and add board markup. Save the edited game as SGF.
- Saves through the browser file picker are confirmed when the write finishes. If GoBan Studio uses a download instead, it keeps a warning until you confirm a save. Session autosave uses browser storage and shows a warning if storage becomes full or unavailable.
- Opening a disk path again selects its existing editor tab. If the file changes on disk before you save, choose whether to overwrite it or save to another path.
- Start live analysis to view candidate moves, estimated win rate and score lead. Hover a candidate to preview its continuation or click it to add the continuation as a variation. Enable ownership to show the estimated territory.
- Run a full-game review to fill the graph and find the three biggest win-rate swings. Click a point in the graph to jump to the position. The graph marks where the current variation branches from the reviewed line. SGF saves include the review data so the chart can reopen with the game.
- Choose **Named nodes…** in the game tree menu to jump to a named node. Drag the divider below the tree to resize it, or click **Hide tree** to give the inspector more room.
- KataGo accepts komi in half-point increments. GoBan Studio displays any rounding it applies for analysis. Japanese and Korean review queries also account for prisoners when a setup node restarts the engine's move history.
- The variation menu can remove a single node and keep its children when the resulting continuation is legal. Pasting a branch checks all its variations before changing the game.

Use **Game → Estimate score** (X) to preview an ownership overlay and estimated score. It uses KataGo when available and local influence when offline. In **File → Merge games into collection**, select open tabs, local SGF files, or both to download one collection. Result warnings on import leave the original SGF values intact. Open **Game info** to correct them.

KataGo analysis values sent by the server use Black’s perspective. The default is 125 visits per position, about 2.5 seconds on the tested GTX 1050 Ti with the bundled network. `maxTime` limits seconds per analyzed position, with `0` disabling the time limit. The server stores settings in `app/data/settings.json`. Empty engine path settings use the managed installation under `app/engine/`.

## Troubleshooting

- **Setup is tuning OpenCL.** Leave the launcher running until setup finishes. It reuses the tuning file on later starts. If the OpenCL startup test fails, setup attempts the Eigen CPU build on Windows and Linux x64.
- **The app opens but analysis is unavailable.** Check the inline message in the Analysis panel and `app/engine/setup-error.log`. Use **Reinstall/Repair KataGo** for the managed installation, or check the executable, network, and analysis configuration paths in **Settings**.
- **Downloads fail.** Check access to GitHub Releases and `media.katagotraining.org`. Rerun setup to retry. Successfully downloaded assets can be reused.
- **Another service is using port 7171.** Set `PORT` to an available port and relaunch.
- **Boards larger than 19×19.** The managed Windows and Linux x64 installers use KataGo’s large-board builds. To analyze larger boards with a custom or macOS installation, select a KataGo build compiled for the desired size and set its neural-network buffer accordingly.

## Tests

```sh
node --test app/test
```

The backend tests use a mock KataGo process. They cover query conversion, streamed partial and final results, supersession, cancellation, errors, and crash recovery.

## Local file API

`GET /api/files?dir=` lists folders and SGF files within the user’s home. Omit `dir` to start at home. `GET /api/file?path=` returns `{ path, pathKey, name, base64, etag, mtime }` with the original SGF bytes. `PUT /api/file?path=` saves UTF-8 SGF from a JSON body of the form `{ "sgf": "..." }`. Send `If-Match` with the last observed ETag to update a file, or `If-None-Match: *` to create one. The server returns HTTP 409 with the current ETag and modification time (or `null` if the file has been removed) when the precondition fails. Paths can be absolute or relative to home.

The local file API prepares the complete replacement before checking the ETag under its per-path lock. It checks that the file identity, size, and timestamps still match just before the atomic rename. Create-only saves use an atomic link and fail if the destination exists. An external application can still change an existing file between the final check and rename because the filesystem does not offer an ETag-conditional rename.
