import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { registerDueStudyRoutes } from '../server-node/due-study-http.ts';
import { registerWebRoutes } from '../server-node/web-http.ts';

const fastify = createRequire(new URL('../server-node/main.ts', import.meta.url))('fastify');
const queuePath = '/api/srs/due?source=bundled';

test('Due Today gets explicit answer feedback with the real browser and HTTP boundary but never chooses a grade', { timeout: 30000 }, async t => {
  const module = process.env.FLASH_ME_PLAYWRIGHT_MODULE;
  const executable = process.env.FLASH_ME_CHROME;
  assert.ok(module && executable, 'Provide Playwright-core and Chrome.');
  const { chromium } = await import(pathToFileURL(module).href);
  const scratch = await mkdtemp(join(tmpdir(), 'flash-me-feedback-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const app = fastify({ logger: false });
  t.after(() => app.close());
  let mode = 'ok';
  let resume;
  let markFeedbackStarted;
  const startedFeedback = new Promise(resolve => { markFeedbackStarted = resolve; });
  const calls = [];
  // This is the only substitute: browser, network, routes, and queue are real.
  const answerFeedback = async ({ question, reference, answer }) => {
    calls.push({ question, reference, answer });
    if (mode === 'fail') throw new Error('Private failure detail');
    if (mode === 'hold') await new Promise(resolve => { resume = resolve; markFeedbackStarted(); });
    return '<b>Compare the second clause.</b>';
  };
  registerWebRoutes(app, { studyEnabled: true, privatePreview: false });
  registerDueStudyRoutes(app, scratch, undefined, { answerFeedback });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const browser = await chromium.launch({ executablePath: executable, headless: true,
    chromiumSandbox: true, args: ['--disable-background-networking'] });
  t.after(async () => { resume?.(); await browser.close(); });
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(4000);
  const requests = [];
  page.on('request', req => {
    if (req.method() === 'POST') requests.push([new URL(req.url()).pathname, req.postDataJSON()]);
  });

  assert.equal((await page.goto(origin + '/due')).status(), 200);
  await page.getByRole('button', { name: 'Start studying', exact: true }).click();
  const prompt = (await (await fetch(origin + queuePath)).json()).card;
  const action = page.getByRole('button', { name: 'Check my answer', exact: true });
  const notice = page.locator('#due-feedback-status');
  assert.equal(await action.isVisible(), false, 'nothing before reveal');
  await page.getByLabel('Your answer').fill('I know only the first clause.');
  assert.deepEqual(calls, []);
  await page.getByRole('button', { name: 'Show answer', exact: true }).click();
  assert.deepEqual(calls, [], 'revealing never requests feedback');
  await action.click();
  await page.getByText('<b>Compare the second clause.</b>', { exact: true }).waitFor();
  assert.equal(await notice.locator('b').count(), 0, 'provider output must remain plain text');
  assert.deepEqual(calls, [{ question: prompt.front, reference: prompt.back, answer: 'I know only the first clause.' }]);
  assert.equal(requests.filter(([path]) => path.endsWith('/reviews')).length, 0, 'feedback cannot write a grade');

  mode = 'fail';
  await page.getByLabel('Your answer').fill('A different answer.');
  assert.equal((await notice.textContent()).includes('second clause'), false, 'editing invalidates old feedback');
  await action.click();
  await page.getByText(/Could not get feedback/).waitFor();
  assert.doesNotMatch(await notice.textContent(), /Private failure detail/);

  mode = 'hold';
  await action.click();
  await page.getByText(/Checking/).waitFor();
  await page.waitForFunction(() => document.querySelector('#due-feedback').disabled);
  await Promise.race([startedFeedback, new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('Fake feedback provider did not start')), 4000);
    timer.unref();
  })]);
  await page.getByRole('button', { name: 'Easy', exact: true }).click();
  await page.getByRole('button', { name: 'Show answer', exact: true }).waitFor();
  resume();
  await page.getByRole('button', { name: 'Show answer', exact: true }).click();
  assert.equal((await notice.textContent()).includes('second clause'), false, 'late feedback cannot reach another card');
  const grades = requests.filter(([path]) => path.endsWith('/reviews'));
  assert.equal(grades.length, 1);
  assert.equal(grades[0][1].rating, 'easy');
  assert.equal(JSON.stringify(grades).includes('different answer'), false, 'grade never sends optional draft');

  mode = 'ok';
  const draft = page.getByLabel('Your answer');
  await draft.fill('Retain this answer while the queue catches up.');
  const otherDevice = await (await fetch(origin + queuePath)).json();
  assert.equal((await fetch(origin + '/api/srs/due/reviews?source=bundled', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deck_id: otherDevice.deck_id, card_id: otherDevice.card.id,
      revision: otherDevice.revision, request_id: 'synthetic-other-device', rating: 'easy' }),
  })).status, 200);
  const observedConflict = page.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/srs/due/feedback' && response.status() === 409);
  const providerCalls = calls.length;
  await action.click();
  await observedConflict;
  const refresh = page.getByRole('button', { name: 'Refresh due cards', exact: true });
  await refresh.waitFor();
  assert.equal(calls.length, providerCalls, 'stale feedback never reaches the provider');
  assert.equal(await draft.inputValue(), 'Retain this answer while the queue catches up.');
  assert.equal(await action.isEnabled(), false, 'do not retry the same stale feedback payload');
  await refresh.click();
  await page.waitForFunction(() => document.getElementById('due-draft').value === '');
  assert.equal(calls.length, providerCalls, 'refresh does not send feedback');
});
