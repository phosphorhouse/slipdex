# Changelog

All notable changes to Slipdex are documented in this file.

## [0.5.0] - 2026-12-22

Slipdex now has a Studio that you can read like a stack of cards, a search that understands how people ask, and clearer borders: what is private stays private, and what you checked or pinned stays yours.

### Before you update
- **Private vaults only go into a JSONL backup.** Rule files, Claude and MCP memory and Obsidian notes are read by agents and other programs, so `slipdex export` no longer writes a private vault into them. Use `--format native-jsonl`.
- **An agent only imports what is certainly open.** The entry and the vault must both be open, and the vault must already exist. Backups from earlier versions do not say whether an entry was private, so you have to import those yourself, in Studio or in your own terminal.
- **A private project vault opens only by name.** `--project shop`, or working in the folder of `shop`, no longer opens it for an agent, neither to read nor to write, even with an active lease. Use `--vault project:shop`.
- **Agents see their own project.** Lists, suggestions, audits, clean-up and the start-up summary leave out other projects. `--vault project:<slug>` still opens an open one.

### New
- **A new Studio.** It starts with all your cards, newest first. An open card tells you whether it is still true, where it came from and whether agents use it. **Review** collects what needs your decision. **What agents see** shows the exact text an agent gets. Everything else is under **More**, and old links still work.
- **"Both are right."** When two cards only look like a contradiction, you can say so. The pair comes back only if one of the cards changes.
- **`slipdex audit <file|folder>`** checks a rules file for secrets and weak entries.
- **For tools:** `GET /api/v1/cards` lists cards from all readable vaults, and `GET /api/v1/start-summary` returns the start-up summary of a project.

### Better
- **Search understands loose questions** in English and Turkish: word forms, endings and common synonyms. A hit that shares only some words is marked as partial, and a question without a subject returns nothing instead of random cards.
- **Search looks into the project you are in,** without `--project`.
- **Pinned cards are yours.** An agent that wants to change, archive, replace or restore one makes a suggestion, as it already did for checked cards.
- **Review shows what a "yes" does,** with every field that would change.
- **An import is saved completely or not at all,** and each card goes back into the vault it came from. A large import is about four times as fast.
- **Replacing a card keeps what you do not mention:** files, tags, alternatives, fix, rationale, pin and end date.
- **Studio opens a large memory at once.** With 2,000 cards, the checks behind it take about 0.5 s instead of 3.5 s.
- **Cards no longer wait for past sessions.** Studio shows the cards first and looks for conversations afterwards. Finding Antigravity conversations no longer reads every folder around them.

### Fixed
- Private notes stay in the private vault, also when an imported row names a project.
- End dates, trial marks, checked and locked marks, and notes on links survive every export format that can hold them.
- Expired cards no longer show up in search, memory packs, rule files and the start-up summary.
- A card that was replaced, restored and replaced again knows its successor. An agent cannot name another one for a card that you checked or pinned.
- An answer in Studio counts for the version that you saw. If the card changed since then, Studio loads it again.
- Replacing a card in Studio is one step, so a failure cannot leave two active cards.
- The Studio demo reads and writes only its own sample folder.
- Handoffs keep branch, summary, blockers and next steps. `handoff save --out` writes only `.md` and `.txt` files and replaces only an earlier handoff.
- A new Claude Memory export removes its own old notes and leaves the ones that somebody edited.
- Audits and suggestions cover every readable vault, not only `engineering`.
- Two processes can create the same vault at the same moment, and commands that only read no longer create files in an empty data folder.
- Import of the older `brain.db` keeps project and state. Import and export in Studio understand `~`.
- The JSON Canvas export contains the text of the cards.

### Known limits
- Exporting to the same Obsidian folder again leaves the notes of deleted cards there. Importing Obsidian or MCP files into the store they came from adds the cards a second time.
- A new Cursor export can remove a rule file that Slipdex wrote, also after you edited it.
- A few word forms are not matched yet, such as "cache" and "caching".
- Studio follows a link above a session folder, for example at `.claude`, `.codex` or `.gemini/antigravity`, so that people who moved such a folder to another disk still see their sessions. The session folder itself and everything inside it must not be a link.

## [0.4.4] - 2026-12-09

### Added
- **Windows desktop app (`src-rust/src-tauri`):** Optional Tauri v2 shell (`Slipdex.exe`, about 3.5 MB) that starts Slipdex Studio in its own `1380x880` window with a signed-in session from the one-time `/launch/<code>` link. It includes a tray menu (`Open Slipdex Studio`, `Open in Browser`, `Quit`), single-instance focus, and a Windows Job Object so the Node.js server never outlives the app. The app runs a private Studio server on an ephemeral `127.0.0.1` port, and its window may load only that exact port and the bundled splash page. When Node.js `>= 22.13.0` or Slipdex is missing, the window shows the install steps and a Retry button.
- **`slipdex ui --stdio-control`:** Private stdin control channel for the desktop shell. In this mode the CLI binds an ephemeral port unless `--port` is given (it ignores `SLIPDEX_PORT` and the default `4377`), never attaches to a running singleton, and never writes, replaces, or removes `studio-runtime.json`, so an existing CLI or desktop-shortcut Studio keeps running and stays reusable. An `open-browser` line opens a fresh one-time launch link in the default browser, and closing stdin shuts the server down cleanly. Launch codes still never travel over HTTP.
- **Release build script (`src-rust/build-windows.ps1`):** Finds the MSVC linker automatically, runs `cargo clippy` / `cargo test`, builds Tauri in production mode (`custom-protocol`, so no build folder path is embedded), remaps checkout, cargo, rustup, and user profile paths (`--remap-path-prefix`, `/PDBALTPATH:%_PDB%`), fails with exit code 1 if a privacy scan (ASCII/UTF-8 and UTF-16LE) still finds a local path or user name in the binary (printing only categories and counts), keeps `slipdex.exe` under 15 MB, and with `-OutDir` writes `Slipdex-v<version>-windows-x64.exe`, a portable `.zip`, a source `.zip`, and `SHA256SUMS.txt`.

### Fixed
- **Topbar brand alignment:** The brand icon, the `slipdex` wordmark, and the `STUDIO` label now share one vertical center in Studio and the static demo (light and dark, desktop and mobile). Each label is trimmed to its glyph band with `text-box`, which replaces a fixed `3px` offset.
- **Hermetic Studio client tests:** The served-client launch tests now use an isolated home folder, so session discovery no longer scans real agent transcripts and the 5 second test timeout holds on large machines.

### Known limits
- Window-only display settings (theme, compact sidebar, reduced motion) are stored per origin, so they start from their defaults on each desktop app launch. Language and graph settings sync through the server.

### Changed
- Version tests now check `VERSION` against `package.json` instead of a fixed string.
