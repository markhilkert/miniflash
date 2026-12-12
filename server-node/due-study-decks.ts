import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { CustomDeck } from './custom-study-deck.ts';
import { customDeckRow, tableExists } from './custom-study-sqlite.ts';
import { scheduleProfile } from './due-study-scheduler.ts';
import { loadBundledDeck } from './study-queue.ts';

export type MixedSource = { kind: 'tutorial' } | { kind: 'all' };
export type DueSource = { kind: 'bundled' } | { kind: 'custom'; deckId: string } | MixedSource;
export type Deck = { id: string; key: number | string; cards: CustomDeck['cards']; title?: string };

export function schemaExists(db: DatabaseSync | undefined) {
  return tableExists(db, 'fsrs_queues');
}

export function findDeck(db: DatabaseSync | undefined, source: DueSource): Deck | undefined {
  if (source.kind === 'bundled') return loadBundledDeck();
  if (source.kind !== 'custom' || !tableExists(db, 'custom_decks')) return;
  const row = db && customDeckRow(db, source.deckId);
  if (row) {
    const deck = JSON.parse(row.body) as CustomDeck;
    return { id: source.deckId, key: row.revision, cards: deck.cards, title: deck.deck };
  }
}

export function queueKey(source: DueSource, deckId: string) {
  // Mixed queues share each underlying deck's schedule and review receipts.
  return JSON.stringify([source.kind === 'bundled' ? 'bundled' : 'custom', deckId]);
}

export function revisionFor(queue: string, deckVersion: Deck['key'], generation: number) {
  return createHash('sha256').update(JSON.stringify([scheduleProfile, queue, deckVersion, generation])).digest('hex');
}

export function queueGeneration(db: DatabaseSync | undefined, queue: string) {
  const row = db?.prepare('SELECT generation FROM fsrs_queues WHERE queue = ?').get(queue);
  return Number(row?.generation ?? 0);
}

export function* savedDecks(db: DatabaseSync | undefined, view: 'tutorial' | 'all' | 'library'): Generator<Deck> {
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
