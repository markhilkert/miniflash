import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { loadBundledDeck, nextCard, recordReview, reviewFields, StudyConflict } from './study-queue.ts';
import { sqliteReviewRepository } from './study-sqlite.ts';

const maxReviewBytes = 4096;
const nextPath = '/api/srs/next';
const reviewPath = '/api/srs/reviews';

function fail(reply: FastifyReply, status: number, error: string) {
  return reply.code(status).send({ error });
}

function admittedHost(request: FastifyRequest): string | undefined {
  const [host] = request.raw.headersDistinct.host ?? [];
  const port = request.raw.socket.localPort;
  if (port === undefined || request.raw.headersDistinct.host?.length !== 1) return;
  if (host === `localhost:${port}` || host === `127.0.0.1:${port}` ||
      (port === 80 && (host === 'localhost' || host === '127.0.0.1'))) return host;
}

function readReviewBody(body: Buffer): unknown {
  // JSON.parse validates the grammar. The token scan recognizes object key
  // strings, including escaped spellings, before JSON.parse's last-key-wins
  // result can hide an ambiguous request. Reviews only permit scalar fields.
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body);
  const parsed: unknown = JSON.parse(text);
  const keys = new Set<string>();
  for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?/g)) {
    const token = match[0];
    if (!token.endsWith(':')) continue;
    const key = JSON.parse(token.slice(0, -1)) as string;
    if (keys.has(key)) throw new Error('Duplicate JSON key.');
    keys.add(key);
    if (key === 'revision' && !/^-?\d+\s*[,}]/.test(text.slice(match.index + token.length).trimStart())) {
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
      const host = admittedHost(request);
      const headers = request.raw.headersDistinct;
      if (!host || (review && (headers.origin?.length !== 1 || headers.origin[0] !== 'http://' + host))) {
        return fail(reply, 403, 'Use the current local Flash Me origin.');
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
