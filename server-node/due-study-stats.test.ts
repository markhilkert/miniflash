import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import fastify from 'fastify';
import { customDeckInput } from './custom-study-deck.ts';
import { customStudyRepository } from './custom-study-sqlite.ts';
import { registerDueStudyRoutes } from './due-study-http.ts';
import { dueStudyRepository } from './due-study-sqlite.ts';
import type { DueRating } from './due-study-scheduler.ts';

const day = 86_400_000;
const empty = {
  desired_retention: 0.9, window_days: 30, delayed_reviews: 0, recalled: 0,
  due_now: 0, upcoming: [0, 0, 0, 0, 0, 0, 0],
  comparison: { reviews: 0, recalled: 0, mean_prediction: null, late: 0 },
};

test('study stats expose aggregates only, enforce the queue origin and never initialize study data', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'miniflash-stats-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const directory = join(scratch, 'study');
  const app = fastify();
  t.after(() => app.close());
  registerDueStudyRoutes(app, directory);
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const url = origin + '/api/srs/due/stats?source=';
  const response = await fetch(url + 'bundled');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), empty);
  assert.deepEqual(await (await fetch(url + 'all')).json(), empty);
  const all = await (await fetch(origin + '/api/srs/due?source=all')).json();
  assert.partialDeepStrictEqual(all, { card: null, new_remaining: 0 });
  const library = origin + '/api/srs/due/library?source=';
  assert.deepEqual(await (await fetch(library + 'all')).json(), { decks: [] });
  assert.equal((await fetch(library + 'bundled')).status, 400);
  assert.equal((await fetch(library + 'all', { headers: { origin: 'http://foreign.invalid' } })).status, 403);
  assert.equal((await fetch(url + 'all&deck_id=extra')).status, 400);
  const change = origin + '/api/srs/due/corrections?source=all';
  const rating = { deck_id: 'test', card_id: 'one', request_id: 'attempt', revision: 'test', rating: 'hard' };
  const post = (body: object, from = origin) => fetch(change, {
    method: 'POST', headers: { 'Content-Type': 'application/json', origin: from }, body: JSON.stringify(body),
  });
  assert.equal((await post(rating, 'http://foreign.invalid')).status, 403);
  assert.equal((await post({ ...rating, answer: 'ignored' })).status, 400);
  assert.equal((await post({ ...rating, rating: 'unknown' })).status, 400);
  assert.equal((await post(rating)).status, 409);
  assert.equal((await fetch(url + 'custom&deck_id=missing')).status, 404);
  assert.equal((await fetch(url + 'bundled&deck_id=other')).status, 400);
  assert.equal((await fetch(url + 'bundled', { headers: { origin: 'http://foreign.invalid' } })).status, 403);
  assert.equal(existsSync(directory), false);
});

test('delayed recall counts each attempt once and compares with the prior rating even outside the window', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'miniflash-delayed-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const decks = customStudyRepository(directory);
  const source = { kind: 'custom', deckId: 'recall' } as const;
  const other = { kind: 'custom', deckId: 'other' } as const;
  const card = { id: 'one', front: 'What is 2 + 2?', back: '4' };
  for (const { deckId } of [source, other]) {
    decks.import(customDeckInput({ deck_id: deckId, cards: [card] }));
  }
  let time = Date.parse('2026-01-01T00:00:00Z');
  const clock = () => new Date(time);
  const study = dueStudyRepository(directory, clock);
  function grade(rating: DueRating) {
    const current = study.next(source)!;
    const input = { deck_id: current.deck_id, card_id: current.card!.id, revision: current.revision,
      request_id: String(time), rating };
    const receipt = study.review(source, input);
    assert.deepEqual(study.review(source, input), receipt);
  }
  assert.deepEqual(study.stats(source), empty);
  study.start(source, study.next(source)!.revision);
  assert.deepEqual(study.stats(source), { ...empty, due_now: 1 });
  grade('wrong');
  time += 60_000;
  grade('medium');
  time += 600_000;
  grade('medium');
  assert.equal(Date.parse(study.next(source)!.next_due_at!), time + day);
  assert.deepEqual(study.stats(source), { ...empty, upcoming: [1, 0, 0, 0, 0, 0, 0] });
  time += day;
  grade('hard');
  time += 31 * day;
  assert.deepEqual(study.stats(source), { ...empty, due_now: 1 });
  grade('wrong');
  time += 600_000;
  grade('medium');
  time = Date.parse(study.next(source)!.next_due_at!);
  grade('hard');
  const before = study.next(source);
  const stats = dueStudyRepository(directory, clock).stats(source)!;
  assert.equal(stats.delayed_reviews, 2);
  assert.equal(stats.recalled, 1);
  assert.equal(stats.comparison.reviews, 2);
  assert.equal(stats.comparison.late, 1);
  assert.equal(stats.comparison.recalled, 1);
  assert.ok(stats.comparison.mean_prediction! < stats.desired_retention);
  assert.deepEqual(study.stats(other), empty);
  assert.deepEqual(study.next(source), before);
  decks.import(customDeckInput({ deck_id: source.deckId, cards: [{ ...card, archived: true }] }));
  assert.deepEqual(study.stats(source), { ...empty, delayed_reviews: 2, recalled: 1, comparison: stats.comparison });
});

test('the seven-day forecast uses rolling 24-hour buckets and excludes new, archived and later cards', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'miniflash-forecast-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let time = Date.parse('2026-09-10T03:00:00Z');
  const study = dueStudyRepository(directory, () => new Date(time));
  const source = { kind: 'bundled' } as const;
  const card = study.start(source, study.next(source)!.revision)!;
  assert.ok(card.intervals_ms);
  assert.equal(card.intervals_ms.hard, 330_000);
  study.review(source, { deck_id: card.deck_id, card_id: card.card!.id, revision: card.revision,
    request_id: 'first', rating: 'easy' });
  const due = Date.parse(study.next(source)!.next_due_at!);
  assert.equal(due - time, card.intervals_ms.easy);
  time = due - 7 * day - 1;
  assert.deepEqual(study.stats(source), empty);
  time++;
  assert.deepEqual(study.stats(source)?.upcoming, [0, 0, 0, 0, 0, 0, 1]);
  time = due - day - 1;
  assert.deepEqual(study.stats(source)?.upcoming, [0, 1, 0, 0, 0, 0, 0]);
  time = due - day;
  assert.deepEqual(study.stats(source)?.upcoming, [1, 0, 0, 0, 0, 0, 0]);
  time = due;
  assert.deepEqual(study.stats(source), { ...empty, due_now: 1 });
});

test('observed recall and predictions use the same learned attempts at the actual review time', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'miniflash-predictions-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const decks = customStudyRepository(directory);
  const start = Date.parse('2026-01-01T00:00:00Z');
  let time = start;
  const study = dueStudyRepository(directory, () => new Date(time));
  const all = { kind: 'all' } as const;
  const onTime = { kind: 'custom', deckId: 'on-time' } as const;
  const late = { kind: 'custom', deckId: 'late' } as const;
  const learning = { kind: 'custom', deckId: 'learning' } as const;
  function grade(source: typeof onTime | typeof late | typeof learning, rating: DueRating) {
    const next = study.next(source)!;
    const input = { deck_id: source.deckId, card_id: next.card!.id, request_id: String(time), revision: next.revision, rating };
    const receipt = study.review(source, input);
    assert.deepEqual(study.review(source, input), receipt);
    return { ...input, revision: receipt.revision };
  }
  for (const source of [onTime, late, learning]) {
    decks.import(customDeckInput({ deck_id: source.deckId, cards: [{ id: 'one', front: 'What is 5 + 3?', back: '8' }] }));
    study.start(source, study.next(source)!.revision);
    grade(source, source === onTime ? 'easy' : 'medium');
  }
  time += 600_000;
  grade(late, 'medium');
  assert.deepEqual(study.stats(all)?.comparison, empty.comparison);
  time = Date.parse(study.next(onTime)!.next_due_at!);
  grade(onTime, 'medium');
  const missed = grade(late, 'wrong');
  grade(learning, 'hard');
  assert.equal(study.stats(all)?.delayed_reviews, 3, 'a delayed learning step only affects the broader recall metric');
  assert.deepEqual(study.stats(learning)?.comparison, empty.comparison);
  const onTarget = study.stats(onTime)!.comparison.mean_prediction!;
  const overdue = study.stats(late)!.comparison.mean_prediction!;
  assert.ok(Math.abs(onTarget - 0.9) < 1e-6);
  assert.ok(overdue > 0 && overdue < onTarget);
  const expected = { reviews: 2, recalled: 1, mean_prediction: (onTarget + overdue) / 2, late: 1 };
  assert.deepEqual(study.stats(all)?.comparison, expected);
  study.correct(late, { ...missed, rating: 'hard' });
  assert.deepEqual(study.stats(all)?.comparison, { ...expected, recalled: 2 });
  time += 30 * day + 1;
  assert.deepEqual(study.stats(all)?.comparison, empty.comparison);
});
