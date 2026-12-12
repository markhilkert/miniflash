import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { CustomDeck } from './custom-study-deck.ts';
import { customDeckRow, customStudyTransactions } from './custom-study-sqlite.ts';
import { loadBundledDeck, StudyConflict } from './study-queue.ts';
import { introduceCard, scheduleProfile, scheduleReview } from './due-study-scheduler.ts';
import type { DueRating } from './due-study-scheduler.ts';
import { pilotCardIds, pilotChapterId, pilotCourseId, pilotDeckId, pilotDeckName, pilotSectionId } from './tutorial-pilot.ts';

export type DueSource = { kind: 'bundled' } | { kind: 'custom'; deckId: string } | { kind: 'tutorial' };
export type DueReview = { deck_id: string; card_id: string; request_id: string; rating: DueRating; revision: string };
type Deck = { id: string; key: number | string; cards: CustomDeck['cards'] };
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
  if (source.kind === 'tutorial' || !tableExists(db, 'custom_decks')) return;
  const row = db && customDeckRow(db, source.deckId);
  if (row) return { id: source.deckId, key: row.revision, cards: (JSON.parse(row.body) as CustomDeck).cards };
}

function queueKey(source: DueSource, deckId: string) {
  return JSON.stringify([source.kind, deckId]);
}

function revisionFor(queue: string, deckVersion: Deck['key'], generation: number) {
  return createHash('sha256').update(JSON.stringify([scheduleProfile, queue, deckVersion, generation])).digest('hex');
}

function findLearnAheadCard(db: DatabaseSync, queue: string, deck: Deck, states: Map<string, SavedCard>, nowMs: number) {
  const recentRatings = db.prepare(
    'SELECT rating FROM fsrs_reviews WHERE queue = ? AND card_id = ? ORDER BY rowid DESC LIMIT 2',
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
  const last = db.prepare('SELECT receipt_revision FROM fsrs_reviews WHERE queue = ? AND card_id = ? ORDER BY rowid DESC LIMIT 1')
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
  const early = db && !firstReady && !firstNew && nextDue - nowMs <= learnAheadWindowMs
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

function tutorialDecks(db: DatabaseSync | undefined): Deck[] {
  if (!tableExists(db, 'tutorial_companion_unlocks') || !tableExists(db, 'custom_decks')) return [];
  return (db!.prepare(`SELECT d.deck_id, d.revision, d.body FROM custom_decks d
    JOIN tutorial_companion_unlocks u ON u.deck_id = d.deck_id ORDER BY d.deck_id`).all() as
      Array<{ deck_id: string; revision: number; body: string }>).map(row => ({
    id: row.deck_id,
    key: row.revision,
    cards: (JSON.parse(row.body) as CustomDeck).cards,
  }));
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

function withTutorialReturn<T extends { card: CustomDeck['cards'][number] | null }>(
  db: DatabaseSync | undefined, snapshot: T, origin?: string,
) {
  if (!snapshot.card || !('deck_id' in snapshot) || typeof snapshot.deck_id !== 'string') return snapshot;
  return { ...snapshot, ...tutorialReturn(db, snapshot.deck_id, snapshot.card.id, origin) };
}

function currentTutorialQueue(db: DatabaseSync, now: Date) {
  const stateDb = schemaExists(db) ? db : undefined;
  const queues = tutorialDecks(db).map(deck => ({
    deck,
    current: currentQueue(stateDb, { kind: 'custom', deckId: deck.id }, deck, now),
  }));
  const ready = queues.filter(item => item.current.snapshot.card && item.current.snapshot.due_now > 0);
  const early = queues.filter(item => item.current.snapshot.card && item.current.snapshot.learn_ahead);
  const rank = (item: typeof queues[number]) =>
    item.current.states.get(item.current.snapshot.card!.id)?.dueMs ?? Infinity;
  ready.sort((left, right) => rank(left) - rank(right) || left.deck.id.localeCompare(right.deck.id));
  early.sort((left, right) => rank(left) - rank(right) || left.deck.id.localeCompare(right.deck.id));
  const selected = ready[0] ?? early[0];
  const firstNew = queues.find(item => item.current.firstNew);
  const dailyCount = tutorialIntroductionsToday(db, now);
  const remaining = Math.max(0, tutorialDailyNewLimit - dailyCount);
  const rawNewRemaining = queues.reduce((total, item) => total + item.current.snapshot.new_remaining, 0);
  const nextDue = queues.reduce((earliest, item) => {
    const due = item.current.snapshot.next_due_at;
    return due ? Math.min(earliest, Date.parse(due)) : earliest;
  }, Infinity);
  const revision = createHash('sha256').update(JSON.stringify([
    'tutorial-mixed-v1', scheduleProfile, utcDay(now), dailyCount,
    queues.map(item => [item.deck.id, item.current.snapshot.revision]),
  ])).digest('hex');
  const snapshot = {
    deck_id: selected?.deck.id ?? 'tutorial', revision,
    card: selected?.current.snapshot.card ?? null,
    attempt_id: selected?.current.snapshot.attempt_id ?? null,
    due_now: queues.reduce((total, item) => total + item.current.snapshot.due_now, 0),
    new_remaining: Math.min(rawNewRemaining, remaining),
    ...(rawNewRemaining > 0 && remaining === 0 ? { daily_limit_reached: true as const } : {}),
    next_due_at: nextDue === Infinity ? null : new Date(nextDue).toISOString(),
    ...(selected?.current.snapshot.learn_ahead ? { learn_ahead: true as const } : {}),
  };
  return { queues, firstNew, selected, snapshot };
}

function advance(db: DatabaseSync, queue: string, generation: number) {
  db.prepare(`INSERT INTO fsrs_queues (queue, generation) VALUES (?, ?)
    ON CONFLICT(queue) DO UPDATE SET generation = excluded.generation`).run(queue, generation);
}

function stale() {
  return new StudyConflict('The Due Today queue changed, or the card is not ready. Refresh the queue.');
}

export function dueStudyRepository(directory: string, clock: () => Date, tutorialOrigin?: string) {
  const transact = customStudyTransactions(directory);

  function currentSnapshot(db: DatabaseSync | undefined, source: DueSource, now: Date) {
    if (source.kind === 'tutorial') {
      if (!db) return;
      return withTutorialReturn(db, currentTutorialQueue(db, now).snapshot, tutorialOrigin);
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
    return withTutorialReturn(db, current.snapshot, tutorialOrigin);
  }

  return {
    next(source: DueSource) {
      const next = (db?: DatabaseSync) => currentSnapshot(db, source, clock());
      return transact(false, next) ?? (source.kind === 'bundled' ? next() : undefined);
    },
    start(source: DueSource, revision: string) {
      return transact(true, db => {
        setup(db);
        const now = clock();
        if (source.kind === 'tutorial') {
          const current = currentTutorialQueue(db, now);
          if (current.snapshot.revision !== revision || current.snapshot.due_now !== 0 ||
              current.selected || !current.firstNew || current.snapshot.new_remaining === 0) throw stale();
          if (remainingTutorialIntroductions(db, now) === 0) throw stale();
          const { deck, current: queue } = current.firstNew;
          const card = introduceCard(queue.firstNew!.id, now);
          advance(db, queue.queue, queue.generation + 1);
          db.prepare(`INSERT INTO fsrs_cards (queue, card_id, profile, due_ms, last_review_ms, memory)
            VALUES (?, ?, ?, ?, ?, ?)`).run(queue.queue, queue.firstNew!.id, scheduleProfile,
            card.dueMs, card.lastReviewMs, card.memory);
          recordTutorialIntroduction(db, now);
          return withTutorialReturn(db, currentTutorialQueue(db, now).snapshot, tutorialOrigin);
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
        const queueSource: DueSource = source.kind === 'tutorial' ? { kind: 'custom', deckId: deck_id } : source;
        const queue = queueKey(queueSource, deck_id);
        const previous = db.prepare(`SELECT card_id, rating, expected_revision, receipt_revision
          FROM fsrs_reviews WHERE queue = ? AND request_id = ?`).get(queue, request_id);
        if (previous) {
          if (previous.card_id !== card_id || previous.rating !== rating || previous.expected_revision !== revision) {
            throw new StudyConflict('This request_id already belongs to a different review.');
          }
          return { request_id, revision: String(previous.receipt_revision) };
        }

        const deck = findDeck(db, queueSource);
        if (!deck || deck.id !== deck_id) throw stale();
        const now = clock();
        let generation: number;
        let states: Map<string, SavedCard>;
        if (source.kind === 'tutorial') {
          const current = currentTutorialQueue(db, now);
          const selected = current.queues.find(item => item.deck.id === deck_id);
          if (current.snapshot.revision !== revision || current.snapshot.deck_id !== deck_id ||
              current.snapshot.card?.id !== card_id || !selected) throw stale();
          generation = selected.current.generation;
          states = selected.current.states;
        } else {
          const current = currentQueue(db, queueSource, deck, now);
          if (current.snapshot.revision !== revision || current.snapshot.card?.id !== card_id) throw stale();
          generation = current.generation;
          states = current.states;
        }
        const state = states.get(card_id);
        if (!state || state.profile !== scheduleProfile) throw new Error('Unsupported saved scheduling profile.');

        const card = scheduleReview(state, rating, now);
        const committedRevision = revisionFor(queue, deck.key, generation + 1);
        db.prepare('UPDATE fsrs_cards SET due_ms = ?, last_review_ms = ?, memory = ? WHERE queue = ? AND card_id = ?')
          .run(card.dueMs, card.lastReviewMs, card.memory, queue, card_id);
        db.prepare(`INSERT INTO fsrs_reviews (queue, request_id, card_id, rating, reviewed_ms, expected_revision, receipt_revision)
          VALUES (?, ?, ?, ?, ?, ?, ?)`).run(queue, request_id, card_id, rating, now.getTime(), revision, committedRevision);
        advance(db, queue, generation + 1);
        return { request_id, revision: committedRevision };
      });
      if (!receipt) throw stale();
      return receipt;
    },
  };
}
