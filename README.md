# GoBan Studio

GoBan Studio is a local Go player and SGF editor with Pandanet, Online Go Server (OGS), PlayOK, KGS, Tygem guest viewing, DGS correspondence, Fox, WBaduk and GoQuest game record import, and KataGo analysis. The editor runs in your browser and the server listens on your own computer.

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

## Play online

Open **Online play** in the toolbar and choose a server. Connections are independent. Use **Back to Studio** to edit or analyze an SGF with your online connections still open. From a finished game, use **Review finished game in Studio** to see KataGo's win-rate graph and largest drops for each color. The provider can also supply an SGF download.

Use **Automatch** in the toolbar to search from the dashboard. OpenGo enters the queues for signed-in Pandanet, OGS, and KGS sessions and checks PlayOK for an open unrated table, using a guest connection if needed. Pandanet uses the current room and first listed time control. OGS searches for a live 19×19 game. OpenGo opens the first game it detects, cancels the other searches, and names any server where it cannot confirm cancellation. If another server starts a game before its search closes, the dashboard gives you a link to that game.

### Pandanet

1. Continue as a guest to watch games, or sign in with your Pandanet ID to play. Sign out of another Pandanet client first if the account is already online.
2. Use **Pandanet Automatch** on the Pandanet tab to search only this server. Open **Find opponent** to set the board size, time control, rank range and rated-only preference. A room can fix the board size. **Start search** keeps the request open until you cancel or the server ends it. The toolbar search times out after three minutes. Leaving **Rated only** unchecked allows rated games too. You can also choose a room and challenge a particular player. To receive direct challenges, enable **Accept challenges**. The **Players** list shows each player's recorded wins divided by wins plus losses.
3. Play on the board or use the arrow keys and Enter. After three consecutive passes, click dead groups and confirm the score. **Stored games** lists adjourned matches you can resume when your opponent is online.
4. Select **Review finished game in Studio** for the KataGo win-rate graph, biggest drops for your color, and suggested variations. You can also download the finished game as SGF.

**Search confirmed** means Pandanet has accepted your request. OpenGo checks the server queue about every 30 seconds and displays **Listed on Pandanet** while it can verify your entry. Other entries are counted across all ranks and rooms for the selected board and time. An entry may be ineligible for your game. If the count is low, cancel, then try a different time control.

Use the move slider to replay a game you are watching and **Jump to live** to return to the current position. Sign in to open a player profile, manage your Pandanet friends and ignored players, send messages, or start a public teaching board from **Chat and broadcast**. **Pair Go** enters Pandanet's four-player matchmaking queue. **Shared reviews** creates a remote review board or joins a review by number. **Game records** opens Pandanet's Net Social Plaza.

The desktop launcher uses the installed Node.js runtime and works with arm64 Node on Apple Silicon. It connects directly to Pandanet's documented legacy IGS TCP service. Account sign-in requires acknowledging that the service transmits credentials without encryption. GoBan Studio keeps the password in memory only during sign-in.

### Online Go Server

Watch games as a guest or sign in to enter Automatch, issue an unrated challenge, accept an invitation, or resume one of your active games. **Finished games** shows your latest results and a win percentage calculated from wins and losses in that sample. From a public game link, paste the URL into **Game ID or OGS game URL** to open the board.

An OGS username and password can sign in directly from the local app. For browser-based OGS sign-in, register a public authorization-code application in OGS's developer settings and set `OPENGO_OGS_CLIENT_ID` when launching the server. Register the exact loopback redirect used to launch this installation, such as `http://127.0.0.1:7171/?server=ogs`. **Sign in on OGS** then opens OGS's authorization page and returns to Studio. Tokens live in the running local process.

### PlayOK

Continue as a guest or sign in with a PlayOK account. Open a table to observe or take a seat, or create a table and pick the board size and game type before playing. OpenGo connects using PlayOK's HTTPS polling transport. Import an official finished-game URL of the form `https://www.playok.com/p/?g=go12345678` or open the finished guest game from its table to review the official record in Studio.

If PlayOK disconnects, **Review saved game in Studio** and **Download saved SGF** use the moves OpenGo received before the disconnect. **Automatch** tries to reconnect first. It reopens a confirmed active game. If the connection fails while a game might still be active, reconnect or sign out of PlayOK before searching again.

### KGS Go Server

Choose **KGS** and sign in with your KGS account. Open a live game to watch, or use **Enter Automatch** to look for an unrated game against another player. If you have no KGS rank, enter a kyu estimate before your first search. You can play and score on the board, then open a finished game in Studio for review or download it as SGF. KGS uses its HTTPS JSON interface.

### Tygem

Under **Online play → Tygem**, choose **Watch here** to load the official web lobby inside Studio. **Close viewer** ends the embedded session. Some browsers restrict embedded content or third-party sign-in. Use **Open game room** for a separate tab. **Return to game room** reuses the tab launched by this Studio page. If you opened Tygem elsewhere, switch to that tab yourself to avoid disconnecting it.

To play, choose **Sign in on Tygem** and select the Google G on Tygem’s site. Use the same browser profile to open the room. [Tygem handles sign-in and matchmaking](https://m.tygem.com/notice/notice_view.html?seq=4995). Studio does not read the other tab, save credentials, join Tygem’s queue or import live moves.

For completed games, choose or drop one or more saved GIB or SGF files on the Tygem screen. Pick a record, check the final board and select **Review in Studio** or **Save SGF**. GIB import reads the played line, including Tygem handicap placement, player names, ranks, date, komi and supported results. The default is 19×19 with Korean rules. Select the correct board size for smaller GIB records. If komi is missing the importer assumes 6.5 for an even game and 0 for handicap. Check game information in Studio before relying on estimates. Legacy Korean and Chinese files are supported. Settings lets you choose a fallback encoding.

The general **Open** button and drag-and-drop in Studio also accept 19×19 GIB records. They save as SGF. Keep the original GIB for proprietary data such as chat or timing details.

## Online play and game records

Choose a server in **Online play**. Only OGS, Pandanet, KGS and PlayOK participate in the shared Automatch feature. Each external service controls its own accounts, availability and rules. Use AI review after the game ends.

| Server | How to play | How to review |
| --- | --- | --- |
| Fox Weiqi | Use the [official client](https://www.foxwq.com/soft/foreign.html?lang=en). | Choose **Browse recent Fox games**, enter a public Fox share link or game ID, or open a local SGF. |
| Tygem | Sign in on Tygem and open its game room. **Watch here** loads its guest lobby. | Drop a GIB or SGF into the Tygem panel. |
| OGS | Sign in or watch as a guest inside Studio. | Open the finished game in Studio. |
| Pandanet | Choose guest viewing or sign in. The native IGS connection uses plaintext and requires your explicit acknowledgement before password sign-in. | Open a completed game in Studio. |
| KGS | Sign in with a KGS account, or open the linked browser client. | Choose review or SGF download after play. |
| WBaduk | Use the installed WBaduk client. The public website currently uses HTTP. Use the installed client for authentication. | Drop NGF or SGF files into WBaduk. Check the board and komi before review. |
| GoQuest | Use the official [iOS](https://apps.apple.com/us/app/goquest/id834841918) or [Android](https://play.google.com/store/apps/details?id=fm.wars.goquest) app. | Paste a share message or public kifu.questgames.net link, paste SGF text or open an SGF. If the link expired, use a saved record. For links missing komi, verify the editable default of 7. |
| Dragon Go Server | Use a DGS handle for correspondence turns or visit DGS for challenges, handicap setup and scoring. | Open a public game number or DGS link. Review is available on finished records. |
| PlayOK | Open the guest lobby or sign in, then select a table. | Review the finished game or save an SGF. |

Fox, WBaduk and GoQuest accounts stay in their respective clients. On Windows, the launcher buttons open a local file picker for the Fox and WBaduk applications. Choose the installed executable and check the path before confirming. OpenGo does not install these third-party clients.

The DGS integration uses the [Quick Suite](https://www.dragongoserver.net/faq.php?cat=215&read=t) over HTTPS. The session is held in memory. Use **Refresh** to check for turns. For an ordinary game where it is your turn, choose a point or enter a coordinate, check the confirmation and send the move. If the network fails during submission, verify the current game on DGS before retrying. Private notes and conditional moves are excluded from imported records.

For local game files, choose multiple records to switch between them. **Save SGF** exports a portable copy. Keep the original files for information such as chat that may not convert. Public game links contact the named service. Local file review works offline.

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

During engine startup, **Queue review** saves your selection in the current tab. Keep the tab open. Analysis begins automatically when KataGo is ready. You can cancel while waiting. **Review in Studio** uses the same queue for imported records.

KataGo analysis values sent by the server use Black’s perspective. Standard game review defaults to 125 visits per position. In **AI review → Depth**, choose **Quick** to cap game reviews at 24 visits. Quick is useful for spotting large swings, but the evaluations are less precise. Switch back to Standard and select **Review game** to run a deeper pass. Live analysis keeps the visit count from Settings.

The app saves finished positions to the browser session every 12 positions and when you cancel. **Review remaining** resumes a partial review, including after reopening in the same browser at the same local address. It rechecks positions with fewer visits than the selected budget. Changing the player filter only changes the list of drops.

`maxTime` limits seconds per analyzed position, with `0` disabling the time limit. The server stores settings in `app/data/settings.json`. Empty engine path settings use the managed installation under `app/engine/`.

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
