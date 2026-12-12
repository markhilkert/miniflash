import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { customStudyTransactions } from './custom-study-sqlite.ts';
import { dueStudyRepository } from './due-study-sqlite.ts';
import type { DueSource } from './due-study-sqlite.ts';
import { StudyConflict } from './study-queue.ts';

type SeedDeck = { course: string; cards: Array<{ id: string; front: string; back: string }> };

function seedTutorialDecks(directory: string, decks: SeedDeck[]) {
  customStudyTransactions(directory)(true, db => {
    db.exec(`CREATE TABLE tutorial_companion_unlocks (
      deck_id TEXT PRIMARY KEY NOT NULL REFERENCES custom_decks(deck_id)
    )`);
    for (const source of decks) {
      const deckId = 'tutorial-' + source.course;
      const deck = { deck_id: deckId, deck: source.course, cards: source.cards };
      db.prepare('INSERT INTO custom_decks (deck_id, title_json, revision, body) VALUES (?, ?, 0, ?)')
        .run(deckId, JSON.stringify(deck.deck), JSON.stringify(deck));
      db.prepare('INSERT INTO tutorial_companion_unlocks (deck_id) VALUES (?)').run(deckId);
    }
  });
}

function repo(directory: string, clock: () => Date) {
  return dueStudyRepository(directory, clock, 'https://tutorial.example.ts.net');
}

function introduce(repo: ReturnType<typeof dueStudyRepository>, source: DueSource, requestId: string) {
  const before = repo.next(source);
  assert.ok(before);
  const started = repo.start(source, before.revision);
  assert.ok(started);
  if (started.card) {
    repo.review(source, {
      deck_id: started.deck_id,
      card_id: started.card.id,
      request_id: requestId,
      rating: 'easy',
      revision: started.revision,
    });
  }
  return started;
}

test('a missed tutorial waits behind new material in other decks and stats share the individual schedules', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'miniflash-mixed-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cards = [{ id: 'shared', front: 'What is 3 + 5?', back: '8' }];
  seedTutorialDecks(directory, [{ course: 'a', cards }, { course: 'b', cards }]);
  let time = Date.parse('2026-02-10T13:00:00Z');
  const study = repo(directory, () => new Date(time));
  const mixed = { kind: 'tutorial' } as const;
  const all = { kind: 'all' } as const;
  const first = { kind: 'custom', deckId: 'tutorial-a' } as const;
  const a = study.start(mixed, study.next(mixed)!.revision)!;
  assert.equal(a.deck_id, first.deckId);
  assert.equal(a.intervals_ms?.wrong, 60_000);
  study.review(mixed, { deck_id: a.deck_id, card_id: 'shared', revision: a.revision,
    request_id: 'miss', rating: 'wrong' });
  const waiting = study.next(mixed)!;
  assert.equal(waiting.card, null);
  assert.equal(waiting.new_remaining, 1);
  const b = study.start(mixed, waiting.revision)!;
  assert.equal(b.deck_id, 'tutorial-b');
  assert.equal(study.stats(mixed)?.due_now, 1);
  assert.equal(study.stats(first)?.due_now, 0);
  study.review(mixed, { deck_id: b.deck_id, card_id: 'shared', revision: b.revision,
    request_id: 'recall', rating: 'medium' });
  assert.equal(study.next(mixed)?.due_now, 0);
  assert.equal(study.next(mixed)?.deck_id, first.deckId);
  assert.equal(study.next(all)?.card, null, 'a tutorial early offer remains exclusive to learning views');
  assert.deepEqual(study.stats(all), study.stats(mixed));
  assert.equal(study.stats(mixed)?.upcoming[0], 2);
  assert.equal(study.stats(first)?.upcoming[0], 1);
  time += 86_400_000;
  const ready = study.next(first)!;
  assert.equal(study.stats(mixed)?.due_now, 2);
  study.review(first, { deck_id: ready.deck_id, card_id: 'shared', revision: ready.revision,
    request_id: 'recovered', rating: 'medium' });
  assert.equal(study.stats(mixed)?.recalled, 1);
  assert.equal(study.stats(mixed)?.delayed_reviews, 1);
  const fromAll = study.next(all)!;
  assert.equal(fromAll.deck_id, b.deck_id);
  const review = { deck_id: b.deck_id, card_id: 'shared', revision: fromAll.revision, request_id: 'all-review', rating: 'easy' } as const;
  const receipt = study.review(all, review);
  assert.equal(study.next(mixed)?.due_now, 0);
  study.correct(all, { ...review, revision: receipt.revision, rating: 'wrong' });
  assert.equal(study.next(mixed)?.deck_id, b.deck_id);
  assert.equal(study.next(all)?.card, null);
  assert.deepEqual(study.stats(all), study.stats(mixed));
  assert.equal(study.stats(all)?.delayed_reviews, 2);
  assert.equal(study.stats(all)?.recalled, 1);
});

test('tutorial introduction limits persist across repository restart and reset at the next UTC day', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'flash-tutorial-clock-'));
  try {
    seedTutorialDecks(directory, [
      { course: 'lab-a', cards: Array.from({ length: 6 }, (_, index) => ({
        id: `a-${index + 1}`, front: `A question ${index + 1}`, back: `A answer ${index + 1}`,
      })) },
      { course: 'lab-b', cards: Array.from({ length: 6 }, (_, index) => ({
        id: `b-${index + 1}`, front: `B question ${index + 1}`, back: `B answer ${index + 1}`,
      })) },
    ]);
    let now = new Date('2026-12-11T23:59:00.000Z');
    const firstProcess = repo(directory, () => new Date(now));
    for (let index = 0; index < 6; index++) introduce(firstProcess, { kind: 'custom', deckId: 'tutorial-lab-a' }, `a-${index}`);
    for (let index = 0; index < 4; index++) introduce(firstProcess, { kind: 'custom', deckId: 'tutorial-lab-b' }, `b-${index}`);

    const afterRestart = repo(directory, () => new Date(now));
    const mixed = afterRestart.next({ kind: 'tutorial' });
    const individual = afterRestart.next({ kind: 'custom', deckId: 'tutorial-lab-b' });
    assert.ok(mixed);
    assert.ok(individual);
    assert.equal(mixed?.new_remaining, 0);
    assert.equal((mixed as { daily_limit_reached?: boolean }).daily_limit_reached, true);
    assert.equal(individual?.new_remaining, 0);
    const capped = afterRestart.library().find(deck => deck.deck_id === 'tutorial-lab-b')!;
    assert.equal(capped.tutorial, true);
    assert.equal(capped.new_remaining, 0);
    assert.equal(capped.daily_limit_reached, true);
    assert.throws(() => afterRestart.start({ kind: 'tutorial' }, mixed.revision), StudyConflict);
    assert.throws(() => afterRestart.start({ kind: 'custom', deckId: 'tutorial-lab-b' }, individual.revision), StudyConflict);

    now = new Date('2026-12-12T00:00:00.000Z');
    const nextDay = afterRestart.next({ kind: 'tutorial' });
    assert.ok(nextDay);
    assert.equal(nextDay?.new_remaining, 2);
    assert.equal(afterRestart.library().find(deck => deck.deck_id === 'tutorial-lab-b')?.new_remaining, 2);
    const started = afterRestart.start({ kind: 'tutorial' }, nextDay.revision);
    assert.ok(started);
    assert.equal(started.new_remaining, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('mixed tutorial queues serve a ready review before new cards, then permit an introduction', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'flash-tutorial-due-first-'));
  try {
    seedTutorialDecks(directory, [
      { course: 'lab-a', cards: [{ id: 'ready', front: 'Ready question', back: 'Ready answer' }] },
      { course: 'lab-b', cards: [{ id: 'new', front: 'New question', back: 'New answer' }] },
    ]);
    let now = new Date('2026-12-11T12:00:00.000Z');
    const study = repo(directory, () => new Date(now));
    const individual: DueSource = { kind: 'custom', deckId: 'tutorial-lab-a' };
    const initial = study.next(individual);
    assert.ok(initial);
    const opened = study.start(individual, initial.revision);
    assert.ok(opened);
    let ready = opened;
    if (!ready.card) {
      assert.ok(ready.next_due_at);
      now = new Date(Date.parse(ready.next_due_at) + 1);
      ready = study.next(individual)!;
    }
    assert.equal(ready.card?.id, 'ready');
    study.review(individual, { deck_id: 'tutorial-lab-a', card_id: 'ready', request_id: 'first-grade',
      rating: 'easy', revision: ready.revision });

    let missed = study.next(individual)!;
    if (!missed.card) {
      assert.ok(missed.next_due_at);
      now = new Date(Date.parse(missed.next_due_at) + 1);
      missed = study.next(individual)!;
    }
    const mixed = study.next({ kind: 'tutorial' });
    assert.ok(mixed);
    assert.equal(mixed?.due_now, 1);
    assert.equal(mixed?.new_remaining, 1);
    assert.equal(mixed?.deck_id, 'tutorial-lab-a');
    assert.equal(mixed?.card?.id, 'ready');
    assert.throws(() => study.start({ kind: 'tutorial' }, mixed.revision), StudyConflict);

    study.review({ kind: 'tutorial' }, { deck_id: 'tutorial-lab-a', card_id: 'ready', request_id: 'mixed-easy',
      rating: 'easy', revision: mixed.revision });
    const afterReview = study.next({ kind: 'tutorial' });
    assert.ok(afterReview);
    assert.equal(afterReview?.due_now, 0);
    assert.equal(afterReview?.new_remaining, 1);
    const next = study.start({ kind: 'tutorial' }, afterReview.revision);
    assert.ok(next);
    assert.equal(next.new_remaining, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
