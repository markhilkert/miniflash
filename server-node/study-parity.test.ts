import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const root = new URL('../', import.meta.url);
const backends = {
  Python: ['python3', '-Bu', 'server.py'],
  Node: [process.execPath, 'server-node/main.ts'],
} as const;

async function start(command: readonly [string, ...string[]], dataDir?: string, clock?: string,
  preview?: { origin: string; login: string }) {
  // Test-only clock injection into an actual Node process. Timers and OS time
  // are unchanged; the application has no public virtual-clock option.
  const prelude = `
    import { readFileSync } from 'node:fs';
    const NativeDate = globalThis.Date;
    const current = () => Number(readFileSync(${JSON.stringify(clock)}, 'utf8'));
    globalThis.Date = class TestDate extends NativeDate {
      constructor(...args) { super(...(args.length ? args : [current()])); }
      static now() { return current(); }
    };
  `;
  const testClock = clock ? ['--import', 'data:text/javascript;base64,' + Buffer.from(prelude).toString('base64')] : [];
  const child = spawn(command[0], [...testClock, ...command.slice(1), '--port', '0',
    ...(dataDir ? ['--study-data-dir', dataDir] : [])], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
      env: preview ? { ...process.env, FLASH_ME_SERVE_ORIGIN: preview.origin, FLASH_ME_SERVE_LOGIN: preview.login } : process.env });
  const exited = once(child, 'close').catch(() => []);
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  };
  try {
    const port = await new Promise<number>((resolve, reject) => {
      let output = '';
      let errors = '';
      const timer = setTimeout(() => reject(new Error('Server startup timed out')), 5000);
      child.stderr.on('data', (chunk: Buffer) => { errors += chunk.toString(); });
      child.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString();
        const match = /http:\/\/localhost:(\d+)/.exec(output);
        if (match) { clearTimeout(timer); resolve(Number(match[1])); }
      });
      child.once('error', (error) => { clearTimeout(timer); reject(error); });
      child.once('close', () => { clearTimeout(timer); reject(new Error('Server exited: ' + errors)); });
    });
    return { port, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

type Reply = { code: number; body: unknown };
function send(port: number, path: string, options: { body?: string; headers?: Record<string, string> } = {}) {
  return new Promise<Reply>((resolve, reject) => {
    const content = options.body;
    const headers = { ...options.headers };
    if (content !== undefined) headers['content-length'] = String(Buffer.byteLength(content));
    const req = request({ hostname: '127.0.0.1', port, path, agent: false,
      method: content === undefined ? 'GET' : 'POST', headers, timeout: 5000 }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('error', reject);
      res.on('data', (part: string) => { text += part; });
      res.on('end', () => {
        try {
          resolve({ code: res.statusCode ?? 0,
            body: res.headers['content-type']?.includes('application/json') ? JSON.parse(text) as unknown : text });
        } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Local request timed out')));
    req.end(content);
  });
}

function progress(reply: Reply) {
  assert.equal(reply.code, 200);
  const body = reply.body as { deck_id: string; revision: number; card: { id: string } };
  assert.equal(typeof body.deck_id, 'string');
  assert.equal(typeof body.card.id, 'string');
  return body;
}

for (const [label, command] of Object.entries(backends)) {
  test(label + ' resumes persisted progress after restart and rejects stale writes', async () => {
    const base = await mkdtemp(join(tmpdir(), 'flash-me-parity-'));
    const directory = join(base, 'study');
    let app: Awaited<ReturnType<typeof start>> | undefined;
    try {
      app = await start(command, directory);
      const next = () => send(app!.port, '/api/srs/next');
      const review = (body: object) => send(app!.port, '/api/srs/reviews', {
        body: JSON.stringify(body), headers: { origin: 'http://127.0.0.1:' + app!.port,
          'content-type': 'application/json' },
      });
      const current = progress(await next());
      assert.equal(current.revision, 0);
      const other = progress(await next());
      assert.deepEqual(other, current);
      const payload = {
        deck_id: current.deck_id, card_id: current.card.id, rating: 'easy',
        request_id: 'synthetic-attempt-1', revision: current.revision,
      };
      const receipt = await review(payload);
      assert.deepEqual(receipt, { code: 200, body: { request_id: payload.request_id, revision: 1 } });
      await app.stop();
      app = await start(command, directory);
      const resumed = progress(await next());
      assert.equal(resumed.revision, 1);
      assert.notEqual(resumed.card.id, current.card.id);
      assert.deepEqual(await review(payload), receipt);
      assert.equal((await review({ ...payload, rating: 'hard' })).code, 409);
      assert.equal((await review({ ...payload, card_id: resumed.card.id,
        request_id: 'synthetic-stale-attempt', revision: other.revision })).code, 409);
      assert.deepEqual(progress(await next()), resumed);
    } finally {
      await app?.stop();
      await rm(base, { recursive: true, force: true });
    }
  });

  test(label + ' gates optional study on loopback Host and same-origin JSON before mutating', async () => {
    const base = await mkdtemp(join(tmpdir(), 'flash-me-boundary-'));
    const directory = join(base, 'study');
    let app: Awaited<ReturnType<typeof start>> | undefined;
    try {
      app = await start(command);
      assert.equal((await send(app.port, '/api/srs/next')).code, 404);
      await app.stop();
      app = await start(command, directory);
      assert.equal((await send(app.port, '/api/srs/next', { headers: { host: 'example.test:' + app.port } })).code, 403);
      const json = { 'content-type': 'application/json', origin: 'http://127.0.0.1:' + app.port };
      assert.equal((await send(app.port, '/api/srs/reviews', { body: '{}', headers: { 'content-type': 'application/json' } })).code, 403);
      assert.equal((await send(app.port, '/api/srs/reviews', { body: '{}', headers: { ...json, 'content-type': 'text/plain' } })).code, 415);
      assert.equal((await send(app.port, '/api/srs/reviews', { body: '{}', headers: json })).code, 400);
      assert.equal(existsSync(directory), false);
      const current = progress(await send(app.port, '/api/srs/next'));
      assert.equal(current.revision, 0);
      assert.equal(existsSync(join(directory, 'study.sqlite3')), true);
      const fields = JSON.stringify({ deck_id: current.deck_id, card_id: current.card.id,
        request_id: 'synthetic-duplicate-attempt', rating: 'easy', revision: current.revision });
      const duplicateRating = '{"rating":"hard",' + fields.slice(1);
      assert.equal((await send(app.port, '/api/srs/reviews', { body: duplicateRating, headers: json })).code, 400);
      assert.deepEqual(progress(await send(app.port, '/api/srs/next')), current);
      assert.equal((await send(app.port, '/api/srs/reviews', { body: fields, headers: json })).code, 200);
    } finally {
      await app?.stop();
      await rm(base, { recursive: true, force: true });
    }
  });
}

test('both launchers refuse a backup or interrupted restore as live storage', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'miniflash-snapshot-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'miniflash-server-backup.json'), '{}');
  for (const command of Object.values(backends)) {
    await assert.rejects(async () => {
      const server = await start(command, directory);
      await server.stop();
    }, /backup or unfinished restore/);
  }
  assert.equal(existsSync(join(directory, 'study.sqlite3')), false);
  assert.equal(existsSync(join(directory, 'custom-study.sqlite3')), false);
});

// The same visible consumer and import payloads are sent to both real servers.
test('Fastify serves the unchanged app and bundled deck without exposing repository files', async () => {
  const python = await start(backends.Python);
  let node: Awaited<ReturnType<typeof start>> | undefined;
  try {
    node = await start(backends.Node);
    for (const path of ['/', '/style.css', '/app.js', '/session.js', '/handoff.js',
      '/renderer-tests.html', '/vendor/github-dark-editor.css', '/vendor/marked.js']) {
      const reference = await send(python.port, path);
      assert.equal(reference.code, 200, path);
      assert.equal(typeof reference.body, 'string', path);
      const actual = await send(node.port, path);
      assert.equal(actual.code, 200, path);
      assert.equal(typeof actual.body, 'string', path);
      const digest = (body: unknown) => createHash('sha256').update(String(body)).digest('hex');
      assert.equal(digest(actual.body), digest(reference.body), path);
    }
    const reference = await send(python.port, '/api/example');
    assert.equal(reference.code, 200);
    assert.ok((reference.body as { cards: unknown[] }).cards.length > 0);
    assert.deepEqual(await send(node.port, '/api/example'), reference);
    for (const path of ['/server.py', '/package.json', '/example_cards.json', '/study.sqlite3', '/vendor/']) {
      assert.equal((await send(node.port, path)).code, 404, path);
    }
    assert.equal((await send(node.port, '/api/example', { headers: { host: 'example.test:' + node.port } })).code, 403);
  } finally {
    await node?.stop();
    await python.stop();
  }
});

test('Fastify imports native JSON and quoted Anki plain text like Python without using binary import', async () => {
  const python = await start(backends.Python);
  let node: Awaited<ReturnType<typeof start>> | undefined;
  try {
    node = await start(backends.Node);
    const post = (port: number, payload: object, origin = 'http://127.0.0.1:' + port) => send(port, '/api/import', {
      body: JSON.stringify(payload), headers: { origin, 'content-type': 'application/json' },
    });
    const source = { deck: 'Synthetic café', deck_id: 'synthetic-import', cards: [
      { id: 7, front: 'Synthetic Q', back: 'Synthetic A', archived: false, tags: ['ruby', 'basics'], topic: null },
    ] };
    const rows = '\uFEFF#separator:Tab\r\n#html:true\r\n#tags column:3\r\n"first, question\ncontinues"\t"<b>answer</b>"\ttag\r\n';
    for (const payload of [
      { filename: 'example.json', text: JSON.stringify(source) },
      { filename: 'notes.txt', text: rows },
      { filename: 'code.tsv', text: 'What does print("hi") do?\tPrints hi.\n' },
      { filename: 'bare-array.json', text: '[{"front":"Question","back":"Answer"}]' },
      { filename: 'cards.csv', text: '"Question, with comma","Quoted ""answer"""\r\n' },
    ]) {
      const reference = await post(python.port, payload);
      assert.equal(reference.code, 200, payload.filename);
      const actual = await post(node.port, payload);
      assert.equal(actual.code, 200, payload.filename);
      assert.deepEqual(actual, reference, payload.filename);
    }
    const invalid = { filename: 'invalid.json', text: '{"cards":[{"front":"A","back":""}]}' };
    for (const port of [python.port, node.port]) {
      assert.equal((await post(port, invalid)).code, 400);
      assert.equal((await post(port, { filename: 'example.json', text: JSON.stringify(source) }, 'https://example.test')).code, 403);
    }
    for (const number of ['1.0', '1e0', '9007199254740992']) {
      const payload = { filename: 'numeric-metadata.json',
        text: '[{"front":"Synthetic Q","back":"Synthetic A","confidence":' + number + '}]' };
      assert.equal((await post(python.port, payload)).code, 200);
      const unsupportedNumber = await post(node.port, payload);
      assert.equal(unsupportedNumber.code, 400);
      assert.match(String((unsupportedNumber.body as { error: string }).error), /safe integers.*Python/i);
    }
    const unsupported = await post(node.port, {filename:'not-a-deck.apkg', base64:'c3ludGhldGlj'});
    assert.equal(unsupported.code, 415);
    assert.match(String((unsupported.body as { error: string }).error), /Python/i);
  } finally {
    await node?.stop();
    await python.stop();
  }
});

test('Node custom study rejects invalid imports and keeps independent persisted deck queues', async () => {
  const base = await mkdtemp(join(tmpdir(), 'flash-me-custom-http-'));
  const directory = join(base, 'study');
  let app: Awaited<ReturnType<typeof start>> | undefined;
  try {
    app = await start(backends.Node, directory);
    const port = app.port;
    const headers = { origin: 'http://127.0.0.1:' + port, 'content-type': 'application/json' };
    const post = (route: string, value: object, origin = headers.origin) =>
      send(port, route, { body: JSON.stringify(value), headers: { ...headers, origin } });
    const next = (id: string) => send(port, '/api/srs/custom/next?deck_id=' + encodeURIComponent(id));
    const sharedCard = { id: 'same-id', front: 'Synthetic front', back: 'Synthetic back' };
    const a = { deck_id: 'synthetic-deck-a', deck: 'Synthetic deck A', cards: [sharedCard] };
    const b = { ...a, deck_id: 'synthetic-deck-b', deck: 'Synthetic deck B' };
    assert.equal((await post('/api/srs/decks', a, 'https://example.test')).code, 403);
    assert.equal((await post('/api/srs/decks', { ...a, cards: [sharedCard, sharedCard] })).code, 400);
    assert.equal((await post('/api/srs/decks', { ...a, cards: [{ front: 'Q', back: 'A' }] })).code, 400);
    assert.equal(existsSync(directory), false);
    assert.equal((await post('/api/srs/decks', a)).code, 200);
    assert.equal((await post('/api/srs/decks', b)).code, 200);
    const first = progress(await next(a.deck_id));
    const other = progress(await next(b.deck_id));
    assert.equal(first.card.id, other.card.id);
    const rating = { deck_id: a.deck_id, card_id: sharedCard.id, rating: 'medium',
      request_id: 'synthetic-custom-receipt', revision: first.revision };
    const receipt = await post('/api/srs/custom/reviews', rating);
    assert.equal(receipt.code, 200);
    const updated = await post('/api/srs/decks', { ...a, cards: [{ ...sharedCard, archived: true }] });
    assert.equal(updated.code, 200);
    const completed = await next(a.deck_id);
    assert.equal(completed.code, 200);
    assert.equal((completed.body as { card: unknown }).card, null);
    assert.deepEqual(await post('/api/srs/custom/reviews', rating), receipt);
    assert.deepEqual(await next(a.deck_id), completed);
    assert.deepEqual(progress(await next(b.deck_id)), other);
  } finally {
    await app?.stop();
    await rm(base, { recursive: true, force: true });
  }
});

test('Due Today requires explicit new cards and serves FSRS learning steps only at server time', async () => {
  const base = await mkdtemp(join(tmpdir(), 'flash-me-fsrs-'));
  const directory = join(base, 'study');
  const clock = join(base, 'clock-ms');
  let now = Date.parse('2026-11-23T23:59:30.000Z');
  let app: Awaited<ReturnType<typeof start>> | undefined;
  const advance = async (nextTime: number) => { now = nextTime; await writeFile(clock, String(now)); };
  try {
    await advance(now);
    app = await start(backends.Node, directory, clock);
    const port = () => app!.port;
    const query = '?source=custom&deck_id=synthetic-fsrs';
    const post = (path: string, body: object) => send(port(), path, {
      body: JSON.stringify(body), headers: { origin: 'http://127.0.0.1:' + port(), 'content-type': 'application/json' },
    });
    const fixture = { deck: 'Synthetic learning', deck_id: 'synthetic-fsrs', cards: [
      { id: 'learn-1', front: 'Synthetic learning question', back: 'Synthetic learning answer' },
      { id: 'learn-2', front: 'Synthetic unstarted question', back: 'Synthetic unstarted answer' },
    ] };
    assert.equal((await post('/api/srs/decks', fixture)).code, 200);
    const legacy = await send(port(), '/api/srs/custom/next?deck_id=synthetic-fsrs');
    const oldReview = { deck_id: fixture.deck_id, card_id: 'learn-1', revision: progress(legacy).revision,
      request_id: 'legacy-one-pass', rating: 'easy' };
    assert.equal((await post('/api/srs/custom/reviews', oldReview)).code, 200);

    type Due = { revision: string; card: { id: string } | null; due_now: number; new_remaining: number; next_due_at: string | null };
    async function due() {
      const response = await send(port(), '/api/srs/due' + query);
      assert.equal(response.code, 200);
      const data = response.body as Due;
      assert.equal(typeof data.revision, 'string');
      return data;
    }
    const grade = (revision: string, request_id: string, rating: string) =>
      post('/api/srs/due/reviews' + query, { deck_id: fixture.deck_id, card_id: 'learn-1', revision, request_id, rating });
    const initial = await due();
    assert.equal(initial.card, null);
    assert.equal(initial.due_now, 0);
    assert.equal(initial.new_remaining, 2);
    assert.equal(initial.next_due_at, null);

    assert.equal((await post('/api/srs/due/start' + query, { revision: initial.revision })).code, 200);
    const opened = await due();
    assert.equal(opened.card?.id, 'learn-1');
    assert.equal(opened.due_now, 1);
    assert.equal(opened.new_remaining, 1);
    assert.equal((await post('/api/srs/due/start' + query, { revision: opened.revision })).code, 409);

    const wrong = await grade(opened.revision, 'fsrs-wrong-once', 'wrong');
    assert.equal(wrong.code, 200);
    const waiting = await due();
    const firstDue = now + 60_000;
    assert.equal(waiting.card, null);
    assert.equal(waiting.due_now, 0);
    assert.equal(waiting.next_due_at, new Date(firstDue).toISOString());
    assert.deepEqual(await grade(opened.revision, 'fsrs-wrong-once', 'wrong'), wrong);
    assert.equal((await grade(waiting.revision, 'fsrs-from-early-client', 'easy')).code, 409);
    assert.deepEqual(await due(), waiting);

    await app.stop();
    app = await start(backends.Node, directory, clock);
    assert.deepEqual(await due(), waiting);
    await advance(firstDue - 1);
    assert.equal((await due()).card, null);
    await advance(firstDue);
    const ready = await due();
    assert.equal(ready.card?.id, 'learn-1');
    assert.equal(ready.due_now, 1);
    assert.equal((await grade(opened.revision, 'fsrs-stale-other-profile', 'easy')).code, 409);
    assert.equal((await grade(ready.revision, 'fsrs-good-once', 'medium')).code, 200);
    const secondDue = now + 600_000;
    assert.equal((await due()).next_due_at, new Date(secondDue).toISOString());

    await advance(secondDue);
    const learning = await due();
    assert.equal(learning.card?.id, 'learn-1');
    assert.equal((await grade(learning.revision, 'fsrs-graduate', 'medium')).code, 200);
    const graduated = await due();
    assert.equal(graduated.card, null);
    assert.ok(Date.parse(graduated.next_due_at!) >= now + 86_400_000);
    assert.equal(progress(await send(port(), '/api/srs/custom/next?deck_id=synthetic-fsrs')).card.id, 'learn-2');

    const archive = { ...fixture, cards: [{ ...fixture.cards[0], archived: true }] };
    assert.equal((await post('/api/srs/decks', archive)).code, 200);
    const archived = await due();
    assert.equal(archived.next_due_at, null);
    assert.equal(archived.new_remaining, 1);
    assert.equal((await post('/api/srs/decks', { ...archive, cards: [{ ...fixture.cards[0], archived: false }] })).code, 200);
    assert.equal((await due()).next_due_at, graduated.next_due_at);
  } finally {
    await app?.stop();
    await rm(base, { recursive: true, force: true });
  }
});

test('private Serve preview admits only the configured TLS and owner identity envelope', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'flash-me-serve-test-'));
  const directory = join(scratch, 'study');
  const host = 'pilot.example.ts.net:10000';
  const origin = 'https://' + host;
  const login = 'synthetic-owner@example.test';
  let app: Awaited<ReturnType<typeof start>> | undefined;
  try {
    app = await start(backends.Node, directory, undefined, { origin, login });
    const port = app.port;
    const due = '/api/srs/due?source=bundled';
    const matching = { host, 'x-forwarded-host': host, 'x-forwarded-proto': 'https',
      'tailscale-user-login': login };
    assert.equal((await send(port, '/due')).code, 403);
    for (const asset of ['/miniflash.webmanifest', '/miniflash-180.png', '/miniflash-192.png', '/miniflash-512.png',
      '/miniflash.svg', '/due-timer.js', '/due-revisions.js', '/due-revisions.css']) {
      assert.equal((await send(port, asset)).code, 403);
      assert.equal((await send(port, asset, { headers: matching })).code, 200);
    }
    assert.equal((await send(port, due, { headers: { ...matching, 'tailscale-user-login': 'wrong@example.test' } })).code, 403);
    assert.equal((await send(port, due, { headers: { ...matching, 'x-forwarded-host': 'not-the-pilot.example.ts.net:10000' } })).code, 403);
    assert.equal((await send(port, due, { headers: { ...matching, host: '127.0.0.1:' + port } })).code, 403);
    assert.equal((await send(port, due, { headers: { ...matching, 'x-forwarded-proto': 'http' } })).code, 403);
    assert.equal((await send(port, due, { headers: { ...matching, 'tailscale-funnel-request': '?1' } })).code, 403);
    assert.equal(existsSync(directory), false);

    assert.equal((await send(port, '/due', { headers: matching })).code, 200);
    assert.equal((await send(port, '/due.js', { headers: matching })).code, 200);
    const initial = await send(port, due, { headers: matching });
    assert.equal(initial.code, 200);
    const view = initial.body as { revision: string; deck_id: string };
    const begin = '/api/srs/due/start?source=bundled';
    const body = JSON.stringify({ revision: view.revision });
    assert.equal((await send(port, begin, { body, headers: { ...matching,
      origin: 'https://other.example.ts.net:10000', 'content-type': 'application/json' } })).code, 403);
    assert.equal(existsSync(directory), false);

    const opened = await send(port, begin, { body,
      headers: { ...matching, origin, 'content-type': 'application/json' } });
    assert.equal(opened.code, 200);
    const state = opened.body as { revision: string; card: { id: string } };
    assert.ok(state.card.id);
    const review = await send(port, '/api/srs/due/reviews?source=bundled', {
      body: JSON.stringify({ deck_id: view.deck_id, card_id: state.card.id,
        revision: state.revision, request_id: 'synthetic-tunnel-rating', rating: 'wrong' }),
      headers: { ...matching, origin, 'content-type': 'application/json' },
    });
    assert.equal(review.code, 200);
    const waiting = await send(port, due, { headers: matching });
    assert.equal((waiting.body as { card: unknown }).card, null);
    assert.equal((await send(port, '/server.py', { headers: matching })).code, 404);
  } finally {
    await app?.stop();
    await rm(scratch, { recursive: true, force: true });
  }
});

test('shared pages have a portable Cram link without weakening private admission', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'flash-me-portable-cram-'));
  const host = 'pilot.example.ts.net:10000';
  const origin = 'https://' + host;
  const login = 'synthetic-owner@example.test';
  const matching = { host, 'x-forwarded-host': host, 'x-forwarded-proto': 'https', 'tailscale-user-login': login };
  let python: Awaited<ReturnType<typeof start>> | undefined;
  let preview: Awaited<ReturnType<typeof start>> | undefined;
  try {
    python = await start(backends.Python);
    preview = await start(backends.Node, join(scratch, 'study'), undefined, { origin, login });
    for (const path of ['/index.html', '/cram']) {
      assert.equal((await send(preview.port, path)).code, 403);
      const allowed = await send(preview.port, path, { headers: matching });
      assert.equal(allowed.code, 200);
      assert.match(String(allowed.body), /id="import"/);
    }
    for (const path of ['/due.html', '/study.html']) {
      const shared = await send(python.port, path);
      assert.equal(shared.code, 200);
      const link = /href="([^"]+)">Back to Cram/.exec(String(shared.body))?.[1];
      assert.ok(link, 'Expected one navigable Back to Cram link');
      const target = await send(python.port, link);
      assert.equal(target.code, 200, 'Python shared page should link to its own Cram');
      assert.match(String(target.body), /id="import"/);
    }
  } finally {
    await Promise.all([python?.stop(), preview?.stop()]);
    await rm(scratch, { recursive: true, force: true });
  }
});

test('Due Today brings back one missed card after new cards without pulling future reviews forward', async () => {
  const base = await mkdtemp(join(tmpdir(), 'flash-me-learn-ahead-'));
  const directory = join(base, 'study');
  const clock = join(base, 'clock-ms');
  const time = Date.parse('2026-11-25T12:00:00Z');
  let app: Awaited<ReturnType<typeof start>> | undefined;
  const deckId = 'synthetic-learn-ahead';
  const path = '/api/srs/due?source=custom&deck_id=' + deckId;
  const startPath = path.replace('/due?', '/due/start?');
  const gradePath = path.replace('/due?', '/due/reviews?');
  const port = () => app!.port;
  const post = (route: string, body: object) => send(port(), route, {
    body: JSON.stringify(body), headers: { origin: 'http://127.0.0.1:' + port(), 'content-type': 'application/json' },
  });
  type Snapshot = { revision: string; card: { id: string } | null; due_now: number; next_due_at: string | null; learn_ahead?: true };
  const due = async () => {
    const reply = await send(port(), path);
    assert.equal(reply.code, 200);
    return reply.body as Snapshot;
  };
  const review = (snapshot: Snapshot, card: string, rating: string, request_id: string) =>
    post(gradePath, { deck_id: deckId, card_id: card, rating, request_id, revision: snapshot.revision });

  try {
    await writeFile(clock, String(time));
    app = await start(backends.Node, directory, clock);
    const cards = ['miss', 'other'].map(id => ({ id, front: 'Synthetic question ' + id, back: 'Synthetic answer ' + id }));
    assert.equal((await post('/api/srs/decks', { deck_id: deckId, deck: 'Synthetic learn-ahead', cards })).code, 200);

    assert.equal((await post(startPath, { revision: (await due()).revision })).code, 200);
    const first = await due();
    assert.equal(first.card?.id, 'miss');
    assert.equal((await review(first, 'miss', 'wrong', 'first-wrong')).code, 200);
    const stillNew = await due();
    assert.equal(stillNew.card, null);
    assert.equal((await review(stillNew, 'miss', 'easy', 'premature-attempt')).code, 409);

    await writeFile(clock, String(time + 1_000));
    assert.equal((await post(startPath, { revision: stillNew.revision })).code, 200);
    const second = await due();
    assert.equal(second.card?.id, 'other');
    assert.equal((await review(second, 'other', 'easy', 'graduate-other')).code, 200);
    const early = await due();
    assert.equal(early.card?.id, 'miss');
    assert.equal(early.learn_ahead, true);
    assert.equal(early.due_now, 0);
    assert.equal(early.next_due_at, new Date(time + 60_000).toISOString());

    const receipt = await review(early, 'miss', 'wrong', 'early-wrong');
    assert.equal(receipt.code, 200);
    assert.deepEqual(await review(early, 'miss', 'wrong', 'early-wrong'), receipt);
    const waiting = await due();
    assert.equal(waiting.card, null);
    assert.equal(waiting.next_due_at, new Date(time + 61_000).toISOString());

    await app.stop();
    app = await start(backends.Node, directory, clock);
    assert.deepEqual(await due(), waiting);
    assert.equal((await review(waiting, 'miss', 'easy', 'bypass-cooldown')).code, 409);

    await writeFile(clock, String(time + 61_000));
    const naturallyDue = await due();
    assert.equal(naturallyDue.card?.id, 'miss');
    assert.equal(naturallyDue.learn_ahead, undefined);
    assert.equal(naturallyDue.due_now, 1);
    assert.equal((await review(naturallyDue, 'miss', 'easy', 'graduate-miss')).code, 200);
    const done = await due();
    assert.equal(done.card, null);
    assert.ok(Date.parse(done.next_due_at!) > time + 86_400_000);
  } finally {
    await app?.stop();
    await rm(base, { recursive: true, force: true });
  }
});
