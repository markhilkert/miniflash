import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

const path = '/api/srs/tutorial-companions';
const tutorialOrigin = 'https://tutorial.example.ts.net';
const flashOrigin = 'https://cards.example.ts.net';
const login = 'study-owner@example.invalid';
const event = { course_id: 'pagecraft-row-codec', section_id: 'codec-exercise' };
const deckId = 'tutorial-pagecraft-row-codec';
const proxyHeaders = { host: new URL(flashOrigin).host, 'x-forwarded-host': new URL(flashOrigin).host,
  'x-forwarded-proto': 'https', 'tailscale-user-login': login };

async function start(t: TestContext, enabled = true) {
  const data = await mkdtemp(join(tmpdir(), 'flash-companion-test-'));
  const child = spawn(process.execPath, ['server-node/main.ts', '--port', '0', '--study-data-dir', data], {
    env: { ...process.env, FLASH_ME_SERVE_ORIGIN: flashOrigin, FLASH_ME_SERVE_LOGIN: login,
      FLASH_ME_TUTORIAL_ORIGIN: enabled ? tutorialOrigin : undefined },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const done = once(child, 'close').catch(() => []);
  t.after(async () => { child.kill(); await done; await rm(data, { recursive: true, force: true }); });
  const port = await new Promise<number>((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timeout = setTimeout(() => reject(new Error('Flash Me startup timed out')), 5000);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      const match = /http:\/\/localhost:(\d+)/.exec(stdout);
      if (match) { clearTimeout(timeout); resolve(Number(match[1])); }
    });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.once('error', (error) => { clearTimeout(timeout); reject(error); });
    child.once('close', () => { clearTimeout(timeout); reject(new Error(stderr)); });
  });
  return (method: string, url: string, headers: Record<string, string> = {}, value?: unknown) =>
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
      outgoing.on('timeout', () => outgoing.destroy(new Error('Flash Me request timed out')));
      outgoing.on('error', reject);
      outgoing.end(body);
    });
}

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
  const deck = { deck_id: deckId, deck: 'My deck', cards: [{ id: 'manual', front: 'Q', back: 'A' }] };
  assert.equal((await send('POST', '/api/srs/decks', { origin: flashOrigin }, deck)).status, 200);
  assert.equal((await send('POST', path, { origin: tutorialOrigin }, event)).status, 409);
  assert.deepEqual((await send('GET', '/api/srs/decks')).json, { decks: [{ deck_id: deckId, deck: 'My deck' }] });
  const current = (await send('GET', '/api/srs/due?source=custom&deck_id=' + deckId)).json;
  assert.equal(current.new_remaining, 1);
});
