import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { StudyConflict } from './study-queue.ts';
import type { QueueIdentity, RecordedReview, ReviewLedger, ReviewRepository } from './study-queue.ts';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const webRoot = realpathSync(join(root, 'static'));
export const backupManifest = 'miniflash-server-backup.json';

export function checkLiveDirectory(directory: string) {
  const marker = join(dirname(checkedDatabase(directory)), backupManifest);
  if (lstatSync(marker, { throwIfNoEntry: false })) {
    throw new Error('This is a backup or unfinished restore. Restore it into a new study directory before starting MiniFlash.');
  }
}

function resolveExistingAncestors(path: string): string {
  if (lstatSync(path, { throwIfNoEntry: false })) return realpathSync(path);
  return join(resolveExistingAncestors(dirname(path)), basename(path));
}

function inside(directory: string, parent: string): boolean {
  const path = relative(parent, directory);
  return path === '' || (path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path));
}

export function checkedDatabase(directory: string, filename: 'study.sqlite3' | 'custom-study.sqlite3' = 'study.sqlite3'): string {
  const expanded = directory === '~' ? homedir() : directory.startsWith('~/') ? join(homedir(), directory.slice(2)) : directory;
  const canonical = resolveExistingAncestors(resolve(expanded));
  if (inside(canonical, root) || inside(canonical, webRoot)) {
    throw new Error('Choose a study data directory outside the repository.');
  }
  const database = join(canonical, filename);
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const stat = lstatSync(database + suffix, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) {
      throw new Error('The study database and its sidecars must be regular files, not links.');
    }
  }
  return database;
}

function ledgerFor(db: DatabaseSync): ReviewLedger {
  return {
    revision() {
      const row = db.prepare('SELECT COALESCE(MAX(revision), 0) AS revision FROM study_reviews').get();
      if (typeof row?.revision !== 'number' || !Number.isSafeInteger(row.revision)) throw new Error('Invalid ledger revision.');
      return row.revision;
    },
    find(requestId) {
      return db.prepare('SELECT revision AS committedRevision, card_id, rating FROM study_reviews WHERE request_id = ?')
        .get(requestId) as RecordedReview | undefined;
    },
    append(review) {
      db.prepare('INSERT INTO study_reviews (revision, request_id, card_id, rating) VALUES (?, ?, ?, ?)')
        .run(review.committedRevision, review.request_id, review.card_id, review.rating);
    },
  };
}

export function sqliteReviewRepository(directory: string): ReviewRepository {
  // Validate the option at startup without creating anything.
  const configured = checkedDatabase(directory);
  return {
    transact<T>(identity: QueueIdentity, operation: (ledger: ReviewLedger) => T): T {
      const path = checkedDatabase(dirname(configured));
      if (path !== configured) throw new Error('The study data directory changed.');
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      if (checkedDatabase(dirname(path)) !== path) throw new Error('The study data directory changed.');
      const db = new DatabaseSync(path, { timeout: 1000, defensive: true });
      try {
        db.exec('BEGIN IMMEDIATE');
        db.exec(`
          CREATE TABLE IF NOT EXISTS study_queue (
            slot INTEGER PRIMARY KEY CHECK (slot = 1),
            deck_id TEXT NOT NULL,
            deck_key TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS study_reviews (
            revision INTEGER PRIMARY KEY,
            request_id TEXT NOT NULL UNIQUE,
            card_id TEXT NOT NULL UNIQUE,
            rating TEXT NOT NULL
          );
        `);
        db.prepare('INSERT OR IGNORE INTO study_queue VALUES (1, ?, ?)').run(identity.id, identity.key);
        const saved = db.prepare('SELECT deck_id, deck_key FROM study_queue WHERE slot = 1').get();
        if (saved?.deck_id !== identity.id || saved.deck_key !== identity.key) {
          throw new StudyConflict('The bundled queue changed. Choose a separate study data directory.');
        }
        const result = operation(ledgerFor(db));
        db.exec('COMMIT');
        return result;
      } finally {
        // Closing rolls back any transaction which did not reach COMMIT.
        db.close();
      }
    },
  };
}
