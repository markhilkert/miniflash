# MiniFlash

MiniFlash is a local flashcard app with spaced-repetition reviews and session-based Cram. **Due Today** on the TypeScript Node server is the recommended place to start; Cram remains available for shorter practice sessions.

## Start with Due Today

Install the versions pinned in `mise.toml`, install the locked Node server dependencies, and start MiniFlash with a SQLite data directory outside the checkout:

```sh
mise install
cd server-node
mise exec -- bun install --frozen-lockfile --ignore-scripts
cd ..
mise exec -- node server-node/main.ts --port 8765 --study-data-dir /path/outside/checkout
```

Open `http://localhost:8765/due` for scheduled reviews. The Cram page remains available at the root URL and `/cram`; Server study is at `/study`. The TypeScript server listens on loopback. Keep its data directory outside the checkout and served `static/` files.

Existing data and private preview setup remain compatible: MiniFlash keeps the `flash-me-v1` browser key, the `flash-me-backup-v1` backup format, and existing `FLASH_ME_*` configuration names.

## Python fallback

`python3 server.py` remains available with Python 3.9 or newer. It opens Cram at `http://localhost:8765`; choose **Load Ruby example** for the bundled synthetic deck. The Python server retains its documented import flow and one-pass local persistence API. Use the TypeScript Node server above for scheduled Due Today reviews. Pass `--port 8766` to choose another port.

The standard library supports JSON, text, and legacy Anki packages. Modern Anki packages compressed with Zstandard require Python 3.14 or the optional `zstandard` package. Browser assets are bundled with their notices in `static/vendor/`.

For local testing of server-side persistence, run `python3 server.py --study-data-dir /path/outside/checkout`. This enables a local one-pass persistence API for the bundled synthetic deck, not a scheduling engine. `GET /api/srs/next` returns the current card and revision, with a null card once the queue is exhausted. It requires the local loopback Host but does not require an Origin header. `POST /api/srs/reviews` accepts `deck_id`, `card_id`, `rating`, `request_id`, and `revision` as JSON from the same loopback origin. A successful review returns the new revision; reusing the original request ID and fields returns the same receipt even after the queue advances. The queue advances in deck order. Time-based eligibility is reserved for a future scheduler.

### Node server details

The Node server serves the same local browser UI and bundled synthetic deck. It supports native JSON decks and plain-text, TSV, and CSV imports, including Anki's plain-text exports. Cram snapshots stay in the browser. [Server backups](#server-backups) run on the machine that stores your decks. Use Python for binary Anki packages (`.apkg`/`.colpkg`), optional Luna feedback, or JSON containing fractional, exponent-form, or out-of-range numbers. Write IDs as strings for large identifiers. Node numeric values must be integers within ±9,007,199,254,740,991. The Node server is loopback-only.

Add `--study-data-dir` to enable the separate **Server study** screen. You can review the bundled sample, or use **Import server deck** to save a native JSON deck on this Node server. Select it under **Study deck** from another browser connected to the same server; it does not need a second upload. Only use this control for decks you intend to store on the server.

Import UTF-8 JSON up to 20 MiB, with a stable `deck_id` and a stable `id` on every card (at most 256 UTF-8 bytes per ID); see [the JSON format](FLASHCARD_FORMAT.md). Reimport the same deck ID to append new cards or update metadata and archive state without losing existing reviews. Omitted cards stay as they were, and omitting `archived` preserves its previous value. Use `archived: false` to restore a card. A changed question, answer, or explicitly different content format under an existing ID is rejected; give rewritten material a new ID.

## Study with Due Today

Open `/due` or choose **Due Today** from Cram on a Node server with study storage enabled. Try the bundled sample, use **Add card** to create a deck or append a card, or choose **Import deck** for a native JSON deck. You can preview the question and answer as sanitized Markdown. Name the language on a code fence, such as `ruby`, to enable highlighting. The editor generates stable IDs and saves to this server. It leaves existing cards, managed tutorials and the sample alone.

For a quick review, choose **All due · saved decks** under **Study deck** or bookmark `/due#queue=all`. This shows the oldest ready card across your saved decks, including tutorials. It skips the bundled sample, archived cards, new introductions and early retries. Each rating updates the original deck.

When All due is caught up, **Browse decks** lets you search by name and see which decks have new material. Opening a deck checks its queue. Choose **Start studying** to introduce a card. Counts for tutorial decks share one daily allowance.

**Timer** offers a 2-minute quick review or a 30-minute focus session. Untimed study is the default. The clock follows you across decks and pauses when the tab is hidden or you choose **Stop session**. Expand **Study options** to switch decks or change the pace. At zero you can finish the current card. The app waits for your rating to save, shows a summary, then lets you repeat the timer or continue untimed. Reloading clears the timer. It never changes FSRS intervals.

1. Review ready cards first. **Start studying** brings in one new card. After each rating, your active tab continues automatically and pauses after five new cards. Change **New cards** to adjust the batch size, choose **Unlimited**, or choose **Reviews only** to stop new introductions. Batches count new cards started by this tab. Changing the pace or deck, or reloading the page, resets the batch count. The server still enforces the shared daily tutorial limit.
2. Try to recall the answer before choosing **Show answer**. Use Space to reveal and 1–4 to rate outside the editor. Each rating shows an estimate of the next interval. Choose **Wrong** if you needed to see the answer. **Hard** means you recalled it correctly with effort. **Medium** is ordinary recall. Reserve **Easy** for an effortless answer you already know well.
3. When caught up, you can leave. If the next review is within 15 minutes, the visible page counts down and checks once at the deadline. **Retry early** lets you deliberately revisit a first miss within ten minutes when the queue runs out. It records a normal rating. A consecutive miss waits for its scheduled time.

**Change last rating** lets you fix a misclick once, even after the next card opens. MiniFlash recalculates the schedule from the original review time and counts one attempt. Use it before you rate another card, change decks or reload the page. Another rating or a deck update on the server can invalidate the correction. If a save loses its confirmation, choose **Retry save**, **Retry rating** or **Retry change** to resend the same request safely.

**Study stats** shows delayed recall over the last 30 days, compares your ratings with FSRS predictions for learned cards, and forecasts seven days of reviews. The [pacing review](SPACED_REPETITION.md) explains the research, measured intervals, and what the 90% target means.

Type an optional draft in **Your answer** before revealing the reference. Your draft and reveal stay in place when you switch between an individual deck and the same attempt in a combined queue. If the queue changes to a different card, your draft stays visible until you choose **Refresh due cards**. A repeat of the same card requires a fresh reveal. A page reload remembers the deck and pace in the current browser history entry and clears the draft.

The normal Node launcher has no answer feedback provider. An isolated test app can inject one. When such an instance offers **Check my answer**, pressing it sends the current question, reference, and typed answer for advisory feedback. Reveal and ordinary grading never send your draft and never wait for feedback. This preview does not ship a real model integration or configure API credentials.

Due Today starts with fresh scheduling memory. Existing one-pass ratings remain in Server study, and browser Cram history and decks are not uploaded or merged. Returning to an open Due Today page refreshes its queue. An unchanged card stays open, and an unconfirmed rating keeps its **Retry rating** action so you can resend it without double-grading. A stale card must be refreshed before rating again.

### Revise confusing cards

Choose **Flag for revision** on a question or press **F** outside a text field. A flag leaves the draft, grade and due time alone. Choose **Add note** to record what needs fixing. Saving a note stores up to 400 characters on the study server. It stays with the original card when you remove its flag or archive it. Use **Edit note** and save a blank note to remove it.

Open **Revise cards** next to the session controls. The study timer pauses while the list is open. Search question previews or deck names, or switch to **All saved decks** to see personal and tutorial cards together. The bundled sample has its own list. Each entry shows the reason it appeared. Open it to read the full card, see up to five recent ratings and add a note.

Flags appear first. MiniFlash also suggests active cards with at least two **Wrong** ratings 24 hours or more apart in the last 30 days. The suggestion clears after two successful delayed reviews following the latest miss. Each must be at least 24 hours after that card’s preceding attempt. A quick success does not count, and a new miss restarts the count. Correcting a rating updates the result. Manual flags stay until you clear them or archive the card. These suggestions leave the FSRS schedule alone.

- **Keep as is** clears a flag and dismisses the suggestion until another miss. Use this when the card is clear and you simply need more practice.
- **Rewrite card** opens both sides in the original format. Ask one specific question and put the answer first. Preview the result, then choose **Archive and replace**. MiniFlash archives the original with its history and adds your revision to the same deck with a fresh ID and schedule. You can introduce it as a new card in that deck.
- **Archive** removes the card from Due Today and Server study. Use **Archived** → **Restore card** to resume the old schedule. Restoring leaves any replacement active.

Select **Learn this next** before saving a rewrite to move it ahead of other new cards in its deck. The most recent choice comes first. Scheduled reviews, batch limits and **Reviews only** still apply. **All due** never introduces new cards. When caught up there, choose **Browse decks** and look for **Rewrite next**. Unchecked rewrites keep the usual import order. Sample and tutorial cards are read-only. Use **Make a copy** to adapt one in a personal deck.

Grading another card on a second device leaves your rewrite open. If the same card changes, close the editor and review its current version before saving again. **Revise cards** → **Drafts in this tab** keeps unfinished rewrites and notes until you save, discard, reload or leave the page. Expand a draft to review the card or copy your text, even if the original is no longer listed. Unsaved drafts stay in page memory and are excluded from backups.

### iPhone Home Screen and private access

On an iPhone with access to the private server, open its `/due` page in Safari. Use **Share** → **Add to Home Screen**, enable **Open as Web App** and tap **Add**. See [Apple’s iPhone instructions](https://support.apple.com/guide/iphone/open-as-web-app-iphea86e5236/27/ios/27). A fresh Home Screen launch opens All due. A direct link such as `/due#deck=tutorial-lab-a` still opens the specified deck. The app needs a connection to the server. It does not cache decks for offline use.

The server listens only on loopback. A private remote pilot requires separate Tailscale Serve configuration. Do not use Funnel. The private pilot opens Due Today from its root URL, and Cram remains at `/cram`. Without the private configuration the root still opens Cram.

For a dedicated preview, configure both `FLASH_ME_SERVE_ORIGIN` (the exact HTTPS origin) and `FLASH_ME_SERVE_LOGIN` (one verified Tailscale login) at runtime. Give the preview its own fresh study directory separate from live app data. Use a trusted host and only Tailscale Serve as ingress. The preview trusts its headers on loopback and cannot authenticate another process on the host.

### Scheduling and tests

The scheduler uses `ts-fsrs` 6.0.0 with the FSRS-7 model and its preset weights, 90% target retention, fixed 1-minute/10-minute learning steps, a 10-minute relearning step, and interval fuzzing and model override of these steps initially off. Each stored scheduling state records the policy version. Changing that version requires an explicit schedule migration; the server will not silently reinterpret older FSRS memory. **Wrong / Hard / Medium / Easy** map to FSRS **Again / Hard / Good / Easy**. Readiness is compared as UTC instants, with review times presented in the browser's local time.

After installing dependencies as shown in **Start with Due Today**, run `mise exec -- bun run typecheck` from `server-node/` to check the TypeScript server. The parity tests run real Python and Node servers on ephemeral loopback ports. They compare the browser assets, bundled deck and synthetic import responses, and independently verify both servers' SQLite study restart behavior. To run the tests on their own from the repository root: `mise exec -- node --test server-node/study-parity.test.ts`.

## Study and edit cards in Cram

Optionally type a draft in **Your answer**. Choose **Show answer**, or press **Space** outside the draft editor, to reveal the reference. Rate the card with a button or number key after revealing.

| Key | Rating | When the card returns |
| --- | --- | --- |
| 1 | Wrong | After three other presentations when possible. |
| 2 | Hard | After six other presentations when possible. |
| 3 | Medium | In the next round. |
| 4 | Easy | In a new session. |

Rounds advance automatically. Small decks can shorten retry gaps. **New session** clears pending retries and restores Easy cards while keeping rating history. Refreshing resumes the saved view with the answer concealed. **Undo rating** reverses the latest rating until a refresh or a change to the practice context. Drafts are cleared between presentations and stay out of saved state.

Combine topic, tag, and subdeck filters. A parent subdeck includes descendants. **Focus on missed cards** selects cards whose latest rating was Wrong or the legacy Practice again rating.

Use **+ Card** to add a Markdown card and **Edit card** to update it. Changes to the question, answer, or rendering format reset that card’s ratings. Metadata edits preserve them. Deleting a deck removes its local history after confirmation.

## Import decks in Cram

Use **+ Import** for [JSON decks](FLASHCARD_FORMAT.md), Anki text or CSV exports, and Anki packages (`.apkg` and `.colpkg`). Anki’s **Cards in Plain Text** export supplies rendered questions and answers for custom templates. **Notes in Plain Text** works for basic notes. Text import uses the first two non-metadata fields for the question and answer and preserves extra fields.

Anki package import supports basic and reversed templates, ordinary substitutions and conditional sections, simple cloze cards, and supported embedded raster images and audio. Use a rendered text export for unsupported template features. Review import warnings for missing or omitted media. The deck upload limit is 20 MiB. Package processing is limited to 128 MiB of expanded data, 64 MiB of rendered card HTML, and 20,000 cards.

Cards can contain Markdown with fenced code or sanitized HTML. Unlabelled fences and inline code default to Ruby. Rendering strips scripts, arbitrary styling, SVG, and remote media.

**Import separately** uses the source’s content-derived identity. **Update existing deck** applies changes to a deck you select. Updates require stable source-supplied card IDs and can append cards, edit metadata, archive cards, or restore them. A changed question, answer, or explicitly different rendering format for an existing ID rejects the update. The app previews the changes before applying them. See the [deck format](FLASHCARD_FORMAT.md) for compatibility rules.

## Server backups

Run these commands on the study server from the checkout root. Substitute the directory you pass to `--study-data-dir` and new destinations outside the checkout. Each backup captures the existing MiniFlash databases, including server cards, tutorial unlocks, flags, revision notes, schedules, corrections, predictions and one-pass progress. Keep the entire backup directory private. It contains readable card text and notes. It excludes browser Cram data, external tutorial catalogs and runtime configuration.

```sh
mise exec -- node server-node/study-backup.ts create /path/to/study /path/to/new-backup
mise exec -- node server-node/study-backup.ts verify /path/to/new-backup
mise exec -- node server-node/study-backup.ts restore /path/to/new-backup /path/to/new-study
```

The command uses [Node’s SQLite backup API](https://nodejs.org/api/sqlite.html#sqlitebackupsourcedb-path-options) while the server can keep running. It snapshots the two independent databases separately. Verification checks SHA-256 digests and SQLite integrity and foreign keys. Checksums detect changed files. Only restore backups you trust.

Restore writes a new directory and leaves your current data intact. Start MiniFlash with `--study-data-dir /path/to/new-study` to use the restored copy. Both server launchers reject a backup directory or an interrupted restore. If interrupted, repeat the restore into a fresh directory.

## Local data and Cram backups

**Export backup** covers browser Cram data only. Due Today schedules and server decks live in the server study data directory.

The library, rating history, and saved session live in browser storage for the specific scheme, hostname, and port. Use the same address and browser profile to resume. Clearing site data removes local progress. Use **Export backup** before clearing storage or when moving to another browser.

Import a backup through **+ Import**. **Keep as separate snapshot** preserves the current library and imports a copy of the incoming library with its practice view. **Replace all current data** replaces the current library after a second confirmation. The backup import limit is 256 MiB.

Keep local configuration, private cards and decks, exports and backups, SQLite files and their sidecars, logs, and credentials outside both the repository and the served `static/` directory. The bundled example and test fixtures use synthetic data.

## Optional Luna feedback

**Check with Luna** defaults to off. When enabled, the first reveal of a presentation with a nonempty draft sends the question, reference, and draft to OpenAI through Codex for feedback. The reference appears immediately, and you can rate while the check runs. Select your rating to record it. Backups exclude the opt-in setting, drafts, and feedback.

This feature requires macOS or Linux, a compatible Codex CLI on the server’s executable search path, a signed-in ChatGPT CLI session, and access to `gpt-6-luna`. Checks can count toward account usage limits. Enable them only for material you intend to send to OpenAI. See [advisory grading](DECISIONS.md#advisory-grading) for the execution policy.

## Verify locally

The automated tests use synthetic inputs and run offline after dependencies are installed. The full suite (`mise exec -- ./script/test`) requires the pinned Node version and the locked `server-node` dependencies installed above. It runs the existing Python/browser tests and the new parity cases; missing dependencies are a test failure, not a skip. For only the existing Python and browser tests:

```sh
python3 -B -m unittest discover -s tests
node tests/app.test.js
node tests/handoff.test.js
node tests/renderer.test.js
node tests/session.test.js
```

For manual rendering checks, open `/renderer-tests.html` while the local server is running. Browser layout, keyboard focus, and file-picker behavior need browser testing.

The optional Chromium tests use a sandboxed installed Chrome and Playwright-core (verified with 1.65.1). Set `FLASH_ME_CHROME` to the Chrome executable and `FLASH_ME_PLAYWRIGHT_MODULE` to the absolute path to Playwright-core's `index.mjs` in a separate temporary install, then run `mise exec -- node --test tests/browser-study.test.mjs tests/browser-feedback.test.mjs`. The tests start and stop their own loopback servers and use fresh browser contexts and synthetic temporary data.

### Private tutorial companions

The built-in **Pagecraft: row bytes** companion pilot remains available when
`FLASH_ME_TUTORIAL_ORIGIN` is set by itself. It adds the pilot deck after its
supported row codec exercise completes. Pilot cards link to
`<tutorial-origin>/pagecraft-row-codec/#row-format/codec-exercise`, including
decks unlocked by earlier MiniFlash versions. General course delivery requires both
`FLASH_ME_TUTORIAL_ORIGIN` and `FLASH_ME_TUTORIAL_CATALOG_DIR` in the MiniFlash
process, alongside a separate study data directory.

Set `FLASH_ME_TUTORIAL_ORIGIN` to the exact tutorial web origin, including its
scheme and host, with no trailing slash. A private Tailscale preview requires
the tutorial's Tailscale HTTPS origin; local demos can use an HTTP loopback
origin. Point `FLASH_ME_TUTORIAL_CATALOG_DIR` at a trusted directory outside
the checkout and `static/`. Place one UTF-8 `<course_id>.json` file per course
there. Each file is limited to 1 MiB and uses this strict schema:

```json
{
  "version": 1,
  "course_id": "lab-a",
  "deck": "Lab A",
  "sections": [
    {
      "chapter_id": "intro",
      "section_id": "welcome",
      "trigger": "manual",
      "cards": [{ "id": "first", "front": "Question text", "back": "Answer text" }]
    }
  ]
}
```

Only the requested catalog file is read when a completion arrives. MiniFlash
does not serve the catalog as a public asset. The browser sends only
`course_id` and `section_id`. The server checks the configured origin and
identity, finds the exact catalog section, and delivers its cards. Catalog
updates can add cards to an earned section when it is explicitly delivered
again. Keep existing card IDs and text stable. Use new IDs for rewritten cards.
The same deck ID preserves scheduling, and an ID already used by a manual deck
causes delivery to fail without replacing that deck.

When a course deck is unlocked, Due Today offers the **All tutorials** queue.
It reviews ready cards from each tutorial deck before introducing new ones,
while each deck retains its existing FSRS schedule. The shared limit is ten
new tutorial cards per UTC day across individual decks and **All tutorials**.
The limit is stored with the study data and resets at 00:00 UTC. Ready reviews remain
available when the limit is reached. Bundled and manually imported decks,
Server study, and Cram keep their existing queues. A course deck can be opened
directly with `/due#deck=tutorial-lab-a`; managed cards include a link back to
their exact chapter and section.

The private preview still requires the configured Tailscale identity and
trusted ingress. The completion event contains no answers, code, or lesson
progress and does not claim server-verifiable achievement. Never publish the
runtime catalog or configuration.

## License

MiniFlash software is licensed under the [Apache License, Version 2.0](LICENSE).
The [bundled third-party libraries](static/vendor/README.txt) retain their own
licenses. The software license does not cover imported decks or study data.
