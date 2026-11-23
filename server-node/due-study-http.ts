import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { stableReference } from './custom-study-deck.ts';
import { grades } from './due-study-scheduler.ts';
import type { DueRating } from './due-study-scheduler.ts';
import { dueStudyRepository } from './due-study-sqlite.ts';
import type { DueSource } from './due-study-sqlite.ts';
import { admittedOrigin } from './local-http.ts';
import { maxReviewBytes, readReviewBody } from './study-http.ts';
import { StudyConflict } from './study-queue.ts';
import { record } from './web-deck.ts';

const duePath = '/api/srs/due';
const startPath = duePath + '/start';
const reviewPath = duePath + '/reviews';

function fail(reply: FastifyReply, status: number, error: string) {
  return reply.code(status).send({ error });
}

function readSource(request: FastifyRequest): DueSource | undefined {
  const prefix = request.routeOptions.url + '?source=';
  const url = request.raw.url;
  if (!url?.startsWith(prefix)) return;
  const query = url.slice(prefix.length);
  if (query === 'bundled') return { kind: 'bundled' };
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

export function registerDueStudyRoutes(app: FastifyInstance, directory: string, clock = () => new Date()) {
  const repository = dueStudyRepository(directory, clock);
  app.register(async scope => {
    scope.addHook('onRequest', async (request, reply) => {
      reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff');
      const posting = request.method === 'POST';
      const expectedOrigin = admittedOrigin(request);
      const headers = request.raw.headersDistinct;
      const origin = headers.origin;
      if (!expectedOrigin || ((posting || origin !== undefined) &&
          (origin?.length !== 1 || origin[0] !== expectedOrigin))) {
        return fail(reply, 403, 'Use the current local Flash Me origin.');
      }
      if (!posting) return;
      const [media] = headers['content-type'] ?? [];
      if (headers['content-type']?.length !== 1 || media.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
        return fail(reply, 415, 'Use application/json.');
      }
      const [length] = headers['content-length'] ?? [];
      if (headers['transfer-encoding'] || headers['content-length']?.length !== 1 ||
          !/^\d{1,5}$/.test(length) || Number(length) < 1 || Number(length) > maxReviewBytes) {
        return fail(reply, 413, 'Invalid request length.');
      }
    });

    scope.removeContentTypeParser('application/json');
    scope.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: maxReviewBytes }, (_request, body, done) => {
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

    function withQueue(request: FastifyRequest, reply: FastifyReply, action: (source: DueSource) => unknown) {
      const source = readSource(request);
      if (!source) return fail(reply, 400, 'Choose the bundled deck or one custom deck ID.');
      try { return action(source); }
      catch (error) {
        if (error instanceof StudyConflict) return fail(reply, 409, error.message);
        return fail(reply, 503, 'The Due Today store is unavailable.');
      }
    }

    scope.get(duePath, async (request, reply) => withQueue(request, reply, source =>
      repository.next(source) ?? fail(reply, 404, 'Custom deck not found.')));

    scope.post(startPath, { bodyLimit: maxReviewBytes }, async (request, reply) => withQueue(request, reply, source => {
      const input = request.body;
      if (!record(input) || Object.keys(input).length !== 1 || !validRevision(input.revision)) {
        return fail(reply, 400, 'Invalid queue revision.');
      }
      return repository.start(source, input.revision);
    }));

    scope.post(reviewPath, { bodyLimit: maxReviewBytes }, async (request, reply) => withQueue(request, reply, source => {
      const input = request.body;
      if (!record(input) || Object.keys(input).length !== 5) return fail(reply, 400, 'Invalid review fields.');
      const { deck_id, card_id, revision, request_id, rating } = input;
      if (!stableReference(deck_id) || !stableReference(card_id) || !stableReference(request_id, 128) ||
          !validRevision(revision) || typeof rating !== 'string' || !Object.hasOwn(grades, rating)) {
        return fail(reply, 400, 'Invalid review fields.');
      }
      return repository.review(source, { deck_id, card_id, revision, request_id, rating: rating as DueRating });
    }));
  });
}
