import { DefaultScheduler, Rating } from 'ts-fsrs';
import { FSRS7_DEFAULT_WEIGHTS } from 'ts-fsrs/models/fsrs-7';

export const scheduleProfile = 'fsrs-7/default-weights/ts-fsrs-6.0.0/flash-me-v1';
export const desiredRetention = 0.9;
const scheduler = await DefaultScheduler({
  version: 'FSRS-7',
  weights: FSRS7_DEFAULT_WEIGHTS,
  desiredRetention,
  learningSteps: ['1m', '10m'],
  relearningSteps: ['10m'],
  enableShortTerm: true,
  enableFuzz: false,
  allowModelOverride: false,
  maximumInterval: 36_500,
});

export const grades = { wrong: Rating.Again, hard: Rating.Hard, medium: Rating.Good, easy: Rating.Easy } as const;
export type DueRating = keyof typeof grades;

type ScheduledCard = ReturnType<typeof scheduler.newCard>;
type CardMemory = Omit<ScheduledCard, 'dueAt' | 'lastReviewAt'>;

function encode(card: ScheduledCard) {
  const { dueAt, lastReviewAt, ...memory } = card;
  return { dueMs: dueAt.getTime(), lastReviewMs: lastReviewAt?.getTime() ?? null, memory: JSON.stringify(memory) };
}

export function introduceCard(cardId: string, now: Date) {
  return encode(scheduler.newCard({ cardId, now }));
}

type SavedSchedule = ReturnType<typeof encode>;

function decode(saved: SavedSchedule): ScheduledCard {
  return {
    ...JSON.parse(saved.memory) as CardMemory,
    dueAt: new Date(saved.dueMs),
    lastReviewAt: saved.lastReviewMs === null ? null : new Date(saved.lastReviewMs),
  };
}

export function reviewIntervals(saved: SavedSchedule, now: Date) {
  const intervals = new Map([...scheduler.preview({ card: decode(saved), now })]
    .map(result => [result.grade, result.card.dueAt.getTime() - now.getTime()]));
  return {
    wrong: intervals.get(grades.wrong)!,
    hard: intervals.get(grades.hard)!,
    medium: intervals.get(grades.medium)!,
    easy: intervals.get(grades.easy)!,
  };
}

// Compare long-term recall at the actual review time, before the new rating changes the memory.
export function predictedRecall(saved: SavedSchedule, now: Date) {
  if (saved.lastReviewMs === null) return null;
  const elapsedDays = (now.getTime() - saved.lastReviewMs) / 86_400_000;
  if (elapsedDays < 1) return null;
  const card = decode(saved);
  return card.scheduleStatus === 'review' ? scheduler.model.forgettingCurve(card, elapsedDays) : null;
}

export function scheduleReview(saved: SavedSchedule, rating: DueRating, now: Date) {
  const { card: nextCard } = scheduler.review({ card: decode(saved), grade: grades[rating], now });
  return encode(nextCard);
}
