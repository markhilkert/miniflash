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
    assert.throws(() => afterRestart.start({ kind: 'tutorial' }, mixed.revision), StudyConflict);
    assert.throws(() => afterRestart.start({ kind: 'custom', deckId: 'tutorial-lab-b' }, individual.revision), StudyConflict);

    now = new Date('2026-12-12T00:00:00.000Z');
    const nextDay = afterRestart.next({ kind: 'tutorial' });
    assert.ok(nextDay);
    assert.equal(nextDay?.new_remaining, 2);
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
