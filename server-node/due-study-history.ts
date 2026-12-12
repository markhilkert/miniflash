import type { DatabaseSync } from 'node:sqlite';
import type { DueReview } from './due-study-sqlite.ts';
import { predictedRecall } from './due-study-scheduler.ts';
import type { DueRating } from './due-study-scheduler.ts';
import { StudyConflict } from './study-queue.ts';

type PriorSchedule = { dueMs: number; lastReviewMs: number | null; memory: string; profile: string };

function supportsCorrections(db: DatabaseSync) {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'fsrs_rating_corrections'").get();
}

// Keep the originally acknowledged request intact for retries. The scheduler and
// stats see the corrected rating at the original time, with a new attempt ID.
export function reviewHistory(db: DatabaseSync) {
  if (!supportsCorrections(db)) {
    return '(SELECT rowid AS sequence, *, NULL AS prediction, NULL AS scheduled_ms FROM fsrs_reviews)';
  }
  return `(SELECT r.rowid AS sequence, r.queue, r.card_id, r.reviewed_ms,
    p.prediction, p.scheduled_ms,
    coalesce(c.rating, r.rating) AS rating, coalesce(c.receipt_revision, r.receipt_revision) AS receipt_revision
    FROM fsrs_reviews r LEFT JOIN fsrs_rating_corrections c
    ON c.queue = r.queue AND c.request_id = r.request_id
    LEFT JOIN fsrs_review_predictions p ON p.queue = r.queue AND p.request_id = r.request_id)`;
}

// A receipt changes when this card is rated or corrected, even if the clock did not advance.
export function attemptReader(db: DatabaseSync) {
  const latest = db.prepare(`SELECT receipt_revision FROM ${reviewHistory(db)}
    WHERE queue = ? AND card_id = ? ORDER BY sequence DESC LIMIT 1`);
  return (queue: string, cardId: string) => String(latest.get(queue, cardId)?.receipt_revision ?? 'first');
}

export function recordReviewContext(
  db: DatabaseSync, queue: string, requestId: string, deckKey: string | number, prior: PriorSchedule, now: Date,
) {
  // Older libraries can already have a card open when the server upgrades.
  db.exec(`
    CREATE TABLE IF NOT EXISTS fsrs_before_review (
      queue TEXT PRIMARY KEY NOT NULL,
      request_id TEXT NOT NULL,
      deck_key TEXT NOT NULL,
      due_ms INTEGER NOT NULL,
      last_review_ms INTEGER,
      memory TEXT NOT NULL,
      profile TEXT NOT NULL,
      FOREIGN KEY(queue, request_id) REFERENCES fsrs_reviews(queue, request_id)
    );
    CREATE TABLE IF NOT EXISTS fsrs_rating_corrections (
      queue TEXT NOT NULL,
      request_id TEXT NOT NULL,
      rating TEXT NOT NULL,
      receipt_revision TEXT NOT NULL,
      corrected_ms INTEGER NOT NULL,
      PRIMARY KEY(queue, request_id),
      FOREIGN KEY(queue, request_id) REFERENCES fsrs_reviews(queue, request_id)
    );
    CREATE TABLE IF NOT EXISTS fsrs_review_predictions (
      queue TEXT NOT NULL,
      request_id TEXT NOT NULL,
      prediction REAL NOT NULL,
      scheduled_ms INTEGER NOT NULL,
      PRIMARY KEY(queue, request_id),
      FOREIGN KEY(queue, request_id) REFERENCES fsrs_reviews(queue, request_id)
    );
  `);
  db.prepare(`INSERT OR REPLACE INTO fsrs_before_review
    (queue, request_id, deck_key, due_ms, last_review_ms, memory, profile) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(queue, requestId, JSON.stringify(deckKey), prior.dueMs, prior.lastReviewMs, prior.memory, prior.profile);
  const prediction = predictedRecall(prior, now);
  if (prediction !== null) {
    db.prepare('INSERT INTO fsrs_review_predictions (queue, request_id, prediction, scheduled_ms) VALUES (?, ?, ?, ?)')
      .run(queue, requestId, prediction, prior.dueMs);
  }
}

type Correction = (PriorSchedule & { replay?: never; deckKey: string | number; reviewedMs: number; generation: number })
  | { replay: { request_id: string; revision: string } };

export function previousSchedule(db: DatabaseSync, queue: string, input: DueReview): Correction {
  const conflict = new StudyConflict('The last rating changed or is no longer available.');
  if (!supportsCorrections(db)) throw conflict;
  const { card_id, request_id, rating, revision } = input;
  const review = db.prepare(`SELECT r.rating, r.reviewed_ms, c.rating AS corrected, c.receipt_revision AS receipt
    FROM fsrs_reviews r LEFT JOIN fsrs_rating_corrections c ON c.queue = r.queue AND c.request_id = r.request_id
    WHERE r.queue = ? AND r.request_id = ? AND r.card_id = ? AND r.receipt_revision = ?`)
    .get(queue, request_id, card_id, revision);
  if (!review || review.rating === rating) throw conflict;
  if (review.corrected) {
    if (review.corrected !== rating) throw conflict;
    return { replay: { request_id, revision: String(review.receipt) } };
  }
  const prior = db.prepare(`SELECT b.deck_key, b.due_ms, b.last_review_ms, b.memory, b.profile, q.generation
    FROM fsrs_before_review b JOIN fsrs_queues q USING (queue)
    JOIN fsrs_cards c ON c.queue = b.queue AND c.card_id = ? AND c.profile = b.profile
    WHERE b.queue = ? AND b.request_id = ?
    AND b.request_id = (SELECT request_id FROM fsrs_reviews WHERE queue = b.queue ORDER BY rowid DESC LIMIT 1)`)
    .get(card_id, queue, request_id);
  if (!prior) throw conflict;
  return {
    deckKey: JSON.parse(String(prior.deck_key)), generation: Number(prior.generation),
    reviewedMs: Number(review.reviewed_ms), dueMs: Number(prior.due_ms),
    lastReviewMs: prior.last_review_ms === null ? null : Number(prior.last_review_ms),
    memory: String(prior.memory), profile: String(prior.profile),
  };
}

export function saveCorrection(
  db: DatabaseSync, queue: string, requestId: string, rating: DueRating, revision: string, now: Date,
) {
  db.prepare(`INSERT INTO fsrs_rating_corrections
    (queue, request_id, rating, receipt_revision, corrected_ms) VALUES (?, ?, ?, ?, ?)`)
    .run(queue, requestId, rating, revision, now.getTime());
}
