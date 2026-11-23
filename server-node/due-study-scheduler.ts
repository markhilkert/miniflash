import { DefaultScheduler, Rating } from 'ts-fsrs';
import { FSRS7_DEFAULT_WEIGHTS } from 'ts-fsrs/models/fsrs-7';

export const scheduleProfile = 'fsrs-7/default-weights/ts-fsrs-6.0.0/flash-me-v1';
const scheduler = await DefaultScheduler({
  version: 'FSRS-7',
  weights: FSRS7_DEFAULT_WEIGHTS,
  desiredRetention: 0.9,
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

export function scheduleReview(
  saved: { dueMs: number; lastReviewMs: number | null; memory: string },
  rating: DueRating,
  now: Date,
) {
  const card: ScheduledCard = {
    ...JSON.parse(saved.memory) as CardMemory,
    dueAt: new Date(saved.dueMs),
    lastReviewAt: saved.lastReviewMs === null ? null : new Date(saved.lastReviewMs),
  };
  const { card: nextCard } = scheduler.review({ card, grade: grades[rating], now });
  return encode(nextCard);
}
