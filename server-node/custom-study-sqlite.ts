import { lstatSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { mergeCustomDeck } from './custom-study-deck.ts';
import type { CustomDeck } from './custom-study-deck.ts';
import { checkedDatabase } from './study-sqlite.ts';
import { StudyConflict } from './study-queue.ts';
import type { reviewFields } from './study-queue.ts';

type DeckRow = { revision: number; body: string };
type Review = NonNullable<ReturnType<typeof reviewFields>>;

const filename = 'custom-study.sqlite3';

export function customDeckRow(db: DatabaseSync, id: string) {
  return db.prepare('SELECT revision, body FROM custom_decks WHERE deck_id = ?').get(id) as DeckRow | undefined;
}

export function tableExists(db: DatabaseSync | undefined, name: string) {
  return !!db?.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name);
}

export function isTutorialDeck(db: DatabaseSync | undefined, id: string) {
  return tableExists(db, 'tutorial_companion_unlocks') &&
    !!db!.prepare('SELECT 1 FROM tutorial_companion_unlocks WHERE deck_id = ?').get(id);
}

export function saveCustomDeck(db: DatabaseSync, incoming: Parameters<typeof mergeCustomDeck>[1]) {
  if (isTutorialDeck(db, incoming.id)) throw new StudyConflict('Tutorial decks are managed by their course catalog.');
  const row = customDeckRow(db, incoming.id);
  const before = row ? JSON.parse(row.body) as CustomDeck : undefined;
  const { deck, stored, changed } = mergeCustomDeck(before, incoming);
  if (!row) {
    db.prepare('INSERT INTO custom_decks (deck_id, title_json, revision, body) VALUES (?, ?, 0, ?)')
      .run(deck.deck_id, JSON.stringify(deck.deck), stored);
  } else if (changed) {
    db.prepare('UPDATE custom_decks SET title_json = ?, revision = revision + 1, body = ? WHERE deck_id = ?')
      .run(JSON.stringify(deck.deck), stored, deck.deck_id);
  }
  return { deck_id: deck.deck_id, deck: deck.deck, changed };
}

function firstUnreviewed(db: DatabaseSync, deck: CustomDeck) {
  const reviewed = new Set(db.prepare('SELECT card_id FROM custom_reviews WHERE deck_id = ?')
    .all(deck.deck_id).map(row => row.card_id));
  return deck.cards.find(card => card.archived !== true && !reviewed.has(card.id)) ?? null;
}

export function customStudyTransactions(directory: string) {
  const configured = checkedDatabase(directory, filename);

  return function transact<T>(create: boolean, operation: (db: DatabaseSync) => T): T | undefined {
    const path = checkedDatabase(dirname(configured), filename);
    if (path !== configured) throw new Error('The study data directory changed.');
    if (!create && !lstatSync(path, { throwIfNoEntry: false })) return;
    if (create) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    if (checkedDatabase(dirname(path), filename) !== path) throw new Error('The study data directory changed.');
    const db = new DatabaseSync(path, { timeout: 1000, defensive: true });
    try {
      db.exec('BEGIN IMMEDIATE');
      if (create) db.exec(`
        CREATE TABLE IF NOT EXISTS custom_decks (
          deck_id TEXT PRIMARY KEY NOT NULL,
          title_json TEXT NOT NULL,
          revision INTEGER NOT NULL,
          body TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS custom_reviews (
          deck_id TEXT NOT NULL REFERENCES custom_decks(deck_id),
          request_id TEXT NOT NULL,
          card_id TEXT NOT NULL,
          rating TEXT NOT NULL,
          revision INTEGER NOT NULL,
          PRIMARY KEY (deck_id, request_id),
          UNIQUE (deck_id, card_id)
        );
      `);
      const result = operation(db);
      db.exec('COMMIT');
      return result;
    } finally {
      db.close();
    }
  };
}

export function customStudyRepository(directory: string) {
  const transact = customStudyTransactions(directory);
  return {
    list() {
      return transact(false, db => db.prepare('SELECT deck_id, title_json FROM custom_decks ORDER BY rowid').all()
        .map(row => ({ deck_id: row.deck_id, deck: JSON.parse(row.title_json as string),
          ...(isTutorialDeck(db, row.deck_id as string) ? { tutorial: true } : {}) }))) ?? [];
    },
    import(incoming: Parameters<typeof mergeCustomDeck>[1]) {
      return transact(true, db => saveCustomDeck(db, incoming));
    },
    next(id: string) {
      return transact(false, db => {
        const row = customDeckRow(db, id);
        if (!row) return;
        return { deck_id: id, revision: row.revision, card: firstUnreviewed(db, JSON.parse(row.body) as CustomDeck) };
      });
    },
    review(review: Review) {
      const { deck_id, card_id, request_id, rating, expectedRevision } = review;
      const stale = () => new StudyConflict('The review is stale. Fetch the current card before rating.');
      const receipt = transact(false, db => {
        const row = customDeckRow(db, deck_id);
        if (!row) throw stale();
        const revision = expectedRevision + 1;
        const previous = db.prepare('SELECT revision, card_id, rating FROM custom_reviews WHERE deck_id = ? AND request_id = ?')
          .get(deck_id, request_id);
        if (previous) {
          if (previous.revision !== revision || previous.card_id !== card_id || previous.rating !== rating) {
            throw new StudyConflict('This request_id already belongs to a different review.');
          }
        } else {
          if (row.revision !== expectedRevision ||
              firstUnreviewed(db, JSON.parse(row.body) as CustomDeck)?.id !== card_id) throw stale();
          db.prepare('INSERT INTO custom_reviews (deck_id, request_id, card_id, rating, revision) VALUES (?, ?, ?, ?, ?)')
            .run(deck_id, request_id, card_id, rating, revision);
          db.prepare('UPDATE custom_decks SET revision = ? WHERE deck_id = ?').run(revision, deck_id);
        }
        return { request_id, revision };
      });
      if (!receipt) throw stale();
      return receipt;
    },
  };
}
