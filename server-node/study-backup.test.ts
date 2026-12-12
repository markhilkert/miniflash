import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { customDeckInput } from './custom-study-deck.ts';
import { customStudyRepository } from './custom-study-sqlite.ts';
import { dueStudyRepository } from './due-study-sqlite.ts';
import { revisionRepository } from './due-revisions.ts';
import { loadBundledDeck, nextCard, recordReview } from './study-queue.ts';
import { sqliteReviewRepository } from './study-sqlite.ts';

const program = fileURLToPath(new URL('./study-backup.ts', import.meta.url));
const manifest = 'miniflash-server-backup.json';
const database = 'custom-study.sqlite3';
const card = { id: 'one', front: 'What is six plus four?', back: 'Ten' };
const deck = { deck_id: 'sums', deck: 'Practice sums', cards: [card] };
const source = { kind: 'custom', deckId: deck.deck_id } as const;

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'miniflash-backup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, study: join(root, 'study'), saved: join(root, 'snapshot'), restored: join(root, 'restored') };
}

function command(status: number, ...args: string[]) {
  const result = spawnSync(process.execPath, [program, ...args], { encoding: 'utf8', timeout: 12_000 });
  assert.equal(result.status, status, result.stderr);
  for (const value of [card.front, deck.deck, args[1]]) {
    assert.ok(!result.stdout.includes(value) && !result.stderr.includes(value), 'reports exclude card content and paths');
  }
  return result.stdout + result.stderr;
}

test('a live backup restores new WAL ratings, corrections, predictions and the separate one-pass queue', async t => {
  const { study, saved, restored } = await setup(t);
  const decks = customStudyRepository(study);
  decks.import(customDeckInput(deck));
  const sample = loadBundledDeck();
  const legacy = sqliteReviewRepository(study);
  recordReview(legacy, sample, { card_id: sample.cards[0].id, deck_id: sample.id, request_id: 'first',
    rating: 'medium', expectedRevision: 0 });
  const keeper = new DatabaseSync(join(study, database));
  try {
    // Pin an earlier snapshot so the new reviews cannot be checkpointed before the backup.
    keeper.exec('PRAGMA journal_mode=WAL; BEGIN; SELECT count(*) FROM custom_decks');
    let time = Date.parse('2026-01-01T12:00:00Z');
    const clock = () => new Date(time);
    const due = dueStudyRepository(study, clock);
    const first = due.start(source, due.next(source)!.revision)!;
    const input = { deck_id: deck.deck_id, card_id: card.id, request_id: 'a', revision: first.revision, rating: 'easy' } as const;
    due.review(source, input);
    time = Date.parse(due.next(source)!.next_due_at!);
    const request = { ...input, request_id: 'b', revision: due.next(source)!.revision };
    const receipt = due.review(source, request);
    const correction = { ...request, revision: receipt.revision, rating: 'wrong' } as const;
    const corrected = due.correct(source, correction);
    const revisions = revisionRepository(study, clock);
    const retry = due.next(source)!;
    assert.ok('edit_revision' in retry);
    revisions.change(source, { deck_id: deck.deck_id, card_id: card.id, revision: retry.edit_revision, action: 'flag' });
    revisions.change(source, { ...revisions.list(source)[0], action: 'note', note: 'Explain the addition.' });
    const flags = revisions.list(source);
    assert.equal(flags.length, 1);
    const before = due.next(source);
    const stats = due.stats(source);
    assert.equal(stats?.comparison.reviews, 1);
    assert.ok((await stat(join(study, database + '-wal'))).size > 0);
    await writeFile(join(study, 'unrelated.txt'), 'Not part of study data');
    assert.match(command(0, 'create', study, saved), /Verified 2 databases/);
    assert.deepEqual(await readdir(saved).then(names => names.sort()), [database, manifest, 'study.sqlite3']);
    assert.equal((await stat(saved)).mode & 0o077, 0);
    for (const file of await readdir(saved)) assert.equal((await stat(join(saved, file))).mode & 0o077, 0);
    assert.ok(!(await readFile(join(saved, manifest), 'utf8')).includes(deck.deck));
    assert.deepEqual(due.next(source), before);
    decks.import(customDeckInput({ ...deck, cards: [{ ...card, id: 'added-later' }] }));
    command(0, 'verify', saved);
    command(0, 'restore', saved, restored);
    assert.deepEqual(await readdir(restored).then(names => names.sort()), [database, 'study.sqlite3']);
    assert.deepEqual(nextCard(sqliteReviewRepository(restored), sample), nextCard(legacy, sample));
    const recovered = dueStudyRepository(restored, clock);
    assert.deepEqual(revisionRepository(restored, clock).list(source), flags);
    assert.deepEqual(recovered.next(source), before);
    assert.deepEqual(recovered.stats(source), stats);
    assert.deepEqual(recovered.review(source, request), receipt);
    assert.deepEqual(recovered.correct(source, correction), corrected);
    assert.equal(due.next(source)?.new_remaining, 1, 'new ratings and cards in the original are independent');
    command(0, 'verify', saved);
  } finally {
    keeper.close();
  }
});

test('a backup of server decks alone rejects an overwrite and detects damaged snapshots before restore', async t => {
  const { study, saved, restored } = await setup(t);
  command(1, 'create', study, saved);
  assert.ok(!existsSync(study) && !existsSync(saved));
  customStudyRepository(study).import(customDeckInput(deck));
  assert.match(command(0, 'create', study, saved), /Verified 1 database/);
  command(1, 'create', study, saved);
  command(1, 'restore', saved, study);
  assert.deepEqual(customStudyRepository(study).next(deck.deck_id)?.card, card);
  command(0, 'verify', saved);
  await writeFile(join(saved, database + '-wal'), '');
  command(1, 'verify', saved);
  await rm(join(saved, database + '-wal'));
  await appendFile(join(saved, database), 'damaged');
  assert.match(command(1, 'verify', saved), /checksum mismatch/);
  command(1, 'restore', saved, restored);
  assert.equal(existsSync(restored), false);
});

test('backup rejects linked files, an invalid database and targets inside the checkout', async t => {
  const { study, saved, root } = await setup(t);
  customStudyRepository(study).import(customDeckInput(deck));
  const linked = join(root, 'linked');
  await mkdir(linked);
  await symlink(join(study, database), join(linked, database));
  command(1, 'create', linked, saved);
  assert.equal(existsSync(saved), false);
  await link(join(study, database), join(root, 'second-link'));
  command(1, 'create', study, saved);
  await rm(join(root, 'second-link'));
  command(1, 'create', study, fileURLToPath(new URL('../static/', import.meta.url)));
  await writeFile(join(study, 'study.sqlite3'), 'invalid');
  command(1, 'create', study, saved);
  assert.equal(existsSync(saved), false);
  assert.deepEqual(customStudyRepository(study).next(deck.deck_id)?.card, card);
});
