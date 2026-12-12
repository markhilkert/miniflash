# Implementation decisions

- Serve a vanilla HTML, CSS, and JavaScript frontend with Node or Python on loopback. Bundled libraries remove the need for a frontend build or a public CDN. The Home Screen app opens All due and reads directly from the study server. No service worker stores private cards or queues writes.
- Keep study timers optional and local to the visible tab. Pausing or finishing a timer never changes review eligibility or submits a rating. Only the server clock determines when cards are due.
- Use SQLite backups on the host to preserve server study history and schedules together. Verify checksums and database integrity before a restored copy becomes usable. Keep this separate from Cram's browser export.
- Keep Due Today schedules and review receipts in SQLite on the Node server. Use the [versioned FSRS policy](SPACED_REPETITION.md) for both previews and grading. The browser waits for the due time unless the learner chooses an offered early retry. Batch pauses limit new introductions in the tab and never defer ready reviews.
- Combine saved decks by reading their existing schedules. All due can only rate ready cards. All tutorials shares the daily introduction limit with individual tutorial decks. Each view validates its own queue revision before grading.
- Keep the original rating receipt for safe retries. Save the latest pre-review memory per deck so a correction can recompute the schedule at the original instant. The effective rating counts once in history. Store the model's pre-rating prediction for eligible reviews so that later corrections cannot change what the model predicted.
- Store flags and revision notes by queue and card ID. Changes to these annotations leave the scheduling revision intact. Derive suggestions from corrected reviews. Two successful recalls after gaps of at least a day since the most recent miss clear only the automatic suggestion.
- Apply a rewrite as one SQLite transaction using the same merge rules as a deck import. Archive the original, keep its records and add a new card with a fresh ID and a `supersedes` reference. Validate the specific card, its last effective review receipt and its annotations. This lets another device rate unrelated cards. Keep unfinished rewrites and notes in page memory only.
- Record optional new-card priority in the same transaction as the replacement and consume it on introduction. The newest request goes first after scheduled reviews. A retry uses the original choice and cannot create a second replacement. Keep Server study order, FSRS memory and the review-only queue independent of this preference.
- Store Cram state in browser local storage. Portable `flash-me-backup-v1` snapshots support older v1 layouts. Import copies a snapshot by default. Replacing the current library requires explicit confirmation. Surface storage failures because saved decks and embedded media can fill browser storage.
- Use presentation counts for Cram retry timing. Wrong and Hard target gaps of three and six other presentations. Medium returns in the next round. Easy leaves the queue until a new session. Persist the queue and retry state across refresh, and keep undo scoped to the current practice context.
- Record new ratings with UTC timestamps and retain legacy binary counters. Clear a card’s ratings when its question, answer, or rendering format changes. Preserve ratings for metadata edits.
- Require stable source IDs and explicit target selection for incremental deck updates. Reject the entire update when an existing ID conflicts with its stored content. Archiving removes a card from practice while retaining its history.
- Process Anki packages within size and card-count limits and report unsupported features and missing media. Use the bundled Marked and highlight.js libraries for formatting. Sanitize Markdown output and imported HTML with DOMPurify before inserting it into the page.

## Advisory grading

Store the opt-in separately from study state so snapshot imports cannot enable it. The first deliberate reveal with a nonempty draft can submit. The reference and manual rating controls remain available during the request. Treat the verdict and suggested rating as feedback. Only a manual rating changes the queue or history.

Require a matching loopback Host and Origin, JSON content, and bounded input. Check the Codex CLI’s required flags and effective feature settings, then verify ChatGPT login before sending card text. Use the selected model `gpt-6-luna` with ephemeral execution in a temporary directory, a read-only sandbox, an approval policy of `never`, and feature restrictions. Validate the grade and render the explanation as plain text.

The CLI can retain managed tool access, and the read-only sandbox can allow reads outside its working directory. The request reaches OpenAI over the network. MiniFlash makes at most one submission per presentation. The CLI transport can retry or reconnect within the shared 30-second deadline.

The server handles one check at a time. Each text field is limited to 4 KiB in UTF-8, and captured grade output is limited to 4 KiB. The browser stops waiting after 40 seconds.
