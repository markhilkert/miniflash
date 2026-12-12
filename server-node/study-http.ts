import type { FastifyInstance, FastifyReply } from 'fastify';
import { loadBundledDeck, nextCard, recordReview, reviewFields, StudyConflict } from './study-queue.ts';
import { admittedOrigin } from './local-http.ts';
import { sqliteReviewRepository } from './study-sqlite.ts';

export const maxReviewBytes = 4096;
const nextPath = '/api/srs/next';
const reviewPath = '/api/srs/reviews';

function fail(reply: FastifyReply, status: number, error: string) {
  return reply.code(status).send({ error });
}

export function readReviewBody(body: Buffer, revisionKind: 'integer' | 'opaque' = 'integer'): unknown {
  // JSON.parse validates the grammar. The token scan recognizes object key
  // strings, including escaped spellings, before JSON.parse's last-key-wins
  // result can hide an ambiguous request. Reviews only permit scalar fields.
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body);
  const parsed: unknown = JSON.parse(text);
  const keys = new Set<string>();
  // Large replacement cards can contain megabytes of inline media. A
  // repeating regex over a whole string can exhaust V8's backtracking stack.
  for (let index = 0; index < text.length; index++) {
    if (text[index] !== '"') continue;
    const start = index++;
    while (index < text.length && text[index] !== '"') index += text[index] === '\\' ? 2 : 1;
    let next = index + 1;
    while (/\s/.test(text[next] ?? '')) next++;
    if (text[next] !== ':') continue;
    const key = JSON.parse(text.slice(start, index + 1)) as string;
    if (keys.has(key)) throw new Error('Duplicate JSON key.');
    keys.add(key);
    if (revisionKind === 'integer' && key === 'revision' && !/^-?\d+\s*[,}]/.test(text.slice(next + 1).trimStart())) {
      throw new Error('Revision must be a JSON integer.');
    }
  }
  return parsed;
}

export function registerStudyRoutes(app: FastifyInstance, directory: string) {
  let repository: ReturnType<typeof sqliteReviewRepository>;
  try {
    repository = sqliteReviewRepository(directory);
  } catch {
    throw new Error('Choose a valid study data directory outside the repository, with no linked database files.');
  }
  app.register(async scope => {
    scope.addHook('onRequest', async (request, reply) => {
      const review = request.method === 'POST';
      reply.header('Cache-Control', 'no-store');
      if (request.raw.url !== (review ? reviewPath : nextPath)) return fail(reply, 404, 'Not found.');
      const expectedOrigin = admittedOrigin(request);
      const headers = request.raw.headersDistinct;
      if (!expectedOrigin || (review && (headers.origin?.length !== 1 || headers.origin[0] !== expectedOrigin))) {
        return fail(reply, 403, 'Use the current local MiniFlash origin.');
      }
      if (!review) return;
      const [media] = headers['content-type'] ?? [];
      if (headers['content-type']?.length !== 1 || media.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
        return fail(reply, 415, 'Use application/json.');
      }
      const [length] = headers['content-length'] ?? [];
      if (headers['transfer-encoding'] || headers['content-length']?.length !== 1 ||
          !/^\d{1,5}$/.test(length) || Number(length) < 1 || Number(length) > maxReviewBytes) {
        return fail(reply, 413, 'Invalid review request length.');
      }
    });
    scope.removeContentTypeParser('application/json');
    scope.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: maxReviewBytes }, (_request, body, done) => {
      try {
        if (!Buffer.isBuffer(body)) throw new Error('Expected a raw review body.');
        done(null, readReviewBody(body));
      }
      catch { done(new Error('Invalid review request JSON.')); }
    });
    scope.setErrorHandler((error, _request, reply) => {
      if (error instanceof StudyConflict) return fail(reply, 409, error.message);
      if (error && typeof error === 'object' && 'code' in error && error.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
        return fail(reply, 413, 'Invalid review request length.');
      }
      return fail(reply, 400, 'Invalid review request JSON.');
    });
    scope.get(nextPath, async (_request, reply) => {
      try { return nextCard(repository, loadBundledDeck()); }
      catch (error) {
        if (error instanceof StudyConflict) throw error;
        return fail(reply, 503, 'The bundled study queue is unavailable.');
      }
    });
    scope.post(reviewPath, { bodyLimit: maxReviewBytes }, async (request, reply) => {
      const review = reviewFields(request.body);
      if (!review) return fail(reply, 400, 'Invalid review fields.');
      try { return recordReview(repository, loadBundledDeck(), review); }
      catch (error) {
        if (error instanceof StudyConflict) throw error;
        return fail(reply, 503, 'The bundled study queue is unavailable.');
      }
    });
  });
}
