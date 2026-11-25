import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { CustomDeck } from './custom-study-deck.ts';
import { customDeckRow, customStudyTransactions } from './custom-study-sqlite.ts';
import { loadBundledDeck, StudyConflict } from './study-queue.ts';
import { introduceCard, scheduleProfile, scheduleReview } from './due-study-scheduler.ts';
import type { DueRating } from './due-study-scheduler.ts';

export type DueSource = { kind: 'bundled' } | { kind: 'custom'; deckId: string };
export type DueReview = { deck_id: string; card_id: string; request_id: string; rating: DueRating; revision: string };
type Deck = { id: string; key: number | string; cards: CustomDeck['cards'] };
type SavedCard = { card_id: string; dueMs: number; lastReviewMs: number | null; memory: string; profile: string };
const learnAheadWindowMs = 10 * 60_000;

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
  `);
}

function schemaExists(db: DatabaseSync | undefined) {
  return !!db?.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'fsrs_queues'").get();
}

function findDeck(db: DatabaseSync | undefined, source: DueSource): Deck | undefined {
  if (source.kind === 'bundled') return loadBundledDeck();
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

function advance(db: DatabaseSync, queue: string, generation: number) {
  db.prepare(`INSERT INTO fsrs_queues (queue, generation) VALUES (?, ?)
    ON CONFLICT(queue) DO UPDATE SET generation = excluded.generation`).run(queue, generation);
}

function stale() {
  return new StudyConflict('The Due Today queue changed, or the card is not ready. Refresh the queue.');
}

export function dueStudyRepository(directory: string, clock: () => Date) {
  const transact = customStudyTransactions(directory);

  return {
    next(source: DueSource) {
      const next = (db?: DatabaseSync) => {
        const deck = findDeck(db, source);
        return deck && currentQueue(schemaExists(db) ? db : undefined, source, deck, clock()).snapshot;
      };
      return transact(false, next) ?? (source.kind === 'bundled' ? next() : undefined);
    },
    start(source: DueSource, revision: string) {
      return transact(true, db => {
        const deck = findDeck(db, source);
        if (!deck) throw stale();
        setup(db);
        const now = clock();
        const { queue, generation, snapshot, firstNew } = currentQueue(db, source, deck, now);
        if (snapshot.revision !== revision || snapshot.due_now !== 0 || !firstNew) throw stale();
        const card = introduceCard(firstNew.id, now);
        advance(db, queue, generation + 1);
        db.prepare(`INSERT INTO fsrs_cards (queue, card_id, profile, due_ms, last_review_ms, memory)
          VALUES (?, ?, ?, ?, ?, ?)`).run(queue, firstNew.id, scheduleProfile, card.dueMs, card.lastReviewMs, card.memory);
        return currentQueue(db, source, deck, now).snapshot;
      });
    },
    review(source: DueSource, input: DueReview) {
      const { deck_id, card_id, request_id, rating, revision } = input;
      if (source.kind === 'custom' && source.deckId !== deck_id) throw stale();
      const receipt = transact(false, db => {
        if (!schemaExists(db)) throw stale();
        const queue = queueKey(source, deck_id);
        const previous = db.prepare(`SELECT card_id, rating, expected_revision, receipt_revision
          FROM fsrs_reviews WHERE queue = ? AND request_id = ?`).get(queue, request_id);
        if (previous) {
          if (previous.card_id !== card_id || previous.rating !== rating || previous.expected_revision !== revision) {
            throw new StudyConflict('This request_id already belongs to a different review.');
          }
          return { request_id, revision: String(previous.receipt_revision) };
        }

        const deck = findDeck(db, source);
        if (!deck || deck.id !== deck_id) throw stale();
        const now = clock();
        const { generation, snapshot, states } = currentQueue(db, source, deck, now);
        if (snapshot.revision !== revision || snapshot.card?.id !== card_id) throw stale();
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
