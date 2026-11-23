import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

const root = new URL('../', import.meta.url);

async function start(data, port = 0) {
  const server = spawn(process.execPath, ['server-node/main.ts', '--port', String(port),
    ...(data ? ['--study-data-dir', data] : [])], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  const ended = once(server, 'close').catch(() => []);
  async function stop() {
    if (server.exitCode === null && server.signalCode === null) server.kill();
    await ended;
  }
  try {
    let output = '';
    server.stderr.resume();
    const listenPort = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Local server did not start')), 5000);
      const fail = error => { clearTimeout(timer); reject(error); };
      server.once('close', () => fail(new Error('Local server quit before listening')));
      server.once('error', fail);
      server.stdout.on('data', bytes => {
        output += bytes;
        const match = /http:\/\/localhost:(\d+)/.exec(output);
        if (match) { clearTimeout(timer); resolve(Number(match[1])); }
      });
    });
    return { port: listenPort, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function visible(page, selector, text) {
  await page.locator(selector).filter({ hasText: text }).waitFor({ state: 'visible' });
}

test('server study passes one real rating between independent Chrome profiles, with Cram unchanged', { timeout: 45000 }, async () => {
  const module = process.env.FLASH_ME_PLAYWRIGHT_MODULE;
  const executable = process.env.FLASH_ME_CHROME;
  assert.ok(module && executable, 'Provide Playwright-core index.mjs and a Chrome executable with FLASH_ME_PLAYWRIGHT_MODULE and FLASH_ME_CHROME.');
  const { chromium } = await import(pathToFileURL(module).href);
  const scratch = await mkdtemp(join(tmpdir(), 'flash-me-study-browser-'));
  const data = join(scratch, 'study');
  let browser;
  let server;
  try {
    server = await start(data);
    const origin = 'http://127.0.0.1:' + server.port;
    browser = await chromium.launch({ executablePath: executable, headless: true,
      chromiumSandbox: true, timeout: 10000, args: ['--disable-background-networking'] });
    console.log('Chrome ' + browser.version());
    const pageErrors = [];
    const external = [];
    const studyRequests = [];
    async function profile() {
      const context = await browser.newContext({ serviceWorkers: 'block' });
      const page = await context.newPage();
      page.setDefaultTimeout(4000);
      await context.route('**/*', route => {
        if (new URL(route.request().url()).origin !== origin) {
          external.push(new URL(route.request().url()).protocol);
          return route.abort();
        }
        return route.continue();
      });
      page.on('pageerror', error => pageErrors.push(error.message));
      page.on('request', request => {
        const path = new URL(request.url()).pathname;
        if (path.startsWith('/api/srs/') || path === '/api/check-answer') studyRequests.push(path);
      });
      assert.equal((await page.goto(origin + '/')).status(), 200);
      return { context, page };
    }
    const a = await profile();
    const b = await profile();
    const sample = JSON.parse(await readFile(new URL('../example_cards.json', import.meta.url), 'utf8'));
    const [first, second] = sample.cards.filter(card => !card.archived);
    assert.ok(first && second);
    const cramDeck = { deck: 'Synthetic browser-only practice', deck_id: 'qa-browser-only',
      cards: [{ id: 'local-only', front: 'Local-only practice question', back: 'Local-only practice answer' }] };
    const chosen = a.page.waitForEvent('filechooser');
    await a.page.getByRole('button', { name: '+ Import', exact: true }).click();
    await (await chosen).setFiles({ name: 'synthetic-cram.json', mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(cramDeck)) });
    await visible(a.page, '#front', cramDeck.cards[0].front);
    await a.page.getByRole('button', { name: /Show answer/ }).click();
    await a.page.getByRole('button', { name: /^Easy/ }).click();
    await visible(a.page, '#message', 'rated Easy');
    const snapshot = await a.page.evaluate(() => localStorage.getItem('flash-me-v1'));
    const original = JSON.parse(snapshot);
    assert.equal(original.progress[original.active]['local-only'].events.length, 1);
    assert.equal(await b.page.evaluate(() => localStorage.getItem('flash-me-v1')), null);
    assert.deepEqual(studyRequests, []);
    assert.equal(existsSync(data), false);

    async function openStudy({ page }) {
      await page.getByRole('link', { name: 'Server study', exact: true }).waitFor({ state: 'visible' });
      await page.getByRole('link', { name: 'Server study', exact: true }).click();
      await page.waitForURL(origin + '/study');
      await visible(page, '#study-question', first.front);
      const reveal = page.getByRole('button', { name: 'Show answer', exact: true });
      await reveal.focus();
      await page.keyboard.press('Enter');
      await visible(page, '#study-answer', first.back);
      assert.equal(await page.evaluate(() => document.activeElement.id), 'study-answer');
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.activeElement.dataset.studyRating), 'wrong');
    }
    await openStudy(a);
    await openStudy(b);

    // The server commits, but the first browser loses the acknowledgement.
    let sent;
    await a.page.route('**/api/srs/reviews', async route => {
      sent = route.request().postDataJSON();
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      await route.abort('failed');
    }, { times: 1 });
    await a.page.getByRole('button', { name: 'Medium', exact: true }).click();
    const retry = a.page.getByRole('button', { name: 'Retry rating', exact: true });
    await retry.waitFor({ state: 'visible' });
    const retryPosted = a.page.waitForRequest(request => new URL(request.url()).pathname === '/api/srs/reviews' && request.method() === 'POST');
    await retry.click();
    assert.deepEqual((await retryPosted).postDataJSON(), sent);
    await visible(a.page, '#study-question', second.front);

    // Profile B still has its old card and cannot overwrite A's result.
    const conflict = b.page.waitForResponse(response => new URL(response.url()).pathname === '/api/srs/reviews');
    await b.page.getByRole('button', { name: 'Wrong', exact: true }).click();
    assert.equal((await conflict).status(), 409);
    await visible(b.page, '#study-status', /changed|moved on|stale/i);
    await b.page.getByRole('button', { name: 'Refresh server card', exact: true }).click();
    await visible(b.page, '#study-question', second.front);

    const port = server.port;
    await server.stop();
    server = await start(data, port);
    await b.page.reload();
    await visible(b.page, '#study-question', second.front);
    await a.page.getByRole('link', { name: 'Back to Cram', exact: true }).click();
    await visible(a.page, '#deck-title', cramDeck.deck);
    assert.equal(await a.page.evaluate(() => localStorage.getItem('flash-me-v1')), snapshot);
    assert.equal(await b.page.evaluate(() => localStorage.getItem('flash-me-v1')), null);

    const db = new DatabaseSync(join(data, 'study.sqlite3'), { readOnly: true });
    try {
      const rows = db.prepare('SELECT revision, card_id, rating FROM study_reviews').all();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].revision, 1);
      assert.equal(rows[0].card_id, String(first.id));
      assert.equal(rows[0].rating, 'medium');
    } finally { db.close(); }
    await server.stop();
    // A changed bundled queue must not offer an endless refresh loop. This is
    // exclusively the temporary synthetic database, after checking its true rating.
    const divergent = new DatabaseSync(join(data, 'study.sqlite3'));
    try { divergent.prepare('UPDATE study_queue SET deck_key = ?').run('synthetic-different-queue'); }
    finally { divergent.close(); }
    server = await start(data, port);
    const mismatch = b.page.waitForResponse(response => new URL(response.url()).pathname === '/api/srs/next');
    await b.page.reload();
    assert.equal((await mismatch).status(), 409);
    await visible(b.page, '#study-status', 'does not match the bundled sample');
    assert.equal(await b.page.getByRole('button', { name: 'Refresh server card', exact: true }).isVisible(), false);

    await server.stop();
    server = await start(undefined, port);
    const disabled = await profile();
    assert.equal((await disabled.context.request.head(origin + '/study')).status(), 404);
    assert.equal(await disabled.page.getByRole('link', { name: 'Server study', exact: true }).isVisible(), false);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(external, []);
    assert.equal(studyRequests.includes('/api/check-answer'), false);
    console.log('Two isolated profiles; one SQLite rating; retry reused payload; stale write rejected; restart retained next card; Cram unchanged.');
  } finally {
    try { await browser?.close(); }
    finally {
      await server?.stop();
      await rm(scratch, { recursive: true, force: true });
    }
  }
});

test('server custom deck can be imported once, updated with stable IDs, and studied from a second Chrome profile', { timeout: 50000 }, async () => {
  const module = process.env.FLASH_ME_PLAYWRIGHT_MODULE;
  const executable = process.env.FLASH_ME_CHROME;
  assert.ok(module && executable, 'Provide Playwright-core and Chrome as described in README.');
  const { chromium } = await import(pathToFileURL(module).href);
  const scratch = await mkdtemp(join(tmpdir(), 'flash-me-study-browser-'));
  const data = join(scratch, 'study');
  let browser;
  let server;
  try {
    server = await start(data);
    const origin = 'http://127.0.0.1:' + server.port;
    browser = await chromium.launch({ executablePath: executable, headless: true,
      chromiumSandbox: true, timeout: 10000, args: ['--disable-background-networking'] });
    async function profile() {
      const context = await browser.newContext({ serviceWorkers: 'block' });
      await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      assert.equal((await page.goto(origin + '/')).status(), 200);
      return { context, page };
    }
    const a = await profile();
    const b = await profile();
    const body = { deck: 'Synthetic server import QA', deck_id: 'qa-custom-1', cards: [
      { id: 'a', front: 'QA custom first question: café ☕', back: 'QA custom first answer' },
      { id: 'b', front: 'QA custom second question', back: 'QA custom second answer' },
    ] };
    const added = { id: 'c', front: 'QA custom third question', back: 'QA custom third answer' };
    const cram = { deck: 'Independent browser QA', deck_id: 'qa-separate-cram', cards: [
      { id: 'local', front: 'Separate Cram question', back: 'Separate Cram answer' },
    ] };
    async function chooseFile(page, label, value) {
      const button = page.getByRole('button', { name: label, exact: true });
      await button.waitFor({ state: 'visible' });
      const dialog = page.waitForEvent('filechooser');
      await button.click();
      await (await dialog).setFiles({ name: 'synthetic-qa.json', mimeType: 'application/json',
        buffer: Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value)) });
    }
    const state = page => page.evaluate(() => localStorage.getItem('flash-me-v1'));
    await chooseFile(a.page, '+ Import', cram);
    await visible(a.page, '#front', cram.cards[0].front);
    await a.page.getByRole('button', { name: /Show answer/ }).click();
    await a.page.getByRole('button', { name: /^Easy/ }).click();
    await visible(a.page, '#message', 'rated Easy');
    const before = await state(a.page);
    assert.equal(await state(b.page), null);
    for (const { page } of [a, b]) {
      await page.getByRole('link', { name: 'Server study', exact: true }).click();
      await page.waitForURL(origin + '/study');
    }

    async function importDeck(value, expected = 200) {
      const button = a.page.getByRole('button', { name: 'Import server deck', exact: true });
      await button.waitFor({ state: 'visible' });
      const response = a.page.waitForResponse(result => new URL(result.url()).pathname === '/api/srs/decks' && result.request().method() === 'POST');
      await chooseFile(a.page, 'Import server deck', value);
      assert.equal((await response).status(), expected);
    }
    const pick = page => page.getByRole('combobox', { name: 'Study deck', exact: true });
    const card = (page, value) => visible(page, '#study-question', value.front);
    async function selectCustom(page) {
      await pick(page).selectOption(body.deck_id);
    }
    async function rate(page, name) {
      await page.getByRole('button', { name: 'Show answer', exact: true }).click();
      const result = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/reviews'));
      await page.getByRole('button', { name, exact: true }).click();
      return result;
    }
    async function snapshot(context) {
      const response = await context.request.get(origin + '/api/srs/custom/next?deck_id=' + body.deck_id);
      assert.equal(response.status(), 200);
      return response.json();
    }

    const badUtf8 = Buffer.concat([
      Buffer.from('{"deck_id":"qa-malformed","deck":"Synthetic malformed","cards":[{"id":"invalid-'),
      Buffer.from([0xff]),
      Buffer.from('","front":"Q","back":"A"}]}'),
    ]);
    await importDeck(badUtf8, 400);
    const catalogue = await b.context.request.get(origin + '/api/srs/decks');
    assert.deepEqual(await catalogue.json(), { decks: [] });
    assert.equal(existsSync(join(data, 'custom-study.sqlite3')), false);

    await importDeck(body);
    await selectCustom(a.page);
    await card(a.page, body.cards[0]);
    await b.page.reload();
    await selectCustom(b.page);
    await card(b.page, body.cards[0]);
    assert.equal((await rate(a.page, 'Medium')).status(), 200);
    await card(a.page, body.cards[1]);
    await b.page.reload();
    await selectCustom(b.page);
    await card(b.page, body.cards[1]);
    const beforeUpdate = await snapshot(b.context);

    const update = { ...body, cards: [{ ...body.cards[0], tags: ['reviewed'] },
      { ...body.cards[1], archived: true }, added] };
    await importDeck(update);
    await card(a.page, added);
    const afterUpdate = await snapshot(a.context);
    assert.equal(afterUpdate.card.id, 'c');
    assert.ok(afterUpdate.revision > beforeUpdate.revision);
    assert.equal((await rate(b.page, 'Wrong')).status(), 409);
    await b.page.getByRole('button', { name: 'Refresh server card', exact: true }).click();
    await card(b.page, added);
    await importDeck(update);
    assert.deepEqual(await snapshot(a.context), afterUpdate);

    const omitArchive = { ...body, cards: [body.cards[1]] };
    await importDeck(omitArchive);
    assert.deepEqual(await snapshot(a.context), afterUpdate);
    const port = server.port;
    await server.stop();
    server = await start(data, port);
    await b.page.reload();
    await selectCustom(b.page);
    await card(b.page, added);
    assert.deepEqual(await snapshot(b.context), afterUpdate);

    const disallowed = { ...body, cards: [{ ...body.cards[0], back: 'Do not mutate rated content' }] };
    await importDeck(disallowed, 409);
    assert.deepEqual(await snapshot(b.context), afterUpdate);
    const restore = { ...body, cards: [{ ...body.cards[1], archived: false }] };
    await importDeck(restore);
    await card(a.page, body.cards[1]);
    assert.equal((await rate(a.page, 'Easy')).status(), 200);
    await card(a.page, added);
    assert.equal((await rate(a.page, 'Hard')).status(), 200);
    await visible(a.page, '#study-status', /complete|no more/i);
    const done = await snapshot(b.context);
    assert.equal(done.card, null);

    await a.page.getByRole('link', { name: 'Back to Cram', exact: true }).click();
    await visible(a.page, '#deck-title', cram.deck);
    assert.equal(await state(a.page), before);
    assert.equal(await state(b.page), null);
    console.log('One upload shared across profiles; rated card, metadata, archive omission, and next-card order survived updates/restart; restore and replay safe; Cram unchanged.');
  } finally {
    try { await browser?.close(); }
    finally {
      await server?.stop();
      await rm(scratch, { recursive: true, force: true });
    }
  }
});

test('Due Today offers quick and longer sessions without advancing a future review', { timeout: 35000 }, async () => {
  const module = process.env.FLASH_ME_PLAYWRIGHT_MODULE;
  const executable = process.env.FLASH_ME_CHROME;
  assert.ok(module && executable, 'Provide Playwright-core and Chrome as described in README.');
  const { chromium } = await import(pathToFileURL(module).href);
  const scratch = await mkdtemp(join(tmpdir(), 'flash-me-study-browser-'));
  let app;
  let browser;
  try {
    app = await start(join(scratch, 'study'));
    const origin = 'http://127.0.0.1:' + app.port;
    browser = await chromium.launch({ executablePath: executable, headless: true,
      chromiumSandbox: true, timeout: 10000, args: ['--disable-background-networking'] });
    const sample = JSON.parse(await readFile(new URL('../example_cards.json', import.meta.url), 'utf8'));
    const first = sample.cards.find(card => !card.archived);
    async function profile() {
      const context = await browser.newContext({ serviceWorkers: 'block' });
      await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      await page.goto(origin + '/study');
      const firstDue = page.waitForResponse(response => new URL(response.url()).pathname === '/api/srs/due');
      await page.getByRole('link', { name: 'Due Today', exact: true }).click();
      await page.getByRole('heading', { name: 'Due Today', exact: true }).waitFor({ state: 'visible' });
      assert.equal((await firstDue).status(), 200);
      return { context, page };
    }
    async function due(context) {
      const response = await context.request.get(origin + '/api/srs/due?source=bundled');
      assert.equal(response.status(), 200);
      return response.json();
    }
    const a = await profile();
    await visible(a.page, '#due-grade-guide', 'recognized it only after seeing the answer');
    assert.match(await a.page.locator('#due-grade-guide').innerText(), /recalled it correctly, with effort/);
    assert.equal((await due(a.context)).card, null);
    assert.equal(await a.page.getByRole('button', { name: 'Show answer', exact: true }).isVisible(), false);
    await a.page.getByRole('button', { name: 'Quick (2 min)', exact: true }).click();
    assert.equal(await a.page.getByRole('button', { name: 'Quick (2 min)', exact: true }).getAttribute('aria-pressed'), 'true');
    assert.equal((await due(a.context)).card, null);
    await a.page.getByRole('button', { name: 'Start one new card', exact: true }).click();
    await visible(a.page, '#due-question', first.front);
    const b = await profile();
    await b.page.getByRole('button', { name: 'Longer (30 min)', exact: true }).click();
    assert.equal(await b.page.getByRole('button', { name: 'Longer (30 min)', exact: true }).getAttribute('aria-pressed'), 'true');
    await visible(b.page, '#due-question', first.front);
    assert.equal((await due(b.context)).card.id, String(first.id));
    await a.page.getByRole('button', { name: 'Show answer', exact: true }).click();
    await visible(a.page, '#due-answer', first.back);
    const review = a.page.waitForResponse(response => new URL(response.url()).pathname === '/api/srs/due/reviews');
    await a.page.getByRole('button', { name: 'Wrong', exact: true }).click();
    assert.equal((await review).status(), 200);
    const waiting = await due(a.context);
    assert.equal(waiting.card, null);
    assert.ok(Date.parse(waiting.next_due_at) > Date.now());

    const reloaded = b.page.waitForResponse(response => new URL(response.url()).pathname === '/api/srs/due');
    await b.page.reload();
    assert.equal((await reloaded).status(), 200);
    await b.page.getByRole('button', { name: 'Longer (30 min)', exact: true }).click();
    assert.equal(await b.page.getByRole('button', { name: 'Longer (30 min)', exact: true }).getAttribute('aria-pressed'), 'true');
    assert.equal(await b.page.getByRole('button', { name: 'Show answer', exact: true }).isVisible(), false);
    assert.equal(await b.page.getByRole('button', { name: 'Start one new card', exact: true }).isVisible(), true);
    assert.deepEqual(await due(b.context), waiting);
    console.log('Chrome profiles share Due Today; neither session length starts new cards or reveals a future review.');
  } finally {
    try { await browser?.close(); }
    finally {
      await app?.stop();
      await rm(scratch, { recursive: true, force: true });
    }
  }
});
