---
name: slipdex
description: >-
  Local cross-session memory for coding agents. Use to recall earlier decisions, preferences, fixes or
  project context, to save a verified rule, bug cause, decision, benchmark or recipe, and to write or read
  a repository handoff. Hafıza, geçmiş karar, hatırla, tercihi kaydet, devir notu.
---

# Slipdex

Slipdex keeps verified knowledge in local vaults and compiles it into Markdown memory packs. Run `slipdex --help` for the full command list. The MCP tools (`slipdex_recall`, `slipdex_context_pack`, `slipdex_remember` and others) cover the same operations.

## Read

1. Use `[Slipdex Memory Radar]` if it is in context. Otherwise run `slipdex radar` once, or `slipdex radar --compact` after context compaction.
2. Open a relevant file from `Memory packs` directly and follow its `See Also` links when the task spans areas.
3. Search when the packs do not answer the question:

```bash
slipdex recall "<query>" --domain <domain> --no-touch --json
slipdex context-pack "<task>" --project <repo-slug> --budget 800 --json
```

A hit marked `"match": "partial"` shares only some words with the question. Treat it as a hint, and try other words before you conclude that nothing is stored.

Memory records what was true when it was saved. Check versions, paths and model names against the live system before relying on them. Use identity and schedule details only when they help the task.

## Save

Save something when it is verified and will matter in a later session. Skip secrets, guesses, transcripts and task progress.

| Knowledge | Command |
| --- | --- |
| User preference | `slipdex prefer "<rule>" --domain <domain>` (add `--pinned` only if every session needs it) |
| Bug cause and fix | `slipdex gotcha "<cause>" --fix "<verified fix>" --domain <domain> --files "<path>"` |
| Decision | `slipdex decision "<choice>" --rationale "<why>" --domain <domain>` (add `--tentative --ttl 14d` for a trial) |
| Measured fact | `slipdex remember "<fact>" --kind fact --domain <domain>` |
| Recipe | `slipdex remember "<recipe>" --kind pattern --fix "<steps>" --domain <domain>` |
| User schedule or role | `slipdex remember "<detail>" --domain profile` (waits for the user's consent) |

1. **Domain:** Reuse one from the radar or `slipdex taxonomy`. Create a lowercase `kebab-case` domain only when none fits.
2. **Project:** Add `--project <repo-slug>` for facts about one repository. Slip IDs are unique only within a vault, so pass `--vault project:<repo-slug>` when you show or edit one. Other projects stay out of lists and audits. A private vault opens only with `--vault <name>` and, if it is gated, a lease from the user.
3. **Memory Language (`en` Default):** Save and search in English. Add 1-2 `--tags` in the user's language when it differs.

## Keep it correct

Saving returns `potentialConflicts` when an existing slip overlaps. Resolve them so that two contradicting rules are never both active:

```bash
slipdex supersede <old-id> "<new rule>" --domain <domain> --rationale "<why>"
slipdex edit <id> --if-rev <current-rev> --text "<refined text>"
```

A change to a slip that the user checked or that is pinned becomes a suggestion (`"action": "proposed"`) that waits for the user. Do not save the same rule a second time to get around it. An entry saved with `--ttl` leaves search and start-up once the time is over; `slipdex edit <id> --if-rev <rev> --ttl none` keeps it.

Put a reusable procedure in the skill that owns it and a reproducible failure in a test. Slipdex keeps the private or project-specific observation.

## Handoffs and maintenance

```bash
slipdex handoff save --project <repo-slug> --goal "<goal>" --summary "<state>" --done "A;B" --next "C;D" --blockers "E"
slipdex handoff show --project <repo-slug>
slipdex sync-board --team <slug> --dry-run --json
slipdex compact --dry-run
slipdex audit
slipdex audit <file-or-folder>   # checks a rules file for secrets and weak entries
```

Preview before applying `sync-board`, `compact`, `clean` or `audit --fix`. Clearing a vault is for the user to run.
