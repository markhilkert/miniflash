import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const root = new URL('../', import.meta.url);
const backends = {
  Python: ['python3', '-Bu', 'server.py'],
  Node: [process.execPath, 'server-node/main.ts'],
} as const;

async function start(command: readonly [string, ...string[]], dataDir?: string) {
  const child = spawn(command[0], [...command.slice(1), '--port', '0',
    ...(dataDir ? ['--study-data-dir', dataDir] : [])], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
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
