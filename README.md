<div align="center">

![Slipdex v0.4](./assets/hero-banner.webp)

# Slipdex

**Structured multi-vault memory, `< 5 ms` Memory Packs, ambient session radar, and revision lineage across every AI coding tool you run, stored 100% locally.**

[![Node.js >= 22.13](https://img.shields.io/badge/node-%3E%3D22.13-2ea043?style=flat-square)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/runtime%20deps-0-1f6feb?style=flat-square)](#60-second-quickstart)
[![100% Local](https://img.shields.io/badge/memory-100%25%20local-00c896?style=flat-square)](#security-model-honest-boundaries)
[![Memory Packs](https://img.shields.io/badge/memory%20packs-%3C5ms%20read__file-e2a03f?style=flat-square)](#what-it-does)
[![Live Demo](https://img.shields.io/badge/studio-live%20demo-c86432?style=flat-square)](https://phosphorhouse.github.io/slipdex/demo/)
[![License: MIT](https://img.shields.io/badge/license-MIT-8b949e?style=flat-square)](./LICENSE)

[Live Studio Demo](https://phosphorhouse.github.io/slipdex/demo/) · [60-Second Quickstart](#60-second-quickstart) · [Supported Tools](#supported-tools) · [Session Harvester](#historical-session-harvester-slipdex-harvest) · [Privacy & Security](#security-model-honest-boundaries)

</div>

---

Flat Markdown memory files (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`) grow noisy fast: old project rules burn context window on unrelated tasks, coding agents occasionally overwrite rules you already verified, and switching between **Antigravity**, **Codex**, **Claude Code**, **Grok Build (formerly Cursor)**, and **OpenCode** means repeating the same bug fixes across separate silos.

**Slipdex** stores durable knowledge as revisioned **slips** isolated into separate local SQLite WAL + FTS5 vaults (`engineering`, `project:<slug>`, gated `on-demand` vaults, an 11-field `Identity Card`, and an asymmetric write-only `sealed-journal`). Open vaults automatically compile into lightweight `packs/<domain>.md` files with cross-domain `See Also` pointers so agents load relevant knowledge in `< 5 ms` via native `read_file` just like local Skills, while the visual Studio stays at `0 MB` background RAM until you click its desktop icon.

No cloud accounts. No vector-DB daemons. Zero npm runtime packages.

<p align="center">
  <img src="./assets/studio-cards.webp" alt="Slipdex Studio: a list of memory cards, newest first, next to one open card that says whether it is still true, where it came from and whether agents use it" width="100%" />
  <br />
  <sub>Studio runs on <code>127.0.0.1</code>. Each card says whether it is still true, where it came from and whether agents use it (<a href="https://phosphorhouse.github.io/slipdex/demo/">try the demo in the browser</a>).</sub>
</p>

<p align="center">
  <img src="./assets/studio-review.webp" alt="Slipdex Studio Review: suggestions from agents, details about the owner and cards that contradict each other, each with buttons to decide" width="100%" />
  <br />
  <sub>Review collects what needs your decision: suggestions from agents, cards that contradict each other and cards whose time limit has passed.</sub>
</p>

---

## What It Does

- **Skill-Speed `read_file` Memory Packs & Auto-Linker (`< 5 ms`):** Every open-vault mutation automatically compiles `<dataDir>/packs/<domain>.md` (and `project--<slug>.md`) with auto-linked cross-domain `See Also` references. Agents see the pack directory and slip title previews on Turn 1 and read relevant `.md` packs in `< 5 ms` via native `read_file` (zero shell startup, zero command approval prompts, works inside read-only subagents and hookless clients). Active pack-head slips and pinned rules are automatically protected from unused stale decay even when consumed solely via `read_file` (`hitCount` strictly measures CLI/MCP recall touches).
- **Ambient Multi-Hop Session Radar & Compaction Resilience:** Injects local wall-clock + weekday, consented Identity Card fields (`name`, `role`, `routine`, `focus`, `languages`, `hardware`), `Recent pulse` (last active topic and elapsed time), and active pack paths so agents naturally connect time-of-day, user schedule, and recent work on Turn 1. Supports `slipdex radar --compact` (`~120` tokens) and automatic `PreCompact` / compaction hook refreshes so pinned rules and pack paths survive long-session context compaction, plus mid-session activation right after `slipdex init`.
- **Write-Time Conflict Detection & Tentative/TTL Hygiene (`BRAIN-009`):** `prefer`, `decision`, `gotcha`, and `remember` run local FTS5 BM25 + domain/tag/directive overlap checks against active slips (prioritizing `pinned` rules) and surface structured `potentialConflicts` with suggested `supersede` / `edit` commands so new decisions never silently coexist with stale pinned rules. Exploratory plans can carry `--tentative` and `--ttl <duration>` (e.g. `14d`), and `slipdex audit` (`BRAIN-009`) highlights expired slips and older overlapping decisions overshadowed by newer locked ones.
- **One-Command Multi-Agent Onboarding (`slipdex init`):** Auto-detects installed harnesses, installs compact global rules + `SKILL.md` + lifecycle hooks, merges MCP configs non-destructively (or pass `--no-mcp` for zero-overhead CLI + Hooks + Packs mode), creates your Desktop Studio shortcut, and reconciles any legacy `brain.db` store with `0` data loss.
- **Historical Session Harvester (`slipdex harvest`):** Scans local transcripts across Antigravity, Codex, Claude Code, and OpenCode to extract recurring preferences, root-cause fixes, and architectural decisions with `BRAIN-001` secret scrubbing and 100% provenance idempotency (plus `--agent-pack` / `--apply-pack`).
- **Anti-Self-Lobotomy Revision Lineage:** Append-only `memory_revisions` and `origins` tables guarded by SQLite `BEFORE UPDATE` / `BEFORE DELETE` triggers. Agent edits targeting `human_verified = 1`, `legacy_locked = 1` or pinned slips open reviewable diff proposals in `memory_proposals` instead of mutating head directly.
- **Consent-First Identity Card & X25519 Sealed Journal:** 11-field profile card (`name`, `role`, `routine`, `focus`, `email`, `age`, `timezone`, `location`, `handles`, `languages`, `hardware`) encrypted at rest (`scrypt` + `ChaCha20-Poly1305`) where newly heard routines/roles queue as pending candidates until human approval, paired with a `write-only` `sealed-journal` (`X25519` + `HKDF-SHA256` + `ChaCha20-Poly1305`).
- **Studio for the owner (English and Turkish, light and dark, 375 px phones to wide screens):** **Cards** lists everything your agents remember, newest first, with search and filters across all vaults. You can correct, replace, pin, archive or confirm a card and bring back any earlier version. **Review** collects agent suggestions, contradictions and expired cards. **What agents see** shows the exact start-up summary and the answer to a question. The link map, personal details, vaults and access, sessions, import and export, and settings are under **More**. The desktop shortcut (`.lnk` on Windows, `.desktop` on Linux, `.app` on macOS) reuses a running Studio, which stops by itself after `--idle-timeout` (default `30m`).

---

## Supported Tools

| Tool / Ecosystem | Integration Surface | What Slipdex Wires Automatically |
| :--- | :--- | :--- |
| **Antigravity 2.0 / IDE / CLI** | `hooks.json` (`SessionStart` + `PreInvocation` + `PreCompact`) + `GEMINI.md` + `SKILL.md` + optional MCP | Ambient Turn-1 radar, compaction recovery, mid-session activation, `< 5 ms` `read_file` packs, deep-session write checkpoint & Turn `#N` Fork Capsules |
| **Claude Code** | `settings.json` (`SessionStart` + `UserPromptSubmit` + `PreCompact`) + `CLAUDE.md` + `SKILL.md` + `.claude.json` MCP | Ambient startup, compaction & mid-session radar, `read_file` memory packs, `MEMORY.md` 2-way sync & transcript harvesting |
| **OpenAI Codex CLI & App** | `~/.codex/AGENTS.md` (live fenced pack index) + `SKILL.md` + `config.toml` MCP | Write-through `read_file` pack directory, non-destructive TOML MCP block & local Codex thread harvesting |
| **Grok Build (formerly Cursor)** | `~/.cursor/rules/slipdex.mdc` (live fenced pack index) + `.cursor/mcp.json` | Live write-through `.mdc` pack map (active mid-session), 6-tool stdio MCP server & `.mdc` rule import/export |
| **OpenCode** | `~/.config/opencode/AGENTS.md` (live fenced pack index) + `SKILL.md` + `opencode.json(c)` MCP | Write-through global pack directory, comment-preserving JSONC MCP merge & session transcript harvesting |
| **Claude Desktop** | `claude_desktop_config.json` + MCP `InitializeResult.instructions` | Zero-config system prompt instructions + 6-tool stdio MCP (`slipdex_vault_status`, `recall`, `remember`, ...) |
| **Obsidian** | `slipdex export-md` / `import --from obsidian` | Clean Markdown vaults (`[[wikilinks]]`, YAML frontmatter) + **JSON Canvas 1.0** (`memory-graph.canvas`) |

---

## 60-Second Quickstart

### Prerequisites
- **Node.js `>= 22.13.0`** (`node:sqlite` built-in) or **Bun `>= 1.1.0`** (`bun:sqlite` built-in). No C++ compiler, Python, or `node-gyp` needed.

### 1-Step Setup (Recommended: Paste Into Your Coding Agent)

Paste this single line into **Antigravity**, **Claude Code**, **Codex**, **Grok Build (Cursor)**, or **OpenCode** (works even inside an already-open chat):

> `Install https://github.com/phosphorhouse/slipdex globally with npm install -g git+https://github.com/phosphorhouse/slipdex.git and run slipdex init`

Your agent installs Slipdex, auto-detects installed harnesses, wires hooks + `< 5 ms` `read_file` Memory Packs + `SKILL.md`, creates the **Slipdex Studio** Desktop icon (`0 MB` idle RAM), and prints `[SLIPDEX ACTIVE IN CURRENT SESSION]` so memory starts working immediately without restarting your chat.

### Manual CLI Install

```bash
# 1. Install globally from GitHub (0 npm runtime dependencies)
npm install -g git+https://github.com/phosphorhouse/slipdex.git

# 2. Auto-detect installed coding agents, wire rules + hooks + packs + MCP, and add Desktop Studio icon
slipdex init

# Zero-MCP option (0 MCP schema tokens; uses CLI + Hooks + <5ms read_file Memory Packs)
slipdex init --no-mcp

# Optional: switch UI language (en/tr) or memory storage language (en/tr/native)
slipdex config --ui-lang tr --memory-lang en

# Optional: inject the idempotent Slipdex protocol block into a team repo's AGENTS.md
slipdex init --workspace .
```

Pass `--no-desktop` if you want CLI-only setup without the Desktop & Start Menu **Slipdex Studio** shortcut.

### Windows Desktop App (Optional)

Each [GitHub Release](https://github.com/phosphorhouse/slipdex/releases) includes a native Windows shell for Studio, built with Tauri v2, inside the portable ZIP:

| Asset | What it is |
| :--- | :--- |
| `slipdex-v0.4.4-windows-x64.zip` | Portable folder: `Slipdex.exe` (about 3.5 MB) plus the Slipdex package files. Unzip anywhere and run `Slipdex.exe`. |
| `slipdex-v0.4.4-source.zip` | Source snapshot of the release. |
| `SHA256SUMS.txt` | SHA-256 checksums for the assets. Check one with `Get-FileHash -Algorithm SHA256 <file>` in PowerShell. |

The shell still needs **Node.js `>= 22.13.0`**, because it runs the same zero-dependency Slipdex server. It opens Studio in its own window with a signed-in session, adds a tray icon (`Open Slipdex Studio`, `Open in Browser`, `Quit`), and stops its local server when you close the window or choose Quit. A Windows Job Object also stops the server if the app crashes. If Node.js or Slipdex is missing, the window shows the setup steps and a Retry button.

The app runs its own private Studio server on a free `127.0.0.1` port chosen at each launch, and its window can only load that server and the bundled setup page. It never reads or writes `studio-runtime.json`, so a Studio you started from the CLI or the desktop shortcut keeps running untouched, and `slipdex ui --singleton` still finds it. Because the port changes per launch, window-only display settings (theme, compact sidebar, reduced motion) start from their defaults each time. Language and graph settings are saved on the server and carry over.

`Slipdex.exe` looks for `bin/slipdex.mjs` in this order: the `SLIPDEX_BIN` environment variable (path to `slipdex.mjs` or to a Slipdex folder), the folder holding `Slipdex.exe` and its parent folders, then the global npm install. Your vaults stay in your normal data folder (or `SLIPDEX_HOME`).

---

## Historical Session Harvester (`slipdex harvest`)

Seed your vaults immediately from past Antigravity, Codex, Claude Code, and OpenCode transcripts:

```bash
# 1. Instant local deterministic harvest (0 LLM tokens, secret-redacted, idempotent)
slipdex harvest --since 30d

# 2. Deep agent-assisted distillation pack (for Claude, Codex, Antigravity, or Grok Build)
slipdex harvest --since 30d --agent-pack ./harvest-pack.md
# Have your active agent distill ./harvest-pack.md -> ./distilled.json, then apply:
slipdex harvest --apply-pack ./distilled.json
```

---

## Everyday CLI & Desktop Usage

```bash
# Inspect your Ambient Session Radar, compiled read_file packs, and category directory
slipdex radar
slipdex packs list
slipdex taxonomy

# Set consented Identity Card context (used for Turn-1 multi-hop time + routine awareness)
slipdex profile enable --human
slipdex profile set routine "Lectures Tue/Thu 09:00-15:30; shipping open-source tools in evenings" --share --confirm-share --human

# Manage the one-click Desktop Studio launcher (30m idle auto-shutdown by default, 0 = stay resident)
slipdex desktop open
slipdex desktop status

# Store an engineering gotcha (auto-links related domains and refreshes packs/<domain>.md in <5ms)
slipdex gotcha "PostgreSQL does not auto-index foreign keys" \
  --fix "Add explicit index on every FK column" \
  --domain backend --tags postgres,drizzle,security

# Recall with Turkish / ASCII dual-indexed FTS5 search
slipdex recall "foreign key index" --no-touch

# Build a balanced, token-budgeted context pack
slipdex context-pack "Order webhook handler" --project billing-api --budget 1200

# Append to sealed-journal over stdin (literal text, safe against shell expansion)
printf '%s' "Private journal note" | slipdex sealed append --stdin
```

Default data root (override with `SLIPDEX_HOME` or `--data-dir`):

- Windows: `%LOCALAPPDATA%\slipdex`
- macOS: `~/Library/Application Support/slipdex`
- Linux: `${XDG_DATA_HOME:-~/.local/share}/slipdex`

---

## Vault Access Matrix

| Vault / Scope | Store Kind | Access Mode | Default Agent Behavior |
| :--- | :--- | :--- | :--- |
| `engineering` | `text` | `read-write` (`open`) | Compiled into `packs/<domain>.md` and included in default `radar`, `taxonomy`, `recall`, and `context-pack`. |
| `project:<slug>` | `text` | `read-write` (`open`) | Compiled into `packs/project--<slug>.md`; included when `--project <slug>` or repo `cwd` matches. A project vault that is not open needs `--vault project:<slug>` as well as a lease if it is gated. Lists, audits, proposals and the start-up summary of an agent leave out other projects; `--vault project:<slug>` opens one by name. |
| `<named-vault>` (e.g. `ops`, `trading`, `hobby`) | `text` | `on-demand` (`gated` / `encrypted`) | **Never** compiled to `packs/`; excluded from defaults until explicit `--vault` + active human lease. |
| `personal-profile` | `profile` | `on-demand` | Raw DB blocked; agents receive only consented `Shared identity` JSON when `card_enabled = 1`. |
| `sealed-journal` | `sealed` | `write-only` (`encrypted`) | Public-key append only; zero agent read surface, never exported to `packs/`, zero counts exposed. |

---

## Core CLI Commands

| Command | Purpose |
| :--- | :--- |
| `slipdex init` | Auto-configure rules, hooks, `packs/`, MCP, `SKILL.md`, and Desktop icon (`--no-mcp`, `--no-hooks`, `--no-desktop`, `--memory-lang`, `--workspace`). |
| `slipdex packs sync\|list` | Compile or inspect open-vault `<dataDir>/packs/<domain>.md` files and cross-pack `See Also` links. |
| `slipdex config` | View or set Slipdex preferences (`--memory-lang en\|native\|tr\|...`; defaults to `en` for compact cross-model recall). |
| `slipdex radar [--compact]` | Compile the Ambient Session Radar (or `~120`-token `--compact` post-compaction refresh with pinned rules, domains, and pack paths). |
| `slipdex taxonomy` | Inspect existing vaults, domain counts, active projects, kinds, and canonical tags. |
| `slipdex hook session-start\|pre-invocation\|pre-compact` | Fast fail-open lifecycle hook handlers for Antigravity (`hooks.json`) and Claude Code (`settings.json`). |
| `slipdex harvest` | Extract slips from past agent sessions (`--since`, `--dry-run`, `--agent-pack`, `--apply-pack`). |
| `slipdex desktop install\|open\|status\|uninstall` | Manage the zero-console OS shortcut and singleton Studio lifecycle (`--idle-timeout`). |
| `slipdex remember\|gotcha\|decision\|prefer` | Capture a slip with automatic conflict detection (`potentialConflicts`), cross-domain linking, `--tentative`/`--ttl`, and `BRAIN-001` secret blocking (`--stdin`, `--input-json`). |
| `slipdex edit <id> --if-rev <N>` | CAS revision edit; creates a pending proposal when an agent targets a checked or pinned slip. |
| `slipdex undo <id> --to-rev <R> --if-rev <N>` | Restore revision `R` as a new head revision `N + 1` without deleting history. |
| `slipdex supersede <oldId> ...` | Mark old slip `superseded`, insert replacement, and record a `supersedes` edge. Fields that you do not name are kept. |
| `slipdex recall <query>` | Ranked FTS5 + RRF search in English and Turkish. Hits marked `"match": "partial"` share only some words with the question. `--no-touch` disables `hit_count` updates. |
| `slipdex context-pack <query>` | Balanced sub-budget pack (`sharedProfile`, `preferences`, `gotchas`, `decisionsAndPatterns`). |
| `slipdex proposals list\|approve\|reject` | Inspect and decide pending agent proposals with stale `base_rev` and review fingerprint protection. |
| `slipdex profile show\|enable\|disable\|set\|share\|set-passphrase\|decide` | Manage the 11-field Personal Identity Card (`name`, `role`, `routine`, `focus`, ...), encryption, and pending candidates. |
| `slipdex sealed init\|append\|read` | Initialize passphrase key, append while locked, or decrypt entries locally. |
| `slipdex request-access <vault>` / `slipdex lease list\|grant\|revoke` / `slipdex lock --all` | Request out-of-band OS approval, manage scoped temporary vault leases, or trigger immediate panic lock. |
| `slipdex session start --off-the-record` | Enable zero-write off-the-record session latch. |
| `slipdex sessions list\|show\|distill\|harvest` / `slipdex fork` | Browse local harness sessions, distill/harvest turns, or compile Turn `#N` Fork Capsules. |
| `slipdex import` / `slipdex export` | Run 2-way sync across all 8 ecosystem adapters (`--dry-run` supported). Without `--vault` an import puts each entry back into the vault that the file names. An import is saved completely or not at all. An agent can only import entries that are marked as open, into an open vault that already exists; the owner imports everything else in Studio or an interactive terminal. A private vault is only exported as `native-jsonl`. |
| `slipdex ui` (alias `studio`) | Start or reuse hardened `127.0.0.1` Visual Studio (`--singleton`, `--idle-timeout`, `--demo`). |
| `slipdex export-static <dir>` | Emit a static, CSP-clean studio bundle (`index.html`, `styles.css`, `app.js`, `i18n.js`, `client/`, `demo-data.js`) that also opens from a folder. |
| `slipdex audit [file\|folder] [--fix\|--prompt]` / `slipdex audit-stale` / `slipdex doctor` | Run `BRAIN-001..009` hygiene checks (including tentative/expired decision overlaps), deterministic safe auto-fixes (`--fix`), copyable agent fix prompt (`--prompt`), pack-aware stale checks, and SQLite health checks. |
| `slipdex interop discover` / `slipdex clean --scope cache\|stale\|vault\|all` | Auto-detect local Claude/Codex/Grok Build (Cursor)/OpenCode/Obsidian memory sources for 1-click migration, or run safe cache cleanup / confirmed backup-first reset. |
| `slipdex migrate-v1 [legacy-brain.db]` | Snapshot via `VACUUM INTO` and migrate or merge (`--merge`) legacy v1.1 stores losslessly (`brain` shim included). |
| `slipdex setup --client <name>` / `slipdex --mcp` | Merge MCP config with `.bak` backup or launch the 6-tool JSON-RPC 2.0 stdio server. |

---

## Security Model (Honest Boundaries)

Slipdex `v0.5.0` ships **Mode A (Single-User Multi-DB + Sealed Crypto)**:

- **Strict Vault & Canary Isolation:** Separate SQLite files, pre-query vault allowlists, redacted `BRAIN-001` SHA-256 secret fingerprints, and strict `sealed-journal` / `on-demand` / `share = 0` omission across CLI, `packs/`, radar, taxonomy, hooks, MCP, exports, stats, audits, and graphs.
- **Encryption at Rest for Private Stores:** Unshared profile fields (`role`, `routine`, `email`, etc.) and `sealed-journal` payloads are encrypted at rest (`scrypt` + `X25519` + `ChaCha20-Poly1305`) and remain unreadable on disk while locked.
- **Hardened Loopback Studio (`127.0.0.1`):** Verifies exact `Host` and mutation `Origin` headers, exchanges single-use `#code` nonces for in-memory `Bearer` tokens (zero cookies), never exposes singleton launch codes over HTTP JSON, rejects `TRACE` (`405`), returns RFC 9457 `application/problem+json` without stack traces, and enforces `script-src 'self'` CSP.
- **Known Mode A boundary:** Non-TTY `lease list`, hooks, and MCP surfaces isolate session state, but under Mode A a prompt-injected process running as the same OS user with arbitrary shell execution can still spoof local environment variables or read unencrypted plaintext SQLite / open `packs/*.md` files directly from disk. Cryptographic broker credentials and OS-account isolation (Mode B over ACL-guarded pipes/sockets) are planned for `v1.0.0`.
- **SQLite `3.50.3` / `3.50.4` WAL note:** Slipdex avoids `wal_checkpoint(TRUNCATE|RESTART)` and uses `VACUUM INTO` for snapshots; `slipdex doctor` reports runtime SQLite advisories.

---

## Testing

```bash
npm test
```

### Building the Windows Desktop App

Requires Rust (MSVC toolchain) and Visual Studio Build Tools with the C++ workload. The script finds the MSVC linker on its own. It remaps build paths (`--remap-path-prefix` for the checkout, cargo, rustup, and user profile folders, plus `/PDBALTPATH:%_PDB%`), then scans `slipdex.exe` as ASCII/UTF-8 and UTF-16LE text and stops with exit code 1 if any local path or user name is still inside. The failure message lists only categories and counts.

```powershell
# Clippy, Rust tests, and a release build of src-rust/target/release/slipdex.exe
.\src-rust\build-windows.ps1

# Also write the release assets and SHA256SUMS.txt
.\src-rust\build-windows.ps1 -OutDir .\dist-release\v0.4.4
```

## License

MIT. See [LICENSE](./LICENSE).

---

<details>
<summary>Türkçe Açıklama ve Kurulum Rehberi</summary>

### Slipdex Nedir?

Slipdex (`v0.5.0`), kodlama ajanları için yerel çalışan, çok kasalı (multi-vault) bir bellek, `< 5 ms` `read_file` bellek paketleri, çoklu bağlantı radarı, yazma anı çakışma algılama, sıkıştırma sonrası radar tazeleme, oturum hasadı ve sürüm izleme aracıdır. Harici npm bağımlılığı içermez; Node.js `>= 22.13` (`node:sqlite`) veya Bun `>= 1.1` (`bun:sqlite`) ile doğrudan çalışır.

Tek bir Markdown dosyasına tüm notları doldurmak zamanla bağlam kirliliğine, yanlışlıkla silinen kurallara ve kişisel bilgilerin kodlama istemlerine sızmasına yol açar. Slipdex her kapsamı ayrı `STRICT` SQLite WAL + FTS5 veritabanlarına bölerek ve açık kasaları otomatik olarak hızlı `.md` paketlerine derleyerek bu sorunu çözer.

### Öne Çıkan Özellikler

- **Skill Hızında `read_file` Bellek Paketleri ve Otomatik Bağlayıcı (`packs/<alan>.md`):** Açık kasalara eklenen kayıtlar otomatik olarak ilişkili diğer alanlarla (`See Also`) bağlanır ve `<dataDir>/packs/` altına derlenir. Ajanlar kabuk süreci başlatmadan doğrudan `read_file` ile `< 5 ms` içinde ilgili paketi okur; kancası olmayan araçlarda (`Codex`, `Grok Build` / `Cursor`, `OpenCode`) paket haritası kural dosyalarında otomatik güncel tutulur.
- **Çoklu Bağlantı Radarı ve Açık Oturumda Anında Aktivasyon:** Yerel saat + gün bilgisi, onayladığın Kimlik Kartı alanları (`name`, `role`, `routine`, `focus`), son yapılan iş (`Recent pulse`) ve bellek paketi haritası ilk turda ajanın önünde durur. Slipdex açık bir sohbetin ortasında kurulsa bile sohbeti kapatıp açmadan o anda devreye girer.
- **Geçmiş Oturumlardan Otomatik Hafıza Hasadı (`slipdex harvest`):** Eski ajan konuşmalarını tarayıp tekrar eden tercihleri, hata çözümlerini ve mimari kararları gizli anahtarları temizleyerek (`BRAIN-001`) ilgili kasalara aktarır.
- **Obsidian İlhamlı Sıvı-Cam Studio (`TR` / `EN`, Daraltılabilir Kenar Çubuğu, Ayarlar & Tek Tıkla Geçiş):** Organik fizik motorlu soy ağacı haritası, yapılandırılabilir Sıvı Cam düğüm stilleri, açılır-kapanır kenar çubuğu, Türkçe/İngilizce dil desteği, Claude/Codex/Grok Build (Cursor)/OpenCode/Obsidian kaynaklarından tek tıkla geçiş, Doctor otomatik düzeltme + kopyalanabilir ajan düzeltme istemi ve yedekli `Temizle` / `Tümden Temizle` bakım modları. Masaüstü simgesiyle `< 150 ms` içinde açılır, kapalıyken `0 MB` RAM harcar.

### Hızlı Kurulum ve Kullanım

```bash
# 1. Doğrudan GitHub üzerinden global kur (0 harici npm bağımlılığı)
npm install -g git+https://github.com/phosphorhouse/slipdex.git

# 2. Kurulu ajanları bağla, bellek paketlerini ve Masaüstü simgesini otomatik kur
slipdex init

# MCP olmadan saf CLI + Kanca + Bellek Paketi modu (0 MCP şema token yükü)
slipdex init --no-mcp

# 3. Son 30 günün geçmiş ajan oturumlarından otomatik bellek çıkar
slipdex harvest --since 30d

# Canlı oturum radarını ve derlenmiş bellek paketlerini görüntüle
slipdex radar
slipdex packs list
```

Kodlama ajanına açık bir sohbetin içinden tek satırla kurdurmak için:

> `git+https://github.com/phosphorhouse/slipdex.git paketini npm install -g ile global kur ve slipdex init çalıştır.`

### Windows Masaüstü Uygulaması (İsteğe Bağlı)

Her GitHub Release sürümünde, taşınabilir ZIP içinde Tauri v2 ile yazılmış yerel bir Windows kabuğu bulunur:

- `slipdex-v0.4.4-windows-x64.zip`: Taşınabilir klasör. `Slipdex.exe` (yaklaşık 3,5 MB) ve Slipdex paket dosyalarını içerir; istediğin yere açıp `Slipdex.exe` dosyasını çalıştır.
- `slipdex-v0.4.4-source.zip`: Sürümün kaynak kodu.
- `SHA256SUMS.txt`: Dosyaların SHA-256 özetleri. PowerShell içinde `Get-FileHash -Algorithm SHA256 <dosya>` ile doğrulayabilirsin.

Uygulama yine **Node.js `>= 22.13.0`** ister. Studio kendi penceresinde oturum açılmış olarak başlar; sistem tepsisinde `Open Slipdex Studio`, `Open in Browser` ve `Quit` seçenekleri bulunur. Pencereyi kapattığında veya Quit seçtiğinde yerel sunucu da kapanır. Node.js veya Slipdex eksikse pencere kurulum adımlarını ve Retry düğmesini gösterir. Uygulama her açılışta boş bir `127.0.0.1` portunda kendine ait bir Studio sunucusu başlatır ve `studio-runtime.json` dosyasına hiç dokunmaz; CLI veya masaüstü kısayoluyla açtığın Studio çalışmaya devam eder. Port her açılışta değiştiği için yalnızca pencereye kayıtlı görünüm ayarları (tema, dar kenar çubuğu, azaltılmış hareket) varsayılandan başlar; dil ve grafik ayarları sunucuda saklanır. Derleme betiği yerel yolları ikili dosyadan çıkarır ve bir yol veya kullanıcı adı kalırsa yalnızca kategori ve sayı yazarak 1 koduyla durur. Kaynaktan derlemek için: `.\src-rust\build-windows.ps1` (sürüm dosyaları için `-OutDir .\dist-release\v0.4.4`).

### Güvenlik Sınırları (Mode A)

`v0.5.0` sürümünde izolasyon ayrı SQLite dosyaları, yetki listeleri, şifreli `sealed-journal` / paylaşılmayan profil alanları (bunlar `packs/` klasörüne asla yazılmaz) ve sıkılaştırılmış `127.0.0.1` sunucu kontrolleriyle sağlanır. Aynı işletim sistemi kullanıcısı altında serbest kabuk çalıştıran bir süreç açık kasaları diskten doğrudan okuyabilir; işletim sistemi kullanıcı ayrımı (Mode B) `v1.0.0` sürümü için planlanmıştır.

</details>
