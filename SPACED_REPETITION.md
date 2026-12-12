# How MiniFlash spaces reviews

**Keep FSRS-7 and start at 90% desired retention.** The evidence supports trying to recall an answer, checking it and retrieving it again after a delay. The exact delay depends on the learner, the material and how long the learner wants to remember it. A 90% model target cannot guarantee 90% personal recall.

Use **Due Today** for scheduled practice. **Server study** makes one pass. **Cram** uses presentation counts within a session. Neither of those histories trains or updates the Due Today schedule.

## What the scheduler actually does

These are gaps from the last rating, measured with synthetic cards and a fixed clock using [MiniFlash’s pinned scheduler](server-node/due-study-scheduler.ts). Every row starts with a fresh card unless indicated. Each subsequent rating happens exactly when due.

| Rating or sequence | Time until the next attempt |
| --- | --- |
| Wrong | 1 minute |
| Hard | 5 minutes 30 seconds |
| Medium | 10 minutes |
| Easy | 53.87 days |
| Medium four times | 10 minutes → 10.07 days → 42.64 days → 143.05 days |
| Wrong, Medium, Medium | 1 minute → 10 minutes → 1 day |
| Wrong on a graduated card | 10 minutes until the relearning attempt |

One difference from [Anki’s learning steps](https://docs.ankiweb.net/manual/deck-options#learning-steps) concerns Hard. MiniFlash’s library schedules 5 minutes 30 seconds on either initial learning step. Anki describes repeating the current delay after the first step. Hard during MiniFlash’s single relearning step gives 15 minutes. These are implementation choices.

The long first **Easy** interval is real. Use Easy only for effortless recall. Choose Medium for a normal correct answer. Hard counts as successful retrieval, even when it took effort. If seeing the reference supplied the answer, choose Wrong. A miss on a previously learned card also changes its memory estimate, so subsequent reviews can come much sooner.

MiniFlash uses the [ts-fsrs scheduler](https://open-spaced-repetition.github.io/ts-fsrs/guide/quick-start) with FSRS-7 preset weights and no random variation. Each card adapts to its own grades and elapsed time. The weights are shared defaults. The server computes the four previews from the same memory used for grading, then recomputes the chosen interval when the rating arrives. Leaving a card open can change the result.

For the longer Medium intervals above, the [timing tests](server-node/due-study-scheduler.test.ts) evaluate the model’s forgetting curve at the scheduled instant and obtain 0.90. Fixed learning steps, interval floors, ordering constraints and the maximum interval can produce other values. This check verifies the implementation against the model. The [FSRS benchmark](https://github.com/open-spaced-repetition/srs-benchmark) evaluates predictions against later review logs, which cannot establish the best schedule for a particular learner.

## Why these defaults

- **Retrieve before revealing.** Repeated retrieval improved delayed recall in [Karpicke and Roediger’s vocabulary study](https://pubmed.ncbi.nlm.nih.gov/18276894/). Checking the reference also gives corrective feedback, a benefit observed in [their passage study](https://pubmed.ncbi.nlm.nih.gov/19966244/).
- **Let a miss rest.** [Kornell’s flashcard experiments](https://web.williams.edu/Psychology/Faculty/Kornell/Publications/Kornell.2009b.pdf) found benefits from separating repetitions. The browser waits by default. An explicit early retry trades some spacing for convenience and still updates the schedule. The server’s `learn_ahead` flag identifies this optional offer even when `due_now` is zero.
- **Keep the timing adaptable.** [Cepeda and colleagues’ meta-analysis](https://pubmed.ncbi.nlm.nih.gov/16719566/) found that the best gap increased with the desired retention period. [Karpicke and Bauernschmidt](https://pubmed.ncbi.nlm.nih.gov/21574747/) found that total spacing mattered more than the precise pattern of gaps in their experiment. These studies do not establish an ideal 1-minute, 10-minute or 54-day interval.
- **Protect time for reviews.** [Anki’s FSRS guidance](https://docs.ankiweb.net/manual/deck-options) recommends few short learning steps, careful use of Hard and a 90% starting target to balance recall and workload. Five new cards per batch is a convenience setting. It never limits ready reviews. Use Reviews only to catch up.

## How to check your own pace

Open **Study stats** for a deck, **All tutorials** or **All due**. Delayed recall divides successful ratings by all qualifying ratings over the past 30 days. Each must be at least 24 hours after the previous rating of that same card in that deck. First attempts and short retries cannot inflate the result. Historical attempts count even if a card was later archived. The seven-day forecast counts only active cards, once each, at their next scheduled time.

**Your recall** and **FSRS estimate** use the same subset of those attempts. MiniFlash records a prediction only for a learned card in the FSRS review state. It evaluates the forgetting curve on the card's prior memory at the actual time of the rating. The estimate averages those predictions, so a late session can bring it below 90%. A review counts as a day late when at least 24 hours have passed since its scheduled time. Learning and relearning steps, and historical reviews without a recorded prediction, stay out of this comparison.

Use **Change last rating** to correct a mistake. MiniFlash applies the replacement to the card’s prior memory at the original time. It preserves the prediction, counts one attempt with the corrected outcome, and leaves the next card’s schedule intact.

Check the number of attempts alongside the percentage. A handful of ratings is noisy. Multiple reviews of one card can count, and self-grading can introduce bias. Agreement on average can hide differences across cards or delays. If recall stays low across many reviews, check for overdue cards, ambiguous prompts and grading errors before changing the model.

Run `mise exec -- node --test server-node/due-study-*.test.ts` after installing the locked dependencies. These checks use synthetic data and a temporary local server.
