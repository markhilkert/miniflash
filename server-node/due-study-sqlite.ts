import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { CustomDeck } from './custom-study-deck.ts';
import { customDeckRow, customStudyTransactions } from './custom-study-sqlite.ts';
import { loadBundledDeck, StudyConflict } from './study-queue.ts';
import { desiredRetention, introduceCard, reviewIntervals, scheduleProfile, scheduleReview } from './due-study-scheduler.ts';
import { previousSchedule, recordReviewContext, reviewHistory, saveCorrection } from './due-study-history.ts';
import type { DueRating } from './due-study-scheduler.ts';
import { pilotCardIds, pilotChapterId, pilotCourseId, pilotDeckId, pilotDeckName, pilotSectionId } from './tutorial-pilot.ts';

type MixedSource = { kind: 'tutorial' } | { kind: 'all' };
export type DueSource = { kind: 'bundled' } | { kind: 'custom'; deckId: string } | MixedSource;
export type DueReview = { deck_id: string; card_id: string; request_id: string; rating: DueRating; revision: string };
type Deck = { id: string; key: number | string; cards: CustomDeck['cards']; title?: string };
type SavedCard = { card_id: string; dueMs: number; lastReviewMs: number | null; memory: string; profile: string };
const learnAheadWindowMs = 10 * 60_000;
const tutorialDailyNewLimit = 10;

function setup(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS fsrs_queues (
      queue TEXT PRIMARY KEY NOT NULL,
      generation INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS fsrs_cards (
      queue TEXT NOT NULL REFERENCES fsrs_queues(queue),
      card_id TEXT NOT NULL,
      profile TEXT NOT NULL,
      due_ms INTEGER NOT NULL,
      last_review_ms INTEGER,
      memory TEXT NOT NULL,
      PRIMARY KEY (queue, card_id)
    );
    CREATE TABLE IF NOT EXISTS fsrs_reviews (
      queue TEXT NOT NULL REFERENCES fsrs_queues(queue),
      request_id TEXT NOT NULL,
      card_id TEXT NOT NULL,
      rating TEXT NOT NULL,
      reviewed_ms INTEGER NOT NULL,
      expected_revision TEXT NOT NULL,
      receipt_revision TEXT NOT NULL,
      PRIMARY KEY (queue, request_id)
    );
    CREATE INDEX IF NOT EXISTS fsrs_reviews_by_card ON fsrs_reviews(queue, card_id);
    CREATE TABLE IF NOT EXISTS tutorial_new_introductions (
      utc_day TEXT PRIMARY KEY NOT NULL,
      count INTEGER NOT NULL CHECK (count >= 0)
    );
  `);
}

function tableExists(db: DatabaseSync | undefined, name: string) {
  return !!db?.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name);
}

function schemaExists(db: DatabaseSync | undefined) {
  return !!db?.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'fsrs_queues'").get();
}

function findDeck(db: DatabaseSync | undefined, source: DueSource): Deck | undefined {
  if (source.kind === 'bundled') return loadBundledDeck();
  if (source.kind !== 'custom' || !tableExists(db, 'custom_decks')) return;
  const row = db && customDeckRow(db, source.deckId);
  if (row) return { id: source.deckId, key: row.revision, cards: (JSON.parse(row.body) as CustomDeck).cards };
}

function queueKey(source: DueSource, deckId: string) {
  // Mixed queues share each underlying deck's schedule and review receipts.
  return JSON.stringify([source.kind === 'bundled' ? 'bundled' : 'custom', deckId]);
}

function revisionFor(queue: string, deckVersion: Deck['key'], generation: number) {
  return createHash('sha256').update(JSON.stringify([scheduleProfile, queue, deckVersion, generation])).digest('hex');
}

function findLearnAheadCard(db: DatabaseSync, queue: string, deck: Deck, states: Map<string, SavedCard>, nowMs: number) {
  const recentRatings = db.prepare(
    `SELECT rating FROM ${reviewHistory(db)} WHERE queue = ? AND card_id = ? ORDER BY sequence DESC LIMIT 2`,
  );
  let early: Deck['cards'][number] | undefined;
  let earliest = nowMs + learnAheadWindowMs + 1;
  for (const card of deck.cards) {
    if (card.archived === true) continue;
    const state = states.get(card.id);
    if (!state || state.profile !== scheduleProfile || state.dueMs <= nowMs || state.dueMs >= earliest) continue;
    const [last, previous] = recentRatings.all(queue, card.id);
    // Only the first Wrong in a streak gets an early retry. If that also
    // misses, wait for the real learning step instead of looping.
    if (last?.rating !== 'wrong' || previous?.rating === 'wrong') continue;
    early = card;
    earliest = state.dueMs;
  }
  return early;
}

function attemptId(db: DatabaseSync, queue: string, cardId: string) {
  // Queue revisions also change on imports. The preceding receipt changes
  // only when this card was rated, even if the clock did not advance.
  const last = db.prepare(`SELECT receipt_revision FROM ${reviewHistory(db)} WHERE queue = ? AND card_id = ? ORDER BY sequence DESC LIMIT 1`)
    .get(queue, cardId);
  return last ? String(last.receipt_revision) : 'first';
}

function currentQueue(db: DatabaseSync | undefined, source: DueSource, deck: Deck, now: Date) {
  const queue = queueKey(source, deck.id);
  const generation = (db?.prepare('SELECT generation FROM fsrs_queues WHERE queue = ?').get(queue)?.generation as number | undefined) ?? 0;
  const states = new Map((db?.prepare(
    'SELECT card_id, due_ms AS dueMs, last_review_ms AS lastReviewMs, memory, profile FROM fsrs_cards WHERE queue = ?',
  ).all(queue) as SavedCard[] | undefined ?? []).map(state => [state.card_id, state]));
  const nowMs = now.getTime();
  let firstNew: Deck['cards'][number] | undefined;
  let firstReady: Deck['cards'][number] | undefined;
  let earliestReady = Infinity;
  let nextDue = Infinity;
  let dueNow = 0;
  let newRemaining = 0;
  for (const card of deck.cards) {
    if (card.archived === true) continue;
    const state = states.get(card.id);
    if (!state) {
      firstNew ??= card;
      newRemaining++;
    } else if (state.dueMs <= nowMs) {
      dueNow++;
      if (state.dueMs < earliestReady) {
        firstReady = card;
        earliestReady = state.dueMs;
      }
    } else {
      nextDue = Math.min(nextDue, state.dueMs);
    }
  }
  const early = db && source.kind !== 'all' && !firstReady && !firstNew && nextDue - nowMs <= learnAheadWindowMs
    ? findLearnAheadCard(db, queue, deck, states, nowMs)
    : undefined;
  const card = firstReady ?? early ?? null;
  return { queue, generation, states, firstNew, snapshot: {
    deck_id: deck.id, revision: revisionFor(queue, deck.key, generation), card,
    attempt_id: card && db ? attemptId(db, queue, card.id) : null,
    due_now: dueNow, new_remaining: newRemaining, next_due_at: nextDue === Infinity ? null : new Date(nextDue).toISOString(),
    ...(early ? { learn_ahead: true as const } : {}),
  } };
}

function utcDay(now: Date) {
  return now.toISOString().slice(0, 10);
}

function tutorialIntroductionsToday(db: DatabaseSync | undefined, now: Date) {
  if (!tableExists(db, 'tutorial_new_introductions')) return 0;
  const row = db!.prepare('SELECT count FROM tutorial_new_introductions WHERE utc_day = ?').get(utcDay(now));
  return typeof row?.count === 'number' ? row.count : 0;
}

function remainingTutorialIntroductions(db: DatabaseSync | undefined, now: Date) {
  return Math.max(0, tutorialDailyNewLimit - tutorialIntroductionsToday(db, now));
}

function recordTutorialIntroduction(db: DatabaseSync, now: Date) {
  const day = utcDay(now);
  db.prepare('DELETE FROM tutorial_new_introductions WHERE utc_day < ?').run(day);
  db.prepare(`INSERT INTO tutorial_new_introductions (utc_day, count) VALUES (?, 1)
    ON CONFLICT(utc_day) DO UPDATE SET count = count + 1`).run(day);
}

function isTutorialDeck(db: DatabaseSync | undefined, deckId: string) {
  return tableExists(db, 'tutorial_companion_unlocks') &&
    !!db!.prepare('SELECT 1 FROM tutorial_companion_unlocks WHERE deck_id = ?').get(deckId);
}

function* savedDecks(db: DatabaseSync | undefined, view: 'tutorial' | 'all' | 'library'): Generator<Deck> {
  if (!db || !tableExists(db, 'custom_decks')) return;
  let membership = '';
  if (view === 'tutorial') {
    if (!tableExists(db, 'tutorial_companion_unlocks')) return;
    membership = 'JOIN tutorial_companion_unlocks u ON u.deck_id = d.deck_id';
  } else if (view === 'all') {
    // All due can skip entire decks with no introductions. Match queueKey without reading their card bodies.
    if (!schemaExists(db)) return;
    membership = "JOIN fsrs_queues q ON q.queue = json_array('custom', d.deck_id)";
  }
  const rows = db.prepare(`SELECT d.deck_id, d.revision, d.body FROM custom_decks d ${membership} ORDER BY d.deck_id`);
  for (const row of rows.iterate()) {
    const deck = JSON.parse(String(row.body)) as CustomDeck;
    yield { id: String(row.deck_id), key: Number(row.revision), cards: deck.cards, title: deck.deck };
  }
}

function tutorialReturn(db: DatabaseSync | undefined, deckId: string, cardId: string, origin?: string) {
  if (!origin) return;
  if (deckId === pilotDeckId && pilotCardIds.has(cardId) && isTutorialDeck(db, deckId)) {
    return {
      tutorial_return_url: `${origin}/${pilotCourseId}/#${pilotChapterId}/${pilotSectionId}`,
      tutorial_course_title: pilotDeckName,
    };
  }
  if (!tableExists(db, 'tutorial_companion_cards')) return;
  const row = db!.prepare(`SELECT c.course_id, c.section_id, s.chapter_id, d.body
    FROM tutorial_companion_cards c
    JOIN tutorial_companion_sections s ON s.course_id = c.course_id AND s.section_id = c.section_id
    JOIN custom_decks d ON d.deck_id = c.deck_id
    WHERE c.deck_id = ? AND c.card_id = ?`).get(deckId, cardId);
  if (!row || typeof row.course_id !== 'string' || typeof row.chapter_id !== 'string' ||
      typeof row.section_id !== 'string') return;
  const body = JSON.parse(row.body as string) as CustomDeck;
  return {
    tutorial_return_url: `${origin}/${row.course_id}/#${row.chapter_id}/${row.section_id}`,
    tutorial_course_title: typeof body.deck === 'string' ? body.deck : row.course_id,
  };
}

function present<T extends { deck_id: string; card: CustomDeck['cards'][number] | null }>(
  db: DatabaseSync | undefined, snapshot: T, states: Map<string, SavedCard> | undefined, now: Date, origin?: string,
) {
  if (!snapshot.card) return { ...snapshot, intervals_ms: null };
  const state = states?.get(snapshot.card.id);
  if (!state || state.profile !== scheduleProfile) throw new Error('Unsupported saved scheduling profile.');
  return {
    ...snapshot,
    intervals_ms: reviewIntervals(state, now),
    ...tutorialReturn(db, snapshot.deck_id, snapshot.card.id, origin),
  };
}

function currentMixedQueue(db: DatabaseSync | undefined, source: MixedSource, now: Date) {
  const stateDb = schemaExists(db) ? db : undefined;
  const tutorials = source.kind === 'tutorial';
  const revisions = [];
  type Queue = ReturnType<typeof currentQueue>;
  let firstNew: Queue | undefined;
  let selected: { deck: Deck; current: Queue; dueMs: number } | undefined;
  let nextDue = Infinity;
  let dueNow = 0;
  let rawNewRemaining = 0;
  for (const deck of savedDecks(db, source.kind)) {
    const current = currentQueue(stateDb, source, deck, now);
    const { snapshot } = current;
    revisions.push([deck.id, snapshot.revision]);
    dueNow += snapshot.due_now;
    if (snapshot.next_due_at) nextDue = Math.min(nextDue, Date.parse(snapshot.next_due_at));
    if (tutorials && current.firstNew) {
      firstNew ??= current;
      rawNewRemaining += snapshot.new_remaining;
    }
    if (!snapshot.card) continue;
    const dueMs = current.states.get(snapshot.card.id)!.dueMs;
    if (!selected || dueMs < selected.dueMs || (dueMs === selected.dueMs && deck.id.localeCompare(selected.deck.id) < 0)) {
      selected = { deck, current, dueMs };
    }
  }
  const dailyCount = tutorials ? tutorialIntroductionsToday(db, now) : 0;
  const remaining = Math.max(0, tutorialDailyNewLimit - dailyCount);
  if (firstNew && remaining > 0 && selected?.current.snapshot.learn_ahead) selected = undefined;
  const revision = createHash('sha256').update(JSON.stringify([
    tutorials ? 'tutorial-mixed-v1' : 'all-due-v1', scheduleProfile, tutorials ? utcDay(now) : null, dailyCount,
    revisions,
  ])).digest('hex');
  const snapshot = {
    deck_id: selected?.deck.id ?? source.kind, revision,
    ...(selected ? { deck_title: selected.deck.title } : {}),
    card: selected?.current.snapshot.card ?? null,
    attempt_id: selected?.current.snapshot.attempt_id ?? null,
    due_now: dueNow,
    new_remaining: Math.min(rawNewRemaining, remaining),
    ...(rawNewRemaining > 0 && remaining === 0 ? { daily_limit_reached: true as const } : {}),
    next_due_at: nextDue === Infinity ? null : new Date(nextDue).toISOString(),
    ...(selected?.current.snapshot.learn_ahead ? { learn_ahead: true as const } : {}),
  };
  return { firstNew, selected, snapshot };
}

function advance(db: DatabaseSync, queue: string, generation: number) {
  db.prepare(`INSERT INTO fsrs_queues (queue, generation) VALUES (?, ?)
    ON CONFLICT(queue) DO UPDATE SET generation = excluded.generation`).run(queue, generation);
}

function stale() {
  return new StudyConflict('The Due Today queue changed, or the card is not ready. Refresh the queue.');
}

function studyStats(db: DatabaseSync | undefined, source: DueSource, now: Date) {
  const single = findDeck(db, source);
  const decks = source.kind === 'tutorial' || source.kind === 'all' ? savedDecks(db, source.kind) : single && [single];
  if (!decks) return;
  const day = 86_400_000;
  const time = now.getTime();
  const stats = {
    desired_retention: desiredRetention, window_days: 30, delayed_reviews: 0, recalled: 0,
    due_now: 0, upcoming: Array<number>(7).fill(0),
    comparison: { reviews: 0, recalled: 0, mean_prediction: null as number | null, late: 0 },
  };
  if (!db || !schemaExists(db)) return stats;

  // The previous attempt can predate the window. Log order breaks ties between simultaneous ratings.
  const history = db.prepare(`
    WITH attempts AS (
      SELECT rating, reviewed_ms, prediction, scheduled_ms,
        lag(reviewed_ms) OVER (PARTITION BY card_id ORDER BY sequence) AS prior_ms
      FROM ${reviewHistory(db)} WHERE queue = ?
    )
    SELECT count(*) AS total, count(*) FILTER (WHERE rating != 'wrong') AS recalled,
      count(prediction) AS compared, total(prediction) AS expected,
      count(prediction) FILTER (WHERE rating != 'wrong') AS matched,
      count(prediction) FILTER (WHERE reviewed_ms - scheduled_ms >= ?) AS late
    FROM attempts WHERE reviewed_ms BETWEEN ? AND ? AND reviewed_ms - prior_ms >= ?`);
  const scheduled = db.prepare('SELECT card_id, due_ms FROM fsrs_cards WHERE queue = ? AND due_ms <= ?');
  let expected = 0;
  for (const deck of decks) {
    const queue = queueKey(source, deck.id);
    const counts = history.get(queue, day, time - stats.window_days * day, time, day)!;
    stats.delayed_reviews += Number(counts.total);
    stats.recalled += Number(counts.recalled);
    stats.comparison.reviews += Number(counts.compared);
    stats.comparison.recalled += Number(counts.matched);
    stats.comparison.late += Number(counts.late);
    expected += Number(counts.expected);
    const active = new Set(deck.cards.filter(card => !card.archived).map(card => card.id));
    for (const row of scheduled.iterate(queue, time + stats.upcoming.length * day)) {
      if (!active.has(String(row.card_id))) continue;
      const delay = Number(row.due_ms) - time;
      if (delay <= 0) stats.due_now++;
      else stats.upcoming[Math.ceil(delay / day) - 1]++;
    }
  }
  if (stats.comparison.reviews) stats.comparison.mean_prediction = expected / stats.comparison.reviews;
  return stats;
}

export function dueStudyRepository(directory: string, clock: () => Date, tutorialOrigin?: string) {
  const transact = customStudyTransactions(directory);

  function currentSnapshot(db: DatabaseSync | undefined, source: DueSource, now: Date) {
    if (source.kind === 'tutorial' || source.kind === 'all') {
      if (!db && source.kind === 'tutorial') return;
      const current = currentMixedQueue(db, source, now);
      return present(db, current.snapshot, current.selected?.current.states, now, tutorialOrigin);
    }
    const deck = findDeck(db, source);
    if (!deck) return;
    const current = currentQueue(schemaExists(db) ? db : undefined, source, deck, now);
    if (source.kind === 'custom' && isTutorialDeck(db, source.deckId)) {
      const rawNewRemaining = current.snapshot.new_remaining;
      const remaining = remainingTutorialIntroductions(db, now);
      current.snapshot.new_remaining = Math.min(rawNewRemaining, remaining);
      if (rawNewRemaining > 0 && remaining === 0) {
        Object.assign(current.snapshot, { daily_limit_reached: true as const });
      }
    }
    return present(db, current.snapshot, current.states, now, tutorialOrigin);
  }

  return {
    library() {
      return transact(false, db => {
        const now = clock();
        const stateDb = schemaExists(db) ? db : undefined;
        const limit = remainingTutorialIntroductions(db, now);
        const decks = [];
        for (const deck of savedDecks(db, 'library')) {
          const { snapshot } = currentQueue(stateDb, { kind: 'all' }, deck, now);
          const tutorial = isTutorialDeck(db, deck.id);
          decks.push({
            deck_id: deck.id, deck: deck.title, due_now: snapshot.due_now, next_due_at: snapshot.next_due_at,
            new_remaining: tutorial ? Math.min(snapshot.new_remaining, limit) : snapshot.new_remaining,
            ...(tutorial ? { tutorial: true, daily_limit_reached: limit === 0 && snapshot.new_remaining > 0 } : {}),
          });
        }
        return decks;
      }) ?? [];
    },
    stats(source: DueSource) {
      const read = (db?: DatabaseSync) => studyStats(db, source, clock());
      return transact(false, read) ?? (source.kind === 'custom' || source.kind === 'tutorial' ? undefined : read());
    },
    next(source: DueSource) {
      const next = (db?: DatabaseSync) => currentSnapshot(db, source, clock());
      return transact(false, next) ?? (source.kind === 'custom' || source.kind === 'tutorial' ? undefined : next());
    },
    start(source: DueSource, revision: string) {
      if (source.kind === 'all') throw new StudyConflict('All due only includes scheduled reviews.');
      return transact(true, db => {
        setup(db);
        const now = clock();
        if (source.kind === 'tutorial') {
          const current = currentMixedQueue(db, source, now);
          if (current.snapshot.revision !== revision || current.snapshot.due_now !== 0 ||
              current.selected || !current.firstNew || current.snapshot.new_remaining === 0) throw stale();
          if (remainingTutorialIntroductions(db, now) === 0) throw stale();
          const queue = current.firstNew;
          const card = introduceCard(queue.firstNew!.id, now);
          advance(db, queue.queue, queue.generation + 1);
          db.prepare(`INSERT INTO fsrs_cards (queue, card_id, profile, due_ms, last_review_ms, memory)
            VALUES (?, ?, ?, ?, ?, ?)`).run(queue.queue, queue.firstNew!.id, scheduleProfile,
            card.dueMs, card.lastReviewMs, card.memory);
          recordTutorialIntroduction(db, now);
          return currentSnapshot(db, source, now);
        }

        const deck = findDeck(db, source);
        if (!deck) throw stale();
        const { queue, generation, snapshot, firstNew } = currentQueue(db, source, deck, now);
        if (snapshot.revision !== revision || snapshot.due_now !== 0 || !firstNew) throw stale();
        const tutorial = source.kind === 'custom' && isTutorialDeck(db, source.deckId);
        if (tutorial && remainingTutorialIntroductions(db, now) === 0) throw stale();
        const card = introduceCard(firstNew.id, now);
        advance(db, queue, generation + 1);
        db.prepare(`INSERT INTO fsrs_cards (queue, card_id, profile, due_ms, last_review_ms, memory)
          VALUES (?, ?, ?, ?, ?, ?)`).run(queue, firstNew.id, scheduleProfile, card.dueMs, card.lastReviewMs, card.memory);
        if (tutorial) recordTutorialIntroduction(db, now);
        return currentSnapshot(db, source, now);
      });
    },
    review(source: DueSource, input: DueReview) {
      const { deck_id, card_id, request_id, rating, revision } = input;
      if (source.kind === 'custom' && source.deckId !== deck_id) throw stale();
      const receipt = transact(false, db => {
        if (!schemaExists(db)) throw stale();
        if (source.kind === 'tutorial' && !isTutorialDeck(db, deck_id)) throw stale();
        const queueSource: DueSource = source.kind === 'bundled' ? source : { kind: 'custom', deckId: deck_id };
        const queue = queueKey(queueSource, deck_id);
        const previous = db.prepare(`SELECT card_id, rating, expected_revision, receipt_revision
          FROM fsrs_reviews WHERE queue = ? AND request_id = ?`).get(queue, request_id);
        if (previous) {
          if (previous.card_id !== card_id || previous.rating !== rating || previous.expected_revision !== revision) {
            throw new StudyConflict('This request_id already belongs to a different review.');
          }
          return { request_id, revision: String(previous.receipt_revision) };
        }

        const now = clock();
        let deck: Deck | undefined;
        let current: ReturnType<typeof currentQueue>;
        if (source.kind === 'tutorial' || source.kind === 'all') {
          const mixed = currentMixedQueue(db, source, now);
          if (mixed.snapshot.revision !== revision || mixed.selected?.deck.id !== deck_id) throw stale();
          ({ deck, current } = mixed.selected);
        } else {
          deck = findDeck(db, queueSource);
          if (!deck || deck.id !== deck_id) throw stale();
          current = currentQueue(db, queueSource, deck, now);
          if (current.snapshot.revision !== revision) throw stale();
        }
        if (current.snapshot.card?.id !== card_id) throw stale();
        const { generation, states } = current;
        const state = states.get(card_id);
        if (!state || state.profile !== scheduleProfile) throw new Error('Unsupported saved scheduling profile.');

        const card = scheduleReview(state, rating, now);
        const committedRevision = revisionFor(queue, deck.key, generation + 1);
        db.prepare('UPDATE fsrs_cards SET due_ms = ?, last_review_ms = ?, memory = ? WHERE queue = ? AND card_id = ?')
          .run(card.dueMs, card.lastReviewMs, card.memory, queue, card_id);
        db.prepare(`INSERT INTO fsrs_reviews (queue, request_id, card_id, rating, reviewed_ms, expected_revision, receipt_revision)
          VALUES (?, ?, ?, ?, ?, ?, ?)`).run(queue, request_id, card_id, rating, now.getTime(), revision, committedRevision);
        recordReviewContext(db, queue, request_id, deck.key, state, now);
        advance(db, queue, generation + 1);
        return { request_id, revision: committedRevision };
      });
      if (!receipt) throw stale();
      return receipt;
    },
    correct(source: DueSource, input: DueReview) {
      const { deck_id, card_id, request_id, rating } = input;
      if (source.kind === 'custom' && source.deckId !== deck_id) throw stale();
      const receipt = transact(false, db => {
        if (!schemaExists(db) || (source.kind === 'tutorial' && !isTutorialDeck(db, deck_id))) throw stale();
        const queue = queueKey(source, deck_id);
        const prior = previousSchedule(db, queue, input);
        if (prior.replay) return prior.replay;
        const deck = findDeck(db, source.kind === 'bundled' ? source : { kind: 'custom', deckId: deck_id });
        if (!deck || deck.id !== deck_id || deck.key !== prior.deckKey || prior.profile !== scheduleProfile) throw stale();
        const replacement = scheduleReview(prior, rating, new Date(prior.reviewedMs));
        const generation = prior.generation + 1;
        const revision = revisionFor(queue, deck.key, generation);
        db.prepare('UPDATE fsrs_cards SET due_ms = ?, last_review_ms = ?, memory = ? WHERE queue = ? AND card_id = ?')
          .run(replacement.dueMs, replacement.lastReviewMs, replacement.memory, queue, card_id);
        saveCorrection(db, queue, request_id, rating, revision, clock());
        advance(db, queue, generation);
        return { request_id, revision };
      });
      if (!receipt) throw stale();
      return receipt;
    },
  };
}
