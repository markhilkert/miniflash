import { isDeepStrictEqual } from 'node:util';
import { StudyConflict } from './study-queue.ts';
import { normalizeNativeDeck, record } from './web-deck.ts';

export const maxDeckBytes = 20 * 1024 * 1024;

type Card = Record<string, unknown> & { id: string };
export type CustomDeck = Record<string, unknown> & { deck_id: string; deck: string; cards: Card[] };
type IncomingDeck = { metadata: Record<string, unknown>; id: string; cards: Card[] };

export function stableReference(value: unknown, maxBytes = 256): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.isWellFormed() &&
    !value.includes('\0') && Buffer.byteLength(value) <= maxBytes;
}

export function customDeckInput(value: unknown): IncomingDeck {
  if (!record(value) || !stableReference(value.deck_id)) throw new Error('Supply a stable deck_id.');
  const normalized = normalizeNativeDeck(value);
  if (value.supplied_ids === false || !normalized.supplied_ids ||
      !normalized.cards.every(card => stableReference(card.id))) {
    throw new Error('Supply a unique stable ID for every card.');
  }
  const { supplied_ids: _suppliedIds, cards, deck, ...normalizedMetadata } = normalized;
  const metadata: Record<string, unknown> = normalizedMetadata;
  delete metadata.key;
  // Omitted deck names, like other omitted metadata, cannot overwrite saved values.
  if (typeof value.deck === 'string' && value.deck !== '') metadata.deck = deck;
  return { metadata, id: value.deck_id, cards };
}

export function mergeCustomDeck(previous: CustomDeck | undefined, incoming: IncomingDeck) {
  const cards = previous?.cards.slice() ?? [];
  const positions = new Map(cards.map((card, index) => [card.id, index]));
  for (const card of incoming.cards) {
    const position = positions.get(card.id);
    const old = position === undefined ? undefined : cards[position];
    if (old && (old.front !== card.front || old.back !== card.back ||
        (card.content_format !== undefined && card.content_format !== (old.content_format ?? 'markdown')))) {
      throw new StudyConflict('An existing card ID has different content.');
    }

    const merged: Card = { ...old, ...card };
    // Without an explicit archive value a merge retains the old status.
    // An omitted saved status and a saved false both mean active.
    if (merged.archived === false) delete merged.archived;
    if (position === undefined) cards.push(merged);
    else cards[position] = merged;
  }
  const result = { deck: 'Imported deck', ...previous, ...incoming.metadata, deck_id: incoming.id, cards };
  // Compare the actual persisted JSON values, ignoring metadata object key order.
  const stored = JSON.stringify(result);
  const deck = JSON.parse(stored) as CustomDeck;
  return { deck, stored, changed: !isDeepStrictEqual(previous, deck) };
}
