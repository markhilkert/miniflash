import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import { customDeckInput, mergeCustomDeck } from './custom-study-deck.ts';
import { customDeckRow, customStudyTransactions } from './custom-study-sqlite.ts';
import { admittedOrigin } from './local-http.ts';
import { StudyConflict } from './study-queue.ts';
import { record } from './web-deck.ts';
import { parseTutorialJson, readTutorialCatalog } from './tutorial-catalog.ts';
import type { TutorialCard } from './tutorial-catalog.ts';

export const companionPath = '/api/srs/tutorial-companions';
const maxEventBytes = 160;
const pilotCourseId = 'pagecraft-row-codec';
const pilotSectionId = 'codec-exercise';
const pilotChapterId = 'row-format';
const pilotCards = [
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
];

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

function completionFields(value: unknown) {
  return record(value) && Object.keys(value).length === 2 &&
    typeof value.course_id === 'string' && typeof value.section_id === 'string'
    ? { course_id: value.course_id, section_id: value.section_id }
    : undefined;
}

function deckIdFor(courseId: string) {
  return 'tutorial-' + courseId;
}

function setupTutorialTables(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tutorial_companion_unlocks (
      deck_id TEXT PRIMARY KEY NOT NULL REFERENCES custom_decks(deck_id)
    );
    CREATE TABLE IF NOT EXISTS tutorial_companion_sections (
      course_id TEXT NOT NULL,
      section_id TEXT NOT NULL,
      chapter_id TEXT NOT NULL,
      deck_id TEXT NOT NULL REFERENCES custom_decks(deck_id),
      PRIMARY KEY (course_id, section_id)
    );
    CREATE TABLE IF NOT EXISTS tutorial_companion_cards (
      course_id TEXT NOT NULL,
      card_id TEXT NOT NULL,
      section_id TEXT NOT NULL,
      deck_id TEXT NOT NULL REFERENCES custom_decks(deck_id),
      PRIMARY KEY (course_id, card_id)
    );
  `);
}

function storeSection(db: DatabaseSync, courseId: string, deckName: string, chapterId: string,
  sectionId: string, cards: TutorialCard[]) {
  const deckId = deckIdFor(courseId);
  setupTutorialTables(db);
  const storedOwner = db.prepare('SELECT 1 FROM tutorial_companion_unlocks WHERE deck_id = ?').get(deckId);
  const row = customDeckRow(db, deckId);
  if (row && !storedOwner) return undefined;

  const previousSection = db.prepare(`SELECT chapter_id FROM tutorial_companion_sections
    WHERE course_id = ? AND section_id = ?`).get(courseId, sectionId);
  if (!previousSection && courseId === pilotCourseId && sectionId === pilotSectionId && storedOwner) {
    return { deck_id: deckId, unlocked: false };
  }
  if (previousSection && previousSection.chapter_id !== chapterId) {
    throw new StudyConflict('A tutorial section cannot change its chapter anchor.');
  }
  for (const card of cards) {
    const prior = db.prepare(`SELECT section_id FROM tutorial_companion_cards
      WHERE course_id = ? AND card_id = ?`).get(courseId, card.id);
    if (prior && prior.section_id !== sectionId) throw new StudyConflict('A tutorial card cannot move between sections.');
  }

  const before = row ? JSON.parse(row.body) : undefined;
  const incoming = customDeckInput({ deck_id: deckId, deck: deckName, cards });
  const merged = mergeCustomDeck(before, incoming);
  if (!row) {
    db.prepare('INSERT INTO custom_decks (deck_id, title_json, revision, body) VALUES (?, ?, 0, ?)')
      .run(deckId, JSON.stringify(merged.deck.deck), merged.stored);
  } else if (merged.changed) {
    db.prepare('UPDATE custom_decks SET title_json = ?, revision = revision + 1, body = ? WHERE deck_id = ?')
      .run(JSON.stringify(merged.deck.deck), merged.stored, deckId);
  }
  if (!storedOwner) db.prepare('INSERT INTO tutorial_companion_unlocks (deck_id) VALUES (?)').run(deckId);

  const newlyUnlocked = !previousSection;
  if (!previousSection) {
    db.prepare(`INSERT INTO tutorial_companion_sections (course_id, section_id, chapter_id, deck_id)
      VALUES (?, ?, ?, ?)`).run(courseId, sectionId, chapterId, deckId);
  }
  for (const card of cards) {
    db.prepare(`INSERT OR IGNORE INTO tutorial_companion_cards (course_id, card_id, section_id, deck_id)
      VALUES (?, ?, ?, ?)`).run(courseId, card.id, sectionId, deckId);
  }
  return { deck_id: deckId, unlocked: newlyUnlocked };
}

function pilotCompletion(courseId: string, sectionId: string) {
  if (courseId !== pilotCourseId || sectionId !== pilotSectionId) return;
  return { chapter_id: pilotChapterId, section_id: sectionId, deck: 'Pagecraft: row bytes', cards: pilotCards };
}

function readEvent(body: Buffer) {
  const source = new TextDecoder('utf-8', { fatal: true }).decode(body);
  return completionFields(parseTutorialJson(source));
}

export function registerTutorialCompanions(
  app: FastifyInstance, directory: string, tutorialOrigin: string, catalogDirectory?: string,
) {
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

    scope.removeContentTypeParser('application/json');
    scope.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: maxEventBytes }, (_request, body, done) => {
      try {
        if (!Buffer.isBuffer(body)) throw new Error('Invalid completion body.');
        done(null, readEvent(body));
      } catch { done(new Error('Invalid completion event.')); }
    });
    scope.setErrorHandler((error, _request, reply) => {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
        return reply.code(413).send({ error: 'Invalid completion event length.' });
      }
      return reply.code(400).send({ error: 'Invalid tutorial completion.' });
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
      const event = completionFields(request.body);
      if (!event) return reply.code(400).send({ error: 'Unsupported tutorial completion.' });
      const pilot = pilotCompletion(event.course_id, event.section_id);
      const courseId = event.course_id;
      if (!pilot && (!catalogDirectory || event.course_id === pilotCourseId)) {
        return reply.code(400).send({ error: 'Unsupported tutorial completion.' });
      }

      let deckName: string;
      let chapterId: string;
      let sectionId: string;
      let cards: TutorialCard[];
      if (pilot) {
        deckName = pilot.deck;
        chapterId = pilot.chapter_id;
        sectionId = pilot.section_id;
        cards = pilot.cards;
      } else {
        try {
          const course = readTutorialCatalog(catalogDirectory!, courseId);
          const section = course.sections.find(candidate => candidate.section_id === event.section_id);
          if (!section) return reply.code(400).send({ error: 'Unsupported tutorial completion.' });
          deckName = course.deck;
          chapterId = section.chapter_id;
          sectionId = section.section_id;
          cards = section.cards;
        } catch {
          return reply.code(400).send({ error: 'Unsupported tutorial completion.' });
        }
      }

      try {
        const result = transact(true, db => storeSection(db, courseId, deckName, chapterId, sectionId, cards));
        return result ?? reply.code(409).send({ error: 'A different deck already uses the tutorial deck ID.' });
      } catch (error) {
        if (error instanceof StudyConflict) {
          return reply.code(409).send({ error: 'The tutorial catalog conflicts with saved study progress.' });
        }
        return reply.code(503).send({ error: 'The tutorial deck could not be unlocked.' });
      }
    });
  });
}
