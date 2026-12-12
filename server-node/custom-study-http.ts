import type { FastifyInstance, FastifyReply } from 'fastify';
import { customDeckInput, stableReference } from './custom-study-deck.ts';
import { customStudyRepository } from './custom-study-sqlite.ts';
import { admittedOrigin } from './local-http.ts';
import { maxReviewBytes, readReviewBody } from './study-http.ts';
import { reviewFields, StudyConflict } from './study-queue.ts';
import { parseNativeDeckJson } from './web-deck.ts';

const decksPath = '/api/srs/decks';
const nextPath = '/api/srs/custom/next';
const reviewPath = '/api/srs/custom/reviews';
const maxDeckBytes = 20 * 1024 * 1024;

function fail(reply: FastifyReply, status: number, error: string) {
  return reply.code(status).send({ error });
}

function readDeckId(target: string | undefined) {
  const query = target?.match(/^\/api\/srs\/custom\/next\?deck_id=([^&#]+)$/)?.[1];
  if (query === undefined) return;
  try {
    const value = decodeURIComponent(query.replace(/\+/g, ' '));
    if (stableReference(value)) return value;
  } catch { /* Bad percent encoding is not a deck ID. */ }
}

export function registerCustomStudyRoutes(app: FastifyInstance, directory: string) {
  let repository: ReturnType<typeof customStudyRepository>;
  try {
    repository = customStudyRepository(directory);
  } catch {
    throw new Error('Choose a valid study data directory outside the repository, with no linked database files.');
  }

  app.register(async scope => {
    scope.addHook('onRequest', async (request, reply) => {
      const posting = request.method === 'POST';
      const path = request.routeOptions.url;
      const url = request.raw.url;
      reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff');
      if (path !== nextPath && url !== path) return fail(reply, 404, 'Not found.');
      const expectedOrigin = admittedOrigin(request);
      const headers = request.raw.headersDistinct;
      if (!expectedOrigin || (posting && (headers.origin?.length !== 1 || headers.origin[0] !== expectedOrigin))) {
        return fail(reply, 403, 'Use the current local MiniFlash origin.');
      }
      if (!posting) return;
      const [media] = headers['content-type'] ?? [];
      if (headers['content-type']?.length !== 1 || media.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
        return fail(reply, 415, 'Use application/json.');
      }
      const [length] = headers['content-length'] ?? [];
      const limit = path === decksPath ? maxDeckBytes : maxReviewBytes;
      if (headers['transfer-encoding'] || headers['content-length']?.length !== 1 ||
          !/^\d{1,8}$/.test(length) || Number(length) < 1 || Number(length) > limit) {
        return fail(reply, 413, 'Invalid request length.');
      }
    });

    scope.removeContentTypeParser('application/json');
    scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (request, body, done) => {
      try {
        if (!Buffer.isBuffer(body)) throw new Error();
        const parsed = request.routeOptions.url === decksPath
          ? parseNativeDeckJson(new TextDecoder('utf-8', { fatal: true }).decode(body))
          : readReviewBody(body);
        done(null, parsed);
      } catch { done(new Error('Invalid request JSON.')); }
    });

    scope.setErrorHandler((error, _request, reply) => {
      if (error instanceof StudyConflict) return fail(reply, 409, error.message);
      if (error && typeof error === 'object' && 'code' in error && error.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
        return fail(reply, 413, 'Invalid request length.');
      }
      return fail(reply, 400, 'Invalid request JSON.');
    });

    scope.get(decksPath, async (_request, reply) => {
      try { return { decks: repository.list() }; }
      catch { return fail(reply, 503, 'The custom study store is unavailable.'); }
    });

    scope.post(decksPath, { bodyLimit: maxDeckBytes }, async (request, reply) => {
      let input: ReturnType<typeof customDeckInput>;
      try { input = customDeckInput(request.body); }
      catch { return fail(reply, 400, 'Use a JSON deck with a stable deck_id, unique supplied card IDs, and valid content.'); }
      try { return repository.import(input); }
      catch (error) {
        if (error instanceof StudyConflict) throw error;
        return fail(reply, 503, 'The custom study store is unavailable.');
      }
    });

    scope.get(nextPath, async (request, reply) => {
      const id = readDeckId(request.raw.url);
      if (!id) return fail(reply, 400, 'Supply one valid deck_id.');
      try { return repository.next(id) ?? fail(reply, 404, 'Custom deck not found.'); }
      catch { return fail(reply, 503, 'The custom study store is unavailable.'); }
    });

    scope.post(reviewPath, { bodyLimit: maxReviewBytes }, async (request, reply) => {
      const review = reviewFields(request.body);
      if (!review || ![review.deck_id, review.card_id].every(id => stableReference(id)) ||
          !stableReference(review.request_id, 128)) {
        return fail(reply, 400, 'Invalid review fields.');
      }
      try { return repository.review(review); }
      catch (error) {
        if (error instanceof StudyConflict) throw error;
        return fail(reply, 503, 'The custom study store is unavailable.');
      }
    });
  });
}
