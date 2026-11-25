import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import fastify from 'fastify';
import { registerDueStudyRoutes } from './due-study-http.ts';

const feedbackPath = '/api/srs/due/feedback?source=bundled';
const queuePath = '/api/srs/due?source=bundled';

test('Due Today feedback refuses forged context and is inert with no provider', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'flash-me-feedback-route-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const disabled = fastify({ logger: false });
  const enabled = fastify({ logger: false });
  t.after(() => disabled.close());
  t.after(() => enabled.close());
  let calls = 0;
  registerDueStudyRoutes(disabled, scratch);
  registerDueStudyRoutes(enabled, scratch, undefined, { answerFeedback: async () => { calls++; return 'synthetic'; } });
  const inactive = await disabled.listen({ host: '127.0.0.1', port: 0 });
  const active = await enabled.listen({ host: '127.0.0.1', port: 0 });
  const post = (url: string, path: string, payload: unknown, origin = url) => fetch(url + path, {
    method: 'POST', body: JSON.stringify(payload), headers: { Origin: origin, 'Content-Type': 'application/json' },
  });
  const queue = await fetch(active + queuePath);
  const { revision } = await queue.json() as { revision: string };
  const started = await post(active, '/api/srs/due/start?source=bundled', { revision });
  assert.equal(started.status, 200);
  const current = await started.json() as { deck_id: string; card: { id: string }; revision: string };
  const valid = { deck_id: current.deck_id, card_id: current.card.id, revision: current.revision, answer: 'plain text' };
  assert.equal((await fetch(inactive + queuePath)).headers.has('flash-me-answer-feedback'), false);
  assert.equal((await post(inactive, feedbackPath, valid)).status, 404);
  assert.equal((await post(active, feedbackPath, valid, 'http://foreign.invalid')).status, 403);
  assert.equal((await post(active, feedbackPath, { ...valid, question: 'replacement' })).status, 400);
  assert.equal((await post(active, feedbackPath, { ...valid, answer: '  ' })).status, 400);
  assert.equal((await post(active, feedbackPath, { ...valid, answer: 'a'.repeat(4096) })).status, 413);
  const repeated = await fetch(active + feedbackPath, {
    method: 'POST', body: JSON.stringify(valid).slice(0, -1) + ',"answer":"a second value"}',
    headers: { Origin: active, 'Content-Type': 'application/json' },
  });
  assert.equal(repeated.status, 400);
  assert.equal((await post(active, feedbackPath, { ...valid, revision: 'stale' })).status, 409);
  assert.equal((await post(active, feedbackPath, { ...valid, card_id: 'different-card' })).status, 409);
  assert.equal(calls, 0);
  const allowed = await post(active, feedbackPath, valid);
  assert.equal(allowed.status, 200);
  assert.deepEqual(await allowed.json(), { feedback: 'synthetic' });
  assert.equal(calls, 1);
});
