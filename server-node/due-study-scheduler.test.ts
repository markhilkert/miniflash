import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DefaultScheduler } from 'ts-fsrs';
import { desiredRetention, grades, introduceCard, reviewIntervals, scheduleReview } from './due-study-scheduler.ts';
import type { DueRating } from './due-study-scheduler.ts';

const start = new Date('2026-01-01T00:00:00Z');
const day = 86_400_000;
const minute = 60_000;

test('new card previews reflect the pinned learning policy and Easy skips learning', () => {
  const card = introduceCard('new', start);
  const intervals = reviewIntervals(card, start);
  assert.equal(intervals.wrong, minute);
  assert.equal(intervals.hard, 5.5 * minute);
  assert.equal(intervals.medium, 10 * minute);
  assert.equal((intervals.easy / day).toFixed(2), '53.87');
  const missed = scheduleReview(card, 'wrong', start);
  assert.equal(reviewIntervals(missed, new Date(missed.dueMs)).medium, 10 * minute);
  const learning = scheduleReview(card, 'medium', start);
  assert.equal(reviewIntervals(learning, new Date(learning.dueMs)).hard, 5.5 * minute);
  const learned = scheduleReview(card, 'easy', start);
  const lapse = scheduleReview(learned, 'wrong', new Date(learned.dueMs));
  assert.equal(lapse.dueMs - learned.dueMs, 10 * minute);
  assert.equal(reviewIntervals(lapse, new Date(lapse.dueMs)).hard, 15 * minute);
});

test('ordinary successful reviews expand toward the target on the FSRS-7 forgetting curve', async () => {
  const { model } = await DefaultScheduler({ version: 'FSRS-7' });
  assert.equal(desiredRetention, 0.9);
  let card = introduceCard('learning', start);
  card = scheduleReview(card, 'medium', start);
  for (const expectedDays of ['10.07', '42.64', '143.05']) {
    const previousDue = card.dueMs;
    card = scheduleReview(card, 'medium', new Date(previousDue));
    const days = (card.dueMs - previousDue) / day;
    assert.equal(days.toFixed(2), expectedDays);
    const predicted = model.forgettingCurve(JSON.parse(card.memory), days);
    assert.ok(Math.abs(predicted - desiredRetention) < 1e-6);
  }
  const lapse = scheduleReview(card, 'wrong', new Date(card.dueMs));
  const recovery = scheduleReview(lapse, 'medium', new Date(lapse.dueMs));
  assert.ok(recovery.dueMs - lapse.dueMs < 3 * day);
});

test('previews are read-only and agree with grading across learning, late reviews and lapses', () => {
  let card = introduceCard('preview', start);
  const path: DueRating[] = ['wrong', 'hard', 'medium', 'medium', 'easy', 'wrong', 'hard', 'medium', 'hard'];
  for (const [index, choice] of path.entries()) {
    const now = new Date(card.dueMs + (index === 4 ? 2.5 * day : 0));
    const previous = { ...card };
    const intervals = reviewIntervals(card, now);
    for (const rating of Object.keys(grades) as DueRating[]) {
      const result = scheduleReview(card, rating, now);
      assert.equal(intervals[rating], result.dueMs - now.getTime());
      assert.equal(result.lastReviewMs, now.getTime());
      assert.ok(intervals[rating] > 0 && intervals[rating] <= 36_500 * day);
    }
    assert.deepEqual(card, previous);
    card = scheduleReview(card, choice, now);
  }
});
