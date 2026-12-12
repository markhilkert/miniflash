import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import fastify from 'fastify';
import { customDeckInput } from './custom-study-deck.ts';
import { customStudyRepository, customStudyTransactions } from './custom-study-sqlite.ts';
import { revisionRepository } from './due-revisions.ts';
import { registerDueStudyRoutes } from './due-study-http.ts';
import { dueStudyRepository } from './due-study-sqlite.ts';
import type { DueSource } from './due-study-sqlite.ts';
import { readReviewBody } from './study-http.ts';
import { loadBundledDeck, StudyConflict } from './study-queue.ts';

const source = { kind: 'custom', deckId: 'sums' } as const;
const other = { kind: 'custom', deckId: 'other' } as const;
const all = { kind: 'all' } as const;
const sample = { kind: 'bundled' } as const;
const tutorial = { kind: 'tutorial' } as const;
const card = { id: 'one', front: 'What is 4 + 6?', back: 'Ten', tags: ['addition'], topic: 'Sums' };
const initial = Date.parse('2026-04-01T11:00:00Z');
const day = 86_400_000;

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'miniflash-revisions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'store');
  let now = initial;
  const clock = () => new Date(now);
  const decks = customStudyRepository(directory);
  const study = dueStudyRepository(directory, clock);
  const changes = revisionRepository(directory, clock);
  function start(target: DueSource = source) {
    const opened = study.start(target, study.next(target)!.revision)!;
    assert.ok(opened.card && 'edit_revision' in opened);
    return { deck_id: opened.deck_id, card_id: opened.card.id, revision: opened.edit_revision };
  }
  function grade(rating: 'wrong' | 'medium' | 'easy', id: string) {
    const next = study.next(source)!;
    const input = { deck_id: next.deck_id, card_id: next.card!.id, revision: next.revision, rating, request_id: id };
    const receipt = study.review(source, input);
    return { ...input, revision: receipt.revision };
  }
  function saved() {
    return customStudyTransactions(directory)(false, db => JSON.parse(String(
      db.prepare('SELECT body FROM custom_decks WHERE deck_id = ?').get(source.deckId)!.body)));
  }
  return { directory, study, changes, decks, clock, start, grade, saved, at: (offset: number) => { now = initial + offset; } };
}

test('flags survive restart across views without changing ratings, queue revisions or another deck', async t => {
  const { study, changes, decks, directory, start, clock } = await setup(t);
  assert.deepEqual(changes.list(all), []);
  assert.equal(existsSync(directory), false);
  for (const deck of [source, other]) decks.import(customDeckInput({ deck_id: deck.deckId, cards: [card] }));
  const ref = start();
  const before = study.next(all)!;
  const flag = { ...ref, action: 'flag' } as const;
  const receipt = changes.change(all, flag);
  const reopened = revisionRepository(directory, clock);
  assert.deepEqual(reopened.change(source, flag), receipt);
  assert.deepEqual(reopened.list(other), []);
  assert.deepEqual(reopened.list(source), reopened.list(all));
  const [item] = reopened.list(all);
  assert.equal(item.flagged, true);
  assert.equal(item.repeated, false);
  assert.equal(item.question, card.front);
  assert.equal('back' in item, false);
  assert.equal('tags' in item, false);
  assert.deepEqual(reopened.inspect(all, item), { front: card.front, back: card.back, content_format: 'markdown', history: [] });
  assert.equal(study.next(all)!.revision, before.revision);
  assert.equal(study.next(source)!.attempt_id, before.attempt_id);
  assert.throws(() => reopened.change(other, flag), StudyConflict);
  assert.throws(() => reopened.change(tutorial, flag), StudyConflict);
  assert.throws(() => reopened.change(source, { ...ref, action: 'archive' }), StudyConflict);
  reopened.change(all, { ...item, action: 'unflag' });
  assert.throws(() => reopened.change(source, flag), StudyConflict, 'a late retry cannot revive a removed flag');
  assert.deepEqual(reopened.list(all), []);
  const input = { deck_id: ref.deck_id, card_id: ref.card_id, revision: before.revision, request_id: 'first', rating: 'wrong' } as const;
  const rating = study.review(all, input);
  const retry = study.next(source)!;
  assert.ok('edit_revision' in retry);
  reopened.change(source, { ...ref, revision: retry.edit_revision, action: 'flag' });
  study.correct(source, { ...input, revision: rating.revision, rating: 'easy' });
  assert.equal(reopened.inspect(all, reopened.list(all)[0]).history[0].rating, 'easy');
  assert.equal(study.next(all)?.due_now, 0);
});

test('notes stay with the original card, survive flag removal and never enter the deck or rating history', async t => {
  const { changes, study, start, decks, saved, directory, clock } = await setup(t);
  decks.import(customDeckInput({ deck_id: source.deckId, cards: [card] }));
  const ref = start();
  const note = 'Specify the operation in the question.';
  assert.throws(() => changes.change(source, { ...ref, action: 'note', note }), StudyConflict);
  const before = study.next(source)!;
  changes.change(source, { ...ref, action: 'flag' });
  const [flagged] = changes.list(source);
  const write = { ...flagged, action: 'note', note } as const;
  const receipt = changes.change(all, write);
  assert.deepEqual(revisionRepository(directory, clock).change(source, write), receipt);
  assert.throws(() => changes.change(source, { ...write, note: 'A competing note' }), StudyConflict);
  const [annotated] = changes.list(all);
  assert.equal(annotated.has_note, true);
  assert.equal(JSON.stringify(annotated).includes(note), false);
  assert.equal(changes.inspect(source, annotated).note, note);
  assert.equal(study.next(source)?.revision, before.revision);
  changes.change(all, { ...annotated, action: 'unflag' });
  assert.deepEqual(changes.list(all), []);
  const current = study.next(source)!;
  assert.ok('edit_revision' in current && !current.flagged);
  assert.equal(current.revision_note, note);
  changes.change(all, { ...ref, revision: current.edit_revision, action: 'flag' });
  changes.change(source, { ...changes.list(source)[0], action: 'replace', front: 'Add 4 and 6.', back: '10' });
  const [archived] = changes.list(all, true);
  assert.equal(changes.inspect(all, archived).note, note);
  assert.equal(changes.inspect(all, archived).history.length, 0);
  assert.equal(JSON.stringify(saved()).includes(note), false);
  changes.change(source, { ...archived, action: 'note', note: '' });
  assert.equal(changes.list(all, true)[0].has_note, false);
  start();
  const fresh = study.next(all)!;
  assert.ok('revision_note' in fresh && !fresh.revision_note);
});

test('only spaced misses in 30 days suggest revision and a corrected rating counts once', async t => {
  const { changes, study, start, grade, decks, at } = await setup(t);
  decks.import(customDeckInput({ deck_id: source.deckId, cards: [card] }));
  start();
  grade('wrong', 'miss');
  at(10_000);
  grade('wrong', 'quick');
  assert.deepEqual(changes.list(all), [], 'a same-session retry is not enough');
  at(day - 1);
  grade('wrong', 'almost');
  assert.deepEqual(changes.list(source), []);
  at(day + 60_000);
  const slip = grade('wrong', 'later');
  const [stale] = changes.list(source);
  assert.equal(stale.misses, 4);
  assert.equal(stale.repeated, true);
  assert.equal(stale.flagged, false);
  study.correct(source, { ...slip, rating: 'easy' });
  assert.deepEqual(changes.list(source), []);
  assert.throws(() => changes.change(all, { ...stale, action: 'archive' }), StudyConflict);
  at(5 * day);
  assert.ok(study.next(source)?.card);
  grade('wrong', 'again');
  const [suggestion] = changes.list(all);
  assert.equal(suggestion.misses, 4);
  assert.equal(changes.inspect(source, suggestion).history.length, 5);
  changes.change(all, { ...suggestion, action: 'keep' });
  assert.deepEqual(changes.list(source), []);
  at(6 * day);
  grade('wrong', 'new-miss');
  const [returned] = changes.list(source);
  assert.equal(returned.misses, 5);
  assert.equal(returned.repeated, true);
  at(35 * day);
  assert.equal(changes.list(source)[0].misses, 2);
  at(35 * day + 1);
  assert.deepEqual(changes.list(source), []);
});

test('two delayed recalls resolve a suggestion, corrections can reopen it and a manual flag survives', async t => {
  const { study, changes, start, grade, decks, at } = await setup(t);
  decks.import(customDeckInput({ deck_id: source.deckId, cards: [card] }));
  start();
  grade('wrong', 'first');
  at(day);
  grade('wrong', 'second');
  assert.equal(changes.count(all), 1);
  const due = () => at(Date.parse(study.next(source)!.next_due_at!) - initial);
  due();
  grade('medium', 'quick-1');
  due();
  grade('medium', 'quick-2');
  assert.equal(changes.count(source), 1);
  due();
  grade('medium', 'one-day');
  const [before] = changes.list(all);
  assert.ok(before.repeated);
  assert.equal(before.delayed_successes, 1);
  due();
  const correction = grade('medium', 'two-days');
  assert.equal(study.stats(all)?.recalled, 2);
  assert.equal(changes.count(source), 0);
  assert.throws(() => changes.change(source, { ...before, action: 'archive' }), StudyConflict);
  study.correct(all, { ...correction, rating: 'wrong' });
  const [returned] = changes.list(source);
  assert.equal(returned.misses, 3);
  assert.equal(returned.delayed_successes, 0);
  changes.change(all, { ...returned, action: 'flag' });
  changes.change(all, { ...changes.list(all)[0], action: 'note', note: 'Check the wording.' });
  due();
  grade('medium', 'relearn');
  due();
  grade('medium', 'recovered-once');
  assert.equal(changes.list(all)[0].repeated, true);
  due();
  grade('medium', 'recovered-twice');
  const [manual] = changes.list(all);
  assert.equal(manual.repeated, false);
  assert.equal(manual.flagged, true);
  assert.equal(changes.inspect(source, manual).note, 'Check the wording.');
  changes.change(source, { ...manual, action: 'unflag' });
  assert.deepEqual(changes.list(all), []);
});

test('card edits survive unrelated ratings, corrections, deck renames and imports but reject same-card changes', async t => {
  const { study, changes, start, grade, decks, saved } = await setup(t);
  const second = { id: 'two', front: '5 + 6?', back: '11' };
  decks.import(customDeckInput({ deck_id: source.deckId, cards: [card, second] }));
  const ref = start();
  changes.change(source, { ...ref, action: 'flag' });
  const [ungraded] = changes.list(source);
  const own = grade('medium', 'one');
  const [graded] = changes.list(source);
  assert.throws(() => changes.inspect(source, ungraded), StudyConflict);
  study.correct(source, { ...own, rating: 'easy' });
  assert.throws(() => changes.change(source, { ...graded, action: 'archive' }), StudyConflict);
  const [editing] = changes.list(all);
  start();
  const unrelated = grade('medium', 'two');
  study.correct(source, { ...unrelated, rating: 'easy' });
  decks.import(customDeckInput({ deck_id: source.deckId, deck: 'Renamed', cards: [{ ...second, topic: 'Addition' }] }));
  assert.equal(changes.list(source)[0].revision, editing.revision);
  changes.change(all, { ...editing, action: 'replace', front: 'Add 4 and 6.', back: 'Ten' });
  assert.equal(saved().deck, 'Renamed');
  assert.equal(saved().cards[1].topic, 'Addition');
  assert.equal(saved().cards[2].supersedes, card.id);
  assert.equal(saved().cards.length, 3);
});

test('Learn this next survives a restart, waits for ready reviews, then jumps 100 unseen cards exactly once', async t => {
  const { study, changes, start, grade, decks, saved, at, directory, clock } = await setup(t);
  const backlog = Array.from({ length: 100 }, (_, n) => ({ id: 'add-' + n, front: '1 + ' + n + '?', back: String(1 + n) }));
  const dueCard = { id: 'other-review', front: '2 + 4?', back: '6' };
  decks.import(customDeckInput({ deck_id: source.deckId, cards: [dueCard, card, ...backlog] }));
  start();
  grade('medium', 'due-later');
  changes.change(source, { ...start(), action: 'flag' });
  const action = { ...changes.list(all)[0], action: 'replace', front: 'Add 4 and 6.', back: 'Ten', learn_next: true } as const;
  changes.change(all, action);
  changes.change(source, action);
  assert.throws(() => changes.change(source, { ...action, learn_next: false }), StudyConflict);
  const replacement = saved().cards.at(-1);
  assert.equal(replacement.supersedes, card.id);
  assert.equal(replacement.learn_next, undefined);
  assert.equal(saved().cards.length, 103);
  const reopened = dueStudyRepository(directory, clock);
  const waiting = reopened.next(source)!;
  assert.ok('learn_next' in waiting && waiting.learn_next);
  assert.equal(reopened.library()[0].learn_next, true);
  assert.equal(waiting.new_remaining, 101);
  assert.equal(reopened.next(all)!.new_remaining, 0);
  assert.equal(reopened.next(all)!.card, null);
  assert.equal(decks.next(source.deckId)?.card?.id, dueCard.id);
  at(600_000);
  assert.throws(() => reopened.start(source, waiting.revision), StudyConflict);
  assert.equal(study.next(source)?.card?.id, dueCard.id);
  grade('easy', 'due-first');
  const introduced = reopened.start(source, reopened.next(source)!.revision)!;
  assert.equal(introduced.card?.id, replacement.id);
  assert.equal(introduced.attempt_id, 'first');
  assert.equal(reopened.library()[0].learn_next, undefined);
  grade('medium', 'replacement');
  assert.equal(start().card_id, backlog[0].id);
});

test('unselected rewrites stay in import order and multiple priorities use the most recent choice first', async t => {
  const { changes, start, grade, decks, saved } = await setup(t);
  const cards = ['a', 'b', 'c', 'd'].map(id => ({ ...card, id }));
  decks.import(customDeckInput({ deck_id: source.deckId, cards }));
  for (const id of ['a', 'b', 'c']) {
    const ref = start();
    assert.equal(ref.card_id, id);
    changes.change(all, { ...ref, action: 'flag' });
    grade('medium', id);
  }
  for (const id of ['a', 'b', 'c']) {
    const ref = changes.list(all).find(item => item.card_id === id)!;
    changes.change(source, { ...ref, action: 'replace', front: 'Updated ' + id, back: 'Ten', learn_next: id !== 'a' });
  }
  const [a, b, c] = saved().cards.slice(-3);
  assert.equal(decks.next(source.deckId)?.card?.id, 'd');
  for (const id of [c.id, b.id, 'd', a.id]) {
    assert.equal(start().card_id, id);
    grade('medium', 'review-' + id);
  }
});

test('archive and replace is atomic, preserves the old schedule, and learns new content from scratch', async t => {
  const { study, changes, start, grade, decks, saved, at } = await setup(t);
  const original = { ...card, front: '<b>4 + 6?</b>', content_format: 'html', extra_fields: ['math'] };
  const custom = { deck_id: source.deckId, deck: 'Sums', cards: [original] };
  decks.import(customDeckInput(custom));
  const onePass = decks.next(source.deckId)!;
  const ref = start();
  changes.change(source, { ...ref, action: 'flag' });
  grade('wrong', 'initial');
  at(day);
  const active = study.next(source)!;
  const correction = grade('wrong', 'delayed');
  const before = study.stats(source)!;
  assert.equal(before.delayed_reviews, 1);
  const [candidate] = changes.list(all);
  assert.equal(candidate.repeated && candidate.flagged, true);
  const replacement = { ...candidate, action: 'replace', front: '<b>How much is 4 + 6?</b>', back: '10' } as const;
  assert.throws(() => changes.change(source, { ...replacement, front: original.front, back: original.back }), StudyConflict);
  assert.deepEqual(saved(), custom);
  const changed = changes.change(all, replacement);
  assert.deepEqual(changes.change(source, replacement), changed);
  assert.throws(() => changes.change(all, { ...replacement, back: 'Something else' }), StudyConflict);
  assert.throws(() => study.correct(source, { ...correction, rating: 'medium' }), StudyConflict);
  assert.throws(() => decks.review({ deck_id: source.deckId, card_id: card.id, request_id: 'one-pass', rating: 'hard',
    expectedRevision: onePass.revision }), StudyConflict);
  assert.throws(() => study.review(source, { ...correction, revision: active.revision, request_id: 'stale' }), StudyConflict);
  const data = saved();
  assert.equal(data.cards.length, 2);
  const [old, fresh] = data.cards;
  assert.deepEqual(old, { ...original, archived: true });
  assert.notEqual(old.id, fresh.id);
  assert.deepEqual(fresh, { ...original, id: fresh.id, front: replacement.front, back: replacement.back, supersedes: old.id });
  assert.deepEqual(decks.next(source.deckId)?.card, fresh);
  assert.equal(study.next(source)?.new_remaining, 1);
  assert.equal(study.next(all)?.card, null);
  assert.equal(study.stats(source)?.delayed_reviews, 1);
  assert.deepEqual(study.stats(source)?.upcoming, Array(7).fill(0));
  assert.deepEqual(changes.list(source), []);
  assert.equal(decks.import(customDeckInput(custom))?.changed, false, 'reimport preserves the archive and replacement');
  const [archived] = changes.list(all, true);
  assert.equal(changes.inspect(source, archived).history.length, 2);
  assert.equal(archived.card_id, card.id);
  const newCard = start();
  assert.equal(newCard.card_id, fresh.id);
  assert.equal(study.next(source)?.attempt_id, 'first');
  assert.equal(changes.list(all, true)[0].revision, archived.revision);
  grade('easy', 'fresh');
  const restore = { ...archived, action: 'restore' } as const;
  changes.change(all, restore);
  changes.change(all, restore);
  assert.deepEqual(changes.list(source, true), []);
  assert.deepEqual(changes.list(source), [], 'restoring does not re-open the old suggestion');
  assert.equal(study.next(source)?.next_due_at, new Date(initial + day + 60_000).toISOString());
  at(day + 61_000);
  assert.equal(study.next(source)?.attempt_id, correction.revision);
  assert.equal(study.next(source)?.card?.front, original.front);
  assert.equal(study.stats(source)?.delayed_reviews, before.delayed_reviews);
});

test('the sample and managed tutorials allow personal flags but reject edits even through mixed views', async t => {
  const { study, changes, directory, decks, start } = await setup(t);
  const bundled = loadBundledDeck();
  decks.import(customDeckInput({ deck_id: bundled.id, cards: [bundled.cards[0]] }));
  customStudyTransactions(directory)(true, db => {
    db.exec('CREATE TABLE tutorial_companion_unlocks(deck_id TEXT PRIMARY KEY)');
    db.prepare('INSERT INTO tutorial_companion_unlocks VALUES (?)').run(bundled.id);
  });
  const sampleRef = start(sample);
  const managedRef = start(tutorial);
  assert.equal(sampleRef.card_id, managedRef.card_id);
  assert.notEqual(sampleRef.revision, managedRef.revision);
  changes.change(sample, { ...sampleRef, action: 'flag' });
  assert.deepEqual(changes.list(all), []);
  changes.change(all, { ...managedRef, action: 'flag' });
  const individual = { kind: 'custom', deckId: bundled.id } as const;
  const [managed] = changes.list(individual);
  const [example] = changes.list(sample);
  assert.deepEqual(changes.list(all), [managed]);
  assert.deepEqual(changes.list(tutorial), [managed]);
  assert.equal(managed.read_only && example.read_only, true);
  assert.throws(() => changes.inspect(all, example), StudyConflict);
  for (const target of [sample, individual, all, tutorial]) {
    const item = target === sample ? example : managed;
    assert.throws(() => changes.change(target, { ...item, action: 'archive' }), StudyConflict);
    assert.throws(() => changes.change(target, { ...item, action: 'replace', front: 'New?', back: 'Yes' }), StudyConflict);
    assert.equal(study.next(target)?.card?.id, managedRef.card_id);
  }
  changes.change(tutorial, { ...managed, action: 'keep' });
  assert.deepEqual(changes.list(all), []);
  assert.deepEqual(changes.list(sample), [example]);
});

test('new imports, unstarted archives and competing changes have safe revisions', async t => {
  const { changes, study, start, decks, saved } = await setup(t);
  const custom = { deck_id: source.deckId, cards: [{ ...card, archived: true }] };
  decks.import(customDeckInput(custom));
  const [archive] = changes.list(all, true);
  assert.deepEqual(changes.inspect(source, archive).history, []);
  changes.change(all, { ...archive, action: 'restore' });
  assert.equal(study.next(source)?.new_remaining, 1);
  const ref = start();
  changes.change(source, { ...ref, action: 'flag' });
  const [old] = changes.list(all);
  decks.import(customDeckInput({ deck_id: source.deckId, cards: [{ ...card, topic: 'New topic' }] }));
  assert.throws(() => changes.change(source, { ...old, action: 'replace', front: 'Question', back: 'Answer' }), StudyConflict);
  assert.throws(() => changes.inspect(source, old), StudyConflict);
  const [current] = changes.list(source);
  changes.change(source, { ...current, action: 'archive' });
  assert.equal(study.next(source)?.card, null);
  assert.equal(saved().cards[0].topic, 'New topic');
  assert.throws(() => study.start(source, study.next(source)!.revision), StudyConflict);
  assert.deepEqual(changes.list(source), []);
  changes.change(source, { ...changes.list(source, true)[0], action: 'restore' });
  assert.equal(study.next(source)?.due_now, 1);
  assert.equal(study.next(source)?.attempt_id, 'first');
});

test('large replacement strings, escaped keys and quotes use the same strict JSON rules as short reviews', () => {
  const body = { front: 'Which symbol means "backslash"?', back: '![symbol](data:image/png;base64,' + 'A'.repeat(19_000_000) + ')' };
  assert.deepEqual(readReviewBody(Buffer.from(JSON.stringify(body)), 'opaque'), body);
  const json = (text: string) => readReviewBody(Buffer.from(text));
  assert.deepEqual(json('{"front":"\\\"revision\\\":3", "revi\\u0073ion" : 2}'), { front: '"revision":3', revision: 2 });
  assert.throws(() => json('{"front":"x","fr\\u006fnt" : "y"}'), /Duplicate/);
  assert.throws(() => json('{"revi\\u0073ion" : 2.0}'), /integer/);
});

test('revision endpoints enforce source, origin, body shape and separate text limits', async t => {
  const { changes, directory, clock, decks, start, saved } = await setup(t);
  const app = fastify();
  t.after(() => app.close());
  registerDueStudyRoutes(app, directory, clock);
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const url = origin + '/api/srs/due/revisions';
  const get = (suffix = '', from = origin) => fetch(url + suffix + '?source=all', { headers: { origin: from } });
  const post = (body: object | string, suffix = '', from = origin, media = 'application/json') =>
    fetch(url + suffix + '?source=all', {
      method: 'POST', headers: { origin: from, 'Content-Type': media },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  const empty = await get();
  assert.equal(empty.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await empty.json(), { cards: [] });
  assert.equal((await get('/archived', 'http://foreign.invalid')).status, 403);
  assert.equal((await fetch(url + '?source=all&other=1')).status, 400);
  assert.equal(existsSync(directory), false);
  decks.import(customDeckInput({ deck_id: source.deckId, cards: [card] }));
  const flag = { ...start(), action: 'flag' };
  assert.equal((await post(flag, '', 'http://foreign.invalid')).status, 403);
  assert.equal((await post(flag, '', origin, 'text/plain')).status, 415);
  assert.equal((await post({ ...flag, answer: 'ignored' })).status, 400);
  assert.equal((await post(JSON.stringify(flag).replace('{', '{"action":"keep",'))).status, 400);
  assert.equal((await post({ ...flag, action: 'delete' })).status, 400);
  assert.equal((await post({ ...flag, action: 'replace', front: 'a', back: 'b' })).status, 400);
  assert.equal((await post({ ...flag, front: 'x'.repeat(5000) })).status, 413);
  assert.equal((await post({ ...flag, card_id: 'missing' })).status, 409);
  assert.deepEqual(changes.list(all), []);
  assert.equal((await post(flag)).status, 200);
  const { cards } = await (await get()).json() as { cards: ReturnType<typeof changes.list> };
  const { deck_id, card_id, revision } = cards[0];
  const ref = { deck_id, card_id, revision };
  for (const note of [false, '\0', 'x'.repeat(401)]) {
    assert.equal((await post({ ...ref, action: 'note', note })).status, 400);
  }
  assert.equal((await post({ ...ref, extra: true }, '/card')).status, 400);
  assert.deepEqual(await (await post(ref, '/card')).json(), changes.inspect(all, ref));
  const replace = { ...ref, action: 'replace', front: 'What is the sum?', back: '10'.repeat(3500) };
  for (const front of ['', '  ', null, 10, '\0', '\ud800']) {
    assert.equal((await post({ ...replace, front }, '/replace')).status, 400);
  }
  assert.equal((await post({ ...replace, tags: ['no'] }, '/replace')).status, 400);
  for (const learn_next of [null, 'true', 1]) {
    assert.equal((await post({ ...replace, learn_next }, '/replace')).status, 400);
  }
  assert.equal((await post({ ...ref, action: 'archive', learn_next: true })).status, 400);
  assert.equal((await post(replace, '/replace')).status, 200);
  assert.equal((await post(replace, '/replace')).status, 200);
  assert.equal((await post(ref, '/card')).status, 409);
  assert.equal(saved().cards.length, 2);
  assert.equal(saved().cards[1].back, replace.back);
  assert.deepEqual(await (await get('/archived')).json(), { cards: changes.list(all, true) });
});
