import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

type Rating = 'wrong' | 'hard' | 'medium' | 'easy';
type Card = Record<string, unknown> & { id: string };
type ReviewCommand = {
  deck_id: string; card_id: string; request_id: string; rating: Rating; expectedRevision: number;
};
export type RecordedReview = Pick<ReviewCommand, 'card_id' | 'rating'> & { committedRevision: number };
export type QueueIdentity = { id: string; key: string };
type Deck = QueueIdentity & { cards: Card[] };
export interface ReviewLedger {
  revision(): number;
  find(requestId: string): RecordedReview | undefined;
  append(review: RecordedReview & { request_id: string }): void;
}
export interface ReviewRepository {
  transact<T>(identity: QueueIdentity, operation: (ledger: ReviewLedger) => T): T;
}
export class StudyConflict extends Error {}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonblank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function loadBundledDeck(): Deck {
  const source: unknown = JSON.parse(readFileSync(new URL('../example_cards.json', import.meta.url), 'utf8'));
  if (!object(source) || !nonblank(source.deck_id) || !Array.isArray(source.cards) || !source.cards.length) {
    throw new Error('Invalid bundled deck.');
  }
  const cards: Card[] = [];
  const ids = new Set<string>();
  for (const value of source.cards as unknown[]) {
    if (!object(value) || !nonblank(value.front) || !nonblank(value.back) ||
        !(typeof value.id === 'number' && Number.isSafeInteger(value.id) || nonblank(value.id)) ||
        ('archived' in value && typeof value.archived !== 'boolean')) {
      throw new Error('Invalid bundled card.');
    }
    const id = String(value.id);
    if (ids.has(id) || ['__proto__', 'constructor', 'prototype'].includes(id)) {
      throw new Error('Invalid bundled card ID.');
    }
    ids.add(id);
    const card: Card = { ...value, id };
    for (const field of ['topic', 'source', 'source_deck', 'tags', 'content_format']) {
      if (card[field] === null) delete card[field];
    }
    cards.push(card);
  }
  // This identity protects the saved order even when the bundled file changes.
  const key = createHash('sha256').update(JSON.stringify([source.deck, cards])).digest('hex');
  return { id: source.deck_id, key, cards: cards.filter(card => card.archived !== true) };
}

export function reviewFields(value: unknown): ReviewCommand | undefined {
  if (!object(value) || Object.keys(value).length !== 5) return;
  const { deck_id, card_id, request_id, rating, revision } = value;
  if (!nonblank(deck_id) || !nonblank(card_id) || !nonblank(request_id) || !request_id.isWellFormed() ||
      (rating !== 'wrong' && rating !== 'hard' && rating !== 'medium' && rating !== 'easy') ||
      typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return;
  return { deck_id, card_id, request_id, rating, expectedRevision: revision };
}

export function nextCard(repository: ReviewRepository, deck: Deck) {
  return repository.transact({ id: deck.id, key: deck.key }, ledger => {
    const revision = ledger.revision();
    return { deck_id: deck.id, revision, card: deck.cards[revision] ?? null };
  });
}

export function recordReview(repository: ReviewRepository, deck: Deck, review: ReviewCommand) {
  return repository.transact({ id: deck.id, key: deck.key }, ledger => {
    const receipt = { request_id: review.request_id, revision: review.expectedRevision + 1 };
    if (review.deck_id !== deck.id) throw new StudyConflict('The review does not match the bundled queue.');
    const previous = ledger.find(review.request_id);
    if (previous) {
      if (previous.committedRevision !== receipt.revision || previous.card_id !== review.card_id || previous.rating !== review.rating) {
        throw new StudyConflict('This request_id already belongs to a different review.');
      }
      return receipt;
    }
    const revision = ledger.revision();
    if (revision !== review.expectedRevision || deck.cards[revision]?.id !== review.card_id) {
      throw new StudyConflict('The review is stale. Fetch the current card before rating.');
    }
    ledger.append({ request_id: review.request_id, card_id: review.card_id, rating: review.rating,
      committedRevision: receipt.revision });
    return receipt;
  });
}
