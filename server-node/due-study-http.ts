import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { maxDeckBytes, stableReference } from './custom-study-deck.ts';
import { revisionChange, revisionReference, revisionRepository } from './due-revisions.ts';
import { grades } from './due-study-scheduler.ts';
import type { DueRating } from './due-study-scheduler.ts';
import { dueStudyRepository } from './due-study-sqlite.ts';
import type { DueSource } from './due-study-sqlite.ts';
import { admittedOrigin } from './local-http.ts';
import { maxReviewBytes, readReviewBody } from './study-http.ts';
import { StudyConflict } from './study-queue.ts';
import { record } from './web-deck.ts';
import { requestAnswerFeedback } from './due-answer-feedback.ts';
import type { DueAnswerFeedback } from './due-answer-feedback.ts';

const duePath = '/api/srs/due';
const startPath = duePath + '/start';
const reviewPath = duePath + '/reviews';
const correctionPath = duePath + '/corrections';
const feedbackPath = duePath + '/feedback';
const revisionsPath = duePath + '/revisions';
const replacePath = revisionsPath + '/replace';

function fail(reply: FastifyReply, status: number, error: string) {
  return reply.code(status).send({ error });
}

function readSource(request: FastifyRequest): DueSource | undefined {
  const prefix = request.routeOptions.url + '?source=';
  const url = request.raw.url;
  if (!url?.startsWith(prefix)) return;
  const query = url.slice(prefix.length);
  if (query === 'bundled') return { kind: 'bundled' };
  if (query === 'all') return { kind: 'all' };
  if (query === 'tutorial') return { kind: 'tutorial' };
  const encoded = /^custom&deck_id=([^&#]+)$/.exec(query)?.[1];
  if (!encoded) return;
  try {
    const deckId = decodeURIComponent(encoded.replace(/\+/g, ' '));
    if (stableReference(deckId)) return { kind: 'custom', deckId };
  } catch { /* Bad percent encoding is not a deck ID. */ }
}

function validRevision(value: unknown): value is string {
  return stableReference(value, 128);
}

export function registerDueStudyRoutes(
  app: FastifyInstance, directory: string, clock = () => new Date(),
  { answerFeedback, tutorialOrigin }: { answerFeedback?: DueAnswerFeedback; tutorialOrigin?: string } = {},
) {
  const repository = dueStudyRepository(directory, clock, tutorialOrigin);
  const revisions = revisionRepository(directory, clock);
  app.register(async scope => {
    scope.addHook('onRequest', async (request, reply) => {
      reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff');
      const posting = request.method === 'POST';
      const expectedOrigin = admittedOrigin(request);
      const headers = request.raw.headersDistinct;
      const origin = headers.origin;
      if (!expectedOrigin || ((posting || origin !== undefined) &&
          (origin?.length !== 1 || origin[0] !== expectedOrigin))) {
        return fail(reply, 403, 'Use the current local MiniFlash origin.');
      }
      if (!posting) return;
      const [media] = headers['content-type'] ?? [];
      if (headers['content-type']?.length !== 1 || media.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
        return fail(reply, 415, 'Use application/json.');
      }
      const [length] = headers['content-length'] ?? [];
      const limit = request.routeOptions.url === replacePath ? maxDeckBytes : maxReviewBytes;
      if (headers['transfer-encoding'] || headers['content-length']?.length !== 1 ||
          !/^\d{1,8}$/.test(length) || Number(length) < 1 || Number(length) > limit) {
        return fail(reply, 413, 'Invalid request length.');
      }
    });

    scope.removeContentTypeParser('application/json');
    scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_request, body, done) => {
      try {
        if (!Buffer.isBuffer(body)) throw new Error();
        done(null, readReviewBody(body, 'opaque'));
      } catch { done(new Error('Invalid request JSON.')); }
    });
    scope.setErrorHandler((error, _request, reply) => {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
        return fail(reply, 413, 'Invalid request length.');
      }
      return fail(reply, 400, 'Invalid request JSON.');
    });

    async function withQueue(request: FastifyRequest, reply: FastifyReply, action: (source: DueSource) => unknown) {
      const source = readSource(request);
      if (!source) return fail(reply, 400, 'Choose a valid study queue.');
      try { return await action(source); }
      catch (error) {
        if (error instanceof StudyConflict) return fail(reply, 409, error.message);
        return fail(reply, 503, 'The Due Today store is unavailable.');
      }
    }

    scope.get(duePath, async (request, reply) => withQueue(request, reply, source => {
      const next = repository.next(source);
      if (!next) return fail(reply, 404, 'Custom deck not found.');
      reply.header('Flash-Me-Server-Time', clock().getTime());
      if (answerFeedback) reply.header('Flash-Me-Answer-Feedback', 'available');
      return next;
    }));

    scope.get(duePath + '/stats', async (request, reply) => withQueue(request, reply, source => {
      return repository.stats(source) ?? fail(reply, 404, 'Deck not found.');
    }));

    scope.get(duePath + '/library', async (request, reply) => withQueue(request, reply, source => {
      if (source.kind !== 'all') return fail(reply, 400, 'Choose All due to browse saved decks.');
      return { decks: repository.library() };
    }));

    scope.get(revisionsPath, async (request, reply) => withQueue(request, reply, source =>
      ({ cards: revisions.list(source) })));
    scope.get(revisionsPath + '/count', async (request, reply) => withQueue(request, reply, source =>
      ({ count: revisions.count(source) })));
    scope.get(revisionsPath + '/archived', async (request, reply) => withQueue(request, reply, source =>
      ({ cards: revisions.list(source, true) })));

    // Keep card IDs and private content out of URLs. Only an opened item needs its full text.
    scope.post(revisionsPath + '/card', { bodyLimit: maxReviewBytes }, async (request, reply) =>
      withQueue(request, reply, source => {
        const ref = revisionReference(request.body);
        if (!ref || !record(request.body) || Object.keys(request.body).length !== 3) return fail(reply, 400, 'Invalid card reference.');
        return revisions.inspect(source, ref);
      }));

    function changeCard(request: FastifyRequest, reply: FastifyReply) {
      return withQueue(request, reply, source => {
        const input = revisionChange(request.body, request.routeOptions.url === replacePath);
        if (!input) return fail(reply, 400, 'Invalid card revision.');
        return revisions.change(source, input);
      });
    }
    scope.post(revisionsPath, { bodyLimit: maxReviewBytes }, changeCard);
    scope.post(replacePath, { bodyLimit: maxDeckBytes }, changeCard);

    if (answerFeedback) scope.post(feedbackPath, { bodyLimit: maxReviewBytes }, async (request, reply) =>
      withQueue(request, reply, async source => {
        const input = request.body;
        if (!record(input) || Object.keys(input).length !== 4) return fail(reply, 400, 'Invalid feedback fields.');
        const { deck_id, card_id, revision, answer } = input;
        if (!stableReference(deck_id) || !stableReference(card_id) || !validRevision(revision) ||
            typeof answer !== 'string' || !answer.trim() || !answer.isWellFormed()) {
          return fail(reply, 400, 'Invalid feedback fields.');
        }
        const next = repository.next(source);
        if (!next?.card || next.deck_id !== deck_id || next.card.id !== card_id || next.revision !== revision) {
          return fail(reply, 409, 'The card or queue changed. Refresh before requesting feedback.');
        }
        const { front, back } = next.card;
        if (typeof front !== 'string' || typeof back !== 'string' || front.length > 8000 || back.length > 8000) {
          return fail(reply, 422, 'This card is too long for answer feedback.');
        }
        const controller = new AbortController();
        const disconnect = () => controller.abort();
        reply.raw.once('close', disconnect);
        try {
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
          const feedback = await requestAnswerFeedback(answerFeedback, { question: front, reference: back, answer }, signal);
          return { feedback };
        } catch {
          if (!reply.raw.destroyed) return fail(reply, 503, 'Could not get feedback. You can still rate your answer.');
        } finally {
          reply.raw.removeListener('close', disconnect);
        }
      }));

    scope.post(startPath, { bodyLimit: maxReviewBytes }, async (request, reply) => withQueue(request, reply, source => {
      const input = request.body;
      if (!record(input) || Object.keys(input).length !== 1 || !validRevision(input.revision)) {
        return fail(reply, 400, 'Invalid queue revision.');
      }
      return repository.start(source, input.revision);
    }));

    function rate(request: FastifyRequest, reply: FastifyReply) {
      return withQueue(request, reply, source => {
        const input = request.body;
        if (!record(input) || Object.keys(input).length !== 5) return fail(reply, 400, 'Invalid review fields.');
        const { deck_id, card_id, revision, request_id, rating } = input;
        if (!stableReference(deck_id) || !stableReference(card_id) || !stableReference(request_id, 128) ||
            !validRevision(revision) || typeof rating !== 'string' || !Object.hasOwn(grades, rating)) {
          return fail(reply, 400, 'Invalid review fields.');
        }
        const recordRating = request.routeOptions.url === correctionPath ? repository.correct : repository.review;
        return recordRating(source, { deck_id, card_id, revision, request_id, rating: rating as DueRating });
      });
    }
    scope.post(reviewPath, { bodyLimit: maxReviewBytes }, rate);
    scope.post(correctionPath, { bodyLimit: maxReviewBytes }, rate);
  });
}
