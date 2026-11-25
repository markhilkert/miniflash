import type { FastifyInstance, FastifyRequest } from 'fastify';
import { customDeckInput, mergeCustomDeck } from './custom-study-deck.ts';
import { customDeckRow, customStudyTransactions } from './custom-study-sqlite.ts';
import { admittedOrigin } from './local-http.ts';
import { record } from './web-deck.ts';

export const companionPath = '/api/srs/tutorial-companions';
const maxEventBytes = 160;
const courseId = 'pagecraft-row-codec';
const sectionId = 'codec-exercise';
const deckId = 'tutorial-pagecraft-row-codec';
const companionDeck = mergeCustomDeck(undefined, customDeckInput({
  deck_id: deckId,
  deck: 'Pagecraft: row bytes',
  cards: [
    {
      id: 'count-utf8-bytes',
      front: 'A row format stores a length before a UTF-8 name. What should that length count?',
      back: 'Encoded bytes, not Unicode characters. The decoder uses the length to locate the end of the name in a byte buffer.',
    },
    {
      id: 'integer-byte-order',
      front: 'Why do the writer and reader of a binary row format agree on an integer byte order?',
      back: 'A multibyte integer has no inherent byte order on disk. The reader needs the same order the writer used to reconstruct the original number on every machine.',
    },
    {
      id: 'validate-declared-length',
      front: 'Before slicing a row buffer using its declared field length, what must the decoder check?',
      back: 'Check that the header is complete, the declared length is within the format limit, and the remaining buffer contains the required bytes. Reject malformed rows instead of returning a partial value.',
    },
  ],
}));

export function parseCompanionOrigin(value: string | undefined, privatePreview: boolean) {
  if (value === undefined) return;
  const address = URL.parse(value);
  const validLocation = address && (privatePreview
    ? address.protocol === 'https:' && address.hostname.endsWith('.ts.net')
    : address.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(address.hostname));
  if (!address || !validLocation || address.origin !== value) {
    throw new Error('Set one exact tutorial origin: Tailscale HTTPS for private preview or loopback HTTP for local testing.');
  }
  return address.origin;
}

function oneHeader(request: FastifyRequest, name: string) {
  const values = request.raw.headersDistinct[name];
  return values?.length === 1 ? values[0] : undefined;
}

function isSupportedCompletion(body: unknown) {
  return record(body) && Object.keys(body).length === 2 &&
    body.course_id === courseId && body.section_id === sectionId;
}

export function registerTutorialCompanions(app: FastifyInstance, directory: string, tutorialOrigin: string) {
  const transact = customStudyTransactions(directory);
  app.register(async scope => {
    scope.addHook('onRequest', async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      if (request.raw.url !== companionPath || !admittedOrigin(request) ||
          oneHeader(request, 'origin') !== tutorialOrigin) {
        return reply.code(403).send({ error: 'Use the configured tutorial origin.' });
      }
      reply.header('Access-Control-Allow-Origin', tutorialOrigin).header('Vary', 'Origin');
      if (request.method === 'OPTIONS') return;
      if (oneHeader(request, 'content-type') !== 'application/json') {
        return reply.code(415).send({ error: 'Use application/json.' });
      }
      const length = oneHeader(request, 'content-length');
      if (request.raw.headersDistinct['transfer-encoding'] ||
          !length || !/^\d{1,3}$/.test(length) || Number(length) < 1 || Number(length) > maxEventBytes) {
        return reply.code(413).send({ error: 'Invalid completion event length.' });
      }
    });

    scope.options(companionPath, async (request, reply) => {
      if (oneHeader(request, 'access-control-request-method') !== 'POST' ||
          oneHeader(request, 'access-control-request-headers')?.toLowerCase() !== 'content-type') {
        return reply.code(403).send({ error: 'Only tutorial completion is supported.' });
      }
      return reply.header('Access-Control-Allow-Methods', 'POST')
        .header('Access-Control-Allow-Headers', 'Content-Type').code(204).send();
    });

    scope.post(companionPath, { bodyLimit: maxEventBytes }, async (request, reply) => {
      if (!isSupportedCompletion(request.body)) {
        return reply.code(400).send({ error: 'Unsupported tutorial completion.' });
      }
      try {
        const result = transact(true, db => {
          db.exec(`CREATE TABLE IF NOT EXISTS tutorial_companion_unlocks (
            deck_id TEXT PRIMARY KEY NOT NULL REFERENCES custom_decks(deck_id)
          )`);
          if (db.prepare('SELECT 1 FROM tutorial_companion_unlocks WHERE deck_id = ?').get(deckId)) {
            return { deck_id: deckId, unlocked: false };
          }
          // A pre-existing manually imported deck must never be replaced or relabeled.
          if (customDeckRow(db, deckId)) return undefined;
          db.prepare('INSERT INTO custom_decks (deck_id, title_json, revision, body) VALUES (?, ?, 0, ?)')
            .run(deckId, JSON.stringify(companionDeck.deck.deck), companionDeck.stored);
          db.prepare('INSERT INTO tutorial_companion_unlocks (deck_id) VALUES (?)').run(deckId);
          return { deck_id: deckId, unlocked: true };
        });
        return result ?? reply.code(409).send({ error: 'A different deck already uses the companion deck ID.' });
      } catch {
        return reply.code(503).send({ error: 'The companion deck could not be unlocked.' });
      }
    });
  });
}
