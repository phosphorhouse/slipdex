# Changelog

All notable changes to Slipdex are documented in this file.

## [Unreleased]

### Added
- **Studio rebuilt around cards:** The first view lists all cards of every vault, newest first, next to one open card that answers whether it is still true, where it came from and whether agents use it. Review collects agent suggestions, contradictions, expired cards and lookalikes. "What agents see" shows the exact start-up summary and search answer. Map, personal details, vaults, sessions, import and export, and settings are under More. Former addresses (`#constellation`, `#slips`, `#hygiene`) still work.
- **`GET /api/v1/cards` and `GET /api/v1/start-summary`:** A newest-first list over all readable vaults with filters, and the start-up summary of a project.
- **"Both are right":** A pair of cards that only looks like a contradiction can be settled, and it does not come up again. Only a person can settle a pair, links and notes stay as they are, and the pair comes back when one of the cards says something else.
- **`slipdex audit <file|folder>`:** Checks a rules file for secrets and weak entries.
- **Recall fixture (`tests/fixtures`):** Loosely worded English and Turkish questions with expected answers.

### Changed
- **Search understands loosely worded questions:** Word forms, Turkish endings and common synonyms match. Hits that share only some words are marked `"match": "partial"` and limited in number.
- **Studio opens a large memory without waiting for the checks:** Cards appear first. With 2,000 cards the checks themselves take about 0.5 s instead of 3.5 s.
- **The Studio client is split into files under `public/client/`.** There is still no build step and no runtime dependency.
- **Pinned entries belong to the owner:** An agent that wants to change, archive, replace or restore a pinned entry creates a suggestion, as it already did for checked entries.
- **Agents see their own project only:** Suggestions, audits, counts, packs and the start-up summary leave out other projects. `--vault project:<slug>` still opens one by name.
- **An import without `--vault` puts each entry back where it belongs,** and is saved completely or not at all. A broken line in a backup stops the import. An agent only gets into its own project this way.
- **A search inside a project folder covers that project,** as the access rules say. Before, `recall` and `context-pack` needed `--project`.
- **Private vaults stay private in copies:** An export notes that an entry comes from a private vault. An import does not put it into an open one unless the owner chooses that vault.
- **`compact`, `vault list`, `packs sync` and `doctor` leave other projects alone** when an agent runs them. Naming a project with `--vault` still works for `compact`.
- **`supersede` keeps what you do not name:** Files, alternatives, tags, fix, rationale, pin and end date come over from the old entry.
- **Review shows what a "yes" does:** Suggestions to archive, restore or replace a card say so, changed fields such as files, pin and end date are listed, and notes that come with a suggestion are visible. Similar cards are shown in full.

### Fixed
- Private notes stay in the private vault when an imported row also names a project.
- End dates and trial marks survive export and import, in every format that can carry them. Rule files for agents leave out expired entries.
- `handoff save --out` writes only `.md` and `.txt` files and replaces only an earlier handoff, and a failed save leaves the earlier handoff in place.
- An entry that was replaced, restored and replaced again knows its successor.
- An agent can no longer name a successor for a checked or pinned entry through a link.
- The Studio demo reads and writes only its own sample folder.
- An answer in Studio counts for the version on the page. If the card changed since then, the page loads it again.
- Studio replaces a card in one step, so a failure can no longer leave two active cards, and late answers no longer cover the card that is open now.
- A question without a subject, such as "what did we decide", returns nothing instead of unrelated entries.
- `--verified` searches all checked entries and not only the first matches.
- A large import is about four times as fast.
- Two processes can create the same vault at the same moment.
- Checked and locked entries, link notes and link dates survive every export format that can carry them. A new export into the same Claude Memory folder removes notes that Slipdex wrote and that nobody changed since.
- A word in a question matches word forms and not every word that starts the same: "soft" no longer finds "software", and Turkish nouns are found in every case.
- Expired entries no longer appear in search, memory packs and the start-up summary.
- The start-up summary shows newly pinned rules, the pack of the current project and the next step of the last handoff.
- Audits, conflict checks and the suggestion inbox cover every readable vault, not only `engineering`.
- A title that was made from the text follows a correction of the text.
- Handoffs keep branch, summary, blockers and next steps.
- Import of the older `brain.db` keeps project and state.
- Import and export in Studio understand `~`, and a missing path gives a clear message.
- Session files that name the tool or the title on each line are listed with them.
- The JSON Canvas export contains the text of the cards.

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
