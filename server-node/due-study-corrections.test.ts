import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { customDeckInput } from './custom-study-deck.ts';
import { customStudyRepository, customStudyTransactions } from './custom-study-sqlite.ts';
import { dueStudyRepository } from './due-study-sqlite.ts';
import type { DueSource } from './due-study-sqlite.ts';
import { StudyConflict } from './study-queue.ts';

const source = { kind: 'custom', deckId: 'test-a' } as const;
const other = { kind: 'custom', deckId: 'test-b' } as const;
const all = { kind: 'all' } as const;
const sample = { kind: 'bundled' } as const;
const startTime = Date.parse('2026-06-18T09:00:00Z');

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'miniflash-ratings-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let now = startTime;
  const open = () => dueStudyRepository(directory, () => new Date(now));
  const study = open();
  const decks = customStudyRepository(directory);
  const transact = customStudyTransactions(directory);
  const cards = ['one', 'two'].map(id => ({ id, front: 'Question ' + id, back: 'Answer ' + id }));
  for (const { deckId } of [source, other]) {
    decks.import(customDeckInput({ deck_id: deckId, deck: 'Deck ' + deckId, cards }));
  }
  function start(target: DueSource) {
    return study.start(target, study.next(target)!.revision)!;
  }
  return { study, transact, cards, decks, start, open, at: (ms: number) => { now = ms; } };
}

test('correction restores the exact pre-rating schedule, preserves the auto-started card and keeps both receipts', async t => {
  const { study, start, open, at, transact } = await fixture(t);
  const first = start(source);
  const input = { deck_id: first.deck_id, card_id: 'one', request_id: 'rating', revision: first.revision,
    rating: 'easy' } as const;
  const receipt = study.review(source, input);
  const second = start(source);
  assert.equal(second.card?.id, 'two');
  at(startTime + 40_000);
  const change = { ...input, revision: receipt.revision, rating: 'wrong' } as const;
  const restarted = open();
  assert.throws(() => restarted.correct(source, { ...change, revision: input.revision }), StudyConflict);
  assert.throws(() => restarted.correct(other, change), StudyConflict);
  assert.throws(() => restarted.correct(source, { ...change, card_id: 'two' }), StudyConflict);
  const corrected = restarted.correct(source, change);
  const after = study.next(source)!;
  assert.equal(after.card?.id, 'two');
  assert.equal(after.attempt_id, second.attempt_id);
  assert.equal(Date.parse(after.next_due_at!), startTime + 60_000, 'uses the time of the original attempt');
  assert.notEqual(after.revision, second.revision);
  assert.throws(() => study.review(source, { ...input, request_id: 'stale', card_id: 'two', revision: second.revision }), StudyConflict);
  assert.throws(() => study.correct(source, { ...change, rating: 'medium' }), StudyConflict);
  const nextGrade = { ...input, card_id: 'two', request_id: 'next', revision: after.revision };
  study.review(source, nextGrade);
  const early = study.next(source)!;
  assert.equal(early.card?.id, 'one');
  assert.equal(early.learn_ahead, true);
  assert.equal(early.attempt_id, corrected.revision);
  assert.deepEqual(open().correct(source, change), corrected);
  assert.deepEqual(open().review(source, input), receipt);
  assert.deepEqual(study.next(source), early);
  transact(false, db => {
    assert.equal(db.prepare('SELECT count(*) AS n FROM fsrs_reviews').get()!.n, 2);
    assert.equal(db.prepare('SELECT count(*) AS n FROM fsrs_before_review').get()!.n, 1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM fsrs_rating_corrections').get()!.n, 1);
  });
});

test('correcting a late review recomputes memory and delayed recall exactly like an initially correct grade', async t => {
  const { study, start, at, transact } = await fixture(t);
  for (const deck of [source, other]) {
    const first = start(deck);
    study.review(deck, { deck_id: deck.deckId, card_id: 'one', revision: first.revision, request_id: 'same', rating: 'easy' });
  }
  at(Date.parse(study.next(source)!.next_due_at!) + 86_400_000);
  const mixed = study.next(all)!;
  assert.equal(mixed.deck_id, source.deckId);
  const miss = { deck_id: source.deckId, card_id: 'one', revision: mixed.revision, request_id: 'second', rating: 'wrong' } as const;
  const receipt = study.review(all, miss);
  study.review(other, { ...miss, deck_id: other.deckId, revision: study.next(other)!.revision, rating: 'medium' });
  assert.equal(study.stats(all)?.recalled, 1);
  assert.equal(study.stats(all)?.delayed_reviews, 2);
  study.correct(all, { ...miss, revision: receipt.revision, rating: 'medium' });
  assert.equal(study.stats(all)?.recalled, 2);
  assert.equal(study.stats(all)?.delayed_reviews, 2);
  assert.equal(study.stats(source)?.recalled, 1);
  transact(false, db => {
    const [corrected, control] = db.prepare('SELECT memory, due_ms, last_review_ms FROM fsrs_cards ORDER BY queue').all();
    assert.deepEqual(corrected, control);
  });
});

test('a newer rating or an import blocks a stale correction without modifying the queue', async t => {
  const { study, start, decks, cards } = await fixture(t);
  const first = start(source);
  const input = { deck_id: first.deck_id, card_id: 'one', request_id: 'first', revision: first.revision, rating: 'wrong' } as const;
  const receipt = study.review(source, input);
  const second = start(source);
  const newer = { ...input, request_id: 'newer', card_id: 'two', revision: second.revision };
  const latest = study.review(source, newer);
  const current = study.next(source);
  assert.throws(() => study.correct(source, { ...input, revision: receipt.revision, rating: 'easy' }), StudyConflict);
  assert.deepEqual(study.next(source), current);
  decks.import(customDeckInput({ deck_id: source.deckId, deck: 'Renamed', cards }));
  const renamed = study.next(source);
  assert.throws(() => study.correct(source, { ...newer, revision: latest.revision, rating: 'easy' }), StudyConflict);
  assert.deepEqual(study.next(source), renamed);
});

test('All due shares schedules, excludes samples, new cards and early retries, and takes the oldest ready card first', async t => {
  const { study, start, at, transact, cards, decks } = await fixture(t);
  start(sample);
  assert.equal(study.next(all)?.card, null);
  assert.equal(study.next(all)?.new_remaining, 0);
  assert.throws(() => start(all), StudyConflict);
  const a = start(source);
  study.review(source, { deck_id: a.deck_id, card_id: 'one', revision: a.revision, request_id: 'a1', rating: 'medium' });
  const b = start(other);
  study.review(other, { deck_id: b.deck_id, card_id: 'one', revision: b.revision, request_id: 'b1', rating: 'wrong' });
  decks.import(customDeckInput({ deck_id: other.deckId, cards: [{ ...cards[1], archived: true }] }));
  assert.equal(study.next(other)?.learn_ahead, true);
  assert.equal(study.next(all)?.card, null);
  assert.deepEqual(study.library(), [
    { deck_id: 'test-a', deck: 'Deck test-a', due_now: 0, new_remaining: 1, next_due_at: new Date(startTime + 600_000).toISOString() },
    { deck_id: 'test-b', deck: 'Deck test-b', due_now: 0, new_remaining: 0, next_due_at: new Date(startTime + 60_000).toISOString() },
  ], 'inventory excludes early offers, archived cards, sample decks and card contents');
  assert.equal(study.next(all)?.next_due_at, new Date(startTime + 60_000).toISOString());
  assert.deepEqual(study.stats(all)?.upcoming, [2, 0, 0, 0, 0, 0, 0]);
  at(startTime + 600_000);
  const ready = study.next(all)!;
  assert.deepEqual(study.library().map(deck => deck.due_now), [1, 1]);
  assert.equal(ready.due_now, 2);
  assert.equal(ready.deck_id, other.deckId);
  assert.equal(ready.card?.id, 'one');
  const input = { deck_id: ready.deck_id, card_id: 'one', revision: ready.revision, request_id: 'all1', rating: 'easy' } as const;
  assert.throws(() => study.review(all, { ...input, deck_id: source.deckId }), StudyConflict);
  const receipt = study.review(all, input);
  assert.equal(study.next(other)?.due_now, 0);
  assert.equal(study.next(all)?.deck_id, source.deckId);
  assert.deepEqual(study.review(all, input), receipt);
  assert.throws(() => study.review(all, { ...input, deck_id: source.deckId }), StudyConflict);
  decks.import(customDeckInput({ deck_id: source.deckId, cards: [{ ...cards[0], archived: true }] }));
  assert.equal(study.next(all)?.card, null);
  assert.equal(study.next(sample)?.due_now, 1);
  transact(false, db => assert.equal(db.prepare('SELECT count(*) AS n FROM fsrs_cards').get()!.n, 3));
});

test('older rating logs are readable before a new review installs correction support', async t => {
  const { study, start, open, at, transact } = await fixture(t);
  const first = start(source);
  const input = { deck_id: first.deck_id, card_id: 'one', request_id: 'legacy', rating: 'wrong', revision: first.revision } as const;
  const receipt = study.review(source, input);
  const before = study.next(source);
  // Reproduce a pre-upgrade database using only the temporary fixture's original scheduling tables.
  transact(false, db => db.exec('DROP TABLE fsrs_before_review; DROP TABLE fsrs_rating_corrections; DROP TABLE fsrs_review_predictions'));
  const upgraded = open();
  assert.deepEqual(upgraded.next(source), before);
  assert.deepEqual(upgraded.review(source, input), receipt);
  assert.throws(() => upgraded.correct(source, { ...input, revision: receipt.revision, rating: 'easy' }), StudyConflict);
  at(startTime + 86_400_000);
  const next = upgraded.next(all)!;
  assert.equal(next.attempt_id, receipt.revision);
  assert.equal(upgraded.stats(all)?.delayed_reviews, 0);
  const another = { ...input, request_id: 'modern', revision: next.revision, rating: 'hard' } as const;
  const latest = upgraded.review(all, another);
  assert.equal(upgraded.stats(source)?.recalled, 1);
  open().correct(all, { ...another, revision: latest.revision, rating: 'wrong' });
  assert.equal(upgraded.stats(all)?.recalled, 0);
  assert.equal(upgraded.stats(all)?.delayed_reviews, 1);
  assert.equal(upgraded.next(source)?.card, null, 'two wrong ratings in a row must wait');
});

test('All due handles escaped deck IDs and ignores changes to decks with no scheduled cards', async t => {
  const { study, start, decks, cards } = await fixture(t);
  const id = 'mixed "quotes" / \\ + \n \u001b 雪';
  decks.import(customDeckInput({ deck_id: id, deck: 'Symbols', cards }));
  start({ kind: 'custom', deckId: id });
  const ready = study.next(all)!;
  assert.equal(ready.deck_id, id);
  assert.equal(ready.card?.id, 'one');
  decks.import(customDeckInput({ deck_id: source.deckId, deck: 'Unstarted', cards }));
  assert.deepEqual(study.next(all), ready);
  const input = { deck_id: id, card_id: 'one', revision: ready.revision, request_id: 'escaped', rating: 'medium' } as const;
  const receipt = study.review(all, input);
  assert.throws(() => study.correct({ kind: 'tutorial' }, { ...input, revision: receipt.revision, rating: 'easy' }), StudyConflict);
  assert.equal(study.stats(all)?.upcoming[0], 1);
});
