import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { customDeckInput, stableReference } from './custom-study-deck.ts';
import { customStudyTransactions, isTutorialDeck, saveCustomDeck, tableExists } from './custom-study-sqlite.ts';
import { findDeck, queueKey, savedDecks, schemaExists } from './due-study-decks.ts';
import type { Deck, DueSource } from './due-study-decks.ts';
import { attemptReader, reviewHistory } from './due-study-history.ts';
import { StudyConflict } from './study-queue.ts';
import { record } from './web-deck.ts';

const day = 86_400_000;
const windowDays = 30;
type Reference = { deck_id: string; card_id: string; revision: string };
type Action = 'flag' | 'unflag' | 'keep' | 'archive' | 'restore';
type Change = Reference & ({ action: Action } | { action: 'note'; note: string } |
  { action: 'replace'; front: string; back: string; learn_next?: boolean });
type Mark = { card_id: string; flagged_ms: number | null; handled_ms: number | null; last_change: string; note: string };
type Misses = { card_id: string; misses: number; first_ms: number; last_ms: number; delayed_successes: number };
type Card = Deck['cards'][number];

export function revisionReference(value: unknown): Reference | undefined {
  if (!record(value)) return;
  const { deck_id, card_id, revision } = value;
  if (!stableReference(deck_id) || !stableReference(card_id) ||
      typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) return;
  return { deck_id, card_id, revision };
}

export function revisionChange(value: unknown, replacement: boolean): Change | undefined {
  const ref = revisionReference(value);
  if (!ref || !record(value)) return;
  const { action, front, back, note, learn_next } = value;
  if (replacement) {
    const hasPriority = Object.hasOwn(value, 'learn_next');
    if (Object.keys(value).length === (hasPriority ? 7 : 6) && (!hasPriority || typeof learn_next === 'boolean') &&
        action === 'replace' && validSide(front) && validSide(back)) {
      return { ...ref, action, front, back, learn_next: learn_next === true };
    }
  } else if (action === 'note' && Object.keys(value).length === 5 && typeof note === 'string' &&
      note.length <= 400 && note.isWellFormed() && !note.includes('\0')) {
    return { ...ref, action, note: note.trim() };
  } else if (Object.keys(value).length === 4 &&
      (action === 'flag' || action === 'unflag' || action === 'keep' || action === 'archive' || action === 'restore')) {
    return { ...ref, action };
  }
}

function validSide(text: unknown): text is string {
  return typeof text === 'string' && text.trim().length > 0 && text.isWellFormed() && !text.includes('\0');
}

function hash(fields: unknown[]) {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

function markFor(db: DatabaseSync, queue: string, cardId: string) {
  if (!tableExists(db, 'fsrs_card_revisions')) return;
  return db.prepare('SELECT * FROM fsrs_card_revisions WHERE queue = ? AND card_id = ?')
    .get(queue, cardId) as Mark | undefined;
}

// Editing depends on this card's content, effective rating and annotations, even across queue views.
function editRevision(queue: string, card: Card, attempt: string | null, mark?: Mark) {
  return hash([queue, card, attempt, mark?.last_change]);
}

export function revisionStatus(db: DatabaseSync, queue: string, card: Card, attempt: string | null) {
  const mark = markFor(db, queue, card.id);
  return {
    flagged: mark?.flagged_ms != null, edit_revision: editRevision(queue, card, attempt, mark),
    revision_note: mark?.note ?? '',
  };
}

function recentMisses(db: DatabaseSync, queue: string, now: number, cardId?: string) {
  if (!schemaExists(db)) return new Map<string, Misses>();
  // A qualifying success must follow the most recent miss, so its preceding attempt is also in the window.
  const query = db.prepare(`WITH attempts AS (
    SELECT card_id, sequence, reviewed_ms, rating,
      lag(reviewed_ms) OVER (PARTITION BY card_id ORDER BY sequence) AS prior_ms,
      max(sequence) FILTER (WHERE rating = 'wrong') OVER (PARTITION BY card_id) AS last_miss
    FROM ${reviewHistory(db)} WHERE queue = ? AND reviewed_ms BETWEEN ? AND ?
    ${cardId ? 'AND card_id = ?' : ''}
  )
  SELECT card_id, count(*) FILTER (WHERE rating = 'wrong') AS misses,
    min(reviewed_ms) FILTER (WHERE rating = 'wrong') AS first_ms,
    max(reviewed_ms) FILTER (WHERE rating = 'wrong') AS last_ms,
    count(*) FILTER (WHERE sequence > last_miss AND reviewed_ms - prior_ms >= ?) AS delayed_successes
  FROM attempts WHERE last_miss IS NOT NULL GROUP BY card_id`);
  const rows = query.all(queue, now - windowDays * day, now, ...(cardId ? [cardId] : []), day) as Misses[];
  return new Map(rows.map(row => [row.card_id, row]));
}

function suggested(misses?: Misses, mark?: Mark) {
  return !!misses && misses.last_ms - misses.first_ms >= day && misses.delayed_successes < 2 &&
    (mark?.handled_ms == null || misses.last_ms > mark.handled_ms);
}

function stale() {
  return new StudyConflict('This card changed. Reopen the list to see the latest version.');
}

function* decksFor(db: DatabaseSync, source: DueSource, archived: boolean) {
  if (source.kind === 'all') yield* savedDecks(db, archived ? 'library' : 'all');
  else if (source.kind === 'tutorial') yield* savedDecks(db, 'tutorial');
  else {
    const deck = findDeck(db, source);
    if (deck) yield deck;
  }
}

function preview(value: string) {
  return value.length <= 240 ? value : value.slice(0, 239).toWellFormed() + '…';
}

function* revisionItems(db: DatabaseSync, source: DueSource, now: number, archived: boolean) {
  const marks = tableExists(db, 'fsrs_card_revisions')
    ? db.prepare('SELECT * FROM fsrs_card_revisions WHERE queue = ?') : undefined;
  for (const deck of decksFor(db, source, archived)) {
    const queue = queueKey(source, deck.id);
    const readOnly = source.kind === 'bundled' || isTutorialDeck(db, deck.id);
    if (archived && readOnly) continue;
    const title = preview(deck.title ?? 'Bundled Ruby sample');
    const states = new Map(((marks?.all(queue) ?? []) as Mark[]).map(mark => [mark.card_id, mark]));
    const recent = archived ? undefined : recentMisses(db, queue, now);
    for (const card of deck.cards) {
      if (Boolean(card.archived) !== archived) continue;
      const mark = states.get(card.id);
      const misses = recent?.get(card.id);
      const repeated = suggested(misses, mark);
      const flagged = mark?.flagged_ms != null && !archived;
      if (!archived && !flagged && !repeated) continue;
      yield { queue, card, mark, deckId: deck.id, title, readOnly, flagged, repeated, misses };
    }
  }
}

function cardContext(db: DatabaseSync, source: DueSource, ref: Reference) {
  const { deck_id, card_id } = ref;
  if ((source.kind === 'custom' && source.deckId !== deck_id) ||
      (source.kind === 'tutorial' && !isTutorialDeck(db, deck_id))) throw stale();
  const deck = findDeck(db, source.kind === 'bundled' ? source : { kind: 'custom', deckId: deck_id });
  const card = deck?.cards.find(item => item.id === card_id);
  if (!deck || deck.id !== deck_id || !card) throw stale();
  const queue = queueKey(source, deck_id);
  const mark = markFor(db, queue, card_id);
  const attempt = schemaExists(db) ? attemptReader(db)(queue, card.id) : 'first';
  const readOnly = source.kind === 'bundled' || isTutorialDeck(db, deck_id);
  return { queue, deck, card, mark, attempt, readOnly };
}

function isListed(db: DatabaseSync, queue: string, cardId: string, now: number, mark?: Mark) {
  return mark?.flagged_ms != null || suggested(recentMisses(db, queue, now, cardId).get(cardId), mark);
}

function historyFor(db: DatabaseSync, queue: string, cardId: string) {
  if (!schemaExists(db)) return [];
  return db.prepare(`SELECT rating, reviewed_ms FROM ${reviewHistory(db)}
    WHERE queue = ? AND card_id = ? ORDER BY sequence DESC LIMIT 5`).all(queue, cardId);
}

function editDeck(db: DatabaseSync, queue: string, deck: Deck, card: Card, change: Change) {
  const cards: Card[] = [{ ...card, archived: change.action !== 'restore' }];
  if (change.action === 'replace') {
    const { front, back } = change;
    if (front === card.front && back === card.back) throw new StudyConflict('Change the question or answer first.');
    const id = randomUUID();
    if (deck.cards.some(item => item.id === id)) throw stale();
    cards.push({ ...card, id, front, back, archived: false, supersedes: card.id });
    if (change.learn_next) {
      // Priority belongs to Due Today. Keep the imported deck and one-pass study order intact.
      db.exec(`CREATE TABLE IF NOT EXISTS fsrs_learn_next (
        position INTEGER PRIMARY KEY, queue TEXT NOT NULL, card_id TEXT NOT NULL, UNIQUE(queue, card_id)
      )`);
      db.prepare('INSERT INTO fsrs_learn_next (queue, card_id) VALUES (?, ?)').run(queue, id);
    }
  }
  // One normal deck merge preserves the original schedule and invalidates stale ratings in both study modes.
  saveCustomDeck(db, customDeckInput({ deck_id: deck.id, cards }));
}

function applyChange(db: DatabaseSync, source: DueSource, change: Change, now: number) {
  const { queue, deck, card, mark, attempt, readOnly } = cardContext(db, source, change);
  const { action, revision } = change;
  const flagging = action === 'flag' || action === 'unflag';
  const editing = action === 'archive' || action === 'restore' || action === 'replace';
  if (editing && readOnly) throw new StudyConflict('Only personal decks can be edited.');

  // The previous revision is part of the digest. Replaying a lost receipt cannot create another replacement.
  const digest = hash([revision, action, action === 'note' ? change.note : null,
    ...(action === 'replace' ? [change.front, change.back] : []),
    ...(action === 'replace' && change.learn_next ? [true] : [])]);
  if (mark?.last_change !== digest) {
    if (editRevision(queue, card, attempt, mark) !== revision) throw stale();
    if (action !== 'note' && Boolean(card.archived) !== (action === 'restore')) throw stale();
    if (action === 'note') {
      if (!mark?.note && (card.archived || !isListed(db, queue, card.id, now, mark))) throw stale();
    } else if (flagging) {
      if (!schemaExists(db) || !db.prepare('SELECT 1 FROM fsrs_cards WHERE queue = ? AND card_id = ?').get(queue, card.id)) {
        throw stale();
      }
    } else if (action !== 'restore' && !isListed(db, queue, card.id, now, mark)) throw stale();
    if (editing) editDeck(db, queue, deck, card, change);
    db.exec(`CREATE TABLE IF NOT EXISTS fsrs_card_revisions (
      queue TEXT NOT NULL, card_id TEXT NOT NULL, flagged_ms INTEGER, handled_ms INTEGER,
      last_change TEXT NOT NULL, note TEXT NOT NULL, PRIMARY KEY (queue, card_id)
    )`);
    const flagged = action === 'note' ? mark?.flagged_ms ?? null : action === 'flag' ? now : null;
    const handled = editing || action === 'keep' ? now : mark?.handled_ms ?? null;
    db.prepare(`INSERT OR REPLACE INTO fsrs_card_revisions
      (queue, card_id, flagged_ms, handled_ms, last_change, note) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(queue, card.id, flagged, handled, digest, action === 'note' ? change.note : mark?.note ?? '');
  }
  if (action === 'replace' && change.learn_next) return { action, learn_next: true };
  return flagging || action === 'note' ? { action, ...revisionStatus(db, queue, card, attempt) } : { action };
}

export function revisionRepository(directory: string, clock: () => Date) {
  const transact = customStudyTransactions(directory);
  return {
    count(source: DueSource) {
      return transact(false, db => {
        let count = 0;
        for (const _ of revisionItems(db, source, clock().getTime(), false)) count++;
        return count;
      }) ?? 0;
    },
    list(source: DueSource, archived = false) {
      return transact(false, db => {
        const attempt = schemaExists(db) ? attemptReader(db) : () => 'first';
        const items = Array.from(revisionItems(db, source, clock().getTime(), archived), item => {
          const { queue, card, mark, deckId, title, readOnly, flagged, repeated, misses } = item;
          return {
            deck_id: deckId, deck: title, card_id: card.id,
            revision: editRevision(queue, card, attempt(queue, card.id), mark), read_only: readOnly, archived, flagged, repeated,
            ...(repeated && misses ? { delayed_successes: misses.delayed_successes } : {}),
            misses: misses?.misses ?? 0, last_ms: mark?.flagged_ms ?? misses?.last_ms ?? 0,
            question: preview(String(card.front)), content_format: card.content_format ?? 'markdown',
            has_note: Boolean(mark?.note),
          };
        });
        return items.sort((a, b) => Number(b.flagged) - Number(a.flagged) || b.last_ms - a.last_ms);
      }) ?? [];
    },
    inspect(source: DueSource, ref: Reference) {
      const result = transact(false, db => {
        const { queue, card, mark, attempt, readOnly } = cardContext(db, source, ref);
        if (ref.revision !== editRevision(queue, card, attempt, mark) ||
            (card.archived ? readOnly : !isListed(db, queue, card.id, clock().getTime(), mark))) throw stale();
        return {
          front: card.front, back: card.back, content_format: card.content_format ?? 'markdown',
          ...(mark?.note ? { note: mark.note } : {}),
          history: historyFor(db, queue, card.id),
        };
      });
      if (!result) throw stale();
      return result;
    },
    change(source: DueSource, change: Change) {
      const result = transact(false, db => applyChange(db, source, change, clock().getTime()));
      if (!result) throw stale();
      return result;
    },
  };
}
