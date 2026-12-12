import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';

const path = '/api/srs/tutorial-companions';
const tutorialOrigin = 'https://tutorial.example.ts.net';
const flashOrigin = 'https://cards.example.ts.net';
const login = 'study-owner@example.invalid';
const event = { course_id: 'pagecraft-row-codec', section_id: 'codec-exercise' };
const deckId = 'tutorial-pagecraft-row-codec';
const proxyHeaders = { host: new URL(flashOrigin).host, 'x-forwarded-host': new URL(flashOrigin).host,
  'x-forwarded-proto': 'https', 'tailscale-user-login': login };

type SyntheticCatalog = { course_id: string; [field: string]: unknown };

async function start(t: TestContext, enabled = true, catalog?: SyntheticCatalog | SyntheticCatalog[],
  seed?: (data: string) => void) {
  const data = await mkdtemp(join(tmpdir(), 'flash-companion-test-'));
  seed?.(data);
  const catalogDirectory = join(data, 'catalog');
  if (catalog) {
    await mkdir(catalogDirectory);
    for (const source of Array.isArray(catalog) ? catalog : [catalog]) {
      await writeFile(join(catalogDirectory, source.course_id + '.json'), JSON.stringify(source));
    }
  }
  const child = spawn(process.execPath, ['server-node/main.ts', '--port', '0', '--study-data-dir', data], {
    env: { ...process.env, FLASH_ME_SERVE_ORIGIN: flashOrigin, FLASH_ME_SERVE_LOGIN: login,
      FLASH_ME_TUTORIAL_ORIGIN: enabled ? tutorialOrigin : undefined,
      FLASH_ME_TUTORIAL_CATALOG_DIR: catalog ? catalogDirectory : undefined },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const done = once(child, 'close').catch(() => []);
  t.after(async () => { child.kill(); await done; await rm(data, { recursive: true, force: true }); });
  const port = await new Promise<number>((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timeout = setTimeout(() => reject(new Error('MiniFlash startup timed out')), 5000);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      const match = /http:\/\/localhost:(\d+)/.exec(stdout);
      if (match) { clearTimeout(timeout); resolve(Number(match[1])); }
    });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.once('error', (error) => { clearTimeout(timeout); reject(error); });
    child.once('close', () => { clearTimeout(timeout); reject(new Error(stderr)); });
  });
  const send = (method: string, url: string, headers: Record<string, string> = {}, value?: unknown) =>
    new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; json: any }>((resolve, reject) => {
      const body = value === undefined ? undefined : JSON.stringify(value);
      const outgoing = request({ hostname: '127.0.0.1', port, method, path: url, agent: false,
        headers: { ...proxyHeaders, ...(body === undefined ? {} : {
          'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)),
        }), ...headers }, timeout: 5000 }, (result) => {
        let received = '';
        result.setEncoding('utf8');
        result.on('data', (chunk: string) => { received += chunk; });
        result.on('error', reject);
        result.on('end', () => {
          try { resolve({ status: result.statusCode ?? 0, headers: result.headers, json: received && JSON.parse(received) }); }
          catch (error) { reject(error); }
        });
      });
      outgoing.on('timeout', () => outgoing.destroy(new Error('MiniFlash request timed out')));
      outgoing.on('error', reject);
      outgoing.end(body);
    });
  return Object.assign(send, { catalogDirectory });
}

test('a configured course earns only its requested section without taking cards from another section', async (t) => {
  const send = await start(t, true, {
    version: 1, course_id: 'lab-a', deck: 'Lab A', sections: [
      { chapter_id: 'intro', section_id: 'welcome', trigger: 'manual',
        cards: [{ id: 'first', front: 'First?', back: 'First answer.' }] },
      { chapter_id: 'intro', section_id: 'build', trigger: 'check',
        cards: [{ id: 'second', front: 'Second?', back: 'Second answer.' }] },
      { chapter_id: 'intro', section_id: 'codec-exercise', trigger: 'manual',
        cards: [{ id: 'third', front: 'Third?', back: 'Third answer.' }] },
    ],
  });
  assert.equal((await send('POST', path, { origin: tutorialOrigin },
    { course_id: 'lab-a', section_id: 'unknown' })).status, 400);
  assert.deepEqual((await send('GET', '/api/srs/decks')).json, { decks: [] });
  assert.deepEqual((await send('POST', path, { origin: tutorialOrigin },
    { course_id: 'lab-a', section_id: 'welcome' })).json,
  { deck_id: 'tutorial-lab-a', unlocked: true });
  const queue = (await send('GET', '/api/srs/due?source=custom&deck_id=tutorial-lab-a')).json;
  assert.equal(queue.new_remaining, 1);
  const started = await send('POST', '/api/srs/due/start?source=custom&deck_id=tutorial-lab-a',
    { origin: flashOrigin }, { revision: queue.revision });
  assert.equal(started.status, 200);
  assert.equal(started.json.card?.id, 'first');
  assert.deepEqual((await send('POST', path, { origin: tutorialOrigin },
    { course_id: 'lab-a', section_id: 'codec-exercise' })).json,
  { deck_id: 'tutorial-lab-a', unlocked: true });
  assert.equal((await send('GET', '/api/srs/due?source=custom&deck_id=tutorial-lab-a')).json.new_remaining, 1);
});

test('approved tutorial unlocks one Due Today deck without reintroducing an already graded card', async (t) => {
  const send = await start(t);
  assert.deepEqual((await send('GET', '/api/srs/decks')).json, { decks: [] });
  const preflight = await send('OPTIONS', path, { origin: tutorialOrigin,
    'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers['access-control-allow-origin'], tutorialOrigin);
  assert.equal(preflight.headers['access-control-allow-methods'], 'POST');

  const delivery = await send('POST', path, { origin: tutorialOrigin }, event);
  assert.equal(delivery.status, 200);
  assert.equal(delivery.headers['access-control-allow-origin'], tutorialOrigin);
  assert.deepEqual(delivery.json, { deck_id: deckId, unlocked: true });
  assert.deepEqual((await send('GET', '/api/srs/decks')).json.decks.map((deck: { deck_id: string }) => deck.deck_id), [deckId]);

  const source = '?source=custom&deck_id=' + deckId;
  const before = (await send('GET', '/api/srs/due' + source)).json;
  assert.equal(before.new_remaining, 3);
  const started = (await send('POST', '/api/srs/due/start' + source, { origin: flashOrigin },
    { revision: before.revision })).json;
  assert.match(started.card.front, /UTF-8/i);
  const grade = await send('POST', '/api/srs/due/reviews' + source, { origin: flashOrigin }, {
    deck_id: deckId, card_id: started.card.id, request_id: 'tutorial-first-grade', rating: 'easy', revision: started.revision,
  });
  assert.equal(grade.status, 200);
  const studied = (await send('GET', '/api/srs/due' + source)).json;

  const repeated = await Promise.all([1, 2].map(() => send('POST', path, { origin: tutorialOrigin }, event)));
  for (const response of repeated) {
    assert.equal(response.status, 200);
    assert.deepEqual(response.json, { deck_id: deckId, unlocked: false });
  }
  assert.deepEqual((await send('GET', '/api/srs/due' + source)).json, studied);
  assert.equal(studied.new_remaining, 2);
});

test('tutorial bridge stays off by default and scope stays limited to one authenticated origin, route and section', async (t) => {
  const disabled = await start(t, false);
  assert.equal((await disabled('POST', path, { origin: flashOrigin }, event)).status, 404);

  const send = await start(t);
  const rejectedHeaders: Record<string, string>[] = [
    { origin: 'https://other.example.ts.net' }, { origin: tutorialOrigin, 'tailscale-user-login': 'not-owner' },
    { origin: tutorialOrigin, 'tailscale-funnel-request': 'true' }, { origin: flashOrigin },
  ];
  for (const headers of rejectedHeaders) {
    assert.equal((await send('POST', path, headers, event)).status, 403);
  }
  assert.equal((await send('POST', '/api/srs/decks', { origin: tutorialOrigin }, event)).status, 403);
  assert.equal((await send('POST', path + '?extra=1', { origin: tutorialOrigin }, event)).status, 403);
  assert.equal((await send('OPTIONS', path, { origin: tutorialOrigin, 'access-control-request-method': 'DELETE',
    'access-control-request-headers': 'content-type' })).status, 403);
  assert.equal((await send('POST', path, { origin: tutorialOrigin }, { ...event, section_id: 'unknown' })).status, 400);
  assert.equal((await send('POST', path, { origin: tutorialOrigin }, { ...event, source: 'private lesson draft' })).status, 400);
  assert.deepEqual((await send('GET', '/api/srs/decks')).json, { decks: [] });
});

test('tutorial unlock does not overwrite a manually imported deck with the reserved ID', async (t) => {
  const send = await start(t);
  const deck = { deck_id: deckId, deck: 'My deck', cards: [{ id: 'count-utf8-bytes', front: 'My question', back: 'My answer' }] };
  assert.equal((await send('POST', '/api/srs/decks', { origin: flashOrigin }, deck)).status, 200);
  assert.equal((await send('POST', path, { origin: tutorialOrigin }, event)).status, 409);
  assert.deepEqual((await send('GET', '/api/srs/decks')).json, { decks: [{ deck_id: deckId, deck: 'My deck' }] });
  const current = (await send('GET', '/api/srs/due?source=custom&deck_id=' + deckId)).json;
  assert.equal(current.new_remaining, 1);
  const started = (await send('POST', '/api/srs/due/start?source=custom&deck_id=' + deckId,
    { origin: flashOrigin }, { revision: current.revision })).json;
  assert.equal(started.card.id, 'count-utf8-bytes');
  assert.equal(Object.hasOwn(started, 'tutorial_return_url'), false);
  assert.equal((await send('GET', '/api/srs/due?source=tutorial')).json.card, null);
});

test('new earned sections append cards while a replay keeps the earlier Due Today grade', async (t) => {
  const send = await start(t, true, {
    version: 1, course_id: 'lab-a', deck: 'Lab A', sections: [
      { chapter_id: 'intro', section_id: 'welcome', trigger: 'manual',
        cards: [{ id: 'first', front: 'First?', back: 'First answer.' }] },
      { chapter_id: 'intro', section_id: 'build', trigger: 'check',
        cards: [{ id: 'second', front: 'Second?', back: 'Second answer.' }] },
    ],
  });
  const origin = { origin: tutorialOrigin };
  const query = '?source=custom&deck_id=tutorial-lab-a';
  const first = { course_id: 'lab-a', section_id: 'welcome' };
  const second = { course_id: 'lab-a', section_id: 'build' };
  assert.equal((await send('POST', path, origin, first)).status, 200);
  const initial = (await send('GET', '/api/srs/due' + query)).json;
  const started = (await send('POST', '/api/srs/due/start' + query, { origin: flashOrigin },
    { revision: initial.revision })).json;
  assert.equal(started.card.id, 'first');
  const graded = await send('POST', '/api/srs/due/reviews' + query, { origin: flashOrigin }, {
    deck_id: 'tutorial-lab-a', card_id: 'first', request_id: 'first-grade', rating: 'easy', revision: started.revision,
  });
  assert.equal(graded.status, 200);
  assert.equal((await send('GET', '/api/srs/due' + query)).json.new_remaining, 0);
  assert.deepEqual((await send('POST', path, origin, second)).json,
    { deck_id: 'tutorial-lab-a', unlocked: true });
  const expanded = (await send('GET', '/api/srs/due' + query)).json;
  assert.equal(expanded.new_remaining, 1);
  assert.equal((await send('POST', path, origin, first)).json.unlocked, false);
  assert.deepEqual((await send('GET', '/api/srs/due' + query)).json, expanded);
  const next = (await send('POST', '/api/srs/due/start' + query, { origin: flashOrigin },
    { revision: expanded.revision })).json;
  assert.equal(next.card.id, 'second');
});

test('mixed tutorial study keeps same-named cards and review receipts separate by deck', async (t) => {
  const sources = ['lab-a', 'lab-b'].map(course_id => ({
    version: 1, course_id, deck: course_id, sections: [
      { chapter_id: 'intro', section_id: 'welcome', trigger: 'manual',
        cards: [{ id: 'shared', front: `Question from ${course_id}?`, back: course_id }] },
    ],
  }));
  const send = await start(t, true, sources);
  for (const source of sources) {
    assert.equal((await send('POST', path, { origin: tutorialOrigin },
      { course_id: source.course_id, section_id: 'welcome' })).status, 200);
  }
  const query = '?source=tutorial';
  const firstQueue = (await send('GET', '/api/srs/due' + query)).json;
  assert.equal(firstQueue.new_remaining, 2);
  const first = (await send('POST', '/api/srs/due/start' + query, { origin: flashOrigin },
    { revision: firstQueue.revision })).json;
  assert.equal(first.card.id, 'shared');
  const firstDeck = first.deck_id;
  assert.ok(['tutorial-lab-a', 'tutorial-lab-b'].includes(firstDeck));
  const firstReview = { deck_id: firstDeck, card_id: 'shared', request_id: 'same-id-first',
    rating: 'easy', revision: first.revision };
  const receipt = await send('POST', '/api/srs/due/reviews' + query, { origin: flashOrigin }, firstReview);
  assert.equal(receipt.status, 200);
  const secondQueue = (await send('GET', '/api/srs/due' + query)).json;
  assert.equal(secondQueue.new_remaining, 1);
  const second = (await send('POST', '/api/srs/due/start' + query, { origin: flashOrigin },
    { revision: secondQueue.revision })).json;
  assert.equal(second.card.id, 'shared');
  assert.notEqual(second.deck_id, firstDeck);
  assert.equal((await send('POST', '/api/srs/due/reviews' + query, { origin: flashOrigin }, {
    deck_id: second.deck_id, card_id: 'shared', request_id: 'same-id-second',
    rating: 'easy', revision: second.revision,
  })).status, 200);
  assert.deepEqual((await send('POST', '/api/srs/due/reviews' + query,
    { origin: flashOrigin }, firstReview)).json, receipt.json);
  for (const source of sources) {
    const individual = (await send('GET', '/api/srs/due?source=custom&deck_id=tutorial-' + source.course_id)).json;
    assert.equal(individual.new_remaining, 0);
  }
});

test('individual tutorial introductions count against the persistent mixed daily new-card limit', async (t) => {
  const catalog = ['lab-a', 'lab-b'].map(course_id => ({
    version: 1, course_id, deck: course_id, sections: [
      { chapter_id: 'intro', section_id: 'welcome', trigger: 'manual',
        cards: Array.from({ length: 6 }, (_, index) => ({
          id: `card-${index + 1}`, front: `${course_id} question ${index + 1}?`, back: `${course_id} answer ${index + 1}.`,
        })) },
    ],
  }));
  const send = await start(t, true, catalog);
  for (const source of catalog) {
    assert.equal((await send('POST', path, { origin: tutorialOrigin },
      { course_id: source.course_id, section_id: 'welcome' })).status, 200);
  }
  for (const [course_id, count] of [['lab-a', 6], ['lab-b', 4]] as const) {
    const query = '?source=custom&deck_id=tutorial-' + course_id;
    for (let index = 0; index < count; index++) {
      const before = (await send('GET', '/api/srs/due' + query)).json;
      const opened = (await send('POST', '/api/srs/due/start' + query, { origin: flashOrigin },
        { revision: before.revision })).json;
      assert.equal(opened.card.id, `card-${index + 1}`);
      assert.equal((await send('POST', '/api/srs/due/reviews' + query, { origin: flashOrigin }, {
        deck_id: 'tutorial-' + course_id, card_id: opened.card.id,
        request_id: `${course_id}-${index}`, rating: 'easy', revision: opened.revision,
      })).status, 200);
    }
  }
  const mixed = (await send('GET', '/api/srs/due?source=tutorial')).json;
  assert.equal(mixed.due_now, 0);
  assert.equal(mixed.card, null, 'the eleventh new tutorial card must wait for another UTC day');
  const individual = (await send('GET', '/api/srs/due?source=custom&deck_id=tutorial-lab-b')).json;
  assert.equal(individual.new_remaining, 0);
  assert.equal((await send('POST', '/api/srs/due/start?source=custom&deck_id=tutorial-lab-b',
    { origin: flashOrigin }, { revision: individual.revision })).status, 409);
  assert.equal((await send('POST', '/api/srs/due/start?source=tutorial',
    { origin: flashOrigin }, { revision: mixed.revision })).status, 409);
});

test('a legacy pilot unlock receipt survives the new catalog layout without replacing its deck or grade', async (t) => {
  const legacyDeck = { deck_id: deckId, deck: 'Legacy pilot', cards: [
    { id: 'legacy-first', front: 'Legacy?', back: 'Still here.' },
  ] };
  const send = await start(t, true, undefined, (data) => {
    const db = new DatabaseSync(join(data, 'custom-study.sqlite3'));
    try {
      db.exec(`CREATE TABLE custom_decks (
        deck_id TEXT PRIMARY KEY NOT NULL, title_json TEXT NOT NULL,
        revision INTEGER NOT NULL, body TEXT NOT NULL
      );
      CREATE TABLE tutorial_companion_unlocks (
        deck_id TEXT PRIMARY KEY NOT NULL REFERENCES custom_decks(deck_id)
      );`);
      db.prepare('INSERT INTO custom_decks (deck_id, title_json, revision, body) VALUES (?, ?, 0, ?)')
        .run(deckId, JSON.stringify(legacyDeck.deck), JSON.stringify(legacyDeck));
      db.prepare('INSERT INTO tutorial_companion_unlocks (deck_id) VALUES (?)').run(deckId);
    } finally { db.close(); }
  });
  const query = '?source=custom&deck_id=' + deckId;
  const before = (await send('GET', '/api/srs/due' + query)).json;
  const opened = (await send('POST', '/api/srs/due/start' + query, { origin: flashOrigin },
    { revision: before.revision })).json;
  assert.equal(opened.card.id, 'legacy-first');
  assert.equal((await send('POST', '/api/srs/due/reviews' + query, { origin: flashOrigin }, {
    deck_id: deckId, card_id: opened.card.id, request_id: 'legacy-grade',
    rating: 'easy', revision: opened.revision,
  })).status, 200);
  const graded = (await send('GET', '/api/srs/due' + query)).json;
  assert.deepEqual((await send('POST', path, { origin: tutorialOrigin }, event)).json,
    { deck_id: deckId, unlocked: false });
  assert.deepEqual((await send('GET', '/api/srs/due' + query)).json, graded);
  assert.equal(graded.new_remaining, 0);
});

test('a legacy pilot card retains its trusted lesson return link in individual and mixed Due Today after replay', async (t) => {
  const legacyDeck = { deck_id: deckId, deck: 'Pagecraft: row bytes', cards: [
    { id: 'count-utf8-bytes',
      front: 'A row format stores a length before a UTF-8 name. What should that length count?',
      back: 'Encoded bytes, not Unicode characters. The decoder uses the length to locate the end of the name in a byte buffer.' },
  ] };
  const send = await start(t, true, undefined, (data) => {
    const db = new DatabaseSync(join(data, 'custom-study.sqlite3'));
    try {
      db.exec(`CREATE TABLE custom_decks (
        deck_id TEXT PRIMARY KEY NOT NULL, title_json TEXT NOT NULL,
        revision INTEGER NOT NULL, body TEXT NOT NULL
      );
      CREATE TABLE tutorial_companion_unlocks (
        deck_id TEXT PRIMARY KEY NOT NULL REFERENCES custom_decks(deck_id)
      );`);
      db.prepare('INSERT INTO custom_decks (deck_id, title_json, revision, body) VALUES (?, ?, 0, ?)')
        .run(deckId, JSON.stringify(legacyDeck.deck), JSON.stringify(legacyDeck));
      db.prepare('INSERT INTO tutorial_companion_unlocks (deck_id) VALUES (?)').run(deckId);
    } finally { db.close(); }
  });
  const individualPath = '/api/srs/due?source=custom&deck_id=' + deckId;
  const beforeStart = (await send('GET', individualPath)).json;
  const started = await send('POST', '/api/srs/due/start?source=custom&deck_id=' + deckId,
    { origin: flashOrigin }, { revision: beforeStart.revision });
  assert.equal(started.status, 200);
  const expectedReturn = tutorialOrigin + '/pagecraft-row-codec/#row-format/codec-exercise';
  for (const snapshot of [started.json,
    (await send('GET', individualPath)).json,
    (await send('GET', '/api/srs/due?source=tutorial')).json]) {
    assert.equal(snapshot.card?.id, 'count-utf8-bytes');
    assert.equal(snapshot.deck_id, deckId);
    assert.equal(snapshot.tutorial_return_url, expectedReturn);
    assert.equal(snapshot.tutorial_course_title, legacyDeck.deck);
  }
  assert.deepEqual((await send('POST', path, { origin: tutorialOrigin }, event)).json,
    { deck_id: deckId, unlocked: false });
  for (const snapshot of [(await send('GET', individualPath)).json,
    (await send('GET', '/api/srs/due?source=tutorial')).json]) {
    assert.equal(snapshot.card?.id, 'count-utf8-bytes');
    assert.equal(snapshot.tutorial_return_url, expectedReturn);
    assert.equal(snapshot.tutorial_course_title, legacyDeck.deck);
  }
});

test('explicit re-delivery appends cards to an earned section but rejects rewritten stable text', async (t) => {
  const catalog = { version: 1, course_id: 'lab-a', deck: 'Lab A', sections: [
    { chapter_id: 'intro', section_id: 'welcome', trigger: 'manual', cards: [
      { id: 'first', front: 'First?', back: 'First answer.' },
    ] },
  ] };
  const send = await start(t, true, catalog);
  const completion = { course_id: 'lab-a', section_id: 'welcome' };
  const origin = { origin: tutorialOrigin };
  const query = '?source=custom&deck_id=tutorial-lab-a';
  assert.equal((await send('POST', path, origin, completion)).status, 200);
  const before = (await send('GET', '/api/srs/due' + query)).json;
  const started = (await send('POST', '/api/srs/due/start' + query, { origin: flashOrigin },
    { revision: before.revision })).json;
  assert.equal((await send('POST', '/api/srs/due/reviews' + query, { origin: flashOrigin }, {
    deck_id: 'tutorial-lab-a', card_id: 'first', request_id: 'grade-first',
    rating: 'easy', revision: started.revision,
  })).status, 200);
  const firstGrade = (await send('GET', '/api/srs/due' + query)).json;
  assert.equal(firstGrade.new_remaining, 0);
  catalog.sections[0].cards.push({ id: 'second', front: 'Second?', back: 'Second answer.' });
  await writeFile(join(send.catalogDirectory, 'lab-a.json'), JSON.stringify(catalog));
  assert.equal((await send('POST', path, origin, completion)).status, 200);
  const expanded = (await send('GET', '/api/srs/due' + query)).json;
  assert.equal(expanded.new_remaining, 1);
  catalog.sections[0].cards[0].front = 'Changed first?';
  await writeFile(join(send.catalogDirectory, 'lab-a.json'), JSON.stringify(catalog));
  assert.equal((await send('POST', path, origin, completion)).status, 409);
  assert.deepEqual((await send('GET', '/api/srs/due' + query)).json, expanded);
});

test('a generalized tutorial cannot take over a manually imported deck ID', async (t) => {
  const send = await start(t, true, { version: 1, course_id: 'lab-a', deck: 'Lab A', sections: [
    { chapter_id: 'intro', section_id: 'welcome', trigger: 'manual', cards: [
      { id: 'first', front: 'First?', back: 'First answer.' },
    ] },
  ] });
  const deck = { deck_id: 'tutorial-lab-a', deck: 'Personal', cards: [
    { id: 'mine', front: 'Personal?', back: 'My answer.' },
  ] };
  assert.equal((await send('POST', '/api/srs/decks', { origin: flashOrigin }, deck)).status, 200);
  assert.equal((await send('POST', path, { origin: tutorialOrigin },
    { course_id: 'lab-a', section_id: 'welcome' })).status, 409);
  assert.deepEqual((await send('GET', '/api/srs/decks')).json, {
    decks: [{ deck_id: 'tutorial-lab-a', deck: 'Personal' }],
  });
  const current = (await send('GET', '/api/srs/due?source=custom&deck_id=tutorial-lab-a')).json;
  assert.equal(current.new_remaining, 1);
});

test('malformed, non-UTF-8 and oversized trusted catalogs cannot unlock a section', async (t) => {
  const catalog = { version: 1, course_id: 'lab-a', deck: 'Lab A', sections: [
    { chapter_id: 'intro', section_id: 'welcome', trigger: 'manual', cards: [
      { id: 'first', front: 'First?', back: 'First answer.' },
    ] },
  ] };
  const send = await start(t, true, catalog);
  const filename = join(send.catalogDirectory, 'lab-a.json');
  for (const bytes of ['{invalid', Buffer.from([0xff]), Buffer.alloc(1024 * 1024 + 1, 32)]) {
    await writeFile(filename, bytes);
    assert.equal((await send('POST', path, { origin: tutorialOrigin },
      { course_id: 'lab-a', section_id: 'welcome' })).status, 400);
    assert.deepEqual((await send('GET', '/api/srs/decks')).json, { decks: [] });
  }
});
